// r42 拟人操作四件套——固定文案、交还 schema 键、终态枚举、超时值的单一导出常量源。
// 拟人化导航（open_tab / type_text / manual_step_required / nav-guard）与权限层（force-nav）
// 都从这里 import 常量；测试也按这些导出名断言，不各写一份字面量。
// injected.js 内嵌文案不受这里约束（源码原样嵌入 + 五出口比对单测，沿 r41 机制）。

// ---------- 导航管线（open_tab，F1） ----------

export const NAV_TIMEOUT_MS = 15000;      // 导航总预算（含 600ms 静默宽限，'current' 与 'new' 同管线）
export const NAV_QUIET_MS = 600;          // complete 后静默窗（窗内再发生 loading/url 变化→重新计时）
export const NAV_DETOUR_LIMIT = 2;        // 换路任务级上限（浏览器接受导航请求即计数）
export const RETRY_LIMIT = 1;             // 同动作原样重试上限（≤1 次）

export const NAV_MESSAGES = Object.freeze({
  reachedOutside: '到达了请求之外的地址',
  blockedScope: '任务已被阻断：到达了请求之外的地址，已停止并交还用户',
  tabChanged: '目标标签页已切换或关闭，本次操作未执行',
  navigating: '页面正在跳转，请稍后重试',
  retryExhausted: '同一操作已重试超限，请改用其他方式或向用户说明',
  // R2-04：关联窗口开着达到重试上限的拒绝文案——拒绝分发但不终局，终态由窗口收敛后决定
  retryWindowOpen: '同一操作已重试超限，本次尝试的结果还在等待确认；不要继续重试同一操作，可改用其他方式或等待页面结果',
  resnapshotFirst: '提交结果尚未确认，请先调用 snapshot_interactive 确认后再重试',
  panelBound: '当前会话面板依附于本页面，本页导航会中断任务；请改用 target:\'new\' 或把任务移到侧栏 / 独立聊天页',
  signalBAck: '已停止该路径的自动操作；可尝试其他真实路径，或交还用户处理',
  signalBAcked: '该路径已停止，请改用其他方式',
  returned: '任务已停止并交还用户处理',
  newTabOnce: '本任务已新开过标签页，不再新开（上限 1 个）',
  guardError: '任务状态校验失败，本次操作未执行',
});

// force-nav 撞红线的直接拒绝（不出导航确认卡，审批不能覆盖硬拒绝；与截图 redline-hard 同构、独立 reason）
export const NAV_REDLINE_MESSAGE = '当前导航目标命中红线规则，已拒绝';

// ---------- 确定性终局（F4） ----------

export const RETURN_SCHEMA_KEYS = Object.freeze(['step', 'expected_vs_actual', 'tried_paths', 'current_url', 'suggested_action']);
export const TERMINAL_STATES = Object.freeze(['completed', 'returned']);

// ---------- type_text（F3） ----------

// R2-01：提交语义输入的账本键前缀——type_text submit 的 retryKey = 前缀 + 普通 type 键。
// 归属（noteCandidate 只认 click/nav + 这个前缀的 type）与键入端（browser-tools 拼键）共用一份。
export const SUBMIT_KEY_PREFIX = 'submit ';

export const TYPE_TEXT_MESSAGES = Object.freeze({
  sensitive: '这是敏感输入框，不能代填',
  refStale: 'ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive', // 沿 typeByRef 既有文案
  identityChanged: '目标标签页或页面内容已变化，本次输入未执行',
  probeFailed: '无法读取目标输入框信息，已拒绝',
  writeFailed: '写入失败：页面可能已重渲染，请重新 snapshot_interactive',
  // r43 B12（PRD P0-4）：注入超时 / 撞文档销毁窗口 = 结果未知——写入可能已生效，不声明
  //「本次输入未执行」；按 K6 未知块收口（deterministic:false / dispatchState:dispatch-unknown）
  uncertain: '写入已尝试，但没有拿到页面回执：不能确认输入是否已经发生——不要假定输入或提交已发生，请重新 snapshot_interactive 确认页面状态后再决定下一步',
});

// ==========================================================================
// r43 确定性控制层——K1-K6 先行契约（TRD §3.0；包 0 冻结，桥侧 bridge/agents/contracts.js
// 是本段的常量镜像，镜像一致性由 test-nav-contracts-unit.mjs 断言；本文件是扩展权威源）
// ==========================================================================

// ---------- K1：动作实例账本 ----------

// 账本实例状态全集与合法转移表（TRD §3.1 状态转移表逐行冻结）。
// 终态：cleared / settled-success / returned / cancelled / dispatched-unknown-final（settleAction 幂等不改）。
// 实例级 returned/cancelled 不自动置任务 guard.state='returned'（动作实例终态 ⊥ 任务终态）。
export const LEDGER_ACTION_STATES = Object.freeze([
  'armed', 'dispatched', 'settled-success', 'dispatched-unknown', 'settled-failed',
  'pending_settle', 'cleared', 'returned', 'cancelled', 'dispatched-unknown-final',
]);
export const LEDGER_TERMINAL_STATES = Object.freeze([
  'cleared', 'settled-success', 'returned', 'cancelled', 'dispatched-unknown-final',
]);
// 合法转移：键=起始状态，值=可达状态数组（逐行对应 TRD §3.1 表；测试按独立字面量另钉一份核对）
export const LEDGER_TRANSITIONS = Object.freeze({
  armed: ['dispatched', 'cancelled'],
  dispatched: ['settled-success', 'dispatched-unknown', 'settled-failed', 'cancelled'],
  'settled-failed': ['pending_settle', 'returned', 'cleared'],
  'pending_settle': ['returned', 'cleared'],
  'dispatched-unknown': ['dispatched-unknown-final'],
});

