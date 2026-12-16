# dsh-wechat

把微信变成 DSH 的一个输入口：微信里发消息，DSH 的 Agent 干活，结果发回微信。

- **出站长轮询**，不需要公网 IP、域名或服务器
- 扫码登录，支持多会话切换与中断
- 微信里可直接触发 DSH 的原生斜杠命令（`/compact`、`/model` 等）

MIT 许可，见 [LICENSE](./LICENSE)；第三方组件与商标说明见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。

## 目录

- [环境要求](#环境要求)
- [安装](#安装)
- [登录微信](#登录微信)
- [在微信里使用](#在微信里使用)
- [配置项](#配置项)
- [数据文件](#数据文件)
- [排障](#排障)
- [设计说明](#设计说明)
- [许可证](#许可证)

## 环境要求

| 依赖 | 要求 |
| --- | --- |
| DSH | 0.3.x，需要 `sessionController`、`workspaceRegistry`、`commands` 三个服务 |
| Node.js | >= 22.12.0 |
| 微信 | 一个可扫码登录的 iLink Bot |

## 安装

### 用插件管理器（推荐）

1. 把本仓库放到任意目录
2. 打开 DSH → 插件 → 添加插件 → 选中该目录

插件管理器会完成 link、写 profile 的 `package.json`，并把本包的 `cordis.patch.yml` 叠加进配置树。
安装后在插件页启用 `dsh-wechat`。首次安装通常需要重启一次 DSH，之后改代码热重载会自动生效。

> **不要**手动把目录复制进 profile 的 `node_modules` 再手改 `cordis.patch.yml`。
> 那样 Loader 仍会加载、功能也正常，但它不是「注册过的 bundle」——插件页看不到，也无法在界面里开关。

### 卸载

在插件页里关闭或移除。手动兜底：`pnpm remove dsh-wechat`，或在 profile 里删掉对应依赖行。

## 登录微信

凭证保存在 `~/.wechat-bridge/token.json`（Windows 下为 `%USERPROFILE%\.wechat-bridge\token.json`）。
两种登录方式写入的是同一个文件，二选一即可。

### 方式一：在 DSH 里执行 `/wechat`（推荐）

在 DSH 输入框执行 `/wechat`，它会：

1. 向微信申请登录二维码
2. 渲染成 PNG，存到 `~/.wechat-bridge/login-qr.png`
3. 调用系统看图器打开这张图
4. 后台轮询扫码状态，确认后把凭证写入 `token.json`

**扫完不用重启 DSH**：插件每轮长轮询都会重新读取 `token.json`，20 秒内自动接管。
二维码约 5 分钟有效，过期会自动刷新，最多 3 次。

### 方式二：用配套 CLI

如果你也装了配套的 CLI，可以用它登录：

```bash
node %USERPROFILE%\wechat-bridge\src\index.mjs login
```

Linux / macOS 换成 `~/wechat-bridge/src/index.mjs`。

## 在微信里使用

### 指令

| 指令 | 作用 |
| --- | --- |
| 直接发文字 | 交给 Agent 执行，返回最终答复 |
| `/help` 或 `帮助` | 指令列表 |
| `/new` 或 `/reset` | 开新会话 |
| `/resume` 或 `/sessions` | 列出最近 10 个会话 |
| `/resume <序号>` | 切到该会话，`/resume 0` 取消 |
| `/stop` 或 `/cancel` | 中断当前这一轮 |
| `/status` | 查看会话 id、工作目录、忙碌状态 |
| `/cd <目录>` | 切换工作目录（会开新会话） |
| `/wechat` | 重新扫码登录 |

### 其余斜杠命令会转发给 DSH

不在这张表里的 `/` 开头消息，会先交给 DSH 的原生命令注册表，因此 `/compact`、`/model`、`/goal`
这些都能从微信直接触发。

- 命令执行成功：把返回文字发回微信；失败时加 `❌` 前缀。
- DSH 也不认识的命令（语法或名字解析不到 `execute` 返回 `undefined`）会**回落成普通消息**发给模型，
  所以打错的命令不会凭空消失。
- 活 Agent 取不到时会先尝试一次冷恢复；会话不存在则提示先随便发一句话。
- 本插件自己的 7 个指令优先级更高，不会被转发覆盖。

### 回复末尾的上下文占用

每条回复结尾会多一行：

```
── 上下文 12.3%（123k / 1M）
```

数据来自 `ctx.sessions.get(sessionId)` 拿到的 `Session`，再交给 `ctx.tokenMeter.contextPressure(session)`，
读的是 provider 侧最近一次请求的真实 prompt 大小与该路由的上下文容量。

取不到（服务缺失、会话还没提交过请求）就**不加这一行**，不用估算值代替。
不想要它：设 `showContextPercent: false`。

## 配置项

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 设为 `false` 关闭插件 |
| `dataDir` | `~/.wechat-bridge` | 凭证与状态目录 |
| `cwd` | 启动目录 | 新会话的默认工作目录 |
| `agentPreset` | 空 | 指定 Agent 预设 |
| `sourceTag` | `[via WeChat]` | 正文前缀，设空字符串关闭 |
| `attachWorkspace` | `true` | 会话挂到 `cwd` 对应的 Workspace，否则落在「未分组」 |
| `showContextPercent` | `true` | 回复末尾附一行上下文占用 |
| `qrModule` | 空 | 本地 `qrcode` 模块的路径或包名；空则用在线二维码服务 |
| `turnTimeoutMs` | `900000` | 单轮硬超时（毫秒） |
| `progressAfterMs` | `20000` | 超过多久回一句「还在处理…」（毫秒） |

## 数据文件

全部位于 `dataDir`（默认 `~/.wechat-bridge`）：

| 文件 | 内容 |
| --- | --- |
| `token.json` | 微信 Bot 凭证，登录时写入，插件只读 |
| `login-qr.png` | 最近一次 `/wechat` 生成的二维码 |
| `plugin-cursor.json` | `get_updates_buf` 游标 |
| `plugin-context.json` | 每个对端最近一条消息的 `context_token` |
| `plugin-state.json` | 当前 `sessionId` / `cwd` |
| `plugin-resume.json` | `/resume` 用的会话列表 |
| `plugin.log.jsonl` | 插件日志 |

## 排障

**微信没反应**
先看 `plugin.log.jsonl`：没有 `started` 说明插件没加载；有 `started` 但没有 `inbound`，
说明长轮询没收到消息，检查网络与 `token.json`。

**`poll_rejected ret=-14`**
Bot 会话已过期。重新扫码：在 DSH 里执行 `/wechat`，或用 CLI 登录。
插件每 60 秒会自动重试，不需要重启 DSH。

**`no_credentials`**
`token.json` 不存在，先完成登录。

**`同一 token 只能有一个轮询者`**
不要同时运行 CLI 的 `serve`。一个 bot token 只允许一个 `getupdates` 消费者，两边会互相抢消息。

**会话不出现在侧边栏**
检查 `attachWorkspace` 是否为 `true`，以及 `cwd` 指向的目录是否存在。

## 设计说明

### 为什么只加正文前缀、不改 role

微信来的消息在投递时，正文会被加上 `[via WeChat] ` 前缀（可通过 `sourceTag` 配置），
但 **role 始终是 `user`**，不引入任何自定义角色。

原因：部分 provider 会审查消息角色白名单，只允许标准角色，一旦出现自定义 role 整条请求会被拒。
前缀只是文本，模型能据此区分消息来源，而 provider 看到的仍是一条普通用户消息。

### 为什么二维码要存成文件再弹窗

DSH 的 `CommandResult` 只有 `{ kind, text }` 两个字段，没有图片通道，
所以 `/wechat` 只能把二维码渲染成 PNG 落盘、再调用系统看图器打开，无法直接贴进对话。

## 与 CLI 的关系

本仓库只包含 DSH 插件，配套 CLI（`serve` / `mcp` / `login`）是另一个项目，不随本包分发。

两者共用同一套 iLink 协议实现和同一个 `token.json`，但**不要同时运行**：
一个 bot token 只允许一个 `getupdates` 消费者。本插件已覆盖 `serve` 的能力，
`login` 也可以直接用插件内的 `/wechat` 完成。

## 许可证

[MIT](./LICENSE) © 2026 Ayachine0721ne
