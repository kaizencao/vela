# r42 步骤 C 设计：LLM 任务循环搬 SW 后台托管（v5）

> **v5 全量修订（2026-12-30，owner 特批第 5 轮）**：R4 结论「不通过」——R3 的 11 项中 4 项闭合
> （B01 工具描述契约、B05 三宿主定位、N03、N04——本版保持不回退），7 项部分闭合并入
> **12 项新阻塞 B-01..B-12（9 高 3 中）+ 5 建议 S-01..S-05**。owner 裁决：不砍范围、不拆前置小轮，
> **存储层写一致性契约（B-02/B-03/B-04 前置层）纳入本轮设计范围，实现范围含存储层修复**，
> 工作量评估同步更新（§7.1/§7.4）；B-07 零回显扩到全部出口（§2.4/§8）；v5 出「R4 闭合对照表」
> 供 R5 逐条核验；R5 通过才解冻实现。生产维持回滚。实现继续冻结，本文档-only。
> 修订史：v4 吸收 R3（B01–B08 补漏 + B09 + S06 升格 + N01/N02）；v3 吸收 R2（B01–B09 + S05–S07）；
> v2 吸收 R1（B01–B08 + S01–S04）。

## R4 闭合对照表（v5 新增，R5 逐条核验入口）

| 编号 | 问题（一句） | 契约修订位置 | 验收断言位置 |
|---|---|---|---|
| B-01 | 托管身份写路径无预留/提交/撤销协议：双视图读回后整记录保存可互除身份；候选写入后拒绝/busy/回落无回收协议，重开误判孤儿 | §2.1「会话级启动预留与提交协议（B-01）」；撤销协议、双视图并发、孤儿来源修订（§2.2） | §5 验收 16；单测「候选撤销/双视图并发 start/回读后旧式整写不除身份」 |
| B-02 | 存储层旁路：saveConversations 逐条直写无锁、差集删除可整条移除受保护记录；两条 persistStopped 整记录直写不经锁；检查与写不入同一临界区 | §3「存储层写一致性契约（B-02）」四条；§2.1 候选写、§2.4 归并写同受约束 | §5 验收 16；单测「陈旧列表差集删除跳过受保护记录 / 检查后交错写 / persistStopped 经锁」 |
| B-03 | ACK 观测缺失：`merged-ack-pending` 无触发事件、状态不在镜像枚举、24h 回收与未归并快照存续边界不明、浏览器重启清 session | §2.1 状态枚举扩容；§3「SW 归并自核验与触发（B-03）」四点核验 + 触发事件穷举 + TTL 边界 + 冷启动扫描 | §5 验收 17（核验部分）；单测「四点核验 / ACK 丢失恢复链 / 未确认 Final 不 TTL 删 / 重启后扫描收敛」 |
| B-04 | omHostFinal 写失败无定义（无重试/降级/用户可见结果）；双份配额风险（10MB、无 unlimitedStorage） | §3「finalizing 生命周期与写失败恢复（B-04）」：finalizing/persist-failed 态、先落盘后 end 帧、重试退避、容量预检 + 降级写、归并空间不足处置 | §5 验收 17（故障注入）；单测「重试耗尽转 persist-failed / 容量降级写 / 归并配额失败保留 Final」 |
| B-05 | paused 是非终态却写了终态字段（omHostFinal.guardHandoff）；superseded 不在状态枚举；supersede 与 final-pending 拒绝冲突 | §7.3「paused/superseded 与 Final 的分立（B-05）」：paused 只写镜像+内存+专用事件；superseded 入枚举有自己的 Final；supersede+新受理同串行事务豁免 final-pending | §5 验收 18；单测「paused 不写 omHostFinal / superseded 有 Final / 同事务不双受理」 |
| B-06 | 托管任务暂停后，关开关/切引擎/加知识库/宿主不可托管使新指令直入旧链，绕过接管仲裁 | §2.1「新轮路由前置闸（B-06）」：非终态托管任务检查先于一切新轮路由；继续=SW resume 或明确不可续 | §5 验收 18；单测「路由前置闸逐行」 |
| B-07 | type_text 红线 reason 原样拼接含输入片段/命中词（cardText 仅脱敏标题；第 2 类 reason 内嵌命中词），六出口回显 | §2.4「红线 reason 类别化与全出口零回显（B-07）」：按红线类别生成安全文案，六出口零回显断言 | §5 验收 14（六出口）；验收 9（密码页类断言保持） |
| B-08 | 守卫所有权归属勘误+泄漏：v4 把 :1607 误归 extract 配方（实为 type_text submit 捕获）；配方收尾 finish 非 finally 包裹，异常漏释放 | §2.5「同源 tab 并发互斥（S06/B-08，v5 勘误版）」：三入口列全、安装前取所有权、释放由 task-host 兜底不依赖工具收尾 | §5 单测「三入口互斥 / 配方中途异常所有权释放 / 出队规则」 |
| B-09 | 快照共享 DOM 全量重编号，clickByRef 只按当前编号查找无身份复核；并发快照可致 A 打 B 快照的元素 | §2.5「click_element 执行前身份复核（B-09）」：复用 type_text 的 gen/refIdentity/elemToken 三重复核，不符拒执行 + 重新快照重新审批 | §5 验收 15；单测「身份不符拒绝 / 重新审批后可执行」 |
| B-10 | 审批结算若「解除失焦标记」会破坏 run 前复核（approve 先于 run 返回；现状只拆监听不清标记） | §2.5「焦点失效与绑定复核（B-10 修订）」：结算只拆监听；标记对本次 decision 不可逆，复核消费后或调用废弃才清 | §5 单测「allow 后复核仍拒 / deny 后标记可清」 |
| B-11 | 卡面忠实性：两允许钮都记勾选、deny 不记；toolAllow 视图内存生命周期未定义；v4 自相矛盾（bind 出 Port vs 不出）；非法 decide 是否消费待审批未定义 | §2.4「outcome×remember 真值表（B-11）」「按 kind 字段映射」「bind 只留 SW + 专用展示字段」「approval-invalid 不消费待审批」 | §5 单测「真值表逐格 / 字段 presence 断言 / invalid 后可重答」 |
| B-12 | resume 无身份/幂等/seq 连续契约；终态后追问路由与 §6 矛盾；四处引证不实（offscreen-lease/manual_step_required/快照与配方行/下载键限） | §7.3「resume 身份与追问路由表（B-12）」：resumeToken 幂等、不新建 answer、seq 连续；确定性路由表统一 §6/§7.3；引证勘误落 §1/§2.5 | §5 单测「resume 幂等 / 路由表逐行」 |

**R4 确认闭合、本版不回退**：B01 工具描述契约（§1 + 验收 11）、B05 三宿主定位表（§4）、N03（§2.1 三态表①收窄）、N04（Map 措辞）——R5 若发现回退按阻塞计。

**编号辨析**：正文遗留的 R3 旧编号（B01–B09、S06、N01–N04，**无连字符**）指 R3 轮遗存条款；R4 阻塞与建议一律带连字符（B-01..B-12、S-01..S-05）。两套编号无对应关系，勿互推。

**建议处理结论**：S-01 采纳（§2.5「hosted 能力单一配置源」：四出口一致性断言）；S-02 采纳（§4「Port 接入身份校验」）；S-03 采纳（§2.1 注册句 + 单测桩容错）；S-04 采纳（§5 验收 8 增强：断言 stopReason 与守卫结算一致）；S-05 采纳（§2.2「能力边界表」+ download_file 措辞修正）。

## 0 问题与目标

LLM 任务模式（`engine:'llm'` + `llmMode:'tools'`）的工具循环跑在扩展页（chat-ui `runAssistantTurn`）。
页内聊天卡是扩展页 iframe，宿主页整页跳转即销毁——「在卡里发起搜索类任务 → 点搜索 → 同 tab 跳走 → 卡死任务中断」。

目标：把 tools 模式的工具循环搬进 service worker 托管（`llmSettings.chat.hostTasks`，默认关），
卡发起的任务不随宿主销毁中断；**无人值守时终态不丢**（R1 指认的本轮最重要产品闭环）。

**本轮范围（owner 2026-12-30 裁决）**：含**存储层写一致性契约**（§3 B-02/B-03/B-04 前置层）——
会话写路径的锁与真值归并、SW 归并自核验、终态落盘失败恢复；实现范围含存储层修复
（`src/storage/conversations.js`、chat-ui 侧直写路径改走锁），工作量评估同步更新（§7.1/§7.4）。

非目标：agent 引擎托管（步骤 3，前置门见 §7.2）；bridge / agent 协议任何改动（红线，零 diff）。

## 1 工具兼容性矩阵（B01）

R1 核实推翻 v1 论断，逐工具重判。SW 缺失能力：`DOMParser`（src/common/html.js:19 `parseFetchedHtml`）、
`URL.createObjectURL`（browser-tools.js:1313-1319 download_file——**Blob 本身 SW 可用，受限的是
createObjectURL**，v4 措辞收窄）、`canvas` 压缩（browser-tools.js:1965 capture_viewport）；且
capture_viewport 的 `chrome.runtime.sendMessage({type:'om:capture-visible-tab'})`（1948）自 SW 发出
**不达自身监听器**。MV3 SW 另禁动态 `import()`（src/llm/store.js:133 现存 `await import('./sse.js')`）。

