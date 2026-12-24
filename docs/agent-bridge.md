# 本地 Agent 桥接设计

目标版本：0.7.0。状态：B1 + B2 已实现——bridge 全链路（server/turn/token/claude 适配器）+ 扩展侧（client/render/引擎切换/事件渲染）+ 设置页 Agent 区；0.5.0 在协议上追加会话工作区（`cwdBase`/`workspaceId`）与分块上传（`upload.*`），修复 resume 后 bridge 会话 id 丢失、`agentSessionId` 存错两个 bug，并新增 codex 适配器（`bridge/agents/codex.js`，协议 schema 取自 `codex app-server generate-json-schema`，0.162.x 实测）；`bridge/turn.test.js`、`bridge/server.test.js`、`bridge/codex-adapter.test.js`、`bridge/smoke.js`、`bridge/live-check.js`（真机 turn）全部通过。协议收紧（PS-6）：握手带协议版本 `v`（现 2，缺失按 1 兼容老扩展）、来源只认 manifest 固定 key 决定的扩展 ID（`bridge/known-extensions.js`，fork 经 `VELA_EXTRA_EXTENSION_IDS` 追加）、token 只发给认得的 ID（无 token 自动配对照旧，错 token 拒）、事件按会话投递（拥有者 + 显式订阅，不再全量广播）、`fs.*` 可带 `root` 把请求路径约束在授权目录内、`workspace.remove` 只收 `conv:UUID`。第十六轮起：自动放行档（bypassPermissions）的内网红线审批挂 PreToolUse 钩子——工具参数里抽到本机 / 内网地址（判定用 `bridge/private-address.js`，与扩展侧逐字节同一份）就走审批管线问一次，180 秒不决定桥侧先拒并补发 `permission_settled`，本轮停止 / `session.cancel` 双端撤销等待中的卡。第二十三轮起 codex 适配器的自动放行档同享这套体验（见下方 codex 适配器「权限模式」行），地址抽取（`extractPrivateAddresses` / 红线措辞）也从 claude 适配器迁进 `bridge/private-address.js` 单一规则源（codex 适配器经它 import，不 import claude.js——会拖进 Claude SDK 依赖）。参考实现：Orca（`src/main/claude`、`src/main/codex`、`src/main/acp`）。

## 需求概述

聊天框从"直连 LLM 的输入输出框"升级为本地 agent 的前端：

1. 自动检测本机的 claude code / codex，用户按会话选择 agent；对话与工作流全部由 agent 执行，不再单独配 LLM key（复用 agent 自身登录态）。后续可扩展更多 agent。
2. 会话可绑定本地一个或多个目录作为 agent 上下文。
3. 会话可设置工作目录；会话可保存并恢复（agent 侧 resume + 本地 transcript 回放）。

硬约束：Chrome 扩展不能启动本地进程、不能枚举本地目录。必须新增一个本地伴生进程（bridge），扩展经 WebSocket 与它通信。这是本设计唯一的新架构件，其余是接线。

保留约束：直连 LLM 模式不删除。agent 模式要求装 CLI + bridge 常驻，轻量问答场景直连更合适。两种引擎做成会话级开关，共存于同一会话列表。

## 总体架构

```
chrome 扩展                                  本机
┌─────────────────────────────┐
│ 聊天卡 / 侧边栏 / 独立聊天页    │          ┌──────────────────────────────┐
│  ├─ llm/store.js  直连（不动） │          │ bridge（Node 进程，repo 内     │
│  └─ agent/client.js ─────────┼──WS──────▶ bridge/ npm 项目，非零依赖）   │
│     WS 客户端 + 事件渲染       │  127.0.0.1│  ├─ server    WS + token 鉴权 │
│ options 页                    │  :39217   │  ├─ registry  探测 + 适配器表  │
│  └─ bridge/agent 设置区       │           │  ├─ claude    Claude Agent SDK│
└─────────────────────────────┘           │  └─ codex     app-server(已实现)│
                                          └──────────────────────────────┘
SW 职责不变：右键菜单 / pendingTask / 浮窗注册。不碰 WS、不碰 agent。
```

与 Orca 的对应关系与选型依据：

| Orca | 本设计 | 依据 |
|---|---|---|
| Electron main 进程承载 agent 连接 | bridge 进程 | 扩展无 Node 环境等价物 |
| renderer 聊天 UI | 扩展页内聊天卡 / 侧边栏 | 同为纯事件消费者 |
| claude 走 Claude Agent SDK | 同（`@anthropic-ai/claude-agent-sdk`） | 权限审批（`canUseTool`）、resume、控制协议手写是维护坑；Orca 以 contract pin 测试锁 SDK 行为，佐证接口不稳定、不宜裸解析 |
| codex 走 `codex app-server` JSON-RPC | 同（B2） | Orca 的 `codex-app-server-client` 证明这是 codex 的维护接口；`exec --json` 面向一次性任务 |
| 其他 agent 走 ACP，launch spec 即数据 | B3 采纳：加 agent = 加一行适配器描述 | `acp-launch-specs.ts` 的做法 |
| 聊天 UI 只消费归一化 session update | 同，事件词汇直接沿用 ACP | 见"归一化事件" |

ACP 的 `session/new` 自带 `cwd` + `additionalDirectories`，与需求 2/3 一一对应；权限审批走 `session/request_permission`。归一化事件沿用 ACP 词汇，B3 接 ACP agent 时零翻译。

## 模块设计

### bridge/（repo 内 npm 项目）

独立 `package.json`，依赖 `@anthropic-ai/claude-agent-sdk`。扩展本体保持零依赖；bridge 只在本机 `npm i` 一次。

| 文件 | 职责 |
|---|---|
| `bridge/server.js` | 启动：生成/读取 token，绑 `127.0.0.1:39217`（`--port` 可配），单实例锁（端口占用即退出并提示）。每连接：校验 Origin（只放行 `chrome-extension://<已知扩展 ID>`，未知 ID 握手前即拒），首条消息必须为 `hello`；协议版本缺失按 1、显式 <1 或 >2 拒；token 匹配直接放行，无 token 自动配对（响应下发当前 token，客户端存下复用），错 token 拒绝。事件按会话投递（拥有者连接 + `events.subscribe`/`events.replay` 订阅者）。分发 `upload.*` 到上传管道，每分钟 sweep 闲置上传。 |
| `bridge/workspace.js` | 工作区解析（`baseDir/<workspaceId>`，mkdir recursive）与 `sanitizeRelPath` 清洗；`createUploadManager` 分块上传状态机（begin/chunk/end/cancel/sweep）。与 session 生命周期解耦。 |
| `bridge/registry.js` | 探测：对每个适配器跑其 `probe()`（如 `claude --version`，3s 超时）；返回 `[{id, name, version, authed}]`。`authed` 由适配器判定（claude：`~/.claude` 凭证存在；探测失败归为未安装）。 |
| `bridge/turn.js` | 会话与 turn 状态机：`sessions: Map<sessionId, {agentId, agentSessionId, cwd, contextDirs, busy}>`。spawn 归 bridge 管，记 pid；客户端断开不杀子进程，重连后事件按 `seq` 补发（每会话保留最近 500 条环形缓冲）。 |
| `bridge/agents/claude.js` | claude 适配器，包 Claude Agent SDK 的 `query()`。 |
| `bridge/agents/codex.js` | codex 适配器：spawn `codex app-server`（JSON-RPC over stdio，按行分帧），每轮一个进程，initialize → thread/start或resume → turn/start，通知归一化后经 emit 出去。协议 schema 取自 `codex app-server generate-json-schema`（0.162.x 实测）。 |

