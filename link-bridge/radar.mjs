#!/usr/bin/env node
// Radar: the tmux left sidebar. Replaces the picker / control panel with a live "mission control":
//  - CREW: every AI pane in tmux with a live state (working / idle / NEEDS YOU when it waits on a permission prompt);
//    a session that finishes or starts waiting rings the bell once. Click a row to jump to that pane.
//  - PHONE: the AI Remote relay (cloud-agent.mjs + the Cloudflare relay). If the agent dies it is restarted by itself,
//    so the phone never shows HTTP 503 "agent offline" for long.
//  - USAGE: Claude 5-hour / weekly / spend limits with reset times, each session's context and cost
//    (from ~/.ai-link/usage/*.json, written by the statusline script on every refresh).
//  - LAN: Claude-to-Claude across devices on the same Wi-Fi. Keeps lan.mjs running (when ~/.ai-link/lan.key exists)
//    and lists the other machines and their sessions; link_peers / link_tell reach them.
//  - MAC: CPU, memory, free disk and battery as small bars.
//  - TASKS: ideas sent from the phone's Tasks tab, running and finished (remote-tasks.mjs).
//  - GIT: branch, changed files and unpushed commits of the folder you are working in.
//  - USAGE: Claude 5-hour / weekly / spend limits with reset times, each session's context and cost
//    (from ~/.ai-link/usage/*.json, written by the statusline script on every refresh).
//  - MAC: CPU, memory, free disk and battery as small bars, plus relay ping.
//  - FOCUS: a 25-minute timer (f starts / stops it).
//  - CONTROL: the tmux control panel as click buttons (add pane, split, zoom, resize, kill) on the pane you last used.
// Keys: y approve the first session that NEEDS YOU, n new Claude window, f focus timer, r restart phone agent, q quit.
// Mouse: click a CREW row to jump to it.
import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmuxControlAction, focusedPaneFrom } from './picker.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LINK_HOME = process.env.LINK_HOME || path.join(os.homedir(), '.ai-link')
const FOCUS_MS = 25 * 60 * 1000
const TICK_MS = 1500
const HEAL_GAP_MS = 60 * 1000
const WIN = process.platform === 'win32'

// ---------- pure helpers (tested) ----------
export const AI_CMD = /^(claude|codex|agy|gemini|qwen|aider)$|^\d+\.\d+\.\d+$/i
// Text an agent shows while it waits for the person (Claude Code, Codex, agy permission prompts).
const WAITING = /Do you want to|Allow (command|this|once)|Approve\b|\(y\/n\)|\[y\/N\]|Press enter to confirm|❯ 1\. Yes|Waiting for (your )?approval/i

export function paneState(text, prevHash) {
  const lines = String(text || '').split('\n').filter(l => l.trim())
  const tail = lines.slice(-15).join('\n')
  const hash = crypto.createHash('md5').update(tail).digest('hex')
  // A permission prompt sits at the very bottom of the screen; only look there, so code on screen never counts.
  if (WAITING.test(lines.slice(-7).join('\n'))) return { state: 'waiting', hash }
  return { state: prevHash && prevHash !== hash ? 'working' : 'idle', hash }
}

// One bell per change into "waiting", or from working to idle (finished).
export const shouldRing = (prev, next) => (next === 'waiting' && prev !== 'waiting') || (prev === 'working' && next === 'idle')

export function bar(frac, width) {
  const f = Math.max(0, Math.min(1, Number(frac) || 0))
  const n = Math.round(f * width)
  return '█'.repeat(n) + '░'.repeat(width - n)
}

export const parseBattery = out => {
  const m = String(out).match(/(\d+)%;\s*([\w ]+?);/)
  return m ? { pct: Number(m[1]), state: m[2].trim() } : null
}

export const parseDf = out => {
  const line = String(out).trim().split('\n')[1] || ''
  const c = line.split(/\s+/)
  const size = Number(c[1]), avail = Number(c[3])
  return size > 0 ? { freeGB: avail / 1048576, usedFrac: 1 - avail / size } : null
}

