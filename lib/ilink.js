import crypto from 'node:crypto'

/**
 * 微信 iLink Bot API（腾讯官方通道）。
 * 协议取自 @tencent-weixin/openclaw-weixin v2.4.10 的 src/api。
 */
export const DEFAULT_BASE = 'https://ilinkai.weixin.qq.com'

const CHANNEL_VERSION = '2.4.10'
const BOT_AGENT = 'dsh-wechat/0.1.0'
// 0x00MMNNPP: 2.4.10 -> (2 << 16) | (4 << 8) | 10
const APP_CLIENT_VERSION = String((2 << 16) | (4 << 8) | 10)

function randomUin() {
  return Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64')
}

function headers(token) {
  const h = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomUin(),
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': APP_CLIENT_VERSION,
  }
  if (token) h.Authorization = `Bearer ${token}`
  return h
}

function baseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT }
}

export async function apiPost({ baseUrl, endpoint, body, token, timeoutMs }) {
  const url = `${(baseUrl || DEFAULT_BASE).replace(/\/$/, '')}/${endpoint}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: headers(token),
      body: JSON.stringify({ ...body, base_info: baseInfo() }),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    return JSON.parse(text)
  } catch (err) {
    if (err && err.name === 'AbortError') return null // 长轮询客户端超时，正常
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** GET 请求：只带公共头，不带 Authorization，也不带 base_info（与官方客户端一致）。 */
export async function apiGet({ baseUrl, endpoint, timeoutMs = 35000 }) {
  const url = `${(baseUrl || DEFAULT_BASE).replace(/\/$/, '')}/${endpoint}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'iLink-App-Id': 'bot',
        'iLink-App-ClientVersion': APP_CLIENT_VERSION,
      },
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    return JSON.parse(text)
  } catch (err) {
    if (err && err.name === 'AbortError') return null
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** 长轮询收消息。返回 null 表示客户端超时（正常，直接重试）。 */
export function getUpdates({ baseUrl, token, cursor, timeoutMs = 38000 }) {
  return apiPost({
    baseUrl,
    endpoint: 'ilink/bot/getupdates',
    body: { get_updates_buf: cursor || '' },
    token,
    timeoutMs,
  })
}

/** 发一条文本。 */
export async function sendText({ baseUrl, token, to, text, contextToken, timeoutMs = 15000 }) {
  const msg = {
    from_user_id: '',
    to_user_id: to,
    client_id: `dsh-wechat-${crypto.randomUUID()}`,
    message_type: 2,
    message_state: 2,
    item_list: [{ type: 1, text_item: { text } }],
  }
  if (contextToken) msg.context_token = contextToken
  const resp = await apiPost({
    baseUrl,
    endpoint: 'ilink/bot/sendmessage',
    body: { msg },
    token,
    timeoutMs,
  })
  if (!resp) return { ok: false, code: 'network_timeout' }
  const ret = resp.ret ?? 0
  if (ret !== 0) return { ok: false, code: ret === -14 ? 'session_expired' : 'rejected', ret, errmsg: resp.errmsg }
  return { ok: true, messageId: resp.message_id }
}

/** 从入站消息里取纯文本（文本或语音转写）。 */
export function extractText(msg) {
  for (const item of msg.item_list || []) {
    if (item.type === 1 && item.text_item && item.text_item.text) return item.text_item.text
    if (item.type === 3 && item.voice_item && item.voice_item.text) return item.voice_item.text
  }
  return null
}

/** 按微信侧安全长度切块。 */
export function chunkText(text, size = 2000) {
  const out = []
  let rest = String(text || '')
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size * 0.5) cut = size
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest.length) out.push(rest)
  return out.length ? out : ['']
}
