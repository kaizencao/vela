# r42 步骤 C 设计：LLM 任务循环搬 SW 后台托管（v6）

> **v6 全量修订（2026-12-30，owner 特批第 6 轮 = 最终轮）**：R5 结论「不通过」——R4 的 17 项中
> 4 项闭合（B-10、S-01、S-03、S-05，本版不回退）、13 项部分闭合；本轮 12 项阻塞
> C-01..C-12（11 高 1 中）+ 8 建议 S'-01..S'-08。owner 裁决①：按 12 项解冻条件逐条落实出 v6，
> **R6 为最后特批轮，再不通过自动转仲裁（调架构红线 / 缩范围最小修复），不再出 v7**。
> owner 独立抽验 10 项可验证断言全部证实，本版按解冻条件逐条对齐、不弱化。
> 范围仍为设计文档-only，实现继续冻结；**明确不采用「SW 受控直写会话存储」**（仲裁选项②未授权），
> C-03 在视图侧首跳直写 / 交接机制内解决；`verify-card-nav-guard.mjs` 两条浏览器回归断言
> （§3b pagehide 探针、agent 段中断落盘）语义不变。
>
> **修订记录（契约级变更逐条）**：
> 1. §2.1.1（C-01）：候选预留重写为**会话级预留记录** `hostStart`（记录级字段，states reserved/accepted）；
>    busy 改为「撤销本次候选 + 绑定权威 answer」，禁止把旧任务身份写进另一个回答；回读不符二义
>    （D:130-131 vs D:138-139）拆为两种互斥条件两个出口；对账不得把有效预留判孤儿（预留宽限 15s）。
> 2. §3.1（C-02/S'-02）：存储契约新增**记录-受保护 answer-索引共同不变量**与**索引单写者锁
>    `vela-index`**；全局锁序 `vela-migration → vela-index → vela-conv:<id>`；锁内只调无锁内部函数；
>    `restoreFromBackup` 纳入契约；新增重载后可发现性断言（loadConversations 全新发现，非记录键存在）。
> 3. §2.6.1（C-03）：销毁路径**首跳豁免**——两条非托管 persistStopped 的 pagehide 单跳直写**原样保留**
>    （不进锁），新增**锁后修复遍**（存活主体的 loadConversations/retryUnsavedSaves 后置对账修复）；
>    正常 stop 的 persistStopped 走统一锁；两条浏览器回归断言语义不变。
> 4. §4.1（C-04）：Port 校验分三层（宿主身份 / 未 attach 只读发现 / attach 后操作）；status 查询
>    不再要求已 attach，`found:false` 为合法应答；页面来源校验保留并更正 D:512 表述
>    （fullpage.js:134-138 本就校验 id + URL）。
> 5. §2.1.2（C-05）：新轮入口从「查询后判定」改为 **route op 原子仲裁**；新增**本地执行权授权
>    `omExeGrant:<convId>`**（SW 串行临界区 + `vela-grant:<convId>` CAS）；暂停旧任务收口与新轮
>    执行模式分开决策；覆盖新轮无法托管（supersede + grant-local）与旧 Final 写失败（persist-failed
>    不拒新轮）。
> 6. §3.3（C-06）：归并序号、终态标记 `done` 与身份**一次不可分割原子写**；孤儿处理与冷启动中断
>    判定**已归并证明优先**；等序 = 已归并（直接进核验，不重复应用）；清理失败重试次序定死
>    （先删 Final 后清镜像，失败重试不重做内容归并）；四点核验扩为**五点**（+可发现性）。
> 7. §3.2（C-07）：失败通知（`persist_issue` 帧，非收尾）与最终完成（`end` 帧）**事件语义分立**；
>    finalizing/persist-failed 期间**占用保持**（修正 v5 D:171 自相矛盾）；截断降级 Final
>    **不得覆盖更完整正文** + 截断注记持久化。
> 8. §3.4（C-08）：显式删除与任务收尾串行（deleteConversation 托管感知改造，治理下沉存储模块，
>    options 页零改动）；迟到写拒绝墓碑 `omHostDeleted:<convId>`；重生成对托管 answer
>    「先收口归并后切片」，杜绝无锚 Final。
> 9. §2.4.1（C-09/S'-06）：零回显口径定为**按数据来源**（type_text 输入集合 T 及其派生串）；
>    SW 组装层单点 scrub（跨工具 / 跨帧拼接 / 最终累积统一覆盖）+ 正文增量滞回一帧；
>    固定文案白名单独立处理误报；**类别化 reason 限定 type_text 工具域**（click 第 2 类保持原样，
>    CN3 断言不回退）。
> 10. §2.5.1（C-10）：同 tab 守卫仲裁扩到**全部执行面**（旧链经 `om:guard-arb` 进 SW 所有权表）；
>     **清理句柄** `task.cleanup[]`（工具 finally + 宿主兜底幂等 finish）；释放时序统一
>     （finish 且监听拆除后才释放）；测试查监听计数与真实副作用。
> 11. §2.5.2（C-11）：点击身份**出卡时定版**；执行核验**同一次注入内**完成（clickByRef hardened
>     路径 + 文档代次 docGen）；自动放行路径同样复核，不符**强制重新审批并绕过既有免审**。
> 12. §2.4.2（C-12a）：审批按待审批对象 kind/能力位/存活**原子校验**；授权命令统一为
>     `{action:'allow'|'deny', remember?, site?}`（废除 allowSite/allowRemember 旧命令名，
>     清除 D:291 残留）；stop 与授权副作用顺序定死。§7.3（C-12b）：resume 绑定**暂停代次
>     `pauseGen`**，旧代次请求不推进新暂停轮。
> 13. §5（S'-01）：验收 8 修正为直接值断言（`stopReason==='end'` + `terminal==='completed'`），
>     新增 returned 反例车道；修正 settle 引用描述。
> 14. §8（S'-05/S'-06/S'-08）：改动面全表补全；语义翻转登记扩充；红线逐行核验结果落实。
> 15. 全文残留清理（S'-07）：D:291 / D:310 / D:347-349 / D:512 / D:590 / D:705 六处处理完毕。

## 可追溯表（R4 17 项 + R5 12 阻塞 + R5 8 建议 → v6 小节）

**编号辨析（沿用）**：正文遗留的 R3 旧编号（B01–B09、S06、N01–N04，**无连字符**）指 R3 轮遗存条款；
R4 阻塞与建议带单连字符（B-01..B-12、S-01..S-05）；R5 阻塞与建议为 C-01..C-12、S'-01..S'-08。
三套编号无对应关系，勿互推。

| 来源编号 | 状态 | v6 落点小节 | 备注 |
|---|---|---|---|
| B-01 | v6 终闭合 | §2.1.1 | R5 判部分闭合（C-01 重写预留协议） |
| B-02 | v6 终闭合 | §3.1 | R5 判部分闭合（C-02 索引不变量 + S'-02 锁序） |
| B-03 | v6 终闭合 | §3.3 + §2.2.2 | R5 判部分闭合（C-06 核验重写 + S'-03 TTL 边界） |
| B-04 | v6 终闭合 | §3.2 | R5 判部分闭合（C-07 失败收尾重写） |
| B-05 | 闭合保持 | §7.3 | R5 未列残点；owner 定稿不回退；同事务豁免按 C-05 扩 persist-failed 情形（修订记录 5） |
| B-06 | v6 终闭合 | §2.1.2 | R5 判部分闭合（C-05 原子执行权） |
| B-07 | v6 终闭合 | §2.4.1 | R5 判部分闭合（C-09 口径与单点 scrub） |
| B-08 | v6 终闭合 | §2.5.1 | R5 判部分闭合（C-10 共同仲裁 + 清理句柄） |
| B-09 | v6 终闭合 | §2.5.2 | R5 判部分闭合（C-11 出卡定版 + 单注入） |
| B-10 | 闭合保持 | §2.5（焦点结算时序） | R5 核验成立，不回退 |
| B-11 | v6 终闭合 | §2.4.2 | R5 判部分闭合（C-12a 原子校验 + 命令统一） |
| B-12 | v6 终闭合 | §7.3 | R5 判部分闭合（C-12b 暂停代次） |
| S-01 | 闭合保持 | §2.5（四出口单一配置源） | R5 核验成立，不回退 |
| S-02 | v6 终闭合 | §4.1 | R5 判部分闭合（C-04 分层校验） |
| S-03 | 闭合保持 | §2.1（注册桩容错） | R5 核验成立，不回退 |
| S-04 | v6 终闭合 | §5 验收 8 | R5 判部分闭合（S'-01 直接值断言 + 反例车道） |
| S-05 | 闭合保持 | §2.2（能力边界表） | R5 核验成立，不回退 |
| C-01 | 解冻 | §2.1.1 | 会话级预留记录 + 状态转换 + busy 撤销绑定 + 对账保护 |
| C-02 | 解冻 | §3.1 | 共同不变量 + 跨会话索引并发 + 重载可发现性断言 |
| C-03 | 解冻 | §2.6.1 | 视图侧首跳交接 + 锁后修复遍 + 两条回归断言保持；不涉 SW 写 conversations |
| C-04 | 解冻 | §4.1 | 身份 / 发现 / 操作三层分离 + 合法 not-found + 页面来源校验保留 |
| C-05 | 解冻 | §2.1.2 | route op 原子执行权 + 本地执行取得/释放协议 + 收口与模式分开 + 新轮不可托管与旧 Final 写失败 |
| C-06 | 解冻 | §3.3 | 归并不可分割持久化 + 已归并证明优先 + 等序恢复与清理重试次序 |
| C-07 | 解冻 | §3.2 | 失败 / 完成事件分立 + 占用 / 重试 / 停止 / 重连行为 + 截断不倒退 |
| C-08 | 解冻 | §3.4 | 删除串行 + 迟到写拒绝 + 全部删除入口 + 重生成旧 answer 规则 |
| C-09 | 解冻 | §2.4.1 | 口径定义 + 跨工具/跨帧/累积统一 + 同值传播测试 + 固定文案误报独立处理 |
| C-10 | 解冻 | §2.5.1 | 全执行面共同仲裁 + 清理句柄保证实际拆除 + 监听数量与副作用测试 |
| C-11 | 解冻 | §2.5.2 | 出卡定版 + 单注入核验 + 自动放行复核 + 失效强制重确认 |
| C-12 | 解冻 | §2.4.2 + §7.3 | 审批原子校验 + 统一授权命令 + stop 顺序 + resume 暂停代次 |
| S'-01 | 采纳 | §5 验收 8 + §6 | 直接值断言 + returned 反例车道 |
| S'-02 | 采纳 | §3.1 | 锁取得顺序 + 锁内无锁内部函数（不可重入） |
| S'-03 | 采纳 | §2.2.2 | TTL 惰性边界 + ACK 丢失组合车道 |
| S'-04 | 采纳（契约影响吸收） | §3.5 + §8 改动面 | 待归并可见治理（数量/占用/失败原因/归并/放弃） |
| S'-05 | 采纳 | §8 改动面全表 | 含 options.js:469-476 以「治理下沉存储模块」方式覆盖（设计选择已声明） |
| S'-06 | 采纳 | §8 语义翻转登记 + §2.4.1 | 存量断言保留清单 + 翻转清单扩充 + B-07 类别化工具域限定 |
| S'-07 | 采纳 | 全文（六处残留） | 见修订记录 15 与各小节标注 |
| S'-08 | 采纳（核验结果落实） | §8 | 四条「部分成立」红线逐条闭合声明 |

**R4 确认闭合 + R3 确认闭合、本版不回退**：B01 工具描述契约（§1 + 验收 11）、B05 三宿主定位表（§4）、
N03（三态表①收窄）、N04（Map 措辞）、B-10、S-01、S-03、S-05。R6 若发现回退按阻塞计。

**建议处理结论（R4 轮沿用）**：S-01 采纳（§2.5）；S-02 采纳（§4.1，v6 由 C-04 重写）；S-03 采纳（§2.1）；
S-04 采纳（§5 验收 8，v6 由 S'-01 重写）；S-05 采纳（§2.2）。

**owner 定稿不重做**：浮窗拒绝保底、新开 tab 方案 B、同任务延续三本账（§7.3 继承清单）、
B-05 豁免（supersede 同事务豁免 final-pending）。v6 仅按解冻条件要求扩大 B-05 豁免的适用面
（§3.2：persist-failed 的 Final 不拒新轮——修订记录 5），豁免机制本身不改。

## 0 问题与目标

LLM 任务模式（`engine:'llm'` + `llmMode:'tools'`）的工具循环跑在扩展页（chat-ui `runAssistantTurn`）。
页内聊天卡是扩展页 iframe，宿主页整页跳转即销毁——「在卡里发起搜索类任务 → 点搜索 → 同 tab 跳走 →
卡死任务中断」。

目标：把 tools 模式的工具循环搬进 service worker 托管（`llmSettings.chat.hostTasks`，默认关），
卡发起的任务不随宿主销毁中断；**无人值守时终态不丢**（R1 指认的本轮最重要产品闭环）。

**本轮范围（owner 2026-12-30 裁决，v5 起沿用）**：含**存储层写一致性契约**（§3.1）——会话写路径的
锁与真值归并、索引一致性、SW 归并自核验、终态落盘失败恢复；实现范围含存储层修复
（`src/storage/conversations.js`、chat-ui 侧直写路径——**销毁首跳除外**，§2.6.1），工作量评估
同步更新（§7.1/§7.4）。

非目标：agent 引擎托管（步骤 3，前置门见 §7.2）；bridge / agent 协议任何改动（红线，零 diff）；
SW 受控直写 conversations（红线不动，owner 裁决②明确未授权）。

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
| open_tab | ✅ | chrome.tabs.create + 新标签页护栏 | 直接执行（护栏语义不变，见 §2.5.1） |
| snapshot_interactive | ✅ | executeScript 注入独立快照函数 snapInteractive（browser-tools.js:1347 调用；v4 误写 pageFacts，勘误） | 直接执行（快照注入时写文档代次标记，见 §2.5.2） |
| click_element | ✅ | executeScript clickByRef + 同页导航双保险（tabs API 兜底）；**步骤 1 增单注入身份核验（C-11，§2.5.2，取代 v5「审批通过时记录」时点）** | 直接执行 |
| type_text | ✅ | executeScript | 直接执行（明细脱敏见 §2.4.1） |
| manual_step_required | ✅ | **非纯占位**（v4 勘误）：run 经守卫 signalB 推进交还状态（browser-tools.js:1665-1679）；无守卫时仅记录说明 | 直接执行 |
| wait_for | ✅ | executeScript 轮询 | 直接执行（等待文本进 scrub 集合，§2.4.1） |
| extract_click_collect | ✅ | 注入配方循环 clickRecipeItem / clickRecipeNext（:1855 / :1875）+ guardNewTabs(block)（:1770）（v4 函数名勘误） | 直接执行（guard 清理句柄，§2.5.1） |
| fetch_url | ❌ | `parseFetchedHtml` → `new DOMParser()`（html.js:19） | **步骤 1 排除**；步骤 2 经 offscreen 代解析纳入 |
| download_file | ❌ | Blob 可用但 `URL.createObjectURL` 不可用（browser-tools.js:1313-1319） | **步骤 1 排除**；步骤 2 经 offscreen 代落盘（先例：service-worker.js:1108-1120 downloadViaOffscreen） |
| capture_viewport | ❌ | canvas 压缩（1965）+ sendMessage 自发不达（1948） | **步骤 1 排除**；步骤 2 经 offscreen 代截代压纳入 |
| fs 工具（list/search/read/write/edit/load_skill） | ❌ | IndexedDB 句柄、zip.js/office.js 渲染、虚拟句柄全在扩展页侧 | 步骤 1 不托管；会话含知识库条目时整轮回落旧链（回落须先取得本地执行权授权，§2.1.2） |

**排除与回落规则**：托管任务的工具面 = 上表 ✅ 子集（`HOSTED_TOOLS` 常量）。
**启动前判定**：start 时检查任务是否满足托管前提（开关开、tools 模式、无知识库条目、模型可用），
不满足 → 整轮按旧链在视图本地执行（**先取得本地执行权授权**，§2.1.2——旧链执行权与托管受理进同一
仲裁域，跨视图双执行被 CAS 拦），**禁止执行到一半回落重跑**（已执行工具不得有第二次执行）。
排除的工具不进托管轮系统提示，模型不会调用到；若仍调到（幻觉）→ 工具循环按未知工具报错收口，
不做降级执行。

**静态导入修正**：src/llm/store.js:133 动态 `import('./sse.js')` 改顶部静态 import（MV3 SW 禁动态 import，
且该路径在扩展页同样可达，属等价替换，对两种运行面同时生效）。

offscreen 通道（步骤 2）：复用 `src/background/offscreen-lease.js` 三件套 `ensureOffscreen`（:9-17）/
`sendOffscreen`（:22-33）/ `withOffscreenLease`（:37 起）（v4 误把 :9-16 当作后两者所在，勘误），
与 `om:offscreen-download` 先例同路。三个工具整装迁入后逐一加回矩阵并更新 §5 断言。

**托管轮同页导航处置（B01，二选一裁定：拦截 + 明确能力限制，保持）**：步骤 1 托管面不含 fetch_url，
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

新模块 `src/background/task-host.js`，工厂 `createTaskHost({ chrome, runLoop = runToolLoop, callModelImpl, heartbeatMs, now })`，`service-worker.js` 末尾 `initTaskHost()` 注册 `chrome.runtime.onConnect`（Port 名 `om-task-host`；放在既有监听器注册之后，Node 单测按注册序取监听器的现状不变）。**注册前判运行面能力（S-03，保持）**：`chrome.runtime.onConnect` 不存在（单测桩——test-chat-tab-unit.mjs:33-39 的桩只有 getURL/onInstalled/onMessage/lastError，经 import 链会打到本模块）→ 跳过注册不抛错，先例同 fullpage.js:249-253 的桩容错 `on` helper。

**SW 是托管任务状态的唯一所有者**；视图只是展示与审批输入端。视图侧不再为托管轮维护自有循环状态
（streaming 对象是薄壳，见 §2.6；镜像读自 SW 分键存储）。

- **内存权威**：SW 内 `tasks: Map<taskId, task>`；task = {taskId, convId, answerId, bag, abort, buffer, guard…}。
- **镜像分键**：`chrome.storage.session` 键 `omHostTask:<taskId>`，**不做聚合键**（聚合键并发读-改-写互相覆盖，
  R1 点名 omHostTasks 方案作废）。SW 侧写镜像经本模块 promise 链串行。镜像字段：
  `{taskId, convId, answerId, status, startedAt, seq, finalSeq?, source: {tabId, windowId, pageKey, origin, hostType, targetTabId}, engine:'llm', model, providerId, permMode, pendingApproval?: {approvalId, kind, title, target?}, pausedGuardFlag?: true, pauseGen, mergedAckPending?: true, lastError?, persistIssue?}`。
  **状态枚举（B-03/B-05 扩容保持 + C-06 收口）**：`status: 'running'|'awaiting'|'paused'|'finalizing'|'persist-failed'|'ended'|'interrupted'|'superseded'|'stopped'`——**非终态**：running / awaiting / paused / finalizing / persist-failed（§3.2 定死两态的占用与事件语义）；**终态**：ended / interrupted / superseded / stopped。
  `mergedAckPending` 是**终态附加标记字段**（归并待确认，§3.3），不是 status 值。superseded 语义见 §7.3（B-05）。
  **`stopped` 归入终态枚举（v6 显式化，C-07 关联）**：用户停止（含 persist-failed 期间停止）收口的终态名
  统一为 `stopped`，与 v5 散文中「按 stopped 终态收口」的用语对齐。
