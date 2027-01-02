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

// ---------- B11（D6 行 17-19）：审批拒绝 / 超时 / 中止出口（桥链专用） ----------
// grant 失败回执 { ok:false, outcome } 的 outcome ∈ 'deny'|'timeout'|'aborted'（turn.js
// settleEntry 三值）；行 17-19 code=null = 不进四码体系（code 槽空缺），三者 deterministic 均
// true（审批发生在任何分发之前，操作确定没发生）。outcome 缺失 / 不认得按 deny（manual-confirm）
// 保守收口。timeout / aborted 追加差异化澄清行——此前 handler 把三种结果折叠成一句「用户拒绝」，
// 审批超时被冒充成用户主动拒绝。
export const APPROVAL_OUTCOME_EXITS = Object.freeze({
  deny: Object.freeze({ reason: 'manual-confirm', message: '用户在审批卡上拒绝了这次操作' }),
  timeout: Object.freeze({ reason: 'approval-timeout', message: '审批超时未确认，操作没有发生' }),
  aborted: Object.freeze({ reason: 'aborted', message: '任务已取消，操作中止' }),
});
export function navApprovalBlock(outcome) {
  const exit = APPROVAL_OUTCOME_EXITS[outcome] || APPROVAL_OUTCOME_EXITS.deny;
  return { code: '', reason: exit.reason, message: exit.message, deterministic: true, dispatchState: 'not-dispatched' };
}
const APPROVAL_OUTCOME_NOTES = Object.freeze({
  timeout: '\n（这次是审批超时未确认，不是用户主动拒绝）',
  aborted: '\n（这次是任务取消中止，不是用户主动拒绝）',
});
export function approvalRefusalText(baseText, grant) {
  const outcome = grant && typeof grant.outcome === 'string' ? grant.outcome : 'deny';
  const note = APPROVAL_OUTCOME_NOTES[outcome] || '';
  return `${baseText}${note}\n${formatNavErrorText(navApprovalBlock(outcome))}`;
}

export const HOLD_RECORD_FIELDS = Object.freeze(['holdId', 'semanticKey', 'expectedTarget', 'sinceTs', 'source']);
export const HOLD_SOURCES = Object.freeze(['llm', 'bridge']);

// ---------- executionHold 纯操作（E 包；src/llm/nav-contracts.js 同名段逐行镜像） ----------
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

// classifyWireReceipt：桥侧 wire 回执统一分类（r43 R3-08 单一分类源）。扩展侧
// nav-contracts.classifyReceipt 判的是内核回执（clickByRef / typeByRef 的返回，必带 ok 布尔）；
// 本函数判的是 wire 回执——SW do 返回给桥的传输形状（不带 ok，以页面地址为「结果已定」证据）。
// 修复前 handler / 展示层 / hold 结算三处各自拼「未知标志」判断：handler 认双标志
//（uncertain + dispatchState），展示层只认 uncertain——单标志 dispatch-unknown 回执从展示层
// 漏成成功文案 + 完整地址回显（评审复现表两行）；空回执 {}（server.js / client.js 的
// result ?? {} 兜底）以成功形状返回且解除 hold。此后 handler、formatPageClickResult /
// formatPageTypeResult（含敏感收口）与 hold 结算共同消费本函数的分类结果，判定不再各写一份。
// 判据（次序与扩展侧同精神，wire 形状特有）：
//   1. 未知标志（uncertain === true / dispatchState === 'dispatch-unknown'）→ unknown；
//   2. ok:false（wire 回执不该带——扩展侧已知拒绝已转成确定性错误抛出）形状违约 → unknown；
//   3. ok:true 带错误串（矛盾字段）→ unknown；ok:true 干净 → success；
//   4. ok 缺席：只有带非空页面地址（url）的回执才算「结果已定」证据——空对象 / 杂散字段对象
//      证明不了成功，一律 unknown（hold 保持、禁成功措辞、动态地址脱敏）。
export function classifyWireReceipt(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { verdict: 'unknown' };
  if (r.uncertain === true || r.dispatchState === 'dispatch-unknown') return { verdict: 'unknown' };
  if (r.ok === false) return { verdict: 'unknown' };
  if (r.ok === true) {
    if (typeof r.error === 'string' && r.error) return { verdict: 'unknown' };
    // r43 R4-06：成功回执遵循 K6 已冻结的「省略 dispatchState」约定——带任何分发状态都是
    // 冲突字段，无法证明成功按 unknown 收口（真实 SW 正常成功回执省略 dispatchState，不误伤）
    if (r.dispatchState != null) return { verdict: 'unknown' };
    return { verdict: 'success' };
  }
  // r43 R4-06：ok 缺席的地址证据分支同样先排除冲突字段——错误串与分发状态并存时，页面
  // 地址证明不了成功（评审复现表第三、四行：修复前非空 url 直接构成成功判据，绕过冲突检查）
  if ((typeof r.error === 'string' && r.error) || r.dispatchState != null) return { verdict: 'unknown' };
  return typeof r.url === 'string' && r.url !== '' ? { verdict: 'success' } : { verdict: 'unknown' };
}