// retryOfActionId 确定性生成规则（D1，生成于 armAction、之后不可变）：
// 同一 taskId 内 retryKey 相同、时间上后发、且发起时账本存在该键的未解除失败实例
//（status∈{settled-failed, pending_settle}）→ retryOf = 该键最早的未解除失败实例 actionId；
// 否则 null。无法归属一律 null（保守：不冒充重试关系）。
export const RETRY_OPEN_FAILURE_STATES = Object.freeze(['settled-failed', 'pending_settle']);

// r43 R4-01：回执分类结论 = 动作实例的证据资格状态（armAction 初始 'pending'，由工具层在
// 回执分类点经 markReceiptConclusion 挂账）。三个消费口径：
//   · 'not-dispatched'（明确未分发 / 明确失败：写入与点击的结构化拒绝、分发前确定性失败）——
//     实例不再消费迟到成功证据（noteProbe 结算循环跳过，「拒绝先到、候选迟到」的冲销堵死），
//     其候选撤销目标提案资格；
//   · 'unknown'（回执未知：dispatch-unknown / 非确定性异常）——冻结转移表本就不接受
//     settled-success，这里显式挡的是目标提案资格（评审复现：未知回执场景也能获得目标提案）；
//   · 'verify-allowed'（回执明确成功）——候选证据消费与提案资格照旧；
//   · 'pending'（回执尚未分类）——R3-01 暂存语义不变（证据暂存在预挂提交记录上）。
// 独立阻断证据（loginWall / captchaWall / riskControl / manualStep）不属证据资格，不受影响。
export const RECEIPT_CONCLUSIONS = Object.freeze(['pending', 'verify-allowed', 'not-dispatched', 'unknown']);

// 失败聚合派生（deriveAttempts 纯函数消费）：attempts 的 count 只数这三个状态；
// openFailures = 未解除失败实例 actionId 集合（实例 cleared/cancelled/settled-success 时只移自身）。
export const LEDGER_FAILURE_COUNT_STATES = Object.freeze(['settled-failed', 'pending_settle', 'returned']);

// 失败聚合派生纯函数（K1，D1③；入参=账本实例当前状态快照数组，按登记序）。
// attempts: Map<retryKey, {count, lastFailed}>——count=status∈LEDGER_FAILURE_COUNT_STATES 实例数；
//   lastFailed=按登记序最后一个处于计数控的实例 actionId（诊断用；无失败实例的键不出现）。
// openFailures: Set<actionId>——未解除失败实例集合（非键集合）；实例处于 RETRY_OPEN_FAILURE_STATES
//   计入，否则只把该实例自身移出（同键其他失败实例保留——D1 反例的正确性来源）。
export function deriveAttempts(entries) {
  const attempts = new Map();
  const openFailures = new Set();
  for (const e of entries || []) {
    if (LEDGER_FAILURE_COUNT_STATES.includes(e.status)) {
      const agg = attempts.get(e.retryKey) || { count: 0, lastFailed: null };
      agg.count += 1;
      agg.lastFailed = e.actionId;
      attempts.set(e.retryKey, agg);
    }
    if (RETRY_OPEN_FAILURE_STATES.includes(e.status)) openFailures.add(e.actionId);
    else openFailures.delete(e.actionId); // 只移自身，不动同键其他实例
  }
  return { attempts, openFailures };
}

// 账本常量（S11 超限行为冻结）
export const ASSOCIATE_WINDOW_MS = 20000;        // 候选关联窗口；到期未收敛→终判 returned，不重开
export const MAX_UNSETTLED_ACTIONS = 8;          // 超限：armAction 拒绝（quota 错误），不淘汰旧实例
export const MAX_CANDIDATES_PER_ACTION = 4;      // 超限：第 5+ 候选不登记，候选池标 candidates-truncated，不降级 ambiguous

// 动作种类全集（LedgerEntry.kind）
export const LEDGER_ACTION_KINDS = Object.freeze(['overlay', 'submit', 'nav', 'click', 'type', 'wait', 'read']);

// ---------- K2：任务目标 ----------

// Candidate 对象字段（归属索引 candidate.actionIds 保留至窗口收敛；ambiguous ≥2 可能归属）
export const CANDIDATE_FIELDS = Object.freeze([
  'candidateId', 'actionIds', 'tabId', 'openerTabId', 'detectedTs', 'baseline',
  'probes', 'permissionState', 'source', 'ambiguous',
]);
export const CANDIDATE_SOURCES = Object.freeze(['tabs-event', 'probe']);
// Target 对象字段（提案签名 proposeCandidateTarget(taskId, actionId) → Target | {error}）
export const TARGET_FIELDS = Object.freeze(['taskId', 'tabId', 'targetGen', 'proposedByActionId', 'validUntilTs']);
// 目标失效统一返回（解析时目标失效→回落当前页并在工具结果注明「候选目标已失效，未切换」）
export const TARGET_INVALID = Object.freeze({ error: 'target-invalid' });

