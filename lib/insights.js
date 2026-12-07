// lib/insights.js —— 记忆星脑 v9「洞察层」
//
// 三块能力，都不改星图主逻辑，独立成文件：
//   ① 混合检索 hybridSearch  —— 借 dsh-knowledge 的 BM25+融合思路、dsh-mneme 的四路召回、memory-eternal 的去冗余
//   ② 记忆脉搏 pulse         —— 借 sedimem 的「今日变化」，外加按小时热力
//   ③ 卫生趋势 hygiene       —— 借 sedimem 的「卫生趋势」，数据源直接用我们自己的每日快照（比它更真实：能画历史曲线）
//   ④ 关系边补全 extraLinks  —— 借 graph-memory 的「带类型的图节点与关系边」、ReMe 的双链、dsh-fish-memory 的衰减
//
// 设计红线：memory.db 仍是唯一主源，本文件只做索引与观测，不改表结构、不搬数据。
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const FTS = 'nebula_fts'
const DAY = 86400000
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const FTS_META_KEY = 'fts_v9'

// ─────────────────────────── 中文友好的切词 ───────────────────────────
// unicode61 分词器不切中文，整句会变成一个 token。这里自己预切：
// 中文按「单字 + 双字」展开，英文按词，全部塞进 seg 列 ——
// 于是搜「记忆」能命中「记忆库」，搜「插件」能命中「插件生态」。
export function segText(input) {
  const s = String(input || '').toLowerCase()
  const out = []
  let cjk = ''
  let word = ''
  const pushCjk = () => {
    if (!cjk) return
    for (let i = 0; i < cjk.length; i += 1) {
      out.push(cjk[i])
      if (i + 1 < cjk.length) out.push(cjk.slice(i, i + 2))
    }
    cjk = ''
  }
  const pushWord = () => { if (word) { out.push(word); word = '' } }
  for (const ch of s) {
    if (CJK.test(ch)) { pushWord(); cjk += ch; continue }
    if (/[a-z0-9]/.test(ch)) { pushCjk(); word += ch; continue }
    pushWord(); pushCjk()
  }
  pushWord(); pushCjk()
  return out.join(' ')
}

function segTerms(q) {
  return segText(q).split(' ').filter(Boolean).slice(0, 40)
}

// ─────────────────────────── ① 索引与混合检索 ───────────────────────────

/** 建表 + 指纹校验，只在数据变了的时候重建（meow-memory 会自己写库，指纹能捕获） */
export function ensureFtsIndex(store, { force = false } = {}) {
  const con = store.con
  const tables = store.tables || []
  let created = false
  if (!con.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(FTS)) {
    con.exec(`CREATE VIRTUAL TABLE ${FTS} USING fts5(id UNINDEXED, level UNINDEXED, seg, tokenize='unicode61')`)
    created = true
  }
  let rows = 0
  let stamp = 0
  for (const lv of tables) {
    const r = con.prepare(`SELECT COUNT(*) c, MAX(COALESCE(updated_at, created_at, 0)) m FROM ${lv}`).get()
    rows += Number(r.c) || 0
    stamp = Math.max(stamp, Number(r.m) || 0)
  }
  const indexed = Number(con.prepare(`SELECT COUNT(*) c FROM ${FTS}`).get().c) || 0
  let meta = {}
  try { meta = (store.nebula.read() || {})[FTS_META_KEY] || {} } catch { /* noop */ }
  const fresh = created || indexed !== rows || meta.rows !== rows || meta.stamp !== stamp
  if (force || fresh) rebuildFts(store, rows, stamp)
  return { ok: true, rows, indexed: force || fresh ? rows : indexed, rebuilt: force || fresh, built_at: Date.now() }
}

