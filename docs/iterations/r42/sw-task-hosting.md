# r42 步骤 C 设计：LLM 任务循环搬 SW 后台托管（v2）

> v2 修订（2026-12-30）：吸收 Codex 设计评审 R1 的 8 项阻塞（B01–B08）与 4 项建议（S01–S04）。
> v1 的「浏览器工具无 DOM 依赖可搬 SW」论断不成立（B01 核实推翻），本文按逐工具矩阵重写可行性；
> 状态所有权、终态落盘、接回规则、审批协议、导航放行、验收夹具均按 R1 的解决条件重述。
> 修订通过前不向步骤 1 深处堆实现。

## 0 问题与目标

LLM 任务模式（`engine:'llm'` + `llmMode:'tools'`）的工具循环跑在扩展页（chat-ui `runAssistantTurn`）。
页内聊天卡是扩展页 iframe，宿主页整页跳转即销毁——「在卡里发起搜索类任务 → 点搜索 → 同 tab 跳走 → 卡死任务中断」。

目标：把 tools 模式的工具循环搬进 service worker 托管（`llmSettings.chat.hostTasks`，默认关），
卡发起的任务不随宿主销毁中断；**无人值守时终态不丢**（R1 指认的本轮最重要产品闭环）。

非目标：agent 引擎托管（步骤 3，前置门见 §7.2）；bridge / agent 协议任何改动（红线，零 diff）。

## 1 工具兼容性矩阵（B01）

R1 核实推翻 v1 论断，逐工具重判。SW 缺失能力：`DOMParser`（src/common/html.js:19 `parseFetchedHtml`）、
`Blob`/`URL.createObjectURL`（browser-tools.js:1313-1319 download_file）、`canvas` 压缩（browser-tools.js:1965
capture_viewport）；且 capture_viewport 的 `chrome.runtime.sendMessage({type:'om:capture-visible-tab'})`
（1948）自 SW 发出**不达自身监听器**。MV3 SW 另禁动态 `import()`（store.js:133 现存 `await import('./sse.js')`）。

| 工具 | SW 可执行 | 依据 / 缺口 | 步骤 1 处置 |
|---|---|---|---|
| get_current_page | ✅ | executeScript 提取正文 | 直接执行 |
| get_selection | ✅ | executeScript | 直接执行 |
| list_tabs | ✅ | chrome.tabs.query（含禁止网站滤除） | 直接执行 |
| read_tab | ✅ | executeScript | 直接执行 |
| open_tab | ✅ | chrome.tabs.create + 新标签页护栏 | 直接执行（护栏实例化，见 §2.5） |
| snapshot_interactive | ✅ | executeScript pageFacts | 直接执行 |
| click_element | ✅ | executeScript clickByRef + 同页导航双保险（tabs API 兜底） | 直接执行 |
| type_text | ✅ | executeScript | 直接执行（明细脱敏见 §2.4） |
| manual_step_required | ✅ | 纯占位 | 直接执行 |
| wait_for | ✅ | executeScript 轮询 | 直接执行 |
| extract_click_collect | ✅ | clickByRef 机器循环 + guardNewTabs(block) | 直接执行 |
| fetch_url | ❌ | `parseFetchedHtml` → `new DOMParser()`（html.js:19） | **步骤 1 排除**；步骤 2 经 offscreen 代解析纳入 |
| download_file | ❌ | Blob + `URL.createObjectURL`（browser-tools.js:1313-1319） | **步骤 1 排除**；步骤 2 经 offscreen 代落盘（先例：service-worker.js:1108-1120 downloadViaOffscreen） |
| capture_viewport | ❌ | canvas 压缩（1965）+ sendMessage 自发不达（1948） | **步骤 1 排除**；步骤 2 经 offscreen 代截代压纳入 |
| fs 工具（list/search/read/write/edit/load_skill） | ❌ | IndexedDB 句柄、zip.js/office.js 渲染、虚拟句柄全在扩展页侧 | 步骤 1 不托管；会话含知识库条目时整轮回落旧链 |