// ---------- K3：快照交付集 ----------
// 【C 前置验证①回填（结论）】桥链 tool_use_id→staging 关联通道：
//   handler 第二参数直取 tool_use_id 不成立（sdk.d.ts:5366 extra:unknown；MCP RequestHandlerExtra
//   仅 signal/authInfo/sessionId/_meta/requestId(JSON-RPC 传输层)/taskId，无 CLI tool_use id）。
//   改走 SDK 文档化两通道（桥内直连）：PreToolUse hook 回调第二参数 toolUseID（sdk.d.ts:969，
//   bypass 档 hook 在场）与 canUseTool options.toolUseID（sdk.d.ts:283 必填，default/acceptEdits 档
//   canUseTool 在场）——桥在 handler 执行前把 toolUseID 写桥内 session 态，page-act/page-type
//   handler 读取并随 staging 关联。deliveryToken 顺序窗口法保留为兜底：窗口内 >1 个未决 staging
//   （并行交错）→ 证据不足 → 拒绝授权（TRD：证据不足一律拒绝授权）。
//   commit 触发点现成：claude.js 'user' 分支 block.tool_use_id + block.is_error（claude.js:419-434）。

// 四接口返回值形状（TRD §3.0 K3；实现为 nav-guard 的交付协调器）
//   stageSnapshot(taskId, batchId, snapshotId, snapshotIdentity, entries) → { stagingId }
//   commitDelivery(taskId, batchId, deliveredEntryIds, generation) → { committed, rejected: [entryId] }
//   discardStaging(taskId, batchId) → { discarded }
//   invalidateDelivery(taskId, scope, generation) → { invalidated }   // scope ∈ 'task'|'tab'|'batch'
// EntryId = `<taskId>:<batchId>:<snapSeq>:<n>`（snapshotId=`<taskId>:<snapCounter>`；同 snapshotId 重复 stage 幂等拒绝）
// batchId = 任务内单调递增交付序号（交付协调器分配，独立于 tool-loop step；续轮不重置）
// resolveDeliveredRef(taskId, externalRef, expectedIdentity)
//   → { tabId, docGen, documentId, snapGen, innerN, token } | { ok:false, code, reason, message }
export const DELIVERY_SCOPES = Object.freeze(['task', 'tab', 'batch']);
export const DELIVERY_FAILURE_CODES = Object.freeze(['dup-stage', 'no-staging', 'stale-generation', 'not-delivered', 'cap-missing']);
export const DELIVERED_REF_FIELDS = Object.freeze(['tabId', 'docGen', 'documentId', 'snapGen', 'innerN', 'token']);

// ---------- K4：SW 权威登记（na.* 四消息 + 就绪握手） ----------
// 【C 前置验证②回填（结论）】可行：service-worker.js 现有消息全部 om: 前缀，na.* 命名域零冲突；
//   onMessage 异步 sendResponse（return true）模式现成（om:page-snapshot 等同款）；
//   chrome.storage.session 现成（pendingTask 在用）——swGen 由 SW 顶层生成（每次实例启动新值）
//   写 storage.session，hello 请求-响应对返回 {swGen, ready:true}，均为既有模式加法。

// 消息名冻结（service-worker.js 单独注册的 na.* 命名域；不搭 fp.* 截图通道）
export const NA_DELIVERY_MESSAGES = Object.freeze({
  stage: 'na.delivery.stage',       // {taskId, batchId, snapshotId, identity, entries} → {ok:true, swGen, stagingId} | {ok:false, code}
  commit: 'na.delivery.commit',     // {taskId, batchId, deliveredEntryIds, generation, swGen} → {ok:true, swGen, committed} | {ok:false, code}
  invalidate: 'na.delivery.invalidate', // {taskId, scope, generation, swGen} → {ok:true, invalidated}（幂等）
  verify: 'na.delivery.verify',     // {taskId, externalRef, expectedIdentity, swGen} → {ok:true, entry} | {ok:false, code, reason}
  hello: 'na.delivery.hello',       // 就绪握手请求 → {swGen, ready:true}（UI 消费前必经；禁止凭 storage 旧戳判断就绪）
});
export const NA_FAILURE_CODES = Object.freeze(['dup-stage', 'no-staging', 'stale-generation', 'ref-unknown', 'cap-missing']);
// refContractV1 能力位：hello caps / bridge hello extCaps 加法协商（四象限兼容见 TRD §3.2 四态交叉表）
export const REF_CONTRACT_CAP = 'refContractV1';

// ---------- K5：审批执行授权 ----------

