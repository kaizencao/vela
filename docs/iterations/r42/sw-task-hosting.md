# r42 步骤 C 设计：LLM 任务循环搬 SW 后台托管（v4）

> **v4 全量修订（2026-12-30，owner 特批第 4 轮）**：R3 结论「不通过」——B 项 3/9 闭合
> （B03/B08/B09）、S 项 2/3（S05/S07；S06 升格阻塞）、新增阻塞 N01/N02。owner 裁决：不砍范围，
> 补完暂停/续跑完整契约出 v4，R4 把关通过后才进步骤 1 实现；生产维持回滚，不赶工期。
> v3 吸收 R2（B01–B08 补漏 + B09 + S05–S07）；v2 吸收 R1（B01–B08 + S01–S04）。
> 实现继续冻结，本文档-only。

## v4 修订记录（逐项闭合位置）

| 项 | 闭合条件 | 条款位置 |
|---|---|---|
| B01 | hosted 工具定义**整体替换**（顶层描述不再宣传原位读取）+ 模型侧验收断言 | §1「hosted 工具描述契约」；§5 验收 11 |
| B02 | start 前身份落盘**回读确认**（读 storage 非内存）；两类中断主体分立 | §2.1「start 前身份落盘回读」；§2.2「两类中断主体分立」 |
| B04 | saveConversations 与 unsaved 自动重试纳入终态保护；等序幂等重 ACK；ACK 丢失恢复 | §3「第二条保存路径纳入保护」「等序与 ACK 丢失恢复」；§5 单测清单 |
| B05 | 三宿主「接回来源 vs 执行目标」定位表；聊天页目标另行解析或明确拒绝 | §4「三宿主定位表」 |
| B06 | hosted 路径同样挂 `windows.onFocusChanged`（窗口切换不触发 tab 事件） | §2.5「焦点失效与绑定复核移 SW」 |
| B07 | forceConfirm / navConfirm 限 allow/deny；普通 ask 按实际卡面；红线卡载荷补脱敏 reason | §2.4「outcome 按 kind 校验」「红线卡 reason 传输契约」 |
| S06 | 同 sourceTabId 守卫所有权互斥（同源串行）+ capture/capture、capture/block 断言 | §2.5「同源 tab 并发互斥」；§5 单测清单 |
| N01 | paused 权限迁移表（释放占用、输入可用、R.send 变发送）+ resume/接管 SW 原子裁决 | §2.6「paused 权限迁移」；§7.3 |
| N02 | SW 持完整模型历史；resume 复用历史追加指令；终态后追问走会话历史 | §7.3「续跑上下文（N02）」 |
| N03 | 旧链回落明确排除 busy / final-pending（三态表①收窄） | §2.1 启动协议三态表① |
| N04 | 查表措辞改按 name 建 Map（BROWSER_TOOLS 为导出数组） | §2.4「视图渲染」 |

建议采纳理由——N03：不排除则三态表①与 busy/final-pending 处置自相矛盾（①会暗示回落旧链，而任务
实际已存在）。N04：`BROWSER_TOOLS` 实为导出数组（browser-tools.js:1018），「可索引对象查表」措辞
会诱导实现期误读，设计措辞必须与代码真实形态一致。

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
（1948）自 SW 发出**不达自身监听器**。MV3 SW 另禁动态 `import()`（src/llm/store.js:133 现存 `await import('./sse.js')`）。

| 工具 | SW 可执行 | 依据 / 缺口 | 步骤 1 处置 |
|---|---|---|---|
| get_current_page | ✅ | executeScript 提取正文 | 直接执行 |
| get_selection | ✅ | executeScript | 直接执行 |
| list_tabs | ✅ | chrome.tabs.query（含禁止网站滤除） | 直接执行 |
| read_tab | ✅ | executeScript | 直接执行 |
| open_tab | ✅ | chrome.tabs.create + 新标签页护栏 | 直接执行（护栏语义不变，见 §2.5） |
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

**静态导入修正**：src/llm/store.js:133 动态 `import('./sse.js')` 改顶部静态 import（MV3 SW 禁动态 import，
且该路径在扩展页同样可达，属等价替换，对两种运行面同时生效）。

offscreen 通道（步骤 2）：复用 `src/background/offscreen-lease.js` 的 `sendOffscreen`/`withOffscreenLease`
（offscreen-lease.js:9-16），与 `om:offscreen-download` 先例同路。三个工具整装迁入后逐一加回矩阵并更新 §5 断言。

**托管轮同页导航处置（B01，二选一裁定：拦截 + 明确能力限制）**：步骤 1 托管面不含 fetch_url，
`fetchUrlText`（经 `parseFetchedHtml` → DOMParser）在 SW 不可用——托管轮 `click_element` 对同页链接
维持拦截（preventDefault，页面不跳走），就地读取**降级为明确能力限制**：返回固定提示
「托管任务暂不支持就地读取链接目标，读取能力将在后续版本补齐」。三处同步：`on_same_tab` 参数 schema
描述、`buildToolsSystemPrompt({hosted})`（托管版不宣传就地读取能力）、失败文案；**禁止暗中改成真跳转**。
显式 `on_same_tab:'navigate'` 不受影响（§2.5 放行接线，真跳照常）；offscreen 代解析接入（步骤 2）后
恢复缺省就地读取。

