import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import {
  getUpdates,
  sendText,
  extractText,
  chunkText,
} from './ilink.js'
import { beginQrLogin, waitQrLogin } from './auth.js'
import { createLog } from './log.js'
import { createStore, defaultDataDir } from './store.js'

export const name = 'dsh-wechat'
export const inject = ['sessionController', 'workspaceRegistry', 'commands']

const HELP = [
  '微信 ↔ DSH',
  '',
  '直接发需求，会交给 DSH 的 Agent 执行，结果回到这里。',
  '',
  '/new        开新会话',
  '/resume     列出最近会话，再用 /resume 序号 切换',
  '/stop       中断当前这一轮',
  '/status     查看会话状态',
  '/cd <目录>  切换工作目录（会开新会话）',
  '/help       显示帮助',
  '',
  '其余 /命令（/compact、/model 等）会转给 DSH 原生指令；',
  'DSH 也不认识的，就当普通消息发给模型。',
].join('\n')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const RESUME_LIMIT = 10
/** 去重窗口：最近这么多条 message_id 不再重复处理。 */
const SEEN_LIMIT = 300

/** 会话摘要里没有 title 字段，标题是投影，键名不固定，逐个试。 */
function titleOf(summary) {
  const v = summary && summary.projections && summary.projections.values
  if (!v) return ''
  for (const k of ['title', 'sessionTitle', 'name', 'summary']) {
    const val = v[k]
    if (typeof val === 'string' && val.trim()) return val.trim().replace(/\s+/g, ' ').slice(0, 28)
  }
  // 投影键名由其它插件贡献，认不出来时退一步：挑一个像标题的字符串。
  for (const val of Object.values(v)) {
    if (typeof val !== 'string') continue
    const s = val.trim()
    if (s.length < 2 || s.length > 60) continue
    if (/^[a-z]+:\/\//i.test(s) || /^[A-Za-z]:\\/.test(s)) continue
    if (/\s/.test(s) || /[\u4e00-\u9fa5]/.test(s)) return s.replace(/\s+/g, ' ').slice(0, 28)
  }
  return ''
}

function tailOf(path) {
  if (!path) return ''
  const parts = String(path).split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || path
}

function fmtTime(ts) {
  if (!ts || !Number.isFinite(Number(ts))) return '??'
  const d = new Date(Number(ts))
  const p = (n) => String(n).padStart(2, '0')
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const seqOf = (rec) => {
  const ev = rec && rec.event ? rec.event : rec
  const n = ev && typeof ev.seq === 'number' ? ev.seq : 0
  return Number.isFinite(n) ? n : 0
}

/** 1234 -> 1.2k，1234567 -> 1.2M */
function fmtTokens(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return '?'
  const trim = (s) => s.replace(/\.0$/, '')
  if (v >= 1_000_000) return `${trim((v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1))}M`
  if (v >= 1_000) return `${trim((v / 1_000).toFixed(v >= 100_000 ? 0 : 1))}k`
  return String(Math.round(v))
}

const isAssistant = (rec) => {
  const ev = rec && rec.event ? rec.event : rec
  return typeof ev?.type === 'string' && ev.type.startsWith('assistant/')
}

/** 从一条 Session 事件里尽力取出助手文本；结构不确定时返回空串而不是抛错。 */
function textOf(rec) {
  const ev = rec && rec.event ? rec.event : rec
  if (!isAssistant(ev)) return ''
  const data = ev.data || {}
  const candidates = [data.message, data, data.assistant]
  for (const node of candidates) {
    if (!node) continue
    const content = node.content
    if (Array.isArray(content)) {
      const parts = content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
      if (parts.length) return parts.join('\n').trim()
    }
    if (typeof node.text === 'string' && node.text.trim()) return node.text.trim()
  }
  return ''
}

export function apply(ctx, config = {}) {
  const dataDir = config.dataDir || defaultDataDir()
  const log = createLog(dataDir)
  const store = createStore(dataDir)

  if (config.enabled === false) {
    log('info', 'disabled_by_config', {})
    return
  }

  let stopped = false
  let busy = false
  const queue = []

  const saved = store.state()
  let cwd = config.cwd || saved.cwd || process.cwd()
  let sessionId = saved.sessionId || null
  let workspaceId = null
  let resumeTable = store.resumeTable()
  let lastReplyText = ''

  // 来源标记：只改消息正文，role 必须保持 user，否则严格审查的 provider 会拒。
  const sourceTag =
    config.sourceTag === undefined ? '[via WeChat]' : String(config.sourceTag).trim()
  const sourcePrefix = sourceTag ? `${sourceTag} ` : ''

  const seenIds = new Set()
  function isDuplicate(key) {
    if (!key) return false
    if (seenIds.has(key)) return true
    seenIds.add(key)
    if (seenIds.size > SEEN_LIMIT) {
      const oldest = seenIds.values().next().value
      seenIds.delete(oldest)
    }
    return false
  }

  const controller = () => ctx.sessionController

  // ---------------------------------------------------------------- 会话

  /**
   * 会话必须挂在一个 Workspace 下才会出现在侧边栏。
   * workspaceRegistry.create() 对同一 canonical 路径是幂等的：已存在就复用。
   * 顺手把历史遗留的孤儿会话 attach 回来。
   */
  async function ensureWorkspace() {
    if (config.attachWorkspace === false) return null
    const reg = ctx.workspaceRegistry
    if (!reg) return null
    try {
      const existing = await reg.resolveByPath(cwd)
      const ws = existing || (await reg.create(cwd))
      workspaceId = ws.id
      if (sessionId) {
        try {
          await ws.attachSession(sessionId)
        } catch (err) {
          log('warn', 'attach_failed', { message: err.message })
        }
      }
      log('info', 'workspace_ready', {
        workspaceId,
        title: ws.title,
        reused: Boolean(existing),
        attached: Boolean(sessionId),
      })
      return workspaceId
    } catch (err) {
      log('warn', 'workspace_failed', { message: err.message })
      return null
    }
  }

  async function ensureSession() {
    if (sessionId) return sessionId
    if (!workspaceId) await ensureWorkspace()
    const req = { cwd }
    if (workspaceId) req.workspaceId = workspaceId
    if (config.agentPreset) req.agentPreset = config.agentPreset
    const created = await controller().create(req)
    sessionId = created.sessionId
    // create({workspaceId}) 理论上已挂载；再显式 attach 一次以防两种实现不一致。
    if (workspaceId) {
      try {
        const ws = ctx.workspaceRegistry && ctx.workspaceRegistry.get(workspaceId)
        if (ws) await ws.attachSession(sessionId)
      } catch (err) {
        log('warn', 'attach_after_create_failed', { message: err.message })
      }
    }
    store.saveState({ sessionId, cwd })
    log('info', 'session_created', { sessionId, cwd, workspaceId })
    return sessionId
  }

  function resetSession(nextCwd) {
    if (nextCwd) cwd = nextCwd
    sessionId = null
    workspaceId = null
    store.saveState({ sessionId: null, cwd })
  }

  // ---------------------------------------------------------------- 发微信

  async function reply(peer, text) {
    if (!text || !text.trim()) return
    lastReplyText = text
    const s = store.session()
    if (!s) return
    const ctxToken = store.context(peer)
    const chunks = chunkText(text, 2000)
    for (let i = 0; i < chunks.length; i++) {
      const body = chunks.length > 1 ? `[${i + 1}/${chunks.length}] ${chunks[i]}` : chunks[i]
      try {
        const res = await sendText({
          baseUrl: s.baseUrl,
          token: s.token,
          to: peer,
          text: body,
          contextToken: ctxToken ? ctxToken.token : undefined,
        })
        if (!res.ok) log('warn', 'send_failed', { code: res.code, ret: res.ret })
        else log('info', 'sent', { chunks: chunks.length, index: i })
      } catch (err) {
        log('error', 'send_error', { message: err.message })
      }
    }
  }

  // ---------------------------------------------------------------- 跑一轮

  /**
   * 末尾那行上下文占用。取不到数据就返回空串 —— 宁可没有这一行，也不编数字。
   * ctx.sessions 是 session store（get(id) -> Session），ctx.tokenMeter 读 provider 侧
   * 最近一次请求的 prompt 大小与路由容量。两者都按可选依赖访问，缺了不影响收消息。
   */
  function contextLine(sid) {
    if (config.showContextPercent === false) return ''
    try {
      const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
      const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
      if (!sessions || !meter) return ''
      const session = sessions.get(sid)
      if (!session) return ''
      const pressure = meter.contextPressure(session)
      if (!pressure) return ''
      const used = pressure.pressureTokens
      const window = pressure.contextWindow
      if (!used || !window) return ''
      const pct = (used / window) * 100
      const shown = pct >= 99.95 ? '100' : pct.toFixed(1)
      return `── 上下文 ${shown}%（${fmtTokens(used)} / ${fmtTokens(window)}）`
    } catch (err) {
      log('warn', 'context_percent_failed', { message: err.message })
      return ''
    }
  }

  async function ask(peer, text) {
    const sid = await ensureSession()
    const sig = new AbortController().signal

    let cursor = 0
    try {
      const before = await controller().state({ sessionId: sid }, sig)
      if (before && typeof before.cursor === 'number') cursor = before.cursor
    } catch (err) {
      log('warn', 'state_failed', { message: err.message })
    }

    await controller().prompt(
      {
        requestId: `dsh-wechat-${crypto.randomUUID()}`,
        sessionId: sid,
        mode: 'queue',
        content: [{ type: 'text', text: sourcePrefix + text }],
      },
      sig,
    )
    log('info', 'prompt_accepted', { sessionId: sid, chars: text.length, tagged: Boolean(sourceTag) })

    const started = Date.now()
    const deadline = started + (config.turnTimeoutMs || 900000)
    const progressAfter = config.progressAfterMs || 20000
    let progressSent = false
    const records = []
    const seenTypes = new Set()
    let reason = null

    while (!stopped && Date.now() < deadline) {
      const remain = deadline - Date.now()
      const slice = Math.min(25000, Math.max(1200, remain))
      let wait
      try {
        wait = await controller().wait(
          { sessionId: sid, afterSeq: cursor, timeoutMs: slice, maxMessages: 500 },
          sig,
        )
      } catch (err) {
        log('error', 'wait_failed', { message: err.message })
        break
      }
      if (!wait) break

      for (const rec of wait.output?.records || []) {
        records.push(rec)
        cursor = Math.max(cursor, seqOf(rec))
        const ev = rec && rec.event ? rec.event : rec
        if (ev && typeof ev.type === 'string') seenTypes.add(ev.type)
      }
      reason = wait.reason

      const answered = records.some((r) => textOf(r))
      const elapsed = Date.now() - started

      if (!progressSent && elapsed > progressAfter && !answered) {
        progressSent = true
        reply(peer, '⏳ 还在处理…').catch(() => {})
      }

      if (reason === 'input-required') {
        log('warn', 'input_required', { types: [...seenTypes] })
        break
      }
      if (reason === 'idle') {
        // 刚投递完还没开跑时 wait 可能立刻返回 idle，给一个宽限期再判断
        if (answered || elapsed > 3000) break
        await sleep(800)
        continue
      }
      // reason === 'timeout'：继续等
    }

    log('info', 'turn_done', {
      sessionId: sid,
      ms: Date.now() - started,
      records: records.length,
      reason,
      types: [...seenTypes].slice(0, 12),
    })

    const texts = records.map(textOf).filter(Boolean)
    let answer
    if (texts.length) answer = texts[texts.length - 1]
    else if (reason === 'input-required') answer = '（Agent 在等审批或回答，DSH 界面里处理一下）'
    else answer = '（这一轮没有产生文本回复）'

    const tail = contextLine(sid)
    return tail ? `${answer}\n\n${tail}` : answer
  }

  // ---------------------------------------------------------------- 队列

  async function drain(peer) {
    if (busy) return
    busy = true
    try {
      while (queue.length) {
        const job = queue.shift()
        let out
        try {
          out = await ask(peer, job)
        } catch (err) {
          log('error', 'ask_failed', { message: err.message })
          out = `出错了：${err.message}`
        }
        await reply(peer, out)
      }
    } finally {
      busy = false
    }
  }

  // ---------------------------------------------------------------- 指令

  /**
   * 取一个能交给 ctx.commands.execute 的 Agent。
   * 先查活着的（ctx.agents.get 只返回活的），没有再让 sessionController 冷恢复。
   */
  async function resolveAgentFor(sid) {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      if (agents && typeof agents.get === 'function') {
        const live = agents.get(sid)
        if (live) return live
      }
    } catch (err) {
      log('warn', 'agents_lookup_failed', { message: err.message })
    }
    try {
      const res = await controller().resolveAgent(sid)
      if (res && res.agent) return res.agent
      if (res && res.error) log('warn', 'resolve_agent_error', { code: res.error.code })
    } catch (err) {
      log('warn', 'resolve_agent_failed', { message: err.message })
    }
    return null
  }

  /**
   * 把一条斜杠命令交给 DSH 原生命令注册表。
   * 返回 true 表示已处理（含失败已回报）；false 表示不认识，调用方应回落到普通消息。
   */
  async function forwardNativeCommand(peer, line) {
    const commands = ctx.commands
    if (!commands || typeof commands.execute !== 'function') return false
    if (!sessionId) {
      await reply(peer, '还没有会话，先随便发一句话再试这个命令。')
      return true
    }

    const agent = await resolveAgentFor(sessionId)
    if (!agent) {
      await reply(peer, `无法恢复会话 ${sessionId.slice(0, 16)}…，先随便发一句话再试。`)
      return true
    }

    let exec
    try {
      exec = await commands.execute(agent, line, [], new AbortController().signal)
    } catch (err) {
      log('error', 'native_command_threw', { line, message: err.message })
      await reply(peer, `命令执行出错：${err.message}`)
      return true
    }

    // 语法或名字不认识时 execute 返回 undefined —— 交回给模型当普通消息。
    if (!exec || !exec.result) return false

    const result = exec.result
    log('info', 'native_command_done', { commandId: String(exec.commandId || ''), kind: result.kind })
    const body =
      result.kind === 'error' ? `❌ ${result.text || '命令失败'}` : result.text || '（已执行，没有输出）'
    await reply(peer, body)
    return true
  }

  async function handleCommand(peer, text) {
    const t = text.trim()
    const lower = t.toLowerCase()

    if (lower === '/help' || lower === '帮助') {
      await reply(peer, HELP)
      return true
    }
    if (lower === '/new' || lower === '/reset') {
      queue.length = 0
      resetSession()
      await reply(peer, '🆕 已开新会话')
      return true
    }

    if (lower === '/resume' || lower === '/sessions') {
      let items = []
      try {
        const res = await controller().list({}, new AbortController().signal)
        items = (res && res.items ? res.items : []).filter(
          (s) => s && !s.blank && s.sessionId !== sessionId,
        )
      } catch (err) {
        await reply(peer, `读取会话列表失败：${err.message}`)
        return true
      }
      if (!items.length) {
        await reply(peer, '没有可切换的会话')
        return true
      }
      resumeTable = items.slice(0, RESUME_LIMIT).map((s) => ({
        sessionId: s.sessionId,
        cwd: s.cwd || cwd,
        label:
          `${fmtTime(s.updatedAt)} ${tailOf(s.cwd)}` +
          (titleOf(s) ? ` · ${titleOf(s)}` : '') +
          (s.running ? ' ▶' : ''),
      }))
      store.saveResumeTable(resumeTable)
      const lines = resumeTable.map((it, i) => `${i + 1}. ${it.label}`)
      await reply(peer, ['最近的会话：', ...lines, '', '发 /resume 序号 切换，/resume 0 取消'].join('\n'))
      return true
    }

    if (lower.startsWith('/resume ')) {
      const n = Number(t.slice(8).trim())
      if (!resumeTable.length) {
        await reply(peer, '列表已过期，先发一次 /resume')
        return true
      }
      if (n === 0) {
        resumeTable = []
        store.saveResumeTable([])
        await reply(peer, '已取消')
        return true
      }
      if (!Number.isInteger(n) || n < 1 || n > resumeTable.length) {
        await reply(peer, `序号要在 1–${resumeTable.length} 之间`)
        return true
      }
      const pick = resumeTable[n - 1]
      queue.length = 0
      sessionId = pick.sessionId
      if (pick.cwd) cwd = pick.cwd
      workspaceId = null
      store.saveState({ sessionId, cwd })
      resumeTable = []
      store.saveResumeTable([])
      await ensureWorkspace()
      await reply(peer, `🔗 已切到会话\n${sessionId}\n目录: ${cwd}`)
      return true
    }
    if (lower === '/stop' || lower === '/cancel') {
      if (!sessionId) {
        await reply(peer, '现在没有在跑的会话')
        return true
      }
      queue.length = 0
      try {
        controller().cancel({ sessionId })
        await reply(peer, '⛔ 已请求中断')
      } catch (err) {
        await reply(peer, `中断失败：${err.message}`)
      }
      return true
    }
    if (lower === '/status') {
      let st = null
      try {
        if (sessionId) {
          st = await controller().state({ sessionId }, new AbortController().signal)
        }
      } catch {
        /* 冷会话读不到很正常 */
      }
      await reply(
        peer,
        [
          `会话: ${sessionId ? sessionId.slice(0, 16) + '…' : '（还没建）'}`,
          `目录: ${cwd}`,
          `状态: ${busy ? '执行中' : '空闲'}${queue.length ? ` / 排队 ${queue.length}` : ''}`,
          st ? `运行中: ${st.running} 活动: ${st.active}` : '运行中: 未知',
        ].join('\n'),
      )
      return true
    }
    if (lower.startsWith('/cd ')) {
      const target = t.slice(4).trim().replace(/^["']|["']$/g, '')
      if (!target) {
        await reply(peer, '用法：/cd E:\\PROJECT\\some-project')
        return true
      }
      try {
        if (!(await import('node:fs')).statSync(target).isDirectory()) throw new Error('不是目录')
      } catch {
        await reply(peer, `目录不可用：${target}`)
        return true
      }
      queue.length = 0
      resetSession(target)
      await reply(peer, `📁 工作目录切到 ${target}（新会话）`)
      return true
    }

    // 本插件不认识的 /xxx：先试 DSH 原生命令，认不出才当普通消息
    if (t.startsWith('/')) {
      const forwarded = await forwardNativeCommand(peer, t)
      if (forwarded) return true
    }

    return false
  }

  // ---------------------------------------------------------------- 收消息

  async function handleMessage(msg) {
    if (!msg || msg.message_type !== 1) return
    const key = String(msg.message_id || msg.client_id || msg.seq || '')
    if (isDuplicate(key)) {
      log('warn', 'duplicate_skipped', { key })
      return
    }
    const peer = msg.from_user_id || ''
    const session = store.session()
    const owner = session && session.userId
    if (!owner || peer !== owner) {
      log('warn', 'not_owner', {})
      return
    }
    if (msg.context_token) store.setContext(peer, msg.context_token)

    const text = extractText(msg)
    if (!text || !text.trim()) {
      await reply(peer, '暂不支持这种消息类型，发文字给我就行。')
      return
    }

    log('info', 'inbound', { chars: text.length })
    if (await handleCommand(peer, text)) return

    if (queue.length >= 5) {
      await reply(peer, '队列满了，等这轮跑完再发。')
      return
    }
    queue.push(text)
    drain(peer).catch((err) => log('error', 'drain_failed', { message: err.message }))
  }

  // ---------------------------------------------------------------- 长轮询

  async function pollLoop() {
    let failures = 0
    while (!stopped) {
      const session = store.session()
      if (!session || !session.token) {
        log('warn', 'no_credentials', { hint: 'node src/index.mjs login' })
        await sleep(20000)
        continue
      }
      let resp
      try {
        resp = await getUpdates({
          baseUrl: session.baseUrl,
          token: session.token,
          cursor: store.cursor(),
          timeoutMs: 38000,
        })
      } catch (err) {
        failures += 1
        log('error', 'poll_error', { message: err.message, failures })
        await sleep(failures >= 3 ? 30000 : 3000)
        if (failures >= 3) failures = 0
        continue
      }
      if (stopped) break
      if (!resp) continue // 长轮询客户端超时

      const ret = resp.ret ?? resp.errcode ?? 0
      if (ret !== 0) {
        failures += 1
        log('error', 'poll_rejected', { ret, errmsg: resp.errmsg })
        await sleep(ret === -14 ? 60000 : 5000)
        continue
      }
      failures = 0

      for (const msg of resp.msgs || []) {
        try {
          await handleMessage(msg)
        } catch (err) {
          log('error', 'handle_failed', { message: err.message })
        }
      }
      // 处理完这一批再推进游标：宁可重复（有 isDuplicate 兜底），也不丢消息。
      if (resp.get_updates_buf) store.setCursor(resp.get_updates_buf)
    }
    log('info', 'poll_stopped', {})
  }

  function start() {
    const session = store.session()
    log('info', 'started', {
      cwd,
      sessionId,
      hasToken: Boolean(session && session.token),
      owner: Boolean(session && session.userId),
    })
    // 启动即对齐 Workspace，让已有会话也能出现在侧边栏
    ensureWorkspace().catch((err) => log('warn', 'workspace_init_failed', { message: err.message }))
    // 离线自检：用假 ctx 跑一轮，验证 ask() 的记录解析与终止条件。
    if (process.env.DSH_WECHAT_SELFTEST === '1') {
      ;(async () => {
        try {
          await handleCommand('selftest-peer', '/resume')
          log('info', 'selftest_resume_list', { reply: lastReplyText })
          await handleCommand('selftest-peer', '/resume 1')
          log('info', 'selftest_resume_pick', { reply: lastReplyText, sessionId })
          const forwarded = await handleCommand('selftest-peer', '/compact')
          log('info', 'selftest_forward', { handled: forwarded, reply: lastReplyText })
          const unknown = await handleCommand('selftest-peer', '/nope')
          log('info', 'selftest_unknown', { handled: unknown })
        } catch (err) {
          log('error', 'selftest_cmd_failed', { message: err.message })
        }
        try {
          const text = await ask('selftest-peer', '自检')
          log('info', 'selftest_result', { text })
        } catch (err) {
          log('error', 'selftest_failed', { message: err.message })
        }
      })()
      return
    }
    pollLoop().catch((err) => log('error', 'poll_crashed', { message: err.message }))
  }

  function stop() {
    stopped = true
    queue.length = 0
    try {
      loginAbort.abort()
    } catch {
      /* ignore */
    }
    log('info', 'stopping', {})
  }

  // ------------------------------------------------------- 二维码登录（斜杠命令）

  const loginAbort = new AbortController()

  /** 把二维码内容渲染成 PNG：优先本地 qrcode 模块，否则用在线二维码服务。 */
  async function renderQrPng(content, outPath) {
    if (config.qrModule) {
      try {
        const mod = await import(config.qrModule)
        const lib = mod.default ?? mod
        if (typeof lib.toFile === 'function') {
          await lib.toFile(outPath, content, { width: 480, margin: 2 })
          return 'local'
        }
      } catch (err) {
        log('warn', 'qr_module_failed', { message: err.message })
      }
    }
    const endpoint =
      'https://api.qrserver.com/v1/create-qr-code/?size=480x480&data=' +
      encodeURIComponent(content)
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`二维码图片服务返回 HTTP ${res.status}`)
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(outPath, Buffer.from(await res.arrayBuffer()))
    return 'online'
  }

  function openFile(p) {
    try {
      const [cmd, args] =
        process.platform === 'win32'
          ? ['explorer.exe', [p]]
          : process.platform === 'darwin'
            ? ['open', [p]]
            : ['xdg-open', [p]]
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
      child.unref()
      return true
    } catch (err) {
      log('warn', 'open_failed', { message: err.message })
      return false
    }
  }

  async function showQr(content, outPath, round) {
    const how = await renderQrPng(content, outPath)
    const opened = openFile(outPath)
    log('info', 'qr_shown', { how, opened, round: round || 0 })
    return { how, opened }
  }

  async function runLoginCommand() {
    const outPath = join(dataDir, 'login-qr.png')
    const begin = await beginQrLogin()
    const shown = await showQr(begin.image, outPath, 0)

    // 后台等扫码，不阻塞命令返回
    waitQrLogin({
      qrcode: begin.qrcode,
      baseUrl: begin.baseUrl,
      dataDir,
      log,
      signal: loginAbort.signal,
      onRefresh: (image, round) => showQr(image, outPath, round),
    })
      .then((s) => log('info', 'wechat_connected', { accountId: s.accountId }))
      .catch((err) => log('error', 'wechat_login_failed', { message: err.message }))

    return [
      '微信登录二维码已生成。',
      shown.opened ? `已用默认看图器打开：${outPath}` : `请手动打开：${outPath}`,
      `图片来源：${shown.how === 'online' ? '在线二维码服务' : '本地 qrcode 模块'}`,
      '',
      '用手机微信扫码，并在手机上点确认。',
      '确认后不用重启 DSH，插件 20 秒内自动接管轮询。',
      '二维码约 5 分钟有效，过期会自动刷新，最多 3 次。',
    ].join('\n')
  }

  function registerWechatCommand() {
    const commands = ctx.commands
    if (!commands || typeof commands.register !== 'function') {
      log('warn', 'commands_unavailable', {})
      return
    }
    const definition = {
      name: 'wechat',
      description: '连接本机微信：弹出二维码，用手机扫码授权后即可从微信指挥 DSH',
      handler: async () => {
        try {
          return { kind: 'success', text: await runLoginCommand() }
        } catch (err) {
          log('error', 'wechat_command_failed', { message: err.message })
          return { kind: 'error', text: `微信登录失败：${err.message}` }
        }
      },
    }
    try {
      if (typeof ctx.effect === 'function') ctx.effect(() => commands.register(definition))
      else commands.register(definition)
      log('info', 'command_registered', { name: definition.name })
    } catch (err) {
      log('error', 'command_register_failed', { message: err.message })
    }
  }

  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        start()
        return () => stop()
      })
    } else {
      start()
    }
    registerWechatCommand()
  } catch (err) {
    log('error', 'apply_failed', { message: err.message })
  }
}