- **镜像写失败容忍**：SW 内存仍是唯一权威，任务照常执行；后果仅是 SW 被回收后无从对账——此时视图 reopen 查 status 得 found:false，按 §2.2 既有分支渲染为 interrupted，不产生静默丢失。
- **任务身份**：taskId 由视图生成（`th<随机>` 前缀，客户端生成惯例同 `conv:`/`msg:`）；start 携带
  taskId + convId + answerId + **reservedAt（会话级预留时间戳，C-01）** + model/providerId + permMode
  + source（视图上报 variant 与 `tabs.query` active tab）+ messages 历史 + tools 模式参数。
  **start 按 taskId 幂等**：同 taskId 重发，已注册 → 返回现有状态，不重跑。
  **start 受理会话级预留校验（C-01 新增）**：SW 在每 conv 串行临界区内读会话记录（只读，不写）：
  `conv.hostStart.taskId !== start.taskId` 或 `state === 'revoked'` 或字段缺失 → 拒绝受理，
  应答 `{ok:false, code:'reservation-lost'}`——视图按三态①回落（此时候选已被他视图或超时清理清掉，
  回落干净，无双执行）。预留在校（reserved 且未过宽限 / accepted）→ 正常受理。

#### 2.1.1 会话级启动预留 v2（C-01 专属小节）

**解冻条件对齐**：①真正的会话级预留记录及其状态转换；②锁内检查整个会话的启动所有权；
③busy 撤销本次候选并绑定权威 answer，禁止把旧任务身份写进另一个回答；④对账不得把有效预留判孤儿。

**机制（数据结构 / 时序 / 存储键布局）**：

- **预留记录 = 会话记录级字段**（不是 answer 级字段）：`conv.hostStart = {taskId, answerId, state, reservedAt, viewId}`，
  `state ∈ 'reserved'|'accepted'`（撤销 = 整字段删除，无 revoked 常驻态）。它挂在会话记录键
  `vela-conv:<convId>` 上，与候选 answer 的写入同处**一个 `updateConversation` 临界区**（§3.1①）——
  一次原子写同时落「预留 + 候选 answer」，记录内不可能出现「有候选无预留 / 有预留无候选」的中间态。
- **状态转换表**：

  | 现态 | 事件 | 次态 | 写动作（同一锁临界区） |
  |---|---|---|---|
  | 无 hostStart | 视图 route 得 `grant-start`（§2.1.2）后建候选 | `reserved` | 写 hostStart + 新 answer 的 `meta.hosted={taskId,status:'candidate'}` |
  | `reserved`（己方） | start 受理 ack | `accepted` | 改 hostStart.state + answer 的 hosted.status='accepted' |
  | `reserved`/`accepted`（己方） | Final 归并应用成功（§3.3） | 字段删除 | 锁内清 hostStart + answer.hosted 收敛为 done 终态形态（§3.3） |
  | `reserved`（己方） | 三态①回落 / 回读失败 / **busy** | 字段删除 | 锁内清 hostStart + 撤销候选（见下） |
  | 他人 `reserved` 且未过宽限 | 本视图读到 | 不变 | **不得清、不得发 start**，转退避重查（宽限 = 15s） |

- **锁内检查整个会话的启动所有权（解冻②）**：候选创建不是「写自己的 answer」而是「写整个会话」——
  `updateConversation` 临界区内先读存储真值：`conv.hostStart` 在场且 `taskId !== 本视图 taskId` →
  **他人预留在场** → 本视图**不写任何东西**，直接转 status / attach（他人预留 = 他人即将启动或已启动）。
  预留不在场 / 已删除 → 才允许本视图写入。两视图竞发在锁上串行：后到者读到先到者的预留，**零候选冲突**。
- **busy 处置（解冻③，取代 v5 D:135-136「改写候选槽位为现有 taskId」）**：v5 的 busy 改写把 A 的
  taskId 写进 B 的 answer——两个 answer 指向同一任务、Final 只认一个 answerId，产生永久空回答 /
  错误归并 / 孤儿注记。v6：**busy → 撤销本次候选并绑定权威 answer**——
  ①锁内**删除本视图自己刚创建的候选 answer item**（它尚无任何用户可见内容：候选态只含占位
  streaming 壳）**并清 hostStart**（一次临界区）；
  ②「绑定权威 answer」只在**视图内存**进行：attach 现有 taskId，渲染读存储中权威 answer
  （hostStart.answerId 指向的那条）——**任何持久化写入都不再把旧任务身份写进另一个回答**；
  attach 指针是视图运行时状态，不落盘。
  若候选 answer 已有用户可见正文（理论不可达：候选态尚无流式输出即被 busy；防御性兜底）→
  不删 item，只清其 hosted 字段 + 清 hostStart，步骤行注明「已在其他视图启动」。
- **回读判据与二义消除（取代 v5 D:130-131 与 D:138-139 的矛盾）**：候选写入后回读（存储层读，
  同锁域或紧随读），**枚举判定、一条件一出口**：
  - 判据全过（记录存在且 id === convId；items 含 answerId；`conv.hostStart.taskId === 待发送 taskId`
    且 state==='reserved'）→ 发送 start；
  - `conv.hostStart` 在场但 taskId 是**他人的**（且未过宽限）→ **不是失败**——转 status / attach
    （他人预留 / 任务在场），本视图不建候选不清别人的；
  - 记录缺失 / answer 缺失 / hostStart 缺失或 taskId 不符且非他人预留 → **是失败**——按三态①回落，
    锁内清残余候选（若仍属己方）。
- **独立竞态闭合（解冻④；A 落盘候选未发 start，B 清候选）**：v5 的 D:195-197 允许 B 查无任务即清候选，
  随后 A 的 start 受理 → 无归并锚。v6：候选清除（任何视图发起）必须满足
  「`hostStart.state==='reserved'` 且 `Date.now() - reservedAt > 宽限 15s` 且 SW status 明确 found:false」
  三者齐备（宽限 > start ack 超时 3s 的 5 倍）；宽限内一律按「另一视图启动中」退避重查。
  A 的 start 若在其候选被清后才到达 SW → 预留校验（本节开头）返回 `reservation-lost` → A 回落旧链。
  两条时序都收敛，无「已受理但无锚」窗口。
- **对账不误判孤儿（解冻④后半）**：§2.2 孤儿判定条件在 v6 追加前置——**`conv.hostStart` 在场
  （reserved 未过宽限 / accepted）的 answer 一律不判孤儿、不追加中断注记、不清 hosted**；
  孤儿处置（§2.2 两类中断主体②）的「视图就地清 hosted 字段」扩为「锁内同时清 answer.hosted 与
  conv.hostStart」（一次临界区，二者同生共死）。

**被修改契约条款（旧→新）**：v5 D:127-131 候选预留（answer 级字段 + 三判据）→ 本节会话级 hostStart +
四判据（含 hostStart 本身）；v5 D:135-136 busy 改写候选槽位 → busy 撤销候选 + 内存 attach，禁止跨
answer 写身份；v5 D:138-139 双视图「转 status / attach」与 D:130-131「回落」共享条件 → 拆为
「他人预留」与「真不一致」两个互斥条件；v5 D:195-197 孤儿清候选 → 三条件齐备（含宽限与 not-found）。
**状态机影响**：hostStart: ∅→reserved→accepted→∅ 为会话级正交小状态机，随 §3.3 归并终止；
answer.hosted.status 的 candidate/accepted 语义不变但**只允许出现在 hostStart.answerId 指向的 answer 上**
（跨 answer 托管身份 = 契约违例，真值归并层拦截，§3.1②）。**数据模型影响**：会话记录新增顶层字段
`hostStart`（迁移：无——旧记录无此字段视为 ∅ 态）。

#### 2.1.2 新轮执行权仲裁与本地执行授权（C-05 专属小节）

**解冻条件对齐**：①前置闸具备原子取得执行权的能力；②明确本地执行的取得与释放协议；
③暂停旧任务收口和新轮执行模式分开决策；④覆盖新轮无法托管和旧 Final 写失败。

**机制**：

- **route op（取代 v5 D:152-162 的「查询 + 缓存 ≤200ms」前置闸）**：所有新轮入口（send、regenerate、
  划词 / pendingTask 消费、resume）在进入引擎 / mode / 宿主判定**之前**发
  `{op:'route', convId, intent:'new-round'|'continue', eligibility:{switch, engine, mode, hasKb, modelOk}}`。
  SW 在**每 conv 串行临界区**内原子裁决，应答恰一：

  | 条件（临界区内现读） | 应答 |
  |---|---|
  | 有 running/awaiting 任务 | `{action:'attach', taskId}` |
  | 有 paused 任务 + intent='continue'（词表判定同现状） | `{action:'resume', taskId, pauseGen}`（C-12b） |
  | 有 paused 任务 + intent='new-round' + 新轮可托管 | `{action:'supersede-start'}`——同事务：旧任务置 superseded + 写其 Final（§7.3）+ 注册新任务受理（B-05 豁免） |
  | 有 paused 任务 + intent='new-round' + 新轮**不可托管**（切引擎 / 加知识库 / 关开关） | `{action:'supersede-grant-local'}`——同事务：旧任务收口 + **签发本地执行权授权**（下条）；**不落「无仲裁旧链」** |
  | 无非终态任务 + 可托管 | `{action:'grant-start'}`（视图走 §2.1.1 候选 + start） |
  | 无非终态任务 + 不可托管 | `{action:'grant-local'}`（签发本地执行权授权） |

- **本地执行权授权（解冻①②）**：授权物 = `chrome.storage.local` 键 `omExeGrant:<convId>` =
  `{viewId, grantId, mode:'local', issuedAt, expiresAt}`。**取得**：
  SW 签发（supersede-grant-local / grant-local）在 SW 临界区内经 Web Lock `vela-grant:<convId>`
  做 check-and-set（读旧授权 → 过期 / 已释放 → 覆写；在途 → 拒签发，应答 `{action:'deny-local-busy'}`，
  视图提示「本对话另一窗口正在执行」）；
  **视图自取**（SW 不可达时：Port 连接失败 / 3s 无应答——SW 死了托管任务必已死，§2.2）：视图经同一把
  `vela-grant:<convId>` CAS 自取授权，取得后才能开始本地执行；取不到（他视图在途）→ 本地不执行，
  退避重查。**托管 start 侧对称检查**：SW 受理任何 hosted start 前，在同一临界区查
  `omExeGrant:<convId>`：有效本地授权在场（未过期且对应 answer 仍非 stopped / 非终态）→
  拒绝受理 `{ok:false, code:'local-executing'}`——A 视图本地执行与 B 视图托管启动**互斥于同一 CAS 域**，
  检查-后-竞态消失（执行权的取得与托管受理进同一个仲裁事务，解冻①）。
  **释放**：本地轮终态（end / error / cancelled / persistStopped 正常路径）→ 视图删授权键；
  **销毁路径**：pagehide 首跳 IPC 只有一次（§2.6.1），授权键不写——靠过期（`expiresAt = issuedAt + 30s`，
  流式期间视图随 500ms 节流写**顺带续期 +30s**，不新增 IPC 频次）；对手方抢断前再验一次存储记录：
  对应 answer 已带 stopped / 终态 → 授权视为残渣，可清可越（旧轮已死，无双执行）。
  **旧链行为兼容**：单视图日常使用（无 SW 交互意愿 / hostTasks 从未开启）——route op 失败 + CAS 自取
  成功 = 一次额外键写，语义无感；`omExeGrant:*` 残键由 30s 过期自清，不做后台清扫。
- **暂停旧任务收口与新轮执行模式分开决策（解冻③，消除 v5 D:576-579 / D:75-78、D:612-615 /
  D:670-672 三条互斥）**：旧 paused 任务的**收口永远在 SW**（supersede，无视开关 / 引擎 / 知识库——
  任务在 SW 手里）；收口之后**新轮走哪条链是独立决策**，按 eligibility 现判：可托管 →
  supersede-start（接管事务注册新任务——此时新任务必然满足步骤 1 托管能力，D:670-672 的
  「agent / 知识库任务无托管能力」矛盾消失：不可托管的新轮根本不注册托管任务，走 supersede-grant-local）；
  不可托管 → supersede-grant-local（旧任务收口 + 本地执行授权，一次事务）。三条旧规定各自成立的
  场景不再相交。
- **旧 Final 写失败不拒新轮（解冻④）**：§2.1「final-pending 拒绝」收窄为——**「未归并且未在重试链」的
  Final** 才拒新 start；旧任务 persist-failed（§3.2 重试链在跑）→ 不拒：执行权已随 supersede /
  终态释放，旧 Final 的归并写与新轮的候选 / 内容写同走 §3.1 会话锁串行，互不冲突；SW 重试链独立推进
  旧 Final（成功 → 等 §3.3 归并收敛；成功且新轮已注册 → 归并锚是旧 answer，互不干扰）。
- **SW 不可达的一致回落**：route 无应答（SW 死 / 重启中）→ 全体视图一致走「CAS 自取授权 + 旧链」；
  SW 复活后的 start 受理被 `local-executing` 有效授权拦住（授权键在 storage.local，跨 SW 生死）——
  两个方向都以授权键为准，无双执行窗口。

**被修改契约条款（旧→新）**：v5 D:152-162「先查 SW 非终态任务（视图缓存 ≤200ms）」→ route op 原子仲裁
（缓存措辞作废——查询用于展示（§4.1 L2 只读），执行权一律走 route）；v5 D:159-160「paused → 只允许
SW resume 或 supersede 仲裁」保持，但补充不可托管新轮的明确出口（supersede-grant-local）；
v5 D:670-672「接管事务内直接注册新任务」→ 仅当新轮可托管；v5 D:612-615「不满足托管前提走旧链」
→ 走旧链**先取得授权**。**状态机影响**：无新状态；新增会话级授权物（键布局见上）与 route 应答枚举。
**数据模型影响**：`storage.local` 新键前缀 `omExeGrant:*`（30s 生命周期 + 续期，不入会话记录）。

- **每 conv 单 runner**：同 convId 已有非终态任务时 route 返回 attach（不再有裸 busy 态——v5 D:140-141
  的 busy 语义由 route 应答承担；「busy + 现有 taskId」= attach 应答）。同 conv 存在**未归且未在重试链的
  `omHostFinal`**（§3.3）→ grant-start / supersede-start 拒绝（reason `final-pending`，应答带
  `hint`），视图先走 §3.3 归并再重试——**新 start 不删旧终态**。**豁免（B-05，owner 定稿保持）**：
  supersede + 新受理在同一 SW 串行事务内完成时（§7.3），旧任务的 Final 由 SW 同事务收口，不受
  final-pending 拒绝约束——每次新轮新建 answer（chat-ui.js:1944-1947），归并锚不同不冲突。
- **启动协议三态（B03，回落旧链只允许在①；N03 收窄保持；v6 对齐 route 语义）**：

  | 态 | 判定 | 处置 |
  |---|---|---|
  | ① 未发送 / 明确未受理 | route 得 grant-local（不可托管 / SW 不可达 CAS 自取）；或 start 被明确拒绝（`reservation-lost`；N03：**attach 应答与 final-pending 不属此态**——attach 走接管，final-pending 走 §3.3 先归并）；或候选回读真不一致（§2.1.1）；或 Port 连接失败、请求未送达 | 任务确定不存在 → **整轮回落旧链**（先持本地授权；撤销协议清候选），步骤行注明 |
  | ② 已发送、受理未知 | start 3s 无 ack | 只允许 status 查询 / 重连 / 按 §2.2 对账标 interrupted——**禁止本地执行同一轮**（SW 可能已受理，本地重跑 = 双执行）；**禁止撤销候选**（B-01③；宽限保护同 §2.1.1） |
  | ③ 已受理 / attach | 收到受理 ack 或 route/attach 应答 | attach 已有任务（候选归他不建——§2.1.1 busy 同则；本视图若有残候选先走撤销协议） |

- **终态清理与回收（B-03 TTL 边界收紧保持；S'-03 边界见 §2.2.2）**：视图归并完成后经 **SW 五点自核验**
  确认（§3.3）才删镜像与 `omHostFinal:<taskId>`；无认领的**终态**镜像 24h 过期回收（惰性，§2.2.2）；
  **未确认归并的 omHostFinal 永不因 TTL 删除**（退出路径只有：核验通过删除 / 用户显式删除会话连带清理
  （§3.4，含墓碑）/ 用户显式放弃（§3.5）/ 步骤 4 策略单列且仍不含未确认项）；**未归的 omHostFinal 不因
  新 start 删除**（final-pending 拒绝，supersede 同事务豁免除外）。

**占用代维与交接（B03 保持；C-07 修订删键时机）**：托管期间 SW 以 5s 间隔代写现有占用键
`omOccupancy:<convId>`（协议与 chat-ui.js:473-504 一致，15s 过期判定天然兼容；SW 侧 viewId 用固定值
如 `sw-task-host`），**代维范围（C-07 修正，取代 v5 D:171）**：running / awaiting / **finalizing /
persist-failed 都持续代维**（非终态即有人在对结果负责，占用不提前释放）；**paused、终态即删键**
（N01：paused 释放占用让用户能发「继续」/新指令，§2.6 迁移表；终态释放同现状）。
**交接不删键**：`hold()` 句柄现有 `release()` 在引用计数归零时**直接删共享键**（occupancy.js:140-153）——
视图把占用让给 SW 走新增的 `relinquish()`——停本地心跳、引用计数归零但**不删键**，SW 的下一拍心跳
原键覆盖（短暂双写窗口以 last-writer-wins 收敛，视图侧不因半拍旧值误判）。判定兼容照旧：`isOccupied`
对 viewId 相同恒放行自己、对他视图照常判占用——原视图让位后托管会话照常显示占用条，写操作只读、
停止豁免见 §2.6。

### 2.2 保活与对账（B02）

- **保活明确为尽力保障**：存在 running/awaiting/paused/finalizing/persist-failed 任务期间，每 20s
  `chrome.storage.session.get` 心跳重置 SW 30s 空闲计时（MV3 事实：挂起的 fetch 读不重置计时，只有扩展
  API 调用算）。不承诺任务必活。