**排除与回落规则**：托管任务的工具面 = 上表 ✅ 子集（`HOSTED_TOOLS` 常量）。
**启动前判定**：start 时检查任务是否满足托管前提（开关开、tools 模式、无知识库条目、模型可用），
不满足 → 整轮按旧链在视图本地执行，**禁止执行到一半回落重跑**（已执行工具不得有第二次执行）。
排除的工具不进托管轮系统提示，模型不会调用到；若仍调到（幻觉）→ 工具循环按未知工具报错收口，不做降级执行。

**静态导入修正**：store.js:133 动态 `import('./sse.js')` 改顶部静态 import（MV3 SW 禁动态 import，
且该路径在扩展页同样可达，属等价替换，对两种运行面同时生效）。

offscreen 通道（步骤 2）：复用 `src/background/offscreen-lease.js` 的 `sendOffscreen`/`withOffscreenLease`
（offscreen-lease.js:9-16），与 `om:offscreen-download` 先例同路。三个工具整装迁入后逐一加回矩阵并更新 §5 断言。

## 2 运行架构

### 2.1 task-host 模块与状态所有权（B03）

新模块 `src/background/task-host.js`，工厂 `createTaskHost({ chrome, runLoop = runToolLoop, callModelImpl, heartbeatMs, now })`，`service-worker.js` 末尾 `initTaskHost()` 注册 `chrome.runtime.onConnect`（Port 名 `om-task-host`；放在既有监听器注册之后，Node 单测按注册序取监听器的现状不变）。

**SW 是托管任务状态的唯一所有者**；视图只是展示与审批输入端。视图侧不再为托管轮维护自有循环状态
（streaming 对象是薄壳，见 §2.6；镜像读自 SW 分键存储）。

- **内存权威**：SW 内 `tasks: Map<taskId, task>`；task = {taskId, convId, answerId, bag, abort, buffer, guard…}。
- **镜像分键**：`chrome.storage.session` 键 `omHostTask:<taskId>`，**不做聚合键**（聚合键并发读-改-写互相覆盖，
  R1 点名 omHostTasks 方案作废）。SW 侧写镜像经本模块 promise 链串行。镜像字段：
  `{taskId, convId, answerId, status: 'running'|'awaiting'|'paused'|'ended'|'interrupted', startedAt, seq, finalSeq?, source: {tabId, windowId, pageKey, origin, hostType}, engine:'llm', model, providerId, permMode, pendingApproval?: {approvalId, kind, title}, pausedGuardFlag?: true, lastError?}`。
- **镜像写失败容忍**：SW 内存仍是唯一权威，任务照常执行；后果仅是 SW 被回收后无从对账——此时视图 reopen 查 status 得 not-found，按 §2.2 既有分支渲染为 interrupted，不产生静默丢失。
- **任务身份**：taskId 由视图生成（`th<随机>` 前缀，客户端生成惯例同 `conv:`/`msg:`）；start 携带
  taskId + convId + answerId + model/providerId + permMode + source（视图上报 variant 与 `tabs.query` active tab）
  + messages 历史 + tools 模式参数。**start 按 taskId 幂等**：同 taskId 重发，已注册 → 返回现有状态，不重跑。
- **每 conv 单 runner**：同 convId 已有非终态任务时 start 拒绝（返回 busy + 现有 taskId），视图转为 attach。
- **ACK 丢失协议**：start 3s 无应答 → 视图发 `status`（taskId）查询；查有 → attach；查无 → **禁止本地重跑**，
  按 §6 断言矩阵的「SW 不可达」分支安全回落（回落 = 本轮按旧链执行，taskId 作废并在步骤行注明）。
- **终态清理与回收**：视图归并完成 ack 后 SW 删镜像；无认领的终态镜像 24h 过期回收；
  `omHostFinal:<taskId>`（§3）在归并 ack 后删除；该 conv 发起新 start 时旧 omHostFinal 让位删除。