**hosted 工具描述契约（B01，v4 新增）**：托管轮发给模型的工具定义**整体替换受影响描述**，只改失败
文案与系统提示不够——openai.js `toOpenAiTools`（:99-104）与 anthropic.js 工具序列化把
`{name, description, parameters}` **原样**透传给模型，模型对能力的预期来自工具定义本身。闭合：
`buildHostedToolDefs(HOSTED_TOOLS)` 产出 hosted 版定义（name / parameters schema 不动，仅替换
description）：click_element 顶层描述（browser-tools.js:1370 现文「链接目标内容直接读取进结果」）
换 hosted 版——**不再宣传原位读取**，明确「同页链接按 navigate 模式真跳转；读取走 open_tab 或等
offscreen 通道补齐」；on_same_tab 参数描述（:1380 现文「链接内容直接读取进结果」）换 hosted 版——
「fetch（缺省）拦截跳转并明确报能力限制；navigate 真跳转」。其余工具描述逐条核对，凡宣传
「直接读取进结果」类能力的一并换 hosted 版。非托管轮定义逐字节不变（`toOpenAiTools` /
anthropic 序列化吃哪套由发起侧按 hosted 选定）；**最终发送给模型的工具定义清单（mock 收到的
tools 数组）不再含原位读取宣传**是 §5 验收 11 的硬断言。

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
- **start 前身份落盘回读（B02，本轮最关键）**：发送 start **之前**，视图从 `chrome.storage.local`
  **回读**（get 存储，不是内存副本）该会话记录，核验三点一致才准发 start：①记录存在且 id === convId；
  ②items 含目标 answerId；③该 answer 的 `meta.hosted.taskId === 待发送 taskId`。任一不一致或回读
  失败 → **不得发送 start**，按三态①回落旧链或中止（此时任务确定未启动）。依据：写失败会被吞——
  saveConversations / updateConversation 的失败在视图侧只标 unsaved 不抛错（chat-ui.js:230-249、
  conversations.js:252-267 failedIds 结构化返回），内存真值 ≠ 已持久化，回读是唯一可信确认。
  死局闭合：身份没落盘 → start 不发 → SW 永不受理执行 → 不存在「SW 已执行完写好 omHostFinal 而
  reopen 时落盘记录没有 hosted.taskId、§3 归并永不可达」的丢失路径。回读失败本身按三态①处置，
  不静默重试后照发。
- **每 conv 单 runner**：同 convId 已有非终态任务时 start 拒绝（返回 busy + 现有 taskId），视图转为 attach。
  同 conv 存在**未归并的 `omHostFinal`**（§3）→ start 同样拒绝（reason `final-pending`），视图先走 §3 归并
  再重试——**新 start 不删旧终态**。
- **启动协议三态（B03，回落旧链只允许在①）**：

  | 态 | 判定 | 处置 |
  |---|---|---|
  | ① 未发送 / 明确未受理 | 启动前判定不通过；或 start 因**托管前提不满足**被明确拒绝（N03：**busy 与 final-pending 不属此态**——busy 走③ attach，final-pending 走 §3 先归并）；或 Port 连接失败、请求未送达；或 B02 身份回读不通过 | 任务确定不存在 → **整轮回落旧链**，步骤行注明 |
  | ② 已发送、受理未知 | start 3s 无 ack | 只允许 status 查询 / 重连 / 按 §2.2 对账标 interrupted——**禁止本地执行同一轮**（SW 可能已受理，本地重跑 = 双执行） |
  | ③ 已受理 / busy | 收到 ack 或 busy 应答 | attach 已有任务（busy 按返回的现有 taskId） |
- **终态清理与回收**：视图归并完成 ack（§3 回读核验通过）后 SW 删镜像与 `omHostFinal:<taskId>`；
  无认领的终态镜像 24h 过期回收；**未归并的 omHostFinal 不因新 start 删除**（§2.1 final-pending 拒绝），
  其回收只走归并或步骤 4 的过期回收策略。

**占用代维与交接（B03）**：托管期间 SW 以 5s 间隔代写现有占用键 `omOccupancy:<convId>`（协议与
chat-ui.js:473-504 一致，15s 过期判定天然兼容；SW 侧 viewId 用固定值如 `sw-task-host`），
**paused 或终态即删键**（N01：paused 释放占用让用户能发「继续」/新指令，见 §2.6 迁移表）。
**交接不删键**：`hold()` 句柄现有 `release()` 在引用计数归零时**直接删共享键**（occupancy.js:140-153）——
视图把占用让给 SW 走新增的 `relinquish()`：停本地心跳、引用计数归零但**不删键**，SW 的下一拍心跳
原键覆盖（短暂双写窗口以 last-writer-wins 收敛，视图侧不因半拍旧值误判）。判定兼容照旧：
`isOccupied` 对 viewId 相同恒放行自己、对他视图照常判占用——原视图让位后托管会话照常显示占用条，
写操作只读、停止豁免见 §2.6。

### 2.2 保活与对账（B02）

- **保活明确为尽力保障**：存在 running/awaiting/paused 任务期间，每 20s `chrome.storage.session.get`
  心跳重置 SW 30s 空闲计时（MV3 事实：挂起的 fetch 读不重置计时，只有扩展 API 调用算）。不承诺任务必活。