function rebuildFts(store, rows, stamp) {
  const con = store.con
  const tables = store.tables || []
  con.exec('BEGIN')
  try {
    con.exec(`DELETE FROM ${FTS}`)
    const ins = con.prepare(`INSERT INTO ${FTS}(id, level, seg) VALUES (?, ?, ?)`)
    for (const lv of tables) {
      for (const r of con.prepare(`SELECT * FROM ${lv}`).all()) {
        const title = r.title ?? ''
        const content = r.content ?? ''
        const kw = r.keywords ?? ''
        const proj = r.project ?? ''
        ins.run(String(r.id), lv, segText(`${title} ${content} ${kw} ${proj}`))
      }
    }
    con.exec('COMMIT')
  } catch (e) {
    try { con.exec('ROLLBACK') } catch { /* noop */ }
    throw e
  }
  try { store.nebula.patch({ [FTS_META_KEY]: { rows, stamp, at: Date.now() } }) } catch { /* noop */ }
}

function ftsRows(store, q, cap = 240) {
  const terms = segTerms(q)
  // 只用「双字/整词」做检索词。单字（显/卡/的）命中面太宽，
  // 会把一堆无关记忆拉进来，所以单字一律不参与 FTS，只在最后的词面兜底里用。
  const words = terms.filter(x => x.length > 1).slice(0, 8)
  if (!words.length) return []
  const expr = words.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ')
  try {
    ensureFtsIndex(store)
    return store.con
      .prepare(`SELECT id, level, bm25(${FTS}) AS score FROM ${FTS} WHERE ${FTS} MATCH ? ORDER BY score LIMIT ?`)
      .all(expr, cap)
  } catch {
    return []
  }
}

/** 两个字符串的相似度（中文双字组 Jaccard），用于 MMR 去冗余 */
function jaccard(a, b) {
  const set = s => {
    const t = String(s || '').replace(/\s+/g, '')
    const out = new Set()
    for (let i = 0; i < t.length; i += 1) {
      out.add(t[i])
      if (i + 1 < t.length) out.add(t.slice(i, i + 2))
    }
    return out
  }
  const A = set(a), B = set(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const x of A) if (B.has(x)) inter += 1
  return inter / (A.size + B.size - inter)
}

/**
 * 混合检索：FTS5/BM25 词面分 + 关键词模糊命中 + 强度/重要性/新鲜度先验，
 * 用 RRF（倒数排名融合）合成，末端用 MMR 去冗余。
 * 不联网、不调模型，纯 SQLite 本地完成。
 */