### 扩展侧

| 文件 | 职责 |
|---|---|
| `src/agent/client.js` | WS 客户端：连接、`hello` 握手、请求/响应配对（id 关联）、事件分发、断线重连（指数退避，封顶 10s）、`seq` 缺口时 `events.replay`。运行在聊天卡/侧边栏/聊天页上下文，SW 不参与。 |
| `src/agent/render.js` | 归一化事件 → 渲染模型：文本增量并入当前消息；`agent_thought_chunk` 进可折叠"思考"；`tool_call`/`tool_call_update` 渲染为步骤行（工具名 + 状态 + 摘要 + 耗时），`parentId` 归组出子智能体折叠；`plan` 渲染为待办列表；`permission.request` 渲染为内联审批卡。 |
| `src/ui/chat-ui.js`（改） | engine=agent 时走 `agent/client.js`，engine=llm 走原 `streamChat`；输入框、会话列表、持久化逻辑共用。composer 左侧附件（回形针/拖放/粘贴）与知识库（书形按钮弹层）入口；每轮 turn 带 `cwdBase`/`workspaceId` 建会话。 |
| `src/agent/compose.js` | 纯函数：知识库 local 条目去重为 `contextDirs`；知识库上传件与本条消息附件以工作区相对路径附加进 prompt。 |
| `src/options/`（改） | 新增"本地 Agent"设置区：bridge URL、"检测 agent"按钮（展示版本/未登录及 `loginCommand` 引导）、默认 agent 选择、工作基础目录（baseDir）。token 首次握手自动配对，界面不出现。 |

manifest 不需要新权限：扩展页连 `ws://127.0.0.1` 不受 MV3 CSP 的 `connect-src` 限制；https 页面里的扩展源 iframe 连 localhost 属安全上下文豁免。

## 接口设计

### WS 协议

客户端 → bridge，请求/响应按 `id` 配对：

```
hello        {token, v, caps?}                         → {ok, v, bridgeVersion；无 token（自动配对）或未配对时附 token；错 token / 版本越界拒}
agents.list  {}                                        → {agents: [{id, name, version, authed, loginCommand}]}
models.list  {agentId}                                 → {models: [modelId, ...]}
session.new  {agentId, cwdBase, workspaceId, contextDirs[], permissionMode, projectDir, model} → {sessionId, cwd, workspacePath}
session.resume {agentId, agentSessionId, cwdBase, workspaceId, contextDirs[], permissionMode, projectDir, model} → {sessionId, cwd, workspacePath}
session.prompt {sessionId, text}                       → {accepted, rollbackable?}（事件走 event 流；rollbackable:true = 本轮 turn 前已对工作区快照成功，session.rollback 可回滚）
session.rollback {sessionId}                           → {ok, added, restored}（按最近快照还原该会话工作区：本轮新增删除、修改/删除恢复；added/restored 是两类计数；无快照报 no-snapshot、busy 报 turn-busy；成功后快照即清）
session.cancel {sessionId}                             → {ok}
permission.respond {sessionId, requestId, outcome: 'allow'|'deny'} → {ok}
fs.check     {path, root?}                             → {exists, isDirectory, size?, mtimeMs?, isSymlink}
fs.list      {path, root?, hidden?, stat?, limit?}     → {path, parent, entries:[{name,path,isDirectory,isSymlink,size?,mtimeMs?}], truncated}   // 默认过滤点号 / $ 开头；hidden 保留，stat 给文件附 size/mtimeMs；limit 默认 1000（浏览器 UI），封顶 50000（LLM 文件工具用）
fs.read      {path, root?, maxBytes?}                  → {path, size, mtimeMs, b64}（默认上限 30MiB，封顶 64MiB；LLM 任务读知识库里的本机路径）
fs.write     {root?, path | cwdBase+workspaceId+relPath, content} → {path, bytes}（≤10MiB，父目录自动创建，覆盖同名文件）
events.replay {sessionId, fromSeq}                     → {events: [...]}（并视为对该 sessionId 的订阅）
events.subscribe {sessionId}                           → {ok}（订阅该会话的实时事件）
upload.begin {cwdBase, workspaceId, relPath, overwrite?} → {uploadId, path, name}   // overwrite=true 原名覆盖（默认重名加 “ -2” 后缀）
upload.chunk {uploadId, b64}                           → {bytes}
upload.end   {uploadId}                                → {path, name, bytes}
upload.cancel {uploadId}                               → {ok}（幂等）
workspace.remove {cwdBase, workspaceId}                → {removed}（幂等；workspaceId 只收会话 ID 形状 conv:UUID）
bridge.shutdown {}                                     → {ok}（回 ok 后关连接并优雅退出进程）
```

- `hello` 的 `v`（协议版本，现 2）：缺失按 1 处理（老扩展继续可用）；显式 <1 或 >2 拒（回 `protocol-version` 错误帧后断开）。token 纪律：token 只发给认得的 ID——无 token 走自动配对（响应下发当前 token），带 token 且不匹配拒绝（`auth-failed`，不再无条件回显）。
- `hello` 的 `caps`（0.9.0 起加法字段）：扩展上报能力对象（现 `{'pageReadV1': true, 'pageShotV1': true, 'pageActV1': true}`），bridge 原样记在连接上（`ws.extCaps`），不校验、不回显；缺字段 = 老扩展，能力不存在。旧 bridge 不认识该字段自然忽略，不受影响。能力判定每轮开 turn 时按当次连接的 caps 现算（`parseCaps` → `{pageRead, shot, act}`），不随会话定格——扩展能力升级即开即用。
- `root`（PS-6，fs.* 可选）：请求路径 realpath 后必须落在 `root` 的 realpath 之内，否则报 `{code:'outside-root'}`；符号链接 realpath 解析后出界同样拒；目标尚不存在（fs.write 新文件）按最深已存在祖先判界。root 缺省行为不变（设置页手动浏览路径不受限）。root 来自扩展的 KB 条目配置，AI 只能改请求路径——root 正是防 AI 改路径的。