- **冷启动与重开对账（B02，次序固定）**：①先查 `omHostFinal:<taskId>`——已存在即终态权威，镜像状态
  照它收敛，**禁止降级覆盖已完成终态**（ended 不被改写为 interrupted）；②镜像非终态而内存无此任务
  （SW 曾被回收）→ 镜像置 `interrupted` + 按 §3 写中断快照（stopReason:'interrupted'，注记「后台宿主被
  系统回收，本轮已中断」；事件缓冲随 SW 死亡丢失，快照只含镜像字段）；③**标 interrupted 的唯一条件：
  无镜像 + 无终态快照 + SW 对 status 查询明确返回 not-found**——三者齐备才标，查询无应答（SW 死 /
  重启中）不算 not-found，按「后台恢复中」退避重试；④**中断快照没有正文字段时，视图归并保留原记录
  已有内容**（视图节流写入的部分正文），只追加中断注记——不因快照缺正文清空已渲染内容。
- **两类中断主体分立（B02，v4 新增）**：v3 的「interrupted」混了两种主体，处置不同，分立定义——
  ①**SW 冷启动残留镜像**（镜像在场且非终态、SW 内存无此任务）：SW 对账收敛（上文②），置
  interrupted + 写中断快照，走 §3 归并；②**视图侧孤儿**（镜像不在场——镜像写失败或 SW 在受理前
  死亡，但落盘记录含 `answer.meta.hosted.taskId`）：视图 status 查询得明确 not-found（三条件齐备）→
  **视图就地**落「已中断」注记（保留已有内容，同④），不经 SW 快照、不写 omHostFinal。两条路径的
  判据（有无镜像）与处置主体（SW / 视图）互不混用；孤儿路径因 B02 回读门槛存在，只能产生于
  「回读通过后 SW 侧镜像写失败」的窄窗口，注定无终态可归并。
- **托管轮身份持久化**：镜像在 storage.session，整个浏览器会话期存活（SW 回收不清 session 存储）——
  跨 SW 生死识别未结束 answer 的锚 = `mirror.taskId` + `mirror.answerId`。视图打开会话时，对
  `answer.meta.hosted.taskId` 存在且状态非终态的 answer 主动对账（status 查询）。
- **三种连接态区分**：①Port 暂断 ≠ 任务停——视图重连重 attach 即可；②attach 3s 无应答（SW 死/重启中）→
  视图显示「后台恢复中」并指数退避重试，同时按镜像/对账态渲染；③任务不存在（attach 回 not-found）→
  视图按镜像终态处理（interrupted → 渲染已中断；ended → §3 归并）。
- **禁止自动重放**：任何态都不自动重发 prompt、不自动重放已执行工具（点击、提交、文件写入尤其）。
  恢复只到事件重放层（§2.3）；执行层的恢复只有用户显式「继续」（§7.3 S04，仅限 paused 轮）。

### 2.3 全量快照与增量补发（B09 / S02）

- **SW 独立维护完整归并态**：SW 内每个任务持一份权威渲染状态（content、steps、status、pendingApproval
  ——字段限 §2.4 白名单），事件应用时同步更新。**attach 应答 = 原子全量快照**
  `{snapshotSeq, content, steps, status, pendingApproval}`（与当前 seq 同点导出；期间新事件照常入缓冲）。
- 视图 attach 后：以快照重建渲染态，`lastApplied = snapshotSeq`，随后**只应用 seq === lastApplied+1 的
  增量帧**；重复帧丢弃。
- **500 帧缓冲只作快照之后的增量补发**，不是全量来源。v2 的「缺口 → 重发 attach 取全量快照（由
  buffer.slice 提供）」表述作废——buffer.slice 不是全量；**缺口的唯一正确处置 = 重新 attach 取新的
  原子全量快照**（重取后以新 snapshotSeq 为基线继续）。
- `end` 帧（SW 发出的收尾帧，区别于循环内联的 `turn_end` 事件）：`{stopReason, error?, shotError?,
  settledMessage?, finalSeq, trailSummary?}`——视图凭它收尾（含 §3 归并触发）；trail 按脱敏摘要走
  （B07①，原始工具轨迹不出 SW）。
- 测试：超 500 帧淘汰后首次接入（必须走全量快照路径）、重复 attach、快照期间来新帧、多视图并发
  迟到写（进 §5 单测清单）。

### 2.4 审批协议（B07）

审批不是布尔问答——分支全保留，协议按「展示数据 SW 现算、决策视图回传、副作用 SW 统一执行」重构：

- **SW 生成脱敏展示数据**：gate/approve 产卡时 SW 按 name 从建好的 Map 查得工具对象（N04 同款，
  `BROWSER_TOOLS` 是数组），调其 `approvalText`/`approvalEffect`/`approvalDetail` 现算展示串，广播 payload：
  `{approvalId, taskId, kind: 'ask'|'redline'|'forceConfirm'|'navConfirm', toolName, title, effect?, detailLines[], site?, sitePrivate?, targetText?, navConfirm?}`。
  **原始 args 不出 SW**：type_text 的 `text`、完整模型轨迹、执行绑定一律不广播；
  明细只含目标元素描述与已脱敏页面事实（敏感零回显边界保持在工具函数内，敏感硬拒 block 在 SW 内短路、
  不出卡不广播——与现状一致，绝不放宽）。