- **冷启动与重开对账（B02，次序固定；C-06 证明优先修订）**：①先查 `omHostFinal:<taskId>`——已存在即
  终态权威，镜像状态照它收敛，**禁止降级覆盖已完成终态**（ended 不被改写为 interrupted）；
  ②镜像非终态而内存无此任务（SW 曾被回收）→ **先读会话记录的已归并证明（C-06：answer.meta.hosted 的
  `finalAppliedSeq` + `done`）**：证明在场 → 按已归并终态收敛（**不写中断快照、不置 interrupted**——
  v5 此处会在归并完成后误再生成 interrupted 快照，修订记录 6）；证明不在场 → 镜像置 `interrupted` +
  按 §3 写中断快照（stopReason:'interrupted'，注记「后台宿主被系统回收，本轮已中断」；事件缓冲随 SW
  死亡丢失，快照只含镜像字段）；③**标 interrupted 的唯一条件：无镜像 + 无终态快照 + 无已归并证明 +
  SW 对 status 查询明确返回 found:false**——四者齐备才标，查询无应答（SW 死 / 重启中）不算
  found:false，按「后台恢复中」退避重试；④**中断快照没有正文字段时，视图归并保留原记录已有内容**
  （视图节流写入的部分正文），只追加中断注记——不因快照缺正文清空已渲染内容。
  ⑤**冷启动扫描（B-03）**：SW 每次启动扫 `omHostFinal:*` 键：镜像缺失或指向不存在任务 → 直接走 §3.3
  五点核验（浏览器重启清空 session 镜像后，Final 在 storage.local 存活，由此路径收敛）；核验不过
  （视图尚未归并）→ 保留待归并；**扫描先于一切中断判定**（C-06：Final 在场 = 终态权威优先）。
- **两类中断主体分立（B02 保持；孤儿条件按 C-01 收紧）**：①**SW 冷启动残留镜像**（镜像在场且
  非终态、SW 内存无此任务）：SW 对账收敛（上文②，含证明优先），置 interrupted + 写中断快照，
  走 §3 归并；②**视图侧孤儿**（镜像不在场，但落盘记录含 `answer.meta.hosted.taskId`）：视图 status
  查询得明确 found:false（**四条件齐备：无镜像 + 无 Final + 无已归并证明 + hostStart 不在宽限保护内**，
  §2.1.1）→ **视图就地**落「已中断」注记（保留已有内容，同④），不经 SW 快照、不写 omHostFinal，
  并**锁内同时清 answer.hosted 与 conv.hostStart**（恢复普通消息语义，B-01 孤儿处置修订）。
  **孤儿来源（v5 修订保持）**：候选写入后 SW 受理前崩溃 / 镜像写失败 / 受理后 SW 死亡且镜像丢失——
  撤销协议（§2.1.1）已把「明确拒绝 / busy / 回落」类候选回收，孤儿只剩 crash 与写失败两类，
  注定无终态可归并。两条路径的判据（有无镜像）与处置主体（SW / 视图）互不混用。
- **托管轮身份持久化**：镜像在 storage.session，整个浏览器会话期存活（SW 回收不清 session 存储）——
  跨 SW 生死识别未结束 answer 的锚 = `mirror.taskId` + `mirror.answerId` + `conv.hostStart`。
  视图打开会话时，对 `answer.meta.hosted.taskId` 存在且状态非终态的 answer 主动对账（status 查询，
  §4.1 L2 只读）。
- **三种连接态区分**：①Port 暂断 ≠ 任务停——视图重连重 attach 即可；②attach 3s 无应答（SW 死/重启中）→
  视图显示「后台恢复中」并指数退避重试，同时按镜像/对账态渲染；③任务不存在（status 回 found:false，
  C-04 合法应答）→ 视图按镜像终态处理（interrupted → 渲染已中断；ended → §3.3 归并）。
- **禁止自动重放**：任何态都不自动重发 prompt、不自动重放已执行工具（点击、提交、文件写入尤其）。
  恢复只到事件重放层（§2.3）；执行层的恢复只有用户显式「继续」（§7.3 S04，仅限 paused 轮）。
- **能力边界表（S-05 保持；C-03 增行）**：尽力保障的边界如实申报，实现与文档同源：

  | 边界事件 | 进行中任务 | 已完成未归并结果（omHostFinal） | 中断注记 |
  |---|---|---|---|
  | SW 空闲回收 | 20s 心跳尽力保活；回收即中断（对账②收敛，证明优先） | 不受影响（storage.local） | 「后台宿主被系统回收」 |
  | 浏览器重启 | 必中断；session 镜像清空，冷启动扫描⑤+ 视图对账兜住 | 不受影响；核验通过后删 | 同上（视图对账路径） |
  | 扩展更新（SW 重启） | 同 SW 回收 | 不受影响 | 同上 |
  | 存储写满 | Final 走降级写 / persist-failed（§3.2）；persist-failed 期间占用保持 | 降级快照（truncated 标记，不覆盖更完整正文 §3.2）或 persist-failed 申报 | 「存储空间不足，结果暂存后台」 |
  | 销毁窗口首跳直写（C-03） | 托管轮 pagehide 早退不写 | 非托管首跳直写为**豁免路径**（绕锁），陈旧副本对受保护字段的覆盖由锁后修复遍收敛（§2.6.1） | 不新增 |

  附：download_file 的 SW 限制措辞修正——受限的是 `URL.createObjectURL`（Blob 构造本身可用）。

#### 2.2.1 已归并证明优先（C-06 之子，对账面）

见 §2.2 冷启动对账②③与 §2.1.1 对账保护——凡「置 interrupted / 清 hosted / 追加中断注记」三条路径，
判定次序一律：`omHostFinal` 在场？→ 已归并证明（`finalAppliedSeq` + `done`）在场？→ hostStart 宽限？
→ SW found:false？**前两层命中即终止判定走终态收敛**，绝不落到中断分支。孤儿路径的完整次序表
在 §3.3。

#### 2.2.2 ACK 丢失与 TTL 的时间边界（S'-03 采纳）

**契约**：①**24h 是「下次 SW 运行时」的惰性回收，不是定时任务**——终态镜像与已确认归并镜像的 24h
过期回收，执行点 = 冷启动扫描 / 周期扫描 / 任意 attach / status 触发时的顺手清扫；不保证准时，
文档与实现同此措辞（v5「24h 过期回收」的定时暗示作废）。②**ACK 丢失 + 最后一个任务终态**的兜底链：
终态 → mergedAckPending 置位（Final 在 local）→ 无非终态任务 → 心跳停止 → SW 30s 后回收 →
下次任一 SW 启动的冷启动扫描⑤扫 `omHostFinal:*` → §3.3 五点核验收敛。该链路的保证强度 =「浏览器 /
扩展下一次启动 SW 时必收敛」，与「未确认 Final 永不 TTL 删」组合，结果不丢。③**周期扫描的存活前提
如实申报**：周期扫描（复用 20s 心跳）只在有非终态任务期间存在；最后任务终态后的收口不依赖周期扫描，
依赖冷启动扫描与视图打开触发。④测试组合车道：无第二视图 + 无其他运行任务 + ACK 丢失 + SW 回收重启
→ 冷启动扫描收敛（§5 单测）。

### 2.3 全量快照与增量补发（B09 / S02）

- **SW 独立维护完整归并态**：SW 内每个任务持一份权威渲染状态（content、steps、status、pendingApproval
  ——字段限 §2.4 白名单），事件应用时同步更新。**attach 应答 = 原子全量快照**
  `{snapshotSeq, content, steps, status, pendingApproval}`（与当前 seq 同点导出；期间新事件照常入缓冲）。
- 视图 attach 后：以快照重建渲染态，`lastApplied = snapshotSeq`，随后**只应用 seq === lastApplied+1 的
  增量帧**；重复帧丢弃。
- **500 帧缓冲只作快照之后的增量补发**，不是全量来源。v2 的「缺口 → 重发 attach 取全量快照（由
  buffer.slice 提供）」表述作废——buffer.slice 不是全量；**缺口的唯一正确处置 = 重新 attach 取新的
  原子全量快照**（重取后以新 snapshotSeq 为基线继续）。
- **`end` 帧（收尾帧）与 `persist_issue` 帧（失败通知帧）语义分立（C-07，修订 v5 D:230-233）**：
  - `persist_issue`：`{kind:'persist_issue', persistError:true, retriable:true, attempt}`——**非收尾帧**，
    Final 重试链在跑时发出；视图渲染「结果暂存后台，尚未落盘（重试中）」注记，**不清薄壳、不触发归并、
    不置终态**；SW 继续重试 + keepalive。多次重试多次发（attempt 递增）。
  - `end`：`{stopReason, error?, shotError?, settledMessage?, finalSeq, trailSummary?, recoveredAfterIssue?}`
    ——**只在 omHostFinal 持久化成功（全量或降级）后发出**；视图凭它收尾（含 §3.3 归并触发）；
    trail 按脱敏摘要走（B07①，原始工具轨迹不出 SW）。persist-failed 后恢复写成功 → 照发 end
    （带 `recoveredAfterIssue:true`），视图此时才收尾。**end 帧不存在「persistError:true」变体**
    （v5 D:445-447 作废——失败走 persist_issue，成功走 end，一词一义）。
- 测试：超 500 帧淘汰后首次接入（必须走全量快照路径）、重复 attach、快照期间来新帧、多视图并发
  迟到写（进 §5 单测清单）、persist_issue → 恢复 → end 的帧序断言（§3.2）。

### 2.4 审批协议（B07）

审批不是布尔问答——分支全保留，协议按「展示数据 SW 现算、决策视图回传、副作用 SW 统一执行」重构：

- **SW 生成脱敏展示数据**：gate/approve 产卡时 SW 按 name 从建好的 Map 查得工具对象（N04 同款，
  `BROWSER_TOOLS` 是数组），调其 `approvalText`/`approvalEffect`/`approvalDetail` 现算展示串，广播 payload
  （按 kind 完整字段映射见下）。**原始 args 不出 SW**：type_text 的 `text`、完整模型轨迹、执行绑定
  一律不广播；明细只含目标元素描述与已脱敏页面事实（敏感零回显边界保持在工具函数内，敏感硬拒 block
  在 SW 内短路、不出卡不广播——与现状一致，绝不放宽）。
- **三类出口数据白名单（B07①保持）**：①Port 事件帧——渲染必需字段（text 增量、tool_call 的
  name / args 摘要（经 summarize 脱敏）/ 状态 / 备注 / rowAction），type_text 的 `text` 原文不出；
  ②终态快照 omHostFinal——content / steps（同①白名单）/ stopReason / error / stoppedNote /
  finalSeq / guardHandoff；③模型上下文——不出 SW，无白名单问题。凡出 SW 的展示轨迹先过工具自带
  脱敏函数；v2 `end` 帧的 `trail` **改为脱敏摘要** `{stepsCount, toolsUsed[], attachmentsStripped}`
  （原始工具轨迹不出 SW）——与「禁完整模型轨迹出 SW」不再冲突。
- **红线 reason 类别化（B-07 修订，C-09 / S'-06 收窄适用域）**：现状依据——`cardText`
  （perm/runtime.js:502-527）只对 type_text 的**标题**脱敏（:515-517），**reason 是原样拼接**
  （:526-527 `${redLine.reason}${tail}`）；第 2 类 reason 内嵌命中词（redline.js:457-459
  「点击目标写着「${word}」」）；typeFacts 把输入文本放进 cues（browser-tools.js:442-444）——
  **输入恰为危险词时整句回显**。**类别化 reason 的适用域 = type_text 工具的第 2 类红线**
  （输入文本是模型产物的唯一工具；S'-06：全域替换会破坏 CN3 点击断言——click_element 的第 2 类
  reason 保持现状原样，因为点击目标文字是页面内容、不是 type_text 输入，不属回显集合 T）：
  type_text 第 2 类固定句「输入内容命中敏感操作规则，已拦下待确认」，**不含输入片段与命中词**；
  第 1 类（敏感页面）类别句照旧；第 3 类地址类照旧（地址不是输入内容）。verify-card-nav-guard.mjs
  CN3 断言（(c3.reason||'').includes('清空')）**保持通过、登记为不回退断言**（§5）。
  其余出口的零回显见 §2.4.1（C-09 统一口径）。
- **按 kind 完整字段映射（B-11 保持；C-12a 能力位收紧）**：v4 payload 字段表只列不 pin，卡面能力与
  字段供给脱节。逐 kind 钉死必带/可选：
  - `ask`：`{approvalId, taskId, kind, toolName, title, effect?, detailLines[], site?, sitePrivate?,
    targetText?, rememberable:true, siteAllowed: !!(site && !sitePrivate)}`——视图按 `rememberable`
    画「本对话不再询问」、按 `siteAllowed` 画网站行与「在本网站总是允许」（本机/内网无此项，
    照现约定；perm-card-logic.js:8-22 判定逻辑不变）；**gate-failed 编码为 kind:'ask' 时**
    `site`/`siteAllowed`/`rememberable` 一律缺省（无能力位——见 §2.4.2 校验）；
  - `redline`：`{approvalId, taskId, kind:'redline', toolName, title, reason(类别化安全文案，按工具域见上), targetDisplay?, site?, url?(第 3 类地址)}`——只有允许一次/拒绝，无 remember 位；
  - `forceConfirm` / `navConfirm`：`{approvalId, taskId, kind, toolName, title, effect?, requestedUrl(归一化展示串)}`——两钮卡无勾选（chat-ui.js:2627/:2636 卡面先例）；
  - `gate-failed`：`{approvalId, taskId, kind:'ask', toolName, title, detailLines[], note:'权限检查没有完成，这次按最谨慎的方式问你。'}`（固定文案，对齐 chat-ui.js:2491；无 rememberable / siteAllowed / site 字段）。
  视图渲染以 payload 能力位为准，不按 kind 猜按钮集。
- **分支保全**：ask 普通卡（含「本对话不再询问」勾选与网站行按钮组）、redline 红线卡（只有允许一次/拒绝，
  kind 驱动、永不记 remember）、forceConfirm、navConfirm 全在 kind 枚举内；block 不出卡（SW 内直接跳过该步）。
- **outcome×remember 真值表（B-11 表保持结构；命令形式按 C-12a 统一，见 §2.4.2）**：

  | kind | 动作 | remember=true | remember=false/缺省 |
  |---|---|---|---|
  | ask（有 rememberable） | allow | 执行 + 记会话级免审（见下） | 执行一次 |
  | ask（有 siteAllowed） | allow + site:true | 执行 + setSiteRule('allow') + 记会话级免审（对齐旧链两允许钮都消费勾选，chat-ui.js:2572-2585） | 执行 + setSiteRule('allow') |
  | ask | deny | **拒绝；remember 不生效**（旧链 done 仅 ok 记，deny 从不记） | 拒绝一次 |
  | redline / forceConfirm / navConfirm | 只 allow / deny（remember / site 传了即 invalid） | — | 执行 / 拒绝 |
  | ask（gate-failed，无能力位） | allow 带 remember 或 site | **`approval-invalid`**（能力位缺失） | 执行一次 |

  **会话级免审生命周期（修正 v4「task.allow 随任务终态清除」，保持）**：SW 持 `convAllows: Map<convId, Set<toolName>>`
  ——「本对话不再询问」是对话级跨轮语义（旧链 toolAllow 即 convId→Set，chat-ui.js:2402/:2405 视图内存），
  托管对应物存 SW：跨轮存活、conv 删除时惰性清理、**SW 冷启动丢失 → 回落「问一次」**（丢失方向是变严
  不是变松，如实申报，§2.2 能力边界表）。本轮内 task.allow 同义沿用。
- **审批无超时**：任务保持 awaiting（在 20s 心跳保活范围内），任一 attach 视图可作答，任一视图 stop 即按
  stopped 终态收口；不做自动超时或自动拒绝。
- **副作用统一 SW 执行（C-12a 顺序定死）**：site 授权副作用（setSiteRule('allow') + touchSiteRule，失败只
  放行本次文案同现约定）与 convAllows 记忆只在 §2.4.2 的**原子校验通过后、且 decide 是先落定指令**时
  发生（stop 与 decide 并发次序见 §2.4.2）。视图侧不再为托管轮直写授权。
- **attach 全量状态含当前待审批请求**：重连视图立刻重画卡，不丢审批（含出卡定版 target，§2.5.2）。
- **bypass 撤销自停 + 首执前复查（B07②保持）**：SW 监听 `chrome.storage.session.onChanged`，
  `omBypass:<convId>` 被删 → abort 对应托管任务（等价于视图里「切回每步审批即停本轮」语义，
  chat-ui.js:5305-5329；不依赖原视图存活）；受理 start 之后、**首次执行之前**复查 bypass 档
  （对齐 chat-ui.js:2091-2096 启动前二次读取——视图发送后档位可能已变）；撤销只中止以该权限启动的任务。
- **视图渲染（N04 保持）**：本地工具对象**按 name 构建 Map 查取**（tool-loop.js:126
  同款模式；`BROWSER_TOOLS` 是导出**数组** browser-tools.js:1018，不是可索引对象；SW 侧与视图侧
  同款建 Map；函数不跨 Port），复用既有 askToolApproval/askRedlineApproval 卡渲染；托管卡不写本地
  toolAllow/navGuards（SW 持有）。

#### 2.4.1 六出口零回显口径 v2（C-09 专属小节）

**解冻条件对齐**：①明确零回显约束的数据来源口径；②跨工具、跨帧、最终累积数据统一处理；
③实际同值传播测试；④固定文案误报独立处理。

**口径定义（解冻①）**：零回显**按数据来源约束，不按任意输出字符串约束**。受约束对象 =
`T` = 本轮全部 type_text 调用的 `text` 原文集合及其**逐字前缀派生串**；断言单元 = 各出口的
**最终组装串**（跨帧拼接后、跨工具累积后的完整文本），不是单帧单字段。`T` 中长度 < 8 字符的值
不做断言（短串不可判来源，误报控制；敏感输入硬拒路径不受此限——block 短路根本不出卡）。

**统一处理单点（解冻②）**：SW 组装层 `scrubEcho(finalText, T)`——所有出口数据在**离 SW 前**按出口的
组装口径过 scrub：命中（含 T 任一值）→ 该片段替换为「（已隐藏）」。覆盖矩阵（R5 六出口逐一）：

| 出口 | 组装口径 | scrub 落点 |
|---|---|---|
| Port 事件帧 | 正文增量**拼接后累积串**；tool_call 的 title + detail（buildDisplayArgs 后）；tool_call_update 的 title + result | ①正文：**增量滞回一帧发射**（SW 缓冲第 n 段、发射第 n 段前已持有第 n+1 段开头，跨段拼接必落入同一检查窗口——R5 实测「两段各过各检、拼接含输入」由此闭合）；命中已发出序列不可撤回 → 发 `{kind:'echo_scrub', fromSeq, text}` 重绘指令，视图按 fromSeq 截断重绘（render.js 重放路径既有）；②工具摘要：每帧 scrub + **同值传播检查**——T 中值作为**任意工具参数值**出现（wait_for 的等待文本、manual_step_required 的 note 等 args 派生串）即入 scrub 集合（R5 实测通道 (a)「type_text 后 wait_for 等待文本复现输入」由此闭合） |
| 审批卡 DOM | 卡 title / reason / detailLines 组装串 | reason 类别化（工具域限定见上）+ detailLines scrub；**固定文案白名单独立处理**（下条） |
| session 镜像 | pendingApproval.title + lastError 自由文本 | title 照白名单口径；`lastError` 等自由文本统一 scrub（R5 指认的未定义面由此定死） |
| attach 快照 | 累积 content + steps 全量组装串 | 全量 scrub（含跨工具累积） |
| 事件流重放 | 视图重放已收事件 | 重放前按出口同口径再 scrub 一次（防御重放侧新拼接；正常路径事件已净，此处为纵深） |
| omHostFinal | content + steps + error 全量组装串 | 全量 scrub（R5 指认「后续还会归并进会话」的最终累积由此覆盖） |