export const parseVmStat = (out, totalBytes) => {
  const page = Number((String(out).match(/page size of (\d+)/) || [])[1]) || 16384
  const get = k => Number((String(out).match(new RegExp(`${k}:\\s+(\\d+)`)) || [])[1]) || 0
  const used = (get('Pages active') + get('Pages wired down') + get('Pages occupied by compressor')) * page
  return totalBytes > 0 ? Math.min(1, used / totalBytes) : 0
}

export const fmtClock = ms => {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

// Visible width aware cut/pad (ignores ANSI codes).
const strip = s => s.replace(/\x1b\[[0-9;]*m/g, '')
export const fit = (s, w) => {
  const plain = strip(s)
  if (plain.length <= w) return s + ' '.repeat(w - plain.length)
  let out = '', seen = 0
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith('\x1b[')) { out += part; continue }
    const room = w - 1 - seen
    if (room <= 0) continue
    out += part.slice(0, room)
    seen += Math.min(part.length, room)
  }
  return out + '…\x1b[0m'
}

// ---------- shell ----------
const run = (cmd, args, timeout = 4000) => new Promise(r => execFile(cmd, args, { timeout }, (e, out) => r(e ? '' : String(out))))

// ---------- state ----------
const S = {
  self: process.env.TMUX_PANE || '',
  crew: [], // { pane, name, cli, state, since }
  hashes: new Map(),
  states: new Map(),
  rows: [], // screen row -> pane
  cpu: 0, mem: 0, disk: null, batt: null,
  lan: { key: false, running: false, healedAt: 0, machines: [] },
  relay: { cfg: null, agent: false, http: 0, ms: 0, healedAt: 0, note: '' },
  focusEnd: 0,
  tasks: [],
  git: null,
  usage: [],
  top: '', uptime: '',
  flash: '',
  lastCpu: os.cpus(),
}

const C = { dim: '\x1b[2m', b: '\x1b[1m', r: '\x1b[0m', g: '\x1b[32m', y: '\x1b[33m', red: '\x1b[31m', c: '\x1b[36m', m: '\x1b[35m', inv: '\x1b[7m' }

function readPeers() {
  const byPane = new Map()
  try {
    for (const f of fs.readdirSync(path.join(LINK_HOME, 'peers'))) {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(LINK_HOME, 'peers', f), 'utf8'))
        if (p.pane) byPane.set(p.pane, p)
      } catch {}
    }
  } catch {}
  return byPane
}

async function scanCrew() {
  const out = await run('tmux', ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_current_command}\t#{session_name}:#{window_index}'])
  const peers = readPeers()
  const crew = []
  for (const line of out.trim().split('\n')) {
    const [pane, cmd, where] = line.split('\t')
    if (!pane || pane === S.self) continue
    const peer = peers.get(pane)
    if (!peer && !AI_CMD.test(cmd || '')) continue
    const cli = peer?.cli || (/^\d/.test(cmd) ? 'claude' : cmd)
    const text = await run('tmux', ['capture-pane', '-p', '-t', pane, '-S', '-20'])
    const { state, hash } = paneState(text, S.hashes.get(pane))
    S.hashes.set(pane, hash)
    const prev = S.states.get(pane)
    if (prev && shouldRing(prev.state, state)) {
      process.stdout.write('\x07')
      S.flash = `${peer?.name || cli} ${state === 'waiting' ? 'needs you' : 'finished'}`
      S.flashAt = Date.now()
    }
    const since = prev && prev.state === state ? prev.since : Date.now()
    S.states.set(pane, { state, since })
    crew.push({ pane, where, name: peer?.name || `${cli} ${pane}`, cli, state, since })
  }
  const order = { waiting: 0, working: 1, idle: 2 }
  S.crew = crew.sort((a, z) => order[a.state] - order[z.state] || a.name.localeCompare(z.name))
}

function sampleCpu() {
  const now = os.cpus()
  let idle = 0, total = 0
  now.forEach((c, i) => {
    const p = S.lastCpu[i]?.times || c.times
    const t = c.times
    const d = k => t[k] - p[k]
    idle += d('idle')
    total += d('user') + d('nice') + d('sys') + d('idle') + d('irq')
  })
  S.lastCpu = now
  if (total > 0) S.cpu = 1 - idle / total
}