| 工具 | SW 可执行 | 依据 / 缺口 | 步骤 1 处置 |
|---|---|---|---|
| get_current_page | ✅ | executeScript 提取正文 | 直接执行 |
| get_selection | ✅ | executeScript | 直接执行 |
| list_tabs | ✅ | chrome.tabs.query（含禁止网站滤除） | 直接执行 |
| read_tab | ✅ | executeScript | 直接执行 |
| open_tab | ✅ | chrome.tabs.create + 新标签页护栏 | 直接执行（护栏语义不变，见 §2.5） |
| snapshot_interactive | ✅ | executeScript 注入独立快照函数 snapInteractive（browser-tools.js:1347 调用；v4 误写 pageFacts，勘误） | 直接执行 |
| click_element | ✅ | executeScript clickByRef + 同页导航双保险（tabs API 兜底）；**步骤 1 增执行前身份复核（B-09，§2.5）** | 直接执行 |
| type_text | ✅ | executeScript | 直接执行（明细脱敏见 §2.4） |
| manual_step_required | ✅ | **非纯占位**（v4 勘误）：run 经守卫 signalB 推进交还状态（browser-tools.js:1665-1679）；无守卫时仅记录说明 | 直接执行 |
| wait_for | ✅ | executeScript 轮询 | 直接执行 |
| extract_click_collect | ✅ | 注入配方循环 clickRecipeItem / clickRecipeNext（:1855 / :1875）+ guardNewTabs(block)（:1770）（v4 函数名勘误） | 直接执行 |
| fetch_url | ❌ | `parseFetchedHtml` → `new DOMParser()`（html.js:19） | **步骤 1 排除**；步骤 2 经 offscreen 代解析纳入 |
| download_file | ❌ | Blob 可用但 `URL.createObjectURL` 不可用（browser-tools.js:1313-1319） | **步骤 1 排除**；步骤 2 经 offscreen 代落盘（先例：service-worker.js:1108-1120 downloadViaOffscreen） |
| capture_viewport | ❌ | canvas 压缩（1965）+ sendMessage 自发不达（1948） | **步骤 1 排除**；步骤 2 经 offscreen 代截代压纳入 |
| fs 工具（list/search/read/write/edit/load_skill） | ❌ | IndexedDB 句柄、zip.js/office.js 渲染、虚拟句柄全在扩展页侧 | 步骤 1 不托管；会话含知识库条目时整轮回落旧链 |

**排除与回落规则**：托管任务的工具面 = 上表 ✅ 子集（`HOSTED_TOOLS` 常量）。
**启动前判定**：start 时检查任务是否满足托管前提（开关开、tools 模式、无知识库条目、模型可用），
不满足 → 整轮按旧链在视图本地执行，**禁止执行到一半回落重跑**（已执行工具不得有第二次执行）。
排除的工具不进托管轮系统提示，模型不会调用到；若仍调到（幻觉）→ 工具循环按未知工具报错收口，不做降级执行。

**静态导入修正**：src/llm/store.js:133 动态 `import('./sse.js')` 改顶部静态 import（MV3 SW 禁动态 import，
且该路径在扩展页同样可达，属等价替换，对两种运行面同时生效）。

offscreen 通道（步骤 2）：复用 `src/background/offscreen-lease.js` 三件套 `ensureOffscreen`（:9-17）/
`sendOffscreen`（:22-33）/ `withOffscreenLease`（:37 起）（v4 误把 :9-16 当作后两者所在，勘误），
与 `om:offscreen-download` 先例同路。三个工具整装迁入后逐一加回矩阵并更新 §5 断言。

**托管轮同页导航处置（B01，二选一裁定：拦截 + 明确能力限制）**：步骤 1 托管面不含 fetch_url，
`fetchUrlText`（经 `parseFetchedHtml` → DOMParser）在 SW 不可用——托管轮 `click_element` 对同页链接
维持拦截（preventDefault，页面不跳走），就地读取**降级为明确能力限制**：返回固定提示
「托管任务暂不支持就地读取链接目标，读取能力将在后续版本补齐」。三处同步：`on_same_tab` 参数 schema
描述、`buildToolsSystemPrompt({hosted})`（托管版不宣传就地读取能力）、失败文案；**禁止暗中改成真跳转**。
显式 `on_same_tab:'navigate'` 不受影响（§2.5 放行接线，真跳照常）；offscreen 代解析接入（步骤 2）后
恢复缺省就地读取。

**hosted 工具描述契约（B01，R4 确认闭合，保持）**：托管轮发给模型的工具定义**整体替换受影响描述**，
只改失败文案与系统提示不够——openai.js `toOpenAiTools`（:99-104）与 anthropic.js 工具序列化
（`toAnthropicTools`，anthropic.js:49-51）把 `{name, description, parameters}` **原样**透传给模型，
模型对能力的预期来自工具定义本身。闭合：`buildHostedToolDefs(HOSTED_TOOLS)` 产出 hosted 版定义
（name / parameters schema 不动，仅替换 description）：click_element 顶层描述（browser-tools.js:1370
现文「链接目标内容直接读取进结果」）换 hosted 版——**不再宣传原位读取**，明确「同页链接按 navigate
模式真跳转；读取走 open_tab 或等 offscreen 通道补齐」；on_same_tab 参数描述（:1380 现文「链接内容
直接读取进结果」）换 hosted 版——「fetch（缺省）拦截跳转并明确报能力限制；navigate 真跳转」。
其余工具描述逐条核对，凡宣传「直接读取进结果」类能力的一并换 hosted 版。非托管轮定义逐字节不变
（`toOpenAiTools` / anthropic 序列化吃哪套由发起侧按 hosted 选定）；**最终发送给模型的工具定义清单
（mock 收到的 tools 数组）不再含原位读取宣传**是 §5 验收 11 的硬断言。

## 2 运行架构

### 2.1 task-host 模块与状态所有权（B03）

新模块 `src/background/task-host.js`，工厂 `createTaskHost({ chrome, runLoop = runToolLoop, callModelImpl, heartbeatMs, now })`，`service-worker.js` 末尾 `initTaskHost()` 注册 `chrome.runtime.onConnect`（Port 名 `om-task-host`；放在既有监听器注册之后，Node 单测按注册序取监听器的现状不变）。**注册前判运行面能力（S-03）**：`chrome.runtime.onConnect` 不存在（单测桩——test-chat-tab-unit.mjs:33-39 的桩只有 getURL/onInstalled/onMessage/lastError，经 import 链会打到本模块）→ 跳过注册不抛错，先例同 fullpage.js:249-253 的桩容错 `on` helper。

**SW 是托管任务状态的唯一所有者**；视图只是展示与审批输入端。视图侧不再为托管轮维护自有循环状态
（streaming 对象是薄壳，见 §2.6；镜像读自 SW 分键存储）。

- **内存权威**：SW 内 `tasks: Map<taskId, task>`；task = {taskId, convId, answerId, bag, abort, buffer, guard…}。
- **镜像分键**：`chrome.storage.session` 键 `omHostTask:<taskId>`，**不做聚合键**（聚合键并发读-改-写互相覆盖，
  R1 点名 omHostTasks 方案作废）。SW 侧写镜像经本模块 promise 链串行。镜像字段：
  `{taskId, convId, answerId, status, startedAt, seq, finalSeq?, source: {tabId, windowId, pageKey, origin, hostType, targetTabId}, engine:'llm', model, providerId, permMode, pendingApproval?: {approvalId, kind, title}, pausedGuardFlag?: true, mergedAckPending?: true, lastError?}`。
  **状态枚举（B-03/B-05 扩容，v4 缺口）**：`status: 'running'|'awaiting'|'paused'|'finalizing'|'persist-failed'|'ended'|'interrupted'|'superseded'`——**非终态**：running / awaiting / paused / finalizing / persist-failed（finalizing 与 persist-failed 都会推进到某终态或恢复回 running 链，persist-failed 期间 keepalive 维持，§3 B-04）；**终态**：ended / interrupted / superseded。`mergedAckPending` 是**终态附加标记字段**（归并待确认，§3 B-03），不是 status 值。superseded 语义见 §7.3（B-05）。
- **镜像写失败容忍**：SW 内存仍是唯一权威，任务照常执行；后果仅是 SW 被回收后无从对账——此时视图 reopen 查 status 得 not-found，按 §2.2 既有分支渲染为 interrupted，不产生静默丢失。
- **任务身份**：taskId 由视图生成（`th<随机>` 前缀，客户端生成惯例同 `conv:`/`msg:`）；start 携带
  taskId + convId + answerId + model/providerId + permMode + source（视图上报 variant 与 `tabs.query` active tab）
  + messages 历史 + tools 模式参数。**start 按 taskId 幂等**：同 taskId 重发，已注册 → 返回现有状态，不重跑。