export function hybridSearch(store, q, { level = '', status = '', region = '', limit = 200 } = {}) {
  const query = String(q || '').trim()
  if (!query) return store.search('', level, status, region, limit)

  const g = store.allNodes()
  const byId = new Map(g.nodes.map(n => [n.id, n]))
  const wantLevels = level ? new Set(String(level).split(',').map(s => s.trim())) : null
  const wantRegions = region ? new Set(String(region).split(',').map(s => s.trim())) : null

  const pass = n => {
    if (!n) return false
    const key = n.kind === 'memory' ? n.level : n.kind
    if (wantLevels && !wantLevels.has(key)) return false
    if (wantRegions && !wantRegions.has(n.region)) return false
    if (status && n.status !== status) return false
    return true
  }

  const K = 60
  const score = new Map()
  const add = (id, s) => score.set(id, (score.get(id) || 0) + s)

  // 词面覆盖（比排名更可靠）：标题 > 关键词 > 正文
  const like = query.toLowerCase()
  const strong = segTerms(query).filter(t => t.length > 1)
  const cover = n => {
    const title = String(n.title || '').toLowerCase()
    const kws = (n.keywords || []).map(k => String(k).toLowerCase()).join(' ')
    const body = String(n.content || '').toLowerCase()
    let hit = 0, where = 0
    for (const t of strong) {
      if (title.includes(t)) { hit += 1; where = Math.max(where, 3); continue }
      if (kws.includes(t)) { hit += 1; where = Math.max(where, 2); continue }
      if (body.includes(t)) { hit += 1; where = Math.max(where, 1) }
    }
    if (!strong.length || (hit === 0 && body.includes(like))) { hit = 1; where = Math.max(where, 1) }
    return { ratio: strong.length ? hit / strong.length : 1, where }
  }

  let ftsHit = 0
  if (store.tables && store.tables.length) {
    const rows = ftsRows(store, query)
    ftsHit = rows.length
    rows.forEach((r, i) => {
      const n = byId.get(String(r.id))
      if (!pass(n)) return
      const c = cover(n)
      // FTS 命中了但字段里没算到（例如关键词列命中）时给个及格底分，避免排在末位
      const ratio = c.ratio || 0.6
      const where = c.where || 1
      add(r.id, 0.9 * ratio + 0.42 * where + 0.5 / (K + i + 1))
    })
  }

  // 词面兜底（只认双字以上的词，单字太吵）
  const lexical = []
  for (const n of g.nodes) {
    if (!pass(n)) continue
    const c = cover(n)
    if (c.ratio < 1) continue
    lexical.push(n)
  }
  lexical.sort((a, b) => (b.updated_at || b.created_at) - (a.updated_at || a.created_at))
  lexical.forEach((n, i) => add(n.id, 0.35 / (K + i + 1)))

  const items = []
  for (const [id, s] of score) {
    const n = byId.get(id)
    if (!n) continue
    const prior = 0.16 * (n.strength ?? 0.5) + 0.06 * Math.min(Number(n.importance) || 1, 4) / 4
    items.push({ ...n, score: Math.round((s + prior) * 1e4) / 1e4 })
  }
  items.sort((a, b) => b.score - a.score)

  // MMR 去冗余：标题高度重复的只留排名最高那条
  const kept = []
  for (const it of items) {
    if (kept.some(k => jaccard(k.title || k.label, it.title || it.label) > 0.72)) continue
    kept.push(it)
    if (kept.length >= Math.max(1, Math.min(Number(limit) || 200, 800))) break
  }

  return {
    items: kept,
    total: kept.length,
    mode: ftsHit ? 'hybrid' : 'lexical',
    fts_hits: ftsHit,
    query,
  }
}

/** 索引进度的自检接口用 */
export function ftsStatus(store) {
  try {
    ensureFtsIndex(store)
    const meta = (store.nebula.read() || {})[FTS_META_KEY] || {}
    return { ok: true, table: FTS, rows: Number(store.con.prepare(`SELECT COUNT(*) c FROM ${FTS}`).get().c) || 0, built_at: meta.at || null }
  } catch (e) {
    return { ok: false, error: String(e?.message || e) }
  }
}

// ─────────────────────────── ② 记忆脉搏（今日变化） ───────────────────────────