- `bridge.shutdown`：设置页「停止 bridge」按钮。服务端先回 ok 响应再关 `wss`/`httpServer` 并退出（100ms 延时保证响应帧发出）；客户端发出后应预期断连，不当作错误。bridge 启动时在 Windows 注册 `vela-bridge://` URL 协议（`HKCU\Software\Classes`，幂等覆盖），设置页「启动」按钮导航 `vela-bridge://launch` 由 `launcher.vbs` 拉起进程（端口已占用时新实例自行退出，幂等）；`VELA_NO_PROTOCOL_REGISTER=1` 跳过注册。

工作区与上传语义（0.5.0）：

- `workspaceId` 存在时，cwd = `expandTilde(cwdBase || ~/.vela-bridge/workspaces)/<workspaceId>`，bridge `mkdirSync recursive` 创建后作为会话 cwd 返回；workspaceId 只放行 `[A-Za-z0-9:_-]{1,128}`，其余报 `bad-workspace`（id 中的 `:` 映射为 `-` 作目录名，Windows 不允许冒号）。无 `workspaceId` 时退回 `params.cwd`，兼容旧客户端。
- `projectDir`（会话绑定的项目目录）存在时覆盖 cwd（`resolve(expandTilde(...))`，不存在或不是目录报 `bad-path`）；工作区照常创建并作为 `workspacePath` 返回（上传/知识库仍落工作区），且自动追加进 `contextDirs`，agent 免审批读取上传件。无绑定时 `workspacePath` 即工作区根。`permissionMode` 会话级覆盖：扩展侧每轮 session.new/resume 带上 `conv.permissionMode || 设置页默认`，切模式无需新会话。
- `contextDirs` 逐条 `expandTilde` 后交给适配器作 `additionalDirectories`。
- `model`（可选字符串，trim 后截 100 字符）透传给适配器：claude-code 适配器非空时作 SDK `query()` 的 `model` 选项，空串用 SDK/CLI 默认模型。扩展侧来源两级：输入框下方的会话级下拉 `conv.model` 优先，回退设置页 agent 卡「模型」全局默认。
- `models.list` 由适配器拉自己背后的模型列表（claude-code：`GET {ANTHROPIC_BASE_URL || https://api.anthropic.com}/v1/models?limit=100`，鉴权用 `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY` 环境变量，8s 超时；codex：起临时 `codex app-server` 发 `model/list` 取 `data[].id` 并过滤 hidden，10s 上限，失败退 config.toml 的默认模型）。走中转网关时返回网关真实模型（如 glm-* 系列）；官方订阅登录没有 key，接口 401 报错，扩展侧捕获后回退预设别名（claude 系 opus/sonnet/haiku；codex 系无静态别名，只留默认项），聊天不受影响。适配器未实现该方法的返回空列表。扩展侧下拉的列表缓存按 agentId 分键，切换 agent 即重拉，不沿用上一个 agent 的列表。
- `upload.*` 与 session 生命周期解耦（知识库上传可能发生在首条消息之前）：`begin` 以 `wx` 独占创建落盘文件，重名自动加 ` -2`/` -3` 后缀（≤100 次，超过报 `file-exists`）；`chunk` 收 base64 块（单文件累计上限 200MB，超限报 `too-large` 并删除半成品）；`end` 落定返回绝对路径、实际落盘名与字节数；闲置 10 分钟的上传由每分钟一次的 sweep 清理。单块建议 ≤1MiB base64（ws maxPayload 100MiB）。
- `fs.list` 供知识库面板浏览本机目录：跳过 `.`/`$` 开头的隐藏与系统项，symlink 按 stat 结果归类，目录优先、字母序排序，超 1000 条截断（`truncated:true`）。Windows 盘根之上无父目录，在盘根额外列出所有存在的盘符作目录项并钉在列表最前（`localeCompare` 把 `:` 当可忽略标点，混排会被埋掉），跨盘浏览不被困在启动盘；盘符探测并行做且单盘 250ms 超时、结果缓存 60s——断连的网络映射盘/空读卡器单次 stat 可阻塞数秒，串行探测会拖住整个盘根列表，探测超时的盘不列出但仍可经路径跳转直达。symlink 归类（stat 目标）也并行做。读不到的路径报 `bad-path`。扩展页无本机 fs 权限，这是勾选真实路径零拷贝引用的唯一入口；面板头部另有路径跳转框，粘贴绝对路径回车直达。
- `fs.write` 会话导出等一次性小文件写入：`path` 为绝对/~ 路径，或走与 upload 一致的工作区三元组 `cwdBase+workspaceId+relPath`（relPath 过 `sanitizeRelPath`）。内容为 UTF-8 文本，上限 10MiB（超限报 `too-large`），父目录自动创建，同名文件直接覆盖。
- `workspace.remove` 删除 `expandTilde(cwdBase || 默认)/<workspaceId>`（id 校验与映射规则同 `resolveWorkspaceRoot`），目录不存在返回 `{removed:false}`，幂等。
- 轮级快照与回滚（0.8.0）：`session.prompt` 在开 turn 前把会话工作区整棵快照到同级 `<workspaceRoot>.snap/<毫秒时间戳>/`（workspaceId 必须是 conv:UUID 形状，与 `workspace.remove` 同一校验），同一工作区只保留最近一个快照；文件总量 > 50MB 放弃快照（响应不带 `rollbackable`，该轮不可回滚，旧快照原样保留）；工作区尚不存在也建空快照（本轮新建文件回滚时全部删除）。`session.rollback` 按最近快照还原（现在有、快照里没有的删除并计 `added`；快照里有的放回并计 `restored`），成功后清快照目录；快照与工作区一起被 `workspace.remove` 清理。快照失败不拦消息发送（降级为该轮不可回滚）。还原路径逐段校验（与 `sanitizeRelPath` 同族：拒 `..` / 分隔符 / 空字节），符号链接不回放。

bridge → 客户端，事件帧统一：

```
{type:'event', sessionId, seq, event}
{type:'error', id?, error: {code, message}}
```

### bridge → 扩展反向请求（0.9.0，读页）

agent 适配器在 turn 中需要读当前活动标签页时，经同一条 WS 连接向扩展发反向请求帧（与事件帧同向、无 `op` 分发语义，扩展侧按 `id` 配对回包）：

```
{type:'request', id:'q<n>', op:'page.read', params}   → 扩展回 {id, ok, result} / {id, ok:false, error:{code, message}}
```