- **会话级启动预留与提交协议（B-01，v5 新增）**：v4 只有「start 前回读」，身份字段的完整生命周期
  （预留 → 提交 → 撤销）无协议，双视图与启动失败路径会产生孤儿。闭合四条：
  ①**候选预留**：发送 start 之前，视图把 `answer.meta.hosted = {taskId, status:'candidate'}` 经
  `updateConversation`（`vela-conv:<id>` 锁内读改写，§3 存储契约——**不得经 saveConversations 整记录直写**，
  v4 未指明写入口是 B-02 旁路敞口）写入落盘记录；随后从 storage **回读**确认（三判据照旧：记录存在且
  id === convId；items 含 answerId；`meta.hosted.taskId === 待发送 taskId`）。任一不一致或回读失败 →
  **不得发送 start**，按三态①回落（回落时按撤销协议清候选）。
  ②**受理提交**：收到 start 受理 ack（三态③，非 §3 归并 ack）即受理；视图把 hosted.status 置
  `'accepted'`（同样锁内写）。置写失败不致命——受理权威在 SW 镜像，落盘字段随 §3 归并由 Final 收敛。
  ③**撤销协议（按触发枚举）**：start 被明确拒绝 / Port 未达 / 请求未送达 / 托管前提不满足回落① / 回读
  失败回落 → 视图锁内**清 hosted 候选**（恢复该 answer 无 hosted 字段）；**busy** → 候选作废，同字段槽位
  改写为返回的现有 taskId 再 attach；**受理未知（三态②）禁止撤销**——SW 可能已受理执行，清候选会丢 §3
  归并锚，只能查询 / 对账。
  ④**双视图并发**：候选写在锁内串行 → 第二视图回读判据③不符（taskId 是别人的）→ 视为已有启动预留，
  不重复发 start，转 status / attach；SW 端 taskId 幂等兜底；同 conv 两个不同 taskId 竞发 → 后到者收 busy。
- **每 conv 单 runner**：同 convId 已有非终态任务时 start 拒绝（返回 busy + 现有 taskId），视图转为 attach。
  同 conv 存在**未归并的 `omHostFinal`**（§3）→ start 同样拒绝（reason `final-pending`），视图先走 §3 归并
  再重试——**新 start 不删旧终态**。**豁免（B-05）**：supersede + 新受理在同一 SW 串行事务内完成时
  （§7.3），旧任务的 Final 由 SW 同事务收口，不受 final-pending 拒绝约束——每次新轮新建 answer
  （chat-ui.js:1944-1947），归并锚不同不冲突。
- **启动协议三态（B03，回落旧链只允许在①；N03 收窄保持）**：

  | 态 | 判定 | 处置 |
  |---|---|---|
  | ① 未发送 / 明确未受理 | 启动前判定不通过；或 start 因**托管前提不满足**被明确拒绝（N03：**busy 与 final-pending 不属此态**——busy 走③ attach，final-pending 走 §3 先归并）；或 Port 连接失败、请求未送达；或 B-01 候选回读不通过 | 任务确定不存在 → **整轮回落旧链**（按撤销协议清候选），步骤行注明 |
  | ② 已发送、受理未知 | start 3s 无 ack | 只允许 status 查询 / 重连 / 按 §2.2 对账标 interrupted——**禁止本地执行同一轮**（SW 可能已受理，本地重跑 = 双执行）；**禁止撤销候选**（B-01③） |
  | ③ 已受理 / busy | 收到 ack 或 busy 应答 | attach 已有任务（busy 按返回的现有 taskId 改写候选槽位，B-01③） |
- **新轮路由前置闸（B-06，v5 新增）**：现状继续词表守卫只在视图内存（chat-ui.js:1904-1911 由 trail 推导、
  :2412-2415 CONTINUATION_WORDS、navGuards Map :2406-2408 视图私有），send 门控（:3148-3158）与
  regenerate（:3312-3336）只在 streaming/占用时拦——paused 释放占用（§2.6）后这些门全开，而
  关开关 / 切引擎 / 加知识库 / 宿主变不可托管都会让发起侧走旧链分支，**新指令绕过 SW 接管仲裁**。
  契约：**所有新轮入口**（send、regenerate、划词 / pendingTask 消费、resume）在进入引擎 / mode / 宿主
  判定**之前**，先查 SW 该 conv 有无非终态托管任务（status 查询，视图缓存 ≤200ms）：
  paused → 只允许 SW resume 或 supersede 仲裁（§7.3 路由表），**即使 hostTasks 已关、引擎已切、会话已加
  知识库，仲裁仍在 SW**（任务在 SW 手里，视图单方面落旧链 = 双执行风险）；running / awaiting → busy
  attach；无非终态任务 → 才按 §6 常规分流（开关 / 引擎 / 知识库判定此时才生效）。「继续」到达但 SW 判
  不可续（guard 已丢 / 已终态）→ SW 回明确不可续原因，视图把该消息按普通新轮重新分流并提示用户，
  **不静默重置账本**。
- **终态清理与回收（B-03 TTL 边界收紧）**：视图归并完成后经 **SW 四点自核验**确认（§3 B-03）才删镜像
  与 `omHostFinal:<taskId>`；无认领的**终态**镜像 24h 过期回收；**未确认归并的 omHostFinal 永不因
  TTL 删除**（退出路径只有：核验通过删除 / 用户显式删除会话连带清理 / 步骤 4 策略单列且仍不含未确认项）；
  **未归并的 omHostFinal 不因新 start 删除**（final-pending 拒绝，supersede 同事务豁免除外）。

**占用代维与交接（B03）**：托管期间 SW 以 5s 间隔代写现有占用键 `omOccupancy:<convId>`（协议与
chat-ui.js:473-504 一致，15s 过期判定天然兼容；SW 侧 viewId 用固定值如 `sw-task-host`），
**paused 或终态即删键**（N01：paused 释放占用让用户能发「继续」/新指令，见 §2.6 迁移表；
finalizing / persist-failed 期间占用已随模型轮停止释放，见 §3 B-04）。
**交接不删键**：`hold()` 句柄现有 `release()` 在引用计数归零时**直接删共享键**（occupancy.js:140-153）——
视图把占用让给 SW 走新增的 `relinquish()`——停本地心跳、引用计数
归零但**不删键**，SW 的下一拍心跳原键覆盖（短暂双写窗口以 last-writer-wins 收敛，视图侧不因半拍旧值
误判）。判定兼容照旧：`isOccupied` 对 viewId 相同恒放行自己、对他视图照常判占用——原视图让位后托管
会话照常显示占用条，写操作只读、停止豁免见 §2.6。

### 2.2 保活与对账（B02）

- **保活明确为尽力保障**：存在 running/awaiting/paused/finalizing/persist-failed 任务期间，每 20s
  `chrome.storage.session.get` 心跳重置 SW 30s 空闲计时（MV3 事实：挂起的 fetch 读不重置计时，只有扩展
  API 调用算）。不承诺任务必活。
- **冷启动与重开对账（B02，次序固定）**：①先查 `omHostFinal:<taskId>`——已存在即终态权威，镜像状态
  照它收敛，**禁止降级覆盖已完成终态**（ended 不被改写为 interrupted）；②镜像非终态而内存无此任务
  （SW 曾被回收）→ 镜像置 `interrupted` + 按 §3 写中断快照（stopReason:'interrupted'，注记「后台宿主被
  系统回收，本轮已中断」；事件缓冲随 SW 死亡丢失，快照只含镜像字段）；③**标 interrupted 的唯一条件：
  无镜像 + 无终态快照 + SW 对 status 查询明确返回 not-found**——三者齐备才标，查询无应答（SW 死 /
  重启中）不算 not-found，按「后台恢复中」退避重试；④**中断快照没有正文字段时，视图归并保留原记录
  已有内容**（视图节流写入的部分正文），只追加中断注记——不因快照缺正文清空已渲染内容。
  ⑤**冷启动扫描（B-03）**：SW 每次启动扫 `omHostFinal:*` 键：镜像缺失或指向不存在任务 → 直接走 B-03
  四点核验（浏览器重启清空 session 镜像后，Final 在 storage.local 存活，由此路径收敛）；核验不过
  （视图尚未归并）→ 保留待归并。
- **两类中断主体分立（B02，v4 立项保持；孤儿来源按 B-01 修订）**：①**SW 冷启动残留镜像**（镜像在场且
  非终态、SW 内存无此任务）：SW 对账收敛（上文②），置 interrupted + 写中断快照，走 §3 归并；②**视图侧
  孤儿**（镜像不在场，但落盘记录含 `answer.meta.hosted.taskId`）：视图 status 查询得明确 not-found
  （三条件齐备）→ **视图就地**落「已中断」注记（保留已有内容，同④），不经 SW 快照、不写 omHostFinal，
  并**锁内清 hosted 字段**（恢复普通消息语义，B-01 孤儿处置）。**孤儿来源（v5 修订，v4「窄窗口」表述
  作废）**：候选写入后 SW 受理前崩溃 / 镜像写失败 / 受理后 SW 死亡且镜像丢失——撤销协议（B-01③）已把
  「明确拒绝 / busy / 回落」类候选回收，孤儿只剩 crash 与写失败两类，注定无终态可归并。两条路径的
  判据（有无镜像）与处置主体（SW / 视图）互不混用。
- **托管轮身份持久化**：镜像在 storage.session，整个浏览器会话期存活（SW 回收不清 session 存储）——
  跨 SW 生死识别未结束 answer 的锚 = `mirror.taskId` + `mirror.answerId`。视图打开会话时，对
  `answer.meta.hosted.taskId` 存在且状态非终态的 answer 主动对账（status 查询）。