**占用代维**：托管期间 SW 以 5s 间隔代写现有占用键 `omOccupancy:<convId>`（协议与 chat-ui.js:473-504
一致，15s 过期判定天然兼容），终态即删。其他视图在任务运行期不会把会话误判为无人占用。
原发起视图若仍持有占用：读到占用者非自己且带 hosted 标记即退避不再续写（并进接回分支）。

### 2.2 保活与对账（B02）

- **保活明确为尽力保障**：存在 running/awaiting/paused 任务期间，每 20s `chrome.storage.session.get`
  心跳重置 SW 30s 空闲计时（MV3 事实：挂起的 fetch 读不重置计时，只有扩展 API 调用算）。不承诺任务必活。
- **冷启动对账**：`initTaskHost()` 时读全部 `omHostTask:*`：status ∈ {running, awaiting, paused} 而内存
  无此任务 → 判 SW 曾被回收 → 镜像置 `interrupted` + 按 §3 写终态快照
  （stopReason:'interrupted'，注记「后台宿主被系统回收，本轮已中断」；事件缓冲随 SW 死亡丢失，快照只含镜像字段）。
- **托管轮身份持久化**：镜像在 storage.session，整个浏览器会话期存活（SW 回收不清 session 存储）——
  跨 SW 生死识别未结束 answer 的锚 = `mirror.taskId` + `mirror.answerId`。视图打开会话时，对
  `answer.meta.hosted.taskId` 存在且状态非终态的 answer 主动对账（status 查询）。
- **三种连接态区分**：①Port 暂断 ≠ 任务停——视图重连重 attach 即可；②attach 3s 无应答（SW 死/重启中）→
  视图显示「后台恢复中」并指数退避重试，同时按镜像/对账态渲染；③任务不存在（attach 回 not-found）→
  视图按镜像终态处理（interrupted → 渲染已中断；ended → §3 归并）。
- **禁止自动重放**：任何态都不自动重发 prompt、不自动重放已执行工具（点击、提交、文件写入尤其）。
  恢复只到事件重放层（§2.3）；执行层的恢复只有用户显式「继续」（§7.3 S04，仅限 paused 轮）。

### 2.3 事件与快照（S02 snapshotSeq）

- Port 事件帧 `{type:'event', taskId, seq, event}`，seq 任务内自 1 递增；缓冲 500 帧**只作补发**，
  应用序（视图已应用的最大 seq）才是状态权威。
- `attach` 应答 `{seq: baseSeq, frames: 补发帧}`；**视图只应用 seq === lastApplied+1 的帧**；
  出现缺口（> +1）→ 重发 attach 取全量快照；重复帧丢弃。
- attach 快照导出 = `buffer.slice()` + 当前 seq 原子取（快照期间新事件照常入缓冲）。
- `end` 帧（SW 发出的收尾帧，区别于循环内联的 `turn_end` 事件）：`{stopReason, error?, shotError?,
  trail, settledMessage?, finalSeq}` ——视图凭它收尾（含 §3 归并触发）。测试要求：>500 帧衰减、
  重复 attach、快照期间来新帧、多视图并发迟到写（进 §5 单测清单）。

### 2.4 审批协议（B07）

审批不是布尔问答——分支全保留，协议按「展示数据 SW 现算、决策视图回传、副作用 SW 统一执行」重构：

- **SW 生成脱敏展示数据**：gate/approve 产卡时 SW 调 `BROWSER_TOOLS[name]` 的
  `approvalText`/`approvalEffect`/`approvalDetail` 现算展示串，广播 payload：
  `{approvalId, taskId, kind: 'ask'|'redline'|'forceConfirm'|'navConfirm', toolName, title, effect?, detailLines[], site?, sitePrivate?, targetText?, navConfirm?}`。
  **原始 args 不出 SW**：type_text 的 `text`、完整模型轨迹、执行绑定一律不广播；
  明细只含目标元素描述与已脱敏页面事实（敏感零回显边界保持在工具函数内，敏感硬拒 block 在 SW 内短路、
  不出卡不广播——与现状一致，绝不放宽）。
