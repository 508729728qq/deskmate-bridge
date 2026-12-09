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

/**
 * 内置兜底价（CNY/1M tokens，按官方 USD 价 × usdCny 汇率折算，可在设置里覆盖）。
 * 官方来源：https://api-docs.deepseek.com/quick_start/pricing（2026-12 抓取）
 *   deepseek-flash：谷 输入$0.15 / 输出$0.6 / 缓存读$0.003；峰（=2×谷）$0.3 / $1.2 / $0.006
 *   deepseek-v4-pro：谷 $0.66 / $1.98 / $0.022；峰 $1.32 / $3.96 / $0.044
 * 峰时：UTC 01:00–04:00、06:00–10:00，周一至周五（法定节假日除外）；其余谷价（半价）。
 */
const PRICE_DEFAULTS = {
  'deepseek/deepseek-flash': {
    input: 1.08, output: 4.32, cacheRead: 0.0216, cacheWrite: 0, reasoning: 0,   // 谷 = $0.15/0.6/0.003 × 7.2
    peak: { input: 2.16, output: 8.64, cacheRead: 0.0432, cacheWrite: 0, reasoning: 0 },  // 峰
  },
  'deepseek/deepseek-v4-pro': {
    input: 4.752, output: 14.256, cacheRead: 0.1584, cacheWrite: 0, reasoning: 0,  // 谷
    peak: { input: 9.504, output: 28.512, cacheRead: 0.3168, cacheWrite: 0, reasoning: 0 },  // 峰
  },
  // z.ai（智谱）官方价：https://docs.z.ai/guides/overview/pricing（2026-12 抓取，USD×7.2）
  // GLM-5.3-Flash: 输入 $0.15 / 缓存读 $0.03 / 输出 $0.50（无峰谷）
  'zai/glm-5.3-flash': { input: 1.08, output: 3.6, cacheRead: 0.216, cacheWrite: 0, reasoning: 0 },
  'zai/glm-5.3-flashx': { input: 2.664, output: 9, cacheRead: 0.54, cacheWrite: 0, reasoning: 0 },
  'zai/glm-5.3': { input: 10.08, output: 31.68, cacheRead: 1.872, cacheWrite: 0, reasoning: 0 },
  'zai/glm-5.4': { input: 10.08, output: 31.68, cacheRead: 1.872, cacheWrite: 0, reasoning: 0 },
}