// executionHold 存储纯操作（任务下多记录集合；src/llm/nav-contracts.js 逐行镜像，一致性由
// 桥侧镜像单测断言）。HoldRecord 字段恒为 HOLD_RECORD_FIELDS 五字段（unknown 结算只升级
// source，不增不减字段；多条 unknown 记录互不覆盖）。settle 一次性：按 holdId 精确结算，移除后
// 同 holdId 再结算无效（旧回执 / 迟到回执不复活、不误删他记录）。settle outcome：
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

// executionHold 固定文案（单源镜像：src/llm/nav-contracts.js 同名段逐行相同，一致性由桥侧
// 镜像单测断言；零回显——不含任何写入文本 / 目标原文）
// HOLD_REFUSE_TEXT：LLM 链 hold 命中时工具 run 的拒绝文本（分发前，页面零接触）
export const HOLD_REFUSE_TEXT = '上一次对相似目标的操作结果未知（可能已经生效过），为避免重复执行已阻止本次操作。请先用 snapshot_interactive 读取页面现状，或向用户说明并等用户确认后再试。';
// HOLD_CARD_LINE：桥链审批卡 detail 加行——卡上「允许」即用户明示重新执行（解除路径②），
// 只解除本次动作匹配到的具体记录；普通自动允许路径不经过卡面，不解除
export const HOLD_CARD_LINE = '注意：上一次对相似目标的操作结果未知，可能已经生效过。允许本次执行即明示重新执行，将解除该条未知记录（仅这一条）。';

// B07①：tool_use_id 交付槽——本轮当前 tool_use_id 的单槽（TRD §3.2 关联通道的兜底）。
// 串行工具下新 tool_use arm 顶掉旧值；「未消费又 arm 不同关联」= 多未决关联交错
// （Task 子智能体并行等）——冲突黏住、read 一律回空串，调用方 naOn=false 走结构化拒绝
// （fail-closed：证明不了「这次操作属于哪个 tool_use」就不给关联），直到本轮 reset 才恢复。
// 替换 claude.js 里共享可变单值 naToolUseCur（交错覆写不设防），冻结注释「多未决关联时拒绝」由此落地。
// R2-06①：read 一次性消费——读走即清槽（cur 清空），已消费的旧关联不得被下一个没有
// 新关联的工具调用复用（旧语义只清 pending 保留 cur，评审复现旧关联喂给下一次 meta+do）。
// 配套 R2-06②：arm 只发生在页面工具（claude.js canUseTool / bypass 钩子按工具名甄别），
// 普通工具不占槽、不制造冲突。
// R3-05：arm 空 id = 显式作废——关联通道没带到 id 的页面工具调用，连同上次遗留的未消费
// 关联一起清掉（评审复现：无效调用遗留 A、arm('') 当没看见，下一次合法调用照带 A）；
// conflicted 黏住本轮的语义不动（只有 reset 解）
export function createDeliverySlot() {
  let cur = ''; // 槽内当前关联（未消费）
  let pending = false; // 已 arm 但还没被读走（未决关联）
  let conflicted = false;
  return {
    arm(id) {
      const next = String(id ?? '');
      if (!next) {
        // 空 id 不算关联：不制造冲突，但要作废遗留——通道缺席说明上一次未消费的关联
        // 已经不属于自己的调用，留着只会黏给下一次调用
        cur = '';
        pending = false;
        return;
      }
      if (pending && cur !== next) conflicted = true; // 上一关联还没读走又 arm 不同关联 = 多未决交错
      cur = next;
      pending = true;
    },
    read() {
      if (conflicted) return ''; // 冲突黏住，直到本轮 reset（调用方 naOn=false 走结构化拒绝）
      const v = cur;
      cur = ''; // 一次性消费：读走即清槽，空关联明确失效（不复用上一次）
      pending = false;
      return v;
    },
    reset() {
      cur = '';
      pending = false;
      conflicted = false;
    },
  };
}