- **三种连接态区分**：①Port 暂断 ≠ 任务停——视图重连重 attach 即可；②attach 3s 无应答（SW 死/重启中）→
  视图显示「后台恢复中」并指数退避重试，同时按镜像/对账态渲染；③任务不存在（attach 回 not-found）→
  视图按镜像终态处理（interrupted → 渲染已中断；ended → §3 归并）。
- **禁止自动重放**：任何态都不自动重发 prompt、不自动重放已执行工具（点击、提交、文件写入尤其）。
  恢复只到事件重放层（§2.3）；执行层的恢复只有用户显式「继续」（§7.3 S04，仅限 paused 轮）。
- **能力边界表（S-05，v5 新增）**：尽力保障的边界如实申报，实现与文档同源：

  | 边界事件 | 进行中任务 | 已完成未归并结果（omHostFinal） | 中断注记 |
  |---|---|---|---|
  | SW 空闲回收 | 20s 心跳尽力保活；回收即中断（对账②收敛） | 不受影响（storage.local） | 「后台宿主被系统回收」 |
  | 浏览器重启 | 必中断；session 镜像清空，冷启动扫描⑤+ 视图对账兜住 | 不受影响；核验通过后删 | 同上（视图对账路径） |
  | 扩展更新（SW 重启） | 同 SW 回收 | 不受影响 | 同上 |
  | 存储写满 | Final 走降级写 / persist-failed（§3 B-04） | 降级快照（truncated 标记）或 persist-failed 申报 | 「存储空间不足，结果暂存后台」 |

  附：download_file 的 SW 限制措辞修正——受限的是 `URL.createObjectURL`（Blob 构造本身可用）。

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
  settledMessage?, finalSeq, trailSummary?, persistError?}`——**只在 omHostFinal 持久化成功（或降级写
  成功）后发出**（B-04 时序：先落盘后收尾帧；persist-failed 时也发 end 但带 `persistError:true`，
  §3）；视图凭它收尾（含 §3 归并触发）；trail 按脱敏摘要走（B07①，原始工具轨迹不出 SW）。
- 测试：超 500 帧淘汰后首次接入（必须走全量快照路径）、重复 attach、快照期间来新帧、多视图并发
  迟到写（进 §5 单测清单）。

### 2.4 审批协议（B07）

审批不是布尔问答——分支全保留，协议按「展示数据 SW 现算、决策视图回传、副作用 SW 统一执行」重构：

- **SW 生成脱敏展示数据**：gate/approve 产卡时 SW 按 name 从建好的 Map 查得工具对象（N04 同款，
  `BROWSER_TOOLS` 是数组），调其 `approvalText`/`approvalEffect`/`approvalDetail` 现算展示串，广播 payload
  （按 kind 完整字段映射见下）。**原始 args 不出 SW**：type_text 的 `text`、完整模型轨迹、执行绑定
  一律不广播；明细只含目标元素描述与已脱敏页面事实（敏感零回显边界保持在工具函数内，敏感硬拒 block
  在 SW 内短路、不出卡不广播——与现状一致，绝不放宽）。
- **三类出口数据白名单（B07①）**：①Port 事件帧——渲染必需字段（text 增量、tool_call 的
  name / args 摘要（经 summarize 脱敏）/ 状态 / 备注 / rowAction），type_text 的 `text` 原文不出；
  ②终态快照 omHostFinal——content / steps（同①白名单）/ stopReason / error / stoppedNote /
  finalSeq / guardHandoff；③模型上下文——不出 SW，无白名单问题。凡出 SW 的展示轨迹先过工具自带
  脱敏函数；v2 `end` 帧的 `trail` **改为脱敏摘要** `{stepsCount, toolsUsed[], attachmentsStripped}`
  （原始工具轨迹不出 SW）——与「禁完整模型轨迹出 SW」不再冲突。
- **红线 reason 类别化与全出口零回显（B-07，v5 重写，取代 v4「reason 传输契约」条）**：
  现状依据——`cardText`（perm/runtime.js:502-527）只对 type_text 的**标题**脱敏（:515-517），
  **reason 是原样拼接**（:526-527 `${redLine.reason}${tail}`）；第 2 类 reason 内嵌命中词
  （redline.js:457-459「点击目标写着「${word}」」）；typeFacts 把输入文本放进 cues
  （browser-tools.js:442-444）——**输入恰为危险词时整句回显**，经 Port / 审批卡 / 镜像 / attach /
  事件 / omHostFinal 六处出口泄漏。闭合契约：红线 reason **按红线类别生成安全文案**（SW 产卡处
  cardText 下游做类别化替换，或上游产出安全 reason——实现取其一，**出口断言钉死**）：
  第 1 类（敏感页面）→ 类别句照旧（页面类原因不含输入内容）；第 2 类（目标文字危险）→ 固定句
  「输入内容命中敏感操作规则，已拦下待确认」，**不含输入片段与命中词**；第 3 类（本机/内网地址）→
  地址类原因照旧（地址不是输入内容，展示受 §2.4 既有明细口径管）。**断言口径：六出口
  （Port 帧 / 审批卡 DOM / 镜像 / attach 快照 / 事件流 / omHostFinal）均不出现 type_text 输入片段
  与第 2 类命中词**（§5 验收 14）；敏感硬拒绝零回显不变（block 短路不出卡）。
- **按 kind 完整字段映射（B-11，v5 新增）**：v4 payload 字段表只列不 pin，卡面能力与字段供给脱节。
  逐 kind 钉死必带/可选：
  - `ask`：`{approvalId, taskId, kind, toolName, title, effect?, detailLines[], site?, sitePrivate?, targetText?, rememberable:true, siteAllowed: !!(site && !sitePrivate)}`——视图按 `rememberable` 画「本对话不再询问」、按 `siteAllowed` 画网站行与「在本网站总是允许」（本机/内网无此项，照现约定）；
  - `redline`：`{approvalId, taskId, kind:'redline', toolName, title, reason(类别化安全文案), targetDisplay?, site?, url?(第 3 类地址), }`——只有允许一次/拒绝，无 remember 位；
  - `forceConfirm` / `navConfirm`：`{approvalId, taskId, kind, toolName, title, effect?, requestedUrl(归一化展示串)}`——两钮卡无勾选（chat-ui.js:2627/:2636 卡面先例）；
  - `gate-failed`：`{approvalId, taskId, kind:'ask', toolName, title, detailLines[], note:'权限检查没有完成，这次按最谨慎的方式问你。'}`（固定文案，对齐 chat-ui.js:2491）。
  视图渲染以 payload 能力位为准，不按 kind 猜按钮集。
- **分支保全**：ask 普通卡（含「本对话不再询问」勾选与网站行按钮组）、redline 红线卡（只有允许一次/拒绝，
  kind 驱动、永不记 remember）、forceConfirm、navConfirm 全在 kind 枚举内；block 不出卡（SW 内直接跳过该步）。
- **原子认领与非法应答（B-11 修订）**：每次审批唯一 approvalId；视图 `decide {approvalId, taskId, outcome, remember?}` →
  SW 校验该 approvalId 仍待答 → 先到先答结算；迟到/重复 decide 回 `approval-gone`，视图静默撤卡。
  **`approval-invalid`（非法 outcome×remember 组合）不消费待审批请求**：请求保持 awaiting，同/他视图
  可立即重答；视图收到 invalid 后按 payload 能力位重画（收敛到合法按钮集）。撤卡指示只有 approval-gone。
- **outcome×remember 真值表（B-11，v5 新增；B07④ 收窄保持）**：非法组合 = `approval-invalid`。

  | kind | outcome | remember=true | remember=false/缺省 |
  |---|---|---|---|
  | ask | allow | 执行 + 记会话级免审（见下） | 执行一次 |
  | ask | allowSite | 执行 + setSiteRule('allow') + 记会话级免审（对齐旧链两允许钮都消费勾选，chat-ui.js:2572-2585 `if (ok && box.checked)`） | 执行 + setSiteRule('allow') |
  | ask | deny | **拒绝；remember 不生效**（旧链 done 仅 ok 记，deny 从不记） | 拒绝一次 |
  | redline / forceConfirm / navConfirm | 只 allow / deny（remember 位不存在，传了即 invalid） | — | 执行 / 拒绝 |

  **会话级免审生命周期（修正 v4「task.allow 随任务终态清除」）**：SW 持 `convAllows: Map<convId, Set<toolName>>`
  ——「本对话不再询问」是对话级跨轮语义（旧链 toolAllow 即 convId→Set，chat-ui.js:2402/:2405 视图内存），
  托管对应物存 SW：跨轮存活、conv 删除时惰性清理、**SW 冷启动丢失 → 回落「问一次」**（丢失方向是变严
  不是变松，如实申报，§2.2 能力边界表）。本轮内 task.allow 同义沿用。
- **审批无超时**：任务保持 awaiting（在 20s 心跳保活范围内），任一 attach 视图可作答，任一视图 stop 即按 stopped 终态收口；不做自动超时或自动拒绝。
- **副作用统一 SW 执行**：allowRemember / allowSite+remember → SW 写 `convAllows`（上文生命周期）；
  allowSite → SW 调 `setSiteRule(site,'allow')` + `touchSiteRule`（失败只放行本次，文案同现约定）；本机/内网
  `sitePrivate` 判定照旧在 gate（decide.js），payload 照带。视图侧不再为托管轮直写授权。
- **attach 全量状态含当前待审批请求**：重连视图立刻重画卡，不丢审批。
- **bypass 撤销自停 + 首执前复查（B07②）**：SW 监听 `chrome.storage.session.onChanged`，
  `omBypass:<convId>` 被删 → abort 对应托管任务（等价于视图里「切回每步审批即停本轮」语义，
  chat-ui.js:5305-5329；不依赖原视图存活）；受理 start 之后、**首次执行之前**复查 bypass 档
  （对齐 chat-ui.js:2091-2096 启动前二次读取——视图发送后档位可能已变）；撤销只中止以该权限启动的任务。
- **视图渲染（N04 保持）**：本地工具对象**按 name 构建 Map 查取**（tool-loop.js:126
  同款模式；`BROWSER_TOOLS` 是导出**数组** browser-tools.js:1018，不是可索引对象；SW 侧与视图侧
  同款建 Map；函数不跨 Port），复用既有 askToolApproval/askRedlineApproval 卡渲染；托管卡不写本地
  toolAllow/navGuards（SW 持有）。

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
- **焦点失效与绑定复核移 SW（B06；B-10 v5 修订结算时序）**：托管轮审批期间 SW **逐任务**挂焦点监听——
  **`tabs.onActivated` 与 `windows.onFocusChanged` 都挂**：现行语义就是双监听（chat-ui.js:2438-2451
  armFocusWatch 两个都加，browser-tools.js:164-172 reviewNavBind 对 focusedAway 直接拒绝），且
  **窗口切换不触发任何 tab 事件**——只挂 tab 事件会漏「用户切到另一个窗口」这一最常见的失焦；
  v3 只写 tabs.onActivated/tabs.onUpdated 是缺口，作废。任一焦点变化（tab 激活切走、窗口焦点
  切走）或 `tabs.onUpdated` 导航离开 → 该任务待审批 bind.focusedAway = true。**结算时序（B-10）**：
  审批结算（decide 处理完毕，allow/deny 均算）**只解除该任务的监听，不清失焦标记**——现状即如此
  （chat-ui.js:2581 结算处 disarmFocusWatch 只拆监听；focusedAway 不清），且必须如此：`approve()` 先于
  `tool.run` 返回（tool-loop.js:249 → :273），run 内复核（reviewNavBind 拒 focusedAway）依赖标记存活；
  v4「结算解除监听与标记」若实现会放掉 run 复核，作废。标记对本次 decision **不可逆**：allow 后 run
  复核照样读到失焦 → 拒导航（与旧链语义一致）；标记在复核消费后或本次调用废弃（deny / 步骤取消）才清。
  复核读 SW 侧权威；**执行绑定不出 SW**（v4「Port 传出的 bind 是只读展示副本、单向不回传」措辞与
  §2.4「原始 args 不出 SW」自相矛盾，作废——Port 只有专用展示字段，见 §2.4 字段映射；bind 对象本体
  留 SW，复核全在 SW 内做）。非托管路径的焦点监听与原绑定复核（chat-ui.js:2438-2451）**原样保留**。
- **click_element 执行前身份复核（B-09，v5 新增）**：现状依据——交互快照注入**清全文档旧编号后全量
  重编号**（injected.js:368 清 `[data-om-ref^="omx-"]`、:385 重编号），元素 token 存共享 isolated-world
  WeakMap（:375-388）；`clickByRef` 仅按当前编号查找（:531-533），无身份核验；click run 只传 ref
  （browser-tools.js:1455）。并发下 A 等审批期间 B（他任务/他视图）重排页面并再次快照 → 编号重排，
  A 获批后按编号会打到**另一个元素**。type_text 已有三重复核先例：decision.target 携带
  bind `{tabId, docId, gen, elemToken}`，run 时 tabs.get + 重取快照按 gen/docId/elemToken 比对
  （browser-tools.js:1570-1585），expect{token, ref}（:1600）。闭合：**click_element 审批通过时 SW 记录
  目标元素身份 bind（同源 gen / refIdentity.elemToken 机制），run 执行前同款三重复核**；不符（快照
  重编号 / 元素移除）→ **拒绝执行**：该步报错，固定文案「页面已变化，原目标不存在，请重新快照并
  重新审批」；重新快照产生新编号 → **重新走审批**，旧批准不自动沿用。**不引入任务隔离引用映射**
  （快照 DOM 共享、无法无害隔离——B 阵营否决 v3 隔离方向；身份复核是等价闭合），此裁定显式申报。
- **保留不动**：导航确认卡本身、目标身份核验、重试账本、跨域阻断。guardNewTabs 护栏内部现状已是
  **调用级闭包 + finally 拆监听**（S06 修正 v2「模块级全局需实例化」的误判）——**不做实例化重构**。
- **同源 tab 并发互斥（S06/B-08，v5 勘误版）**：guardNewTabs 的 onCreated 过滤**只有 openerTabId
  维度**（browser-tools.js:681 `tab.openerTabId !== sourceTabId || tab.id === sourceTabId` 即返回），
  处置在 onCreated（:682-691 block 即关）与 finish（:714-740 capture 读正文后处置），监听自拆在
  finally（:739-742）——**没有任务维度**：同 sourceTabId 两个任务并发（A capture、B block）时两个守卫
  收到同批 onCreated，**B 的 block 会关掉 A 正在读取的标签页**。**入口勘误（B-08，v4 三处写错一处）**：
  护栏调用点是三处——click_element（browser-tools.js:1443，click 捕获）、**type_text submit 捕获
  （:1606-1608；v4 误记 :1607 为 extract 配方，作废）**、extract_click_collect 配方（:1770）。
  所有权键 = guardNewTabs 实际收到的 sourceTabId（click/tab、type_text/bind.tabId、配方/tab 各自带入）。
  闭合：task-host 持 **per-sourceTabId 守卫所有权表**（`Map<sourceTabId, taskId>`）：同一来源标签页同时
  至多一个活跃护栏窗口；第二个任务的点击/提交/配方步骤在该表上**排队等待**（同源串行——互斥的等价
  实现，不并行）。**取用与释放时序（B-08）**：安装护栏**之前**取所有权（排队），释放 = `finish()` 完成
  **且**护栏监听拆除之后；**释放不依赖工具自身收尾**——配方循环收尾的 `guard?.finish()`（:1885）是
  顺序代码、**非 finally 包裹**，循环内抛错即漏调（现状缺陷，如实申报）：所有权释放由 task-host 的
  per-step try/finally 兜底（步骤异常 / stop / 任务终态一律走释放路径）。**出队规则（B-08）**：finish
  完成 / 步骤异常 / stop / 任务终态 → 释放并放行队首；排队中的步骤可被 stop 取消（移出队列 + 该步报
  stopped）。护栏闭包自身不改（调用级闭包天然独立），SW 只在宿主层按所有权路由与排队；旧链（非托管）
  不经过此表，行为不变。断言：capture/capture 并发互不干扰、capture/block 并发 B 不关 A 的目标、
  配方中途异常后所有权释放且后续同源步骤可入队（§5 单测清单）。
- **hosted 能力单一配置源（S-01，v5 新增）**：托管能力开关必须同时驱动**四个面向模型的出口**，漏一处
  即宣传了做不到的能力：①系统提示 `buildToolsSystemPrompt({hosted})`；②工具定义 `buildHostedToolDefs`
  （§1 契约）；③审批明细——`approvalDetail` 的 linkLines 把「链接目标……直接读取进结果」写给用户看
  （browser-tools.js:536），hosted 轮该行换能力限制句；④工具结果提示——`SHOT_HINT_TEXT`
  （browser-tools.js:627-628 注入工具结果、viewport.js:135-136 导出）建议模型用截图工具，hosted 轮
  （capture_viewport 不在 HOSTED_TOOLS）改为「截图在本任务不可用；确需画面请用 open_tab + 读取」。
  四出口一致性进 §5 单测（同一 hosted 布尔驱动，逐出口断言文案不含被排除工具的能力宣传）。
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
- **paused 权限迁移表（N01，保持）**：paused 即**释放占用**（paused 无人在跑，模型轮已停）：

  | 维度 | running / awaiting | paused | 终态 |
  |---|---|---|---|
  | SW 占用（omOccupancy:<convId>） | 持有（写禁用生效） | **释放** | 释放 |
  | 视图输入框 | 禁用（占用只读） | **可用** | 可用 |
  | R.send 语义 | 「停止」（豁免占用禁用，上文 B07③） | **发送**（发「继续」或全新指令） | 发送 |
  | SW keepalive 心跳 | 保 | 保（持 guard 与完整历史，§7.3） | 停 |
  | 流式门控 | stopLlmTurn → stop op | 正常 send 路径（§7.3 supersede / resume） | 正常 |

  §2.1「占用代维」的删键时机同步为「**paused 或终态**即删键」。resume 与全新指令并发到达 SW：
  按 §7.3 串行事务**原子仲裁**——先收 resume（`start{resume:taskId}`，S05 优先于 busy 判定）则后续
  新指令按 busy 拒（返回现有 taskId，attach 语义）；先收新指令则旧 paused 置 superseded 终态（guard
  随任务废弃）再开新任务——两请求**不双受理**。
- **pagehide 托管早退**：chat-ui.js:5455-5473 头部加 `if (streaming?.kind === 'hosted') return;`
  ——托管轮不取消不落「已中断」（SW 继续跑、终态走 §3）。两条非托管 pagehide 路径（agent / llm）
  语义与断言原样保留（S01）。
- attach 的视图侧：接回时以 attach 应答重建渲染状态（复用 render.js 归一化重放），挂独立迷你
  persist 闭包 + 节流渲染；收到 `end` 帧后按 §3 归并并清薄壳。

## 3 无人值守终态落盘（B04，步骤 1 内）

「卡发起 → 同 tab 跳转 → 视图销毁 → SW 完成 → 无人重连」是正常路径，终态必须落盘。SW **不直写
conversations**（流式持久化红线不动，视图仍是 conversations 唯一写者），经独立持久键 + 视图幂等归并达成：

- **存储层写一致性契约（B-02，v5 新增，本轮实现范围含存储层修复）**：现状依据——`saveConversations`
  逐条直写**无锁**（conversations.js:240-284；:246 差集 removeIds、:275-281 删除块），`updateConversation`
  走 `vela-conv:<id>` 名字锁（:289-308）；两条非托管 persistStopped **整记录直写**（chat-ui.js:2070 LLM、
  :2870 agent）不经锁；「先检查后写」分散两次调用等于没检查。v4 的三道写保护只罩住归并一条路，凡
  绕行的写都能洗掉托管身份或已归并终态。契约四条：
  ①**全路径统一锁**：凡写 conv 记录——saveConversations 逐条直写、updateConversation、
  retryUnsavedSaves 重放、两条 persistStopped 直写、候选/撤销/归并写（B-01）——一律经同一把
  `vela-conv:<id>` 名字锁，**检查与写在同一临界区内**。
  ②**存储真值归并**：临界区内先 get 存储现值，按字段合并：answer 带 `meta.hosted` 身份的，写入值
  缺该身份 → 保留存储身份（双视图旧副本不除身份）；`finalAppliedSeq` 在场时，写入值的
  finalAppliedSeq 缺失或更小 → 保留存储的 content/steps（只合并注记类字段），写入值 ≥ → 覆盖。
  无 hosted / finalAppliedSeq 的普通 answer 行为不变（内存副本覆盖，流式持久化模型不动）。
  ③**陈旧列表失去隐式删除权**：saveConversations 的差集删除在锁内对每个待删 id 读存储现值：记录含
  托管身份或已归并终态（保护字段）→ **跳过删除**（留待显式路径）；**显式删除**（用户在会话列表删）
  不受③限，但删除含非终态托管任务的会话必须先经 SW abort（显式授权优先）。
  ④**兼容路径列明**：regenerate、非托管 pagehide 直写、候选/撤销/归并写全部改走①②；正常单视图
  流式路径读写序不变（锁按 id 分键，跨会话无争用，不引入全局串行）。
- **终态快照**：任务终态时 SW 写 `chrome.storage.local` 键 `omHostFinal:<taskId>`：
  `{taskId, convId, answerId, finalSeq, finishedAt, stopReason, error?, stoppedNote?, content(最终全文),
  steps(终态步列表，含备注/rowAction), truncated?, guardHandoff?}`（trail 附件剥离照现约定：trail 只在
  消息流内，快照带剥离说明字段；`truncated` 见 B-04 降级写；**guardHandoff 只出现在终态快照**——
  ended / interrupted / superseded，paused 不写 omHostFinal、无此字段（B-05，§7.3））。
- **finalizing 生命周期与写失败恢复（B-04，v5 新增）**：模型轮到终态后：
  ①时序固定——镜像置 `finalizing` → **先写 omHostFinal**（失败重试 ×3，指数退避 1s/2s/4s）→ 成功 →
  发 `end` 帧 → 镜像置终态 → 释放占用（终态删键）。**end 帧不早于 Final 持久化成功**（§2.3）——
  视图收到 end 即可信任归并锚已在场。
  ②**persist-failed**：重试耗尽 → 镜像置 `persist-failed`（非终态，keepalive 心跳维持，任务对象与终态
  结果留 SW 内存）→ end 帧照发带 `persistError:true` → 视图渲染「结果暂存后台，尚未落盘」步骤注记；
  恢复路径：每拍重试写 Final（成功 → 转 finalizing 正常链收口）或任一视图 status 查询触发重试。
  SW 若在此期间被回收 → 结果丢失，边界如实入 §2.2 能力边界表（「存储写满」行）。
  ③**容量预检与降级写**：写 Final 前调 `getStorageUsage`（capacity.js:52，已用/配额/占比）——10MB 配额、
  manifest 无 unlimitedStorage（conversations.js:90-95 已载双份放不下）；余量不足 → **降级写**：Final 只含
  content（截至预检余量内）+ `truncated:true` + steps 摘要；再放不下 → persist-failed。
  ④**归并空间不足**：视图归并写失败（配额）→ **不删 omHostFinal、不发 ack**，提示「存储空间不足」；
  final-pending 拒绝应答带 `hint:'storage-full'`（提示清理空间后重试）；容量恢复后下一次归并触发
  （重开会话 / B-03 扫描）自然收敛。
  故障注入断言见 §5 验收 17。
- **幂等归并与写保护（B04，受 B-02 契约约束）**：任一视图（三视图通用，打开会话渲染前 + attach 时）对
  `answer.meta.hosted.taskId` 查 omHostFinal：`answer.meta.hosted.finalAppliedSeq !== snapshot.finalSeq`
  → 应用（content/steps 覆盖 + 追加停止/完成注记 + 写 `finalAppliedSeq`）→ 经视图侧
  `updateConversation`（锁内读改写，B-02①）持久化 → **回读核验**目标 answer 确含归并（finalAppliedSeq
  一致）才 ack 删除 SW 侧键（ACK 不作确认依据，SW 另行核验，见下条）。再次归并因 seq 相等跳过（幂等）。
  写保护照旧三道（帧内检查 taskId/answerId/序号、已归并终态拒普通帧覆盖、ack 后置核验）——且**全部
  经 B-02①② 落地**：v4「检查在写入回调内」的表述升级为「检查与写同一锁临界区」。
- **SW 归并自核验与触发（B-03，v5 新增，取代 v4「等序与 ACK 丢失恢复」的被动等待）**：
  v4 的 `merged-ack-pending` 无触发事件、不在状态枚举、与 24h 回收边界冲突。闭合：
  ①**SW 不信 ACK 消息，自核验**——四点核验：SW 从 storage.local 读 conv 记录（经 recordKey 归一，
  conversations.js:26-30），验（a）记录存在且 id 匹配；（b）items 含 answerId；（c）
  `answer.meta.hosted.taskId === 快照 taskId`；（d）`finalAppliedSeq === snapshot.finalSeq`。四点全过 →
  归并确认 → 删 `omHostFinal:<taskId>` + 清镜像（含 mergedAckPending）。任何一点不过 → 保留 Final，
  视为未确认。
  ②**触发事件穷举**：收到 ack op（快速路径，仍走①核验）；任一视图对该 conv 的 attach / status /
  归并查询；SW 冷启动扫描（§2.2⑤）；周期扫描（复用 20s 心跳，每 20 拍扫一次 omHostFinal 键，低成本
  兜底）。
  ③**TTL 边界（§2.1 收紧同步）**：已确认归并的镜像与终态镜像 24h 回收；**未确认归并的 omHostFinal
  永不 TTL 删除**；mergedAckPending 置位于核验未过而 ACK 已达 / 归并写成功但核验未跑，清位于核验通过。
  ④**浏览器重启**：session 镜像清空、omHostFinal 在 local 存活 → 冷启动扫描直接走①核验；核验不过
  （视图未归并）→ 保留，等任一视图打开会话触发归并。
  断言：模拟 ACK 丢失 → 第二视图打开 → 归并 → SW 核验通过删键、无重复应用（§5 单测）。
- **迟到写防护**：死亡视图的 writeChain 遗留写只含 ≤ finalSeq 的内容且 stopped 兜底仍在
  （c71af7b 机制：convRecordKey 直写 + stopped 真值回填；该直写路径经 B-02① 纳入统一锁）；
  归并后所有活视图看到同一事件集，后续旧写被写保护收敛（B-02② 的 finalAppliedSeq 比较规则）；
  **新 start 不删未归并 omHostFinal**（§2.1 final-pending 拒绝，supersede 同事务豁免除外）。
- **recordKey 归一**：所有会话键读取经 `conversations.js` 的 recordKey（26-30），
  杜绝 `conv:conv:<id>` 双前缀（c71af7b 的教训写进实现检查单）。
- 无视图认领时快照在 storage.local 长存（可直达「不重开卡也能找到最终结果」的验收），过期回收边界见
  B-03③，步骤 4 再议细化策略。

## 4 接回规则（B05）

「最近活跃托管会话优先」作废，收窄为来源锚定：

- **三宿主定位表（B05，R4 确认闭合，保持：来源 = 接回锚，执行目标 = 工具可读页，两列必须分开定义）**：
  独立聊天页的「本 tab」是 chrome-extension:// 页面——**不可读**（browser-tools.js:28 readable 白名单只认
  http/https/file），拿来当执行目标工具必然打空。SW 以 Port 连接的 `port.sender.tab` 权威确认来源（先例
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
- **Port 接入身份校验（S-02，v5 新增）**：`om-task-host` 的**全部 op**（start / resume / attach / status /
  decide / stop / ack）先校验 sender 再分发：①`port.sender` 存在且 `sender.id === chrome.runtime.id`
  （扩展页来源）；②宿主类型与 op 预期匹配（start 需三宿主之一——按 §4 定位表解析；decide / stop 需
  对应任务存在且该宿主已 attach；resume / status 同理）。校验失败 → 统一拒绝应答
  `{ok:false, code:'sender-mismatch'}`，不部分放行（fullpage.js:129-155 是解析先例而非校验先例，
  校验为本设计新增，不照抄其宽松分支）。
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
   随后重开会话归并，answer.content 全文 + `finalAppliedSeq` 一致；**S-04 增强：断言 Final.stopReason
   与守卫结算结果一致**（nav-guard settle 终值 completed/returned 与 stopReason 对应；
   nav-guard.js:590-613——非 'end' 的 stopReason 下 settle 返回 null，守卫随实例消亡，托管轮 guard
   挂 SW 任务对象，消亡等价任务终态）；
9. 审批链路保全：点 `#qbtn` 前的红线卡弹出——**第 1 类敏感页面**（密码浮层在场），断言 reason 含
   「密码输入框」（与 verify-card-nav-guard.mjs:400-409 CN2 同口径）、允许一次后执行；