export const GRANT_TTL_MS = 5000; // grant 有效期上限；expiresTs=min(now+TTL, 审批 expiresTs)——不延长原审批有效期
// grant 形状字段（hub.grants 值；仅 requestPermissionWithGrant 且 outcome==='allow' 时创建）
export const GRANT_FIELDS = Object.freeze(['grantId', 'requestId', 'turnId', 'actionRef', 'tabId', 'expiresTs', 'consumed']);
// 不可变 turn 上下文（server.runTurn 启动时捕获，全链传递；迟到 meta 核对不符→aborted 不申请审批）
export const TURN_CONTEXT_FIELDS = Object.freeze(['sessionId', 'turnId', 'signal']);
// 审批恢复 op（server 分发；旧桥无此 op → {error:'unsupported'}，扩展侧保守禁用恢复）
export const PERM_RECOVERY_OP = 'perm.recovery';
export const PERM_RECOVERY_REQUEST_FIELDS = Object.freeze(['op', 'sessionId', 'turnId', 'sinceSeq']);
export const PERM_RECOVERY_RESPONSE_FIELDS = Object.freeze(['seq', 'requests']);
export const PERM_RECOVERY_REQUEST_ITEM_FIELDS = Object.freeze(['requestId', 'kind', 'title', 'issuedTs', 'expiresTs', 'state', 'settledOutcome']);
export const PERM_RECOVERY_UNSUPPORTED = Object.freeze({ error: 'unsupported' });

// ---------- K6：错误分发（四码 / 26 reasons / 三 dispatch 态 / 七层出口映射） ----------

export const NAV_ERROR_CODES = Object.freeze({
  STALE_REF: 'stale_ref', BLOCKED_BY_POLICY: 'blocked_by_policy',
  NEEDS_USER: 'needs_user', SITE_BLOCKED: 'site_blocked',
});
export const NAV_ERROR_REASONS = Object.freeze({
  'ref-unknown': '编号不在当前页面或未交付', 'doc-changed': '页面已跳转，请重新读取',
  'tab-changed': '目标已切换到其他标签页', 'not-delivered': '该编号未在快照结果中交付',
  'elem-replaced': '目标元素已被页面替换', 'sensitive-input': '命中当前引擎敏感输入硬拒绝策略',
  'nav-redline': '导航目标命中红线规则', 'site-rule': '用户网站规则禁止', 'permanent-block': '该地址已永久禁试',
  'quota': '新开标签页额度已用尽', 'retry-limit': '同动作重试已达上限',
  'login-wall': '页面要求登录', 'captcha': '页面要求验证码', 'manual-confirm': '需要人工确认',
  'approval-timeout': '审批超时未确认', 'aborted': '任务已取消',
  'no-tab': '目标标签页不存在', 'tab-gone': '标签页已关闭', 'tab-inactive': '标签页未激活',
  'no-target': '未找到目标元素', 'navigating': '页面正在跳转', 'resnapshot-first': '页面已变化，请重新读取',
  'param-error': '参数错误', 'cap-missing': '能力未协商', 'probe-failed': '探针失败', 'site-block': '站点侧阻断',
});
// 成功回执省略 dispatchState 字段；dispatched-no-effect 仅当扩展结构化明确回执 ok:false+未分发证据；
// 「已发未观察」一律 dispatch-unknown。
export const DISPATCH_STATES = Object.freeze(['not-dispatched', 'dispatched-no-effect', 'dispatch-unknown']);

