import fs from 'node:fs'
import { join } from 'node:path'
import { apiGet, apiPost, DEFAULT_BASE } from './ilink.js'

const BOT_TYPE = '3'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 取一张登录二维码。返回 qrcode（轮询用）和 image（内容，需要编码成二维码）。 */
export async function beginQrLogin({ baseUrl = DEFAULT_BASE } = {}) {
  const qr = await apiPost({
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`,
    body: { local_token_list: [] },
    timeoutMs: 15000,
  })
  if (!qr || !qr.qrcode) throw new Error('get_bot_qrcode 没有返回 qrcode')
  return { qrcode: qr.qrcode, image: qr.qrcode_img_content, baseUrl }
}

/**
 * 等待扫码结果。成功时把凭证写到 <dataDir>/token.json（与 CLI 的格式一致），
 * 插件下一轮长轮询会自动读到。
 */
export async function waitQrLogin({
  qrcode,
  baseUrl = DEFAULT_BASE,
  dataDir,
  log,
  onRefresh,
  signal,
  deadlineMs = 8 * 60 * 1000,
  maxRefresh = 3,
}) {
  let currentBase = baseUrl
  let currentQr = qrcode
  let refresh = 0
  let scanned = false
  const deadline = Date.now() + deadlineMs

  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw new Error('已取消')

    let st
    try {
      st = await apiGet({
        baseUrl: currentBase,
        endpoint: `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(currentQr)}`,
        timeoutMs: 35000,
      })
    } catch (err) {
      log('warn', 'qr_poll_error', { message: err.message })
      await sleep(1500)
      continue
    }
    if (!st) {
      await sleep(1000)
      continue
    }

    switch (st.status) {
      case 'wait':
        break

      case 'scaned':
        if (!scanned) {
          scanned = true
          log('info', 'qr_scanned', {})
        }
        break

      case 'scaned_but_redirect':
        if (st.redirect_host) {
          currentBase = st.redirect_host.startsWith('http')
            ? st.redirect_host
            : `https://${st.redirect_host}`
          log('info', 'qr_redirect', { host: st.redirect_host })
        }
        break

      case 'expired': {
        refresh += 1
        if (refresh > maxRefresh) throw new Error('二维码多次过期，请重新执行命令')
        const next = await beginQrLogin({ baseUrl: currentBase })
        currentQr = next.qrcode
        scanned = false
        log('info', 'qr_refreshed', { round: refresh })
        if (onRefresh) await onRefresh(next.image, refresh)
        break
      }

      case 'need_verifycode':
      case 'verify_code_blocked':
        throw new Error('这次登录要求输入数字验证码，请改用命令行：node src\\index.mjs login')

      case 'binded_redirect':
        throw new Error('该 Bot 已绑定其它实例；先停掉那边，或直接复用已有 token')

      case 'confirmed': {
        const session = {
          token: st.bot_token,
          baseUrl: st.baseurl || currentBase,
          accountId: st.ilink_bot_id || null,
          userId: st.ilink_user_id || null,
          savedAt: new Date().toISOString(),
          source: 'plugin-command',
        }
        if (!session.token) throw new Error('已确认登录但没有返回 bot_token')
        fs.mkdirSync(dataDir, { recursive: true })
        fs.writeFileSync(join(dataDir, 'token.json'), JSON.stringify(session, null, 2))
        log('info', 'qr_login_confirmed', { accountId: session.accountId })
        return session
      }

      default:
        log('warn', 'qr_unknown_status', { status: st.status })
        break
    }

    await sleep(1000)
  }

  throw new Error('登录超时（未在有效期内扫码确认）')
}