10. **开关关侧对照**（同一夹具）：跳转后 pagehide 落「已中断」+ answer.stopped + 无 `omHostTask:*` 镜像；
11. **B01 工具描述断言**：截获 mock 收到的最终工具定义清单（tools 数组），断言 click_element 与
    on_same_tab 的 description **不含**「直接读取进结果」类原位读取宣传（hosted 版替换生效；
    开关关侧对照组不含此断言、原文不变）；
12. **B-01 身份回读断言**：模拟写失败（假 storage 故障 / 回读不一致）→ start 不发出：无
    `omHostTask:*` 镜像、无托管执行、视图按三态①回落旧链、**候选已清**（hosted 字段不在），步骤行注明；
13. **N01 paused 断言**：max_steps 暂停后 SW 占用键删除、输入框可用、**storage 无 omHostFinal**
    （B-05：paused 不写 Final）；并发注入 resume 与全新指令（同 conv）→ SW 只受理其一
    （另一按 busy / superseded 语义应答），不出现双任务；
14. **B-07 六出口零回显断言**：夹具场景 = type_text 的输入文本**恰为危险词**（触发第 2 类红线）→
    断言 Port 事件帧、审批卡 DOM、`omHostTask:*` 镜像、attach 快照应答、事件流重放、omHostFinal
    **六处均不出现**该输入片段与命中词，红线卡 reason 为固定类别句；验收 9 的密码页类断言（第 1 类
    类别句）并存不冲突；
