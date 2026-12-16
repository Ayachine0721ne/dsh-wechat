# dsh-wechat

DeepSeek Harness 的微信通道插件。用腾讯官方 iLink Bot 协议把**微信消息投给 DSH 的 Agent**，
再把回复发回微信。全程出站长轮询，**不需要公网 IP、不需要域名、不需要服务器**。

## 为什么只加正文前缀

微信来的消息在投递时正文会被加上 `[via WeChat] ` 前缀（可配置）。
**role 始终是 `user`**，不引入任何自定义角色 —— 有些 provider 会审查消息角色白名单，
只允许标准角色，一旦出现自定义 role 整条请求就会被拒。

前缀只是文本，模型能据此区分来源，provider 看到的仍是一条普通用户消息。

## 前置条件

- DSH 0.3.x（`sessionController` + `workspaceRegistry` 可用）
- 一个已经扫码登录的微信 Bot：`~/.wechat-bridge/token.json`
  （可在 DSH 里用 `/wechat` 命令生成，也可以由 CLI `node src/index.mjs login` 写入，两边共用）

## 在 DSH 里扫码登录：`/wechat`

在 DSH 的输入框里执行：

```
/wechat
```

它会：

1. 向微信申请一张登录二维码
2. 渲染成 PNG 存到 `~/.wechat-bridge/login-qr.png`
3. **调用系统看图器弹出这张图**
4. 后台轮询扫码状态，确认后把凭证写进 `token.json`

**扫完不用重启 DSH** —— 插件每轮长轮询都会重新读 `token.json`，20 秒内自动接管。
二维码约 5 分钟有效，过期自动刷新（最多 3 次）。

二维码的渲染优先用本地 `qrcode` 模块（配 `qrModule` 指向它），没配则回落到在线
二维码服务（`api.qrserver.com`）。回落路径需要外网，但整个插件本来就要连微信服务器。

命令本身只返回文字 —— DSH 的 `CommandResult` 只有 `{kind, text}`，没有图片通道，
所以只能存文件再弹窗，不能直接贴进对话里。

## 安装

把整个目录拷到目标机器上任意位置，然后在 DSH 里：

**插件 → 添加插件 → 选中这个目录**

插件管理器会自己完成 pnpm link、写 profile 的 `package.json`，并把本包的
`cordis.patch.yml` 作为一层叠加进配置树。

> **不要**手动把目录拷进 profile 的 `node_modules` 再手改 `cordis.patch.yml`。
> 那样 Loader 照样会加载（功能是好的），但它不是「注册过的 bundle」，
> 插件页看不到、也不能在界面里开关。

装完在插件页把 `dsh-wechat` 打开。首次安装通常需要重启一次 DSH；
之后改代码热重载会自己接管（profile 里的 `node_modules/dsh-wechat` 是指向本目录的软链）。

## 卸载

在插件页里关掉或移除。手动兜底：`pnpm remove dsh-wechat` 或在 profile 里删掉该依赖行。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关插件 |
| `dataDir` | `~/.wechat-bridge` | 凭证与状态目录 |
| `cwd` | 启动目录 | 新会话的默认工作目录 |
| `agentPreset` | 空 | 指定 Agent 预设 |
| `sourceTag` | `[via WeChat]` | 正文前缀，设空字符串关闭 |
| `attachWorkspace` | `true` | 会话挂到 `cwd` 对应的 Workspace（否则落在「未分组」） |
| `showContextPercent` | `true` | 回复末尾附一行上下文占用 |
| `qrModule` | 空 | 本地 `qrcode` 模块的路径或包名；空则用在线二维码服务 |
| `turnTimeoutMs` | `900000` | 单轮硬超时 |
| `progressAfterMs` | `20000` | 多久后回一句「还在处理…」 |

## 微信里能发的指令

| 指令 | 作用 |
|---|---|
| 直接发文字 | 交给 Agent 执行，返回最终答复 |
| `/help`（或 `帮助`） | 指令列表 |
| `/new` `/reset` | 开新会话 |
| `/resume` | 列出最近 10 个会话 |
| `/resume <序号>` | 切到该会话（`/resume 0` 取消） |
| `/stop` `/cancel` | 中断当前这一轮 |
| `/status` | 会话 id、目录、忙碌状态 |
| `/cd <目录>` | 切工作目录并开新会话 |

## 其余斜杠命令会转给 DSH

不在这张表里的 `/` 开头的文本，先交给 DSH 的原生命令注册表 —— `/compact`、`/model`、
`/goal` 这些都能从微信直接触发：

```js
const agent = ctx.agents.get(sid) ?? (await ctx.sessionController.resolveAgent(sid)).agent
const exec = await ctx.commands.execute(agent, line, [], signal)
// exec === undefined  →  DSH 也不认识这个命令
```

- 命中的命令把 `CommandResult.text` 回给你；`kind: 'error'` 会加 ❌ 前缀。
- `execute` 在**语法或名字解析不到**时返回 `undefined`，这时才回落到「当普通消息发给模型」，
  所以打错的命令不会凭空消失。
- 活 Agent 取不到时会先走一次冷恢复；会话根本不存在则直接提示先发一句话。
- 本插件自己的 6 个指令（`/new` `/resume` `/stop` `/status` `/cd` `/help`）优先级更高，
  不会被转发覆盖。

## 回复末尾的上下文占用

每条回复结尾会多一行：

```
── 上下文 12.3%（123k / 1M）
```

数据来自 `ctx.sessions.get(sessionId)` 拿到的 `Session`，再交给
`ctx.tokenMeter.contextPressure(session)` —— 读的是 provider 侧最近一次请求的真实
prompt 大小和该路由的上下文容量。

取不到（服务缺失、会话还没提交过请求、字段尚未记录）就**不加这一行**，不会用估算值糊弄。
关掉它：`showContextPercent: false`。

## 数据文件

```
~/.wechat-bridge/
  token.json            微信 Bot 凭证（CLI 登录写入，插件只读）
  plugin-cursor.json    get_updates_buf 游标
  plugin-context.json   每个对端最近一条消息的 context_token
  plugin-state.json     当前 sessionId / cwd
  plugin-resume.json    /resume 列表
  plugin.log.jsonl      插件日志
```

## 排障

**微信没反应**：看 `plugin.log.jsonl`。没有 `started` 说明插件没加载；有 `started` 但没有
`inbound` 说明长轮询没收到消息。

**`poll_rejected ret=-14`**：Bot 会话过期，跑一次 CLI 登录重新扫码：

```powershell
node C:\Users\96962\wechat-bridge\src\index.mjs login
```

（插件会每 60 秒重试，不需要重启 DSH。）

**`no_credentials`**：`token.json` 不存在，先把 CLI 那边登录好。

**同一 token 只能有一个轮询者**：不要再同时跑 CLI 的 `serve`，两边会互相抢
`getupdates`。

**会话不出现在侧边栏**：检查 `attachWorkspace` 是否为 `true`，以及 `cwd` 是否为存在的目录。

## 与 CLI 版本的关系

`C:\Users\96962\wechat-bridge` 里的 CLI（`serve` / `mcp` / `login`）和本插件共用同一套
iLink 协议实现与同一个 `token.json`，但**不要同时运行**：一个 bot token 只允许一个
`getupdates` 消费者。本插件负责 `serve` 那部分能力；`login` 仍需走 CLI。
