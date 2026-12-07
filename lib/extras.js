// dsh-memory-brain v8 扩展：绘画画廊 / 记忆体检 / 每日快照
// 设计原则：全部作为独立模块挂到既有 /memory-brain/api 路由上，不改动原有星图逻辑。
import { existsSync, readdirSync, statSync, mkdirSync, readFileSync, writeFileSync, openSync, readSync, closeSync, unlinkSync } from 'node:fs'
import { join, extname, dirname, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
const VID_EXT = new Set(['.mp4', '.webm', '.mov', '.mkv'])
const SKIP_DIR = new Set(['_archive', '.git', 'node_modules', '__pycache__'])

export const GALLERY_DEFAULT = 'J:/Comfy-Desktop/ComfyUI-Shared/output'

const cache = { dir: '', at: 0, items: null }

export function galleryDir(store, override) {
  let cfg = ''
  try { cfg = store?.nebula?.read?.()?.gallery?.dir || '' } catch { cfg = '' }
  const d = String(override || cfg || GALLERY_DEFAULT).replaceAll('\\', '/').replace(/\/+$/, '')
  return d
}

function walk(dir, base, out, depth, budget) {
  if (depth > 4 || out.length >= budget) return
  let list
  try { list = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of list) {
    if (out.length >= budget) return
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (SKIP_DIR.has(e.name)) continue
      walk(full, base, out, depth + 1, budget)
      continue
    }
    const ext = extname(e.name).toLowerCase()
    const isImg = IMG_EXT.has(ext), isVid = VID_EXT.has(ext)
    if (!isImg && !isVid) continue
    let st
    try { st = statSync(full) } catch { continue }
    const rel = relative(base, full).replaceAll('\\', '/')
    out.push({
      rel, name: e.name, ext, kind: isImg ? 'image' : 'video',
      size: st.size, mtime: st.mtimeMs,
      sub: relative(base, dir).replaceAll('\\', '/') || '根目录',
    })
  }
}

function scan(dir, budget = 3000) {
  const items = []
  walk(dir, dir, items, 0, budget)
  items.sort((a, b) => b.mtime - a.mtime)
  return items
}

export function galleryList(store, q = {}) {
  const dir = galleryDir(store, q.dir)
  if (!existsSync(dir)) return { ok: false, error: '画廊目录不存在：' + dir, dir, items: [], total: 0 }
  const fresh = q.refresh === '1'
  if (fresh || cache.dir !== dir || !cache.items || Date.now() - cache.at > 60000) {
    cache.items = scan(dir)
    cache.dir = dir
    cache.at = Date.now()
  }
  let items = cache.items
  const kw = String(q.q || '').trim().toLowerCase()
  if (kw) items = items.filter(i => i.rel.toLowerCase().includes(kw))
  if (q.kind === 'image' || q.kind === 'video') items = items.filter(i => i.kind === q.kind)
  if (q.sub) items = items.filter(i => i.sub === q.sub)
  const total = items.length
  const offset = Math.max(0, parseInt(q.offset || '0', 10) || 0)
  const limit = Math.min(500, Math.max(1, parseInt(q.limit || '120', 10) || 120))
  const subs = {}
  for (const i of cache.items) subs[i.sub] = (subs[i.sub] || 0) + 1
  const images = cache.items.filter(i => i.kind === 'image').length
  return {
    ok: true, dir, total, offset, limit,
    images, videos: cache.items.length - images,
    subs: Object.entries(subs).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
    items: items.slice(offset, offset + limit),
  }
}