**固定文案误报独立处理（解冻④）**：`FIXED_COPY_ALLOWLIST` 常量表登记全部固定文案句
（TYPE_TEXT_MESSAGES.sensitive、approvalDetail 固定操作说明如「先清空原有内容再输入（默认）」
browser-tools.js:1559（含「清空」）、NAV_MESSAGES 固定话术、红线类别句等）。**scrub 与断言都先剥离
白名单句再检查**——白名单句是代码常量、不含输入数据，「碰词」≠「回显」（R5 明示须分立处理）。
白名单只收**纯代码常量句**；任何含运行时插值的模板串不得进白名单（插值部分照 scrub）。
test-type-text-unit.mjs:614 既钉的 approvalDetail 明细串（含「不清空原有内容，在现有内容后追加」）
在白名单内，既有断言不翻转（S'-06）。

**实测基线承认**：R5 用当前 `judge()` 复核——第 2 类 reason 含完整输入、标题不含（固定 reason 能堵
直接泄漏）；本节在「类别化 reason + 单点 scrub」之上补齐跨工具 / 跨帧 / 累积三个通道。

**测试（解冻③，实际同值传播）**：§5 验收 14 扩为四车道——①输入恰为危险词 → 六出口零出现（原有）；
②**同值传播**：type_text(text=X) 后 wait_for(text=X) → X 在六出口全部组装串零出现（新）；
③**跨帧拼接**：mock 模型把 X 拆两个正文增量 → 拼接后出口零出现（滞回窗口生效；echo_scrub 重绘路径
断言）（新）；④白名单句出现不算泄漏：approvalDetail 含「先清空原有内容」类固定句 + 断言仍绿（新）。
CN3 点击 reason 含「清空」的既有断言单列不回退（类别化只限 type_text 域）。

#### 2.4.2 审批原子校验与统一授权命令（C-12a 专属小节）

**解冻条件对齐**：①按当前待审批对象 kind / 能力位 / 存活状态原子校验；②统一授权命令形式；
③stop 与授权副作用顺序定死。（resume 代次 = C-12b，落 §7.3。）

**机制**：

- **原子校验（解冻①）**：视图 `decide {approvalId, taskId, action, remember?, site?}` → SW 在每 conv
  串行临界区内一次完成四项校验，全过才结算，任一不过按列拒绝：
  1. **存活**：approvalId 仍待答（pending 在场）→ 否则 `approval-gone`（视图静默撤卡，现状保持）；
  2. **kind 一致**：`action ∈ {allow, deny}` 对一切 kind；pending.kind 决定允许的附加位；
  3. **能力位**：`remember:true` 需 `pending.rememberable===true`；`site:true` 需
     `pending.siteAllowed===true`——**gate-failed 编码的 ask 卡两类能力位皆缺省**，带任一附加位即
     `approval-invalid`（不消费待审批请求，请求保持 awaiting 可重答——B-11 机制保持）；
     redline / forceConfirm / navConfirm 带 remember 或 site 同为 `approval-invalid`；
  4. **对象一致**：decide.taskId === pending.taskId（防跨任务误投）。
  **`approval-invalid` 不消费待审批**（B-11 保持）：请求保持 awaiting，同/他视图可立即重答。
  v4 曾有、v5 真值表丢失的「ask 能力位校验」由第 3 条恢复（解冻条件点名项）。
- **统一授权命令形式（解冻②；清除 S'-07 D:291 残留）**：decide 命令只有
  `{action:'allow'|'deny', remember?:true, site?:true}`——**废除 `allowSite` / `allowRemember`
  两个旧 outcome 名**（v5 D:291「副作用统一 SW 执行：allowRemember / allowSite+remember」一并改写）。
  语义映射：旧 allowSite = `allow + site:true`；旧 allowRemember = `allow + remember:true`。
  SW 副作用按位组合：site:true → setSiteRule('allow') + touchSiteRule（失败只放行本次，文案同现约定；
  本机/内网 `sitePrivate` 卡上无此钮，能力位天然缺席）；remember:true → 写 convAllows。
- **stop 与授权副作用顺序（解冻③）**：stop op 与 decide 同入每 conv 串行队列，天然全序，契约定死：
  **stop 先落定** → 任务已终止收口，随后到达的 decide 一律 `approval-gone`，**授权副作用不发生**
  （setSiteRule 不写、convAllows 不记——终止后不产生新授权）；**decide 先落定** → 授权副作用已发生
  （规则已存），stop 随后照常收口本轮，已存规则保留（用户明确点过「总是允许」）。
  tool-loop 循环层的 aborted-after-approve 检查（tool-loop.js:257）不受影响（那是结算后的执行层）。
- **迟到/重复 decide**：`approval-gone`，现状保持。

**被修改契约条款（旧→新）**：v5 D:273-274「`decide {approvalId, taskId, outcome, remember?}`」→
`{action, remember?, site?}`；v5 D:281-284 真值表的 outcome 列名（allow / allowSite / deny）→
action × 附加位；v5 D:291 allowRemember 残留 → 删除；v5 D:282「ask 一律列出 allowSite」→
siteAllowed 能力位在场才可能合法（gate-failed 不可能）。**状态机影响**：awaiting 态新增
invalid 重答环（不变机制，位校验收紧）；**数据模型影响**：pendingApproval 载荷增加
`rememberable`/`siteAllowed` 显式位（§2.4 字段映射已列）。

### 2.5 托管感知导航放行（B06，登记项）

现状事实：宿主判定是模块全局 `navHostProvider`（browser-tools.js:107-116，**缺省 'sidepanel'**），
chat-ui 每视图注册（chat-ui.js:143）；三处卡宿主拒绝判 `currentNavHost() === 'card'`：
open_tab `target:'current'`（1234-1235/1251）、click `on_same_tab:'navigate'`（1414-1415）、
extract 配方 `next.click`（1766-1767）。焦点失效标记在视图侧（chat-ui.js:2433-2454 markBindAway），
Port 传出的副本改了不回传（此句仅描述**现状事实**；托管轮的执行绑定不出 SW、无副本回传问题——
v5 D:310 曾被误读为设计契约，S'-07 已澄清，本版保留现状描述并显式标注「现状，非托管设计」）。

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
- **焦点失效与绑定复核移 SW（B06；B-10 闭合保持）**：托管轮审批期间 SW **逐任务**挂焦点监听——
  **`tabs.onActivated` 与 `windows.onFocusChanged` 都挂**：现行语义就是双监听（chat-ui.js:2438-2451
  armFocusWatch 两个都加，browser-tools.js:164-172 reviewNavBind 对 focusedAway 直接拒绝），且
  **窗口切换不触发任何 tab 事件**——只挂 tab 事件会漏「用户切到另一个窗口」这一最常见的失焦。
  任一焦点变化（tab 激活切走、窗口焦点切走）或 `tabs.onUpdated` 导航离开 → 该任务待审批
  bind.focusedAway = true。**结算时序（B-10，R5 核验闭合，逐字保持）**：审批结算（decide 处理完毕，
  allow/deny 均算）**只解除该任务的监听，不清失焦标记**——现状即如此（chat-ui.js:2581 结算处
  disarmFocusWatch 只拆监听；focusedAway 不清），且必须如此：`approve()` 先于 `tool.run` 返回
  （tool-loop.js:249 → :273），run 内复核（reviewNavBind 拒 focusedAway）依赖标记存活；
  v4「结算解除监听与标记」若实现会放掉 run 复核，作废。标记对本次 decision **不可逆**：allow 后 run
  复核照样读到失焦 → 拒导航（与旧链语义一致）；标记在复核消费后或本次调用废弃（deny / 步骤取消）才清。
  复核读 SW 侧权威；**执行绑定不出 SW**（Port 只有专用展示字段，见 §2.4 字段映射；bind 对象本体
  留 SW，复核全在 SW 内做）。非托管路径的焦点监听与原绑定复核（chat-ui.js:2438-2451）**原样保留**。
- **保留不动**：导航确认卡本身、目标身份核验、重试账本、跨域阻断。guardNewTabs 护栏内部现状已是
  **调用级闭包 + finally 拆监听**（S06 修正 v2「模块级全局需实例化」的误判）——**不做实例化重构**；
  所有权仲裁改造见 §2.5.1（不改闭包结构，加仲裁回调）。
- **hosted 能力单一配置源（S-01，R5 核验闭合，保持）**：托管能力开关必须同时驱动**四个面向模型的出口**，
  漏一处即宣传了做不到的能力：①系统提示 `buildToolsSystemPrompt({hosted})`；②工具定义
  `buildHostedToolDefs`（§1 契约）；③审批明细——`approvalDetail` 的 linkLines 把「链接目标……直接读取
  进结果」写给用户看（browser-tools.js:536），hosted 轮该行换能力限制句；④工具结果提示——
  `SHOT_HINT_TEXT`（browser-tools.js:627-628 注入工具结果、viewport.js:135-136 导出）建议模型用截图
  工具，hosted 轮（capture_viewport 不在 HOSTED_TOOLS）改为「截图在本任务不可用；确需画面请用
  open_tab + 读取」。四出口一致性进 §5 单测（同一 hosted 布尔驱动，逐出口断言文案不含被排除工具的
  能力宣传）。
- **系统提示分模式**：TOOLS_SYSTEM_PROMPT（browser-tools.js:1989）抽
  `buildToolsSystemPrompt({hosted})` 纯函数：托管轮不出现「页内聊天卡里的任务会随宿主页销毁中止」句，
  改为「本任务在后台运行，宿主页跳转不会中断它」。
- **登记项申报**：本接线落地提交在提交信息中显式申报（编排登记项 1）。

#### 2.5.1 同 tab 守卫共同仲裁与清理句柄（C-10 专属小节）

**解冻条件对齐**：①所有可能操作同一目标 tab 的护栏进入共同仲裁范围（本设计选「共同仲裁」，
不选「拒绝混合并发」）；②工具经自身 finally 或宿主可调清理句柄保证监听实际拆除；③测试检查监听
数量与真实副作用。

**现状与 v5 残点**：guardNewTabs 的 onCreated 过滤**只有 openerTabId 维度**（browser-tools.js:681），
处置在 onCreated（:682-691 block 即关）与 finish（:714-740），监听自拆在 finally（:739-742）——没有
任务维度：同 sourceTabId 两个任务并发时两个守卫收同批 onCreated，B 的 block 会关掉 A 正在读取的标签页。
v5 已立所有权表（Map<sourceTabId, taskId>）但 **D:370-371 明确旧链不经过此表**——A 托管（SW 表）+
B 旧链（知识库回落）混合执行时 B 的配方守卫仍会关 A 的目标（R5 实测场景）。且配方工具在 :1770 创建
局部 `guard`、:1885 才 finish，中途抛错时 task-host 外层 finally 释放 Map 所有权却拿不到工具局部变量，
**监听未拆**（R5 实测场景）；v5 D:365-366（监听拆除后才释放）与 D:368-370（异常直接释放）互斥无交接契约。

**机制**：

- **共同仲裁域在 SW（解冻①）**：所有权表唯一一份，在 task-host：`guardOwners: Map<sourceTabId,
  {taskId, owner:'hosted'|'view', queue:[]}>`。**旧链的 guardNewTabs 安装点同样经仲裁**——
  guardNewTabs 增加可选 `arbitrate` 回调参数 `{acquire(sourceTabId, owner): Promise<{handle}>,
  release(handle)}`：托管轮由 task-host 直接注入（进程内调用）；**旧链由视图侧注入远程实现**——
  `acquire` 经 `chrome.runtime.sendMessage({type:'om:guard-arb', op:'acquire', sourceTabId})` 问 SW
  同一张表（登记 owner:'view:<viewId>'），SW 授权（入表或入队）→ 视图才安装护栏；
  SW 不可达（3s 超时 / 消息失败）→ 视图回落**视图内本地 Map 互斥**（同视图内仍互斥；跨视图混合窗口
  此时 SW 必死、托管任务必已死（§2.2），无 A 托管可撞——边界如实申报）。**语义不变量**：
  同一 sourceTabId 同时至多一个活跃护栏窗口（托管 + 旧链合计）；第二请求排队；队列可被 stop 取消。
  旧链点击步骤本就经审批卡，一次异步仲裁不破坏时序；旧链**不传 arbitrate**（历史调用方 / 单测桩）→
  行为逐字节不变（向后兼容开关参数）。
- **清理句柄（解冻②；D:365-366 vs D:368-370 冲突的交接契约）**：guardNewTabs 返回值升级为句柄
  `{finish(): Promise<void>, active: boolean}`（finish 幂等——二次调用 no-op；内部 = 拆监听 + 终态处置，
  即现 finally 内容的显式化）。**task.cleanup[] 登记**：工具执行入口（click_element / type_text submit /
  extract_click_collect）安装护栏后把句柄 push 进 `ctx.state.taskCleanup`（托管 = SW 任务对象字段；
  旧链 = 视图轮状态对象）。**三重保证**：①工具自身 try/finally 调 finish 并从列表移除（配方循环
  :1885 的顺序调用保持，另加 finally 兜底）；②task-host 的 per-step finally 遍历 `task.cleanup[]`
  对每项调 finish（幂等，漏网监听被拆）；③任务终态路径（stop / supersede / 对账中断）同样遍历兜底。
  **释放时序统一（取代 v5 D:365-366/D:368-370 双轨）**：所有权释放 = **finish 完成（监听已拆）之后**；
  异常路径不再「直接释放」——异常路径 = 清理句柄 finish（拆监听）→ 释放所有权，同一时序。
  **资源交接契约**：句柄一经登记，宿主随时可调；工具不得在 finish 后再使用守卫（active 标记挡）。
- **入队与出队**：安装护栏**之前** acquire（排队）；出队触发 = finish 完成 / 步骤异常（经句柄收尾后）/
  stop / 任务终态——与 v5 B-08 出队规则一致，扩展到旧链登记项。

**被修改契约条款（旧→新）**：v5 D:370-371「旧链（非托管）不经过此表，行为不变」→ 旧链**经远程仲裁**
（行为不变量保持——单护栏时无感；并发时被排队，这正是闭合点）；v5 D:368-370「异常直接释放」→
异常经清理句柄收尾后释放。**测试（解冻③）**：监听数量断言（守卫内部监听计数桩 / chrome.events
注册计数）+ 真实副作用（配方中途异常注入后，同源新开标签页不被旧守卫关闭；混合执行 A capture +
B 旧链配方 → B 排队等 A finish，B 不关 A 的目标标签页）。

#### 2.5.2 点击身份出卡定版与单注入核验（C-11 专属小节）

**解冻条件对齐**：①出卡前固定与展示目标同一份身份；②执行时在同一次注入中检查文档、元素及编号，
再点击；③明确自动放行路径的身份复核；④失效重试强制绕过已有免审规则重新确认。

**机制**：

- **出卡时定版（解冻①，取代 v5 D:348-349「审批通过时 SW 记录目标元素身份」）**：R4 竞态恰在出卡与
  通过之间——批准时才读 DOM，重排后的新元素会成为核验基准。v6：gate 产卡（ask / redline）时 facts
  已带回点击目标探针 bind（runtime.js:349-356：bind 形状 `{tabId, docId, gen, elemToken, desc}`，
  ask / redline / run 三种结论统一携带）——**decision.target 在产卡时刻即冻结**进待审批请求
  （pendingApproval.target），卡面展示的目标描述与执行核验基准 = **同一份冻结对象**；审批通过后 SW
  用出卡那份 bind，绝不批准时现读 DOM。attach 重画卡（§2.4）携带同一 pending（含 target），重连视图
  展示与后续核验仍同源。
- **单注入核验（解冻②）**：v5 的「SW 侧检查一次 + 异步注入 clickByRef」两段式仍留重编号窗口
  （检查与注入之间页面可再变）。v6：clickByRef 增加 hardened 路径（**对齐 typeByRef expect 先例**，
  injected.js:692-710：第 5 参 expect 非空即走复核序），第 4 参扩为
  `expect = {ref, elemToken, docGen}`，**同一注入函数体内**按固定次序核验后点击：
  ①**文档代次**：isolated world `__omState.docGen === expect.docGen`（snapInteractive 注入快照时写入
  该标记；整页导航后新文档无此值 / 值不同 → 直接拒）——文档级重排 / 跳转检测；
  ②**元素存活 + 身份成对**：`data-om-ref` 当前编号 === expect.ref 且元素 isConnected 且
  `__omState.elems` WeakMap 记录的 `{token, ref}` 与 expect.elemToken 成对一致（对齐 typeByRef
  ②身份步骤 :703-706）——元素级替换 / 编号重排检测；
  ③全过 → **同函数体内继续执行点击**（合成事件序列，现状不变）；任一不符 →
  `{ok:false, error:'identity-changed'|'ref-stale'}`，**零点击**。SW 侧不再有「先查后注」的两段式执行前
  检查（tabs.get 复核目标标签页存活保留——那是标签级，非元素级）。
- **自动放行路径身份复核（解冻③）**：bypass / 会话免审 / 网站规则「总是允许」走 decide AUTO_RUN
  （decide.js:134-135）直接 run、不出卡——没有出卡定版对象。v6：**auto-run 的点击在 gate 时同样取得
  probe bind**（runtime.js:351-356 三种结论统一携带——auto-run 结论也带 target），SW 把它作为执行核验
  基准（等价出卡定版，无卡可出但版本时点 = gate 时刻）；run 时同一单注入核验。**核验不符 →
  强制重新确认**：该步转 ask 出卡（卡面注明「页面已变化，请确认新目标」），**本次绕过既有免审规则**
  （convAllows / 网站规则「总是允许」/ bypass 对这一步不适用——decide 层在身份不符分支强制回
  ask，AUTO_RUN 查表短路对身份失效重试不生效，闭合 R5 实测「记住授权 → decide 直接 run」与
  v5 D:351「重新走审批」的矛盾）。
- **失效重试的免审绕过 = 强制（解冻④的回答）**：身份核验失败的后续尝试（模型重新快照后重试同一
  目标）**一律重新出审批卡**，不受任何已记住授权豁免——核验通过后该轮恢复既有授权语义（后续新步骤
  照常 auto-run）。这是「变严方向」的例外，如实登记 §8 语义翻转清单。
- **不引入任务隔离引用映射**（v5 保持）：快照 DOM 共享、无法无害隔离——B 阵营否决 v3 隔离方向；
  单注入身份核验是等价闭合，此裁定显式申报。

**被修改契约条款（旧→新）**：v5 D:348-349「审批通过时 SW 记录目标元素身份 bind……run 执行前同款
三重复核」→ 产卡定版 + 单注入核验（执行前不再有 SW 侧元素级复核段）；v5 D:347-349 的「重取快照按
gen/docId/elemToken 比对（browser-tools.js:1570-1585）」表述**改写**：那是 type_text 现状的复核链
（执行端读取**闸门时定版的 bind**，注入端做身份复核，不重新快照、不产生重新编号）——S'-07 澄清，
v6 契约与该现状一致并扩展到 click。**测试**：出卡后重排（测试注入重排元素 + 再次快照）→ 获批执行拒
`identity-changed` 零点击；docGen 失配（模拟导航）拒；auto-run + 身份不符 → 出审批卡且记住的免审
本次未生效；核验通过 → 点击成功。