- **分支保全**：ask 普通卡（含「本对话不再询问」勾选与网站行按钮组）、redline 红线卡（只有允许一次/拒绝，
  kind 驱动、永不记 remember）、forceConfirm、navConfirm 全在 kind 枚举内；block 不出卡（SW 内直接跳过该步）。
- **原子认领**：每次审批唯一 approvalId；视图 `decide {approvalId, taskId, outcome: 'allow'|'deny'|'allowSite'|'allowRemember', remember?}` →
  SW 校验该 approvalId 仍待答 → 先到先答结算；迟到/重复 decide 回 `approval-gone`，视图静默撤卡。
- **审批无超时**：任务保持 awaiting（在 20s 心跳保活范围内），任一 attach 视图可作答，任一视图 stop 即按 stopped 终态收口；不做自动超时或自动拒绝。
- **副作用统一 SW 执行**：allowRemember → `task.allow.add(toolName)`；allowSite → SW 调
  `setSiteRule(site,'allow')` + `touchSiteRule`（失败只放行本次，文案同现约定）；本机/内网
  `sitePrivate` 判定照旧在 gate（decide.js），payload 照带。视图侧不再为托管轮直写授权。
- **attach 全量状态含当前待审批请求**：重连视图立刻重画卡，不丢审批。
- **bypass 撤销自停**：SW 监听 `chrome.storage.session.onChanged`，`omBypass:<convId>` 被删 → abort 对应
  托管任务（等价于视图里「切回每步审批即停本轮」语义，chat-ui.js:5305-5329；不依赖原视图存活）。
- **视图渲染**：本地工具对象按 toolName 从本视图 `BROWSER_TOOLS` 查表取（函数不跨 Port），
  复用既有 askToolApproval/askRedlineApproval 卡渲染；托管卡不写本地 toolAllow/navGuards（SW 持有）。

### 2.5 托管感知导航放行（B06，登记项）

现状事实：宿主判定是模块全局 `navHostProvider`（browser-tools.js:107-116，**缺省 'sidepanel'**），
chat-ui 每视图注册（chat-ui.js:143）；三处卡宿主拒绝判 `currentNavHost() === 'card'`：
open_tab `target:'current'`（1234-1235/1251）、click `on_same_tab:'navigate'`（1414-1415）、
extract 配方 `next.click`（1766-1767）。焦点失效标记在视图侧（chat-ui.js:2433-2454 markBindAway），
Port 传出的副本改了不回传。

设计——**每任务宿主态，无模块全局**：

- `bag.nav = {hostType:'card', hosted:true, tabId, windowId, pageKey}`：SW start 时从视图上报的 source 写入
  任务 state bag；任务间互不可见，与视图全局 provider 井水不犯河水。
- browser-tools 读取点改双函数：`runHostOf(ctx) = ctx?.state?.nav?.hostType ?? currentNavHost()`、
  `runTabOf(ctx) = 校验 ctx?.state?.nav?.tabId 仍存活且可读 ? 该值 : null`。三处拒绝改判
  `runHostOf(ctx) === 'card' && ctx?.state?.nav?.hosted !== true` → **只有确认托管的卡任务放行**；
  旧链 bag 无 nav，`hosted` 非真，行为逐字节不变。
- **隐式目标锚定**：托管轮 `resolveTarget`/各工具 run 的隐式当前页（currentTab 的 active-tab /
  最近访问兜底，94-101、126-152——用户切走后会打到别的标签页）改为**先取 bag.nav.tabId**；
  该 tab 已关闭 → 目标不存在如实报错，不静默落别的页。非托管轮兜底不变。
- **焦点失效与绑定复核移 SW**：托管轮的绑定复核（现 markBindAway 焦点监听）由 SW 的
  `tabs.onActivated`/`tabs.onUpdated` 对 source.tabId 判定（失焦/离开 → task.bind.focusedAway），
  复核读 SW 侧权威；Port 传出的 bind 是只读展示副本，单向不回传。
- **保留不动**：导航确认卡本身、目标身份核验、重试账本、跨域阻断；guardNewTabs 护栏保留全部语义，
  改造为**实例化**（创建返回句柄、任务结束拆除），托管期句柄挂 SW、按任务隔离
  （现模块级全局监听在多任务并发下会串护栏——步骤 1 落实）。