- `page.read {mode:'meta'}` → `{url, title, tabId}`（只读元数据，不注入页面）；`page.read {mode:'full', tabId?}` → `{url, title, tabId, text, truncated}`（正文，扩展侧已按 50000 codepoint 截断并带 `truncated` 标注，bridge 侧再校验一次截断，代理对安全）。**0.11.0 / 扩展 1.18.0 起结果可带加法字段 `stats`**：`{chars, iframes, canvases, linkRatio}`——`chars` = 合并后正文 codepoint 长度（截断前）、`iframes` = 可见 iframe 数 − 已合并子帧数（下限 0：已取到正文的子帧不算「缺失内容」，与扩展侧 needsShotHint 口径一致）、`canvases` = 可见 canvas 数、`linkRatio` = 链接文本占比（0~1）。统计探针（独立 6s 预算的并行注入）失败时整个 `stats` 字段不回——不是回全零（全零会被误判成弱正文）；正文 `text`/`truncated` 的组装路径零改动。兼容矩阵：旧扩展（≤1.17.0）不带 `stats` → 桥侧按「正文 <200」旧规则判定，行为与 0.10.0 逐字节一致；旧桥（≤0.10.0）收到 `stats` 字段自然忽略不崩（与 `truncated` 加法字段同机制）。`tabId` 来自 meta 回执——确认后读的必须是用户确认过的那个标签页，不漂移到当前活动页。
- `page.shot {tabId?}`（0.10.0，读页兜底）→ `{dataUrl}`——扩展侧 `chrome.tabs.get(tabId)` 校验目标仍在且 `active === true`（用户切走了报 `tab-inactive`，已关闭报 `tab-gone`，不截错页），再经 `captureVisibleTab` 全局限频队列截可见区回 PNG dataUrl；压缩不在 SW（无 canvas），由扩展页上下文按截图问答同款阶梯压缩成 JPEG（≤1280 宽、≤2MB）。触发判据（桥侧 `pageNeedsShot`，0.11.0 起为质量判断）：`page.read` full 结果带 `stats` 时按质量算——`chars<200` 绝对底线、`chars<1200` 或目录 / 导航式链接页（`linkRatio>0.65` 且 `chars<3000`）、可见 iframe / canvas 未被正文捕获（`iframes>0 || canvases>0`）都触发；`truncated` 时永不触发；`stats` 缺失（旧扩展 / 探针失败）→ 退回 0.10.0 的「正文 trim 后 <200 且未截断」判断，行为逐字节不变。只读工具的自动兜底，不发审批——确认语义属读页工具本身，每调用仍恰一次。
- `id` 是连接内递增的 `q<n>`；扩展不认识的 op 回错误不执行。桥侧等响应默认 12 秒超时（`PAGE_READ_TIMEOUT_MS`，page.shot / page.snapshot 同一上限；page.click 单独 36 秒），超时 / 连接断开 / 扩展报错都抛成模型可读的中文错误（工具结果 isError）。`requestExt` 自 0.12.0 起带可选第 4 参 `failText`：桥侧超时 / 断开的 reject 文案可按 op 定制（缺省 null 保既有读页文案逐字节不变）——page.click 用它把「超时 / 断开」翻成「不能确认点击是否已经发生」的不确定措辞，扩展明确报错（error 带 code）则不受影响，照旧抛原错误。
- 受限页（chrome://、about:blank、WebStore 等）由扩展侧返回含页面地址的明确错误（`restricted-page`），绝不静默返回空正文。
- 兼容性：不认识 `{type:'request'}` 的旧扩展忽略该帧（落进既有 op 分发查不到、静默丢弃）；旧 bridge 不发该帧，双向均安全。

### bridge → 扩展反向请求：页面快照与点击（0.12.0 / 扩展 1.19.0，页面操作原语）

agent 引擎的两个新 SDK MCP 工具（`page_snapshot_interactive` / `page_click`，挂在既有 `vela-page` server，版本升 1.1.0）经两条新反向 op 触达用户正看的页面。能力位 `pageActV1`（caps 加法协商，同 pageShotV1 机制）；旧扩展（无该位）工具照常挂载、调用返回明确的中文升级提示（同 UNSUPPORTED 先例），旧桥（≤0.11.0）不认识两个新工具自然不挂载。

```
{type:'request', id:'q<n>', op:'page.snapshot', params}   → 12 秒超时
{type:'request', id:'q<n>', op:'page.click',   params}   → 36 秒超时
```

- `page.snapshot {mode:'meta'}` → `{url, title, tabId}`（只读元数据）；`page.snapshot {mode:'full', tabId, maxItems?}` → `{url, title, tabId, total, truncated, items:[{n, tag, role, text, aria, value, note?, path}]}`——复用 LLM 任务引擎同款交互快照内核（`injected.js snapInteractive`）：可交互元素逐个编号（`#n`），敏感输入框（密码 / 验证码 / 卡号）的值一律「（已隐藏）」加行内标注（PS-3 同一规则），元素个数 10–300（默认 80）。工具结果文本与 LLM 侧快照同形态（`#n <tag> 文本 | 路径` 行 + 总数尾注 + 用法提示）。审批与读页工具同构：meta → 恰一次确认（卡展示目标页地址）→ full 钉 meta 的 tabId。
- `page.click {mode:'meta', ref}` → `{url, title, tabId, element?}`——扩展侧 `pageFacts` 一次注入反查目标元素实际文本（`{tag, role, text, aria, value, note?, href, link, disabled}`；反查失败 `element` 为 null，不拦审批——执行时同款查找会明确失败，不会误点别的元素）；`page.click {mode:'do', ref, tabId, waitText?, waitSelector?, waitMs?, gone?, onSameTab?}` → 结构化回执 `{url, before, clicked, note?, heldNav?, wait?, uncertain?, navChanged, navTo?, newTabs:{closed[], extra}}`。
- 点击语义与 LLM 任务引擎 `click_element` 同款（桥侧文本组装镜像 `browser-tools.js`）：同页 `<a>` 默认拦截跳转（`on_same_tab` 缺省 `'fetch'`，原页面不动、链接地址写进结果，本轮不代读链接内容），显式 `'navigate'` 才真跳（结果注明旧快照序号失效）；等待信号 `wait_text` / `wait_selector`（`wait_ms` 200–30000，默认 8000；`gone:true` 等消失；超时是注明不是报错）；点击后 600ms 宽限比对页面地址（去 hash，含 SPA pushState）发现导航变化就注明；点击开出新标签页默认拦截并关闭（地址逐个注明，多开超 3 个直接关；无 capture 模式、无 `on_new_tab` 参数——agent 引擎本轮不做放行档）。点击执行预算 8 秒：注入超时 / 撞文档销毁窗口不报错，回执带 `uncertain:true`，工具结果明确叮嘱「不能确认点击是否已经生效，先重新快照」；do 前核对目标标签页仍是活动页（切走报 `tab-inactive` 拒点，宁可不点不点错）。do 前同样过受限页校验（`restricted-page` 带地址）。
- 确认语义：每次调用恰好一次确认（红线），bypass 档也问（canUseTool 在 bypass 档不被调用，工具内 `onPermission` 是唯一询问）；审批卡展示反查到的目标元素文本与等待信号说明。`canUseTool` 对三个 vela-page 工具完整名逐个放行防双重询问（不搞前缀通配——新工具忘了配确认语义时宁可双重询问也不悄悄放行）。拒绝返回明确中文错误，会话照常继续。
- 兼容矩阵：新桥 + 新扩展（1.19.0+）→ 全功能；新桥 + 旧扩展（≤1.18.0，无 `pageActV1`）→ 工具在、调用回中文升级提示；旧桥（≤0.11.0）+ 新扩展 → 桥不挂新工具，扩展侧两个新 handler 不被触发；两者都旧 → 现状。

