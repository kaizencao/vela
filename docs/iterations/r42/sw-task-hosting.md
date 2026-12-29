# r42 C 项设计说明：LLM 任务循环搬 SW 后台托管（task-host）

状态：设计先行稿（施工按本文分步，每步带回归断言）。 B 项（S2 关闭按钮豁免）已单独交付（91d16a7）。

## 0. 问题与目标

LLM 任务（tools 模式）的工具循环现在跑在视图里（chat-ui.js 调 `runToolLoop`，callModel /
approve / gate / onEvent 全部视图侧注入）。聊天卡随宿主页走：宿主页一跳转，卡 iframe 销毁，
`pagehide` 里 abort + 落盘——京东场景「搜索提交 → 跳结果页 → 任务继续」今天做不到。

目标：循环搬进 MV3 service worker 托管，宿主页跳转 / 卡片收起展开 / 视图关闭都不打断任务；
视图（侧边栏 / 独立聊天页 / 页内卡）变成纯渲染 + 审批 + 停止的接入端，可随时断开重连。

## 1. 可行性事实（本轮已核实）

- `tool-loop.js` 纯逻辑、零 DOM/chrome 依赖（callModel/approve/gate/onEvent/signal 全可注入）
  ——SW 可直接跑。
- `store.js`（streamChat）无 `window`/`document` 依赖，fetch/SSE 在 SW 可用。
- `browser-tools.js` / `nav-guard.js` 无 DOM 依赖；工具执行只靠 `chrome.scripting` /
  `chrome.tabs` / `chrome.downloads` / `fetch`，SW 全可用；host_permissions 已是 `<all_urls>`，
  injected.js 自包含注入不变。
- perm 各模块（decide/redline/runtime/site-rules）除 site-rules 碰 chrome.storage（SW 可用）外
  零浏览器全局，闸门原样搬。
- manifest 权限现状：`storage/sidePanel/contextMenus/scripting/downloads/offscreen` +
  `<all_urls>`。**本设计不需要新权限**，不动 hello caps。心跳不引入 `alarms`：任务活跃期间用
  `chrome.storage.session.get` 每 20s 一次的轮询（任何扩展 API 调用都重置 SW 30s idle 计时）。

## 2. 架构：SW 侧 task-host，视图侧接入

### 2.1 SW 新模块 `src/background/task-host.js`

- **任务注册表**：内存 `Map<taskId, runner>` + `chrome.storage.session` 镜像键
  `omHostTasks`（taskId → `{convId, answerId, state, startedAt}`，会话级，浏览器重启即清，
  无僵尸任务）。`state ∈ running/awaiting-approval/finished/stopped/error`。
- **事件通道双轨**：
  - live：Port `om-task-host`。视图 connect 后按 convId attach；SW 广播归一化事件
    （复用 agent 事件词汇：message_chunk / tool_call / tool_call_update / turn_end），
    同一 port 保序，事件带 seq。
  - 迟到者：视图从 `conversations` 存储读 answer 离线重放（现有
    `answer.meta.tools.steps` + render 重放机制不变），attach 时 SW 再补发一条
    「当前全量渲染状态」对齐，之后走增量。
- **心跳**：有 running/awaiting 任务时 20s 一次 `storage.session.get`；全空闲即停。
  已知风险：挂起未读完的 fetch response 本身**不**重置 idle 计时，必须显式心跳（写进代码注释）。
- **op**：`start`（带 conv/answer/消息与设置快照，SW 侧构造 callModel=streamChat、
  tools=BROWSER_TOOLS、gate=nav-guard+permGate 完整链——今天 chat-ui 里那段接线原样搬）、
  `attach` / `decide`（审批应答）/ `stop`（abort）。
- **审批路由**：SW 判 `ask` → 广播 `approval_request`；所有接了该 conv 的视图都画卡，
  谁先应答谁生效，SW 广播 `approval_settled` 让其余视图撤卡。现有 askToolApproval 的
  UI 拆成「渲染 + 应答回调」两半，hosted 模式应答走 port 而非本地 resolve。
- **并发**：每任务独立 runToolLoop 实例；多任务并存由注册表管，互不共享 state bag。

### 2.2 三宿主如何重连视图（裁决问题①）