- **系统提示分模式**：TOOLS_SYSTEM_PROMPT（browser-tools.js:1989）抽
  `buildToolsSystemPrompt({hosted})` 纯函数：托管轮不出现「页内聊天卡里的任务会随宿主页销毁中止」句，
  改为「本任务在后台运行，宿主页跳转不会中断它」。
- **登记项申报**：本接线落地提交在提交信息中显式申报（编排登记项 1）。

### 2.6 视图薄壳与 pagehide

- 托管轮视图 streaming 对象：`{kind:'hosted', taskId, persistStopped(note)}`——persistStopped =
  发 `stop` op（SW abort + 终态按 stopped 落盘）+ 本地 abort（撤审批卡、结束本地渲染循环）+ persistNow(true)。
  停止按钮、setStreamingUi、send() 门控（streaming.kind !== 'agent' → stopLlmTurn）对 hosted 同样生效，
  无需分支特判。
- **pagehide 托管早退**：chat-ui.js:5455-5473 头部加 `if (streaming?.kind === 'hosted') return;`
  ——托管轮不取消不落「已中断」（SW 继续跑、终态走 §3）。两条非托管 pagehide 路径（agent / llm）
  语义与断言原样保留（S01）。
- attach 的视图侧：接回时以 attach 应答重建渲染状态（复用 render.js 归一化重放），挂独立迷你
  persist 闭包 + 节流渲染；收到 `end` 帧后按 §3 归并并清薄壳。

## 3 无人值守终态落盘（B04，步骤 1 内）

「卡发起 → 同 tab 跳转 → 视图销毁 → SW 完成 → 无人重连」是正常路径，终态必须落盘。SW **不直写
conversations**（流式持久化红线不动，视图仍是 conversations 唯一写者），经独立持久键 + 视图幂等归并达成：

- **终态快照**：任务终态时 SW 写 `chrome.storage.local` 键 `omHostFinal:<taskId>`：
  `{taskId, convId, answerId, finalSeq, finishedAt, stopReason, error?, stoppedNote?, content(最终全文),
  steps(终态步列表，含备注/rowAction), guardHandoff?}`（trail 附件剥离照现约定：trail 只在消息流内，
  快照带剥离说明字段）。
- **幂等归并**：任一视图（三视图通用，打开会话渲染前 + attach 时）对 `answer.meta.hosted.taskId`
  查 omHostFinal：`answer.meta.hosted.finalAppliedSeq !== snapshot.finalSeq` → 应用（content/steps
  覆盖 + 追加停止/完成注记 + 写 `finalAppliedSeq`）→ 经视图侧正常 `updateConversation` 持久化
  → ack 删除 SW 侧键。再次归并因 seq 相等跳过（幂等）。
- **迟到写防护**：死亡视图的 writeChain 遗留写只含 ≤ finalSeq 的内容且 stopped 兜底仍在
  （c71af7b 机制：convRecordKey 直写 + stopped 真值回填）；归并后所有活视图看到同一事件集，
  后续旧写被全量覆盖收敛；SW 在该 conv 收到新 start 时先删旧 omHostFinal（旧终态让位新轮）。
- **recordKey 归一**：所有会话键读取经 `conversations.js` 的 recordKey（26-30），
  杜绝 `conv:conv:<id>` 双前缀（c71af7b 的教训写进实现检查单）。
- 无视图认领时快照在 storage.local 长存（可直达「不重开卡也能找到最终结果」的验收），过期回收在步骤 4。

## 4 接回规则（B05）

「最近活跃托管会话优先」作废，收窄为来源锚定：

- **来源记录**：镜像 source = {tabId, windowId, pageKey, origin, hostType}，start 时视图上报。
- **卡接回优先级**：①`source.tabId === 本 tab` 的非终态托管任务（至多一个）→ 重开卡自动 attach；
  ②本 tab 无 → **不自动认领跨 tab 托管任务**——跨 tab 任务只在会话列表展示（带「后台运行中」徽标），
  经显式选择进入并 attach。杜绝串会话。