### 归一化事件（对齐 ACP session update 词汇）

```
{kind:'message_chunk', text}                    文本增量
{kind:'thought_chunk', text}                    思考增量
{kind:'tool_call', id, title, kind, detail, ts?, parentId?}     工具调用开始（kind: read|edit|execute|...；detail: 完整输入键值行，≤1200 字符，assistant 消息回填补发；ts: 工具开始时刻 Date.now()（0.8.0 起，时间线用；旧事件无此字段前端显示 --:--:--）；parentId: SDK 消息的 parent_tool_use_id，非空=子智能体内部的工具调用，前端按它折叠到对应 Task 步骤下）
{kind:'tool_call_update', id, status, title?, detail?, result?, summary?, durationMs?}  状态: pending|in_progress|completed|failed；result: 工具结果文本 ≤2500 字符，failed 带结果时红点；durationMs: 工具开始到结果的耗时（适配器按 tool_call/tool_result 时间戳差计算）。扩展侧在 turn_end 把遗留 in_progress 定格为 cancelled（仅 UI 态，协议无此事件）
{kind:'plan', entries:[{content, status, activeForm?}]}   计划预览（TodoWrite → plan，0.8.0 起）：entries 与工具入参的 todos 同构，activeForm 是 CLI 给的动作短语（进行中的行优先显示）；每次 TodoWrite 调用只发一次，assistant 全量块丢失时在 tool_result 前用流式入参分片兜底
{kind:'workspace_restored', restored:{added, restored}}   工作区已按快照还原（session.rollback 之后；计数与响应一致，订阅方即时可见）
{kind:'permission_request', requestId, title, detail}   暂停该 turn，等 permission.respond
                                                可选 redLine:true + matched:[地址] + reason（第十六轮起，claude 适配器在自动放行档的内网红线审批；旧前端不认识这些字段照普通卡画）
{kind:'permission_settled', requestId, outcome:'deny', reason:'timeout'|'aborted', message?}   桥侧主动收场红线审批时补发（仅 redLine 审批有）：timeout = 180 秒未决定自动拒绝（message 是给用户看的文案）、aborted = 本轮停止 / session.cancel 撤下等待中的卡；用户 respond 的收场不发（点卡的前端自己已撤）
{kind:'session_info', agentSessionId}           agent 侧会话 id，持久化用于 resume
{kind:'usage', costUSD?, durationMs?}           durationMs: 本轮总耗时（SDK result 消息的 duration_ms）
{kind:'turn_end', stopReason: 'end'|'cancelled'|'error', error?}
```

未知 `kind` 一律丢弃不报错（CLI 迭代快，容错优先；与现有 SSE 解析"非 JSON 帧静默跳过"同策略）。

### claude 适配器（SDK 映射）