### 2.6 视图薄壳与 pagehide

- 托管轮视图 streaming 对象：`{kind:'hosted', taskId, persistStopped(note)}`——persistStopped =
  发 `stop` op（SW abort + 终态按 stopped 落盘）+ 本地 abort（撤审批卡、结束本地渲染循环）+ persistNow(true)。
  停止按钮、setStreamingUi、send() 门控（streaming.kind !== 'agent' → stopLlmTurn）对 hosted 同样生效。
  **停止可达性显式保障（B07③保持）**：SW 代写占用会让视图 `syncOccupancyUi` 禁用 R.send
  （chat-ui.js:496-503），而 R.send 兼任 LLM 轮「停止」键（setStreamingUi，chat-ui.js:1831-1837）
  ——托管会话的占用禁用**豁免发送钮**（占用只读守卫放行 stop 语义），任一 attach 视图都能停；
  该会话其余写操作（改名 / 删除 / 切引擎 / 换模型 / 发送新消息）照常只读。
- **paused 权限迁移表（N01，保持；C-07 修正占用行）**：paused 即**释放占用**（paused 无人在跑，
  模型轮已停；**finalizing / persist-failed 不在此列——非终态占用保持**，§2.1 / §3.2）：

  | 维度 | running / awaiting / finalizing / persist-failed | paused | 终态 |
  |---|---|---|---|
  | SW 占用（omOccupancy:<convId>） | 持有（写禁用生效；R.send 停止豁免） | **释放** | 释放 |
  | 视图输入框 | 禁用（占用只读） | **可用** | 可用 |
  | R.send 语义 | 「停止」（豁免占用禁用，上文 B07③） | **发送**（发「继续」或全新指令） | 发送 |
  | SW keepalive 心跳 | 保（finalizing/persist-failed 维持重试链，§3.2） | 保（持 guard 与完整历史，§7.3） | 停 |
  | 流式门控 | stopLlmTurn → stop op（persist-failed 期间停止 = 终态 stopped，§3.2） | 正常 send 路径（§7.3 supersede / resume） | 正常 |

  §2.1「占用代维」的删键时机同步为「**paused、终态**即删键（finalizing / persist-failed 代维）」。resume
  与全新指令并发到达 SW：按 §2.1.2 route 串行事务**原子仲裁**——先收 resume（`start{resume:taskId}`，
  S05 优先）则后续新指令按 attach / supersede 应答；先收新指令则旧 paused 置 superseded 终态（guard
  随任务废弃）再开新任务——两请求**不双受理**。
- **pagehide 托管早退**：chat-ui.js:5455-5473 头部加 `if (streaming?.kind === 'hosted') return;`
  ——托管轮不取消不落「已中断」（SW 继续跑、终态走 §3）。两条非托管 pagehide 路径（agent / llm）
  语义与断言原样保留（S01），**且按 §2.6.1 保持首跳直写形态**。

#### 2.6.1 销毁路径首跳豁免与锁后修复（C-03 专属小节）

**解冻条件对齐**：①销毁路径设计可在首跳提交的持久化交接机制；②由可继续存活的主体完成后续锁内
归并；③保留现有两条浏览器回归断言；④不涉及 SW 写 conversations（owner 禁令——本节全程视图侧）。

**现状事实（源码注释记录的浏览器实测）**：iframe 销毁窗口只有一跳 IPC 来得及——pagehide 里单发
`storage.set` 能落，先 get 再 set 的链式写落不下（chat-ui.js:2054-2058 注释原文）；agent 路径要求存储写
排在 cancel 之前（:5456-5462 注释：cancel 的 WS 帧会插到存储写前面挤掉它）。两条 pagehide 路径的
现状实现 = **单跳整记录直写**（LLM :2070、agent :2870），不经任何锁。

**冲突与裁决**：§3.1①「凡写 conv 记录一律经统一锁」若覆盖这两处，锁回调 / 锁内 get 在销毁窗口内
来不及完成 → 中断正文与 stopped 标记丢失（LLM），中断正文与元数据丢失（agent）——破坏已验证落盘
路径与两条回归断言。**裁决：首跳豁免 + 锁后修复**（写侧修订申报 §8）：

- **首跳豁免（解冻①）**：两条非托管 persistStopped 的 **pagehide 调用点**保持现状单跳直写**逐字节不变**
  （写 payload = 濒死视图内存整记录 + stopped 真值；**这就是交接机制**——首跳提交的就是「终局意图 +
  尽力正文」）。豁免范围收窄枚举（防止旁路扩散）：仅 `pagehide` 事件处理器内的
  `persistStopped` 两处（chat-ui.js:5456-5462 agent、:5467-5472 LLM）；**正常 stop 按钮 / 开关关闭等
  非销毁 persistStopped 走统一锁**（§3.1①）——同一函数按调用时机分流：pagehide 参数
  `persistStopped(note, {fast:true})`。
- **锁后修复遍（解冻②）**：可继续存活主体（任一视图的 `loadConversations()` 打开会话后、
  `retryUnsavedSaves()` 周期重放前、options 容量面板加载后）对刚加载的记录跑 `repairPass(conv)`，
  全程在 §3.1 锁域内**只写、不改写非保护字段**：
  1. 对每个带托管身份或已归并字段的 answer：`omHostFinal:<taskId>` 在场而 `finalAppliedSeq` 未应用
     → 按 §3.3 幂等归并重放（首跳直写若以陈旧副本冲掉了已归并内容 / hosted 字段，此处从 Final
     权威重建）；
  2. answer 缺 hosted 字段而 SW status 查得任务在场（taskId 从 SW 镜像 / conv 记录其他证据获得——
     首跳陈旧副本早于候选创建时可能整字段冲掉）→ **SW 权威重绑**：按 SW 镜像的
     {taskId, answerId, status} 锁内补回 hosted 字段（SW 只读提供事实，写由视图做——红线不破）；
  3. 两类证据都不在（无 Final、SW found:false）→ 走 §2.2 既有孤儿 / 对账路径。
  修复遍幂等（重放归并有 done + finalAppliedSeq 挡重），无 Final 无 SW 证据时零写入。
  **无人修复的边界**：全部视图关闭且 SW 死亡期间发生首跳冲覆盖 → 修复延迟到下次任一视图打开；
  期间用户可见层 = 上次首跳直写的记录（中断注记正确、可能有受保护字段缺）——如实登记能力边界表
  （§2.2 增行已列）。
- **两条浏览器回归断言保持（解冻③）**：verify-card-nav-guard.mjs §3b pagehide 探针（:524-559，
  pagehide / visibilitychange 落 storage.session 的探针 + 同页跳转）与 agent 段中断落盘断言
  （:632-638：ans.stopped===true、正文含「宿主页面跳转，本轮任务已中断」与「mock agent：任务进行中」、
  meta.agent.agentId==='claude-code'、bridge cancel 可见）——**语义不变，v6 不新增这两段的断言翻转**；
  §5 新增的是修复遍收敛断言（首跳后模拟陈旧覆盖 → repairPass 恢复受保护字段，验收 16⑥）。
- **红线申报**：本节不涉 SW 写 conversations；「写侧收窄」申报在 §8 流式持久化模型行更新
  （首跳豁免 + 修复遍）。

**被修改契约条款（旧→新）**：v5 D:408-410/424-435「两条 persistStopped 直写改走统一锁」→
**pagehide 两处保留首跳直写（豁免），非销毁调用点走锁**；v5 D:479「死亡视图 writeChain 遗留写……
该直写路径经 B-02① 纳入统一锁」→ 限定于**节流链在途写**（非 pagehide 首跳）；v5 D:623 §6 矩阵
「非托管 pagehide 既有两条断言原样保留」保持并强化（首跳形态被显式保留）。**测试影响**：
test-occupancy-unit.mjs:397-440（pagehide 清键、写入口守卫）不变；新增 repairPass 单测。

## 3 存储层契约与终态生命周期（B02 / B03 / B04 承载面）

### 3.1 存储层写一致性契约 v2（C-02 / S'-02 专属小节）

**解冻条件对齐**：①明确记录、受保护 answer、顺序索引的共同不变量；②规定跨会话索引并发更新方式；
③增加重载后的可发现性断言（仅检查底层记录键存在不够）。

**共同不变量（解冻①，I1-I4）**：

- **I1 键-索引对偶**：`conversations` 记录存在 ⇔ 索引含其 id（现状已基本成立：saveConversations
  索引写先于移除，conversations.js:261/:272-273；但差集删除路径按列表差集判定，不读记录内容——
  保护缺口见 I2）；
- **I2 受保护记录全量保留**：判定谓词 `isProtectedRecord(record)` = items 中任一 answer 带
  **托管身份**（`meta.hosted.taskId`）或 **finalAppliedSeq** 或 **accepted 态 hostStart** →
  差集删除**跳过移除且索引保留**（记录与索引同保，I1 不破）；非受保护记录照旧移除 + 出索引
  （test-capacity-unit.mjs:262-286「从列表消失 = 删除 + 索引更新」pin 保持——差异只对受保护记录生效，
  S'-06 语义翻转⑭）；
- **I3 受保护 answer 完整性**：受保护记录的 items 里**整条 answer 缺失**（陈旧副本只带了部分 items）
  → 锁内从记录存储副本回插该 item（缺失整条才回插，字段级冲突仍走真值归并 B-02②）；
- **I4 索引增量合并**：索引更新**与已存索引合并**（set 并集 / 保留额外键），不按本次列表重建——
  重建会把并发视图刚写入的他 conv 索引项洗掉（跨会话并发窗口）。

**跨会话索引并发更新方式（解冻②，S'-02）**：新增 **Web Lock `vela-index`** 作为索引唯一写者闸；
**全局锁序**（任何代码路径取得多锁必须按此序，违反序即实现错误）：`vela-migration → vela-index →
vela-conv:<id>`（migration 现状已在 purgeFromOldTable 用 MIGRATION_LOCK，conversations.js:73-88；
vela-conv:<id> 现状 updateConversation :292）。**不可重入约定**：锁回调体内禁止再请求任何 Web Lock，
只调**无锁内部函数**（restoreFromBackup 的注释警示「调用前必须已持有锁」，conversations.js:332-333
——本契约把它升级为全模块约定：对外 API 各自取锁，内部 `xxxLocked()` 无锁版供已持锁路径复用）。
跨会话并发（双视图同时各写各的 conv）在 vela-index 串行化索引段，记录段按各自 vela-conv 并行——
写放大可控（索引段只是 getIndex/合并/回写）。

**写路径全覆盖（v5①「凡写必经锁」的落地清单）**：

| 路径 | 现状 | v6 |
|---|---|---|
| updateConversation（:289-308） | vela-conv 锁内记录+索引原子（:303） | 保持；真值归并钩子接入（受保护字段比较规则） |
| saveConversations 差集删除（:240-284） | removeIds 按列表差集，**不读记录** | vela-index + 各 vela-conv 锁内逐记录读：isProtectedRecord → 跳过（I2）；否则移除 + 出索引（I4 合并） |
| deleteConversation（:312-321） | **无锁直删** | 纳入 vela-conv 锁 + §3.4 治理序（abort-first / 墓碑） |
| restoreFromBackup（:329-376） | 自取 MIGRATION_LOCK，注释警示不可重入 | 契约化：锁序首位；锁内只调无锁内部函数；完成后跑保护字段核查（受保护记录不得被备份还原冲掉——有托管身份的记录按 I2 处理） |
| loadConversations（:186-226） | 只自愈「记录空损」（:196-207），记录在索引缺失不治 | **可发现性自愈补齐（解冻③）**：记录在而索引缺 → 锁内补索引项（I1 修复）；索引在而记录缺 → 出索引（I1 反向修复）；受保护记录缺失走 §3.3 五点核验 ⑤-e 分支 |
| 迁移（:90-102 ensureMigration） | MIGRATION_LOCK，10MB 配额注释 | 保持；锁序首位不变 |

**五点核验第⑤点（与 §3.3 衔接）**：归并确认的核验从四点扩为五点，第⑤点 = `loadConversations()`
重载后可发现性——记录、索引、items 三者在场才算过；**仅底层记录键存在不够**（解冻③原文照应）。
定义与判定分支在 §3.3。

**被修改契约条款（旧→新）**：v5 D:398-407「统一锁 + 真值归并 + 差集删除保护」→ 增加 I1-I4 不变量
明文化、vela-index 单写者、锁序、不可重入约定、restoreFromBackup 契约化、loadConversations 可发现性
自愈；v5 D:521-531（六条路径）→ 上表七路径（补 deleteConversation 与 loadConversations 两条——v5
漏列，正是 C-02 指认的缺口）。
**状态机 / 数据模型影响**：新增全局锁一个、保护谓词一个；无新 storage 键；测试容量 pin（10MB 双份）
行为不变（I2 只拦受保护记录）。
**验收**：16①②⑤⑦⑧。

### 3.2 finalizing 生命周期 v2（C-07 专属小节）

**解冻条件对齐**：①失败通知与最终完成建立不同的事件语义；②明确占用、重试、停止、重连行为；
③截断快照不得覆盖更完整的现有正文；④持久保留截断提示。

**时序（v6 唯一合法序）**：模型轮到终态 → 镜像置 `finalizing`（**占用保持，持续代维**——修正 v5
D:171 自相矛盾句；D:443「Final 成功后才释放」为准）→ 先写 omHostFinal（重试退避 1s/2s/4s）→ 成功 →
发 `end` → 镜像置终态 → 释放占用。重试耗尽 → 镜像置 `persist-failed`（**非终态**）→ **发
`persist_issue` 帧（不发 end）**——失败通知与完成从此是两种帧（§2.3 帧定义；「end 带
persistError:true」变体废除，v5 D:445-447 作废）。

**四种行为（解冻②逐项）**：

- **占用**：finalizing / persist-failed 持续代维（§2.1 占用表；§2.6 paused 迁移表占用行同步——
  只有 paused / 终态释放）；keepalive 心跳维持；
- **重试**：persist-failed 后每拍退避重试写 Final + 任一视图 status / attach 查询触发即重试；成功 →
  转 finalizing 正常链，发 `end {recoveredAfterIssue:true}`（§2.3）；
- **停止**：persist-failed 期间用户 stop → **终态 `stopped`**（状态枚举新增成员）+ `finalLost:true`
  + **无 Final 键** + answer 保留节流已落内容与「结果未能落盘」注记——不再出现「停止了却还在终态化」
  的无主窗口；SW 此期间被回收 → 结果丢失边界照旧登记（§2.2 能力边界表「存储写满」行）；
- **重连**：attach 快照含 `persistIssue:{attempt, since}`，视图重画「结果暂存后台，尚未落盘（重试中）」
  注记；不丢占用事实（重连视图见任务仍非终态）。

**截断合并护栏（解冻③④）**：容量预检不足 → 降级写（Final 截至余量 + `truncated:true`，v5 B-04③
保持）；归并时守卫：`existing.content.length > final.content.length && final.truncated` →
**不覆盖正文**，只并 steps / 注记 / finalAppliedSeq（+ done），并把「结果因存储空间被截断，已保留
现有更完整正文」注记**持久写进 answer.meta.hosted**（解冻④：持久保留，非仅事件帧）+ 渲染可见注记。
归并配额失败路径保持（v5 B-04④：不删 Final、不发 ack、`hint:'storage-full'`）。

**被修改契约条款（旧→新）**：v5 D:441-455 → 上述时序与四行为表；v5 D:445-447（失败仍发 end）→
persist_issue 分离；v5 D:448（SW 回收边界）保持并加「停止终态化」出口。
**验收**：17①②③。

### 3.3 归并原子性与五点核验（C-06 专属小节）

**解冻条件对齐**：①归并序号、终态状态及身份作为一次不可分割的持久化结果；②孤儿处理及冷启动中断
判定优先识别已归并证明；③明确等序恢复与清理失败的重试顺序。

**不可分割归并写（解冻①）**：视图归并 = 一次 `updateConversation` 临界区内写入
**content + steps + `finalAppliedSeq` + `done` + hosted 身份**（done = 不可逆终态标志，新增于
`answer.meta.hosted`）；**不变量：`finalAppliedSeq` 在场 ⇒ done 在场 ⇒ 该 answer 已终态归并**。
半态不可能被并发读到（I1-I4 同锁域）。归并前幂等检查照旧（seq 相等跳过）。

**五点核验（C-02⑤ + C-06，取代 v5 D:463-477 四点）**：SW 归并确认自核验——(a) 记录存在且 id 匹配；
(b) items 含 answerId；(c) `answer.meta.hosted.taskId === snapshot.taskId`；(d)
`finalAppliedSeq === snapshot.finalSeq` 且 **done 在场**；(e) **可发现性**：`loadConversations()`
重载后该记录出现在会话清单（记录 + 索引 + items 三者在场；仅底层记录键存在**不算过**——C-02
解冻原文「仅检查底层记录键存在不够」逐字落实；⑤-e 不过而 (a)-(d) 过 → 触发 §3.1 loadConversations
自愈 / I3 回插后重验）。五点全过 → 删 `omHostFinal:<taskId>` + 清镜像（含 mergedAckPending）。
触发事件穷举与 TTL 边界保持 v5（ack 快速路径仍走核验；attach / status / 冷启动扫描 / 周期扫描）。

**已归并证明优先（解冻②）**：孤儿处理与冷启动中断判定**先查归并证明再谈孤儿**——判定次序表见
§2.2.1（Final 在场且 done / 等序 → 已归并证明，进核验清键路径，**不判孤儿不标 interrupted**）；
SW 读 conversations 属读取（红线只禁写）。

**等序恢复（解冻③前半；v5 D:590「重放内容」表述作废）**：Final 等序（`finalSeq ===
finalAppliedSeq`）且 done 在场 → **视为已归并**：不重放内容（等序重放只会把已确认结果再写一遍——
与 v5 D:460 幂等检查矛盾），直接进五点核验 → 过则清键收尾，不过则走修复遍 / 回插。

**清理失败重试顺序（解冻③后半）**：五点核验过 → **先删 Final → 后清镜像**；任一步失败重试该步
（内容归并有 done 挡重，永不重做）；「Final 已删、镜像残留」无害（对账遇 done 在场 + Final 缺 →
直接清镜像）；「Final 在、镜像已清」由 Final 键自证（冷启动扫描兜底）。v5 D:476-477 的顺序描述
（删键 + 清镜像并列）细化为先后两级。

**被修改契约条款（旧→新）**：v5 D:456-462（幂等归并 + 写保护）→ 不可分割写 + done；v5 D:463-477
（四点自核验）→ 五点 + 等序分支 + 重试次序；v5 D:590（等序重放）→ 等序直核验。
**数据模型影响**：`answer.meta.hosted` 增加 `done:boolean`（终态归并标志）；状态机影响：归并确认
分支 + deleted-discarded（§3.4）。
**验收**：16⑤、17⑤⑦⑧。

### 3.4 删除、重生成与迟到写拒绝（C-08 专属小节）

