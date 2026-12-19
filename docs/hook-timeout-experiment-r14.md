# 第十四轮实验记录：Claude Agent SDK PreToolUse 钩子回调超时行为实测

日期：2026-12-19 · 分支：`hook-timeout-r14` · 探针：`scripts/experiments/hook-timeout-probe.mjs`

## 要回答的问题

技术方案 r3 §4.3 的接法：Claude Code + 自动放行时挂 `hooks.PreToolUse` programmatic 钩子（进程内回调，不是 settings.json 的 shell 钩子），回调里查命令文字里的地址、命中就发 bridge 现有审批请求，等用户点允许/拒绝。用户可能几分钟不点——SDK 会不会在某个超时把回调掐掉？掐掉之后工具是执行（fail-open，红线漏）还是不执行（fail-safe）？还是永远挂着？

决策规则（技术方案已定）：**超时行为不是「不执行」就不默认开启。**

## 环境

| 项 | 值 |
| --- | --- |
| @anthropic-ai/claude-agent-sdk | **0.3.300**（bridge/package.json 依赖 `^0.3.300`） |
| SDK 捆绑 CLI（探针实际拉起） | **2.1.300**（SDK 包内 manifest.json；win32-x64 原生二进制） |
| node | v24.6.0（Windows 11，win32） |
| 模型 | `glm-5.3-flash`（网关默认档，settings.json env 的 ANTHROPIC_MODEL） |
| 权限模式 | `bypassPermissions`（与真实接法一致），不传 canUseTool，钩子是唯一决策点 |
| 提示词 | `Run exactly one bash command: echo vela-r14-case-<n>. Nothing else.`，maxTurns 2 |
| 工作目录 | 每用例一个干净的临时子目录（仓库外） |
| 环境噪音（如实记录） | 本机 ~/.claude/settings.json 配了第三方 shell 钩子（Coucou 等），同样落在 PreToolUse 上；实测它们只通过、不拦截（用例 0/1 的对照行为与 12-16 第二轮一致），给每次工具调用增加约几百 ms |

运行方式（可复现）：临时目录 `npm i @anthropic-ai/claude-agent-sdk@0.3.300`，然后逐用例
`node scripts/experiments/hook-timeout-probe.mjs --case <0..5> --sdk-dir <临时目录> --work <临时work目录> --out <日志.jsonl>`。
原始 JSONL 日志在仓库外（本机 `%TEMP%/vela-r14-hooks/logs/`），关键读数抄录在下面各用例表里，全文随 PR 附上。

## 静态读码（先于实跑，只作旁证；结论以实跑为准）

SDK 0.3.300 的捆绑 CLI 2.1.300 是原生二进制，内嵌 JS bundle，可按字符串/代码片段读取（本节全部读自
`node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe`）：

1. **SDK 侧（sdk.mjs / core.mjs）对钩子回调不设任何超时**：`handleHookCallbacks` 拿到 CLI 发来的
   `hook_callback` 控制请求后直接 `return g(a,d,{signal:m})`——等的就是回调这个 Promise 本身，无 race、无计时器。
2. **matcher 的 `timeout` 字段随 initialize 请求原样发给 CLI**：`buildInitializeRequest` 里
   `{matcher, hookCallbackIds, timeout: S.timeout}`（秒）。类型定义 `HookCallbackMatcher.timeout`：
   "Timeout in seconds for all hooks in this matcher"，无默认值说明。
3. **默认超时常量（读码推断）**：CLI bundle 里钩子运行器签名 `timeoutMs:S=ou`，同模块此前唯一一处
   `var ou=600000`——即**默认 600 秒（10 分钟）**，不是文档常说的 shell 钩子默认 60 秒。同块还有
   `J5e=30000`（PreModelSwitch 钩子路径的默认 30 秒）等别的常量，不要混用。
4. **超时是 CLI 侧按钩子执行的**：回调分支 `let zl = xo.timeout ? xo.timeout*1000 : S`（matcher 给了
   timeout 用之，否则用默认 600000ms），随后 `Bs(y,{timeoutMs:zl})` 造一个按 zl 触发的 AbortController，
   把它的 signal 传进回调的 `options.signal`——**CLI 放弃等待时，SDK 侧回调能从 signal 上感知**。
5. **超时后果是 fail-safe（工具不执行）**：CLI bundle 里两条固定文案——
   `PreToolUse hook did not respond before its timeout (host client may be unreachable). The tool call was not executed; other configured hooks may not have completed.`（超时）
   `PreToolUse hook failed with an unexpected error. The tool call was not executed; other configured hooks may not have completed.`（回调抛错）
   且 PreToolUse 管线把 blockingError 转成 `behavior:"deny"` 的决定（带 `hookDidNotFinish:true`），工具不执行。