- **三类出口数据白名单（B07①）**：①Port 事件帧——渲染必需字段（text 增量、tool_call 的
  name / args 摘要（经 summarize 脱敏）/ 状态 / 备注 / rowAction），type_text 的 `text` 原文不出；
  ②终态快照 omHostFinal——content / steps（同①白名单）/ stopReason / error / stoppedNote /
  finalSeq / guardHandoff；③模型上下文——不出 SW，无白名单问题。凡出 SW 的展示轨迹先过工具自带
  脱敏函数；v2 `end` 帧的 `trail` **改为脱敏摘要** `{stepsCount, toolsUsed[], attachmentsStripped}`
  （原始工具轨迹不出 SW）——与「禁完整模型轨迹出 SW」不再冲突。
- **红线卡 reason 传输契约（v4 新增——R3 指认红线卡缺 reason 传输契约）**：v3 payload 没有
  reason 字段，但红线卡必须显示
  脱敏原因（断言「密码输入框」就画在卡上——perm/runtime.js `cardText` :502-527 生成
  `{title, site, reason}`，perm-card.js:57-58 消费）。闭合：redline payload 增 **`reason`** 与
  **`targetDisplay?`**——`reason` 是 cardText 现算的脱敏原因句（标题不引原文；type_text 类触发把
  原文换成分类名如「密码输入框」，零回显边界保持在 cardText 内、SW 产卡时现算并入）；`targetDisplay`
  是 approvalDetail 反查的目标展示行（含链接地址，同 §2.4 既有明细脱敏口径）。视图按现有
  perm-card 语义渲染，不新增文案分支；§5 验收 9 的 reason 断言即走此字段传输。
- **分支保全**：ask 普通卡（含「本对话不再询问」勾选与网站行按钮组）、redline 红线卡（只有允许一次/拒绝，
  kind 驱动、永不记 remember）、forceConfirm、navConfirm 全在 kind 枚举内；block 不出卡（SW 内直接跳过该步）。
- **原子认领**：每次审批唯一 approvalId；视图 `decide {approvalId, taskId, outcome: 'allow'|'deny'|'allowSite'|'allowRemember', remember?}` →
  SW 校验该 approvalId 仍待答 → 先到先答结算；迟到/重复 decide 回 `approval-gone`，视图静默撤卡。
- **outcome 按 kind 校验（B07④，v4 收窄对齐实际卡面——R3 指认 v3 把 forceConfirm 写成全集、ask
  未按卡面能力）**：redline → 只 allow / deny（永不
  allowRemember / allowSite，红线卡永不记 remember）；**forceConfirm → 只 allow / deny**——
  「允许本次」语义，实际卡面只画「允许 / 拒绝」两钮且**不画**「本对话不再询问」勾选
  （chat-ui.js:2627 `forceConfirm || navConfirm` 才走两钮分支、:2636 无勾选，perm/runtime.js:410-415
  置 forceConfirm）；**navConfirm → 只 allow / deny**（同款卡面）；普通 **ask → 按实际卡面能力**：
  基础 allow / deny，「本对话不再询问」勾选在场才接受 allowRemember，网站行在场且非
  sitePrivate 才接受 allowSite（chat-ui.js:2623-2629 按条件 append）。v3 的「forceConfirm 与 ask
  接受全集」是**写宽了**，作废；非法组合一律 SW 拒绝（回 `approval-invalid`，视图撤卡不报错）。
- **审批无超时**：任务保持 awaiting（在 20s 心跳保活范围内），任一 attach 视图可作答，任一视图 stop 即按 stopped 终态收口；不做自动超时或自动拒绝。
- **副作用统一 SW 执行**：allowRemember → `task.allow.add(toolName)`；allowSite → SW 调
  `setSiteRule(site,'allow')` + `touchSiteRule`（失败只放行本次，文案同现约定）；本机/内网
  `sitePrivate` 判定照旧在 gate（decide.js），payload 照带。视图侧不再为托管轮直写授权。
- **attach 全量状态含当前待审批请求**：重连视图立刻重画卡，不丢审批。
- **bypass 撤销自停 + 首执前复查（B07②）**：SW 监听 `chrome.storage.session.onChanged`，
  `omBypass:<convId>` 被删 → abort 对应托管任务（等价于视图里「切回每步审批即停本轮」语义，
  chat-ui.js:5305-5329；不依赖原视图存活）；受理 start 之后、**首次执行之前**复查 bypass 档
  （对齐 chat-ui.js:2091-2096 启动前二次读取——视图发送后档位可能已变）；撤销只中止以该权限启动的任务。
- **视图渲染（N04，v4 措辞对齐代码真实形态）**：本地工具对象**按 name 构建 Map 查取**（tool-loop.js:126
  同款模式；`BROWSER_TOOLS` 是导出**数组** browser-tools.js:1018，不是可索引对象——v3 的
  「按 toolName 查表」措辞作废；SW 侧与视图侧同款建 Map；函数不跨 Port），复用既有
  askToolApproval/askRedlineApproval 卡渲染；托管卡不写本地 toolAllow/navGuards（SW 持有）。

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
  **贯穿全链（B06）**：bag.nav 从 `resolveTarget` 起贯穿 guard → facts → judge → decision → run →
  reviewNavBind 全链——含 open_tab 的 facts 自调 `currentTab` 解析绑定页（browser-tools.js:1200-1218，
  facts 里同样必须用 bag.nav.tabId）、open_tab run 在无绑定时就地处一版的重解析（:1248）、
  reviewNavBind 原 tab 消失后的最近访问回退（:173-180）：**托管路径一律禁止隐式重选页面**，
  bag.nav.tabId 存活才放行，没了如实报错。