15. **B-09 身份复核断言**：任务 A 对目标等审批 → 测试注入 B 对同页重排元素并再次快照（编号重排）→
    A 获批 → 执行步骤拒「页面已变化」（固定文案）→ 重新快照 + 重新审批 → 可执行；
16. **B-01/B-02 存储层断言**：①陈旧视图整记录写回（retryUnsavedSaves 重放 / saveConversations 直写）
    不清 hosted 身份、不覆盖 finalAppliedSeq 在场的 content/steps（B-02②）；②陈旧列表差集删除不删
    受保护记录（B-02③）；③双视图并发 start 同 conv → 后到 busy（B-01④）；④start 被拒 / 回落后候选
    已清（B-01③，与验收 12 呼应）；
17. **B-03/B-04 故障注入断言**：①终态时假 storage 拒写 → 重试 ×3 → persist-failed + end 带
    persistError，keepalive 维持，恢复写成功后转终态（B-04）；②容量预检触发降级写（truncated 标记）
    （B-04③）；③视图归并配额失败 → omHostFinal 保留、无 ack、final-pending 拒绝带
    `hint:'storage-full'`（B-04④）；④ACK 丢失 → 四点核验经触发事件收敛删键、无重复应用（B-03）；
    ⑤未确认 Final 不被 TTL 删除（时钟前拨断言）（B-03③）；
