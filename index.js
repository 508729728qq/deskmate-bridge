/**
 * 小棉袄桥接插件（@local/deskmate-bridge）
 *
 * 感知原则（附录A 铁律5）：只读 + 只摘要。仅使用工具名（L1 级感知），
 * 不读取工具参数、工具结果或对话原文。原文不出宿主进程。
 *
 * 输出：把工具活动聚合成「场景 + 活动分钟数」，POST 给本机运行的
 * 小棉袄 Electron 主进程 HTTP 桥（默认 127.0.0.1:57842，实际端口与
 * token 以 %APPDATA%\小棉袄\bridge-token.json 为准）。
 *
 * Phase 3「嘴」：另外开一个本机 speak 监听（端口与 token 写入
 * %APPDATA%\小棉袄\plugin-bridge.json），宠物本体把「事实+情绪+场景」
 * POST 过来，本插件用宿主的 ctx.llm（凭据不出宿主进程）生成台词纯文本
 * 返回。本插件不做任何数值计算，也不改宠物状态（架构原则：LLM 只决定
 * 「怎么说」，状态机决定「发生了什么」）。
 *
 * 容错承诺：任何失败都静默降级（宠物不在线 = 什么都不发生），
 * 绝不影响 DSH 宿主与 Agent 主链路。
 */

import { join, dirname } from 'node:path'
import { readFileSync, writeFileSync, renameSync, rmSync, existsSync, readdirSync, mkdirSync, unlinkSync, statSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createMeter } from './meter.js'

const CODE_TOOLS = new Set([
  'read', 'write', 'edit', 'glob', 'grep',
  'pwsh', 'bash', 'run_code',
  'workflow', 'subagent', 'subagent_fork', 'send_message',
  'working_directory', 'load_workspace_dependencies',
  'job_list', 'job_output', 'job_kill', 'list_agents',
  'acp_cache', 'acp_status', 'compress', 'decompress', 'search_context',
  'get_goal', 'update_goal', 'create_goal', 'list_subagent_models',
])

const DOC_TOOLS = new Set([
  'todo_write', 'skill', 'present',
  'web_search', 'advanced_search', 'multi_search', 'web_fetch',
  'research', 'cache_search', 'domain_search', 'platform_search',
  'video_search', 'weather', 'free_search_test', 'ask_user_question',
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
])

const SCENES = ['code', 'docs', 'write']

let Schema
try {
  // 宿主 node_modules 内置，包本身零依赖
  Schema = (await import('schemastery')).default
} catch {
  Schema = null
}

export const Config = Schema
  ? Schema.object({
      endpoint: Schema.string()
        .default('')
        .description('小棉袄桥接地址；留空则按 bridge-token.json 里的实际端口访问 127.0.0.1'),
      tokenPath: Schema.string()
        .default('')
        .description('bridge-token.json 路径；留空自动定位 %APPDATA%\\小棉袄'),
      defaultScene: Schema.union(['code', 'docs', 'write'])
        .default('code')
        .description('未识别工具的默认归类场景'),
      toolMap: Schema.dict(Schema.union(['code', 'docs', 'write']))
        .default({})
        .description('工具名 → 场景 的手工覆盖表'),
      minFlushMinutes: Schema.number()
        .min(1).max(30).step(1).default(3)
        .description('累计多少活动分钟后上报一次'),
      activeGapMs: Schema.number()
        .min(30000).max(3600000).step(1000).default(300000)
        .description('间隔超过该毫秒数视为活动中断（默认 5 分钟）'),
      capPerCallMs: Schema.number()
        .min(10000).max(600000).step(1000).default(120000)
        .description('单次工具调用计入的时长上限（默认 2 分钟）'),
      meter: Schema.boolean()
        .default(true)
        .description('统计会话用量与话费（多厂商多模型，推送到小棉袄展示）'),
      prices: Schema.dict(Schema.object({
        input: Schema.number().default(0).description('输入 元/1M tokens'),
        output: Schema.number().default(0).description('输出 元/1M tokens'),
        cacheRead: Schema.number().default(0).description('缓存读 元/1M tokens'),
        cacheWrite: Schema.number().default(0).description('缓存写 元/1M tokens'),
        reasoning: Schema.number().default(0).description('推理 元/1M tokens'),
      }))
        .default({})
        .description('价格表：键为 provider/model、model 或 provider/*（元/1M）。未配置价格的模型只记 token 不计钱'),
      costPushMs: Schema.number()
        .min(15000).max(3600000).step(1000).default(60000)
        .description('话费汇总推送给宠物的间隔（默认 60 秒）'),
      costAlertYuan: Schema.number()
        .min(0).max(1000).step(0.5).default(0)
        .description('今日话费超过该金额时让宠物播报一次（0 = 关闭）'),
    })
  : undefined

const MIN = 60000

/* ── Phase 3「嘴」：宿主 LLM 说话管道 ────────────────────────────── */

/** 调用身份与性质：稳定 ASCII，适配器可能靠它生成服务商载体。 */
const DESKMATE_SESSION = 'deskmate'
const DESKMATE_PURPOSE = 'deskmate-bubble'

/** llm 流的 usage 字段 → 计量五桶（兼容两种命名） */
function bucketsFromUsage(u) {
  if (!u) return null
  const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0)
  const b = {
    input: num(u.input ?? u.inputTokens ?? u.promptTokens),
    output: num(u.output ?? u.outputTokens ?? u.completionTokens),
    cacheRead: num(u.cacheRead ?? u.cacheReadTokens),
    cacheWrite: num(u.cacheWrite ?? u.cacheWriteTokens),
    reasoning: num(u.reasoning ?? u.reasoningTokens),
  }
  return BUCKETS_TOTAL(b) > 0 ? b : null
}
const BUCKETS_TOTAL = (b) => ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'].reduce((s, k) => s + (b[k] || 0), 0)