- **焦点失效与绑定复核移 SW（B06，v4 补全）**：托管轮审批期间 SW **逐任务**挂焦点监听——
  **`tabs.onActivated` 与 `windows.onFocusChanged` 都挂**：现行语义就是双监听（chat-ui.js:2438-2451
  armFocusWatch 两个都加，browser-tools.js:164-172 reviewNavBind 对 focusedAway 直接拒绝），且
  **窗口切换不触发任何 tab 事件**——只挂 tab 事件会漏「用户切到另一个窗口」这一最常见的失焦；
  v3 只写 tabs.onActivated/tabs.onUpdated 是缺口，作废。任一焦点变化（tab 激活切走、窗口焦点
  切走）或 `tabs.onUpdated` 导航离开 → 该任务待审批 bind.focusedAway = true；审批结算（decide
  处理完毕，allow/deny 均算）解除该任务的监听与标记。复核读 SW 侧权威；Port 传出的 bind 是只读
  展示副本，单向不回传。非托管路径的焦点监听与原绑定复核（chat-ui.js:2438-2451）**原样保留**。
- **保留不动**：导航确认卡本身、目标身份核验、重试账本、跨域阻断。guardNewTabs 护栏内部现状已是
  **调用级闭包 + finally 拆监听**（S06 修正 v2「模块级全局需实例化」的误判）——**不做实例化重构**。
- **同源 tab 并发互斥（S06 升格阻塞，v4 新增）**：guardNewTabs 的 onCreated 过滤**只有 openerTabId
  维度**（browser-tools.js:681 `tab.openerTabId !== sourceTabId || tab.id === sourceTabId` 即返回），
  处置在 onCreated（:682-691 block 即关）与 finish（:714-740 capture 读正文后处置），调用点
  click_element（:1443 附近）与 extract_click_collect（:1607、:1770）——**没有任务维度**：同
  sourceTabId 两个任务并发（A capture、B block）时两个守卫收到同批 onCreated，**B 的 block 会关掉
  A 正在读取的标签页**，A 读到空。闭合：task-host 持 **per-sourceTabId 守卫所有权表**
  （`Map<sourceTabId, taskId>`）：同一来源标签页同时至多一个活跃护栏窗口；第二个任务的点击/配方
  步骤在该表上**排队等待**（同源串行——互斥的等价实现，不并行；前任务终态/守卫拆除时放行队首）。
  护栏闭包自身不改（调用级闭包天然独立），SW 只在宿主层按所有权路由与排队；旧链（非托管）不经过
  此表，行为不变。断言：capture/capture 并发互不干扰、capture/block 并发 B 不关 A 的目标
  （§5 单测清单）。
- **系统提示分模式**：TOOLS_SYSTEM_PROMPT（browser-tools.js:1989）抽
  `buildToolsSystemPrompt({hosted})` 纯函数：托管轮不出现「页内聊天卡里的任务会随宿主页销毁中止」句，
  改为「本任务在后台运行，宿主页跳转不会中断它」。
- **登记项申报**：本接线落地提交在提交信息中显式申报（编排登记项 1）。

### 2.6 视图薄壳与 pagehide

- 托管轮视图 streaming 对象：`{kind:'hosted', taskId, persistStopped(note)}`——persistStopped =
  发 `stop` op（SW abort + 终态按 stopped 落盘）+ 本地 abort（撤审批卡、结束本地渲染循环）+ persistNow(true)。
  停止按钮、setStreamingUi、send() 门控（streaming.kind !== 'agent' → stopLlmTurn）对 hosted 同样生效。
  **停止可达性显式保障（B07③，修正 v2「无需分支特判」）**：SW 代写占用会让视图 `syncOccupancyUi`
  禁用 R.send（chat-ui.js:496-503），而 R.send 兼任 LLM 轮「停止」键（setStreamingUi，chat-ui.js:1831-1837）
  ——托管会话的占用禁用**豁免发送钮**（占用只读守卫放行 stop 语义），任一 attach 视图都能停；
  该会话其余写操作（改名 / 删除 / 切引擎 / 换模型 / 发送新消息）照常只读。