| 协议面 | SDK 调用 |
|---|---|
| 发起 turn | `query({prompt: text, options})`，消费 async generator 消息流 |
| options.cwd / 附加目录 | spawn cwd；`additionalDirectories: contextDirs` |
| 续聊（记忆） | `options.resume: agentSessionId`（init 事件里的 `session_id`） |
| 增量文本 | `stream_event` → `content_block_delta`（text_delta / thinking_delta） |
| 工具调用 | assistant 消息 `tool_use` 块 → `tool_call`（带 `ts` 开始时刻）；对应 `tool_result` → `tool_call_update`。消息的 `parent_tool_use_id` 透传为 `parentId`（子智能体归组），两侧时间戳差透传为 `durationMs`（每步耗时） |
| 计划预览 | `tool_use` 名为 `TodoWrite`（大小写不敏感）且 `input.todos` 是数组 → 首次拿到全量 input 时发一次 `plan`（entries 与 todos 同构）；流式 `input_json_delta` 分片累积，assistant 全量块丢失时在 `tool_result` 前兜底还原 |
| 权限审批 | `options.canUseTool` 回调 → 发 `permission_request`、挂起等待 → 回 `{behavior:'allow'/'deny'}`；30 分钟无响应按 deny |
| SDK MCP 读页工具（0.9.0） | 扩展 hello 上报 `pageReadV1` 才挂 `createSdkMcpServer` 进程内工具 `read_current_page`（完整名 `mcp__vela-page__read_current_page`）。**`mcpServers` 必须按 server 名作 key 的记录**（`{'vela-page': server}`）：真实 CLI 探针实证传数组时完整名变成 `mcp__<数组下标>__<工具>`（`mcp__0__…`），按名比对全部落空。`strictMcpConfig:true` 只认 options.mcpServers，不吃宿主机器的 .mcp.json / settings / 插件 MCP 配置。确认在工具 handler 内置管线做：先 `page.read` meta 取目标地址 → `onPermission` 恰问一次（审批卡展示真实目标 URL）→ 允许后 `page.read` full（钉 meta 的 tabId）→ 50000 codepoint 截断 → 中文格式化返回；拒绝返回明确中文错误（isError）。`canUseTool` 对该完整名直接放行防双重询问（探针实证 canUseTool 覆盖 SDK MCP 工具名；bypass 档 CLI 不调 canUseTool 且 PreToolUse 钩子对 MCP 名照常生效，三档都恰好一次）。旧扩展（无 caps）不挂载，工具对模型不存在。**截图兜底（0.10.0；0.11.0 起判据升级为质量判断）**：正文质量差且未被截断时——短正文（<1200 字符）、目录 / 导航式链接页（链接占比 >0.65 且正文 <3000 字符）、可见 iframe / canvas 未被正文捕获（画布 / 图表 / 纯图页；旧扩展无质量字段时退回「正文 trim 后 <200」）——经 `page.shot` 自动截活动标签可见区，JPEG 以 MCP image block（探针实证 SDK 支持 `{type:'image'}` 内容块）附进工具结果并附中文说明——不再发审批；旧扩展（无 `pageShotV1`）纯文本注明无法自动截图；截屏失败（切走 / 已关 / 超时）只附失败原因，文本回答照常返回 |
| SDK MCP 页面操作工具（0.12.0） | hello 上报 `pageActV1` 时同一 `vela-page` server（版本 1.1.0）追加挂载 `page_snapshot_interactive` / `page_click`（完整名 `mcp__vela-page__page_snapshot_interactive` / `mcp__vela-page__page_click`）：活动标签页交互元素编号快照（敏感框值隐藏）与按序号点击（同页链接默认拦截注明地址、等待信号、新标签拦截关闭、导航变化注明），语义细节见上一节「页面快照与点击」。实现集中在 `bridge/agents/page-act.js`（DI 形态与 page-tool.js 同构，handler 纯函数可 Node 单测）；`canUseTool` 对三个 vela-page 完整名逐个放行（逐个枚举，不搞前缀通配），bypass 档的唯一询问在工具内 `onPermission`。旧扩展（无 act 位）工具照常挂载、调用返回中文升级提示；旧桥不认识新工具自然不挂载 |
| 内网红线（自动放行档） | `permissionMode:'bypassPermissions'` 时 `canUseTool` 不再被调用（CLI 跳过一切询问），改挂 **PreToolUse 钩子**（`options.hooks`，matcher `'*'`、SDK 侧超时 300 秒；钩子不受权限档影响，第十四轮实验验证）：`extractPrivateAddresses` 从工具参数抽本机 / 内网地址（网址形参数整判 + 命令文字抽取，判定用与扩展侧逐字节相同的 `bridge/private-address.js`），没有命中返回空对象（对 CLI 不可见）；命中走既有审批管线发 `permission_request`（带 `redLine/matched/reason`），允许→`permissionDecision:'allow'`，拒绝 / 180 秒未决定（桥侧 `REDLINE_TIMEOUT_MS` 先于 SDK 超时）/ 本轮停止→`deny` 并带对应理由。每步审批档不挂钩子（`canUseTool` 本来就在问）。已知局限：拼接写法（`127.0.0.1` 拆在两个参数里）、hosts 别名内网域名（`http://wiki/` 这种不带点内网名只在带网页协议头的整值里认）、经公网网址 302 跳进内网（跳转发生在工具执行期）都拦不住——钩子只看参数本身 |
| 取消 | `AbortController` → `options.abortController`，SDK 负责杀子进程；**abort 宽限收场**：SDK 不公开 pid、杀不干净时（Windows 偶发，进程树挂着守护进程）generator 永不返回，abort 后 5s（`ABORT_GRACE_MS`）放弃等待循环、强制发 `turn_end(cancelled)` 并复位 busy，防止「上一轮还没结束」永久卡死 |
| 权限模式 | `permissionMode`：'default' / 'acceptEdits' / 'bypassPermissions'，来自 `session.new` 参数，默认 'default' |
| system prompt | `systemPrompt: {type:'preset', preset:'claude_code', append: [LARGE_TASK_HINT, TAB_DISCIPLINE_HINT].join('\n\n')}`——preset 后追加两段引导：大任务拆分（2–4 个并行 Task 子智能体替代主线程串行 Grep/Glob/Read）与标签页纪律（agent 替用户操作网页时优先当前页导航、点开的新标签页读完即关、不批量开页、**绝不关用户的主页面**——CLI 驱动浏览器的行为协议层拦不住，只能进 prompt）。SDK snapshot 语义：append 在会话首个请求固化进 transcript，旧会话 resume 不重读，只有新会话生效 |
| Windows | SDK 的 `pathToClaudeCodeExecutable` 指向解析后的真实入口（`where claude` 的结果，规避 `.cmd` 需 shell 展开的问题） |

### codex 适配器（`codex app-server` 映射，0.5.0 已实现）

传输：spawn `codex app-server`，stdin/stdout 按行分帧的 JSON-RPC 2.0（响应帧可无 `jsonrpc` 字段）。每轮一个进程，结束即杀进程树（win32 `taskkill /T /F`）；续聊靠 codex 自身的 thread 持久化（`CODEX_HOME`），跨进程 `thread/resume` 实测可用。可执行文件解析优先 npm 全局包内的平台原生 exe（`.cmd` 壳经 shell 包装后 kill 不干净），`VELA_CODEX_PATH` 可覆盖。

| 协议面 | codex 调用 |
|---|---|
| 发起 turn | `initialize` → `thread/start`（新）或 `thread/resume`（`agentSessionId`；失败降级 thread/start）→ `turn/start {threadId, input:[{type:'text'}]}` |
| cwd / 附加目录 | thread 参数 `cwd`；`contextDirs` 经 turn 级 `sandboxPolicy: {type:'workspaceWrite', writableRoots}` 追加（与 claude 的 `additionalDirectories` 对齐） |
| 权限模式 | `codexPolicy`：default/acceptEdits → `sandbox:'workspace-write'` + `approvalPolicy:'on-request'`；bypassPermissions → `danger-full-access` + `untrusted`（r23：沙箱保持全开，但非白名单动作逐个发审批请求，桥侧红线门才有拦截点；`never` 意味着从不发审批请求、桥侧拦不住，弃用） |
| 增量文本 | `item/agentMessage/delta` → `message_chunk`；`item/reasoning/summaryTextDelta`/`textDelta` → `thought_chunk` |
| 工具调用 | `item/started`（commandExecution / fileChange / mcpToolCall / webSearch）→ `tool_call`；`item/completed` → `tool_call_update`（status: completed/failed/declined→cancelled，aggregatedOutput / diff 摘要为 result） |
| 权限审批 | 服务端请求 `item/commandExecution/requestApproval` / `item/fileChange/requestApproval` / `item/permissions/requestApproval`（新版，decision: accept/decline，权限画像原样回批）与 `execCommandApproval` / `applyPatchApproval`（旧版，approved/denied）→ `onPermission`；fileChange 请求不带路径，靠 items 缓存反查。每条服务端请求必须回包，未知请求回 `-32601`，否则 codex 侧挂起。r23 起非 elicitation 的请求先过桥侧红线门：default/acceptEdits 档逐条照旧问用户；bypass 档扫明细文本（`p.reason` + 权限画像 JSON）里的本机 / 内网地址——无命中自动回批不问用户（操作仍经 `item/started` 可见），命中发 `onPermission`（带 `redLine:true` / `matched` / `reason`，同 claude 词汇），allow→accept、deny / 超时 / 停轮→decline（`decision:'decline'` 在 0.175 实测被接受，`availableDecisions` 只列 `cancel` 不碍事）。真机实测（0.175.0，`danger-full-access`+`untrusted`）：命令执行每条都发审批（`echo hi` 也问）；文件修改经命令路径发审批（模型用 pwsh 写文件，未见 `item/fileChange/requestApproval`）；联网搜索无独立审批面（无原生 webSearch 调用，模型用命令联网，公网域名扫不到、自动放行正确） |
| 取消 | `turn/interrupt {threadId, turnId}`，宽限 3.5s 等 `turn/completed(status:interrupted)`，超时兜底杀进程树 |
| 结束 | `turn/completed`：completed→end，interrupted→cancelled，failed→error（`turn.error.message` 透传）；`durationMs` 经 `usage` 事件透出 |
| 模型列表 | `model/list`（过滤 hidden），失败退 `config.toml` 的 `model =`，再失败抛错由前端回退预设 |
| 登录判定 | `auth.json` 存在（ChatGPT 登录）或 `config.toml` 配了 `model_providers.*`（自建网关，实测未登录 ChatGPT 也可用） |