18. **B-05/B-06 前置闸断言**：①paused 态全量 storage 扫描无 omHostFinal（同 13①）；②supersede 后旧
    任务有 superseded 终态快照（guard 废弃注记）且新任务受理（同事务）；③**paused 后关掉 hostTasks
    开关 / 切引擎 / 加知识库，注入全新指令 → 仍走 SW supersede 仲裁，不落旧链执行**（B-06）；
    ④回落旧链后发「继续」→ SW 明确不可续应答，视图按新轮重新分流，账本无静默重置。

**单测清单**（test-task-host-unit.mjs，登记 offline 组）：task-host 工厂 ops（start 幂等/busy/
attach 全量快照与缺口重取/decide 先到先答+迟到 gone/**invalid 不消费待审批可重答**/stop）、缓冲 >500 帧
补发、快照期间来新帧、冷启动对账收敛 interrupted、**冷启动扫描收敛孤 Final（B-03④）**、终态快照字段、
占用代维写删与交接不删键、bag.nav 三处放行判定（runHostOf 纯逻辑）、buildToolsSystemPrompt 两种模式
文案、启动前判定整轮回落、多任务并发镜像分键不互覆。**六类边界断言（S07）**：镜像写失败收敛（§2.1
容忍路径）、终态写成功后 SW 死亡（对账不降级覆盖，§2.2①）、归并 ACK 后旧帧迟写不覆盖（写保护 +
B-02②）、启动期间撤销 bypass 自停（§2.4 首执前复查）、同 tab 多任务显式选择（§4②）、超 500 帧首次
接入走全量快照（§2.3）。
**v4 单测（保持）**：身份回读三判据（缺记录 / 缺 answer / taskId 不符 → 拒发 start）、第二条保存路径
写保护（B-02② 落地）、等序重 ACK 与恢复链（B-03①）、outcome 按 kind 收窄（B-11 真值表落地）、红线
payload 含脱敏 reason 且原文零出现（B-07）、三宿主定位（B05）、焦点双监听失效标记（tab + 窗口切走都标
focusedAway，**结算只拆监听**）（B-10）、同源 tab 守卫互斥（S06）、paused 迁移（释放占用、原子仲裁不双
受理）（N01）。
**v5 新增单测**：存储锁内真值归并（陈旧副本不除身份 / finalAppliedSeq 比较规则逐格）、差集删除保护
（陈旧列表不删受保护记录）、两条 persistStopped 直写经锁、SW 四点核验与触发事件穷举、finalizing 重试
退避与 persist-failed 转移、容量降级写、supersede 串行事务与 final-pending 豁免、**新轮路由前置闸逐行**
（开关关 / 引擎切 / 加知识库仍仲裁）、**resume 幂等**（同 resumeToken 不重复追加继续消息）与
**追问路由表逐行**（§7.3）、守卫所有权三入口（click / type_text submit / 配方）与配方中途异常后所有权
释放、出队规则（stop / 异常 / 终态）、click 身份复核拒绝与重新审批、outcome×remember 真值表逐格钉死、
按 kind 字段映射 presence/absence 断言、焦点标记 allow 后复核仍拒 / deny 后可清、**S-01 四出口能力
一致性**（同一 hosted 布尔驱动，逐出口无被排除工具宣传）、**S-03 桩容错**（无 runtime.onConnect 的
chrome 桩下 initTaskHost 不抛错）、S-02 sender 校验（缺 sender / id 不符 / 宿主与 op 不匹配 → 统一拒绝）。

## 6 断言矩阵（S01）

每轮启动固定运行模式：发送时刻读一次开关 + 引擎，轮内不重读（切换只影响下一轮）；
**例外：B-06 前置闸在每次新轮入口现查 SW 非终态托管任务（缓存 ≤200ms），该查询不属「模式」判定，
属会话仲裁**。

| 场景 | 期望 |
|---|---|
| hostTasks 缺失 / false / 非法值 | 旧链（现有全部断言不动）——**例外：该 conv 有 paused 非终态托管任务时仍先经 SW 仲裁（B-06）** |
| 开 + LLM 问答 | 旧链 |
| 开 + agent 引擎 | 旧链 |
| 开 + tools 模式 | 托管 |
| 任务执行中切开关 | 所有权不变：已托管轮在 SW 跑完；下一轮按新值 |
| 启动协议三态（§2.1，B03） | ①未发送 / 明确未受理 → 回落旧链并清候选；②已发未决 → 查询 / 重连 / 必要时标 interrupted，**禁止本地执行、禁止撤候选**；③受理 / busy → attach |
| start 前身份回读失败（B-01） | 不发送 start，按①回落旧链、清候选并注明 |
| 存储层保护（B-02） | 陈旧副本 / 差集删除 / 直写路径均不破坏 hosted 身份与已归并终态 |
| paused 态占用与发送（N01） | SW 释放占用键，输入可用，R.send = 发送；resume 与新指令原子仲裁不双受理 |
| 终态后追问（B-12） | 按普通新轮分流：开+tools+前提满足 → 新托管轮；否则旧链（无「固定本地」特例） |
| 托管 pagehide | 早退不中断（新增断言） |
| 非托管 pagehide | 既有两条断言（agent 落盘中断 / llm persistStopped）原样保留 |
| 旧链卡导航拒绝 | 既有断言原样保留；新增托管放行断言并存（verify-card-nav-guard §6） |