// ── PNG 文本块读取（ComfyUI 把 prompt/workflow 写进 tEXt）──
function readPngText(path, maxBytes = 6 * 1024 * 1024) {
  const fd = openSync(path, 'r')
  try {
    const sig = Buffer.alloc(8)
    if (readSync(fd, sig, 0, 8, 0) < 8) return null
    if (sig.toString('hex') !== '89504e470d0a1a0a') return null
    const out = { width: 0, height: 0, text: {} }
    let pos = 8, guard = 0
    while (pos < maxBytes && guard++ < 400) {
      const b = Buffer.alloc(8)
      if (readSync(fd, b, 0, 8, pos) < 8) break
      const len = b.readUInt32BE(0)
      const type = b.toString('ascii', 4, 8)
      if (type === 'IHDR') {
        const d = Buffer.alloc(8)
        readSync(fd, d, 0, 8, pos + 8)
        out.width = d.readUInt32BE(0)
        out.height = d.readUInt32BE(4)
      } else if (type === 'tEXt' || type === 'iTXt') {
        const take = Math.min(len, 2 * 1024 * 1024)
        const d = Buffer.alloc(take)
        readSync(fd, d, 0, take, pos + 8)
        if (type === 'tEXt') {
          const z = d.indexOf(0)
          if (z > 0) out.text[d.toString('latin1', 0, z)] = d.toString('utf8', z + 1)
        } else {
          const z = d.indexOf(0)
          if (z > 0) {
            // keyword \0 flag(1) method(1) lang\0 translated\0 text
            let p = z + 3
            const z2 = d.indexOf(0, p)
            if (z2 > 0) {
              const z3 = d.indexOf(0, z2 + 1)
              if (z3 > 0) out.text[d.toString('latin1', 0, z)] = d.toString('utf8', z3 + 1)
            }
          }
        }
      } else if (type === 'IDAT' || type === 'IEND') {
        break
      }
      pos += 12 + len
    }
    return out
  } catch { return null } finally { try { closeSync(fd) } catch { /* noop */ } }
}

function pickPrompt(raw) {
  // 兼容 API 格式（{id:{class_type,inputs}}）与 workflow 格式（{nodes:[...]}）
  const out = { positive: '', negative: '', model: '', steps: '', cfg: '', sampler: '', seed: '', rawSize: 0 }
  if (!raw) return out
  out.rawSize = String(raw).length
  let j = null
  try { j = JSON.parse(raw) } catch { return out }
  const texts = [], meta = {}
  const str = v => {
    if (typeof v === 'string') return v
    if (Array.isArray(v)) { const hit = v.find(x => typeof x === 'string' && x.length > 12); return hit || '' }
    if (v && typeof v === 'object') return String(v.text || v.prompt || v.value || v.string || '')
    return ''
  }
  if (j && Array.isArray(j.nodes)) {
    for (const n of j.nodes) {
      const t = n?.type || ''
      const w = n?.widgets_values
      const title = String(n?.title || '').toLowerCase()
      if (t === 'CLIPTextEncode') {
        const txt = str(w)
        if (txt) texts.push({ txt, neg: /neg|负/.test(title), pos: /pos|正/.test(title) })
        // 新版 ComfyUI 文本可能落在子节点的 inputs 里
        if (!txt && n?.inputs) for (const k of Object.keys(n.inputs)) { const s = str(n.inputs[k]); if (s) { texts.push({ txt: s, neg: /neg|负/.test(title), pos: /pos|正/.test(title) }); break } }
      }
      if (t === 'CheckpointLoaderSimple' && Array.isArray(w)) meta.model = w[0]
      if ((t === 'KSampler' || t === 'KSamplerAdvanced')) {
        if (Array.isArray(w)) { meta.seed = w[0]; meta.steps = w[2]; meta.cfg = w[3]; meta.sampler = w[4] }
        else if (w && typeof w === 'object') { meta.seed = w.seed ?? w.noise_seed; meta.steps = w.steps; meta.cfg = w.cfg; meta.sampler = w.sampler_name }
      }
      if (/ckpt|checkpoint|unet|model/i.test(t) && (w && typeof w === 'object') && w.ckpt_name) meta.model = w.ckpt_name
    }
  } else if (j && typeof j === 'object') {
    for (const k of Object.keys(j)) {
      const n = j[k]
      const t = n?.class_type || ''
      const inp = n?.inputs || {}
      if (t === 'CLIPTextEncode' && typeof inp.text === 'string') texts.push({ txt: inp.text, neg: false, pos: false })
      if (t === 'CheckpointLoaderSimple' && inp.ckpt_name) meta.model = inp.ckpt_name
      if (t === 'KSampler' && (inp.steps != null)) {
        meta.seed = inp.seed; meta.steps = inp.steps; meta.cfg = inp.cfg; meta.sampler = inp.sampler_name
      }
    }
  }
  const plain = v => {
    if (v == null) return ''
    if (Array.isArray(v)) return plain(v[0])
    if (typeof v === 'object') return ''
    return v
  }
  const posC = texts.filter(t => t.pos), negC = texts.filter(t => t.neg)
  const rest = texts.filter(t => !t.pos && !t.neg)
  out.positive = String((posC[0] || rest[0] || {}).txt || '').trim()
  out.negative = String((negC[0] || rest[1] || {}).txt || '').trim()
  out.model = String(meta.model || '')
  out.steps = plain(meta.steps)
  out.cfg = plain(meta.cfg)
  out.sampler = String(meta.sampler || '')
  out.seed = plain(meta.seed)
  return out
}