- **paused 权限迁移表（N01，v4 新增，修正 v3「SW 占用至终态」与「用户发继续/新指令」的自相矛盾）**：
  v3 §2.1 让 SW 占用持续到终态（含 paused），但 §7.3 要求 paused 态用户发「继续」或全新指令——
  而占用会禁输入禁发送（chat-ui.js:496-503 syncOccupancyUi 禁 R.input/R.send/R.attachBtn/R.kbBtn；
  发送门控先停当前轮才走发送，chat-ui.js:3148-3156），用户根本发不出来。闭合——paused 即**释放占用**
  （paused 无人在跑，模型轮已停）：

  | 维度 | running / awaiting | paused | 终态 |
  |---|---|---|---|
  | SW 占用（omOccupancy:<convId>） | 持有（写禁用生效） | **释放** | 释放 |
  | 视图输入框 | 禁用（占用只读） | **可用** | 可用 |
  | R.send 语义 | 「停止」（豁免占用禁用，上文 B07③） | **发送**（发「继续」或全新指令） | 发送 |
  | SW keepalive 心跳 | 保 | 保（持 guard 与完整历史，§7.3） | 停 |
  | 流式门控 | stopLlmTurn → stop op | 正常 send 路径（§7.3 supersede / resume） | 正常 |

  §2.1「占用代维」的删键时机同步改为「**paused 或终态**即删键」。resume 与全新指令并发到达 SW：
  按到达序**原子仲裁**（§2.1 每 conv 单 runner 串行化）——先收 resume（`start{resume:taskId}`，S05
  优先于 busy 判定）则后续新指令按 busy 拒（返回现有 taskId，attach 语义）；先收新指令则旧 paused
  置 superseded 终态（guard 随任务废弃）再开新任务——两请求**不双受理**。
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
- **幂等归并与写保护（B04）**：任一视图（三视图通用，打开会话渲染前 + attach 时）对
  `answer.meta.hosted.taskId` 查 omHostFinal：`answer.meta.hosted.finalAppliedSeq !== snapshot.finalSeq`
  → 应用（content/steps 覆盖 + 追加停止/完成注记 + 写 `finalAppliedSeq`）→ 经视图侧正常
  `updateConversation` 持久化 → **回读核验**目标 answer 确含归并（finalAppliedSeq 一致）才 ack 删除
  SW 侧键。再次归并因 seq 相等跳过（幂等）。三道写保护：
  ①托管帧的持久化**在实际写入回调内**检查 taskId、answerId、已应用序号与终态标记，不匹配即弃写；
  ②**已归并终态拒绝后续普通帧覆盖**——finalAppliedSeq 在场时普通增量帧不得整记录覆盖正文，
  `updateConversation` 整记录保存路径（chat-ui.js:1972-1974 writeChain）同样遵守（防旧帧覆盖正文后
  保留 finalAppliedSeq 造成归并跳过）；③ack 只在写入成功且核验通过后发。
- **第二条保存路径纳入保护（B04，v4 新增）**：v3 三道保护只罩住 `updateConversation` 一条路；
  实际还有两条绕开它的路：①`saveConversations` 逐条直写、**不经** navigator.locks
  （conversations.js:252-264 对比 ：292-307 updateConversation 的 withLock）；②`retryUnsavedSaves`
  自动重试把**整表内存副本**重放给 saveConversations（chat-ui.js:5356-5366）。陈旧视图经这两条路
  写回，会用旧 content/steps 覆盖归并正文与 finalAppliedSeq，而 SW 侧 omHostFinal 已在 ack 后删除
  → 不可恢复。闭合：两条路径写入含托管 answer 的会话前，逐 answer 检查
  `meta.hosted.finalAppliedSeq`——**在场**则该 answer 以存储现值为准（内存副本的 content/steps
  **不得覆盖**，只允许追加式字段如 stopped 兜底），或整条跳过延后（unsaved 下一拍重试自然收敛）；
  检查放在 `saveConversations` 实现层（两条路径共用同一入口，一处守全守）。
- **等序与 ACK 丢失恢复（B04，v4 新增）**：归并成功但 ACK 丢失（视图写完没来得及发 ack 即销毁）
  → SW 侧 `omHostFinal` **保留**、镜像标 `merged-ack-pending`。恢复链：①等序事件到达任一视图
  （终态快照再次被读到、或另一视图打开该会话）→ 视图核验 `finalAppliedSeq === snapshot.finalSeq`
  成立即**幂等重发 ACK**（SW 删键容忍重复 ACK，不报错）；②期间任何视图打开该会话都重走 §3 归并
  流程（seq 相等跳过内容应用、只补 ACK）；③`merged-ack-pending` 镜像参与 24h 过期回收兜底，
  保证键不永挂。断言：模拟 ACK 丢失 → 第二视图打开 → 补 ACK → 键删、无重复应用（§5 单测清单）。
- **迟到写防护**：死亡视图的 writeChain 遗留写只含 ≤ finalSeq 的内容且 stopped 兜底仍在
  （c71af7b 机制：convRecordKey 直写 + stopped 真值回填）；归并后所有活视图看到同一事件集，
  后续旧写被写保护②收敛；**新 start 不删未归并 omHostFinal**（§2.1 final-pending 拒绝，先归并再开新轮）。
- **recordKey 归一**：所有会话键读取经 `conversations.js` 的 recordKey（26-30），
  杜绝 `conv:conv:<id>` 双前缀（c71af7b 的教训写进实现检查单）。
- 无视图认领时快照在 storage.local 长存（可直达「不重开卡也能找到最终结果」的验收），过期回收在步骤 4。

## 4 接回规则（B05）

「最近活跃托管会话优先」作废，收窄为来源锚定：