**解冻条件对齐**：①显式删除与任务收尾的串行顺序；②迟到写拒绝机制；③全部删除入口；
④重生成的保留 / 归并 / 显式废弃规则，避免无锚 Final。

**全部删除入口清单（解冻③）**：`chat-ui.js` 会话删除（removeConversation :992-1013）、options 容量
面板删除（options.js:469-476，:472 调 `deleteConversation`）、会话菜单批量清理——**全部收敛到
`conversations.js deleteConversation` 单一实现**（治理下沉；调用方零改动，S'-05 声明项）。托管感知
改造在 deleteConversation 本体，不在调用方逐一补判。

**串行顺序（解冻①，vela-conv 锁内）**：读记录 → **有非终态托管身份**（hosted.taskId 且状态非终态）
→ 先向 SW 发 abort 请求并等待收执（3s 超时；SW 在自己临界区收口任务为终态——**任务收尾先于删除**）
→ 终态 settle（镜像终态 + Final 留待归并或已归并）→ 删记录 + 出索引 → 写墓碑。**SW 不可达且任务
非终态 → 拒删**（提示「后台任务运行中，无法删除；请稍后重试」）——不产生「删除了还在跑」的孤儿轮。

**迟到写拒绝（解冻②，墓碑）**：`omHostDeleted:<convId>`（storage.local，`{convId, deletedAt, viewId}`，
**TTL 7d**，删除事务内随删除写入）——两向拦截：①**Final 写入前**：finalizing 检查墓碑 → 有 →
丢弃 Final（任务所属会话已删，终态结果无处归并）；②**已写 Final 撞墓碑**：五点核验 (a) 记录不存在
+ 墓碑在场 → 判 `deleted-discarded` → SW 对账删 Final + 清镜像。这是「未确认 Final 永不 TTL 删除」
（S'-03 保持）的**唯一显式登记例外**——防悬挂专项，语义翻转⑱。

**重生成规则（解冻④）**：重生成切片（chat-ui.js:3316-3337，slice :3327-3329）前按 §2.1.2 route
仲裁：paused → `supersede`（旧任务收口 + **先归并**——superseded 终态走 §3 归并或墓碑丢弃）→
再切片；终态未归并 → **先归并后切片**；**硬约束：切片保存前在 §3.1 锁内检查「该 answer 已归并或
确认无 Final」**——不满足即先归并（或墓碑 discard）再放行。旧 answer 内容的处置显式化：归并产物
先落同一 answer（done + finalAppliedSeq），切片随即从 user 消息起重生成覆盖——旧正文**显式废弃**
（有 Final 键与 done 记录为证），**无锚 Final 零出现**（归并锚先于废弃存在）。

**被修改契约条款（旧→新）**：v5 无 deleteConversation 托管契约（现状无锁直删 :312-321）→ 本节
全节新增；v5 D:478-481 迟到写防护 → 首跳豁免修订（§2.6.1）+ 墓碑补 SW 侧迟到 Final 拒绝。
**状态机影响**：删除域新增 deleted-discarded 分类；**数据模型影响**：`omHostDeleted:<convId>` 键
（7d TTL，惰性清理：删除后首次任意 SW 扫描顺带清过期墓碑）。
**验收**：19①-⑤。

### 3.5 待归并治理入口（S'-04 采纳）

options 容量面板新增「后台待归并」块：当前 `omHostFinal:*` 待归并**计数**、估算占用、最近一次归并
失败原因（`hint:'storage-full'` / 核验不过原因）；每项两个动作——**「立即归并」**（触发对应对话的
归并链：视图侧 §3.3 归并 → 五点核验 → SW 清键）与**「放弃并删除」**（`discard-final` op：SW 跳过
核验直接删 Final + 清镜像 + 若 answer 在场则锁内补「后台结果已放弃」注记——用户显式放弃，非静默
丢失）。数据源：SW `list` op 扩展返回待归并清单（L2 只读域，§4.1）。改动面：options 容量面板 +
capacity 消费层（§8 S'-05 表；步骤 2 落地）。**验收**：19⑤ 邻接断言（discard 后无 Final 键 + 注记
在场；立即归并 = 验收 8 归并链复用）。

## 4 接回规则（B05）

「最近活跃托管会话优先」作废，收窄为来源锚定：

- **三宿主定位表（B05，R4/R5 确认闭合，保持：来源 = 接回锚，执行目标 = 工具可读页，两列分开定义）**：
  独立聊天页的「本 tab」是 chrome-extension:// 页面——**不可读**（browser-tools.js:28 readable 白名单只认
  http/https/file），拿来当执行目标工具必然打空。SW 以 Port 连接的 `port.sender.tab` 权威确认来源（先例
  service-worker.js:181-183 `om:chat-page-open` 记 `sender?.tab`；fullpage.js:129-155 已有同款三宿主解析
  先例：sender.frameId>0 → sender.tab、扩展页 tab（frameId 0）→ 取所在窗口活动标签、无 sender.tab（侧栏）
  → 走 windowId；:254-256 port.sender），视图上报仅辅助校验（不一致以 sender 为准）：

  | 宿主 | 来源（接回锚） | 执行目标（bag.nav.tabId） |
  |---|---|---|
  | 审批卡 iframe | sender.tab = 宿主标签页（frameId > 0） | 宿主网页（即来源 tab） |
  | 原生侧栏 | 无 sender.tab → **windowId**（chat-ui.js:4571-4575 `windows.getCurrent` 上报，SW 校验该窗口存在） | **启动时解析并固定的可读标签页**：按 windowId 取活动可读页；解析失败 → 按 §2.1 三态①回落，**不发 start** |
  | 独立聊天页 | sender.tab = 聊天页自身 tab | 聊天页自身不可读 → **另行确定**：启动时显式解析一个可读标签页（该窗口活动可读页）固定进 bag.nav.tabId；解析不到 → 明确拒绝托管并按三态①回落（或启动前即回落），**不隐式选页、不拿聊天页自己当目标** |

  镜像 source = {tabId（来源锚）, windowId, pageKey, origin, hostType, targetTabId（执行目标）}。
  执行目标一经 start 固定，运行时禁隐式换页（§2.5 贯穿全链）；验收先例
  verify-fullpage-qa.mjs:663-677（无 sender 路径按 windowId 定位）。
  **v6 对齐**：start / route 的 source 解析结果直接写入 bag.nav（§2.5）并作为 route 事务（§2.1.2）的
  宿主定位前置——解析失败拒 `host-unresolvable`。
- **Port 分层校验（C-04 / S-02 采纳重写，见 §4.1）**。
- **卡接回优先级**：①`source.tabId === 本 tab` 的非终态托管任务**恰好一个** → 重开卡自动 attach；
  ②同 tab **多个**非终态任务 → 不自动认领，会话列表显式选择（status / attach 应答带同 tab 任务清单；
  每 conv 单 runner 已约束同 conv 唯一，跨 conv 同 tab 靠此条）；③本 tab 无 → **不自动认领跨 tab
  托管任务**——跨 tab 任务只在会话列表展示（带「后台运行中」徽标），经显式选择进入并 attach。
  杜绝串会话。
- **独立接回分支**：托管接回走 `attachHosted(taskId)`，**不复用** cardAdopt / reconcileHostCtx /
  settleAdopted（chat-ui.js:146-168、4634-4684、4691-4699——它们会改页绑定）；attach 建立的绑定
  只读展示（「后台任务 · 来源页 <pageKey>」），不写 `conv.pageKey`。
- **awaiting-approval 可接回**：attach 应答含 pendingApproval（含冻结 target，§2.5.2）→ 立刻重画卡。
- **终态早于重开**：按 §3 归并（结果直接在会话里）。
- **非托管任务维持现有页绑定限制**：cardAdopt「只认最近一个无页绑定会话」等规则原样不动。

### 4.1 Port 分层校验（C-04 专属小节；S-02 采纳重写）

**解冻条件对齐**：①分离宿主身份校验、任务发现权限、已 attach 的操作权限；②定义未 attach 时允许的
只读查询与不存在任务的合法响应；③保留页面来源校验。

**机制**：Port 消息处理按三层校验，逐层独立、错误码可区分：

- **L1 身份校验（所有 op 的前置闸）**：`sender` 存在且 `sender.id === chrome.runtime.id` 且
  `sender.url` 以 `chrome-extension://<id>/` 开头——**页面来源校验保留**（卡 iframe 内容虽跨源，
  连接方是扩展页文档自身，URL 必为扩展源；页面脚本拿不到 Port）。任一不符 → 断开并记日志
  （`sender-mismatch`，不回错误帧——来源不明者不给协议信息）。**现状依据修正（S'-07；v5 D:512
  错误陈述作废）**：fullpage.js:134-138 **同时校验 `sender.id` 与 `sender.url` 前缀**——它本来就是
  校验先例，不是 v5 所称「解析先例而非校验先例」；托管 Port 的 L1 直接沿用同款双重校验。
  v5「校验为本设计新增，不照抄其宽松分支」一句相应删除——不存在要避开的宽松分支。
- **L2 发现权（免 attach 只读）**：`status` / `list`（同 tab 任务清单）/ 归并查询类 op 无需 attach 即可
  调用；会话无在场任务（SW 无记录或已终态清理）→ **合法响应 `{ok:true, found:false}`**（不是错误——
  「查了、没有」与「没资格查」分离，R5 指认 v5 未定义该响应）；有记录 → 只读摘要
  `{ok:true, found:true, taskId, status, hasPendingApproval, stepsCount}`（轻量，不含正文明细——
  全量内容走 attach 后快照，避免未 attach 通道拖大帧）。
- **L3 操作权（需 attach）**：`decide` / `stop` / `resume` / `ack` / 归并触发类 op 必须已 attach：
  未 attach → `{ok:false, code:'not-attached'}`；已 attach 但任务已不存在（终态清理后迟到操作）→
  `{ok:false, code:'not-found'}`。两码与 L1 `sender-mismatch` 严格区分，视图按码分流：
  `not-attached` → 先 status 再 attach 重试；`not-found` → 静默清理本地任务态（终态收敛路径）。
- **start / route**：L1 通过后还须宿主定位（§4 表）+ 会话级预留检查（§2.1.1），按 route 事务（§2.1.2）
  裁决六种应答之一。
- **错误码枚举汇总**：`sender-mismatch`（L1，断开）/ `found:false`（L2 合法空）/ `not-attached`、
  `not-found`（L3 可重试 / 可收敛）/ `host-unresolvable`、`reservation-lost`、`local-executing`、`busy`
  （start / route 域）/ `approval-gone`、`approval-invalid`、`stale-pause-gen`、`already-resumed`
  （操作域）。

**状态机 / 数据模型影响**：无新存储；SW 分发表按三层包裹（`checkL1 → checkL2/L3 → handler`）。
**验收**：§5 验收 20。

## 5 夹具与验收（B08）

**夹具修正（v5 保持）**：popup-pwd.html 外层表单真实跳转——`<form id="qform" action="results.html"
method="get">`、`#q` 加 `name="kw"`、`#qbtn` 改 `type="submit"`（去 `onsubmit="return false"`）。
存量消费者核查保持：verify-card-nav-guard.mjs 是唯一使用方——§1(b) CN2 红线拒绝路径不执行点击，
CN1 closePop 不点搜索，其余小节不受影响；popup-otp / popup-promo 各自独立控件不动。
测试域名惯例保持（vela.test / pay.test 当公网、127.0.0.1 只当本机红线）；xRef 快照格式（:82-88）与
CN1/CN2/CN3 脚本段（:90-110）、S2 pins（:396-424）保持；**CN3 reason 含「清空」pin（:422）登记为
C-09 不回退断言**。两条浏览器回归断言（§3b pagehide 探针 :524-559、agent 中断落盘 :632-638）语义
保持不翻转（C-03 解冻条件③；其调用的 pagehide persistStopped 保持首跳直写形态，§2.6.1）。
**v6 新增夹具**：`scripts/fixtures/pages/nav-change.html`（脚本可触发的元素重排 / 同页跳转，供 C-11
出卡后变化与 docGen 失配车道）；busy 多视图场景用两窗口同会话，不加夹具页。mock-llm.mjs 双协议
SSE + 工具调用保持；v6 新协议帧（persist_issue / echo_scrub / route 应答）在单测层用进程内桩，不新增
浏览器夹具协议。**登记**：新 `verify-hosted-task.mjs` 登记 suites.mjs 普通浏览器组；扩展单测登记
offline 组（§8 S'-05 表）。

**车道验收清单（开关开侧，走工具提交链路，禁止测试代码驱动跳转替代）**：

1. click_element 点 `#qbtn` → 同 tab 导航到 results.html（URL 断言）；
2. tab ID 导航前后不变；
3. 卡 iframe 销毁（CDP target gone）；
4. SW 任务仍 running（镜像可查，status 查询 op 验证；**mock 暂缓最终模型响应**，保证断言窗口内
   稳定处于 running）；
5. 同 taskId + answerId 延续（终态 answer 与发起时同 id）；
6. 结果页正文进入后续模型请求：跳转后先 `snapshot_interactive`、再 `get_current_page`，断言后续
   模型请求**包含结果页正文**（「销量第一」在纯 `<p>` 里）；
7. 搜索仅执行一次（静态服务 results.html 命中数增量 = 1）；
8. 无人值守终态不丢：不重开卡，直接读 storage——`omHostFinal:<taskId>` 有全文（六字段含 `done`）；
   随后重开会话归并，answer.content 全文 + `finalAppliedSeq` 一致；**S'-01 直接值断言（S-04 终闭合，
   取代 v5 D:547-549 模糊表述）**：四行 settle 表逐行钉死——end+无未核实动作 → `terminal==='completed'`
   且 `Final.stopReason==='end'`；end+有未核实动作 → `returned` + 步骤行「交还」话术断言
   （**returned 反例车道**：mock 让模型 end 时留下未核实动作）；`returned` 输入 → `returned`；
   `max_steps` 输入 → `null`（nav-guard.js:585-613 四行表逐格）；
9. 审批链路保全：点 `#qbtn` 前的红线卡弹出——第 1 类敏感页面（密码浮层在场），断言 reason 含
   「密码输入框」（与 CN2 同口径）、允许一次后执行；
10. **开关关侧对照**（同一夹具）：跳转后 pagehide 落「已中断」+ answer.stopped + 无 `omHostTask:*`
    镜像；
11. **B01 工具描述断言**：截获 mock 收到的最终工具定义清单（tools 数组），断言 click_element 与
    on_same_tab 的 description **不含**「直接读取进结果」类原位读取宣传（hosted 版替换生效；开关关侧
    对照组不含此断言、原文不变）；
12. **C-01 预留与撤销断言（升级 v5「身份回读」项）**：①start 前核验从「三判据查记录」升级为
    「会话级预留核验」——`hostStart` 在场且 `state:'accepted'` 才发 start，否则拒 `reservation-lost`；
    ②busy → 锁内撤销：新候选 answer item **不落盘**、旧 answer **不被写上新 taskId**、视图收绑定指针
    转 attach；③宽限内（15s）SW `found:false` → 不判孤儿、不清 hosted；④宽限过 + 证实无任务 →
    对账清 hosted + hostStart（锁内同事务）；⑤孤儿判定带「预留宽限保护」前置。
13. **N01 paused 断言（保持 + C-12b 扩展）**：max_steps 暂停后 SW 占用键删除、输入框可用、
    **storage 无 omHostFinal**（paused 不写 Final）；并发注入 resume 与全新指令（同 conv）→ SW 只受理
    其一（route 串行事务原子仲裁），不出现双任务；**resume 带 pauseGen 推进**；旧代次 resume →
    `stale-pause-gen` 拒且无「继续」消息；同代次并发 resume → 首个消费、其余 `already-resumed`。
14. **C-09 六出口零回显断言（B-07 v6 重写，扩为四车道，§2.4.1）**：夹具场景 = type_text 输入文本
    **恰为危险词**（触发第 2 类红线）→ 六出口（Port 事件帧组装串 / 审批卡 DOM / session 镜像 /
    attach 快照 / 事件流重放 / omHostFinal）最终组装串均不出现输入片段与命中词，type_text 红线
    reason 为固定类别句；四车道：①直出；②**同值传播**（type_text(X) 后 wait_for(text=X) → X 全出口
    零出现）；③**跨帧拼接**（X 拆两个正文增量 → 滞回拦截 / echo_scrub 重绘生效）；④**白名单固定句**
    （「先清空原有内容……」类）出现不算泄漏、断言仍绿；**CN3 点击 reason 含「清空」pin 保持通过**
    （类别化限 type_text 域）；验收 9 的密码页断言（第 1 类类别句）并存不冲突。
15. **C-11 点击身份断言（升级 v5 B-09 项）**：任务 A 对目标出卡（**卡面展示目标 = 出卡时冻结 bind**）→
    测试注入重排元素并再次快照（编号重排）→ A 获批 → 执行**单注入核验**拒 `identity-changed`
    （**零点击**断言：目标元素未收到任何合成事件）；docGen 失配（模拟导航）拒 `identity-changed`；
    ref 变更拒 `ref-stale`；重新快照 + 重新审批 → 可执行；**auto-run + 身份不符 → 强制出审批卡且
    记住的免审 / 网站规则「总是允许」/ bypass 对该步不生效**（新卡弹出断言）。
16. **存储层与销毁路径断言（C-01 / C-02 / C-03，扩 v5 B-01/B-02 项）**：①陈旧视图整记录写回
    （retryUnsavedSaves 重放 / saveConversations 直写）不清 hosted 身份、不覆盖 finalAppliedSeq 在场的
    content/steps（锁内真值归并）；②陈旧列表差集删除不删受保护记录（索引同保）；③双视图并发 start
    同 conv → 后到 busy 撤销（同 12②）；④start 被拒 / 回落后候选已清（与 12 呼应）；⑤**五点核验第⑤点
    （C-02）**：归并确认后 `loadConversations()` 重载可发现（记录 + 索引 + items 三者在场才算过；
    仅记录键存在不够）；⑥**修复遍收敛（C-03）**：pagehide 首跳直写后模拟陈旧副本覆盖受保护字段 →
    repairPass 从 omHostFinal 重放归并 / 从 SW 镜像重绑 hosted / 无证据时零写入（幂等断言）；
    ⑦锁序压力：`vela-migration → vela-index → vela-conv:<id>` 并发无反转、无半态；⑧restoreFromBackup
    后受保护字段在。
17. **终态故障注入断言（C-06 / C-07 / S'-03，扩 v5 B-03/B-04 项）**：①终态假 storage 拒写 →
    `persist_issue` 帧重试计数递增、**无 end 帧**、占用保持（keepalive 维持）；恢复写成功 →
    `end {recoveredAfterIssue:true}`；②persist-failed 期间用户停止 → 终态 `stopped` + `finalLost:true`
    + 无 Final 键 + 节流内容与注记保留；③容量预检触发降级写（truncated 标记）+ **截断合并护栏**：
    80KB 正文 + 5KB 余量场景，更完整现有正文不被截断 Final 覆盖（只并 steps/注记/seq），截断注记
    持久可见；④视图归并配额失败 → omHostFinal 保留、无 ack、拒绝带 `hint:'storage-full'`；⑤ACK 丢失 →
    冷启动扫描收敛删键、无重复应用（无第二视图 + 无其他任务组合车道，S'-03）；⑥未确认 Final 不被
    TTL 删除（时钟前拨断言）；⑦**等序恢复（C-06）**：Final 等序 + 记录已 done → 不重放内容、直接核验；
    ⑧清理失败重试次序：先删 Final 后清镜像，均不重做内容归并（done 挡重）。
