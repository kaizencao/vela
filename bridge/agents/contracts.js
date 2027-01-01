// r43 确定性控制层——K1-K6 契约（桥侧镜像）。
// 本文件是 src/llm/nav-contracts.js 中 r43 契约段的**常量字面镜像**：
// bridge 是独立 npm 项目，禁止跨 import 扩展源码，因此这里逐字复制常量值；
// 镜像一致性由 scripts/test-nav-contracts-unit.mjs 同时 import 两端断言。
// 改动契约必须先改 src/llm/nav-contracts.js（扩展权威源），再同步本镜像，测试兜底防漂移。
// 函数（formatNavErrorText）同样镜像：两端各自实现、测试比对同一输入的输出一致。

// ---------- K1：动作实例账本 ----------

export const LEDGER_ACTION_STATES = Object.freeze([
  'armed', 'dispatched', 'settled-success', 'dispatched-unknown', 'settled-failed',
  'pending_settle', 'cleared', 'returned', 'cancelled', 'dispatched-unknown-final',
]);
export const LEDGER_TERMINAL_STATES = Object.freeze([
  'cleared', 'settled-success', 'returned', 'cancelled', 'dispatched-unknown-final',
]);
export const LEDGER_TRANSITIONS = Object.freeze({
  armed: ['dispatched', 'cancelled'],
  dispatched: ['settled-success', 'dispatched-unknown', 'settled-failed', 'cancelled'],
  'settled-failed': ['pending_settle', 'returned', 'cleared'],
  'pending_settle': ['returned', 'cleared'],
  'dispatched-unknown': ['dispatched-unknown-final'],
});

export const RETRY_OPEN_FAILURE_STATES = Object.freeze(['settled-failed', 'pending_settle']);

export const LEDGER_FAILURE_COUNT_STATES = Object.freeze(['settled-failed', 'pending_settle', 'returned']);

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

export const ASSOCIATE_WINDOW_MS = 20000;
export const MAX_UNSETTLED_ACTIONS = 8;
export const MAX_CANDIDATES_PER_ACTION = 4;

export const LEDGER_ACTION_KINDS = Object.freeze(['overlay', 'submit', 'nav', 'click', 'type', 'wait', 'read']);

// ---------- K2：任务目标 ----------

export const CANDIDATE_FIELDS = Object.freeze([
  'candidateId', 'actionIds', 'tabId', 'openerTabId', 'detectedTs', 'baseline',
  'probes', 'permissionState', 'source', 'ambiguous',
]);
export const CANDIDATE_SOURCES = Object.freeze(['tabs-event', 'probe']);
export const TARGET_FIELDS = Object.freeze(['taskId', 'tabId', 'targetGen', 'proposedByActionId', 'validUntilTs']);
export const TARGET_INVALID = Object.freeze({ error: 'target-invalid' });

// ---------- K3：快照交付集 ----------

export const DELIVERY_SCOPES = Object.freeze(['task', 'tab', 'batch']);
export const DELIVERY_FAILURE_CODES = Object.freeze(['dup-stage', 'no-staging', 'stale-generation', 'not-delivered', 'cap-missing']);
export const DELIVERED_REF_FIELDS = Object.freeze(['tabId', 'docGen', 'documentId', 'snapGen', 'innerN', 'token']);

// ---------- K4：SW 权威登记 ----------

export const NA_DELIVERY_MESSAGES = Object.freeze({
  stage: 'na.delivery.stage',
  commit: 'na.delivery.commit',
  invalidate: 'na.delivery.invalidate',
  verify: 'na.delivery.verify',
  hello: 'na.delivery.hello',
});
export const NA_FAILURE_CODES = Object.freeze(['dup-stage', 'no-staging', 'stale-generation', 'ref-unknown', 'cap-missing']);
export const REF_CONTRACT_CAP = 'refContractV1';

// ---------- K5：审批执行授权 ----------

export const GRANT_TTL_MS = 5000;
export const GRANT_FIELDS = Object.freeze(['grantId', 'requestId', 'turnId', 'actionRef', 'tabId', 'expiresTs', 'consumed']);
export const TURN_CONTEXT_FIELDS = Object.freeze(['sessionId', 'turnId', 'signal']);
export const PERM_RECOVERY_OP = 'perm.recovery';
export const PERM_RECOVERY_REQUEST_FIELDS = Object.freeze(['op', 'sessionId', 'turnId', 'sinceSeq']);
export const PERM_RECOVERY_RESPONSE_FIELDS = Object.freeze(['seq', 'requests']);
export const PERM_RECOVERY_REQUEST_ITEM_FIELDS = Object.freeze(['requestId', 'kind', 'title', 'issuedTs', 'expiresTs', 'state', 'settledOutcome']);
export const PERM_RECOVERY_UNSUPPORTED = Object.freeze({ error: 'unsupported' });

// ---------- K6：错误分发 ----------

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
export const DISPATCH_STATES = Object.freeze(['not-dispatched', 'dispatched-no-effect', 'dispatch-unknown']);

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

export const NAV_ERROR_FIELDS = Object.freeze(['code', 'reason', 'message', 'deterministic', 'dispatchState']);
export const NAV_ERROR_JSON_FIELDS = Object.freeze(['code', 'reason', 'message', 'deterministic', 'dispatchState']);
export const NAV_ERROR_TEXT_FIELDS = Object.freeze(['code', 'reason', 'message', 'deterministic', 'dispatchState']);
export const NAV_ERROR_TEXT_PREFIX = 'VELA_NAV_ERROR';

export function formatNavErrorText(err) {
  const v = (k) => (err && err[k] != null ? String(err[k]) : '');
  return [NAV_ERROR_TEXT_PREFIX,
    `code=${v('code')}`, `reason=${v('reason')}`, `message=${v('message')}`,
    `deterministic=${v('deterministic')}`, `dispatchState=${v('dispatchState')}`].join(' ');
}

// ---- D6 镜像（与 src/llm/nav-contracts.js 同名函数逐行为镜像；镜像一致性由
// test-nav-contracts-unit.mjs 双 import 行为面断言）----

export const NAV_ERROR_CODE_VALUES = Object.freeze(Object.values(NAV_ERROR_CODES));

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

export const HOLD_RECORD_FIELDS = Object.freeze(['holdId', 'semanticKey', 'expectedTarget', 'sinceTs', 'source']);
export const HOLD_SOURCES = Object.freeze(['llm', 'bridge']);