function dayStart(ts) {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
function ymd(ts) {
  const d = new Date(ts)
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function pulse(store) {
  const mem = store.allMemories()
  const now = Date.now()
  const today = dayStart(now)
  const nodes = mem

  let createdToday = 0, updatedToday = 0, recalledToday = 0
  const byRegion = {}
  const recentHits = []
  for (const n of nodes) {
    const c = Number(n.created_at) || 0
    const u = Number(n.updated_at) || 0
    const a = Number(n.last_accessed_at) || 0
    const touched = Math.max(c, u, a)
    if (touched >= today) byRegion[n.region] = (byRegion[n.region] || 0) + 1
    if (c >= today) createdToday += 1
    if (u >= today && c < today) updatedToday += 1
    if (a >= today) {
      recalledToday += 1
      recentHits.push({ id: n.id, title: n.title || n.label, level: n.level, region: n.region, at: a, hit_count: n.hit_count })
    }
  }
  recentHits.sort((a, b) => b.at - a.at)

  // 近 24 小时按小时热力（写入 vs 召回）
  const hourly = []
  const h0 = now - 23 * 3600000
  for (let i = 0; i < 24; i += 1) {
    const s = h0 + i * 3600000
    hourly.push({ hour: new Date(s).getHours(), write: 0, recall: 0 })
  }
  for (const n of nodes) {
    const c = Number(n.created_at) || 0
    const u = Number(n.updated_at) || 0
    const a = Number(n.last_accessed_at) || 0
    for (const t of [c, u]) {
      if (t < h0) continue
      const idx = Math.floor((t - h0) / 3600000)
      if (idx >= 0 && idx < 24) hourly[idx].write += 1
    }
    if (a >= h0) {
      const idx = Math.floor((a - h0) / 3600000)
      if (idx >= 0 && idx < 24) hourly[idx].recall += 1
    }
  }

  // 近 14 天序列
  const series = []
  for (let i = 13; i >= 0; i -= 1) {
    const s = dayStart(now - i * DAY)
    const e = s + DAY
    let created = 0, updated = 0, recalled = 0
    for (const n of nodes) {
      const c = Number(n.created_at) || 0
      const u = Number(n.updated_at) || 0
      const a = Number(n.last_accessed_at) || 0
      if (c >= s && c < e) created += 1
      if (u >= s && u < e && !(c >= s && c < e)) updated += 1
      if (a >= s && a < e) recalled += 1
    }
    series.push({ day: ymd(s), created, updated, recalled })
  }

  const last7 = series.slice(-7).reduce((a, x) => a + x.created + x.updated, 0)
  const prev7 = series.slice(0, 7).reduce((a, x) => a + x.created + x.updated, 0)
  const total = nodes.length
  const activeTotal = nodes.filter(n => n.status === 'active').length

  // 侧车里的业务事件（读写/召回/同步），只读不清空
  let events = []
  try { events = (store.nebula.read().events || []).slice(-30) } catch { /* noop */ }

  return {
    ok: true,
    today: ymd(today),
    total,
    active_total: activeTotal,
    today_sum: { created: createdToday, updated: updatedToday, recalled: recalledToday },
    by_region_today: byRegion,
    hourly,
    series,
    week_delta: { last7, prev7, delta: last7 - prev7 },
    recent_hits: recentHits.slice(0, 12),
    events,
    checked_at: new Date().toISOString(),
  }
}

// ─────────────────────────── ③ 卫生趋势 ───────────────────────────

const LEVELS = ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rules']
const HALF_BASE_DAYS = 3
const IMMUNE_LEVELS = new Set(['rules', 'user', 'soul'])

function strengthOf(importance, hit, refTs, now) {
  const imp = Math.min(Math.max(Number(importance) || 1, 1), 4)
  const half = HALF_BASE_DAYS * 2 ** (imp - 1)
  const ageDays = refTs ? Math.max(0, (now - refTs) / DAY) : 0
  let s = 0.5 ** (ageDays / half)
  const hc = Number(hit) || 0
  if (hc > 0) s = Math.min(1, s * (1 + 0.05 * Math.min(hc, 20)))
  return s
}

/** 从一个库里抽出同口径的体检指标（今天的实时库和每日快照都用这一套算，曲线才可比） */
function metricsOf(con, now) {
  const names = new Set(con.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
  const lvs = LEVELS.filter(lv => names.has(lv))
  let total = 0, active = 0, archived = 0, sumStrength = 0, faint = 0, stale30 = 0, fresh7 = 0, recalled30 = 0, withKw = 0
  const byRegion = {}
  for (const lv of lvs) {
    for (const r of con.prepare(`SELECT * FROM ${lv}`).all()) {
      total += 1
      const st = r.status ?? 'active'
      if (st === 'active') active += 1
      if (st === 'archived') archived += 1
      const imm = IMMUNE_LEVELS.has(lv)
      const ref = Math.max(Number(r.created_at) || 0, Number(r.updated_at) || 0, Number(r.last_accessed_at) || 0)
      const s = imm ? 1 : strengthOf(r.importance, r.hit_count, ref, now)
      sumStrength += s
      if (!imm && s < 0.25) faint += 1
      const age = ref ? (now - ref) / DAY : 999
      if (st === 'active' && age > 30) stale30 += 1
      if (ref && (now - ref) <= 7 * DAY) fresh7 += 1
      const a = Number(r.last_accessed_at) || 0
      if (a && (now - a) <= 30 * DAY) recalled30 += 1
      let kw = r.keywords
      try { kw = JSON.parse(String(kw || '[]')) } catch { kw = [] }
      if (Array.isArray(kw) && kw.length) withKw += 1
      const region = { rules: 'cortex', fact: 'hippo', user: 'soul', soul: 'soul', project: 'projects', lesson: 'review', topic: 'topics' }[lv] || lv
      byRegion[region] = (byRegion[region] || 0) + 1
    }
  }
  const avgStrength = total ? sumStrength / total : 0
  const freshRatio = total ? fresh7 / total : 0
  const activeRatio = total ? active / total : 0
  const recallRatio = total ? recalled30 / total : 0
  const coverage = Object.keys(byRegion).length / 7
  const integrity = total ? withKw / total : 0
  const score = Math.round(100 * (0.22 * freshRatio + 0.24 * avgStrength + 0.18 * recallRatio + 0.14 * coverage + 0.12 * integrity + 0.10 * activeRatio))
  return {
    total, active, archived,
    avg_strength: Math.round(avgStrength * 1e4) / 1e4,
    faint, stale_30d: stale30, fresh_7d: fresh7, recalled_30d: recalled30,
    with_keywords: withKw, by_region: byRegion,
    sub: {
      fresh: Math.round(freshRatio * 100), strength: Math.round(avgStrength * 100),
      recall: Math.round(recallRatio * 100), coverage: Math.round(coverage * 100),
      integrity: Math.round(integrity * 100), active: Math.round(activeRatio * 100),
    },
    score,
  }
}

export function hygiene(store) {
  const now = Date.now()
  let live
  try { live = metricsOf(store.con, now) } catch (e) { return { ok: false, error: String(e?.message || e) } }

  // 历史曲线来自每日快照（v8 建的），这是我们比 sedimem 多出来的一手数据
  const dir = join(dirname(String(store.dbpath || '')), 'snapshots')
  const history = []
  const today = ymd(now)
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter(x => x.endsWith('.db')).sort()) {
      const day = f.replace(/^memory-/, '').replace(/\.db$/, '')
      if (day >= today) continue // 今天用真实 live 数据，避免同一天出现两个点
      try {
        const d = new DatabaseSync(join(dir, f), { readOnly: true })
        try { history.push({ day, ...metricsOf(d, now) }) } finally { d.close() }
      } catch { /* 坏快照跳过 */ }
    }
  }
  history.push({ day: today, live: true, ...live })

  // 与上一份快照比，涨了还是掉了
  let trend = null
  if (history.length >= 2) {
    const a = history[history.length - 2], b = history[history.length - 1]
    trend = { score: b.score - a.score, total: b.total - a.total, avg_strength: Math.round((b.avg_strength - a.avg_strength) * 1e4) / 1e4, since: a.day }
  }

  const issues = []
  if (!live.total) issues.push({ level: 'error', text: '记忆库是空的 —— 先让 meow-memory 记录几条' })
  if (live.fresh_7d === 0) issues.push({ level: 'warn', text: '近 7 天没有任何新增或更新 —— meow-memory 可能没被真正触发' })
  if (live.faint > 0) issues.push({ level: 'warn', text: `${live.faint} 条强度低于 0.25，正在滑向遗忘曲线末端` })
  if (live.stale_30d > 0) issues.push({ level: 'info', text: `${live.stale_30d} 条超过 30 天没动过，可以考虑归档` })
  if (live.with_keywords < live.total * 0.6) issues.push({ level: 'info', text: `只有 ${live.with_keywords}/${live.total} 条带关键词 —— 关键词是检索的抓手，建议补齐` })
  const emptyRegions = ['cortex', 'hippo', 'soul', 'projects', 'review', 'topics'].filter(k => !live.by_region[k])
  if (emptyRegions.length) issues.push({ level: 'info', text: '这些分区还空着：' + emptyRegions.join('、') })
  if (!issues.length) issues.push({ level: 'ok', text: '记忆库状态健康，按现在的节奏继续用就行' })

  const dbmb = (() => { try { return Math.round(statSync(store.dbpath).size / 1048576 * 100) / 100 } catch { return null } })()

  return {
    ok: true,
    db: String(store.dbpath || '').replaceAll('\\', '/'),
    db_mb: dbmb,
    live,
    history,
    trend,
    issues,
    snapshot_dir: dir.replaceAll('\\', '/'),
    checked_at: new Date().toISOString(),
  }
}

// ─────────────────────────── ④ 关系边补全 ───────────────────────────

/**
 * 在原有 belong/step/depend/proj 之外，补三类带类型的关系边：
 *   kw   —— 关键词共现（≥2 个共同关键词）
 *   sim  —— 标题/内容高度相似（Jaccard ≥ 0.5，同分区才算）
 *   time —— 同分区内写入时间相近（≤ 6 小时）
 * 全部限量，避免 209 条记忆把图织成毛线球。
 */
export function extraLinks(nodes, links, { maxKw = 320, maxSim = 200, maxTime = 120 } = {}) {
  const mems = nodes.filter(n => n.kind === 'memory' && n.status !== 'archived')
  const seen = new Set()
  const key = (a, b, t) => `${t}|${a < b ? a : b}|${a < b ? b : a}`
  for (const l of links) seen.add(key(l.a, l.b, l.type))
  const out = []
  const push = (a, b, type, weight = 1) => {
    const k = key(a, b, type)
    if (seen.has(k)) return false
    seen.add(k)
    out.push({ a, b, type, w: weight })
    return true
  }

  // ① 关键词共现
  const kwIdx = new Map()
  for (const n of mems) {
    for (const k of (n.keywords || []).slice(0, 12)) {
      const t = String(k).trim().toLowerCase()
      if (!t) continue
      if (!kwIdx.has(t)) kwIdx.set(t, [])
      kwIdx.get(t).push(n.id)
    }
  }
  const pairHits = new Map()
  for (const [, ids] of kwIdx) {
    if (ids.length < 2 || ids.length > 14) continue
    for (let i = 0; i < ids.length; i += 1)
      for (let j = i + 1; j < ids.length; j += 1) {
        const k = ids[i] < ids[j] ? ids[i] + '|' + ids[j] : ids[j] + '|' + ids[i]
        pairHits.set(k, (pairHits.get(k) || 0) + 1)
      }
  }
  const kwPairs = [...pairHits.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1])
  for (const [k, c] of kwPairs) {
    if (out.filter(x => x.type === 'kw').length >= maxKw) break
    const [a, b] = k.split('|')
    push(a, b, 'kw', Math.min(3, c))
  }

  // ② 高相似（同分区，标题为主）
  let sim = 0
  for (let i = 0; i < mems.length && sim < maxSim; i += 1) {
    for (let j = i + 1; j < mems.length && sim < maxSim; j += 1) {
      if (mems[i].region !== mems[j].region) continue
      const j2 = jaccard(mems[i].title || mems[i].label, mems[j].title || mems[j].label)
      if (j2 >= 0.5) { if (push(mems[i].id, mems[j].id, 'sim', Math.round(j2 * 10) / 10)) sim += 1 }
    }
  }

  // ③ 时间毗邻（同分区 6 小时内先后写入）
  const byRegion = {}
  for (const n of mems) {
    const t = Number(n.created_at) || 0
    if (!t) continue
    ;(byRegion[n.region] = byRegion[n.region] || []).push({ id: n.id, t })
  }
  let time = 0
  for (const arr of Object.values(byRegion)) {
    arr.sort((a, b) => a.t - b.t)
    for (let i = 1; i < arr.length && time < maxTime; i += 1) {
      if (arr[i].t - arr[i - 1].t <= 6 * 3600000) {
        if (push(arr[i - 1].id, arr[i].id, 'time', 1)) time += 1
      }
    }
  }

  return out
}