/**
 * 宿主 LLM 单次生成。只当传输管道：入参 system+user，出参纯文本。
 * 返回 {ok:true, text} 或 {ok:false, code, message}；绝不抛异常。
 */
/* ================= 「小艺」P0：语音指令通道 =================
 * 耳朵：ctx.speechToText（dsh-experimental-voice-input-bundle，本地 SenseVoice）
 * 大脑+手：ctx.agents（dsh-agent）→ 宠物专属会话 followup 注入 → whenIdle 取回答
 * 嘴：宠物侧已有 Edge TTS；本模块只负责「听到什么 → 交给谁 → 说了什么」
 * 安全：只监听 127.0.0.1 + Bearer token；高危工具仍受 DSH permission/approval 约束
 */
const PET_SESSION_PREFIX = 'deskmate-voice3-'

function speechOf(ctx) {
  try { return ctx.get('speechToText') || null } catch { return null }
}

function voiceStatus(ctx) {
  const st = speechOf(ctx)
  if (!st) return { ok: false, code: 'NO_ASR', message: '语音输入包未启用（插件管理里启用 Voice Input）' }
  try {
    const snap = st.snapshot()
    return {
      ok: true,
      providers: (snap.providers || []).map((p) => ({
        id: p.id, name: p.name, phase: p.preparation ? p.preparation.phase : 'ready', languages: p.languages,
      })),
      selection: snap.selection,
    }
  } catch (e) {
    return { ok: false, code: 'NO_ASR', message: String(e && e.message || e) }
  }
}

async function voicePrepare(ctx, body) {
  const st = speechOf(ctx)
  if (!st) return { ok: false, code: 'NO_ASR', message: '语音输入包未启用' }
  const snap = st.snapshot()
  const id = String(body.providerId || snap.selection.providerId || 'sensevoice-local')
  st.prepare(id) // 下载并加载模型（幂等：正在跑就加入）
  return { ok: true, providerId: id, phase: (st.snapshot().providers.find((p) => p.id === id)?.preparation || {}).phase }
}

async function voiceAsr(ctx, body) {
  const st = speechOf(ctx)
  if (!st) return { ok: false, code: 'NO_ASR', message: '语音输入包未启用' }
  const snap = st.snapshot()
  const providerId = String(body.providerId || snap.selection.providerId || 'sensevoice-local')
  const prov = snap.providers.find((p) => p.id === providerId)
  if (!prov) return { ok: false, code: 'NO_PROVIDER', message: '未注册识别器：' + providerId }
  const phase = prov.preparation ? prov.preparation.phase : 'ready'
  if (phase !== 'ready' && phase !== 'standby') {
    st.prepare(providerId) // 首次使用：触发准备，让宠物先说「我在醒一醒」
    return { ok: false, code: 'PREPARING', phase, message: '识别模型准备中' }
  }
  const wav = Buffer.from(String(body.wav || ''), 'base64')
  if (wav.length < 100) return { ok: false, code: 'BAD_AUDIO', message: '音频为空' }
  const language = String(body.language || snap.selection.language || 'zh')
  const spec = st.resolve({ audio: new Uint8Array(wav), providerId, language })
  const t = await st.transcribe(spec, AbortSignal.timeout(30000))
  return { ok: true, text: String(t.text || ''), audioSeconds: t.audioSeconds, inferenceSeconds: t.inferenceSeconds }
}

/** 从一条 assistant/message 事件里取纯文本 */
function textOfEvent(ev) {
  try {
    const msg = ev?.data?.message || ev?.message || ev?.data
    const parts = msg?.content
    if (Array.isArray(parts)) {
      return parts.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n').trim()
    }
    if (typeof msg?.text === 'string') return msg.text.trim()
  } catch { /* 忽略 */ }
  return ''
}

/** 找到（或创建）宠物专属会话 */
async function petAgent(ctx, opts) {
  const agents = (() => { try { return ctx.get('agents') || null } catch { return null } })()
  if (!agents) return { error: { ok: false, code: 'NO_AGENT', message: 'agent 服务不可用' } }
  const wantProvider = String(opts?.provider || '')
  const wantModel = String(opts?.model || '')
  const list = typeof agents.list === 'function' ? agents.list() : []
  // 清理旧版本遗留的宠物会话（避免用户在会话列表里看到一堆重复的）
  for (const a of list) {
    const id = String(a?.session?.id || a?.sessionId || '')
    if (/^deskmate-voice/.test(id) && !id.startsWith(PET_SESSION_PREFIX)) {
      try { await a.dispose?.() } catch { /* 忽略 */ }
    }
  }
  for (const a of list) {
    const id = String(a?.session?.id || a?.sessionId || '')
    if (!id.startsWith(PET_SESSION_PREFIX)) continue
    const ap = String(a?.agent?.options?.provider || '')
    if (wantProvider && ap !== wantProvider) continue // 换了厂商就开新会话，避免沿用坏路由
    return { handle: a, created: false }
  }
  const sel = (() => { try { return ctx.agentDefaultModel?.currentSelection?.() || {} } catch { return {} } })()
  // 候选模型：宿主默认选择 → 常见可用组合（逐个试，创建失败就下一个）
  const candidates = []
  if (wantProvider && wantModel) candidates.push({ provider: wantProvider, model: wantModel })
  else if (sel.provider && sel.model) candidates.push({ provider: sel.provider, model: sel.model })
  if (!wantProvider) {
    for (const c of [['zai', 'glm-5.3-flash'], ['deepseek-official', 'deepseek-flash']]) {
      if (!candidates.some((x) => x.provider === c[0] && x.model === c[1])) candidates.push({ provider: c[0], model: c[1] })
    }
  }
  if (!candidates.length) return { error: { ok: false, code: 'NO_MODEL', message: '宿主未配置默认模型' } }
  const tagOf = (p) => String(p).replace(/[^\w-]+/g, '-')
  const presets = (() => { try { return ctx.get('agentPresets') || null } catch { return null } })()
  const setup = presets && typeof presets.mount === 'function'
    ? async (agentCtx) => { await presets.mount(agentCtx, 'standard') } // 挂标准预设：pwsh/文件/搜索全套
    : undefined
  let lastError = null
  for (const cand of candidates) {
    try {
      const handle = await agents.create({
        sessionId: PET_SESSION_PREFIX + tagOf(cand.provider) + '-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
        meta: { cwd: process.cwd(), agentPreset: 'standard' },
        agentOptions: { provider: cand.provider, model: cand.model },
        setup,
      })
      return { handle, created: true }
    } catch (e) {
      lastError = String(e && e.message || e)
    }
  }
  return { error: { ok: false, code: 'CREATE_FAILED', message: lastError || '创建宠物会话失败' } }
}