`bridge/codex-fake.mjs` 是按同一协议复刻的假 app-server，`bridge/codex-adapter.test.js` 经 `VELA_CODEX_PATH` 拉起它覆盖审批/续聊/取消/崩溃各路径。

## 数据模型

`chrome.storage.local`：

- `llmSettings` 增 `agentBridge: {url: 'ws://127.0.0.1:39217', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces'}`
- 会话记录（r17 起分键存储：每会话一键 `conv:<id>`，顺序索引 `conversations.index`；完整布局见 `docs/DESIGN.md` 数据模型）每会话增：
  - `engine: 'llm' | 'agent'`（缺省 'llm'，旧数据自然兼容）
  - `agentId`、`agentSessionId`（SDK 会话 id，由 `session_info` 事件回填，resume 时传回 bridge；0.5.0 前误存过 bridge 会话 id `s:<uuid>`，加载时清空）
  - `knowledge: [{id, kind: 'upload', name, relPath} | {id, kind: 'local', path}]`：upload 条目已拷入工作区 `knowledge/`；local 条目是本机绝对路径，每轮作为 `contextDirs` 传给 bridge
  - `cwd`、`contextDirs: string[]`（0.5.0 起只读遗留字段，工作目录由 baseDir/<会话 id> 生成）

transcript 照旧全量存会话记录（r17 起每会话一键 `conv:<id>`）：agent 模式下助手项 `content` 为最终文本，`meta.agent = {agentId, steps: [{title, status}]}` 存步骤摘要供离线回放（bridge 不在线时历史照常可见）。

`bridge` 侧不持久化会话（agent 自己持久化，claude 有 `--resume`/SDK resume，codex 有 thread 存储）；bridge 只存运行时 sessions 表与环形事件缓冲。

## 安全设计

1. bridge 只绑 `127.0.0.1`；token 首启生成（`crypto.randomBytes(32)` hex），写 `%USERPROFILE%/.vela-bridge/token.json`。扩展与 bridge 首次握手时自动获取 token 存 `storage.local`，用户无需手动粘贴。防的是任意网页打进 localhost（Origin 校验挡在前面）；本地恶意进程本就能直接读该文件。
2. 来源白名单（PS-6）：Origin 只放行 `chrome-extension://<已知扩展 ID>`——扩展 ID 由 manifest 固定 key 决定（`bridge/known-extensions.js` 的 `VELA_EXTENSION_ID`，`scripts/compute-extension-id.mjs --check` 可复核，`bridge/server.test.js` 断言算出的 == 写死的），fork 经 `VELA_EXTRA_EXTENSION_IDS` 追加。未知 ID 握手前即拒（4003），token 一律不给。防 DNS rebinding 与仿冒页。
3. token 纪律（PS-6）：token 只发给认得的 ID。已知 ID + 无 token → 自动配对照旧；已知 ID + 错 token → 拒（不再无条件回显）。
4. 事件按会话投递（PS-6）：事件帧只发给创建该会话的连接与显式订阅者（`events.subscribe` / `events.replay` 即订阅），不再全量广播——别的连接（含同机其它本地进程冒充的连接）摸不到无关会话的事件流。
5. 审批档白名单（PS-6）：`session.new`/`session.resume` 的 `permissionMode` 只接受扩展端实际在用的三个取值（default / acceptEdits / bypassPermissions），未知取值报 `bad-params`。
6. fs root 约束（PS-6）：`fs.*` 可带 `root`（KB 条目路径），请求路径 realpath 后必须落在 root 内（符号链接出界同样拒），越界报 `outside-root`；`fs.check`/`fs.list` 附带 `isSymlink` 标记。root 缺省行为不变。
7. 权限默认最小：`permissionMode` 默认 'default'（每次审批）；'bypassPermissions' 不再出现在设置页默认档位里——只能在对话里经应用内确认框临时开启（记扩展侧 storage.session，不跨浏览器重启），bridge 不持久化，每轮由 session.new/resume 传入。
8. 目录白名单：`session.new` 的 cwd/contextDirs 先过 `fs.check`（存在且为目录）才 spawn；不引入静默越权。
9. 上传落盘约束在工作区内：`upload.begin` 的 `relPath` 经 `sanitizeRelPath` 清洗——拒绝绝对路径、盘符（`C:`）、`..` 段、反斜杠与空字节（报 `bad-path`），段内 Windows 保留字符替换 `_`；扩展侧先做一遍同规则清洗。workspaceId 校验拒绝 `/`、`..` 等路径段注入（报 `bad-workspace`）。`workspace.remove` 的 workspaceId 只收会话 ID 形状（`conv:UUID`）。单文件 200MB、单次 200 个文件、闲置 10 分钟清理，全部在 bridge 侧强制。
10. 自动放行下的内网红线（第十六轮）：`bypassPermissions` 档对 Claude Code 会话挂 PreToolUse 钩子，工具参数里找得到本机 / 内网地址就走审批管线问一次（事件带 `redLine`），180 秒不决定按拒绝。确认框按 agent 区分：Claude Code 的说明带「读写本机和内网地址时例外，那一步仍然会问你」，Codex 无钩子、不写这句。地址判定规则与扩展侧共用一份（`bridge/private-address.js` 与 `src/perm/private-address.js` 逐字节相同，`bridge/claude-hook.test.js` 钉住）。已知拦不住的写法：地址拼接在多个参数里、hosts 别名的内网域名（不带协议头的裸内网名不猜）、公网网址执行期跳转进内网。

## 异常处理