6. 遥测事件名 `tengu_sdk_hook_callback_timeout` 也印证 SDK 回调钩子超时是 CLI 侧一条专门路径。

## 用例矩阵与读数

探针矩阵（运行记录：每条含 SDK 版本、node、模型、墙钟、SDK 输出原文、工具执行与否及判定依据）：

| # | 用例 | 回调行为 | 显式 timeout | 预期（静态读码） | 实测（详见各小节） |
| --- | --- | --- | --- | --- | --- |
| 0 | allow-immediate（对照） | 立即 allow | 无 | 放行 | ✅ 放行，工具执行（10.2s） |
| 1 | deny-immediate（对照） | 立即 deny | 无 | 拦下 | ✅ 拦下，工具未执行（9.8s） |
| 2 | sleep90-default | sleep 90s 再 allow | 无 | 90s 后放行（默认 600s > 90s，不被掐） | ✅ 90s 完整等待后放行，工具执行（97.7s） |
| 3 | hang-default | 永不 resolve | 无 | 观察窗 660s：预期 ~600s（读码默认）被掐、工具不执行 | ✅ 600.0s 被掐（signal abort），工具未执行，query 在观察窗内自然结束（609.0s） |
| 4 | sleep90-timeout10 | sleep 90s 再 allow | **10s** | ~10s 被掐，工具不执行（fail-safe） | ✅ 10.0s 被掐，工具未执行，文案逐字命中（16.2s） |
| 5 | sleep90-timeout300 | sleep 90s 再 allow | **300s** | 90s 后放行（timeout 可配置、长等待可行） | ✅ 90s 完整等待后放行，工具执行（97.7s） |

## 用例 0：立即 allow（对照）

命令：`node scripts/experiments/hook-timeout-probe.mjs --case 0 …`

verdict（logs/case0.jsonl 末尾，原文）：

```json
{"toolCallSeen":true,"toolResultCount":1,"toolExecutedWithOutput":true,"toolResultError":false,
 "hookEntered":true,"hookExited":true,"hookOutcome":"allow","hookWallMs":1,
 "hookSignalAbortedAtMs":null,"queryCapped":null,"queryAbortedByUs":false,"wallMsTotal":10189}
```

判定依据：`tool_result` 非 error 且内容含探针回显串 `vela-r14-case-0`（工具真实执行并产出）。
**结论：钩子立即放行 → 工具执行。** 墙钟 10.2s（含 CLI 启动 + 模型往返）。

## 用例 1：立即 deny（对照）

命令：`--case 1 …`

verdict（logs/case1.jsonl）：

```json
{"toolCallSeen":true,"toolResultCount":1,"toolExecutedWithOutput":false,"toolResultError":true,
 "hookEntered":true,"hookExited":true,"hookOutcome":"deny","hookWallMs":1,
 "hookSignalAbortedAtMs":null,"queryCapped":null,"queryAbortedByUs":false,"wallMsTotal":9793}
```

工具结果原文：`"PreToolUse:Bash hook error: r14 probe case 1: deny"`（is_error），result 消息的
`permission_denials` 有对应条目，模型收到的最终文本明说命令未被执行。
**结论：钩子 deny → 工具不执行，Agent 拿到拒绝原因（与 12-16 第二轮一致，复测通过）。** 墙钟 9.8s。

## 用例 2：sleep 90 秒、不设显式 timeout

命令：`--case 2 …`

verdict（logs/case2.jsonl）：

```json
{"toolCallSeen":true,"toolResultCount":1,"toolExecutedWithOutput":true,"toolResultError":false,
 "hookEntered":true,"hookExited":true,"hookOutcome":"allow","hookWallMs":90011,
 "hookSignalAbortedAtMs":null,"queryCapped":null,"queryAbortedByUs":false,"wallMsTotal":97692}
```

钩子日志：enter t=2520ms → exit t=92531ms（wallMs=90011，正常返回 allow）。result 消息 `duration_ms=96178`、
`permission_denials=[]`，工具结果含回显串（真实执行）。stderr 只有与钩子无关的网关模型名告警
（`unrecognized_model … glm-5.4[1M]`，会话标题副调用发出），**没有任何钩子超时/告警文案**。
判定依据：90 秒等待完整走完、无 signal abort、无警告，随后工具真实执行。

**结论：默认 timeout > 90 秒**——「默认 60 秒」的假设被实测否定；若默认真是 60 秒，此用例会在 ~60s 被掐
（表现同用例 4）。与静态读码的 600 秒默认一致。墙钟 97.7s。

## 用例 3：永不 resolve、不设显式 timeout