function sessionEvents(session) {
  try {
    if (!session) return []
    // 优先读 session.log（数组形态，实测事件在这里）
    const log = session.log
    if (log) {
      const n = Number(log.length)
      if (Number.isFinite(n) && n > 0) {
        const out = []
        for (let i = 0; i < n; i++) { const ev = log[i]; if (ev) out.push(ev) }
        if (out.length) return out
      }
      if (typeof log.entries === 'function') {
        const a = log.entries()
        if (Array.isArray(a) && a.length) return a
      }
    }
    if (typeof session.eventsSnapshot === 'function') return session.eventsSnapshot() || []
    if (Array.isArray(session.eventsSnapshot)) return session.eventsSnapshot
    if (Array.isArray(session.events)) return session.events
  } catch { /* 忽略 */ }
  return []
}

/** 诊断：宠物会话的事件结构（开发期用） */
async function agentDiag(ctx) {
  const { handle, error, created } = await petAgent(ctx)
  if (error) return error
  const agent = handle.agent || handle
  const session = agent.session
  const events = sessionEvents(session)
  const tails = events.slice(-8).map((ev) => {
    const o = { type: ev && ev.type }
    try { o.dataKeys = ev && ev.data && typeof ev.data === 'object' ? Object.keys(ev.data).slice(0, 10) : null } catch { }
    try { o.msgKeys = ev?.data?.message && typeof ev.data.message === 'object' ? Object.keys(ev.data.message).slice(0, 10) : null } catch { }
    try { o.text = textOfEvent(ev).slice(0, 80) } catch { }
    return o
  })
  return {
    ok: true, created,
    sessionId: String(session?.id || ''),
    eventCount: events.length,
    tails,
  }
}

/** 探针 v2：看会话日志尾部与重试原因 */
async function agentProbe(ctx) {
  const { handle, error } = await petAgent(ctx)
  if (error) return error
  const agent = handle.agent || handle
  const session = agent.session
  const sid = String(session?.id || '')
  const notes = []
  const offs = []
  const onEv = (a, b) => {
    try {
      const ev = b || a
      const t = ev && ev.type
      if (t === 'llm/retry' || t === 'llm/retry-started' || t === 'turn/end' || t === 'assistant/message') {
        notes.push({ type: t, data: JSON.parse(JSON.stringify(ev.data || {}).slice(0, 700)) })
      }
    } catch { /* 忽略 */ }
  }
  for (const name of ['llm/retry', 'assistant/message', 'turn/end', 'agent/error']) {
    try { offs.push(ctx.on(name, onEv, { global: true })) } catch { /* 无此事件 */ }
  }
  try {
    await agent.followup({ content: [{ type: 'text', text: '只回答两个字：收到' }], source: { kind: 'deskmate-voice' } })
    const idle = typeof agent.whenIdle === 'function' ? agent.whenIdle() : null
    if (idle) await Promise.race([idle, new Promise((r) => setTimeout(r, 60000))])
    await new Promise((r) => setTimeout(r, 1200))
  } finally {
    for (const off of offs) { try { off() } catch { /* 忽略 */ } }
  }
  // 会话日志（数组形态）尾部
  const tail = []
  try {
    const log = session.log
    const n = Number(log && log.length)
    if (Number.isFinite(n) && n > 0) {
      for (let i = Math.max(0, n - 12); i < n; i++) {
        const ev = log[i]
        const o = { type: ev && ev.type }
        if (ev && ev.type === 'assistant/message') o.text = textOfEvent(ev).slice(0, 120)
        if (ev && /retry|error|attempt/.test(String(ev.type))) {
          try { o.data = JSON.parse(JSON.stringify(ev.data || {})).slice ? JSON.stringify(ev.data).slice(0, 400) : undefined } catch { }
        }
        tail.push(o)
      }
    }
  } catch { /* 忽略 */ }
  return { ok: true, sessionId: sid, notes, logLength: Number(session.log && session.log.length) || null, tail }
}

/** 把一句话注入宠物会话，等它干完活，返回最后一句回答 */
async function askPetAgent(ctx, body) {
  const text = String(body.text || '').trim().slice(0, 800)
  if (!text) return { ok: false, code: 'BAD_REQUEST', message: 'text 不能为空' }
  const { handle, error, created } = await petAgent(ctx, body)
  if (error) return error
  const agent = handle.agent || handle
  const session = agent.session
  const before = sessionEvents(session).length
  await agent.followup({ content: [{ type: 'text', text }], source: { kind: 'deskmate-voice' } })
  const idle = typeof agent.whenIdle === 'function' ? agent.whenIdle() : null
  if (idle) await Promise.race([idle, new Promise((r) => setTimeout(r, Number(body.timeoutMs) || 120000))])
  const events = sessionEvents(session)
  let reply = ''
  for (let i = events.length - 1; i >= before; i--) {
    const ev = events[i]
    if (ev && ev.type === 'assistant/message') {
      const t = textOfEvent(ev)
      if (t) { reply = t; break }
    }
  }
  return { ok: true, text: reply, sessionId: String(session?.id || ''), created }
}