18. **route 仲裁与本地执行权断言（C-05 / B-06 承接，扩 v5 B-05/B-06 项）**：①paused 态全量 storage
    扫描无 omHostFinal（同 13）；②supersede 后旧任务 superseded 终态快照（guard 废弃注记）且新任务
    受理（同事务）；③**paused 后关掉 hostTasks 开关 / 切引擎 / 加知识库，注入全新指令 → 仍经 route
    仲裁收口旧任务**（不可托管意图 → `supersede-grant-local`），不落旧链并行执行；④回落旧链后发
    「继续」→ SW 明确不可续应答，账本无静默重置；⑤**grant 互斥**：`omExeGrant:<convId>` 在场（未过期）
    时 hosted start → `local-executing` 拒；grant 终态释放后可再起；⑥Final 持久化失败期间新 start
    **不被 final-pending 挡**（收窄语义）；⑦SW 不可达 → 视图 CAS 自取授权（`vela-grant:<convId>`），
    与 SW 授权同域互斥。
19. **删除与重生成断言（C-08）**：①非终态托管 → deleteConversation 先 SW abort 后删；SW 不可达 →
    拒删；②终态未归并 → 先归并后删（归并或确认无 Final 的锁内检查）；③墓碑拦截：Final 写入前查
    `omHostDeleted:<convId>` → 丢弃；**已写 Final 撞墓碑** → 核验判 `deleted-discarded` → 对账清理
    （TTL 例外的显式登记）；④重生成：paused → route:supersede 先归并后切片；终态未归并 → 先归并后
    切片；**无锚 Final 零出现**（全库扫描断言）；⑤options 容量删除入口（options.js:472）**零代码改动**
    行为正确（治理下沉验证）。
20. **Port 分层校验断言（C-04 / S-02）**：非扩展源 sender → 断开（sender-mismatch，无错误帧）；未
    attach `status` → `{ok:true, found:false}` 合法（无任务）/ 只读摘要（有任务，无正文）；未 attach
    `decide` → `not-attached`；终态清理后 `stop` → `not-found`；attach 后 stop 可达。
21. **守卫共同仲裁与清理断言（C-10）**：①混合并发（托管 capture + 旧链配方同 sourceTabId）→ 第二
    请求排队，旧链配方**不关闭**托管任务正读取的目标标签页；②配方中途异常注入 → task.cleanup[] 兜底
    finish（**监听计数断言归零**）+ 所有权释放；③finish 幂等（二次调用 no-op）；④SW 不可达 → 视图
    本地 Map 回落互斥；⑤不传 arbitrate 的历史调用方行为逐字节不变（向后兼容对照）。
22. **审批原子校验与 stop 顺序断言（C-12a）**：gate-failed 卡 decide 带 remember/site →
    `approval-invalid` 且请求仍 awaiting 可重答；redline 卡带 remember → invalid；**stop 先落定 →
    后到 decide 一律 `approval-gone` 且 setSiteRule 未发生**（存储断言）；decide 先落定 → 规则已存 +
    stop 照常收口；统一命令（allow/deny × remember/site）真值表逐格钉死（S'-07 D:291 残留清除断言）。

**单测清单**（test-task-host-unit.mjs，登记 offline 组）：task-host 工厂 ops（start 幂等 / busy 撤销 /
attach 全量快照与缺口重取 / decide 先到先答 + 迟到 gone / **invalid 不消费待审批可重答** / stop）、
缓冲 >500 帧补发、快照期间来新帧、冷启动对账收敛 interrupted、冷启动扫描收敛孤 Final、终态快照字段
（含 `done`）、占用代维写删与交接不删键（finalizing / persist-failed 持续代维）、bag.nav 三处放行判定
（runHostOf 纯逻辑）、buildToolsSystemPrompt 两种模式文案、多任务并发镜像分键不互覆。
**v6 新增单测**：route 应答表逐行（六应答 × 前置组合）、grant CAS 互斥与续期、预留状态机全转换
（reserved→accepted→撤销 / 宽限判定）、pauseGen 校验（stale / already-resumed）、**五点核验**（含⑤
loadConversations 可发现性）、repairPass 幂等三向、scrubEcho 六出口矩阵与 FIXED_COPY_ALLOWLIST 剥离、
decide 原子校验四项逐项、墓碑两向判定（写入前拒 / 已写判 discarded）、等序分支不重放、清理重试次序、
guard 句柄幂等与监听计数、旧链远程仲裁（om:guard-arb）与本地 Map 回落。
**六类边界断言（S07，保持）**：镜像写失败收敛、终态写成功后 SW 死亡（对账不降级覆盖）、归并 ACK 后
旧帧迟写不覆盖、启动期间撤销 bypass 自停、同 tab 多任务显式选择、超 500 帧首次接入走全量快照。
**v4 单测（保持）**：身份回读三判据（升级为预留核验的等价断言）、第二条保存路径写保护、等序重 ACK 与
恢复链、outcome 按 kind 收窄（C-12a 真值表落地）、红线 payload 含脱敏 reason 且原文零出现、三宿主定位、
焦点双监听失效标记（tab + 窗口切走都标 focusedAway，**结算只拆监听**）、同源 tab 守卫互斥、paused
迁移（释放占用、原子仲裁不双受理）。
**v5 单测（保持 + v6 修订）**：存储锁内真值归并、差集删除保护、**两条 persistStopped（v6 修订：pagehide
首跳豁免——IPC 计数 = 1 桩断言；非销毁调用走锁）**、**SW 五点核验（v6 升级）与触发事件穷举**、
finalizing 重试退避与 persist-failed 转移（v6 修订：persist_issue 帧语义 + end 无 persistError 变体）、
容量降级写 + 截断合并护栏、supersede 串行事务与 final-pending 收窄、新轮路由前置闸逐行（v6 修订：
route op 应答表）、resume 幂等（pauseGen 域内）与追问路由表逐行（§7.3）、守卫所有权三入口与配方中途
异常后所有权释放、出队规则、**click 出卡定版与单注入核验拒绝（v6 升级）**、命令×能力位真值表逐格
钉死、按 kind 字段映射 presence/absence 断言、焦点标记 allow 后复核仍拒 / deny 后可清、S-01 四出口
能力一致性、S-03 桩容错、**Port 三层校验（v6 升级 C-04：L1 双重校验 / L2 found:false / L3 not-attached /
not-found）**。

## 6 断言矩阵（S01）

每轮启动固定运行模式：发送时刻读一次开关 + 引擎，轮内不重读（切换只影响下一轮）；
**例外：route 仲裁在每次新轮入口现查（C-05，§2.1.2；取代 v5 B-06 前置闸 200ms 缓存查询），该查询不属
「模式」判定，属会话仲裁**。

| 场景 | 期望 |
|---|---|
| hostTasks 缺失 / false / 非法值 | 旧链（现有全部断言不动）——**例外：该 conv 有非终态托管任务或在场 grant 时仍先经 route 仲裁（C-05）** |
| 开 + LLM 问答 | 旧链（该 conv 有在跑托管任务时先 route 仲裁：attach / supersede） |
| 开 + agent 引擎 | 旧链 |
| 开 + tools 模式 | 经 route 裁决：grant-start / attach / resume / supersede-start / supersede-grant-local / grant-local 六应答之一（§2.1.2） |
| 任务执行中切开关 | 所有权不变：已托管轮在 SW 跑完；下一轮按新值 |
| 启动协议三态（§2.1，B03） | ①未发送 / 明确未受理（busy 撤销、reservation-lost、local-executing、host-unresolvable）→ 回落旧链并清候选（锁内）；②已发未决 → 查询 / 重连 / 必要时标 interrupted，**禁止本地执行、禁止撤候选**；③受理 → attach |
| start 前预留核验失败（C-01） | 不发送 start，按①回落旧链、锁内清候选并注明 |
| 存储层保护（C-02） | 陈旧副本 / 差集删除 / 首跳直写（经修复遍收敛）均不破坏受保护记录；restoreFromBackup 纳入契约 |
| paused 态占用与发送（N01） | SW 释放占用键（**finalizing / persist-failed 例外：占用保持**，§2.1 / §3.2），输入可用，R.send = 发送；resume 与新指令原子仲裁不双受理 |
| Final 持久化失败（C-07） | persist_issue 帧在场、无 end、占用保持；恢复 → end{recoveredAfterIssue:true}；期间新 start 不被挡（final-pending 收窄） |
| 会话删除 / 重生成（C-08） | abort-first / SW 不可达拒删 / 先归并后删 / 墓碑拦迟到 Final；options 入口零改动行为正确 |
| 终态后追问（B-12） | 按普通新轮分流：开+tools+前提满足 → 新托管轮；否则旧链（无「固定本地」特例） |
| 托管 pagehide | 早退不中断（新增断言） |
| 非托管 pagehide | 既有两条断言（agent 落盘中断 / llm persistStopped）原样保留，**首跳直写形态保持**（§2.6.1） |
| 旧链卡导航拒绝 | 既有断言原样保留；新增托管放行断言并存（verify-card-nav-guard §6） |

严格判定：`settings.chat?.hostTasks === true` 才进入 route 托管裁决。

## 7 分步计划（修订）

### 7.1 步骤 1（本轮范围，按编排裁定）

任务身份与来源记录（§2.1）｜**会话级启动预留 v2（C-01，§2.1.1：预留记录 + 状态转换 + busy 撤销绑定 +
宽限保护）**｜**route 仲裁与本地执行权授权（C-05，§2.1.2：route op + omExeGrant CAS）**｜每任务宿主
状态与三处放行接线 + 分模式提示（§2.5，登记项）｜SW 唯一所有权：分键镜像 + 幂等 start + 每 conv 单
runner + **占用持续代维（finalizing / persist-failed 不释放）**（§2.1）｜兼容工具面（§1 矩阵 ✅ 子集 +
启动前判定整轮回落 + src/llm/store.js 静态导入 + 同页链接拦截降级）｜审批 port 协议（§2.4 + **§2.4.1
C-09 scrubEcho 单点 + §2.4.2 C-12a 原子校验与统一命令**）｜全量快照协议（§2.3，**persist_issue / end
帧分离**）｜**click 出卡定版与单注入核验（C-11，§2.5.2）**｜**守卫共同仲裁与清理句柄（C-10，§2.5.1）**｜
保活尽力 + 冷启动对账 + 两类中断主体 + 冷启动扫描 + **已归并证明优先（C-06，§2.2.1）** + 不重放（§2.2）+
**ACK / TTL 时间边界（S'-03，§2.2.2）**｜**存储层写一致性契约 v2（C-02 / S'-02，§3.1：统一锁 + 真值归并 +
差集删除保护 + vela-index 单写者 + 锁序 + restoreFromBackup 契约化）**｜**finalizing 生命周期 v2（C-07，
§3.2：persist_issue / end 分离 + 截断合并护栏 + 终态 stopped / finalLost）**｜**归并原子性与五点核验
（C-06，§3.3）**｜**删除 / 重生成与墓碑（C-08，§3.4）**｜视图薄壳 + pagehide 早退 + 停止可达性 + paused
权限迁移（§2.6）｜**销毁路径首跳豁免与锁后修复遍（C-03，§2.6.1）**｜**§7.3 全部（显式纳入步骤 1——
S'-07 D:705 修正：v5 步骤 1 范围未明列 §7.3，paused 延续与 resume 代次机制无实施归属；本版显式列入，
含 C-12b pauseGen）**｜真实跳转夹具与 §5 验收（含验收 12-22）｜单测与登记（§5 清单）。

**工作量评估（owner 裁决同步更新）**：步骤 1 较 v5 估计的新增主要单项，按影响面排序——
①存储层写一致性 v2（conversations.js 全路径锁 + 真值归并 + 差集删除保护 + **vela-index 单写者与锁序 +
修复遍数据面**）——最大单项，触面广（所有会话写路径回归）；②**route 仲裁 + grant CAS**（新协议 op +
storage.local 授权键 + 视图 CAS 回落，§2.1.2）；③finalizing 生命周期 v2（persist_issue / end 帧分离 +
截断合并护栏 + stopped/finalLost 枚举，§3.2）；④**scrubEcho 组装层**（六出口矩阵 + 滞回一帧 + 白名单，
§2.4.1）；⑤click 出卡定版 + 单注入核验（injected.js hardened + gate 冻结携带，§2.5.2）；⑥**守卫共同
仲裁**（旧链远程 om:guard-arb + 清理句柄三重保证，§2.5.1）；⑦**删除治理 + 墓碑**（abort-first +
omHostDeleted 键 + deleted-discarded 分类，§3.4）。以上全部纳入步骤 1 验收，不另立步骤。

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

**paused/superseded 与 Final 的分立（B-05，v5 重写保持）**：
**paused 是非终态**——只写：镜像（status:'paused' + pausedGuardFlag）+ SW 内存（guard 实例 + 完整历史）
+ **专用 paused 事件帧**（视图渲染「已暂停」步骤行，**帧携带 pauseGen**，C-12b）；**不写 omHostFinal、
无 guardHandoff 字段**（v4「paused 写 omHostFinal.guardHandoff」作废；guardHandoff 只出现在终态快照：
ended / interrupted / superseded，superseded 的快照带「守卫账本已废弃」说明）。
**superseded 是终态枚举成员**（§2.1 状态表）：显式结束暂停轮（同 conv 全新指令 / 用户停止）→ 置
superseded + 写自己的 omHostFinal（stopReason:'superseded'）→ 走 §3 归并（有视图）或留键待归并（无视图）。
**supersede + 新受理同事务**：SW 在每 conv 单 runner 的串行临界区内一次完成「旧 paused 置 superseded +
写其 Final + 新任务受理注册」——同事务豁免 final-pending 拒绝（final-pending v6 收窄为「拦独立未归且未在
重试链的 Final」；同事务内旧终态由 SW 自己收口，且新轮新建 answer（chat-ui.js:1944-1947）归并锚不冲突）。
继承清单：禁试 URL / 重试计数 / 新标签额度 / **detour.count** 四本账不重置（owner 裁决：继续 = 同一任务
延续）。SW 回收致 guard 丢失 → 对账置 interrupted + 注记「后台账本已丢失，继续将按新守卫执行」（不静默
重置）。接回/继续不重置任何账本。resume 与全新指令并发的**原子仲裁走 route 串行事务（§2.1.2 / §2.6
paused 权限迁移表，N01）**。

**resume 身份与追问路由表（B-12；N02 保持并收口；C-12b 扩第五条）**：
完整模型历史（含已执行的工具调用与结果消息——读页正文在其中）**留 SW 任务对象**
（tool-loop.js:125-143 的真实历史），不出 Port、不靠 trailSummary 还原。resume 契约五条：
①**身份**：resume 是 start 的变体形态 `start{resume: taskId, resumeToken, pauseGen}`——**不新建 answer、
无候选预留协议**（B-01 不适用），续写任务既有 answerId；②**继续消息**：「继续」这条用户消息由 **SW
追加进任务内部历史**（消息 id 规则 `omr<taskId>:<n>`，SW 生成；视图只从事件帧渲染），**resumeToken
幂等仅限同代次**（token 不跨代次；同 token 重发不重复追加）；③**seq 连续**：resume 后事件沿任务既有
缓冲 seq 连续不重置，视图经 attach 快照基线续读；④**Final**：resume 完成后的终态 Final 覆盖写同一
`omHostFinal:<taskId>` 键（finalSeq 递增），归并锚仍是同一 answer；⑤**暂停代次（C-12b）**：
`task.pauseGen` 每 max_steps 暂停从 0 递增，paused 事件帧携带；SW 校验 `resume.pauseGen ===
task.pauseGen`，不符 → `{ok:false, code:'stale-pause-gen', currentPauseGen}`——**不追加继续消息、
不推进暂停轮**（旧代次请求不得推进新暂停轮；视图按 currentPauseGen 重画暂停行后可重发）；同代次并发
resume：首个消费（校验 + 推进一体），同 token → 幂等 ack，不同 token → `already-resumed`。

**追问路由表（确定性，统一 §6 与本节；v6 对齐 route op）**：

| 输入形态 | 会话状态 | 路由 |
|---|---|---|
| 「继续」类（CONTINUATION_WORDS 同款词表判定） | 有 paused 任务 | route → resume（带 pauseGen；不新建 answer，§7.3 契约） |
| 「继续」类 | 无 paused 任务（已终态 / 无任务） | 按普通新轮分流（无账本可续；§6 判定） |
| 全新指令 | 有 paused 任务 | route → supersede 仲裁（**无视开关 / 引擎 / 知识库**，§2.1.2；不可托管意图 → supersede-grant-local） |
| 全新指令 | 无非终态托管任务 | 按 §6 常规分流：开 + tools + 前提满足 → **新托管轮**（新 answer 新 taskId）；否则旧链 |

（即终态后的追问是普通新轮，按 §6 分流——hosted 前提满足就走新托管轮，不满足才旧链；
不再有「固定本地」特例。trail 附件剥离照现约定 chat-ui.js:2203-2210；原始轨迹不跨 Port 重申不变：
增量帧按 §2.4① 白名单走渲染必需字段，历史完整性由 SW 侧持有保证。）

### 7.4 步骤表

| 步骤 | 内容 |
|---|---|
| 1 | §7.1 全项（**显式含 §7.3**——S'-07 D:705 修正；设计契约即本文 §1–§6） |
| 2 | offscreen 代跑补全 fetch_url / download_file / capture_viewport 并更新矩阵与断言；接回体验完善（跨 tab 显式选择流、徽标）；**待归并治理入口（S'-04：options 容量面板「后台待归并」块 + discard-final op）** |
| 3 | agent 引擎托管——前置 §7.2 六条门 |
| 4 | omHostFinal / omHostTask 过期回收策略细化（**未确认归并项永不删的边界保持**，S'-03；墓碑 7d TTL 例外的清理照 §3.4）；SW 终态直写 conversations 仅作可选优化，动前单独红线复审（owner 禁令未变：本轮不做） |

## 8 红线自查（S'-08 逐行更新）