- **独立接回分支**：托管接回走 `attachHosted(taskId)`，**不复用** cardAdopt / reconcileHostCtx /
  settleAdopted（chat-ui.js:146-168、4634-4684、4691-4699——它们会改页绑定）；attach 建立的绑定
  只读展示（「后台任务 · 来源页 <pageKey>」），不写 `conv.pageKey`。
- **awaiting-approval 可接回**：attach 应答含 pendingApproval → 立刻重画卡。
- **终态早于重开**：按 §3 归并（结果直接在会话里）。
- **非托管任务维持现有页绑定限制**：cardAdopt「只认最近一个无页绑定会话」等规则原样不动。

## 5 夹具与验收（B08）

**夹具修正**：popup-pwd.html 外层表单改真实跳转——`<form id="qform" action="results.html" method="get">`、
`#q` 加 `name="kw"`、`#qbtn` 改 `type="submit"`（去 `onsubmit="return false"`）。存量消费者核查：
verify-card-nav-guard.mjs 是唯一使用方——§1(b) CN2 红线拒绝路径不执行点击（点了才导航，被拦+拒绝则不导航），
CN1 closePop 不点搜索，其余小节不受影响；popup-otp / popup-promo 各自独立控件不动。

**§6 车道验收清单（开关开侧，走工具提交链路，禁止测试代码驱动跳转替代）**：

1. click_element 点 `#qbtn` → 同 tab 导航到 results.html（URL 断言）；
2. tab ID 导航前后不变；
3. 卡 iframe 销毁（CDP target gone）；
4. SW 任务仍 running（镜像可查，status 查询 op 验证）；
5. 同 taskId + answerId 延续（终态 answer 与发起时同 id）；
6. 结果页正文进入后续模型请求（mock 收到的 snapshot 工具结果含「销量第一」）；
7. 搜索仅执行一次（静态服务 results.html 命中数增量 = 1）；
8. 无人值守终态不丢：不重开卡，直接读 storage——`omHostFinal:<taskId>` 有全文；
   随后重开会话归并，answer.content 全文 + `finalAppliedSeq` 一致；
9. 审批链路保全：点 `#qbtn` 前的红线卡弹出（第 2 类）、允许一次后执行；
10. **开关关侧对照**（同一夹具）：跳转后 pagehide 落「已中断」+ answer.stopped + 无 `omHostTask:*` 镜像。

**单测清单**（test-task-host-unit.mjs，登记 offline 组）：task-host 工厂 ops（start 幂等/busy/attach
seq 缺口重请求/decide 先到先答+迟到 gone/stop）、缓冲 >500 帧补发、快照期间来新帧、冷启动对账收敛
interrupted、终态快照字段、占用代维写删、bag.nav 三处放行判定（runHostOf 纯逻辑）、
buildToolsSystemPrompt 两种模式文案、启动前判定整轮回落、多任务并发镜像分键不互覆。

## 6 断言矩阵（S01）

每轮启动固定运行模式：发送时刻读一次开关 + 引擎，轮内不重读（切换只影响下一轮）。

| 场景 | 期望 |
|---|---|
| hostTasks 缺失 / false / 非法值 | 旧链（现有全部断言不动） |
| 开 + LLM 问答 | 旧链 |
| 开 + agent 引擎 | 旧链 |
| 开 + tools 模式 | 托管 |
| 任务执行中切开关 | 所有权不变：已托管轮在 SW 跑完；下一轮按新值 |
| SW 起不来 / 注册失败 / start 超时 | 视图安全回落旧链，步骤行注明，taskId 作废 |
| 托管 pagehide | 早退不中断（新增断言） |
| 非托管 pagehide | 既有两条断言（agent 落盘中断 / llm persistStopped）原样保留 |
| 旧链卡导航拒绝 | 既有断言原样保留；新增托管放行断言并存（verify-card-nav-guard §6） |

严格判定：`settings.chat?.hostTasks === true` 才托管。

## 7 分步计划（修订）