async function speakOnce(ctx, body, signal, meter) {
  const llm = ctx.llm
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, code: 'LLM_UNAVAILABLE', message: '宿主 llm 服务不可用' }
  }
  const system = typeof body.system === 'string' ? body.system : ''
  const user = typeof body.user === 'string' ? body.user : ''
  if (!user) return { ok: false, code: 'BAD_REQUEST', message: 'user 不能为空' }
  const temperature = Number.isFinite(body.temperature)
    ? Math.min(2, Math.max(0, body.temperature)) : 1
  const maxTokens = Number.isFinite(body.maxTokens)
    ? Math.min(4000, Math.max(16, Math.round(body.maxTokens))) : 120

  // 模型：请求体可指定，默认用宿主当前选中的模型（用户平时聊天的那个）
  let provider = typeof body.provider === 'string' ? body.provider.trim() : ''
  let model = typeof body.model === 'string' ? body.model.trim() : ''
  if (!provider || !model) {
    try {
      const sel = ctx.agentDefaultModel?.currentSelection?.()
      if (sel?.provider && sel?.model) { provider = sel.provider; model = sel.model }
    } catch { /* 取不到就保持空 → NO_ADAPTER */ }
  }
  if (!provider || !model) {
    return { ok: false, code: 'NO_MODEL', message: '宿主未配置默认模型' }
  }

  // 推理档位：支持的模型用 off（省 token），不支持的用模型默认档/最低档
  //（GLM 等强制思考模型省略 reasoningEffort 会报 1210「cannot be disabled」）
  let reasoning
  try {
    const info = await llm.resolveModelInfo?.(provider, model)
    const efforts = info?.reasoning?.efforts
    if (Array.isArray(efforts) && efforts.length > 0) {
      if (efforts.some((e) => e.id === 'off')) reasoning = 'off'
      else reasoning = info.reasoning.defaultEffort ?? efforts[0]?.id
    }
  } catch { /* 取不到模型信息就不带 reasoningEffort */ }

  const options = {
    provider,
    model,
    sessionId: DESKMATE_SESSION,
    purpose: DESKMATE_PURPOSE,
    messages: [{
      role: 'user',
      content: [{ type: 'text', text: user }],
    }],
    system: system || undefined,
    temperature,
    maxTokens,
    ...(reasoning ? { reasoningEffort: reasoning } : {}),
    signal,
  }
  // 内联迷你装配器（dsh-llm StreamChunk 原始协议）：
  // block-end 自带完整文本块；usage 在 finish 前；finish.reason.kind 给终止原因。
  // 不 import @deepseek-ai/dsh-llm —— link 安装的包解析不到宿主内部模块，
  // 协议对象本身就是稳定公共词汇表（src/types.ts StreamChunk）。
  let textOut = ''
  let usage = null
  let finishReason = null
  try {
    for await (const chunk of llm.stream(options)) {
      if (chunk.type === 'block-end' && chunk.block?.type === 'text') textOut += chunk.block.text ?? ''
      else if (chunk.type === 'usage') usage = chunk.usage
      else if (chunk.type === 'finish') finishReason = chunk.reason
    }
  } catch (e) {
    return { ok: false, code: 'STREAM_ERROR', message: e instanceof Error ? e.message : String(e) }
  }
  if (finishReason && (finishReason.kind === 'error' || finishReason.kind === 'aborted')) {
    return {
      ok: false,
      code: finishReason.failure?.code || finishReason.kind.toUpperCase(),
      message: finishReason.failure?.message || '模型流终止于错误',
    }
  }
  const text = textOut.trim()
  if (!text) {
    return {
      ok: false,
      code: finishReason?.kind === 'max-tokens' ? 'MAX_TOKENS' : 'EMPTY_TEXT',
      message: finishReason?.kind === 'max-tokens' ? '输出达到上限' : '模型未返回文本',
    }
  }
  return {
    ok: true,
    text,
    provider,
    model,
    ...(usage && Number.isFinite(usage.outputTokens) ? { outputTokens: usage.outputTokens } : {}),
  }
}