- **三宿主定位表（B05，v4 全量版：来源 = 接回锚，执行目标 = 工具可读页，两列必须分开定义）**：
  v3 只定义了来源、把三宿主的「本 tab」混为一谈，但独立聊天页的「本 tab」是 chrome-extension://
  页面——**不可读**（browser-tools.js:28 readable 白名单只认 http/https/file），拿来当执行目标
  工具必然打空。SW 以 Port 连接的 `port.sender.tab` 权威确认来源（先例
  service-worker.js:181-183 `om:chat-page-open` 记 `sender?.tab`；fullpage.js:129-155 已有同款
  三宿主解析先例：sender.frameId>0 → sender.tab、扩展页 tab（frameId 0）→ 取所在窗口活动标签、
  无 sender.tab（侧栏）→ 走 windowId；:254-256 port.sender），视图上报仅辅助校验（不一致以
  sender 为准）：

  | 宿主 | 来源（接回锚） | 执行目标（bag.nav.tabId） |
  |---|---|---|
  | 审批卡 iframe | sender.tab = 宿主标签页（frameId > 0） | 宿主网页（即来源 tab） |
  | 原生侧栏 | 无 sender.tab → **windowId**（chat-ui.js:4571-4575 `windows.getCurrent` 上报，SW 校验该窗口存在） | **启动时解析并固定的可读标签页**：按 windowId 取活动可读页；解析失败 → 按 §2.1 三态①回落，**不发 start** |
  | 独立聊天页 | sender.tab = 聊天页自身 tab | 聊天页自身不可读 → **另行确定**：启动时显式解析一个可读标签页（该窗口活动可读页）固定进 bag.nav.tabId；解析不到 → 明确拒绝托管并按三态①回落（或启动前即回落），**不隐式选页、不拿聊天页自己当目标** |

  镜像 source = {tabId（来源锚）, windowId, pageKey, origin, hostType, targetTabId（执行目标）}。
  执行目标一经 start 固定，运行时禁隐式换页（§2.5 贯穿全链）；验收先例
  verify-fullpage-qa.mjs:663-677（无 sender 路径按 windowId 定位）。
- **卡接回优先级**：①`source.tabId === 本 tab` 的非终态托管任务**恰好一个** → 重开卡自动 attach；
  ②同 tab **多个**非终态任务 → 不自动认领，会话列表显式选择（status / attach 应答带同 tab 任务清单；
  每 conv 单 runner 已约束同 conv 唯一，跨 conv 同 tab 靠此条）；③本 tab 无 → **不自动认领跨 tab
  托管任务**——跨 tab 任务只在会话列表展示（带「后台运行中」徽标），经显式选择进入并 attach。
  杜绝串会话。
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
4. SW 任务仍 running（镜像可查，status 查询 op 验证；**mock 暂缓最终模型响应**，保证断言窗口内
   稳定处于 running）；
5. 同 taskId + answerId 延续（终态 answer 与发起时同 id）；
6. 结果页正文进入后续模型请求：跳转后先 `snapshot_interactive`、再 `get_current_page`，断言后续
   模型请求**包含结果页正文**（「销量第一」在纯 `<p>` 里——snapshot_interactive 只回可交互元素，
   正文进请求靠 get_current_page）；
7. 搜索仅执行一次（静态服务 results.html 命中数增量 = 1）；
8. 无人值守终态不丢：不重开卡，直接读 storage——`omHostFinal:<taskId>` 有全文；
   随后重开会话归并，answer.content 全文 + `finalAppliedSeq` 一致；
9. 审批链路保全：点 `#qbtn` 前的红线卡弹出——**第 1 类敏感页面**（密码浮层在场），断言 reason 含
   「密码输入框」（与 verify-card-nav-guard.mjs:400-409 CN2 同口径）、允许一次后执行；
10. **开关关侧对照**（同一夹具）：跳转后 pagehide 落「已中断」+ answer.stopped + 无 `omHostTask:*` 镜像；
11. **B01 工具描述断言**：截获 mock 收到的最终工具定义清单（tools 数组），断言 click_element 与
    on_same_tab 的 description **不含**「直接读取进结果」类原位读取宣传（hosted 版替换生效；
    开关关侧对照组不含此断言、原文不变）；
12. **B02 身份回读断言**：模拟写失败（假 storage 故障 / 回读不一致）→ start 不发出：无
    `omHostTask:*` 镜像、无托管执行、视图按三态①回落旧链并在步骤行注明；
13. **N01 paused 断言**：max_steps 暂停后 SW 占用键删除、输入框可用；并发注入 resume 与全新指令
    （同 conv）→ SW 只受理其一（另一按 busy / superseded 语义应答），不出现双任务。

**单测清单**（test-task-host-unit.mjs，登记 offline 组）：task-host 工厂 ops（start 幂等/busy/
attach 全量快照与缺口重取/decide 先到先答+迟到 gone/decide 非法 outcome 拒绝/stop）、缓冲 >500 帧补发、
快照期间来新帧、冷启动对账收敛 interrupted、终态快照字段、占用代维写删与 relinquish 交接不删键、
bag.nav 三处放行判定（runHostOf 纯逻辑）、buildToolsSystemPrompt 两种模式文案、启动前判定整轮回落、
多任务并发镜像分键不互覆。**六类边界断言（S07）**：镜像写失败收敛（§2.1 容忍路径）、终态写成功后
SW 死亡（对账不降级覆盖，§2.2①）、归并 ACK 后旧帧迟写不覆盖（写保护②）、启动期间撤销 bypass 自停
（§2.4 首执前复查）、同 tab 多任务显式选择（§4②）、超 500 帧首次接入走全量快照（§2.3）。
**v4 新增单测**：身份回读三判据（缺记录 / 缺 answer / taskId 不符 → 拒发 start）（B02）、
第二条保存路径写保护（saveConversations 直写与 unsaved 整表重放均不覆盖 finalAppliedSeq 在场的
answer）（B04）、等序重 ACK 与 ACK 丢失恢复链（B04）、outcome 按 kind 收窄（forceConfirm /
navConfirm 拒 allowRemember / allowSite；ask 按 payload 能力位校验）（B07①）、红线 payload 含
脱敏 reason 且原文零出现（B07②）、三宿主定位（卡 sender.tab / 侧栏 windowId / 聊天页目标另行
解析或拒）（B05）、焦点双监听失效标记（tab 切走 + 窗口切走都标 focusedAway，结算清除）（B06）、
**同源 tab 守卫互斥**（capture/capture 并发互不干扰；capture/block 并发 B 不关 A 的目标）（S06）、
paused 迁移（释放占用、resume/接管原子仲裁不双受理）（N01）。