| 红线 | 本设计 |
|---|---|
| bridge/ 零 diff | 不涉；托管只在扩展内（SW ↔ 视图 Port）。本轮提交经 `git diff --stat bridge/` 为空验证 |
| 无新权限 | 仅用既有 chrome.storage / runtime / tabs / scripting；**Web Locks API（navigator.locks，浏览器内置能力，非权限项）**；offscreen（步骤 2）复用既有 lease 通道 |
| hello caps 不动 | 不涉 |
| manifest 1.21.0 | 不动 |
| selection-popup 不动 | 不涉（冻结红线照旧） |
| 敏感硬拒零回显 | §2.4 + §2.4.1：原始 args 不出 SW，block 短路不出卡不广播，边界保持在工具函数内；**C-09 口径 v2：约束对象 = 数据来源（T 集合：本轮 type_text 输入 ≥8 字符），处理点 = SW 组装层单点 scrubEcho，覆盖六出口最终组装串（跨工具 / 跨帧 / 最终累积），同值传播（wait_for 等 args 派生串）入集合；固定文案 FIXED_COPY_ALLOWLIST 独立处理；CN3 点击 reason 不在类别化域（验收 14 四车道）** |
| 流式持久化模型 | §3.1 + §2.6.1：SW 不直写 conversations（owner 禁令未动——仲裁选项②未授权，本设计全程视图侧写），视图仍唯一写者；快照经独立键 + 幂等归并。**修订申报（v6 扩，S'-06）**：写侧收窄——保护字段经锁内真值归并被拦（普通会话路径逐字节不变）；**首跳豁免**——pagehide 两条 persistStopped 保持单跳直写（销毁窗口一跳 IPC 的浏览器实测边界，chat-ui.js:2054-2058 / :5456-5462 注释），非销毁调用走统一锁；**锁后修复遍**由存活视图收敛首跳与锁写的竞态残局（§2.6.1） |
| 改动面以 TRD 声明为限 | §8 改动面全表（下表，S'-05） |
| 既有断言只新增 | §6 矩阵：旧链断言全保留（CN1/CN2/CN3 含清空 pin、S2 pins、§3b pagehide 探针、agent 中断落盘、test-storage / capacity / occupancy / type-text / perm 系列既有 pin 全部不动）；语义翻转处逐条申报——清单见下「语义翻转登记（S'-06）」，提交与 PR 描述逐条对应 |
| 夹具 mock、*.test 域名 | §5：popup-pwd / results / nav-change 均本仓夹具、vela.test 域名；无真实站点 |
| 小步提交 | 步骤 1 内按 存储层 → route/预留 → 骨架 → 审批/scrub → 身份/守卫 → 终态 → 删除治理 → 车道 分步提交，每步带回归断言 |

**改动面全表（S'-05 采纳；§8 改动面红线的展开）**：

| 文件 | 改动 |
|---|---|
| src/background/task-host.js | 新增：route 仲裁、预留状态机、omExeGrant、pauseGen、**五点核验、repairPass 数据面（SW 只读提供事实）**、墓碑判定、scrubEcho 组装层、guardOwners 共同仲裁表、om:guard-arb 处理 |
| src/background/service-worker.js | initTaskHost 接线（S-03 桩容错保持） |
| src/storage/conversations.js | 统一锁 + 真值归并 + 差集删除保护 + vela-index 单写者 + 全局锁序 + restoreFromBackup 契约化（§3.1）；**deleteConversation 治理下沉（abort-first / 墓碑检查，§3.4）** |
| src/ui/chat-ui.js | 候选 / 撤销写、route 前置入口、托管 streaming、pagehide 早退 + **首跳豁免（两处保持直写）** + repairPass 调用、占用豁免停止钮、旧链 guard arbitrate 注入、追问路由（§2.6 / §7.3） |
| src/llm/store.js | 静态导入 conversations 锁内部助手（§3.1，v5 遗留项落地） |
| src/llm/browser-tools.js | guardNewTabs arbitrate 参数 + cleanup 句柄（finish 幂等）、runHostOf / runTabOf、bag.nav 贯穿（resolveTarget → guard → facts → judge → run → reviewNavBind）、wait_for 等待文本进 scrub 集合、四出口能力一致性、AUTO_RUN 身份失效 → 强制 ask 分支 |
| src/llm/tool-loop.js | emit 出口接 SW scrub 包装（可选 transform 接缝，默认恒等——旧链行为不变） |
| src/perm/runtime.js | probe bind 出卡冻结携带（ask/redline/run/auto-run 统一）、身份失效 → 强制 ask（绕过免审）分支 |
| src/perm/decide.js | 无算法改动（AUTO_RUN 次序不动）；身份失效强制问的分支在 runtime 接线层 |
| src/content/injected.js | clickByRef hardened expect（docGen / elemToken / ref 单注入核验）、snapInteractive 写 docGen 标记（自包含嵌入，sensitive-input 嵌入不动） |
| src/ui/nav-guard.js | **零改动**（settle 四行表现状即 S'-01 断言消费点） |
| src/options/options.js | **删除入口零改动**（options.js:472 照旧调 deleteConversation；治理下沉 conversations.js——S'-05 显式声明项） |
| src/options/（容量面板） | 「后台待归并」块 + discard-final op 消费（S'-04，步骤 2） |
| scripts/fixtures/pages/ | popup-pwd.html 表单跳转修正（v5 保持）+ nav-change.html（新增） |
| scripts/verify-card-nav-guard.mjs | 两条回归断言不动；新增托管放行断言并存（§6 矩阵行） |
| scripts/verify-hosted-task.mjs | 新增（suites.mjs 普通浏览器组登记） |
| scripts/test-task-host-unit.mjs | 扩（§5 单测清单全项） |
| scripts/test-storage-unit.mjs / test-capacity-unit.mjs | 保护记录删除行为（跳过移除 + 索引保留） |
| scripts/test-type-text-unit.mjs | 四车道（同值传播 / 跨帧 / 白名单 / CN3 保持） |
| scripts/test-perm-runtime-unit.mjs | auto-run 身份失效强制问 |
| scripts/lib/suites.mjs | 登记行（新 offline / 浏览器组条目） |
| **不触碰** | bridge/ 全部、manifest.json、selection-popup.js、src/content/bridge.js、翻译 / 导图 / 媒体 / 知识库链路、其他 docs |

**语义翻转登记（S'-06 采纳；每条在提交与 PR 描述逐条对应）**：
①占用持续代维——finalizing / persist-failed 不释放占用（v5 D:171 自相矛盾句作废，D:443 为准）；
②停止按钮占用豁免——托管会话 R.send 在占用期间保持停止可达（B07③）；
③paused 释放占用（N01 保持，finalizing / persist-failed 显式例外）；
④启动 route 仲裁取代 200ms 缓存前置闸（B-06 → C-05 route op）；
⑤busy 撤销绑定——候选删除 + 绑定权威 answer，禁止旧任务身份写进另一回答（C-01）；
⑥pagehide 首跳豁免 + 锁后修复遍（B-02①「一律经锁」收窄为「非销毁调用经锁」，C-03）；
⑦等序恢复语义——已 done 直接核验不重放（v5 D:590「重放」表述作废，C-06）；
⑧persist_issue / end 帧分离——「end 带 persistError:true」变体废除（C-07）；
⑨终态枚举新增 `stopped`（用户停止收口，含 finalLost 场景）；
⑩type_text 红线 reason 类别化（限 type_text 工具域；点击类 CN3 reason 不变，S'-06 收窄申报）；
⑪统一授权命令——allowSite / allowRemember outcome 名废除（C-12a / S'-07 D:291）；
⑫auto-run 身份失效强制重新确认——绕过既有免审规则一次（C-11，变严例外）；
⑬旧链守卫纳入共同仲裁——v5「旧链不经过所有权表」作废（不传 arbitrate 的历史调用方行为不变，C-10）；
⑭删除行为差异——受保护记录跳过移除 + 索引保留（普通记录照旧，测试容量 pin 保持，C-02）；
⑮索引单写者全局锁序 vela-migration → vela-index → vela-conv（S'-02）；
⑯五点核验取代四点（新增⑤ loadConversations 可发现性；四点项内容不变）；
⑰final-pending 收窄——persist-failed（未归且未在重试链之外的定义）不再阻塞新 start（C-05）；
⑱墓碑 deleted-discarded——未确认 Final 的 TTL 永不删红线新增显式例外（删除会话的迟到 Final 清理，
C-08，7d TTL）；
⑲hosted 审批显示差异——字段映射、gate-failed 无能力位、统一命令按钮语义（C-12a）；
⑳resume 携带 pauseGen——旧代次请求不推进新暂停轮（C-12b）。

**既有断言保留清单（与上表互为反面，逐条点名不翻转）**：CN1 / CN2 / CN3（含 CN3 reason 清空 pin
:422）、S2 pins（:396-424）、verify-card-nav-guard §3b pagehide 探针（:524-559）与 agent 中断落盘
（:632-638）、verify-perm-redline / verify-perm-masking 全部、test-perm-unit PINS、test-storage-unit
删除=先索引后移记录 pins（:81-98）、test-capacity-unit 容量行为 pins（:262-286）、test-occupancy-unit
（pagehide 清键 :397-399、写入口守卫 :402-416、代维覆盖 :418-430、UI 同步 :432-441）、test-type-text-unit
（敏感硬拒 :565-590、零回显 :589、buildDisplayArgs :594-601、approval 零回显 pin :614）。

## 附录 A：R5 十二条解冻条件逐条对照（不弱化声明）

| # | 解冻条件（R5 原文） | v6 机制位置 | 不弱化声明 |
|---|---|---|---|
| C-01 | 建立真正的会话级预留记录及其状态转换，锁内检查整个会话的启动所有权。busy 应撤销本次候选并绑定权威 answer，禁止将旧任务身份写进另一个回答。对账不得把有效预留直接判成孤儿。 | §2.1.1：`conv.hostStart` 记录级字段 {taskId, answerId, state:'reserved'/'accepted', reservedAt, viewId}；候选与预留同一 updateConversation 临界区写入；锁内检查整个会话所有权（他视图 hostStart 在场 → 不写、转 attach）；busy → 锁内删候选 + 清 hostStart，绑定指针只在视图内存；对账加 15s 宽限保护前置 | 预留是记录级持久字段非内存变量；busy 撤销语义全有；宽限窗口显式（15s = 5×3s ack 超时）；验收 12①-⑤ |
| C-02 | 明确记录、受保护 answer、顺序索引的共同不变量，规定跨会话索引并发更新方式，并增加重载后的可发现性断言。仅检查底层记录键存在不够。 | §3.1：不变量「记录键 ⇔ 索引 id；受保护记录全量保索引 + 其受保护 answer 保 items」；vela-index 全局单写者锁 + 锁序 vela-migration → vela-index → vela-conv；索引更新对存量合并不重建；五点核验第⑤点 = loadConversations() 可发现性 | 可发现性断言进验收 16⑤；「仅键存在不够」原文照应——⑤明写三者在场才算过；测试容量 pin 保持 |
| C-03 | 给销毁路径设计可在首跳提交的持久化交接机制，由可继续存活的主体完成后续锁内归并，并保留现有两条浏览器回归断言。若涉及 SW 写 conversations，需同步向 owner 申报红线调整。 | §2.6.1：首跳豁免（两条 pagehide persistStopped 单跳直写逐字节保留 = 首跳提交的持久化交接）+ 锁后修复遍（存活视图 repairPass：Final 重放 / SW 镜像重绑 / 零写入三向）；两条回归断言语义保持；不涉 SW 写 conversations（owner 禁令内闭合，无需申报红线调整） | 首跳 = 持久化交接本体（终局意图 + 尽力正文一跳落盘）；修复遍幂等；边界（全部视图关 + SW 死）显式登记能力边界表；验收 16①②⑥ |
| C-04 | 分离宿主身份校验、任务发现权限、已 attach 的操作权限，定义未 attach 时允许的只读查询及不存在任务的合法响应，并保留页面来源校验。 | §4.1：L1 身份（id + url 双重，页面来源校验保留；fullpage.js:134-138 校验先例更正）；L2 发现（status/list 免 attach，`{ok:true, found:false}` 合法响应）；L3 操作（not-attached / not-found 独立码） | 三层独立、错误码可区分；「不存在任务的合法响应」明确定义；v5 D:512 错误陈述作废；验收 20 |
| C-05 | 前置闸应具备原子取得执行权的能力，明确本地执行的取得与释放协议。将暂停旧任务收口和新轮执行模式分开决策，覆盖新轮无法托管和旧 Final 写失败的情况。 | §2.1.2：route op 每 conv 串行临界区六应答（原子取得执行权）；omExeGrant:<convId> 授权键 + vela-grant CAS（取得/释放协议：终态释放、30s 过期、500ms 节流续期）；暂停收口（SW supersede）与新轮模式（eligibility 裁决 grant-local / grant-start）分开决策；新轮不可托管 → supersede-grant-local；旧 Final 写失败不阻塞（final-pending 收窄） | 拒绝码 local-executing 使互斥可断言（验收 18⑤⑥）；SW 不可达 CAS 自取同域互斥；paused 收口收口在 SW（无视开关/引擎/知识库） |
| C-06 | 将归并序号、终态状态及身份作为一次不可分割的持久化结果。孤儿处理及冷启动中断判定必须优先识别已归并证明，明确等序恢复与清理失败的重试顺序。 | §3.3：content + finalAppliedSeq + done（不可逆终态标志）+ 身份**单次原子写**；不变量 finalAppliedSeq 在场 ⇒ done ⇒ 终态；§2.2.1 判定次序表：已归并证明**优先**于孤儿 / 中断判定；等序 = 已归并 → 直接核验不重放；清理重试：五点核验 → 先删 Final → 后清镜像，失败重试不重做内容归并 | done 标志新增（数据模型影响已列）；判定次序表逐格；D:590「重放」作废；验收 17⑦⑧ |
| C-07 | 给失败通知与最终完成建立不同的事件语义，明确占用、重试、停止和重连行为。截断快照不得覆盖更完整的现有正文，并须持久保留截断提示。 | §2.3 + §3.2：persist_issue 帧（非结束、可重试、占用保持、重连保持占用语义）vs end 帧（仅 Final 持久化全量或降级成功后；recoveredAfterIssue）；「end 带 persistError:true」废除；用户停止 → 终态 stopped + finalLost；截断合并护栏（existing.content.length > final.content.length && truncated → 不覆盖正文，只并 steps/注记/seq）+ 截断提示持久进 answer meta | 帧枚举断言（验收 17①②③）；D:171 占用矛盾修正（持续代维）；D:445-447 作废；80KB/5KB 场景车道 |
| C-08 | 定义显式删除与任务收尾的串行顺序、迟到写拒绝机制及全部删除入口。对重生成明确旧 answer 的保留、归并或显式废弃规则，避免产生无锚 Final。 | §3.4：deleteConversation 锁内序（读 → 非终态托管 → SW abort 先行 → 终态 settle → 删记录+索引）；SW 不可达拒删；墓碑 omHostDeleted:<convId>（7d TTL）拦迟到 Final（写入前拒 + 已写判 deleted-discarded 清理）；全部删除入口清单（chat-ui 删除 / options 容量 :472 / 清空会话——治理下沉后同一入口）；重生成：先归并后切片（paused 经 route:supersede） | 串行顺序锁内固定；无锚 Final 全库扫描断言（验收 19④）；options 入口零改动行为正确（治理下沉声明）；TTL 例外显式登记（语义翻转⑱） |
| C-09 | 明确零回显究竟约束输入数据来源，还是约束所有输出字符串。六出口全覆盖需统一处理跨工具、跨帧及最终累积数据，并加入实际同值传播测试。固定文案误报需独立处理。 | §2.4.1：口径 = 数据来源（T 集合 = 本轮 type_text 输入 ≥8 字符 + 逐字前缀派生）；单点 scrubEcho 在 SW 组装层覆盖六出口**最终组装串**（跨工具 / 跨帧滞回一帧 / 最终累积）；echo_scrub 重绘指令处理已发出序列；同值传播（T 值作任意工具参数）入集合；FIXED_COPY_ALLOWLIST 白名单独立处理（代码常量句，插值不进） | 四车道测试含实际同值传播（wait_for）与跨帧拼接（验收 14）；CN3 点击 reason 明确不在域（非弱化——点击目标文字非输入数据）；敏感硬拒 block 短路保持更严 |
| C-10 | 所有可能操作同一目标 tab 的护栏进入共同仲裁范围，或明确拒绝混合并发。工具必须通过自身 finally 或可由宿主调用的清理句柄保证监听实际拆除，测试应检查监听数量及真实副作用。 | §2.5.1：选共同仲裁（guardOwners 表在 SW；旧链经 om:guard-arb 远程进同一张表；SW 不可达视图本地 Map 回落）；清理句柄 finish 幂等 + task.cleanup[] 三重保证（工具 finally / per-step finally / 终态兜底）；释放时序统一 = finish（监听已拆）后才释放所有权 | 测试明写监听计数 + 真实副作用（验收 21①②③）；「异常直接释放」双轨废除为单一时序；不传 arbitrate 者逐字节不变（兼容开关，非弱化——并发场景正是闭合对象） |
| C-11 | 出卡前固定与展示目标同一份身份，执行时在同一次注入中检查文档、元素及编号，再点击。明确自动放行路径的身份复核，以及失效重试是否强制绕过已有免审规则重新确认。 | §2.5.2：出卡时冻结 gate probe bind 进 pendingApproval.target（卡面展示与核验同一对象）；clickByRef hardened expect{ref, elemToken, docGen} 单注入核验（文档代次 → 元素存活+身份成对 → 编号一致 → 同函数体点击）；auto-run 以 gate 时刻 bind 为基准同样单注入核验；失效重试**强制**绕过免审重新确认（答 R5 之问：是，强制） | 两段式「先查后注」废除；docGen 文档代次新增（typeByRef 先例扩展）；auto-run 强制重确认 = 变严（语义翻转⑫）；验收 15 全链 |
| C-12 | 审批按当前待审批对象的 kind、能力位和存活状态原子校验，统一授权命令形式，并定义 stop 与授权副作用的顺序。resume 必须绑定暂停代次或对应的暂停事件序号，旧代次请求不得推进新暂停轮。 | §2.4.2（C-12a）：SW 每 conv 串行临界区四项原子校验（存活 / kind / 能力位 rememberable+siteAllowed / 对象一致）；统一命令 {action:'allow'|'deny', remember?, site?}（allowSite/allowRemember 废除）；stop 与 decide 同队列全序：stop 先 → approval-gone 无副作用，decide 先 → 副作用已存后 stop 收口。§7.3（C-12b）：pauseGen 代次校验，旧代次拒 stale-pause-gen 不推进；resumeToken 同代次幂等 | 四项校验逐项可测（验收 22）；invalid 不消费待审批（B-11 保持）；副作用次序存储级断言；「旧代次不得推进新暂停轮」逐字落实（验收 13） |

**R4 十三项残余闭合落点速查**（完整追溯表见文首）：B-01→§2.1.1/§2.6.1（预留 v2 + 首跳交接）；
B-02→§3.1（契约 v2）+ §2.6.1（首跳豁免修订）；B-03→§3.3（五点 + done）+ §2.2.2（S'-03 时间边界）；
B-04→§3.2（C-07 重写 finalizing 生命周期）；B-06→§2.1.2（route op 取代前置闸）；B-07→§2.4.1（C-09
口径 v2）；B-08→§2.5.1（C-10 共同仲裁 + 清理句柄）；B-09→§2.5.2（C-11 出卡定版 + 单注入）；
B-11→§2.4.2（C-12a 原子校验恢复能力位校验）；B-12→§7.3（route 对齐 + C-12b 代次）；N01→§2.6
（占用行修正）+ §2.1.2（原子仲裁）；N02→§7.3（resume 契约五条）；S02→§4.1（C-04 重写）。
R4 已闭合四项（B-10→§2.5 焦点结算时序；S-01→§2.5 四出口；S-03→§2.1/§2.2 桩容错；S-05→§2.2 能力
边界表 + §3.4 新增行）本版不回退。

（全文完）