/** DeepSeek 官方峰谷判定（谷价模型也适用于 deepseek-account / 空厂商）。法定节假日按谷计的列表未内置。 */
const DEEPSEEK_PROVIDERS = new Set(['deepseek', 'deepseek-account', 'deepseek-official', ''])
const PEAK_UTC = [{ start: 1, end: 4 }, { start: 6, end: 10 }]
function isDeepseekPeak(atMs) {
  const d = new Date(atMs)
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return false // 周末全天谷价
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60
  return PEAK_UTC.some((w) => hour >= w.start && hour < w.end)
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
  const seen = new Map() // sessionId → Map(fingerprint → ts)
  let saveTimer = null
  const timers = []

  const saveSoon = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => { atomicWriteJson(ledgerFile, { version: 1, days }) }, 1500)
    timers.push(saveTimer)
  }

  /** 价格表：用户配置优先，其次内置兜底。匹配：exact → 裸 model → provider/* → deepseek 族别名 */
  function priceOf(provider, model) {
    const p = normKey(provider), m = String(model ?? '').trim()
    const table = Object.assign({}, PRICE_DEFAULTS, prices || {})
    const lower = {}
    for (const [k, v] of Object.entries(table)) lower[k.toLowerCase()] = v
    // deepseek-account / deepseek-official / 空厂商 都归到官方价族（键写 deepseek/model）
    const fam = DEEPSEEK_PROVIDERS.has(p) ? [`deepseek/${m}`, 'deepseek/*'] : []
    for (const k of [`${p}/${m}`, m, `${p}/*`, ...fam]) {
      const v = lower[k.toLowerCase()]
      if (v && Number.isFinite(Number(v.output))) return v
    }
    return null
  }

  function costOf(buckets, price, provider, atMs) {
    if (!price) return null
    // DeepSeek 峰谷：调用时刻在峰时窗口 → 用 entry.peak 价；谷时 → 基础价
    let rate = price
    if (price.peak && DEEPSEEK_PROVIDERS.has(normKey(provider))) {
      rate = isDeepseekPeak(atMs) ? price.peak : price
    }
    let sum = 0
    for (const k of BUCKETS) sum += ((Number(buckets[k]) || 0) / 1e6) * (Number(rate[k]) || 0)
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
    const cost = costOf(b, price, prov, t)
    const dk = dayKey(t)
    const day = days[dk] || (days[dk] = { calls: 0, tokens: 0, cost: 0, unpriced: [], sources: {} })
    day.calls += 1
    day.tokens += total
    const s = day.sources[key] || (day.sources[key] = { calls: 0, tokens: 0, cost: 0, priced: false, b: {} })
    s.calls += 1; s.tokens += total
    for (const k of BUCKETS) s.b[k] = (s.b[k] || 0) + b[k]
    if (cost !== null) {
      s.priced = true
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
    // 逐源行：已计价用累计费用；当时未计价但现在配了价格的（如后补价表），
    // 按该源累计的五桶用量补算（平价模型精确；峰谷模型用当前相位近似）。
    const rows = Object.entries(today.sources || {}).map(([k, v]) => {
      if (v.priced || Number(v.cost) > 0) return { source: k, calls: v.calls, tokens: v.tokens, cost: v.cost } // 已计价（含旧账本格式）
      const slash = k.indexOf('/')
      const prov = slash > 0 ? k.slice(0, slash) : k
      const model = slash > 0 ? k.slice(slash + 1) : ''
      const price = priceOf(prov, model)
      if (price && v.b) {
        const c = costOf(v.b, price, prov, now)
        if (c !== null) return { source: k, calls: v.calls, tokens: v.tokens, cost: c, repriced: true }
      }
      return { source: k, calls: v.calls, tokens: v.tokens, cost: null }
    }).sort((a, b) => ((b.cost || 0) - (a.cost || 0)) || (b.tokens - a.tokens))
    // 补算出的费用也要进今日/本月合计
    let repricedExtra = 0
    for (const r of rows) if (r.repriced) repricedExtra += r.cost
    const todayCost = Math.round((today.cost + repricedExtra) * 10000) / 10000
    monthCost = Math.round((monthCost + repricedExtra) * 10000) / 10000
    // 最近 14 天账本（费用仪表盘用）；注意不能叫 days——外层 days 是账本本体（TDZ）
    const dayList = Object.keys(days)
      .sort()
      .reverse()
      .slice(0, 14)
      .map((k) => {
        const d = days[k]
        // 逐日费用同样处理「后补价格」：未计入的源按累计五桶补算
        let extra = 0
        for (const [src, v] of Object.entries(d.sources || {})) {
          if (v.priced) continue
          const slash = src.indexOf('/')
          const prov = slash > 0 ? src.slice(0, slash) : src
          const model = slash > 0 ? src.slice(slash + 1) : ''
          const price = priceOf(prov, model)
          if (price && v.b) {
            const c = costOf(v.b, price, prov, now)
            if (c !== null) extra += c
          }
        }
        return { date: k, calls: d.calls || 0, tokens: d.tokens || 0, cost: Math.round(((d.cost || 0) + extra) * 10000) / 10000 }
      })
    return {
      schema: 'deskmate/meter/v1', today: dk,
      todayCalls: today.calls, todayTokens: today.tokens, todayCost,
      unpriced: (today.unpriced || []).filter((k) => !priceOf(k.split('/')[0], k.split('/').slice(1).join('/'))),
      monthCost, monthCalls, monthTokens,
      rows, days: dayList, currency: 'CNY', lastUpdate: Date.now(),
    }
  }

  /** 保留最近 180 天账本 */
  function prune() {
    const cutoff = dayKey(Date.now() - 180 * 86400000)
    for (const k of Object.keys(days)) if (k < cutoff) delete days[k]
    saveSoon()
  }
  prune()
  const pruneTimer = setInterval(prune, 6 * 3600e3)
  if (pruneTimer.unref) pruneTimer.unref()
  timers.push(pruneTimer)

  function dispose() { for (const t of timers) clearInterval(t); clearTimeout(saveTimer); atomicWriteJson(ledgerFile, { version: 1, days }) }

  return { bill, summary, dispose }
}