async function sampleSlow() {
  if (WIN) {
    S.mem = 1 - os.freemem() / os.totalmem()
    const out = await run('powershell', ['-NoProfile', '-Command', "$d=Get-PSDrive C; $b=Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1; \"$($d.Free) $($d.Used) $($b.EstimatedChargeRemaining) $($b.BatteryStatus)\""], 10000)
    const [free, used, pct, bs] = out.trim().split(/\s+/).map(Number)
    S.disk = free > 0 ? { freeGB: free / 1073741824, usedFrac: used / (used + free) } : null
    S.batt = pct > 0 ? { pct, state: bs === 2 ? 'charging' : 'on battery' } : null
    return
  }
  const [vm, df, batt] = await Promise.all([run('vm_stat', []), run('df', ['-k', fs.existsSync('/System/Volumes/Data') ? '/System/Volumes/Data' : '/']), run('pmset', ['-g', 'batt'])])
  S.mem = parseVmStat(vm, os.totalmem())
  S.disk = parseDf(df)
  S.batt = parseBattery(batt)
}

async function checkRelay({ heal = true, force = false } = {}) {
  const R = S.relay
  try {
    R.cfg = JSON.parse(fs.readFileSync(path.join(LINK_HOME, 'cloud.json'), 'utf8'))
  } catch {
    R.cfg = null
    return
  }
  R.agent = await running('cloud-agent.mjs')
  if ((!R.agent && heal && Date.now() - R.healedAt > HEAL_GAP_MS) || force) {
    if (force) await (WIN ? run('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*cloud-agent.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`]) : run('pkill', ['-f', 'cloud-agent.mjs']))
    startScript('cloud-agent.mjs', 'cloud-agent.log')
    R.healedAt = Date.now()
    R.note = `agent restarted ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    R.agent = true
  }
  try {
    const t0 = Date.now()
    const res = await fetch(new URL('/api/status', R.cfg.url), { headers: { authorization: `Bearer ${R.cfg.key}` }, signal: AbortSignal.timeout(5000) })
    R.http = res.status
    R.ms = Date.now() - t0
  } catch {
    R.http = -1
  }
}

// Newest usage snapshot per session from the statusline, dropping ones older than 30 minutes.
export function readUsage(dir = path.join(LINK_HOME, 'usage'), now = Date.now()) {
  const out = []
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      try {
        const u = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
        if (now - (u.at || 0) < 30 * 60 * 1000) out.push(u)
        else if (now - (u.at || 0) > 7 * 86400 * 1000) fs.rmSync(path.join(dir, f), { force: true })
      } catch {}
    }
  } catch {}
  return out.sort((a, z) => z.at - a.at)
}

// "in 2h13m" / "Fri 09:00" for a reset time in epoch seconds or an ISO string.
export const resetIn = (v, now = Date.now()) => {
  if (!v) return ''
  const t = typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v)) ? Number(v) * (Number(v) < 1e12 ? 1000 : 1) : Date.parse(v)
  const ms = t - now
  if (!(ms > 0)) return 'now'
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000)
  if (h >= 24) return new Date(t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })
  return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

async function sampleInfo() {
  if (WIN) {
    const out = await run('powershell', ['-NoProfile', '-Command', '(Get-Process | Sort-Object CPU -Descending | Select-Object -First 1).ProcessName'], 8000)
    S.top = out.trim().slice(0, 14)
  } else {
    const top = await run('ps', ['-Ao', 'pcpu=,comm=', '-r'])
    const m = (top.trim().split('\n')[0] || '').trim().match(/^([\d.]+)\s+(.+)$/)
    S.top = m ? `${path.basename(m[2]).slice(0, 14)} ${Math.round(Number(m[1]))}%` : ''
  }
  const up = os.uptime()
  S.uptime = up >= 86400 ? `${Math.floor(up / 86400)}d${Math.floor((up % 86400) / 3600)}h` : `${Math.floor(up / 3600)}h${Math.floor((up % 3600) / 60)}m`
}

function readTasks() {
  try {
    S.tasks = JSON.parse(fs.readFileSync(path.join(LINK_HOME, 'remote-tasks.json'), 'utf8')).slice(-6).reverse()
  } catch {
    S.tasks = []
  }
}

// The folder of the last pane you used that is not this sidebar.
export const parseGit = (branchOut, statusOut, aheadOut) => {
  const branch = String(branchOut).trim()
  if (!branch) return null
  const changed = String(statusOut).split('\n').filter(l => l.trim()).length
  return { branch, changed, ahead: Number(String(aheadOut).trim()) || 0 }
}
async function sampleGit() {
  const target = S.crew.find(c => c.pane)?.pane || ''
  const dir = (await run('tmux', ['display-message', '-p', '-t', target || '{last}', '#{pane_current_path}'])).trim()
  if (!dir) return (S.git = null)
  const [b, st, ah] = await Promise.all([run('git', ['-C', dir, 'branch', '--show-current']), run('git', ['-C', dir, 'status', '--porcelain']), run('git', ['-C', dir, 'rev-list', '--count', '@{u}..HEAD'])])
  S.git = parseGit(b, st, ah)
  if (S.git) S.git.dir = path.basename(dir)
}

// Is a link-bridge script (cloud-agent.mjs, lan.mjs) running? pgrep on macOS/Linux, CIM on Windows.
async function running(script) {
  if (WIN) {
    const out = await run('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*${script}*' }).Count`], 8000)
    return Number(out.trim()) > 0
  }
  return Boolean((await run('pgrep', ['-f', script])).trim())
}
function startScript(script, log) {
  const fd = fs.openSync(path.join(LINK_HOME, log), 'a')
  spawn(process.execPath, [path.join(HERE, script)], { detached: true, stdio: ['ignore', fd, fd], windowsHide: true }).unref()
}