严格判定：`settings.chat?.hostTasks === true` 才托管。

## 7 分步计划（修订）

### 7.1 步骤 1（本轮范围，按编排裁定）

任务身份与来源记录（§2.1）｜**会话级启动预留与提交协议（B-01）**｜每任务宿主状态与三处放行接线 +
分模式提示（§2.5，登记项）｜SW 唯一所有权：分键镜像 + 幂等 start + 每 conv 单 runner + 占用代维（§2.1）｜
**新轮路由前置闸（B-06）**｜兼容工具面（§1 矩阵 ✅ 子集 + 启动前判定整轮回落 + src/llm/store.js 静态
导入 + 同页链接拦截降级）｜审批 port 协议（§2.4：字段映射 + 真值表 + 类别化 reason + 身份复核）｜
全量快照协议（§2.3）｜**click_element 执行前身份复核（B-09）**｜**守卫所有权（B-08 勘误版）**｜
保活尽力 + 冷启动对账 + 两类中断主体 + **冷启动扫描** + 不重放（§2.2）｜
**存储层写一致性契约（B-02：conversations.js 统一锁 + 真值归并 + 差集删除保护；chat-ui 两条
persistStopped 直写改走锁）**｜终态快照与幂等归并 + **SW 四点自核验（B-03）** +
**finalizing/persist-failed 与容量降级（B-04）**（§3）｜视图薄壳 + pagehide 早退 + 停止可达性 +
paused 权限迁移（§2.6）｜真实跳转夹具与 §6 验收（§5，含验收 14–18）｜单测与登记（§5 清单）。

**工作量评估（owner 裁决同步更新）**：步骤 1 较 v4 估计的新增主要单项，按影响面排序——
①存储层写一致性（conversations.js 全路径锁 + 真值归并改造 + 三条旁路直写迁移）——最大单项，
触面广（所有会话写路径回归）；②SW 归并自核验 + 触发事件 + TTL 边界（§3 B-03）；③finalizing
生命周期 + 容量降级（§3 B-04）；④click 身份复核 + 守卫所有权（§2.5 B-09/B-08）；⑤路由前置闸
（三视图 send/regenerate/消费入口改判定次序，§2.1 B-06）。以上全部纳入步骤 1 验收，
不另立步骤。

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

**paused/superseded 与 Final 的分立（B-05，v5 重写，取代 v4 的 guardHandoff 混写）**：
**paused 是非终态**——只写：镜像（status:'paused' + pausedGuardFlag）+ SW 内存（guard 实例 + 完整历史）
+ **专用 paused 事件帧**（视图渲染「已暂停」步骤行）；**不写 omHostFinal、无 guardHandoff 字段**
（v4「paused 写 omHostFinal.guardHandoff」作废；guardHandoff 只出现在终态快照：ended / interrupted /
superseded，superseded 的快照带「守卫账本已废弃」说明）。
**superseded 是终态枚举成员**（§2.1 状态表）：显式结束暂停轮（同 conv 全新指令 / 用户停止）→ 置
superseded + 写自己的 omHostFinal（stopReason:'superseded'）→ 走 §3 归并（有视图）或留键待归并（无视图）。
**supersede + 新受理同事务**：SW 在每 conv 单 runner 的串行临界区内一次完成「旧 paused 置 superseded +
写其 Final + 新任务受理注册」——同事务豁免 final-pending 拒绝（final-pending 只拦「新 start 撞独立未归并
Final」；同事务内旧终态由 SW 自己收口，且新轮新建 answer（chat-ui.js:1944-1947）归并锚不冲突）。
继承清单：禁试 URL / 重试计数 / 新标签额度 / **detour.count** 四本账不重置（owner 裁决：继续 = 同一任务
延续）。SW 回收致 guard 丢失 → 对账置 interrupted + 注记「后台账本已丢失，继续将按新守卫执行」（不静默
重置）。接回/继续不重置任何账本。resume 与全新指令并发的**原子仲裁见 §2.6 paused 权限迁移表（N01）**。

**resume 身份与追问路由表（B-12，v5 新增；N02 保持并收口）**：
完整模型历史（含已执行的工具调用与结果消息——读页正文在其中）**留 SW 任务对象**
（tool-loop.js:125-143 的真实历史），不出 Port、不靠 trailSummary 还原。resume 契约四条：
①**身份**：resume 是 start 的变体形态 `start{resume: taskId, resumeToken}`——**不新建 answer、无候选
预留协议**（B-01 不适用），续写任务既有 answerId；②**继续消息**：「继续」这条用户消息由 **SW 追加进
任务内部历史**（消息 id 规则 `omr<taskId>:<n>`，SW 生成；视图只从事件帧渲染），**resumeToken 幂等：
同 token 重发不重复追加**；③**seq 连续**：resume 后事件沿任务既有缓冲 seq 连续不重置，视图经 attach
快照基线续读；④**Final**：resume 完成后的终态 Final 覆盖写同一 `omHostFinal:<taskId>` 键（finalSeq
递增），归并锚仍是同一 answer。

**追问路由表（确定性，统一 §6 与本节——v4「终态后追问固定在视图本地走」与 §6「开+tools→托管」矛盾，
作废）**：

| 输入形态 | 会话状态 | 路由 |
|---|---|---|
| 「继续」类（CONTINUATION_WORDS 同款词表判定） | 有 paused 任务 | SW resume（不新建 answer，§7.3 契约） |
| 「继续」类 | 无 paused 任务（已终态 / 无任务） | 按普通新轮分流（无账本可续；§6 判定） |
| 全新指令 | 有 paused 任务 | SW supersede 仲裁（B-06 前置闸，无视开关 / 引擎 / 知识库） |
| 全新指令 | 无非终态托管任务 | 按 §6 常规分流：开 + tools + 前提满足 → **新托管轮**（新 answer 新 taskId）；否则旧链 |

（即终态后的追问是普通新轮，按 §6 分流——hosted 前提满足就走新托管轮，不满足才旧链；
不再有「固定本地」特例。trail 附件剥离照现约定 chat-ui.js:2203-2210；原始轨迹不跨 Port 重申不变：
增量帧按 §2.4① 白名单走渲染必需字段，历史完整性由 SW 侧持有保证。）

### 7.4 步骤表

| 步骤 | 内容 |
|---|---|
| 1 | §7.1 全项（含存储层写一致性 B-02/B-03/B-04——owner 裁决纳入本轮实现范围；设计契约即本文 §1–§6） |
| 2 | offscreen 代跑补全 fetch_url / download_file / capture_viewport 并更新矩阵与断言；接回体验完善（跨 tab 显式选择流、徽标） |
| 3 | agent 引擎托管——前置 §7.2 六条门 |
| 4 | omHostFinal / omHostTask 过期回收策略细化（**未确认归并项永不删的边界保持**，B-03③）；SW 终态直写 conversations 仅作可选优化，动前单独红线复审 |

## 8 红线自查

| 红线 | 本设计 |
|---|---|
| bridge/ 零 diff | 不涉；托管只在扩展内（SW ↔ 视图 Port） |
| 无新权限 | 仅用既有 chrome.storage / runtime / tabs / scripting；offscreen（步骤 2）复用既有 lease 通道 |
| hello caps 不动 | 不涉 |
| manifest 1.21.0 | 不动 |
| selection-popup 不动 | 不涉 |
| 敏感硬拒零回显 | §2.4：原始 args 不出 SW，block 短路不出卡不广播，边界保持在工具函数内；**B-07 扩展：红线 reason 类别化，六出口（Port / 卡 DOM / 镜像 / attach / 事件 / omHostFinal）零回显断言（验收 14）** |
| 流式持久化模型 | §3：SW 不直写 conversations，视图仍唯一写者；快照经独立键 + 幂等归并。**修订申报（B-02，owner 纳入）**：写侧收窄——内存仍是流式期间权威，但「全量覆盖」对保护字段（hosted 身份、finalAppliedSeq 在场的终态正文）不再生效，陈旧副本经锁内真值归并被拦；无保护字段的普通会话路径逐字节不变 |
| 改动面以 TRD 声明为限 | 本轮实现面（§7.1）：新增 `src/background/task-host.js`；修订 `src/storage/conversations.js`（统一锁 + 真值归并 + 差集删除保护）、`src/ui/chat-ui.js`（两条 persistStopped 直写改走锁、候选/撤销写、路由前置闸、身份回读）、browser-tools/nav-guard/view接线（§2.5）；不触碰 selection-popup.js / bridge/ / manifest |
| 既有断言只新增 | §6 矩阵：旧链断言全保留；语义翻转处（托管放行、pagehide 早退、写侧收窄）在提交与 PR 描述逐条申报 |
| 夹具 mock、*.test 域名 | §5：popup-pwd/results 均本仓夹具、vela.test 域名；无真实站点 |
| 小步提交 | 步骤 1 内按 存储层 → 骨架 → 接线 → 终态 → 车道 分步提交，每步带回归断言 |