- **重连按 convId/taskId，与 pageKey 页绑定解耦**：宿主页跳到结果页后 pageKey 变了，
  卡片 init 的 pageKey 推导匹配不上——这正是要绕开的。规则：
  1. 视图打开（或打开某会话）时查 `omHostTasks`：该 conv 有运行中任务 → port attach，
     从「当前全量状态」恢复渲染；顶栏显示「任务在后台运行」。
  2. 独立聊天页 / 侧边栏：会话列表对运行中任务的会话亮角标（复用 `syncTaskBadge`
     的绿点语义），点开即接入。
  3. 卡片：card init 的会话选择在既有顺序之外加一条——**有运行中托管任务的最近活跃会话
     优先展示**（`cardAdopt` 的「无页绑定」限制对托管任务豁免：任务在跑，认领它不会串内容，
     只会接上正在进行的轮）。
  4. attach 无应答（注册表有键但 SW 已死 / 浏览器重启清了 session）：按「已中断」渲染，
     复用 persistStopped 的已中断落盘语义。
- 多视图同开同一会话：都 attach 都渲染，审批卡先应答者生效（approval_settled 撤他卡）。

### 2.3 pagehide 落盘与新托管的关系（裁决问题②）

- **托管轮**：`pagehide` 不再 cancel/abort——视图只是离开，port 自然断开。落盘分两层：
  - 离开前：现有 `persistThrottled`/`scheduleFlush` 照常把已渲染内容落盘（不变）。
  - 离开后：**SW 不直写 conversations**（流式持久化模型的权威值在各视图内存 localContent，
    SW 直写会撞读-改-写红线）。增量事件缓冲在 SW 内存环形缓冲（对齐 bridge 的 500 帧语义），
    视图回来 attach 时补发全量、由视图落盘。
  - 极端兜底：用户再不开视图且 SW 被杀 → 丢失的是最后一次视图落盘之后的增量；
    已落盘部分不丢。比今天「整轮死」仍是净改善。turn_end 时 SW 直写最终 answer 列为
    Phase 4（收尾一次性写可避开流式读-改-写，但先不混进步骤 1）。
- **非托管轮**（开关关 / SW 异常回落）：`persistStopped` 现状原样保留——非托管保底 +
  托管异常兜底。已实测的销毁窗口结论（单跳直写、落盘先于 cancel）正是这条保底路径的依据；
  托管路径 pagehide 不走 cancel，落盘由视图 flush + SW 环形缓冲补发接管，两套并存互不覆盖。

### 2.4 桥零 diff 如何保持（裁决问题③）

- 步骤 1 只覆盖 `engine:'llm'` 的 tools 模式（京东场景就是 LLM 任务）：全部改动在扩展侧
  （`src/background/task-host.js` + chat-ui 接线分支 + 车道），`bridge/` 零 diff，
  WS 协议、归一化事件词汇、hello caps 都不动。
- agent 引擎托管（SW 开 WS 到 127.0.0.1:39217）列为 Phase 3：届时 SW 的 WS Origin 是
  `chrome-extension://<id>`，理论上过 bridge 的 Origin 前缀检查，但**先实测 SW WS 生命周期
  与真实握手再动**；若实测需要动 hello caps 或加权限，按红线先停下来问，不自行加。

## 3. 分步交付（裁决问题④）

| 步骤 | 内容 | 验收 |
|---|---|---|
| 1（本轮） | task-host 骨架 + 最小链路：tools 模式托管，`llmSettings.chat.hostTasks` 开关**默认关**；start/attach/decide/stop + 心跳 + 审批 port 化 + pagehide 托管轮不取消 | 车道 §6：开关打开，popup-pwd 夹具链——关弹窗（B）→ 同 tab 搜索提交 → 跳结果页任务不断线 → 读结果；关闭关时既有车道全绿（默认关 = 零回归） |
| 2 | 卡片重连规则（2.2 第 3 条）+ 三宿主重连断言补全 | results 夹具重开卡断言接入成功 |
| 3 | agent 引擎托管（SW WS） | 先实测 SW WS lifetime / bridge Origin，需动 caps/权限则停下问 |
| 4 | SW 收尾直写最终 answer（避开视图代理空窗） | 流式持久化模型红线复审后动 |

每步小提交，每步带回归断言；既有断言只新增，语义翻转处（§6 托管链、Phase 2 重连）
逐条在提交与 PR 描述申报。

## 4. 红线自查表

- bridge/ 零 diff（步骤 1、2 不碰）；manifest 停 1.21.0、不加权限、不动 hello caps。
- selection-popup.js 不动；敏感凭证硬拒绝与零回显不放宽（托管只换运行位置，闸门代码同一份）。
- 测试夹具 mock LLM、`*.test` 占位域名；`scripts/` 新增行零真实域名（B16 守卫）。
- 流式持久化模型不变（SW 不直写 conversations，见 2.3）。