// LAN: lan.mjs kept alive; other machines' sessions are the peers it writes with remote: true.
async function checkLan() {
  const L = S.lan
  L.key = fs.existsSync(path.join(LINK_HOME, 'lan.key'))
  if (!L.key) return
  L.running = await running('lan.mjs')
  if (!L.running && Date.now() - L.healedAt > HEAL_GAP_MS) {
    startScript('lan.mjs', 'lan.log')
    L.healedAt = Date.now()
    L.running = true
  }
  const machines = new Map()
  try {
    for (const f of fs.readdirSync(path.join(LINK_HOME, 'peers'))) {
      try {
        const p = JSON.parse(fs.readFileSync(path.join(LINK_HOME, 'peers', f), 'utf8'))
        if (!p.remote || Date.now() - p.seen > 60_000) continue
        const m = machines.get(p.machine) || []
        m.push(p)
        machines.set(p.machine, m)
      } catch {}
    }
  } catch {}
  L.machines = [...machines].map(([name, list]) => ({ name, sessions: list.map(p => `${p.name} [${p.cli}]`) }))
}

// ---------- render ----------
// Dark pills with coloured text (256-colour): panes cyan, zoom violet, resize amber, kill red.
const pill = fg => `\x1b[48;5;236m\x1b[38;5;${fg}m\x1b[1m`
export const CONTROLS = [
  { label: '+pane', action: 'new-window', style: pill(81) },
  { label: '│split', action: 'split-h', style: pill(81) },
  { label: '─split', action: 'split-v', style: pill(81) },
  { label: 'zoom', action: 'zoom', style: pill(141) },
  { label: '◀', action: 'resize-left', style: pill(221) },
  { label: '▶', action: 'resize-right', style: pill(221) },
  { label: '▲', action: 'resize-up', style: pill(221) },
  { label: '▼', action: 'resize-down', style: pill(221) },
  { label: 'kill', action: 'kill', style: `\x1b[48;5;52m\x1b[38;5;210m\x1b[1m` },
]
let killArmed = 0
async function control(action) {
  if (action === 'kill' && Date.now() - killArmed > 4000) {
    killArmed = Date.now()
    S.flash = 'click kill again to close the pane'
    S.flashAt = Date.now()
    return
  }
  killArmed = 0
  const focused = focusedPaneFrom(await run('tmux', ['list-panes', '-t', S.self || '', '-F', '#{pane_id}\t#{pane_active}\t#{pane_last}']), S.self)
  // Resizing ◀ ▶ moves the sidebar edge; the others act on the pane you last used.
  const item = focused && !/^resize-(left|right)$/.test(action) ? { pane: focused, cwd: (await run('tmux', ['display-message', '-p', '-t', focused, '#{pane_current_path}'])).trim() } : null
  const res = await tmuxControlAction(action, item, { tmuxSidebar: true, selfPane: S.self, dir: os.homedir() })
  S.flash = res?.message || action
  S.flashAt = Date.now()
}