## 6 断言矩阵（S01）

每轮启动固定运行模式：发送时刻读一次开关 + 引擎，轮内不重读（切换只影响下一轮）。

| 场景 | 期望 |
|---|---|
| hostTasks 缺失 / false / 非法值 | 旧链（现有全部断言不动） |
| 开 + LLM 问答 | 旧链 |
| 开 + agent 引擎 | 旧链 |
| 开 + tools 模式 | 托管 |
| 任务执行中切开关 | 所有权不变：已托管轮在 SW 跑完；下一轮按新值 |
| 启动协议三态（§2.1，B03） | ①未发送 / 明确未受理 → 回落旧链；②已发未决 → 查询 / 重连 / 必要时标 interrupted，**禁止本地执行**；③受理 / busy → attach |
| 托管 pagehide | 早退不中断（新增断言） |
| start 前身份回读失败（B02） | 不发送 start，按①回落旧链并注明 |
| paused 态占用与发送（N01） | SW 释放占用键，输入可用，R.send = 发送；resume 与新指令原子仲裁不双受理 |
| 非托管 pagehide | 既有两条断言（agent 落盘中断 / llm persistStopped）原样保留 |
| 旧链卡导航拒绝 | 既有断言原样保留；新增托管放行断言并存（verify-card-nav-guard §6） |

严格判定：`settings.chat?.hostTasks === true` 才托管。

## 7 分步计划（修订）

### 7.1 步骤 1（本轮范围，按编排裁定）

任务身份与来源记录（§2.1）｜每任务宿主状态与三处放行接线 + 分模式提示（§2.5，登记项）｜
SW 唯一所有权：分键镜像 + 幂等 start + 每 conv 单 runner + 占用代维（§2.1）｜兼容工具面（§1 矩阵 ✅ 子集 +
启动前判定整轮回落 + src/llm/store.js 静态导入 + 同页链接拦截降级）｜审批 port 协议（§2.4）｜
全量快照协议（§2.3）｜
保活尽力 + 冷启动对账 + 两类中断主体 + 不重放（§2.2）｜终态快照与幂等归并含双路径保护与
ACK 丢失恢复（§3）｜视图薄壳 + pagehide 早退 + 停止可达性 + paused 权限迁移（§2.6）｜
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

### 7.3 max_steps 暂停 guard 继承与 paused 转换（S04 / S05）

max_steps 暂停：SW 持 guard（实例 + 镜像 `pausedGuardFlag` + omHostFinal.guardHandoff）；
「继续」= `start {resume: taskId}` 复用同一 guard——**resume 判定优先于每 conv 单 runner 的 busy 判定**
（匹配现有 paused 任务即受理续跑，不落 busy 拒绝；S05）。继承清单：禁试 URL / 重试计数 / 新标签额度 /
**detour.count** 四本账不重置（owner 裁决：继续 = 同一任务延续）。
**同 conv 提交全新指令**：显式结束旧 paused 轮（置 superseded 终态 + 注记，guard 账本随任务废弃），
再按新任务开跑（S05：允许全新指令终结暂停任务）。
SW 回收致 guard 丢失 → 对账置 interrupted + 注记「后台账本已丢失，继续将按新守卫执行」（不静默重置）。
接回/继续不重置任何账本。resume 与全新指令并发的**原子仲裁见 §2.6 paused 权限迁移表（N01）**——
同 conv 串行受理，不双受理。

**续跑上下文（N02，v4 新增）**：完整模型历史（含已执行的工具调用与结果消息——读页正文在其中）
**留 SW 任务对象**（tool-loop.js:125-143 的真实历史），不出 Port、不靠 trailSummary 还原——
trailSummary 只是视图渲染摘要（§2.4①），还原不了读页正文与工具结果，v3 未定义 resume 的上下文
来源是缺口。闭合三条：①**resume 复用 SW 持有的完整历史**：`start{resume:taskId}` 后 SW 以该历史
**追加用户「继续」指令消息**再进 runToolLoop（不重放已执行工具、不重发原始 prompt——工具结果消息
天然携带已读页面内容，续跑上下文完整）；②**终态后的追问不回 SW**：终态即退出托管，omHostFinal
归并进会话后，追问按现有会话历史在视图本地走（trail 附件剥离照现约定 chat-ui.js:2203-2210，
快照 content/steps 已含最终展示面；SW 不为追问保留上下文）；③**原始轨迹不跨 Port**重申：
增量帧按 §2.4① 白名单走渲染必需字段，历史完整性由 SW 侧持有保证，不依赖帧传全量。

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