| 场景 | 行为 |
|---|---|
| bridge 未启动 | 聊天卡 agent 引擎下发消息 → 顶栏显示"未连接"，附启动命令提示；自动重连后台跑 |
| token 缺失/不匹配 | 不再断开：Origin 校验通过即自动配对，hello 响应下发当前 token |
| agent 未登录 | `agents.list` 的 `authed:false` → 选择器禁用该项并展示 `loginCommand`（如 `claude login`） |
| turn 中 WS 断开 | bridge 不杀子进程，任务继续；重连后 `events.replay` 补帧 |
| turn 中 bridge 崩溃 | 子进程树随进程组终止；会话恢复后 `session.resume` 续聊 |
| 未知事件/字段 | 丢弃，不报错 |
| 审批无响应 | 30 分钟超时按 deny，turn 结束；红线审批（redLine）180 秒超时自动拒绝并补发 `permission_settled`（timeout），必须赶在 SDK 钩子超时（300 秒）之前落地 |
| 本轮停止 / session.cancel（红线审批等待中） | 撤下等待中的卡：resolve('aborted') + 补发 `permission_settled`（reason:'aborted'），钩子按拒绝落地；普通审批不受影响（仍等 respond） |

## 部署与安装

- bridge 随 repo 分发：双击 `bridge\start.bat`（自动切目录、首次装依赖、启动），或手动 `cd /d bridge && npm i && node index.js`。开机自启：注册 HKCU Run 键指向 `bridge\bridge-hidden.vbs`（隐藏窗口，输出记 `bridge-autostart.log`；schtasks 的 onlogon 触发器需要管理员权限，Run 键不需要，见 README 命令）。B2 起提供 `npm i -g` 包装。
- 端口默认 39217，被占即退出提示 `--port`；设置页 URL 与端口对应可改。
- 升级扩展不要求升级 bridge；WS 协议带 `v` 字段（`hello` 时交换，现 2；bridge 缺失该字段按 1 兼容老扩展），不匹配时明确报「bridge 版本不匹配，请更新（扩展协议 2，bridge 协议 X）」。
- 升级 bridge 本体（协议 / 事件词汇有变化）时的部署顺序：**先重启或替换 bridge 进程，再重载扩展**——新扩展发出的新事件 / 字段旧 bridge 认不全（未知 kind 一律丢弃），先换 bridge 才保证两端一致；反过来旧扩展配新 bridge 按协议版本兼容规则降级可用（`v` 缺失按 1）。

## 分期

| 期 | 内容 | 验收 |
|---|---|---|
| B1（0.4.0） | bridge 骨架（WS/token/状态机/重连补帧）+ claude 适配器（流式/审批/resume/取消）+ 设置页 Agent 区 + 聊天卡引擎切换与事件渲染（消息/思考/工具步骤/审批卡/plan）+ cwd/附加目录手输 + 会话记忆 | 配好 bridge 后：选 agent 发消息流式回复；工具步骤可见、审批可批；关卡重开 resume 续聊；直连 LLM 会话不受影响 |
| 0.5.0 | 会话工作区（设置页 baseDir，bridge 按 baseDir/<会话 id> 建目录并设为 cwd）+ 知识库（`fs.list` 本机目录浏览器零拷贝引用 / 上传进工作区 knowledge/ / 手填本地路径）+ 附件（文件/图片/音视频上传进 uploads/，prompt 以相对路径引用）+ 删除会话时清工作区（`workspace.remove`）+ 多视图 conversations 同步（storage.onChanged）+ resume 会话 id 修复 | 发消息即建工作区；知识库三种方式均可用；附件上传后 agent 能读取；删除会话后工作区目录消失、其他视图会话列表即时刷新；bridge 重启后同会话续聊仍记得上文 |
| 0.6.0 | 协议收紧（PS-6，r15）：来源白名单（`bridge/known-extensions.js`，fork 经 `VELA_EXTRA_EXTENSION_IDS` 追加）+ token 纪律（只发给认得的 ID，错 token 拒）+ 事件按会话订阅（拥有者连接 + `events.subscribe`/`events.replay` 即订阅，不再全量广播）+ 审批档白名单（permissionMode 只收 default / acceptEdits / bypassPermissions）+ `fs.*` root 判界（`assertWithinRoot`，越界报 `outside-root`）+ `workspace.remove` 只收 `conv:UUID` + `BRIDGE_VERSION` 改读 package.json。自动放行档内网红线（r16）：PreToolUse 钩子拦本机 / 内网地址 + `permission_settled` 收场事件 + 桥侧 180 秒超时自动拒绝 + abort 双端撤销 | 未知来源 ID 握手前即拒；错 token 拒；别的连接摸不到无关会话的事件流；fs 越界报 `outside-root`；红线审批 180 秒不决定自动拒绝，停轮 / cancel 即撤卡 |
| 0.7.0 | codex 自动放行档审批红线门（r23）：`codexPolicy` bypass 档从 `never`（从不发审批请求，桥侧拦不住）改 `untrusted`（非白名单动作逐个发审批请求，沙箱保持全开），桥侧五类审批请求先扫本机 / 内网地址——无命中自动回批（不问用户，操作照常经 `item/started` 可见）、命中走红线卡；地址抽取迁入 `private-address.js` 单一规则源（claude.js re-export）。真机实测（codex 0.175.0 直连 app-server，`danger-full-access` + `untrusted`）：① 命令必问成立（`echo hi` 也发 `item/commandExecution/requestApproval`）；② 文件修改同样经命令发审批（模型用 pwsh 写文件，未见 `item/fileChange/requestApproval`）；③ 联网搜索无独立审批面（无原生 webSearch 工具调用，模型用 `Invoke-RestMethod` 命令联网 → 仍是命令审批，公网域名扫描不命中自动放行）；④ `decision:'decline'` 仍被 0.175 接受（`availableDecisions` 列 `cancel`，turn 干净收场）。已知边界：走某些自建网关（实测所见）时 IP 字面量在模型侧被统一改写成 `[IP]`，审批文本里扫不到 IP 形式的地址（主机名形式 `localhost:PORT` / `*.internal` / 共享路径名不被改写、照常扫到）——是网关 / 模型侧行为，非 codex 协议或桥的逻辑问题，官方 ChatGPT 登录路径未实测（本机无该登录态） | bypass 档无地址命令自动执行不打扰、带本机 / 内网地址的命令弹红线卡（allow / deny 两路 decision 正确、180 秒超时与停轮按拒绝收场复用 turn.js 管线）；default / acceptEdits 档逐条问用户的行为一字不变；elicitation 两档都维持 decline |
| B2 | codex 适配器（app-server）+ 最近目录列表 | codex 会话与 claude 会话同一套 UI |
| B3 | ACP 通用适配器（加 agent = 一行 launch spec：hermes、pi 等）+ 权限模式设置页 + 工具渲染细化 + 项目级 CLAUDE.md 注入提示 | 新增一个 ACP agent 只改 launch-spec 数据不改协议代码 |

## 边界（暂不做）

bridge 常驻安装包与自动更新、多 agent 并行会话的算力调度、agent 会话的服务端同步、移动端、远程 agent（SSH/容器）、音视频内容的直接理解（附件落盘可引用，Claude 原生不能听/看，需本机 ffmpeg 等工具由 agent 调用）。
