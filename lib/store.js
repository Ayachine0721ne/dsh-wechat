import fs from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 极简状态存储。刻意不复用 CLI 那套 store：
 * 插件只需要「凭证 + 游标 + 每个对端最近一次 context_token + 当前 sessionId」。
 * token.json 由 `node src/index.mjs login` 写入，格式保持一致，两边共享。
 */
export function createStore(dataDir) {
  const at = (f) => join(dataDir, f)

  const readJson = (f, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(at(f), 'utf8'))
    } catch {
      return fallback
    }
  }
  const writeJson = (f, value) => {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      fs.writeFileSync(at(f), JSON.stringify(value, null, 2))
    } catch {
      /* 写失败会在下次读时退化为内存态 */
    }
  }

  return {
    dir: dataDir,

    session() {
      const s = readJson('token.json', null)
      return s && s.token ? s : null
    },

    cursor() {
      const c = readJson('plugin-cursor.json', {})
      return typeof c.value === 'string' ? c.value : ''
    },
    setCursor(value) {
      writeJson('plugin-cursor.json', { value: value || '' })
    },

    context(peer) {
      const all = readJson('plugin-context.json', {})
      return all[peer] || null
    },
    setContext(peer, token) {
      if (!token) return
      const all = readJson('plugin-context.json', {})
      all[peer] = { token, ts: Date.now() }
      writeJson('plugin-context.json', all)
    },

    state() {
      return readJson('plugin-state.json', { sessionId: null, cwd: null })
    },
    saveState(next) {
      writeJson('plugin-state.json', { ...this.state(), ...next })
    },

    resumeTable() {
      const t = readJson('plugin-resume.json', [])
      return Array.isArray(t) ? t : []
    },
    saveResumeTable(list) {
      writeJson('plugin-resume.json', Array.isArray(list) ? list : [])
    },
  }
}

export function defaultDataDir() {
  return join(homedir(), '.wechat-bridge')
}