export function galleryDetail(store, rel) {
  const dir = galleryDir(store)
  if (!rel) return { ok: false, error: '缺少 rel' }
  const norm = String(rel).replaceAll('\\', '/')
  if (norm.includes('..')) return { ok: false, error: '非法路径' }
  const full = join(dir, ...norm.split('/'))
  if (!existsSync(full)) return { ok: false, error: '文件不存在' }
  const st = statSync(full)
  const info = { ok: true, rel: norm, name: norm.split('/').pop(), size: st.size, mtime: st.mtimeMs }
  if (extname(full).toLowerCase() !== '.png') return info
  const png = readPngText(full)
  if (!png) return info
  info.width = png.width
  info.height = png.height
  const rawPrompt = png.text.prompt || ''
  const p = pickPrompt(rawPrompt)
  info.prompt = p
  info.hasWorkflow = Boolean(png.text.workflow)
  return info
}

export function galleryFile(store, rel) {
  const dir = galleryDir(store)
  const norm = String(rel || '').replaceAll('\\', '/')
  if (!norm || norm.includes('..')) return null
  const full = join(dir, ...norm.split('/'))
  if (!existsSync(full) || !statSync(full).isFile()) return null
  const ext = extname(full).toLowerCase()
  const ct = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.mp4': 'video/mp4', '.webm': 'video/webm' }[ext] || 'application/octet-stream'
  return { body: readFileSync(full), type: ct }
}

export function galleryThumb(store, rel) {
  // 缩略图直接用原图（ComfyUI 出图多为 1MB 级，浏览器自行缩放）；缺失时回 null
  return galleryFile(store, rel)
}

// ── 绘画归档：把画廊索引落到归档目录，供其它工具/记忆调用 ──
export function archiveIndex(store, opts = {}) {
  const dir = galleryDir(store)
  const outDir = join(dir, '_archive')
  mkdirSync(outDir, { recursive: true })
  const items = scan(dir).map(i => ({
    rel: i.rel, name: i.name, kind: i.kind, size: i.size,
    mtime: new Date(i.mtime).toISOString(), sub: i.sub,
  }))
  const byDay = {}
  for (const i of items) {
    const d = i.mtime.slice(0, 10)
    byDay[d] = (byDay[d] || 0) + 1
  }
  const payload = {
    version: 1,
    generated_at: new Date().toISOString(),
    dir: dir.replaceAll('\\', '/'),
    total: items.length,
    by_day: Object.entries(byDay).sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 90),
    items,
  }
  const target = join(outDir, 'gallery-index.json')
  writeFileSync(target, JSON.stringify(payload, null, 1), 'utf-8')
  const md = [
    '# 绘画归档索引',
    '',
    `- 生成时间：${payload.generated_at}`,
    `- 目录：${payload.dir}`,
    `- 条目：${payload.total}`,
    '',
    '| 日期 | 数量 |',
    '| --- | --- |',
    ...payload.by_day.slice(0, 30).map(([d, c]) => `| ${d} | ${c} |`),
    '',
  ].join('\n')
  writeFileSync(join(outDir, 'README.md'), md, 'utf-8')
  return { ok: true, dir: target.replaceAll('\\', '/'), total: items.length, days: payload.by_day.length }
}