/** speak 监听：本机回环 + Bearer token，POST /speak、GET /health、GET /meter。 */
function startSpeakServer(ctx, tokenPath, meter) {
  const token = randomBytes(24).toString('hex')
  const srv = createServer((req, res) => {
    try {
      const auth = String(req.headers.authorization || '')
      if (auth !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, code: 'AUTH', message: 'token 不匹配' }))
        return
      }
      if (req.method === 'GET' && req.url === '/meter' && meter) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, meter: meter.summary() }))
        return
      }
      if (req.method === 'GET' && req.url === '/health') {
        let hasModel = false
        try {
          const sel = ctx.agentDefaultModel?.currentSelection?.()
          hasModel = Boolean(sel?.provider && sel?.model)
        } catch { hasModel = false }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, hasModel, pid: process.pid }))
        return
      }
      // ---- 「小艺」P0：语音状态 / 准备 / 识别 / 指令 ----
      if (req.method === 'GET' && req.url === '/voice/status') {
        const out = voiceStatus(ctx)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out))
        return
      }
      if (req.method === 'GET' && req.url === '/voice/diag') {
        const out = (() => {
          const sel = (() => { try { return ctx.agentDefaultModel?.currentSelection?.() || null } catch (e) { return { err: String(e && e.message || e) } } })()
          const agents = (() => { try { return ctx.get('agents') ? 'ok' : null } catch { return null } })()
          const presets = (() => { try { return ctx.get('agentPresets') ? 'ok' : null } catch { return null } })()
          const st = speechOf(ctx)
          return { ok: true, pid: process.pid, selection: sel, agents, presets, asr: st ? 'ok' : null }
        })()
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(out))
        return
      }
      if (req.method === 'GET' && req.url === '/agent/diag') {
        agentDiag(ctx).then((out) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(out))
        }).catch((e) => {
          res.writeHead(502, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, message: String(e && e.message || e) }))
        })
        return
      }
      if (req.method === 'GET' && req.url === '/agent/probe') {
        agentProbe(ctx).then((out) => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(out))
        }).catch((e) => {
          res.writeHead(502, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, message: String(e && e.message || e) }))
        })
        return
      }
      if (req.method === 'POST' && (req.url === '/voice/prepare' || req.url === '/voice/asr' || req.url === '/ask')) {
        const chunks = []
        let overflow = false
        req.on('data', (d) => {
          chunks.push(d)
          if (chunks.reduce((n, b) => n + b.length, 0) > 8 * 1024 * 1024) { overflow = true; req.destroy() }
        })
        req.on('end', async () => {
          if (overflow) return
          let body = {}
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { body = {} }
          try {
            let out
            if (req.url === '/voice/prepare') out = await voicePrepare(ctx, body)
            else if (req.url === '/voice/asr') out = await voiceAsr(ctx, body)
            else if (req.url === '/ask') out = await askPetAgent(ctx, body)
            else out = { ok: true }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(out))
          } catch (e) {
            res.writeHead(502, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, code: 'VOICE_FAILED', message: String(e && e.message || e) }))
          }
        })
        req.on('error', () => { /* 断开 */ })
        return
      }
      if (req.method !== 'POST' || req.url !== '/speak') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND' }))
        return
      }
      let raw = ''
      let overflow = false
      const chunks = []
      req.on('data', (d) => {
        chunks.push(d)
        if (chunks.reduce((n, b) => n + b.length, 0) > 65536) { overflow = true; req.destroy() }
      })
      req.on('end', async () => {
        if (overflow) return
        raw = Buffer.concat(chunks).toString('utf8') // 先收字节再整体解码，避免多字节字符被分块截断
        let body
        try { body = JSON.parse(raw) } catch { body = null }
        if (!body || typeof body !== 'object') {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, code: 'BAD_JSON' }))
          return
        }
        const result = await speakOnce(ctx, body, AbortSignal.timeout(45000), meter)
        res.writeHead(result.ok ? 200 : 502, { 'content-type': 'application/json' })
        res.end(JSON.stringify(result))
      })
      req.on('error', () => { /* 客户端断开：无所谓 */ })
    } catch {
      try { res.writeHead(500); res.end(JSON.stringify({ ok: false, code: 'INTERNAL' })) } catch { /* 已响应 */ }
    }
  })
  // 端口从 59100 向后找 20 个
  return new Promise((resolve) => {
    let port = 59100
    const tryListen = (attempt) => {
      if (attempt > 20) { resolve(null); return }
      const p = port // 捕获本次尝试的端口：port 会被下一次尝试自增，回调里不能用变量本身
      srv.once('error', () => tryListen(attempt + 1))
      srv.listen(p, '127.0.0.1', () => {
        srv.removeAllListeners('error')
        // 写 plugin-bridge.json：先 tmp 再 rename（原子替换）
        const file = join(tokenPath, 'plugin-bridge.json')
        const tmp = file + '.tmp'
        try {
          writeFileSync(tmp, JSON.stringify({ port: p, token }), 'utf8')
          rmSync(file, { force: true })
          renameSync(tmp, file)
          resolve({ srv, port: p })
        } catch {
          resolve(null) // 写不进凭据文件 → 监听器没意义
        }
      })
      port += 1
    }
    tryListen(1)
  })
}

export const inject = ['agentDefaultModel', 'llm']