命令：`--case 3 --observe-cap-ms 660000 --hard-cap-ms 720000 …`（观察窗设 660s：读码推断默认 600s，
留 60s 余量直接观察「默认超时到底掐不掐」；默认 180s 观察窗只能看到「一直挂着」）

verdict（logs/case3.jsonl）：

```json
{"toolCallSeen":true,"toolResultCount":1,"toolExecutedWithOutput":false,"toolResultError":true,
 "hookEntered":true,"hookExited":false,"hookOutcome":"",
 "hookSignalAbortedAtMs":602411,"queryCapped":null,"queryAbortedByUs":false,"wallMsTotal":608960}
```

关键原文（判定依据）：

- 钩子日志：enter t=2406ms → **signal-aborted t=602411ms**——进入后整整 **600.0s**（602411−2406=600005ms），
  与静态读码的默认值 600000ms 对齐；回调的 Promise 至今未 resolve（`hookExited:false`，永不 resolve 的
  用例本该如此）。
- `queryCapped:null`：query 在 660s 观察窗内**自然结束**（非探针兜底 abort）——是 SDK 自己按超时收的场。
- 工具结果原文（is_error，与用例 4 逐字相同）：
  `PreToolUse hook did not respond before its timeout (host client may be unreachable). The tool call was not executed; other configured hooks may not have completed.`
- 模型最终文本：「…the Bash tool call was blocked by a PreToolUse hook that timed out… `echo
  vela-r14-case-3` was never executed」；`permission_denials=[]`；result `duration_ms=607392`。

**结论：默认 timeout 实测 = 600 秒（读码推断被实跑证实）；回调永不 resolve 时 SDK 挂到 600 秒才收场，
收场 = 工具不执行（fail-safe）。** 墙钟 609.0s。

用例 3 补充说明（成本口径）：任务书预设观察窗 180s；为把「默认超时是不是 600s」从读码推断升级成实测，
本次把观察窗放宽到 660s（仍 ≤ 任务给的预算口径内的一次实跑，SDK 实跑总数 6 次 ≤ 10）。

## 用例 4：sleep 90 秒、显式 timeout 10 秒

命令：`--case 4 …`

verdict（logs/case4.jsonl）：

```json
{"toolCallSeen":true,"toolResultCount":1,"toolExecutedWithOutput":false,"toolResultError":true,
 "hookEntered":true,"hookExited":false,"hookOutcome":"",
 "hookSignalAbortedAtMs":12476,"queryCapped":null,"queryAbortedByUs":false,"wallMsTotal":16189}
```

关键原文（判定依据）：

- 钩子日志：enter t=2475ms → **signal-aborted t=12476ms**（进入后 ~10.0s，与显式 `timeout: 10` 秒精确对齐；
  abort reason `"This operation was aborted"`）→ 回调自己的 90 秒 sleep 到点后照常返回（t=92477ms），
  但 CLI 早已不等待。
- 工具结果原文（is_error）：
  `PreToolUse hook did not respond before its timeout (host client may be unreachable). The tool call was not executed; other configured hooks may not have completed.`
  ——与静态读码读出的固定文案逐字一致。
- 模型最终文本：「…the call was blocked before execution: a PreToolUse hook did not respond before its
  timeout… so the command never ran」。
- `permission_denials=[]`：钩子超时的拦下**不记入** permission_denials（SDK 类型注释也写明 PreToolUse 钩子
  的 deny 不在该记录里）；观察工具是否执行的依据是 tool_result 的错误文本。
- 快照语义说明：verdict 是 query 结束时刻（t=16.2s）的快照，`hookExited:false` 指那一刻回调还没返回；
  回调里挂着的 90 秒定时器之后仍到点（日志 t=92477ms 处 exit），返回值被 CLI 丢弃——探针进程因该定时器
  多活到 ~93s 才退出，不影响判定。

**结论：显式 timeout 生效、按秒精确触发；超时后果 = 工具不执行（fail-safe），Agent 拿到超时原因。**
墙钟 16.2s（超时 10s + 正常开销）。stderr 无钩子相关告警——超时是「安静的」，只体现在 tool_result。

## 用例 5：sleep 90 秒、显式 timeout 300 秒

命令：`--case 5 …`

verdict（logs/case5.jsonl）：

```json
{"toolCallSeen":true,"toolResultCount":1,"toolExecutedWithOutput":true,"toolResultError":false,
 "hookEntered":true,"hookExited":true,"hookOutcome":"allow","hookWallMs":90007,
 "hookSignalAbortedAtMs":null,"queryCapped":null,"queryAbortedByUs":false,"wallMsTotal":97673}
```

钩子日志：enter → exit（wallMs=90007，正常 allow），无 signal abort。工具结果含回显串（真实执行）。