### 7.1 步骤 1（本轮范围，按编排裁定）

任务身份与来源记录（§2.1）｜每任务宿主状态与三处放行接线 + 分模式提示 + guardNewTabs 实例化（§2.5，登记项）｜
SW 唯一所有权：分键镜像 + 幂等 start + 每 conv 单 runner + 占用代维（§2.1）｜兼容工具面（§1 矩阵 ✅ 子集 +
启动前判定整轮回落 + store.js 静态导入）｜审批 port 协议（§2.4）｜snapshotSeq（§2.3）｜
保活尽力 + 冷启动对账 + 三连接态 + 不重放（§2.2）｜终态快照与幂等归并（§3）｜
真实跳转夹具与 §6 验收（§5）｜单测与登记（§5 清单）。
卡片完整重连体验（跨 tab 显式选择流 UI、徽标）留步骤 2——步骤 1 的接回以本 tab 自动 attach + 会话列表
手动进入为最小闭环。

### 7.2 步骤 3 前置 owner 停机门（S03，六条全过才动 agent 托管）

进入步骤 3（agent 引擎托管）前逐条确认，任何一条不成立则停下问 owner：
①不改 bridge/、WS 协议、hello caps、Origin 校验、扩展 ID 白名单（server.js:64-71）、鉴权；
②不新增权限、不提最低 Chrome、不动 manifest 版本；
③不为 SW 长静默/等审批/断线恢复引入新的常驻机制；
④重连恢复不了反向工具调用（server.js:493-498 反向请求绑定发起 WS）、审批归属、停止、事件完整性
（84-90 断开拒绝待处理请求）就不做；
⑤不做自动重发 prompt、不重放已执行操作、不接受不确定的重复执行风险；
⑥不改流式持久化模型、敏感数据边界、既有权限裁决。

### 7.3 max_steps 暂停 guard 继承（S04）

max_steps 暂停：SW 持 guard（实例 + 镜像 `pausedGuardFlag` + omHostFinal.guardHandoff）；
「继续」= `start {resume: taskId}` 复用同一 guard，**禁试 URL / 重试计数 / 新标签额度三本账不重置**
（owner 裁决：继续 = 同一任务延续）。SW 回收致 guard 丢失 → 对账置 interrupted +
注记「后台账本已丢失，继续将按新守卫执行」（不静默重置）。接回/继续不重置任何账本。

### 7.4 步骤表

| 步骤 | 内容 |
|---|---|
| 1 | §7.1 全项（设计契约即本文 §1–§6） |
| 2 | offscreen 代跑补全 fetch_url / download_file / capture_viewport 并更新矩阵与断言；接回体验完善（跨 tab 显式选择流、徽标） |
| 3 | agent 引擎托管——前置 §7.2 六条门 |
| 4 | omHostFinal / omHostTask 过期回收策略；SW 终态直写 conversations 仅作可选优化，动前单独红线复审 |

## 8 红线自查

| 红线 | 本设计 |
|---|---|
| bridge/ 零 diff | 不涉；托管只在扩展内（SW ↔ 视图 Port） |
| 无新权限 | 仅用既有 chrome.storage / runtime / tabs / scripting；offscreen（步骤 2）复用既有 lease 通道 |
| hello caps 不动 | 不涉 |
| manifest 1.21.0 | 不动 |
| selection-popup 不动 | 不涉 |
| 敏感硬拒零回显 | §2.4：原始 args 不出 SW，block 短路不出卡不广播，边界保持在工具函数内 |
| 流式持久化模型 | §3：SW 不直写 conversations，视图仍唯一写者；快照经独立键 + 幂等归并 |
| 既有断言只新增 | §6 矩阵：旧链断言全保留；语义翻转处（托管放行、pagehide 早退）在提交与 PR 描述逐条申报 |
| 夹具 mock、*.test 域名 | §5：popup-pwd/results 均本仓夹具、vela.test 域名；无真实站点 |
| 小步提交 | 步骤 1 内按 骨架 → 接线 → 终态 → 车道 分步提交，每步带回归断言 |
