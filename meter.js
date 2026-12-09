/**
 * 用量与话费统计（小棉袄版）：多厂商多模型，按「每百万 token 单价」计费。
 *
 * 数据源：DSH 会话事件（session/event，assistant/message 附带 usage 五桶与
 * message.source.{provider,model}）。自带 speak 调用（无会话）在 speakOnce 里
 * 直接入账。任何模型未配置价格时只记 token 不计钱，面板会标注「未配置价格」。
 *
 * 价格匹配顺序：`provider/model` 精确 → `model` 裸名 → `provider/*` 通配 → 无。
 * 价格单位：元 / 1M tokens。账本按天滚动，存 dataDir/usage-ledger.json。
 */

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/** 内置兜底价（元/1M tokens）。以官方公示为准，可在设置里覆盖。 */
const PRICE_DEFAULTS = {
  'deepseek/deepseek-chat': { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0, reasoning: 0 },
  'deepseek/deepseek-reasoner': { input: 4, output: 16, cacheRead: 0.5, cacheWrite: 0, reasoning: 0 },
}

const BUCKETS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']
const DEDUP_WINDOW_MS = 10000

const normKey = (s) => String(s ?? '').trim().toLowerCase().replace(/^llm-/, '')
const dayKey = (t) => { const d = new Date(t || Date.now()); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }
const monthKey = (t) => dayKey(t).slice(0, 7)

function loadJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}
function atomicWriteJson(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(value), 'utf8')
    renameSync(tmp, file)
  } catch { /* 写不进去：下次再试 */ }
}
const dirname = (p) => { const i = String(p).replace(/\\/g, '/').lastIndexOf('/'); return i < 0 ? '.' : String(p).slice(0, i) }

export function createMeter({ dataDir, prices, log }) {
  const ledgerFile = join(dataDir, 'usage-ledger.json')
  const saved = loadJson(ledgerFile) || {}
  const days = saved.days && typeof saved.days === 'object' ? saved.days : {}
  const daysMap = days // summary() 里引用同一个账本
  const seen = new Map() // sessionId → Map(fingerprint → ts)
  let saveTimer = null
  const timers = []

  const saveSoon = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => { atomicWriteJson(ledgerFile, { version: 1, days }) }, 1500)
    timers.push(saveTimer)
  }

  /** 价格表：用户配置优先，其次内置兜底。匹配：exact → 裸 model → provider/* */
  function priceOf(provider, model) {
    const p = normKey(provider), m = String(model ?? '').trim()
    const table = Object.assign({}, PRICE_DEFAULTS, prices || {})
    const lower = {}
    for (const [k, v] of Object.entries(table)) lower[k.toLowerCase()] = v
    for (const k of [`${p}/${m}`, m, `${p}/*`]) {
      const v = lower[k.toLowerCase()]
      if (v && Number.isFinite(Number(v.output))) return v
    }
    return null
  }

  function costOf(buckets, price) {
    if (!price) return null
    let sum = 0
    for (const k of BUCKETS) sum += ((Number(buckets[k]) || 0) / 1e6) * (Number(price[k]) || 0)
    return Math.round(sum * 10000) / 10000
  }

  /** 去重：同会话同 (provider,model,五桶) 10s 窗口内只入账一次（包装路由转发对） */
  function dedup(sessionId, provider, model, buckets, t) {
    const fp = JSON.stringify([normKey(provider), String(model ?? ''), ...BUCKETS.map((k) => buckets[k] ?? 0)])
    const key = sessionId || ''
    let m = seen.get(key)
    if (!m) { m = new Map(); seen.set(key, m) }
    const last = m.get(fp)
    if (last !== undefined && t - last <= DEDUP_WINDOW_MS) return false
    m.set(fp, t)
    if (seen.size > 512) { const first = seen.keys().next().value; if (first !== key) seen.delete(first) }
    return true
  }

  /** 入账一条 usage。provider/model 来自 message.source；buckets 来自 event.data.usage */
  function bill({ sessionId = '', provider = '', model = '', buckets = {}, at = Date.now() }) {
    const b = {}
    for (const k of BUCKETS) b[k] = Math.max(0, Math.round(Number(buckets[k]) || 0))
    const total = BUCKETS.reduce((s, k) => s + b[k], 0)
    if (!total) return null
    const t = Number(at) > 0 ? Number(at) : Date.now()
    if (!dedup(sessionId, provider, model, b, t)) return null
    const prov = normKey(provider) || 'unknown'
    const key = `${prov}/${String(model || 'unknown')}`
    const price = priceOf(prov, model)
    const cost = costOf(b, price)
    const dk = dayKey(t)
    const day = days[dk] || (days[dk] = { calls: 0, tokens: 0, cost: 0, unpriced: [], sources: {} })
    day.calls += 1
    day.tokens += total
    const s = day.sources[key] || (day.sources[key] = { calls: 0, tokens: 0, cost: 0 })
    s.calls += 1; s.tokens += total
    if (cost !== null) {
      day.cost = Math.round((day.cost + cost) * 10000) / 10000
      s.cost = Math.round((s.cost + cost) * 10000) / 10000
    } else if (!day.unpriced.includes(key)) day.unpriced.push(key)
    saveSoon()
    return { day: dk, key, tokens: total, cost, provider: prov, model }
  }

  /** 汇总：今日 + 本月（账本里同月各天相加） */
  function summary(now = Date.now()) {
    const dk = dayKey(now), mk = monthKey(now)
    const today = days[dk] || { calls: 0, tokens: 0, cost: 0, unpriced: [], sources: {} }
    let monthCost = 0, monthCalls = 0, monthTokens = 0
    for (const [k, d] of Object.entries(days)) {
      if (!k.startsWith(mk)) continue
      monthCost += d.cost || 0; monthCalls += d.calls || 0; monthTokens += d.tokens || 0
    }
    const rows = Object.entries(today.sources || {})
      .map(([k, v]) => ({ source: k, calls: v.calls, tokens: v.tokens, cost: v.cost }))
      .sort((a, b) => (b.cost - a.cost) || (b.tokens - a.tokens))
    // 最近 14 天账本（费用仪表盘用）
    const days = Object.keys(daysMap)
      .sort()
      .reverse()
      .slice(0, 14)
      .map((k) => ({ date: k, calls: daysMap[k].calls || 0, tokens: daysMap[k].tokens || 0, cost: daysMap[k].cost || 0 }))
    return {
      schema: 'deskmate/meter/v1', today: dk,
      todayCalls: today.calls, todayTokens: today.tokens, todayCost: today.cost,
      unpriced: today.unpriced || [],
      monthCost: Math.round(monthCost * 10000) / 10000, monthCalls, monthTokens,
      rows, days, lastUpdate: Date.now(),
    }
  }

  /** 保留最近 180 天账本 */
  function prune() {
    const cutoff = dayKey(Date.now() - 180 * 86400000)
    for (const k of Object.keys(days)) if (k < cutoff) delete days[k]
    saveSoon()
  }
  prune()
  timers.push(setInterval(prune, 6 * 3600e3))

  function dispose() { for (const t of timers) clearInterval(t); clearTimeout(saveTimer); atomicWriteJson(ledgerFile, { version: 1, days }) }

  return { bill, summary, dispose }
}
