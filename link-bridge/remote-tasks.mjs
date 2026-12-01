// Remote tasks for the AI Remote app's Tasks tab: an idea typed on the phone becomes a task in one AI session
// (or a new one), and comes back as a finished result with a summary, output files, links and a picture preview.
// The session reports by writing ~/.ai-link/results/<task id>.md, so nothing depends on scraping its screen.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

const HOME = process.env.LINK_HOME || path.join(os.homedir(), '.ai-link')
export const RESULTS_DIR = path.join(HOME, 'results')
const STORE = path.join(HOME, 'remote-tasks.json')
const KEEP = 40
const PREVIEW_MAX = 280_000 // base64 chars; the relay keeps up to 300000 for preview items

const run = (cmd, args, timeout = 20000) => new Promise(r => execFile(cmd, args, { timeout }, (e, out) => r(e ? null : String(out))))
const oneLine = t => String(t).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()

// The single line typed into the session.
export function taskPrompt(id, text, resultFile) {
  return `[remote task ${id}] ${oneLine(text).slice(0, 6000)} -- When you are completely finished, write a short report to ${resultFile}: first line = one-sentence summary of what you made; then one line per output as "file: <absolute path>" (images, html, pdf, video, code) or "url: <link>"; then any notes. Do not write that file before the work is done.`
}

// What a finished session wrote.
export function parseResult(md) {
  const lines = String(md || '').split('\n').map(l => l.trim())
  const files = [], urls = [], notes = []
  let summary = ''
  for (const l of lines) {
    if (!l) continue
    const f = l.match(/^[-*]?\s*file:\s*(.+)$/i)
    const u = l.match(/^[-*]?\s*url:\s*(\S+)/i)
    if (f) files.push(f[1].trim().replace(/^`|`$/g, '').replace(/^~(?=\/)/, os.homedir()))
    else if (u) urls.push(u[1].trim())
    else if (!summary) summary = l.replace(/^#+\s*/, '')
    else notes.push(l)
  }
  return { summary: summary.slice(0, 400), files: files.slice(0, 12), urls: urls.slice(0, 12), notes: notes.join('\n').slice(0, 3000) }
}

// "auto": the session that is not waiting on the person, not a host, with the fewest open tasks, idle before working.
export function pickWorker(peers, tasks) {
  const open = id => tasks.filter(t => t.to === id && t.status === 'running').length
  const rank = { idle: 0, working: 1, waiting: 2 }
  const usable = peers.filter(p => p.pane && !p.isHost)
  const list = usable.length ? usable : peers.filter(p => p.pane)
  return [...list].sort((a, z) => open(a.id) - open(z.id) || (rank[a.state] ?? 1) - (rank[z.state] ?? 1))[0] || null
}

const PREVIEWABLE = /\.(png|jpe?g|gif|webp|heic|bmp|tiff?|pdf|html?|mp4|mov|m4v|svg|key|pages|numbers|docx?|pptx?|xlsx?)$/i
export const pickPreviewFile = files => files.find(f => /\.(png|jpe?g|gif|webp|heic)$/i.test(f)) || files.find(f => PREVIEWABLE.test(f)) || null

// A small JPEG data URL of the first previewable output (Quick Look renders html, pdf, video, office files...).
export async function makePreview(file) {
  if (!file || !fs.existsSync(file)) return null
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ailink-prev-'))
  try {
    let src = file
    if (!/\.(png|jpe?g|gif|webp|heic|bmp|tiff?)$/i.test(file)) {
      await run('qlmanage', ['-t', '-s', '900', '-o', tmp, file])
      const png = fs.readdirSync(tmp).find(f => f.endsWith('.png'))
      if (!png) return null
      src = path.join(tmp, png)
    }
    for (const [size, q] of [[720, 60], [520, 45], [360, 35]]) {
      const out = path.join(tmp, `p${size}.jpg`)
      await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(q), '-Z', String(size), src, '--out', out])
      if (!fs.existsSync(out)) continue
      const b64 = fs.readFileSync(out).toString('base64')
      if (b64.length <= PREVIEW_MAX) return `data:image/jpeg;base64,${b64}`
    }
    return null
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

export class TaskStore {
  constructor(file = STORE) {
    this.file = file
    try {
      this.tasks = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      this.tasks = []
    }
    this.previews = new Map() // id -> data url (memory only; rebuilt from the files after a restart)
    this.pushedAt = new Map()
  }

  save() {
    this.tasks = this.tasks.slice(-KEEP)
    const tmp = `${this.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(this.tasks))
    fs.renameSync(tmp, this.file)
  }

  add(t) {
    this.tasks.push({ status: 'running', at: Date.now(), summary: '', files: [], urls: [], notes: '', tail: '', hasPreview: false, ...t })
    this.save()
    return this.tasks.at(-1)
  }

  // Finished sessions: read their report, make the preview, keep the last screen of the session.
  async poll(peers, tailOf) {
    let changed = false
    for (const t of this.tasks) {
      if (t.status !== 'running') continue
      const f = path.join(RESULTS_DIR, `${t.id}.md`)
      if (!fs.existsSync(f)) {
        if (!peers.some(p => p.id === t.to) && Date.now() - t.at > 120_000 && t.to) {
          t.status = 'lost'
          t.summary = 'The session closed before it reported.'
          changed = true
        }
        continue
      }
      Object.assign(t, parseResult(fs.readFileSync(f, 'utf8')), { status: 'done', doneAt: Date.now() })
      const p = peers.find(x => x.id === t.to)
      if (p && tailOf) t.tail = (await tailOf(p, 40)) || ''
      changed = true
    }
    for (const t of this.tasks.slice(-10)) {
      if (t.status !== 'done' || this.previews.has(t.id)) continue
      const data = await makePreview(pickPreviewFile(t.files || []))
      this.previews.set(t.id, data)
      if (Boolean(data) !== t.hasPreview) {
        t.hasPreview = Boolean(data)
        changed = true
      }
    }
    if (changed) this.save()
  }

  // Preview images to send to the relay this sync: each again every 5 minutes, since the relay keeps them in memory.
  duePreviews(now = Date.now()) {
    const out = {}
    for (const [id, data] of this.previews) {
      if (!data || now - (this.pushedAt.get(id) || 0) < 300_000) continue
      out[`task-${id}-preview`] = data
      this.pushedAt.set(id, now)
    }
    return out
  }

  // What the app lists (no images).
  summary() {
    return this.tasks.slice(-KEEP).reverse().map(({ id, text, to, toName, status, at, doneAt, summary, files, urls, notes, tail, hasPreview }) => ({ id, text, to, toName, status, at, doneAt, summary, files, urls, notes, tail, hasPreview }))
  }
}
