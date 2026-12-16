import fs from 'node:fs'
import { join } from 'node:path'

/**
 * 插件自己的日志：写到 <dataDir>/plugin.log.jsonl。
 * 不依赖宿主 logger 的可用性，出问题总能有据可查。
 */
export function createLog(dataDir) {
  const file = join(dataDir, 'plugin.log.jsonl')
  return function log(level, event, data) {
    const line = { ts: new Date().toISOString(), level, event, ...(data || {}) }
    try {
      fs.appendFileSync(file, JSON.stringify(line) + '\n')
    } catch {
      /* 日志失败不能影响主流程 */
    }
    if (level === 'error') {
      try {
        console.error('[dsh-wechat] ' + event, JSON.stringify(data || {}))
      } catch {
        /* ignore */
      }
    }
  }
}