// ── 记忆体检 ──
export function memoryHealth(store) {
  let g
  try { g = store.allNodes() } catch (e) { return { ok: false, error: String(e?.message || e) } }
  const nodes = g?.nodes || []
  const mem = nodes.filter(n => n.kind === 'memory')
  const now = Date.now()
  const DAY = 86400000
  const byRegion = {}
  let stale = 0, faint = 0, neverTouched = 0
  const oldOnes = []
  for (const n of mem) {
    byRegion[n.region] = (byRegion[n.region] || 0) + 1
    const ts = new Date(n.updated_at || n.created_at || 0).getTime() || 0
    const age = ts ? (now - ts) / DAY : 999
    if (n.status === 'active' && age > 30) stale++
    if (n.strength != null && n.strength < 0.25) faint++
    if (!n.updated_at && !n.created_at) neverTouched++
    if (age > 30) oldOnes.push({ id: n.id, title: n.title || n.label, days: Math.round(age) })
  }
  const recent7 = mem.filter(n => (now - (new Date(n.updated_at || n.created_at || 0).getTime() || 0)) < 7 * DAY).length
  const emptyRegions = Object.entries(byRegion).filter(([, c]) => c === 0).map(([k]) => k)
  const ALL_REGIONS = ['cortex', 'hippo', 'soul', 'projects', 'review', 'topics']
  const missing = ALL_REGIONS.filter(k => !byRegion[k])
  const advice = []
  if (recent7 === 0) advice.push('近 7 天没有任何新记忆写入 —— 检查 meow-memory 是否在会话里真的被触发')
  if (missing.length) advice.push('这些分区还是空的：' + missing.join('、') + '（用「编辑」页补一条即可点亮）')
  if (stale > 0) advice.push(`有 ${stale} 条记忆超过 30 天没更新，可在统计页批量置为 stale`)
  if (faint > 0) advice.push(`有 ${faint} 条记忆强度低于 0.25，接近遗忘`)
  if (!advice.length) advice.push('记忆库状态良好，继续正常使用即可')
  oldOnes.sort((a, b) => b.days - a.days)
  return {
    ok: true,
    db: String(store.dbpath || '').replaceAll('\\', '/'),
    db_mb: (() => { try { return Math.round(statSync(store.dbpath).size / 1048576 * 100) / 100 } catch { return null } })(),
    total_nodes: nodes.length,
    memories: mem.length,
    recent_7d: recent7,
    stale_30d: stale,
    faint,
    by_region: byRegion,
    oldest: oldOnes.slice(0, 8),
    advice,
    checked_at: new Date().toISOString(),
  }
}

// ── 每日快照 ──
export function snapshotDir(store) {
  const db = String(store.dbpath || '')
  return join(dirname(db), 'snapshots')
}

export function listSnapshots(store) {
  const dir = snapshotDir(store)
  if (!existsSync(dir)) return { ok: true, dir: dir.replaceAll('\\', '/'), files: [] }
  const files = readdirSync(dir)
    .filter(f => f.endsWith('.db'))
    .map(f => {
      const st = statSync(join(dir, f))
      return { name: f, size: st.size, mtime: st.mtimeMs }
    })
    .sort((a, b) => b.mtime - a.mtime)
  return { ok: true, dir: dir.replaceAll('\\', '/'), files }
}

export function snapshotDb(store, { force = false, keep = 14 } = {}) {
  const db = String(store.dbpath || '')
  if (!db || !existsSync(db)) return { ok: false, error: '记忆库文件不存在' }
  const dir = snapshotDir(store)
  mkdirSync(dir, { recursive: true })
  const day = new Date().toISOString().slice(0, 10)
  const target = join(dir, `memory-${day}.db`)
  if (existsSync(target) && !force) {
    return { ok: true, skipped: true, path: target.replaceAll('\\', '/'), reason: '今天已快照' }
  }
  try {
    const d = new DatabaseSync(db)
    try { d.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`) } finally { d.close() }
  } catch (e) {
    return { ok: false, error: '快照失败：' + String(e?.message || e) }
  }
  // 清理旧快照
  try {
    const files = readdirSync(dir).filter(f => f.endsWith('.db'))
      .map(f => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    for (const x of files.slice(keep)) { try { unlinkSync(join(dir, x.f)) } catch { /* noop */ } }
  } catch { /* noop */ }
  return { ok: true, path: target.replaceAll('\\', '/'), size: (() => { try { return statSync(target).size } catch { return 0 } })() }
}

export function autoSnapshotDaily(store, log) {
  const r = snapshotDb(store, { keep: 14 })
  log?.('info', `memory-brain 每日快照：${JSON.stringify(r)}`)
  return r
}