const dot = { waiting: `${C.red}${C.b}!`, working: `${C.y}●`, idle: `${C.g}○` }
const label = { waiting: `${C.red}${C.b}NEEDS YOU`, working: `${C.y}working`, idle: `${C.dim}idle` }
const ago = ms => {
  const s = Math.floor(ms / 1000)
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`
}

export function render(st, cols, rows, now = Date.now()) {
  const W = Math.max(16, cols)
  const BW = Math.max(4, W - 13)
  const L = []
  const rowMap = []
  const head = t => L.push(`${C.dim}${'─'.repeat(1)} ${C.r}${C.b}${t}${C.r} ${C.dim}${'─'.repeat(Math.max(0, W - t.length - 3))}${C.r}`)
  const clock = new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  L.push(`${C.m}${C.b}◎ RADAR${C.r}${' '.repeat(Math.max(1, W - 7 - clock.length))}${C.dim}${clock}${C.r}`)
  L.push('')

  // CONTROL: clickable tmux buttons, laid out to fit the sidebar width.
  head('CONTROL')
  const buttons = []
  let line = ' ', x = 1
  for (const b of CONTROLS) {
    const w = b.label.length + 2
    if (x + w > W) { L.push(line); line = ' '; x = 1 }
    buttons.push({ row: L.length, x0: x, x1: x + w - 1, action: b.action })
    line += `${b.style} ${b.label} ${C.r} `
    x += w + 1
  }
  L.push(line)
  L.push('')

  const tone = f => (f > 0.85 ? C.red : f > 0.6 ? C.y : C.g)
  const waiting = st.crew.filter(c => c.state === 'waiting').length
  head(`CREW ${st.crew.length}${waiting ? ` · ${waiting}!` : ''}`)
  if (!st.crew.length) L.push(`${C.dim} no AI panes in tmux${C.r}`)
  for (const c of st.crew) {
    rowMap[L.length] = c.pane
    L.push(` ${dot[c.state]}${C.r} ${C.b}${c.name}${C.r}`)
    rowMap[L.length] = c.pane
    L.push(`   ${label[c.state]}${C.r} ${C.dim}${ago(now - c.since)} · ${c.pane}${C.r}`)
  }
  L.push('')

  head('USAGE')
  const usage = st.usage || []
  if (!usage.length) L.push(`${C.dim} waiting for a statusline${C.r}`)
  else {
    // Account limits are the same for every session: take the freshest.
    const lim = usage.find(u => u.rateLimits && Object.keys(u.rateLimits).length)?.rateLimits || {}
    for (const [k, name] of [['five_hour', '5h'], ['seven_day', 'week'], ['spend_limit', 'spend']]) {
      const v = lim[k]
      if (!v || v.pct == null) continue
      const f = v.pct / 100
      L.push(` ${name.padEnd(5)}${tone(f)}${bar(f, Math.max(4, W - 13))}${C.r} ${`${Math.round(v.pct)}%`.padStart(4)}`)
      if (v.resetsAt) L.push(`      ${C.dim}resets ${resetIn(v.resetsAt, now)}${C.r}`)
    }
    let cost = 0
    for (const u of usage.slice(0, 4)) {
      const f = (u.ctxPct || 0) / 100
      if (typeof u.costUsd === 'number') cost += u.costUsd
      L.push(` ${C.b}${u.name || String(u.id).slice(0, 8)}${C.r} ${C.dim}${u.model || ''}${u.effort ? ` ${u.effort}` : ''}${C.r}`)
      L.push(`   ctx ${tone(f)}${bar(f, Math.max(4, W - 14))}${C.r} ${`${u.ctxPct || 0}%`.padStart(4)}`)
    }
    for (const u of usage.slice(4)) if (typeof u.costUsd === 'number') cost += u.costUsd
    if (cost) L.push(` ${C.dim}cost (live sessions)${C.r} ${C.g}$${cost.toFixed(2)}${C.r}`)
  }
  L.push('')

  head('TASKS')
  const tasks = st.tasks || []
  if (!tasks.length) L.push(`${C.dim} send one from the phone${C.r}`)
  for (const t of tasks.slice(0, 4)) {
    const icon = t.status === 'done' ? `${C.g}✓` : t.status === 'running' ? `${C.y}◐` : `${C.red}✗`
    L.push(` ${icon}${C.r} ${t.status === 'done' && t.summary ? t.summary : t.text}`)
    L.push(`   ${C.dim}${t.toName || '?'} · ${ago(now - (t.doneAt || t.at))}${C.r}`)
  }
  L.push('')

  if (st.git) {
    head('GIT')
    L.push(` ${C.c}${st.git.branch}${C.r} ${C.dim}${st.git.dir || ''}${C.r}`)
    L.push(` ${st.git.changed ? `${C.y}${st.git.changed} changed` : `${C.g}clean`}${C.r}${st.git.ahead ? ` ${C.m}↑${st.git.ahead} unpushed${C.r}` : ''}`)
    L.push('')
  }

  head('LAN')
  const N = st.lan || {}
  if (!N.key) L.push(`${C.dim} no key: node lan.mjs key${C.r}`)
  else {
    L.push(` ${N.running ? `${C.g}● sharing on Wi-Fi` : `${C.red}● stopped`}${C.r}`)
    if (!(N.machines || []).length) L.push(`${C.dim} no other device yet${C.r}`)
    for (const m of N.machines || []) {
      L.push(` ${C.c}${C.b}${m.name}${C.r} ${C.dim}${m.sessions.length} AI${C.r}`)
      for (const x of m.sessions.slice(0, 3)) L.push(`   ${x}`)
    }
  }
  L.push('')

  head('PHONE')
  const R = st.relay
  if (!R.cfg) L.push(`${C.dim} no ~/.ai-link/cloud.json${C.r}`)
  else {
    const ok = R.http === 200
    L.push(` ${ok ? `${C.g}● online` : `${C.red}● ${R.http === 503 ? '503 offline' : R.http === -1 ? 'unreachable' : R.http ? `HTTP ${R.http}` : 'checking'}`}${C.r}`)
    L.push(` ${C.dim}agent ${R.agent ? 'running' : 'stopped'}${R.ms && ok ? ` · ${R.ms}ms` : ''}${C.r}`)
    if (R.note) L.push(` ${C.dim}${R.note}${C.r}`)
  }
  L.push('')

  head(WIN ? 'PC' : 'MAC')
  const row = (k, f, v, fill = f) => L.push(` ${k.padEnd(4)} ${tone(f)}${bar(fill, BW)}${C.r} ${v}`)
  row('cpu', st.cpu, `${Math.round(st.cpu * 100)}%`.padStart(4))
  row('mem', st.mem, `${Math.round(st.mem * 100)}%`.padStart(4))
  if (st.disk) row('disk', st.disk.usedFrac, `${st.disk.freeGB < 10 ? st.disk.freeGB.toFixed(1) : Math.round(st.disk.freeGB)}G`.padStart(4))
  if (st.batt) row('batt', 1 - st.batt.pct / 100, `${st.batt.pct}%`.padStart(4), st.batt.pct / 100)
  if (st.disk && st.disk.freeGB < 10) L.push(` ${C.red}${C.b}disk low: iCloud evicts files${C.r}`)
  if (st.batt) L.push(` ${C.dim}${st.batt.state}${C.r}`)
  const load = os.loadavg()[0]
  L.push(` ${C.dim}load${C.r} ${load.toFixed(1)} ${C.dim}· up${C.r} ${st.uptime || '-'}`)
  if (st.top) L.push(` ${C.dim}top${C.r}  ${st.top}`)
  L.push('')

  head('FOCUS')
  if (st.focusEnd > now) {
    const left = st.focusEnd - now
    L.push(` ${C.c}${C.b}${fmtClock(left)}${C.r} ${C.dim}left${C.r}`)
    L.push(` ${C.c}${bar(1 - left / FOCUS_MS, W - 2)}${C.r}`)
  } else L.push(`${C.dim} press f for 25 min${C.r}`)

  if (st.flash && now - (st.flashAt || 0) < 8000) {
    L.push('')
    L.push(`${C.inv}${C.b} ${st.flash} ${C.r}`)
  }

  const body = L.slice(0, Math.max(0, rows - 1))
  while (body.length < rows - 1) body.push('')
  body.push(`${C.dim}y ok · n new · f focus · r relay${C.r}`)
  return { text: body.map(l => fit(l, W)).join('\n'), rowMap, buttons }
}

// ---------- main ----------
async function main() {
  const out = process.stdout
  if (!out.isTTY) {
    readTasks()
    S.usage = readUsage()
    await Promise.all([scanCrew(), sampleSlow(), sampleInfo(), checkRelay({ heal: false })])
    S.lan.healedAt = Date.now() // print mode never starts anything
    await checkLan()
    console.log(strip(render(S, 40, 40).text))
    return
  }
  if (S.self) await run('tmux', ['select-pane', '-t', S.self, '-T', 'radar'])
  out.write('\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h')
  const bye = () => {
    out.write('\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l')
    process.exit(0)
  }
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)

  let busy = false
  const draw = () => {
    const { text, rowMap, buttons } = render(S, out.columns || 32, out.rows || 40)
    S.rows = rowMap
    S.buttons = buttons
    out.write('\x1b[H' + text)
  }
  const tick = async (n = 0) => {
    if (busy) return
    busy = true
    try {
      sampleCpu()
      await scanCrew()
      readTasks()
      S.usage = readUsage()
      if (n % 5 === 0) await sampleInfo()
      if (n % 10 === 0) await sampleSlow()
      if (n % 4 === 0) await sampleGit()
      if (n % 7 === 0) await checkRelay()
      if (n % 7 === 3) await checkLan()
      if (S.focusEnd && Date.now() >= S.focusEnd) {
        S.focusEnd = 0
        out.write('\x07')
        S.flash = 'focus done, take a break'
        S.flashAt = Date.now()
        run('osascript', ['-e', 'display notification "25 minutes done. Take a break." with title "Radar" sound name "Glass"'])
      }
    } finally {
      busy = false
    }
    draw()
  }
  let n = 0
  await tick(n++)
  setInterval(() => tick(n++), TICK_MS)
  out.on('resize', draw)

  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdin.on('data', async buf => {
    const s = buf.toString()
    const m = s.match(/\x1b\[<(\d+);(\d+);(\d+)M/)
    if (m) {
      if (m[1] !== '0') return
      const col = Number(m[2]) - 1, row = Number(m[3]) - 1
      const btn = (S.buttons || []).find(b => b.row === row && col >= b.x0 && col <= b.x1)
      if (btn) {
        await control(btn.action)
        draw()
        return
      }
      const pane = S.rows[row]
      if (pane) {
        const c = S.crew.find(x => x.pane === pane)
        if (c?.where) await run('tmux', ['select-window', '-t', c.where])
        await run('tmux', ['select-pane', '-t', pane])
      }
      return
    }
    if (s === 'q' || s === '\x03') bye()
    if (s === 'y') {
      const w = S.crew.find(c => c.state === 'waiting')
      if (w) {
        await run('tmux', ['send-keys', '-t', w.pane, 'Enter'])
        S.flash = `approved ${w.name}`
      } else S.flash = 'nobody is waiting'
      S.flashAt = Date.now()
    }
    if (s === 'n') {
      await run('tmux', ['new-window', '-c', os.homedir(), 'LINK_CLI=claude claude'])
      S.flash = 'new Claude window'
      S.flashAt = Date.now()
    }
    if (s === 'f') S.focusEnd = S.focusEnd > Date.now() ? 0 : Date.now() + FOCUS_MS
    if (s === 'r') {
      S.relay.note = 'restarting…'
      draw()
      await checkRelay({ force: true })
    }
    draw()
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main()