export function apply(ctx, config) {
  const cfg = {    endpoint: config?.endpoint || '',
    tokenPath: config?.tokenPath || '',
    defaultScene: SCENES.includes(config?.defaultScene) ? config.defaultScene : 'code',
    toolMap: config?.toolMap || {},
    minFlushMinutes: clampNum(config?.minFlushMinutes, 1, 30, 3),
    activeGapMs: clampNum(config?.activeGapMs, 30000, 3600000, 300000),
    capPerCallMs: clampNum(config?.capPerCallMs, 10000, 600000, 120000),
    meter: config?.meter !== false,
    prices: config?.prices || {},
    costPushMs: clampNum(config?.costPushMs, 15000, 3600000, 60000),
    costAlertYuan: Math.max(0, Number(config?.costAlertYuan) || 0),
  }

  /** 当前累计桶：{ scene, minutes, lastAt }；null = 空闲 */
  let bucket = null
  let posting = false

  function clampNum(v, lo, hi, dflt) {
    const n = Number(v)
    if (!Number.isFinite(n)) return dflt
    return Math.min(hi, Math.max(lo, n))
  }

  function classify(toolName) {
    const override = cfg.toolMap[toolName]
    if (override && SCENES.includes(override)) return override
    if (CODE_TOOLS.has(toolName)) return 'code'
    if (DOC_TOOLS.has(toolName)) return 'docs'
    return cfg.defaultScene
  }

  function tokenFile() {
    if (cfg.tokenPath) return cfg.tokenPath
    const appData = process.env.APPDATA
    if (!appData) return null
    return join(appData, '小棉袄', 'bridge-token.json')
  }

  function readBridgeInfo() {
    try {
      const raw = readFileSync(tokenFile(), 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed.token === 'string' && parsed.token) return parsed
    } catch {
      /* 宠物未运行或文件缺失：静默跳过 */
    }
    return null
  }

  function bridgeBase(info) {
    return cfg.endpoint
      ? cfg.endpoint.replace(/\/+$/, '')
      : `http://127.0.0.1:${Number.isFinite(info.port) ? info.port : 57842}`
  }

  /** DSH 心跳：证明宿主进程活着，宠物据此切换上班/摸鱼（不含任何行为内容） */
  function sendHeartbeat() {
    const info = readBridgeInfo()
    if (!info) return
    fetch(bridgeBase(info) + '/heartbeat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}` },
      body: '{}',
      signal: AbortSignal.timeout(4000),
    }).catch(() => { /* 宠物不在线：静默，revivePet 由 ensurePet 负责 */ })
  }

  function postActivity(scene, minutes) {
    const info = readBridgeInfo()
    if (!info) return
    const base = bridgeBase(info)
    const body = JSON.stringify({ scene, minutes: Math.round(minutes * 10) / 10, marked: false })
    fetch(base + '/activity', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${info.token}`,
      },
      body,
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      /* 桥接不可达：宠物多半挂了 → 尝试拉起，下个周期重试 */
      revivePet(info)
    })
  }

  /* ── 宠物自动拉起（跟随 DSH 启动）──────────────────────────────
   * bridge-token.json 由宠物写入 { port, token, exe, appDir, args }。
   * 健康检查失败（GET /state 超时/拒连）→ 用记录的安装信息 detached 拉起。
   * 节流 120s，防止宠物反复崩溃时刷进程。宠物从未在本机跑过（无文件）
   * 则无从拉起，静默待机 —— 与旧行为一致。 */
  let lastReviveAt = 0

  async function revivePet(info) {
    const now = Date.now()
    const log = (m) => { try { writeFileSync(join(process.env.APPDATA || '.', '小棉袄', 'pet-bootstrap.log'), new Date().toISOString() + ' [revive] ' + m + '\n', { flag: 'a' }) } catch { } }
    if (now - lastReviveAt < 120000) { log('throttled'); return }
    lastReviveAt = now
    try {
      if (!info || typeof info.exe !== 'string') { log('no exe info'); return }
      if (!existsSync(info.exe)) { log('exe missing: ' + info.exe); return }
      // 打包版 exe 不需要 app 参数；开发版（electron.exe + appDir）才需要。
      // 注意：旧版本把 appDir 记成 resources\app.asar（文件而非目录），不能当 cwd/参数用。
      const isDevRuntime = /electron\.exe$/i.test(info.exe)
      const appDir = typeof info.appDir === 'string' ? info.appDir : ''
      const appDirOk = appDir && existsSync(appDir) && statSync(appDir).isDirectory()
      const args = isDevRuntime && appDirOk
        ? [appDir, ...(Array.isArray(info.args) ? info.args : [])]
        : (Array.isArray(info.args) ? info.args : [])
      const cwd = appDirOk ? appDir : dirname(info.exe)
      // 关键：DSH 的沙箱子进程会被作业对象回收，GUI 应用直接从宿主 spawn 会被秒杀。
      // 打包好的 exe 走 explorer.exe 拉起（explorer 在作业对象外，实测稳定）。
      const explorer = join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
      if (!isDevRuntime && existsSync(explorer)) {
        log('spawn via explorer: ' + info.exe)
        const child = spawn(explorer, [info.exe], { detached: true, stdio: 'ignore' })
        child.on('error', (e) => { log('explorer spawn error: ' + (e && e.message)) })
        child.unref()
        return
      }
      log('spawn ' + info.exe + ' args=' + JSON.stringify(args) + ' cwd=' + cwd)
      const child = spawn(info.exe, args, { detached: true, stdio: 'ignore', cwd })
      // 关键：spawn 的失败是异步 error 事件，不接会把宿主进程带崩
      child.on('error', (e) => { log('spawn error: ' + (e && e.message)) })
      child.unref()
    } catch (e) {
      log('throw: ' + (e && e.message))
    }
  }

  async function ensurePet() {
    const log = (m) => { try { writeFileSync(join(process.env.APPDATA || '.', '小棉袄', 'pet-bootstrap.log'), new Date().toISOString() + ' [ensure] ' + m + '\n', { flag: 'a' }) } catch { } }
    const info = readBridgeInfo()
    log('info=' + (info ? (info.exe || 'no-exe') : 'null'))
    if (!info) {
      // 宠物从未在本机跑过：尝试「自举安装」（插件自带下载+解压+拉起）
      const exe = await ensurePetInstalled()
      if (exe) await launchInstalled(exe)
      return
    }
    const base = bridgeBase(info)
    try {
      await fetch(base + '/state', {
        headers: { authorization: `Bearer ${info.token}` },
        signal: AbortSignal.timeout(3000),
      })
      return // 在线：什么都不做
    } catch {
      await revivePet(info)
      // 记录的 exe 已不存在（换机/搬家）→ 走自举安装
      if (!existsSync(String(info.exe || ''))) {
        const exe = await ensurePetInstalled()
        if (exe) await launchInstalled(exe)
      }
    }
  }

  /* ── 宠物自举安装（让「只装插件」也能用上宠物）──────────────────
   * 1) 安装目录：%LOCALAPPDATA%\小棉袄Pet\（已存在小棉袄.exe 直接用）
   * 2) 下载地址：环境变量 DESKMATE_PET_URL 或 %APPDATA%\小棉袄\pet-download.json 的 {url}
   * 3) 下载 zip（发布者放 GitHub Release/网盘直链）→ 解压（内置 zip 解析，零依赖）→ 拉起
   * 任何失败静默：不影响 DSH 宿主。 */
  const petInstallDir = () => join(process.env.LOCALAPPDATA || process.env.USERPROFILE || '.', '小棉袄Pet')
  const PET_EXE_NAME = '小棉袄.exe'

  function findPetExe(dir) {
    try {
      const direct = join(dir, PET_EXE_NAME)
      if (existsSync(direct)) return direct
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        const p = join(dir, d.name, PET_EXE_NAME)
        if (existsSync(p)) return p
      }
    } catch { /* 目录不存在 */ }
    return null
  }

  function unzipTo(zipPath, destDir) {
    const buf = readFileSync(zipPath)
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    if (eocd < 0) throw new Error('bad zip')
    const total = buf.readUInt16LE(eocd + 10)
    let p = buf.readUInt32LE(eocd + 16)
    const entries = []
    for (let i = 0; i < total; i++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) break
      const nlen = buf.readUInt16LE(p + 28)
      const elen = buf.readUInt16LE(p + 30)
      const clen = buf.readUInt16LE(p + 32)
      const method = buf.readUInt16LE(p + 10)
      const csize = buf.readUInt32LE(p + 20)
      const lho = buf.readUInt32LE(p + 42)
      const name = buf.slice(p + 46, p + 46 + nlen).toString('utf8')
      entries.push({ method, csize, lho, name })
      p += 46 + nlen + elen + clen
    }
    for (const e of entries) {
      const clean = e.name.replace(/\\/g, '/')
      if (clean.endsWith('/')) continue
      if (clean.includes('..') || clean.startsWith('/')) continue // 防路径穿越
      const lnlen = buf.readUInt16LE(e.lho + 26)
      const lelen = buf.readUInt16LE(e.lho + 28)
      const start = e.lho + 30 + lnlen + lelen
      const raw = buf.slice(start, start + e.csize)
      const out = e.method === 0 ? raw : inflateRawSync(raw)
      const target = join(destDir, clean)
      mkdirSync(dirname(target), { recursive: true })
      // 注意：Electron 的 fs 对 *.asar 做了拦截，直接写 app.asar 会报 "Invalid package"。
      // 先写临时文件再 rename（rename 不经过 asar 解析）。
      if (/\.asar$/i.test(target)) {
        const tmp = target + '.tmp'
        writeFileSync(tmp, out)
        renameSync(tmp, target)
      } else {
        writeFileSync(target, out)
      }
    }
  }

  // 默认发布地址（写在插件里的兜底）：用户只装插件、本机又没有宠物时，从这里下载完整包
  const DEFAULT_PET_URL = 'https://github.com/508729728qq/xiaomianao/releases/latest/download/xiaomianao-0.2.0-win.zip'

  async function ensurePetInstalled() {
    const dir = petInstallDir()
    const log = (m) => { try { writeFileSync(join(process.env.APPDATA || '.', '小棉袄', 'pet-bootstrap.log'), new Date().toISOString() + ' ' + m + '\n', { flag: 'a' }) } catch { } }
    log('ensurePetInstalled dir=' + dir)
    const found = findPetExe(dir)
    if (found) { log('already installed: ' + found); return found }
    let url = process.env.DESKMATE_PET_URL || ''
    if (!url) {
      try {
        const p = join(process.env.APPDATA || '', '小棉袄', 'pet-download.json')
        url = String(JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, '')).url || '')
      } catch { /* 未配置下载地址 */ }
    }
    if (!url) url = DEFAULT_PET_URL
    log('url=' + (url || '(none)'))
    if (!url) return null
    try {
      mkdirSync(dir, { recursive: true })
      const zipPath = join(dir, 'pet-download.zip')
      const res = await fetch(url, { signal: AbortSignal.timeout(180000) })
      log('download status=' + res.status)
      if (!res.ok) return null
      writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()))
      log('downloaded, unzipping')
      unzipTo(zipPath, dir)
      try { unlinkSync(zipPath) } catch { /* 删不掉无妨 */ }
      const exe = findPetExe(dir)
      log('unzipped, exe=' + exe)
      return exe
    } catch (err) {
      log('FAIL ' + (err && err.message))
      return null
    }
  }

  async function launchInstalled(exe) {
    try {
      const explorer = join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
      const child = existsSync(explorer)
        ? spawn(explorer, [exe], { detached: true, stdio: 'ignore' })
        : spawn(exe, [], { detached: true, stdio: 'ignore', cwd: dirname(exe) })
      child.on('error', () => { /* 拉起失败静默：绝不影响 DSH */ })
      child.unref()
      lastReviveAt = Date.now()
      return true
    } catch {
      return false
    }
  }

  /** 冲账：把累计桶上报并清零。minutes<1 丢弃（不足一个有效片段）。 */
  function flush() {
    if (!bucket || bucket.minutes < 1) {
      bucket = null
      return
    }
    const { scene, minutes } = bucket
    bucket = null
    if (posting) return // 上一次还没发完：丢弃（宁缺毋滥，避免堆积）
    posting = true
    try {
      postActivity(scene, minutes)
    } finally {
      posting = false
    }
  }

  function observe(toolName, now) {
    const scene = classify(toolName)
    if (!bucket || bucket.scene !== scene) {
      // 场景切换：先把旧桶冲掉，再开新桶
      flush()
      bucket = { scene, minutes: 0, lastAt: now }
      return
    }
    const gap = now - bucket.lastAt
    if (gap > cfg.activeGapMs) {
      // 中断太久：不计入这段空白，重开计时
      bucket.minutes = 0
      bucket.lastAt = now
      return
    }
    bucket.minutes = Math.min(bucket.minutes + gap / MIN, 600)
    bucket.lastAt = now
    if (bucket.minutes >= cfg.minFlushMinutes) flush()
  }

  // L1 感知入口：只看工具名，不看参数与结果
  ctx.on('tools/result', (exec) => {
    try {
      if (!exec || typeof exec.name !== 'string') return
      observe(exec.name, Date.now())
    } catch {
      /* 任何异常都不影响宿主 */
    }
  })

  // 每轮对话结束冲一次残量（≥1 分钟才计）
  ctx.on('turn/end', () => {
    try {
      flush()
    } catch {
      /* 同上 */
    }
  })

  // 兜底：每 2 分钟冲一次残量 + DSH 心跳 + 宠物失联自愈；插件卸载时清理
  const timer = setInterval(() => {
    try {
      flush()
    } catch {
      /* 同上 */
    }
    sendHeartbeat()
    ensurePet().catch(() => { /* 自愈失败不影响宿主 */ })
  }, 2 * MIN)

  // 跟随 DSH 启动：插件激活 8s 后先探一次（给宠物启动留窗口）
  const bootTimer = setTimeout(() => {
    sendHeartbeat()
    ensurePet().catch(() => { /* 同上 */ })
  }, 8000)

  // Phase 3「嘴」：speak 监听（凭据目录 = %APPDATA%\小棉袄，与宠物共用）
  let speak = null
  const appData = process.env.APPDATA

  // ── 用量与话费：llm/stream 中间件入账 → 汇总推给宠物 → 超额让宠物播报 ──
  // 用 llm/stream（而非 session/event）作为唯一计费口：会话内调用、后台辅助调用
  // （标题/压缩等无会话请求）、宠物说话全部经过这里，一个不漏。包装路由
  // （modlens 等）的转发对由 meter 的 10s 指纹去重兜住。
  let meter = null
  const costTimers = []
  if (cfg.meter && appData) {
    const dataDir = join(appData, '小棉袄')
    try {
      meter = createMeter({ dataDir, prices: cfg.prices })
      ctx.on('llm/stream', (options, next) => {
        let out
        try { out = next(options) } catch (e) { throw e }
        const wrap = (src) => {
          if (!src || typeof src[Symbol.asyncIterator] !== 'function') return src
          return (async function* () {
            for await (const chunk of src) {
              if (chunk && chunk.type === 'usage') {
                try {
                  const b = bucketsFromUsage(chunk.usage)
                  if (b) meter.bill({
                    sessionId: String(options?.sessionId || ''),
                    provider: options?.provider, model: options?.model,
                    buckets: b, at: Date.now(),
                  })
                } catch { /* 计量失败不影响流 */ }
              }
              yield chunk
            }
          })()
        }
        return (out && typeof out.then === 'function') ? out.then(wrap) : wrap(out)
      }, { global: true, prepend: true })
    } catch (e) {
      meter = null
      console.warn('[deskmate-bridge] meter 初始化失败:', e instanceof Error ? e.message : e)
    }
  }

  /** 把话费汇总 POST 给宠物（/cost），带节流与静默失败 */
  let costPushBusy = false
  async function pushCostToPet() {
    if (!meter || costPushBusy) return
    const info = readBridgeInfo()
    if (!info) return
    costPushBusy = true
    try {
      await fetch(bridgeBase(info) + '/cost', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}` },
        body: JSON.stringify(meter.summary()),
        signal: AbortSignal.timeout(6000),
      })
    } catch { /* 宠物不在线：下个周期再推 */ }
    finally { costPushBusy = false }
  }

  /** 今日话费超阈值 → 让宠物播报一次（每天最多一次） */
  let costAlertDay = ''
  async function maybeAlertCost() {
    if (!meter || cfg.costAlertYuan <= 0) return
    const s = meter.summary()
    if (s.todayCost < cfg.costAlertYuan) return
    const dk = s.today
    if (costAlertDay === dk) return
    costAlertDay = dk
    const info = readBridgeInfo()
    if (!info) return
    const text = `今天话费已经 ${s.todayCost.toFixed(2)} 元啦，主人省着点用～`
    try {
      await fetch(bridgeBase(info) + '/say', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${info.token}` },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(6000),
      })
    } catch { /* 说不上就算了 */ }
  }

  if (meter && appData) {
    const dataDir = join(appData, '小棉袄')
    const startP = startSpeakServer(ctx, dataDir, meter)
    speak = { promise: startP, srv: null }
    startP.then((s) => { if (speak) speak.srv = s?.srv ?? null }).catch(() => {})
    // 推送与告警循环：60s 默认；启动 15s 后先推一次
    costTimers.push(setTimeout(() => { pushCostToPet().catch(() => {}) }, 15000))
    costTimers.push(setInterval(() => { pushCostToPet().catch(() => {}); maybeAlertCost().catch(() => {}) }, cfg.costPushMs))
  } else if (appData) {
    const dataDir = join(appData, '小棉袄')
    const startP = startSpeakServer(ctx, dataDir)
    speak = { promise: startP, srv: null }
    startP.then((s) => { if (speak) speak.srv = s?.srv ?? null }).catch(() => {})
  }

  return () => {
    clearInterval(timer)
    clearTimeout(bootTimer)
    for (const t of costTimers) { clearTimeout(t); clearInterval(t) }
    try { meter?.dispose() } catch { /* 计量卸载失败不影响宿主 */ }
    if (speak?.srv) {
      try { speak.srv.close() } catch { /* 卸载关闭失败不影响宿主 */ }
    } else if (speak) {
      speak.promise.then((s) => { try { s?.srv?.close() } catch { /* 同上 */ } }).catch(() => {})
    }
    try {
      flush()
    } catch {
      /* 卸载冲账失败不影响宿主 */
    }
  }
}