// 七层出口映射表（TRD §3.4 逐行冻结：原始出口→code→reason→messageKey→deterministic→dispatchState→允许恢复动作）。
// reason 为数组 = 该出口按实际分支取其一；code/reason null = 不进四码体系（保留原码 / 结果非错误）。
export const NAV_ERROR_EXIT_MAP = Object.freeze([
  Object.freeze({ exit: 'runtime 用户网站禁止', code: 'blocked_by_policy', reason: 'site-rule', messageKey: 'err-site-rule', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户（site-blocked 原串保留 UI 层）' }),
  Object.freeze({ exit: 'nav-guard blockedUrls 永久禁试', code: 'blocked_by_policy', reason: 'permanent-block', messageKey: 'err-perm-block', deterministic: true, dispatchState: 'not-dispatched', recovery: '停止该地址重试' }),
  Object.freeze({ exit: 'runtime 导航硬红线', code: 'blocked_by_policy', reason: 'nav-redline', messageKey: 'err-redline', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户' }),
  Object.freeze({ exit: 'runtime LLM 敏感硬拒绝', code: 'blocked_by_policy', reason: 'sensitive-input', messageKey: 'err-sensitive', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户（文案不变）' }),
  Object.freeze({ exit: 'runtime no-target', code: 'stale_ref', reason: 'no-target', messageKey: 'err-no-target', deterministic: true, dispatchState: 'not-dispatched', recovery: '重新快照' }),
  Object.freeze({ exit: 'nav-guard navigating', code: 'stale_ref', reason: 'navigating', messageKey: 'err-navigating', deterministic: true, dispatchState: 'not-dispatched', recovery: '等待后重试' }),
  Object.freeze({ exit: 'nav-guard resnapshot-first', code: 'stale_ref', reason: 'resnapshot-first', messageKey: 'err-resnap', deterministic: true, dispatchState: 'not-dispatched', recovery: '重新快照' }),
  Object.freeze({ exit: 'browser-tools ref 不在 facts', code: 'stale_ref', reason: 'ref-unknown', messageKey: 'err-ref-unknown', deterministic: true, dispatchState: 'not-dispatched', recovery: '重新快照（受 executionHold 约束）' }),
  Object.freeze({ exit: 'browser-tools 执行前复核失败', code: 'stale_ref', reason: ['elem-replaced', 'doc-changed', 'tab-changed', 'not-delivered'], messageKey: 'err-identity', deterministic: true, dispatchState: 'not-dispatched', recovery: '重新快照' }),
  Object.freeze({ exit: 'SW do tab-gone', code: 'stale_ref', reason: 'tab-gone', messageKey: 'err-tab-gone', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户' }),
  Object.freeze({ exit: 'SW do tab-inactive', code: 'stale_ref', reason: 'tab-inactive', messageKey: 'err-tab-inactive', deterministic: true, dispatchState: 'not-dispatched', recovery: '激活后重试' }),
  Object.freeze({ exit: 'SW do no-tab', code: 'stale_ref', reason: 'no-tab', messageKey: 'err-no-tab', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户' }),
  Object.freeze({ exit: '探针登录墙分类', code: 'needs_user', reason: 'login-wall', messageKey: 'err-login', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还+阻断登记' }),
  Object.freeze({ exit: '探针验证码分类', code: 'needs_user', reason: 'captcha', messageKey: 'err-captcha', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还+阻断登记' }),
  Object.freeze({ exit: '探针人工步骤分类', code: 'needs_user', reason: 'manual-confirm', messageKey: 'err-manual', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还' }),
  Object.freeze({ exit: '探针风控/反爬特征', code: 'site_blocked', reason: 'site-block', messageKey: 'err-site-blocked', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户' }),
  Object.freeze({ exit: '用户拒绝审批（结果非错误）', code: null, reason: 'manual-confirm', messageKey: 'err-denied', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户' }),
  Object.freeze({ exit: '审批超时', code: null, reason: 'approval-timeout', messageKey: 'err-timeout', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户' }),
  Object.freeze({ exit: '审批中止', code: null, reason: 'aborted', messageKey: 'err-aborted', deterministic: true, dispatchState: 'not-dispatched', recovery: '交还用户' }),
  Object.freeze({ exit: '非副作用协议错误（restricted-page/snap-empty/bad-ref/bad-params）', code: null, reason: null, messageKey: null, deterministic: true, dispatchState: 'not-dispatched', recovery: '按原协议（保留原码原样原 messageKey）' }),
  Object.freeze({ exit: '桥断连/注入超时/结果未知', code: null, reason: null, messageKey: 'err-uncertain', deterministic: false, dispatchState: 'dispatch-unknown', recovery: 'executionHold+禁自动重发' }),
  Object.freeze({ exit: '注入明确身份错误（真输入前）', code: 'stale_ref', reason: ['elem-replaced', 'doc-changed', 'tab-changed', 'not-delivered'], messageKey: 'err-identity', deterministic: true, dispatchState: 'not-dispatched', recovery: '重新快照' }),
  Object.freeze({ exit: '已发事件未观察效果', code: null, reason: null, messageKey: 'err-uncertain', deterministic: false, dispatchState: 'dispatch-unknown', recovery: 'executionHold' }),
]);

// 错误对象形状（K6）：{code, reason, message, deterministic, dispatchState}
export const NAV_ERROR_FIELDS = Object.freeze(['code', 'reason', 'message', 'deterministic', 'dispatchState']);
// 桥链文本化模板：server.js 错误转发按此键序序列化 JSON（字段顺序冻结，逐入口断言）
export const NAV_ERROR_JSON_FIELDS = Object.freeze(['code', 'reason', 'message', 'deterministic', 'dispatchState']);
// LLM 链文本化模板（tool-loop 工具结果文本）：单行错误块，字段顺序与 NAV_ERROR_TEXT_FIELDS 一致
export const NAV_ERROR_TEXT_FIELDS = Object.freeze(['code', 'reason', 'message', 'deterministic', 'dispatchState']);
export const NAV_ERROR_TEXT_PREFIX = 'VELA_NAV_ERROR';
// formatNavErrorText(err) → `VELA_NAV_ERROR code=… reason=… message=… deterministic=… dispatchState=…`
//（契约层的纯函数模板；两个未知值出口 messageKey=err-uncertain 时 code/reason 原样空缺）
export function formatNavErrorText(err) {
  const v = (k) => (err && err[k] != null ? String(err[k]) : '');
  return [NAV_ERROR_TEXT_PREFIX,
    `code=${v('code')}`, `reason=${v('reason')}`, `message=${v('message')}`,
    `deterministic=${v('deterministic')}`, `dispatchState=${v('dispatchState')}`].join(' ');
}

// ---------- D6：七层出口映射实施（错误工厂 / 出口块 / 传输载荷） ----------

// K6 四码值表（navErrorBlock 只认这四个值进 code 槽；出口映射里「保留原码」行不入四码体系）
export const NAV_ERROR_CODE_VALUES = Object.freeze(Object.values(NAV_ERROR_CODES));

// navError：错误产生点（第 1 层出口，TRD §3.4 七层映射）抛出时钉好 K6 字段。e.code 保留
// 旧值（既有按 code 分流的消费面与申报表外测试不动），K6 字段全部加法。工厂只给出入口能
// 证明「结构化明确回执」的错误用——拒绝发生在真输入之前（身份 / 协议拒绝，页面零接触）；
// 证明不了的出口（注入超时 / 桥断连 / 已发未观察）不经过工厂，catch 层按保守收口。
export function navError(code, message, opts = {}) {
  const e = new Error(String(message));
  e.code = String(code || 'ext-error'); // 旧码原样保留
  if (opts.k6Code) e.navCode = String(opts.k6Code);            // K6 四码（NAV_ERROR_CODES 值；不覆写 e.code）
  if (opts.k6Reason) e.reason = String(opts.k6Reason);         // K6 reason（NAV_ERROR_REASONS 键）
  if (opts.messageKey) e.messageKey = String(opts.messageKey); // 出口映射 messageKey（诊断 / 测试锚点）
  e.deterministic = true; // 出口证明：结构化明确回执（真输入前拒绝）
  e.dispatchState = DISPATCH_STATES.includes(opts.dispatchState) ? opts.dispatchState : 'not-dispatched';
  return e;
}

// navErrorBlock：错误传递入口（第 2~6 层）把 Error 归一成五字段出口块（键序=NAV_ERROR_FIELDS，
// 成功回执之外才有本块）。D6 deterministic 贯通：仅 e.deterministic === true 判结构化确定
//（废除旧接线「e?.code 存在即明确报错」的 fallback——注入超时 / 桥断连这类已发未观察错误
// 带着旧码会被误判确定）；否则一律保守：deterministic:false + dispatch-unknown，code/reason
// 不外泄（message 原样保留）。code 槽只装 K6 四码；「保留原码」出口（restricted-page 等）
// 四码体系之外，code/reason 空缺（formatNavErrorText 空值原样空缺）。
export function navErrorBlock(e) {
  const message = String((e && e.message) || e || '');
  if (e && e.deterministic === true) {
    const navCode = e.navCode != null ? String(e.navCode) : '';
    return {
      code: NAV_ERROR_CODE_VALUES.includes(navCode) ? navCode : '',
      reason: e.reason != null ? String(e.reason) : '',
      message,
      deterministic: true,
      dispatchState: DISPATCH_STATES.includes(e.dispatchState) ? e.dispatchState : 'not-dispatched',
    };
  }
  return { code: '', reason: '', message, deterministic: false, dispatchState: 'dispatch-unknown' };
}

// pageRefusalK6：页内固定分类码 → K6 对象（r43 R2-10 共用转换函数）。页内核（clickByRef /
// typeByRef）在真输入前拒绝时回 {ok:false, error:'<分类码>'}——LLM 侧与 SW 侧把这份回执
// 文本化时共用本函数，映射只留一份（防两处各写一份漂移）。S02 起按三组收窄，不再把
// 明确写入失败 / 参数错误保守归到编号失效：
//   身份失效（重新快照可解）→ stale_ref：identity-changed → elem-replaced（元素被同 ref
//     换新）；ref-stale /「ref 已过期…」/ 未知页内码 → ref-unknown 兜底——兜底偏保守不偏放开。
//   参数错误（目标不是文本输入框，编号本身没失效）→ 保留原码出口（k6Code/k6Reason 空缺 →
//     navError 不装四码槽）：stale_ref/ref-unknown 会把模型引向重读页面，解决不了类型不对。
//   明确写入失败（write-failed，原生 setter 失败 / 输入类型不支持）→ 同走保留原码出口：
//     重新快照解决不了写入失败，不再冒充编号失效。message 原样保留原委。
// messageKey 沿出口映射词表（err-identity / err-sensitive；保留原码出口无 messageKey）。
export function pageRefusalK6(pageCode) {
  const c = String(pageCode || '');
  if (c === 'identity-changed') return { k6Code: 'stale_ref', k6Reason: 'elem-replaced', messageKey: 'err-identity' };
  if (c === 'sensitive') return { k6Code: 'blocked_by_policy', k6Reason: 'sensitive-input', messageKey: 'err-sensitive' };
  if (c === 'write-failed') return { k6Code: '', k6Reason: '', messageKey: null };
  if (c.startsWith('该元素不是文本输入框')) return { k6Code: '', k6Reason: '', messageKey: null };
  return { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' };
}

// isKnownPageRefusal：回执错误是不是「已知且明确发生在分发前」的页内拒绝（r43 R2-11 确定性
// 可信边界）。只有已知拒绝可判确定性失败；未知分类 / 空值 / 非字符串一律判否——调用方按未知
// 结果收口（保留 executionHold、不计普通失败）。两类已知形态：
//   1. 结构化拒绝码（clickByRef / typeByRef 的固定分类出口）；
//   2. 两条内核纯文案拒绝（ref 已过期 / 不是文本输入框，injected.js 原样前缀——非结构化但
//      同为未分发证明，不收录会把真拒绝吞进未知面）。
// 词表是内核出口的镜像：改 injected.js 的拒绝出口必须同步这里（nav-contracts 单测有源头钉）。
export const PAGE_REFUSAL_CODES = Object.freeze(['ref-stale', 'identity-changed', 'sensitive', 'write-failed']);
export const PAGE_REFUSAL_TEXT_PREFIXES = Object.freeze(['ref 已过期', '该元素不是文本输入框']);
export function isKnownPageRefusal(err) {
  const s = typeof err === 'string' ? err : '';
  if (!s) return false;
  if (PAGE_REFUSAL_CODES.includes(s)) return true;
  return PAGE_REFUSAL_TEXT_PREFIXES.some((p) => s.startsWith(p));
}

// classifyReceipt：完整回执统一分类（R3-07）——LLM type / LLM click / SW type / SW click 四条
// 消费路径共用同一次序，分类不再各写一份（修复前 type 路径只看错误串命中词表、缺 ok:false 的
// 形状不可信回执也判确定性失败；成功回执带 uncertain / error 冲突标志会被当成功，与点击 / SW
// 路径（要求 ok===false）两端漂移）。次序固定：
//   1. 未知标志（dispatch-unknown / uncertain）、缺失结果、非法形状、矛盾字段（成功带 error）
//      → 'unknown'（结果未知，调用方按未知结果收口：保留 executionHold、不计普通失败）；
//   2. 明确 ok:false 且错误属已知未分发拒绝（isKnownPageRefusal：结构化码 + 内核文案）→
//      'refusal'（带页内码 code，调用方按确定性失败处理）；
//   3. 明确 ok:true 且无冲突标志 → 'success'；
//   4. 其余一律 'unknown'（ok:false 但错误分类不可信 / ok 缺失或非布尔，兜底保守）。
export function classifyReceipt(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { verdict: 'unknown' };
  if (r.dispatchState === 'dispatch-unknown' || r.uncertain === true) return { verdict: 'unknown' };
  const err = typeof r.error === 'string' ? r.error : '';
  if (r.ok === false) {
    if (isKnownPageRefusal(err)) return { verdict: 'refusal', code: err };
    return { verdict: 'unknown' };
  }
  if (r.ok === true) {
    if (err) return { verdict: 'unknown' };
    // r43 R4-06：成功回执遵循 K6 已冻结的「省略 dispatchState」约定——带任何分发状态
    //（not-dispatched / dispatched / dispatch-unknown）都是冲突字段，无法证明成功按 unknown 收口
    if (r.dispatchState != null) return { verdict: 'unknown' };
    return { verdict: 'success' };
  }
  return { verdict: 'unknown' };
}

// 传输帧加法载荷（SW / client 入口用）：旧 code/message 字段原样保留（无码错误 fallbackCode
// 兜底，形状与旧接线一致），结构化错误追加 K6 字段——下游据 deterministic 判定，传输兼容面
// 零破坏。K6 四码装 navCode（code 槽留旧码）；「保留原码」出口只有 deterministic/dispatchState。
export function navErrorPayload(e, fallbackCode = 'ext-error') {
  const b = navErrorBlock(e);
  const payload = { code: (e && e.code != null && String(e.code)) || fallbackCode, message: b.message };
  if (b.deterministic === true) {
    payload.reason = b.reason;
    payload.deterministic = true;
    payload.dispatchState = b.dispatchState;
    if (b.code) payload.navCode = b.code;
  }
  return payload;
}

// ---------- executionHold（K6/E 包：未知结果的执行限制） ----------

// HoldRecord={holdId, semanticKey, expectedTarget, sinceTs, source}；任务下多记录集合，多条 unknown 不互覆盖
export const HOLD_RECORD_FIELDS = Object.freeze(['holdId', 'semanticKey', 'expectedTarget', 'sinceTs', 'source']);
export const HOLD_SOURCES = Object.freeze(['llm', 'bridge']);
// semanticKey 稳定身份规则：类型+目标稳定特征（有 URL=类型+目标 URL 去查询串；无 URL=类型+元素稳定特征指纹）。
// 禁止 token / 外部编号 / snapshotId 作唯一匹配依据。
// 解除路径仅两条：①扩展结构化明确回执证明未分发（或幂等/可逆动作探针+基线双证据确认未生效——
// 不可逆动作的「页面没变化」不构成未生效证明）②用户明示重新执行（绑定具体 holdId，走既有审批交互）。

// 可见文本规范化（stable fingerprint 输入）：压平全部空白串为单空格并去首尾——同语义文本
// 不同换行 / 缩进同键。只进哈希不出键面（键里永远没有原文，哨兵文本零回显）。
export function semanticNormText(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

// FNV-1a 32 位（零依赖，ES5 运算）：文本 → 8 位十六进制。碰撞概率对指纹匹配场景足够低
//（键还带着 kind+tag+role 三段实义前缀）。
export function semanticTextHash(s) {
  const t = semanticNormText(s);
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// 目标 URL 的页身份归一（与 pageKey 同口径：去查询串与 hash，主机小写）——翻页 / 带参数
// 重试 / 锚点跳转都算同一目标。解析失败返回 ''（调用方回退元素指纹）。
export function semanticNormUrl(url) {
  const raw = String(url == null ? '' : url).trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return u.origin + u.pathname;
  } catch { return ''; }
}

// semanticKeyOf({kind, url?, tag?, role?, text?}) → 稳定身份键：
//   有 URL → `<kind>|<origin+pathname>`；
//   无 URL → `<kind>|<tag>|<role>|<8位文本哈希>`（tag/role 缺省用 '' 段）；
//   kind 缺失或无 URL 且无任何特征 → ''（空键 = 无法稳定识别 → 整任务保守限制）。
// 键面只含 kind / URL 页身份 / tag / role / 文本哈希——token、外部编号、snapshotId、
// 写入文本原文永远不进键。
export function semanticKeyOf({ kind, url, tag, role, text } = {}) {
  const k = semanticNormText(kind);
  if (!k) return '';
  const u = semanticNormUrl(url);
  if (u) return `${k}|${u}`;
  if (!semanticNormText(tag) && !semanticNormText(role) && !semanticNormText(text)) return '';
  return [k, semanticNormText(tag).toLowerCase(), semanticNormText(role).toLowerCase(),
    semanticTextHash(text)].join('|');
}

// executionHold 存储纯操作（任务下多记录集合；双侧镜像的权威源，桥侧 contracts.js 逐行相同）。
// HoldRecord 字段恒为 HOLD_RECORD_FIELDS 五字段（unknown 结算只升级 source，不增不减字段；
// 多条 unknown 记录互不覆盖）。settle 一次性：按 holdId 精确结算，移除后同 holdId 再结算无效
//（旧回执 / 迟到回执不复活、不误删他记录）。settle outcome：
//   'cleared'          —— 结构化明确回执证明未分发（或幂等/可逆探针+基线双证据）：移除（解除路径①）
//   'unknown'          —— 结果未知：保持记录，source 可按新证据升级（可选参数 source）
// 其余 outcome 值一律不动记录（保守：说不清的结算不算结算）。
export function createHoldStore() {
  let seq = 0;
  const byTask = new Map(); // taskId → Set<HoldRecord>
  const taskSet = (taskId, create) => {
    let s = byTask.get(taskId);
    if (!s && create) { s = new Set(); byTask.set(taskId, s); }
    return s;
  };
  const mkRec = ({ semanticKey, expectedTarget, source }) => ({
    holdId: `hold-${++seq}`,
    semanticKey: semanticNormText(semanticKey),
    expectedTarget: String(expectedTarget == null ? '' : expectedTarget),
    sinceTs: Date.now(),
    source: HOLD_SOURCES.includes(source) ? source : 'llm',
  });
  return {
    // 分发前登记在途记录（armed 即登记）。空 semanticKey = 无法稳定识别 → 整任务保守限制记录。
    arm({ taskId, semanticKey, expectedTarget, source }) {
      const rec = mkRec({ semanticKey, expectedTarget, source });
      taskSet(taskId, true).add(rec);
      return rec;
    },
    // 结算：仅按 holdId 精确匹配；返回 {settled, record}（settled=false = 无此记录或 outcome 未证明）。
    settle(taskId, holdId, outcome, opts = {}) {
      const s = taskSet(taskId, false);
      if (!s) return { settled: false, record: null };
      let rec = null;
      for (const r of s) { if (r.holdId === holdId) { rec = r; break; } }
      if (!rec) return { settled: false, record: null }; // 旧回执 / 重复回执：一次性之后一律无效
      if (outcome === 'cleared') { s.delete(rec); return { settled: true, record: rec }; }
      if (outcome === 'unknown') {
        if (opts.source && HOLD_SOURCES.includes(opts.source) && opts.source !== rec.source) {
          rec.source = opts.source; // 同一条记录按新证据升级 source；记录本身不覆盖
        }
        return { settled: true, record: rec }; // 保持限制
      }
      return { settled: false, record: rec }; // 说不清的结算不改状态
    },
    // 匹配：任务下「同稳定键」+「空键（整任务限制）」两类记录全部命中。
    // 查询键为空（本次目标无法稳定识别——闸门没带 target / 反查失败）也算证据不足：
    // 证明不了「这次点的不是已登记的那条」，任务下所有记录都保守命中（B13），不放行
    match(taskId, semanticKey) {
      const s = taskSet(taskId, false);
      if (!s) return [];
      const key = semanticNormText(semanticKey);
      return [...s].filter((r) => key === '' || r.semanticKey === '' || r.semanticKey === key);
    },
    // 用户明示重新执行（解除路径②）：绑定具体 holdId；只解除这一条，其他记录不动。
    release(taskId, holdId) {
      const s = taskSet(taskId, false);
      if (!s) return false;
      for (const r of s) {
        if (r.holdId === holdId) { s.delete(r); return true; }
      }
      return false;
    },
    holdsForTask(taskId) {
      const s = taskSet(taskId, false);
      return s ? [...s] : [];
    },
  };
}

// executionHold 固定文案（单源，桥侧 contracts.js 镜像；零回显——不含任何写入文本 / 目标原文）
// HOLD_REFUSE_TEXT：LLM 链 hold 命中时工具 run 的拒绝文本（分发前，页面零接触）
export const HOLD_REFUSE_TEXT = '上一次对相似目标的操作结果未知（可能已经生效过），为避免重复执行已阻止本次操作。请先用 snapshot_interactive 读取页面现状，或向用户说明并等用户确认后再试。';
// HOLD_CARD_LINE：桥链审批卡 detail 加行——卡上「允许」即用户明示重新执行（解除路径②），
// 只解除本次动作匹配到的具体记录；普通自动允许路径不经过卡面，不解除
export const HOLD_CARD_LINE = '注意：上一次对相似目标的操作结果未知，可能已经生效过。允许本次执行即明示重新执行，将解除该条未知记录（仅这一条）。';