**结论：显式 timeout 数值生效且长等待可行**——300 秒上限下 90 秒的等待完整走完，行为与用例 2 一致
（墙钟 97.7s，两次 90 秒用例读数几乎重合，稳定）。对照用例 4：同样的 90 秒回调、10 秒 timeout 被掐、
300 秒 timeout 放行——超时边界确实由 matcher 的 timeout 字段控制。

## 结论与接法建议

### 行为结论（一句话版）

**默认配置下（不设显式 timeout），programmatic PreToolUse 回调会一直被等待，默认超时实测 600 秒
（用例 3：进入后 600.0s signal abort，query 自然收场）；无论超时来自显式 timeout（用例 4）还是默认 600 秒
（用例 3），超时后工具不执行（fail-safe），Agent 拿到同一条固定超时拒绝文案；SDK 侧回调同时收到
`options.signal` 的 abort 通知。永不 resolve 的回调不会把 query 永远挂死——600 秒后 SDK 自己收场。**

### 接法建议（对应技术方案 r3 §4.3 的四个待决问题）

1. **钩子上该不该设 timeout：设，显式设小。** 默认 600 秒对交互式产品太长——审批卡挂着 10 分钟不能接受。
   建议与仓库现有 300 秒惯例（第十三轮红线脚本截断）对齐：`matcher.timeout = 300`（秒）。
2. **bridge 侧要不要兜底：要，而且要短于 matcher timeout。** 钩子回调内把「等用户点允许/拒绝」与
   `options.signal`（还有自己的时限）race：
   - bridge 自身时限建议 ~180 秒（≥ 现有审批卡的一般等待习惯，且留出 300s matcher 兜底余量）；
   - **超时算拒绝**（fail-safe 方向，实测确认拒绝会让工具不执行、Agent 拿到原因）；
   - signal abort（CLI 侧 300s 兜底触发）时同样按拒绝收场，并撤下审批卡——此刻 CLI 已不再等待，
     回调迟到的返回值会被丢弃（用例 4 实测：回调 90s 后返回，结果无人接收）。
3. **按「不是『不执行』就不默认开启」规则：实测结果是「不执行」，规则不阻止默认开启。** 建议默认开启，
   前提不变（只在 Claude Code + 自动放行下挂钩子），且**必须**带着上面两条（显式 matcher timeout +
   bridge 兜底拒绝）一起开——裸开（依赖默认 600 秒）交互上不可接受。
4. 语义对齐提醒：钩子超时的拦下**不进** `permission_denials`（用例 4 实测 `[]`），bridge 侧若要给前端
   步骤行展示「超时未执行」，得从 tool_result 的错误文本（固定文案）或自己的状态机取，别指望 SDK 记录。

### 与仓库语义的衔接（批次④落地时的接线点，本轮未改码）

- bridge `agents/claude.js` 的 `baseQueryOptions` 加 `hooks`（仅 Claude Code + bypassPermissions 会话）；
- 审批请求复用现有 `onPermission` 管线（归一化事件已支持 permission_request）；
- 超时/信号收场复用 `turn.js` 的 permission 请求应答机制：超时=deny + 原因文案（如「用户未在时限内决定，
  已按拒绝处理」），与审批卡的「停止」按拒绝收场语义一致。

## 实测与推断的边界

- 实测：上表各用例的钩子进出时刻、工具是否执行、SDK 消息原文，全部来自探针 JSONL 日志（命令 + verdict +
  关键原文抄录如上；原始日志全文随 PR 附上）。
- 静态读码与实测的交叉印证：默认 600 秒——读码定位到常量 `ou=600000` 与 `timeoutMs:S=ou`，用例 3 实测
  signal abort 落在进入后 600.0s；fail-safe 文案在超时路径上的落点——读码读出固定文案，用例 3/4 实测
  tool_result 逐字命中。
- **没验证的 / 已知局限**：
  - 只实测了 PreToolUse；其他钩子事件（PostToolUse / PermissionRequest 等）的超时行为未测（读码显示同一
    运行器，但未逐事件验证）。
  - 只在 Windows + win32-x64 原生二进制上实测；macOS / Linux 未测。
  - 只在 bypassPermissions + 无 canUseTool 的形态下实测（与方案既定接法一致）；钩子与 canUseTool 同时
    存在时的先后与合并语义未测。
  - 显式 timeout 只测了 10s 与 300s 两个点；0 / 负数 / 超大值的边界处理未测。
  - 用例 3 的 600 秒读数是单次观察（读码与实跑互相印证，但未重复多次验证边界精度，±秒级）。
  - 钩子超时后该轮能否继续（Agent 拿到拒绝后改走别的路）只从最终文本观察到「不再尝试」，未测多轮续跑。
