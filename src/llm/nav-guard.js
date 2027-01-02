// r42 拟人操作四件套——任务级导航守卫（F2 阻断范围 + F4 多步验证与交还）。
// per-task 实例：chat-ui 在 runToolLoop 调用前 createNavGuard()，同时进 gate 闭包与 state 袋。
// 生命周期（owner 2026-12-28 裁决）：max_steps 暂停后用户「继续」=同一任务延续，三本账跨轮保留
// （重置会给模型「暂停→继续→额度刷新」的绕过通道）；新会话 / 新用户指令=新任务=新实例。
//
// 本模块不直接碰浏览器全局：tabs.get 经 deps.getTab 注入（Node 单测装假依赖），
// 时间经 deps.now 注入。终局五字段 JSON 由本模块机器生成（RETURN_SCHEMA_KEYS 键序），
// returned 是 terminal block——tool-loop 收到立即 finish 停止模型循环（§9C）。
//
// 三本账（PRD F4 冻结口径）：
//   · 原请求 URL 重试 0 次（任务级永久禁试，换路成功不清除）→ blockedUrls
//   · 同动作原样重试 ≤1 → attempts（键=「工具名+规范化 URL（去 hash）」；type_text=元素描述+文本
//     等值标识；click_element=链接地址规范化，无 href=元素描述+tag 指纹）
//   · 换路 ≤2（浏览器接受导航请求即计数）→ detour
// 阻断按事件分组（不做全任务 navUrls 累积——正常历史地址不进后续事件范围）：
//   blockedEvents[].tabIds / urls 是该次阻断的范围；成功换路 → 事件 closed，范围不再拦截；
//   未成功换路的观察更新只增广未闭合事件；跨 tab 阻断=多事件并存（并集拦截）。

import {
  NAV_DETOUR_LIMIT, RETRY_LIMIT, NAV_MESSAGES, RETURN_SCHEMA_KEYS,
  LEDGER_TERMINAL_STATES, LEDGER_TRANSITIONS, RETRY_OPEN_FAILURE_STATES, LEDGER_ACTION_KINDS,
  ASSOCIATE_WINDOW_MS, MAX_UNSETTLED_ACTIONS, MAX_CANDIDATES_PER_ACTION, deriveAttempts,
  CANDIDATE_FIELDS, TARGET_FIELDS, TARGET_INVALID, createHoldStore, SUBMIT_KEY_PREFIX,
  RECEIPT_CONCLUSIONS,
} from './nav-contracts.js';

// R2-01：提交语义的代输入实例（retryKey 带 submit 前缀）与 click/nav 同样具有「产生新页」的
// 提交语义——Enter 开出的结果页可归属回这个输入实例。普通代输入 / read / wait 不算。
const isSubmitTypedAction = (e) =>
  e.kind === 'type' && typeof e.retryKey === 'string' && e.retryKey.startsWith(SUBMIT_KEY_PREFIX);

// URL 规范化（去 hash）：重试键与禁试集都用它比对
export function normNavUrl(u) {
  const s = String(u || '');
  try {
    const x = new URL(s);
    x.hash = '';
    return x.href;
  } catch {
    return s;
  }
}

// origin+路径前缀匹配（导航到达态后置条件，PRD 冻结：真站口径，不认测试页的私有数据标记）。
// landed 的 origin 必须相等，且 landed 路径以期望路径为前缀（期望路径为空 = 只比 origin）
export function pathPrefixMatch(expectedUrl, landedUrl) {
  try {
    const a = new URL(String(expectedUrl || ''));
    const b = new URL(String(landedUrl || ''));
    if (a.origin !== b.origin) return false;
    const p = String(a.pathname || '/');
    return b.pathname.startsWith(p);
  } catch {
    return false;
  }
}

// 主域比较（跨主域=信号 A 触发）：主域算法在 src/perm/runtime.js（导入以复用单一实现）
import { mainDomain } from '../perm/runtime.js';

export function crossMainDomain(a, b) {
  try {
    const ha = new URL(String(a || '')).hostname;
    const hb = new URL(String(b || '')).hostname;
    if (!ha || !hb) return false; // 认不出主机名不算跨域（保守侧不误伤）
    return mainDomain(ha) !== mainDomain(hb);
  } catch {
    return false;
  }
}

// 探针墙分类 → gateTool 的 K6 出口（r43 R2-10⑥）：四类墙全走这一张表——login-wall /
// captcha 沿 B11 既有文案原样（零行为变化），risk（风控 / 反爬，站点侧阻断）与 manual
//（人工确认步骤）是 R2-10 新接的生产出口（此前 exit-map 行 15/16 的 needs_user/manual-confirm
// 与 site_blocked/site-block 没有生产源头）。code/reason 落 D6 出口映射表内既有词汇。
const WALL_EXIT_BY_WALL = Object.freeze({
  'login-wall': {
    code: 'needs_user', reason: 'login-wall',
    message: '页面要求登录，任务已停止，需要用户登录后才能继续',
  },
  captcha: {
    code: 'needs_user', reason: 'captcha',
    message: '页面要求验证码，任务已停止，需要用户处理后才能继续',
  },
  risk: {
    code: 'site_blocked', reason: 'site-block',
    message: '站点侧拦截（风控或反爬特征），任务已停止，本站点这条路径不可自动继续',
  },
  manual: {
    code: 'needs_user', reason: 'manual-confirm',
    message: '页面要求人工确认（人机验证 / 人工审核），任务已停止，需要用户处理后才能继续',
  },
});

/**
 * 造一个任务级导航守卫。
 * @param {{
 *   now?: () => number,
 *   getTab?: (tabId: number) => Promise<{ url?: string, status?: string } | null>,  // 待确认复核用（浏览器端注入 chrome.tabs.get 的收窄包装）
 * }} deps
 */
export function createNavGuard(deps = {}) {
  const now = deps.now || (() => Date.now());
  const getTab = deps.getTab || null;

  const g = {
    state: 'normal', // 'normal' | 'blocked' | 'returned'
    blockedUrls: new Set(), // 规范 URL（去 hash）：任务级永久禁试，任何状态先查
    blockedEvents: [], // [{ tabIds: Set, urls: Set, origin: 'signal-a'|'signal-b'|'probe', wall?: 'login-wall'|'captcha'|'risk'|'manual'（probe 专属，B11/R2-10）, ts, closed }]
    pendingNavConfirms: [], // [{ requestedUrl, preNavUrl, tabId, gen, key?, ts }] 导航 timeout 一律待确认；每条自带重试键按自身结算（B07）
    detour: { count: 0, attempts: [] }, // attempts: [{ url, count, outcome }]
    attempts: new Map(), // 键 → { count, lastFailed }
    pendingActions: new Map(), // `${tabId}:${gen}:${kind}` → { kind: 'overlay'|'submit', baseline, key }（B05：键带 kind——同代次的遮罩验证与提交验证是两条并行待验证，互不覆盖）
    snapshotState: new Map(), // tabId → { docId, gen, refIdentity: Map }
    lastObserved: new Map(), // tabId → { url, ts } 最近观察（五字段 current_url、信号 B 定位与归属时间序用）
    openFailures: new Set(), // 未闭环失败的动作键（失败后无对应成功结算）；按键结算，无关成功不洗别的键
    failureTabs: new Map(), // 动作键 → 归属 tabId（B14：失败进账时的归属证据，returned 归属推不出来时按它兜底）
    navExpect: null, // { tabId, url, key } 最近一次 planNav 的到达态期望（key=同事件重试账本键）
    candidate: null, // 阻断态换路候选（未计数；commitDetour 时落账）
    returnedInfo: null, // markReturned 的触发描述（五字段生成输入）
    textIds: new Map(), // type_text 文本等值标识：文本 → 内部 ID（键不落盘不出扩展，等长不同文本不同键）
    // ---------- r43 A 包：动作实例账本与候选（K1/K2，冻结契约见 nav-contracts.js） ----------
    actions: new Map(), // actionId → LedgerEntry（转移表 LEDGER_TRANSITIONS；终态幂等不改）
    actionSeq: 0, // act-<递增>（任务内单调）
    windowDeadlineTs: null, // 关联窗口截止（首个 settled-failed/pending_settle 开窗；resume 不重开）
    candidates: [], // K2 Candidate 账（归属索引 actionIds 保留至实例窗口收敛）
    candidatesTruncated: false, // 超 MAX_CANDIDATES_PER_ACTION：第 5+ 候选不登记，不降级 ambiguous
    candidateSeq: 0,
    probes: new Map(), // probeId → { promise, abort? }（在途候选探针；dispose abort、settleAsync 有界等待）
    probeSeq: 0,
    now, // R3-03：注入时钟外露——接线层（browser-tools guardNewTabs）在 tabs 创建事件当场记时刻，归属按创建时刻算（与账本同一时间域，QA 受控时钟才不出岔）
    target: null, // 当前生效 Target（TARGET_FIELDS 形状）
    targetGen: 0,
    lifecycle: { mode: 'normal', settled: false, settlePromise: null, disposed: false, pausedAt: null },
    // ---------- r43 C 包：ref 交付集（K3） ----------
    // taskId = 编号域绑定（创建点=任务首-turn guard 初始化；续轮继承同一实例与编号域；
    // 新任务新 guard=新编号域，历史裸编号不入新任务映射——TRD §3.2 D3）
    taskId: `task-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    delivery: createDeliveryLedger({ now }), // guard 侧交付协调器（SW 权威登记经 na.* 镜像，verify 以 SW 为权威）
    swGen: '', // r43 C：SW 生成代次缓存（na.delivery.hello 惰性捕获；'' = 未捕获。stale-generation 清空重 hello，仅 stage 重试一次）
    // ---------- r43 E 包：executionHold（K6/D7 未知结果的执行限制） ----------
    // 任务下多记录集合（createHoldStore，nav-contracts.js 纯操作）。持有方 = LLM 链任务守卫；
    // 桥链在 server.js 持独立实例（跨 SW 生命周期）。分发前 arm、按回执 settle（unknown 保持），
    // 命中即拒绝重复执行；解除仅两条路径（结构化明确回执证明未分发 ∨ 用户明示重新执行）
    holds: createHoldStore(),
  };

  // ---------- 内部小工具 ----------

  const textIdOf = (text) => {
    const s = String(text ?? '');
    if (!g.textIds.has(s)) g.textIds.set(s, `t${g.textIds.size + 1}`);
    return g.textIds.get(s);
  };

  const unclosedEvents = () => g.blockedEvents.filter((e) => !e.closed);

  const hasCandidates = () => g.detour.count < NAV_DETOUR_LIMIT;

  // 未闭环失败按动作键记账（失败后必须由「对应成功」按键解除——无关动作的成功不洗别的键的失败）。
  // 失败进账同时建立事件归属（B07/B08：键↔事件互相登记）——阻断幕里该 tab 的事件收下这个键，
  // 之后到达结算与幕清扫只按归属集（tabIds / keys）判，不再按 URL 推断归属
  const noteFailure = (key, tabId) => {
    if (!key) return;
    const k = String(key);
    g.openFailures.add(k);
    if (tabId != null) g.failureTabs.set(k, tabId);
    if (g.state === 'blocked' && tabId != null) {
      for (const e of unclosedEvents()) if (e.tabIds.has(tabId)) e.keys.add(k);
    }
  };
  const closeFailure = (key) => {
    if (!key) return;
    const k = String(key);
    // D1：有实例背书的开放失败（同键存在 settled-failed / pending_settle 实例）时，
    // 无归属的键级闭合不得洗掉它——键级集合是派生视图，闭合只认实例证据
    if (anyOpenFailureInstance(k)) return;
    g.openFailures.delete(k);
  };

  // ---------- 动作实例账本（r43 A：LedgerEntry / armAction / settleAction） ----------
  // 语义冻结在 TRD §3.1 与 nav-contracts.js 的 LEDGER_TRANSITIONS。键级 attempts 账本保留
  // （重试上限语义不变），实例账本是它下面的因果层：同键独立失败互不洗（D1 反例闭环
  // A1 失败 → A3 同键独立失败 → A2 重试 A1 成功 → 只 A1 cleared、A3 保留）。

  const anyOpenFailureInstance = (key) => {
    const k = String(key ?? '');
    for (const e of g.actions.values()) {
      if (e.retryKey === k && RETRY_OPEN_FAILURE_STATES.includes(e.status)) return true;
    }
    return false;
  };

  // 键级开放性重算：实例失败全部解除时摘掉键（cleared / 实例成功后调）。开放性由实例
  // 证据治理（D1③：openFailures=未解除失败实例集合的派生视图）——候选探针 / 重试链把
  // 失败实例全部冲销即解除，不要求键级 lastFailed 先被 recordAttempt(false) 重置
  //（验收 1a「关联结果页后成功 → 正常收尾」的机制；returned 是失败终局，不走这里，键保持开放）
  const refreshKeyOpenness = (key) => {
    const k = String(key ?? '');
    if (!k || !g.openFailures.has(k)) return;
    if (!anyOpenFailureInstance(k)) g.openFailures.delete(k);
  };

  // B03：键级重试聚合的派生回填——实例账本是重试计数的唯一权威（r43 A 起键级账本只是
  // 它的缓存），合法状态转移成功后在这里同步回填。只更新既有条目：键从未进过键级账就不
  // 凭空建条目（首次入账时机由 recordAttempt 保证），派生无失败实例的键归零但不动
  // lastFailed（口径仍由 recordAttempt 的成功 / 失败回写负责）
  const syncKeyAgg = (key) => {
    const k = String(key ?? '');
    const rec = g.attempts.get(k);
    if (!rec) return;
    const d = deriveAttempts([...g.actions.values()]).attempts.get(k);
    rec.count = d ? d.count : 0;
  };

  // 解除被重试实例：settled-failed | pending_settle → cleared（D1②：历史失败转移，走转移表）
  const clearByRetryChain = (byActionId) => {
    const e = g.actions.get(byActionId);
    if (!e || !e.retryOfActionId) return;
    const t = g.actions.get(e.retryOfActionId);
    if (t && RETRY_OPEN_FAILURE_STATES.includes(t.status)) {
      g.settleAction(t.actionId, 'cleared', { via: 'retry-chain', by: byActionId });
      refreshKeyOpenness(t.retryKey);
    }
  };

  // R2-04：实例成功结算的唯一入口——确认成功（recordAttempt(false, actionId) 的迟到证据）
  // 与候选成功（noteProbe verified-success 的内容证据）收敛到这一份。pending_settle 走冲销
  // cleared（冲销路径同样解除它的 retryOf 链——此前只有候选成功调 clearByRetryChain，确认
  // 成功只冲销自己，被重试实例滞留 pending_settle、计数残留）；其余合法态走 settled-success
  //（重试链解除在 settleAction 效果段）。转移被拒（未知实例 / 非法转移 / 终态）返回 false，
  // 调用方据此保持键级零副作用（R2-S01）
  const settleInstanceSuccess = (actionId, info = {}) => {
    const e = g.actions.get(actionId);
    if (!e || LEDGER_TERMINAL_STATES.includes(e.status)) return false;
    const to = e.status === 'pending_settle' ? 'cleared' : 'settled-success';
    const res = g.settleAction(actionId, to, info);
    if (!res || res.ok !== true) return false;
    if (to === 'cleared') clearByRetryChain(actionId); // D1②：冲销路径同样解除 retryOf 目标（验收 1j 闭环）
    return true;
  };

  // 登记 provisional 实例（分发前调用）。quota 满（未决实例 ≥ MAX_UNSETTLED_ACTIONS）拒绝
  //（{error:'quota'}，不淘汰旧实例），调用方把拒绝按 K6 错误协议文本化交回模型。
  // retryOf = 同键最早的开放失败实例（登记序即时间序；含 settled-failed / pending_settle）
  g.armAction = ({ retryKey, kind, tabId, gen, baseline } = {}) => {
    if (g.lifecycle.disposed) return { error: 'disposed' };
    let unsettled = 0;
    for (const e of g.actions.values()) if (!LEDGER_TERMINAL_STATES.includes(e.status)) unsettled += 1;
    if (unsettled >= MAX_UNSETTLED_ACTIONS) return { error: 'quota' };
    const key = String(retryKey ?? '');
    let retryOf = null;
    for (const e of g.actions.values()) {
      if (e.retryKey === key && RETRY_OPEN_FAILURE_STATES.includes(e.status)) { retryOf = e.actionId; break; }
    }
    const id = `act-${++g.actionSeq}`;
    g.actions.set(id, {
      actionId: id,
      retryKey: key,
      retryOfActionId: retryOf,
      tabId: tabId ?? null,
      gen: gen ?? null,
      kind: LEDGER_ACTION_KINDS.includes(kind) ? kind : String(kind || ''),
      status: 'armed',
      baseline: baseline || null, // { documentId?, submitWord?, chars?, nodes?, maskCount? }
      candidates: [],
      candidatesTruncated: false,
      windowDeadlineTs: null,
      dispatchedTs: null,
      settledTs: null,
      receiptConclusion: 'pending', // r43 R4-01：证据资格状态（回执分类后由工具层 markReceiptConclusion 挂账）
    });
    return { actionId: id, retryOfActionId: retryOf };
  };

  // r43 R4-01：回执分类结论挂账（见 nav-contracts RECEIPT_CONCLUSIONS 注释）。工具层在
  // classifyReceipt 出结论的各分支调用；幂等可覆写（同一次分发先 classify 成功后子步骤
  // 异常改判 unknown 的路径以最后一次分类为准），实例不存在 / 结论值非法时拒绝不动账
  g.markReceiptConclusion = (actionId, conclusion) => {
    const e = g.actions.get(actionId);
    if (!e) return { ok: false, reason: 'unknown-action' };
    if (!RECEIPT_CONCLUSIONS.includes(conclusion)) return { ok: false, reason: 'unknown-conclusion' };
    e.receiptConclusion = conclusion;
    // r43 R5-01：暂存成功证据的收场（消费 / 废弃）。noteProbe 在回执未分类时把候选成功证据
    // 暂存到在途实例上不结算（点击路径此前直接提前打成成功终态，拒绝 / 未知回执后到无法
    // 纠正）；这里按回执分类一次性收场——verify-allowed（明确成功）消费暂存证据走统一成功
    // 结算入口（settleInstanceSuccess：dispatched→settled-success、pending_settle→cleared
    // 冲销，终态自拒）；not-dispatched / unknown 废弃暂存资格，实例按各自路径收场
    //（明确拒绝 → recordAttempt 失败入账；未知 → dispatched-unknown）
    if (e.stagedSuccessEvidence) {
      const stash = e.stagedSuccessEvidence;
      delete e.stagedSuccessEvidence;
      if (conclusion === 'verify-allowed' && !LEDGER_TERMINAL_STATES.includes(e.status)) {
        settleInstanceSuccess(actionId, { via: 'staged-candidate', tabId: stash.tabId });
      }
    }
    return { ok: true, receiptConclusion: e.receiptConclusion };
  };

  // 按冻结转移表结算一次（终态幂等不改；非法转移拒绝不动账）。效果段管实例域：
  // 开窗 / 重试链解除 / 键级开放性重算 / 键级聚合的派生回填（B03：合法转移成功才动聚合）。
  // 失败进账与 noteFailure 仍由 recordAttempt 统一收口（调用方走 recordAttempt(key, failed,
  // tabId, actionId)），这里不重复记账
  g.settleAction = (actionId, status, info = {}) => {
    const e = g.actions.get(actionId);
    if (!e) return { ok: false, reason: 'unknown-action' };
    if (LEDGER_TERMINAL_STATES.includes(e.status)) return { ok: false, reason: 'terminal', status: e.status };
    const allowed = LEDGER_TRANSITIONS[e.status] || [];
    if (!allowed.includes(status)) return { ok: false, reason: 'illegal-transition', from: e.status, to: status };
    const prev = e.status;
    e.status = status;
    if (status === 'dispatched') e.dispatchedTs = info.ts ?? now();
    if (status === 'settled-failed' || status === 'pending_settle') {
      // 关联窗口开窗：首个失败实例定截止（后续失败不推迟——窗口冻结在首个失败时刻）
      if (g.windowDeadlineTs == null) g.windowDeadlineTs = now() + ASSOCIATE_WINDOW_MS;
      e.windowDeadlineTs = g.windowDeadlineTs;
      // D1①：窗口内失败即进可恢复态 pending_settle（进入条件=窗口开放即可，候选数可为零，
      // 候选后续到达继续关联）——迟到成功证据经 pending_settle→cleared 冲销（验收 1a/1b 的
      // 机制）。窗口已到期才失败的实例停在 settled-failed（终判 returned 走 settleAsync / dispose）
      if (status === 'settled-failed' && now() < g.windowDeadlineTs) {
        return g.settleAction(actionId, 'pending_settle', info);
      }
    }
    if (status === 'settled-success') {
      e.settledTs = now();
      if (e.retryOfActionId) clearByRetryChain(actionId); // D1②：重试链解除被重试实例
      refreshKeyOpenness(e.retryKey);
    }
    if (status === 'cleared') { e.settledTs = now(); refreshKeyOpenness(e.retryKey); }
    // returned / cancelled / dispatched-unknown：不动键级开放性（returned 是失败终局，
    // cancelled 未记过失败；实例级终态不触任务终态——D1 任务终态分离）
    if (status === 'returned' || status === 'cancelled' || status === 'dispatched-unknown' || status === 'dispatched-unknown-final') {
      e.settledTs = now();
    }
    // B03：计数相关转移（进入 / 解除计数控状态）后回填键级派生，键级计数与实例账本单一
    // 权威保持一致。dispatched / cancelled / dispatched-unknown 不碰计数相关状态，不同步
    //（避免无关转移把纯键路径的手工计数抹掉）
    if (['settled-failed', 'pending_settle', 'returned', 'settled-success', 'cleared'].includes(status)) {
      syncKeyAgg(e.retryKey);
    }
    if (typeof info.onSettled === 'function') info.onSettled({ entry: e, prev });
    return { ok: true, from: prev, to: status, entry: e };
  };

  // K1 派生视图（契约纯函数的直接消费口）：attempts 按实例计数，openFailures 是实例集合
  g.deriveLedger = () => deriveAttempts([...g.actions.values()]);

  // 最近观察的读取（url / 时间序）
  const obsUrl = (tabId) => {
    const r = tabId != null ? g.lastObserved.get(tabId) : null;
    return r && r.url ? r.url : '';
  };

  // 输出面 URL 统一去查询串：tried_paths / current_url 是交还给人看的信息，查询串可能带
  // token / 单号这类参数，交还面不回显（B13③）
  const outUrl = (u) => {
    try { const x = new URL(u); return `${x.origin}${x.pathname}`; } catch { return String(u || '').split('?')[0]; }
  };

  // ---------- 观察与导航回写 ----------

  // open_tab 全路径回写：触发事件的三元组增广；reachedOutside → enterBlocked('signal-a')。
  // 返回 { postcondOk }（navStatus 非 completed 时为 null）——接线层必须把它并进重试账本的
  // failed 位，否则同事件的「成功」回写会把刚记的未闭环失败洗掉（重定向改路径的保守交还永不触发）
  g.noteNavigation = ({ requestedUrl, landedUrl, tabId, navStatus, reachedOutside, expectUrl, expectKey, actionId }) => {
    const req = normNavUrl(requestedUrl);
    // 最近观察只在有真实落地地址时刷新（修复轮 4 ⑤ B14①）：失败 / 超时的落地地址是空，
    // 不能拿空串覆写该 tab 既有的成功观察——否则交还面 current_url 把已知地址抹成空，
    // 归属信息丢失。ts 同样不刷新：观察新鲜度属于地址本身，地址没换就不假装刚看过
    if (tabId != null && landedUrl) g.lastObserved.set(tabId, { url: String(landedUrl), ts: now() });
    // 到达态期望：优先调用方自带的（B07 待确认记录按自身期望结算，不占用单一槽位）；
    // 没带时用 planNav 登记的单一期望（open_tab 直通路径）
    const exp = expectUrl != null
      ? { url: normNavUrl(expectUrl), key: expectKey || `open_tab ${normNavUrl(expectUrl)}` }
      : g.navExpect;
    // 到达态后置条件：navStatus completed 前置 + origin+路径前缀匹配
    const expectOk = navStatus === 'completed' && (!exp || pathPrefixMatch(exp.url, landedUrl));
    if (exp && navStatus === 'completed') {
      if (expectUrl == null) g.navExpect = null; // 单一槽位只被自己的到达消费
      g.noteArrival('nav', expectOk, { key: exp.key, evidence: landedUrl, tabId, actionId });
    } else if (navStatus === 'completed') {
      g.recordAttempt(`open_tab ${req}`, false); // 只收口本次导航自己的键（按键结算；B12：成功统一进 recordAttempt 清账本）
    }
    if (reachedOutside) {
      // 信号 A：新阻断事件（三元组=该 tab + 请求/落地两 URL），两 URL 进永久禁试。
      // keys = 本次导航的动作键（B07：失败进账时按 tab 登记进事件，事件也自持创建键——
      // 结算与幕清扫只碰归属集，不按 URL 推断）
      g.blockedUrls.add(req);
      if (landedUrl) g.blockedUrls.add(normNavUrl(landedUrl));
      g.blockedEvents.push({
        tabIds: new Set([tabId]),
        urls: new Set([req, normNavUrl(landedUrl)].filter(Boolean)),
        keys: new Set([`open_tab ${req}`]),
        origin: 'signal-a',
        ts: now(),
        closed: false,
      });
      g.state = 'blocked';
      g.candidate = null;
    } else {
      // 非越域落地：增广未闭合事件（已闭合事件不再增广）
      for (const e of unclosedEvents()) {
        if (tabId != null && e.tabIds.has(tabId)) e.urls.add(req);
      }
    }
    return { postcondOk: navStatus === 'completed' ? expectOk : null };
  };

  // 读类 / click 成功回写最近观察；存在待确认时复核落地并**等待结算完成**（B07：闸门在
  // noteObservation 之后做范围判定，结算不能滞后到判定之后）
  g.noteObservation = async ({ tabId, url }) => {
    if (tabId != null && url) g.lastObserved.set(tabId, { url: String(url), ts: now() });
    const pending = g.pendingNavConfirms.find((r) => r.tabId === tabId);
    if (pending && getTab) {
      const t = await getTab(tabId).catch(() => null);
      if (t && t.status !== 'loading') {
        // 可确认：按当前 URL 结算（跨主域补触发信号 A）
        await g.confirmPendingNav(tabId);
      }
    }
    // 增广未闭合事件（该 tab 的新观察地址进事件范围）；已闭合事件不改
    const u = normNavUrl(url);
    if (u) {
      for (const e of unclosedEvents()) {
        if (tabId != null && e.tabIds.has(tabId)) e.urls.add(u);
      }
    }
  };

  // facts 注入前复核：loading → 拒绝；可确认 → 主域比较 + guard 更新 → 清记录放行。
  // 同 tab 多条待确认记录逐条结算（B07）：每条带自己的 requestedUrl/key，按自身期望到达，
  // 一条记录的结算不再消费别的导航的期望；跨主域按记录各自触发信号 A
  g.confirmPendingNav = async (tabId) => {
    const recs = g.pendingNavConfirms.filter((r) => r.tabId === tabId);
    if (!recs.length) return { ok: true };
    if (!getTab) {
      // 读不到标签页（无注入依赖）：保守当还在跳，拒绝但不移除记录
      return { ok: false, reason: NAV_MESSAGES.navigating };
    }
    const t = await getTab(tabId).catch(() => null);
    if (!t) {
      // 标签页已关：记录清掉，放行（后续工具会因页面读不到而自然失败）
      g.pendingNavConfirms = g.pendingNavConfirms.filter((r) => r.tabId !== tabId);
      return { ok: true, settled: 'failed' };
    }
    if (t.status === 'loading') return { ok: false, reason: NAV_MESSAGES.navigating };
    let outside = false;
    for (const rec of recs) {
      const at = g.pendingNavConfirms.indexOf(rec);
      if (at >= 0) g.pendingNavConfirms.splice(at, 1);
      const out = crossMainDomain(rec.requestedUrl, t.url);
      outside = outside || out;
      g.noteNavigation({
        requestedUrl: rec.requestedUrl, landedUrl: t.url, tabId, navStatus: 'completed', reachedOutside: out,
        expectUrl: rec.requestedUrl, expectKey: `open_tab ${normNavUrl(rec.requestedUrl)}`,
        actionId: rec.actionId || null, // B03：确认回填原动作实例（pending_settle → cleared 冲销）
      });
    }
    if (outside) return { ok: false, reason: NAV_MESSAGES.reachedOutside };
    return { ok: true, landedUrl: t.url };
  };

  // ---------- 信号 ----------

  // 信号 A 的进入口在 noteNavigation(reachedOutside)；这里是信号 B（manual_step_required）。
  // 归属必须可靠（B08）：调用级 target.tabId，或最近一次观察所在的 tab（按观察时间序取最近）；
  // 两者皆无 → 保守交还（如实说明无法定位卡点页面），绝不造无范围的阻断事件
  g.signalB = (tabId) => {
    if (g.state === 'returned') return;
    let at = tabId != null ? tabId : null;
    if (at == null) {
      let best = null;
      for (const [tid, rec] of g.lastObserved) {
        if (rec && rec.url && (!best || (rec.ts || 0) > best.ts)) best = { tabId: tid, ts: rec.ts || 0 };
      }
      if (best) at = best.tabId;
    }
    if (at == null) {
      g.markReturned({
        kind: 'signal-b', tabId,
        step: '声明了人工步骤，但无法定位卡点所在页面，交还人工处理',
        expectedVsActual: '没有可用的人工步骤页面归属（没有调用目标，也没有任何页面观察记录）',
        suggestedAction: '请确认卡在哪一个页面后手动处理，或重新发起任务',
      });
      return { message: NAV_MESSAGES.returned };
    }
    // 已阻断：同范围幂等（合并不重置）
    if (g.state === 'blocked') {
      const ev = unclosedEvents().find((e) => e.tabIds.has(at));
      if (ev) return { message: NAV_MESSAGES.signalBAcked };
      // 别的 tab 的阻断：新事件并存
    }
    if (!hasCandidates()) {
      g.markReturned({ kind: 'signal-b', tabId: at, step: '页面要求人工步骤，且没有可用的换路路径' });
      return { message: NAV_MESSAGES.returned };
    }
    // 阻断态（新事件=该 tab 触发三元组+观察；事件 urls 带上来源观察地址——
    // blocked 期间对来源 URL 的 open_tab/fetch_url 按事件 urls 范围拒绝）
    const urls = new Set();
    const obs = obsUrl(at);
    if (obs) urls.add(normNavUrl(obs));
    g.blockedEvents.push({ tabIds: new Set([at]), urls, keys: new Set(), origin: 'signal-b', ts: now(), closed: false });
    g.state = 'blocked';
    g.candidate = null;
    return { message: NAV_MESSAGES.signalBAck };
  };

  // 最近观察所在的 tab（B13②）：manual_step_required 显式按观察归属声明卡点——观察时间序
  // 比「当前活动标签」更接近卡点事实（用户切走后调用级 target 与观察会分叉）；无观察返回 null
  g.latestObservedTab = () => {
    let best = null;
    for (const [tid, rec] of g.lastObserved) {
      if (rec && rec.url && (!best || (rec.ts || 0) > best.ts)) best = { tabId: tid, ts: rec.ts || 0 };
    }
    return best ? best.tabId : null;
  };

  // ---------- gate 接线 ----------

  // 范围拦截面：全部 site:'page' 工具 + open_tab + fetch_url（同一阻断范围内加法收紧，不扩大到无关 tab/URL）
  const PAGE_TOOLS = new Set([
    'get_current_page', 'get_selection', 'read_tab', 'snapshot_interactive', 'wait_for',
    'click_element', 'capture_viewport', 'extract_click_collect', 'type_text',
  ]);
  const URL_TOOLS = new Set(['open_tab', 'fetch_url']);

  // 同动作原样重试预检（open_tab / fetch_url 的键在 gate 就能算；type_text / click_element 在 run 内探针后查）
  const urlRetryKey = (tool, args) => `${tool} ${normNavUrl(args && args.url)}`;

  // returned 终局的工具结果：五字段 JSON（机器生成）。
  // current_url 按 returnedInfo 记下的触发事件 tab 取该 tab 最近观察（TRD 冻结口径）；
  // 无法归属（tab 没有观察记录）→ 空串如实标注，不取别的 tab 的地址充数；
  // tried_paths / current_url 的地址统一去查询串（交还面不回显查询参数）
  g.returnMessage = () => {
    const info = g.returnedInfo || {};
    const step = info.step || '任务停止';
    const expected = info.expectedVsActual || '未到达预期状态';
    const tried = Array.isArray(g.detour.attempts) ? g.detour.attempts : [];
    const tabId = info.tabId;
    const obs = tabId != null ? obsUrl(tabId) : '';
    const currentUrl = obs ? outUrl(obs) : '';
    const suggested = info.suggestedAction || '请在页面上完成所需的人工步骤后继续';
    const out = {};
    for (const k of RETURN_SCHEMA_KEYS) out[k] = '';
    out.step = step;
    out.expected_vs_actual = expected;
    out.tried_paths = tried.map((t) => ({ ...t, url: t && t.url ? outUrl(t.url) : '' }));
    out.current_url = currentUrl;
    out.suggested_action = suggested;
    return JSON.stringify(out);
  };

  /**
   * gate 链第一步之后调用（resolveTarget → gateTool → judge）。
   * @returns null = 不拦，走既有权限判定；verdict = 直接拒绝（不耗任何计数）
   */
  g.gateTool = async ({ tool, args, target }) => {
    const name = String((tool && tool.name) || tool || '');
    const a = args && typeof args === 'object' ? args : {};
    const tabId = target && target.tabId != null ? target.tabId : null;
    const url = URL_TOOLS.has(name) ? normNavUrl(a.url) : '';

    // returned：terminal block 停止模型循环
    if (g.state === 'returned') {
      return { action: 'block', terminal: true, reason: 'returned', note: NAV_MESSAGES.returned, message: g.returnMessage() };
    }

    // 所有状态先查永久禁试集（open_tab 按目标 URL 判——允许在已阻断 tab 上导航至合规换路地址）
    if (url && g.blockedUrls.has(url)) {
      // B11（D6 出口映射行「nav-guard blockedUrls 永久禁试」）：blocked_by_policy / permanent-block
      return {
        action: 'block', reason: 'nav-blocked-url', note: NAV_MESSAGES.reachedOutside, message: NAV_MESSAGES.blockedScope,
        navError: { code: 'blocked_by_policy', reason: 'permanent-block', message: NAV_MESSAGES.blockedScope, deterministic: true, dispatchState: 'not-dispatched' },
      };
    }

    // timeout 待确认：facts 注入前先复核落地（loading → 拒绝；跨主域 → 结算成信号 A）
    if (tabId != null && g.pendingNavConfirms.some((r) => r.tabId === tabId)) {
      const c = await g.confirmPendingNav(tabId);
      if (!c.ok) {
        const navigating = c.reason !== NAV_MESSAGES.reachedOutside;
        // B11（D6 出口映射行「nav-guard navigating」）：stale_ref / navigating
        return {
          action: 'block',
          reason: navigating ? 'navigating' : 'nav-reached-outside',
          note: c.reason, message: c.reason,
          ...(navigating ? { navError: { code: 'stale_ref', reason: 'navigating', message: c.reason, deterministic: true, dispatchState: 'not-dispatched' } } : {}),
        };
      }
    }

    // 阻断态：范围判定分表（页面工具按目标 tab ∈ 事件 tabIds；URL 工具按目标 URL ∈ 事件 urls ∪ blockedUrls）
    if (g.state === 'blocked') {
      let hit = null;
      if (PAGE_TOOLS.has(name) && tabId != null) {
        hit = unclosedEvents().find((e) => e.tabIds.has(tabId)) || null;
      }
      if (!hit && url) {
        hit = unclosedEvents().find((e) => e.urls.has(url)) || null;
      }
      if (hit) {
        // B11（D6 行 13/14「探针登录墙 / 验证码分类」）+ R2-10⑥（行 15/16 接通）：探针登记的
        // 事件命中 → K6 五字段（code/reason/message 按 WALL_EXIT_BY_WALL 分表——login-wall /
        // captcha 沿旧文案，risk → site_blocked/site-block，manual → needs_user/manual-confirm）；
        // signal-a/b 事件命中维持旧结论（不在本次出口清单）
        const wall = hit.origin === 'probe' ? (hit.wall || 'login-wall') : null;
        const exit = wall ? WALL_EXIT_BY_WALL[wall] || WALL_EXIT_BY_WALL['login-wall'] : null;
        return {
          action: 'block', reason: 'nav-blocked-scope', note: NAV_MESSAGES.reachedOutside, message: NAV_MESSAGES.blockedScope,
          ...(exit ? {
            navError: {
              code: exit.code, reason: exit.reason, message: exit.message,
              deterministic: true, dispatchState: 'not-dispatched',
            },
          } : {}),
        };
      }
    }

    // 提交结果尚未确认：无有效新快照前拒绝重试（snapshot_interactive 豁免——解除 pending 的快照不受此拒）
    if (tabId != null && name !== 'snapshot_interactive') {
      for (const [, p] of g.pendingActions) {
        if (p.kind === 'submit' && p.tabId === tabId && !p.verified) {
          // B11（D6 出口映射行「nav-guard resnapshot-first」）：stale_ref / resnapshot-first
          return {
            action: 'block', reason: 'resnapshot-first', note: NAV_MESSAGES.resnapshotFirst, message: NAV_MESSAGES.resnapshotFirst,
            navError: { code: 'stale_ref', reason: 'resnapshot-first', message: NAV_MESSAGES.resnapshotFirst, deterministic: true, dispatchState: 'not-dispatched' },
          };
        }
      }
    }

    // 同地址重复导航的重试上限（URL 工具；键=工具名+规范化 URL）
    if (URL_TOOLS.has(name) && url) {
      const rej = g.checkRetry(urlRetryKey(name, a), tabId);
      if (rej) return rej;
    }
    return null;
  };

  // ---------- 计划与提交 ----------

  // 换路预检 / 到达态期望登记。通过返回 null；拒绝返回 verdict
  g.planNav = (url, { tabId } = {}) => {
    const u = normNavUrl(url);
    if (g.state === 'returned') {
      return { action: 'block', terminal: true, reason: 'returned', note: NAV_MESSAGES.returned, message: g.returnMessage() };
    }
    if (g.blockedUrls.has(u)) {
      return { action: 'block', reason: 'nav-blocked-url', note: NAV_MESSAGES.reachedOutside, message: NAV_MESSAGES.blockedScope };
    }
    // 换路次数只在阻断态里限（B10②）：额度语义是「阻断态下允许的绕路次数」，
    // 恢复正常后普通导航不占额度、也不因历史额度用尽而终局
    if (g.state === 'blocked' && g.detour.count >= NAV_DETOUR_LIMIT) {
      g.markReturned({ kind: 'detour-limit', tabId, step: '换路次数用尽' });
      return { action: 'block', terminal: true, reason: 'returned', note: NAV_MESSAGES.returned, message: g.returnMessage() };
    }
    // 记换路候选（阻断态）与到达态期望（正常 + 换路共用）；期望带同事件重试键，到达结算按键收口
    g.candidate = g.state === 'blocked' ? u : g.candidate;
    g.navExpect = { tabId: tabId != null ? tabId : null, url: u, key: `open_tab ${u}` };
    return null;
  };

  // 显式新开计数（方案 B：只约束引擎主动创建；页面自行打开 / 临时捕获不计入）
  g.newTabUsed = false;
  g.planNewTab = () => {
    if (g.state === 'returned') {
      return { action: 'block', terminal: true, reason: 'returned', note: NAV_MESSAGES.returned, message: g.returnMessage() };
    }
    if (g.newTabUsed) {
      return { action: 'block', reason: 'new-tab-once', note: NAV_MESSAGES.newTabOnce, message: NAV_MESSAGES.newTabOnce };
    }
    return null;
  };
  // 提交点=浏览器接受导航请求（tabs.create 成功返回有效 tabId），即使随后 timeout 也占用
  g.commitNewTab = () => { g.newTabUsed = true; };

  // 换路计数提交点=浏览器接受实际导航请求（tabs.update/create 成功）。每候选仅提交一次
  g.commitDetour = (url) => {
    const u = normNavUrl(url);
    if (g.candidate && g.candidate === u) {
      g.candidate = null;
      g.detour.count += 1;
      // 换路尝试进 tried_paths（B13③：交还面覆盖换路尝试，不只到达失败）
      g.detour.attempts.push({ url: u, count: g.detour.count, outcome: 'detour-committed' });
    }
  };

  // 到达态判定回写：postcondOk 缺省=false 保守。
  // 成功统一进 recordAttempt(key,false)（B12：清未闭环失败 + 重试账本按键清零，一处收口）；
  // 失败按键记账（B10③）。成功换路只关闭与本次到达相关的未闭合事件——归属按事件自身的
  // 归属集判（B07：到达 tab ∈ 事件 tabIds、或到达键 ∈ 事件 keys；URL 推断归属废除——
  // 候选 / 落地地址恰好出现在别的事件 urls 里不代表那件事是它关的）；其余未闭合事件保持
  // 阻断——跨 tab 多事件并存=并集拦截，一个 tab 的绕路成功不放行别的 tab 的读取。
  // 闭合只由 kind==='nav' 的到达触发：submit / overlay 的验证成功不动阻断事件
  g.noteArrival = (kind, postcondOk, { key, evidence, tabId, actionId } = {}) => {
    const ok = postcondOk === true;
    if (ok) {
      g.recordAttempt(key, false, tabId, actionId);
      if (kind === 'nav' && g.state === 'blocked') {
        let closedAny = false;
        for (const e of unclosedEvents()) {
          const related = (tabId != null && e.tabIds.has(tabId)) || (key && e.keys.has(String(key)));
          if (related) { e.closed = true; closedAny = true; }
        }
        g.candidate = null;
        if (closedAny && unclosedEvents().length === 0) {
          g.state = 'normal';
          // 阻断幕收场（B08）：幕里各事件归属集里的动作键一并收口——失败进账时登记的键、
          // 事件创建时自持的键。这些动作的结果已由「失败 → 阻断 → 绕路恢复」整条链路确认，
          // 不再是未闭环失败；不收口的话换路成功回正常态后收尾仍按「存在未完成的导航」交还，
          // 与恢复语义矛盾。只碰归属键，不再按事件 urls 里的地址逐个推断 open_tab 键。
          // 收口遍历所有已闭合事件、不限于本次闭合的 closedNow（修复轮 4 ① B08）：多事件
          // 并存时，先闭合的那个事件当时幕未收场（别的 tab 事件还开着）、它的键没被清扫，
          // 等最后一个事件闭合进正常态若只扫 closedNow，先闭合事件的失败键就残留到收尾
          // 误交还。closeFailure 幂等，已收口过的键重复收口无害
          for (const e of g.blockedEvents) if (e.closed) for (const k of e.keys) closeFailure(k);
        }
      }
    } else {
      noteFailure(key, tabId);
      if (actionId) g.settleAction(actionId, 'settled-failed', { tabId }); // r43 A：实例入账（不加重试计数，保持旧口径）
      g.detour.attempts.push({ url: String(evidence || g.candidate || ''), count: g.detour.count, outcome: 'postcond-failed' });
    }
  };

  // 重试账本：≥2 次同键失败 → 超限（markReturned）。PRD：普通失败同动作原样重试 ≤1。
  // step 不回显键内容（B13③：键里可能带 URL / 元素描述原文，交还面不回显）。
  // R2-04：关联窗口开着时不提前终局——此时计数背后是 pending_settle 实例，关联证据仍可能
  // 进来冲销；把任务打成 returned 会把可冲销的账永久封死。窗口内拒绝继续分发（非 terminal
  // 阻断，消费端只挡这一次调用、模型可换路），终态统一由窗口收敛后决定（settleAsync / dispose
  // 把 pending_settle → returned；窗口到期后走到这里的回写恢复既有终判口径——无窗口（纯键
  // 路径）或已到期都按旧世界 terminal）
  g.checkRetry = (key, tabId) => {
    const rec = g.attempts.get(key);
    if (rec && rec.count >= RETRY_LIMIT + 1) {
      const windowOpen = g.windowDeadlineTs != null && now() < g.windowDeadlineTs;
      if (windowOpen) {
        return { action: 'block', terminal: false, reason: 'retry-window-open', note: NAV_MESSAGES.retryWindowOpen, message: NAV_MESSAGES.retryWindowOpen };
      }
      g.markReturned({ kind: 'retry', tabId, step: '同一操作已重试超限' });
      return { action: 'block', terminal: true, reason: 'returned', note: NAV_MESSAGES.retryExhausted, message: g.returnMessage() };
    }
    return null;
  };
  // 重试账本统一收口（r43 A：第 4 参 actionId 进实例结算；r43 B03：键级计数以实例账本为
  // 唯一权威——带 actionId 的回写经合法状态转移驱动聚合，转移被拒（同一实例重复回写失败
  // 等）计数不动；无 actionId 的纯键路径保持旧键级口径）。failed=true：实例 settled-failed
  //（窗口开自动推进 pending_settle）+ 键级计数按派生回填 + 未闭环失败按键记账（同键其他
  // 实例不受影响）；failed=false：实例 settled-success / 冲销 cleared（重试链解除被重试实例，
  // R2-04 起与候选成功走同一 settleInstanceSuccess）+ 键级计数按派生回填。closeFailure 的
  // 实例守卫保证纯键成功洗不掉实例背书的失败。
  // R2-S01：带 actionId 时状态转移成功是键级记账的前置条件——转移被拒（未知实例 / 非法
  // 转移）立即返回，键级条目、lastFailed、noteFailure 一概不发生；终态重复回写在最前面
  // 的守卫处无副作用跳过
  g.recordAttempt = (key, failed, tabId, actionId) => {
    // 实例已终态：迟到 / 重复的回写不再记账（验收 1k「不重新记账」）——实例层已有结论，
    // 键级账本也不可被陈旧证据改写（成功后的迟到失败、returned 后的迟到成功都跳过）
    if (actionId) {
      const done = g.actions.get(actionId);
      if (done && LEDGER_TERMINAL_STATES.includes(done.status)) return;
      if (failed) {
        // 实例背书的失败（带 actionId）：先过转移表（合法转移 dispatched→settled-failed，
        // 窗口开时 settleAction 自动推进 pending_settle，D1①，含首败自己开窗的情形），转移
        // 成功才动键级账；重复回写（实例已 settled-failed / pending_settle）与 armed 等非法
        // 转移被拒——计数不动（评审反例②），键级零副作用（R2-S01）
        const res = g.settleAction(actionId, 'settled-failed', { tabId });
        if (!res || res.ok !== true) return;
        const rec = g.attempts.get(key) || { count: 0, lastFailed: false };
        g.attempts.set(key, rec); // 首次入账在转移成功后（syncKeyAgg 只更新既有条目，这里入账后补派生回填）
        rec.lastFailed = true;
        noteFailure(key, tabId); // 按键记未闭环失败：只有同键的成功才解除（tabId 进归属账，B14）
        syncKeyAgg(key);
        // 关联窗口内不提前触发重试超限 markReturned（验收 1j：原页先失败入账、关联页后成功
        // 可完整恢复）；超限终局只由窗口到期后的新失败（此时实例停在 settled-failed）或收尾
        // 终判（settleAsync / dispose 把 pending_settle → returned）驱动
        const windowOpen = g.windowDeadlineTs == null || now() < g.windowDeadlineTs;
        if (rec.count >= RETRY_LIMIT + 1 && !windowOpen) {
          g.markReturned({ kind: 'retry', tabId, step: '同一操作已重试超限', suggestedAction: '请检查地址或手动操作' });
        }
      } else {
        // 到达证据回填原动作实例（评审反例③：待确认导航记录带 actionId 的回填路径）——
        // R2-04：与候选成功同一结算入口 settleInstanceSuccess（pending_settle→cleared 冲销
        // 同时解除 retryOf 链，其余走 dispatched→settled-success）；转移被拒键级零副作用
        if (!settleInstanceSuccess(actionId, { tabId })) return;
        const rec = g.attempts.get(key) || { count: 0, lastFailed: false };
        g.attempts.set(key, rec);
        rec.lastFailed = false;
        closeFailure(key);
      }
      return;
    }
    // 无 actionId 的纯键路径保持旧口径（键级账本自身权威，无实例转移可依；超限不看窗口
    // 立即终局——旧口径 `(!actionId || !windowOpen)` 对纯键恒真）
    const rec = g.attempts.get(key) || { count: 0, lastFailed: false };
    g.attempts.set(key, rec);
    if (failed) {
      rec.lastFailed = true;
      noteFailure(key, tabId); // 按键记未闭环失败：只有同键的成功才解除（tabId 进归属账，B14）
      rec.count += 1;
      if (rec.count >= RETRY_LIMIT + 1) {
        g.markReturned({ kind: 'retry', tabId, step: '同一操作已重试超限', suggestedAction: '请检查地址或手动操作' });
      }
    } else {
      rec.lastFailed = false;
      rec.count = 0;
      closeFailure(key);
    }
  };

  // type_text 重试键（文本经等值标识，键=ID 不落盘不出扩展；等长不同文本不同键）
  g.typeTextKey = ({ desc, text }) => `type_text ${String(desc || '')} ${textIdOf(text)}`;

  // ---------- 待验证动作（后置条件） ----------

  // click_element 用：注入前遮罩基线 >0 才登记（普通点击基线=0 不登记）。
  // 键带 kind（B05）：同一 tab 同一代次上的「遮罩验证」与「提交验证」是两条并行待验证
  //（先点掉弹层再提交表单是同一步里的常见次序），键不带 kind 会互相覆盖丢账
  g.expectOverlay = ({ tabId, baseline, key, actionId }) => {
    if (!baseline || !(baseline.maskCount > 0)) return;
    const gen = g.genOf(tabId);
    g.pendingActions.set(`${tabId}:${gen}:overlay`, { kind: 'overlay', tabId, gen, baseline, key, actionId: actionId ?? null, verified: false });
  };
  // type_text submit=true 用：提交前基线 { title, chars, nodes, submitWord? }（r43 D2②：基线扩提交词文本字段）。
  // r43 R3-01：staged=true = 写入分发前预挂的临时提交记录（与 actionId 绑定）——回执未分类期间
  // 候选探针先到时证据暂存在记录上不结算实例（见 noteProbe / releaseSubmitStage），杜绝「候选先于
  // 成功回执」时实例被提前结算成功、随后又挂进一条幽灵待验证记录的矛盾
  g.expectSubmit = ({ tabId, baseline, key, actionId, staged = false }) => {
    const gen = g.genOf(tabId);
    g.pendingActions.set(`${tabId}:${gen}:submit`, { kind: 'submit', tabId, gen, baseline: baseline || null, key, actionId: actionId ?? null, verified: false, staged: staged === true, stagedEvidence: null });
  };
  // r43 R3-01：写入回执分类后对预挂提交记录的收场（按 actionId 找）。
  // outcome 'success'：明确成功——解除 staged 标记、补内核基线（调用方带回的）；暂存过候选证据
  // 的按既有核销路径一次性结算（删记录 + noteArrival ok → 键级解除 + 实例成功），没暂存过的留作
  // 正常待验证记录（快照 / 候选证据照旧核销）。
  // outcome 'unknown' / 'failed'（及其余非成功值）：未知回执 / 明确失败——删记录（不留幽灵待验证），
  // 实例由调用方按各自规则结算（unknown → dispatched-unknown；明确失败走既有 recordAttempt(true)）
  g.releaseSubmitStage = (actionId, outcome, baseline = null) => {
    for (const [pk, p] of g.pendingActions) {
      if (p.kind !== 'submit' || p.actionId !== actionId || p.verified) continue;
      const stagedEv = p.staged === true ? p.stagedEvidence : null;
      if (outcome === 'success') {
        p.staged = false;
        p.stagedEvidence = null;
        if (baseline && typeof baseline === 'object') p.baseline = baseline;
        if (stagedEv) {
          g.pendingActions.delete(pk);
          g.noteArrival('submit', true, { key: p.key, actionId: p.actionId, evidence: String(stagedEv.url || ''), tabId: p.tabId });
        }
      } else {
        g.pendingActions.delete(pk);
      }
      break;
    }
  };
  g.pendingFor = (tabId) => [...g.pendingActions.values()].filter((p) => p.tabId === tabId && !p.verified);
  g.clearPendingFor = (tabId) => {
    for (const [k, p] of g.pendingActions) if (p.tabId === tabId) g.pendingActions.delete(k);
  };

  // 当前快照代次（无快照记 0）
  g.genOf = (tabId) => {
    const s = g.snapshotState.get(tabId);
    return s ? s.gen : 0;
  };
  g.snapshotOf = (tabId) => g.snapshotState.get(tabId) || null;

  // snapshot 成功回写：先后置条件、后清 pending；snapshotState 更新（gen+1+refIdentity 重建）
  // verify = 待验证动作的探针结果数组 [{ actionId, ok, evidence? }]（r43 D2：快照验证按
  // actionId 回填——旧口径 [{key,...}] 仍兼容（无 actionId 的 pending 退化按键匹配））
  g.noteSnapshot = ({ tabId, docId, refIdentity, verify }) => {
    const prev = g.snapshotState.get(tabId);
    const gen = (prev ? prev.gen : 0) + 1;
    g.snapshotState.set(tabId, { docId, gen, refIdentity: refIdentity instanceof Map ? refIdentity : new Map() });
    // 目标 tab 主帧换代 → targetGen 递增（D2④：候选主帧 documentId 换代）
    if (g.target && g.target.tabId === tabId && prev && prev.docId != null && docId != null && prev.docId !== docId) {
      g.bumpTargetGen('doc-changed');
    }
    // 后置条件判定（按 tab 匹配的未解除 pending）
    const pend = g.pendingFor(tabId);
    for (const p of pend) {
      const v = (verify || []).find((x) => x && (p.actionId ? x.actionId === p.actionId : x.key === p.key));
      if (v && v.ok === true) {
        p.verified = true;
        g.pendingActions.delete(`${p.tabId}:${p.gen}:${p.kind}`);
        // 提交验证成功：结算 pending 的未闭环失败（同键解除——提交类成功在此收口；
        // noteArrival ok 统一走 recordAttempt(false)，这里不再重复记，B12）
        g.noteArrival(p.kind, true, { key: p.key, actionId: p.actionId, evidence: v.evidence || '', tabId: p.tabId });
      } else if (v) {
        // 提交验证失败写重试账本 + 尝试明细进 tried_paths（B13③）
        g.pendingActions.delete(`${p.tabId}:${p.gen}:${p.kind}`);
        if (p.key) g.recordAttempt(p.key, true, p.tabId, p.actionId);
        g.detour.attempts.push({ url: outUrl(obsUrl(tabId)), count: g.detour.count, outcome: `${p.kind}-verify-failed` });
      }
      // 没带 verify 结果的 pending 保留（等下一次快照）
    }
  };

  // ---------- 终局 ----------

  // 建议动作固定映射（机器无分类依据时用通用建议——R3 #09 修正：不凭空分类）
  const SUGGEST = {
    'login-wall': '请登录后重试',
    'nav-block': '请检查地址或手动操作',
  };

  g.markReturned = ({ kind, tabId, step, expectedVsActual, suggestedAction } = {}) => {
    if (g.state === 'returned') return;
    g.state = 'returned';
    g.returnedInfo = {
      step: step || '任务停止',
      expectedVsActual: expectedVsActual || '未到达预期状态',
      tabId: tabId != null ? tabId : null,
      suggestedAction: suggestedAction || SUGGEST[kind] || '请在页面上完成所需的人工步骤后继续',
    };
  };

  /**
   * 收尾结算（chat-ui 收到 stopReason 后调用）。返回 null = 无需额外渲染；
   * { terminal:'completed' } = 正常收尾；{ terminal:'returned', message } = 渲染并持久化交还结果。
   * stopReason 'returned'（B12：循环在守卫终态立即停轮）与 state returned 都按交还结算——
   * 五字段 JSON 由这里统一进正文并持久化（B13①：唯一正文通道，不靠步骤详情）
   */
  // 收尾时的触发事件 tab 归属（B13②）：调用方没带 tabId 的 markReturned（settle 各分支）
  // 按账本推断——最近一个未闭合阻断事件的 tab → 待确认导航 → 待验证动作；都推不出才空串
  //（TRD 冻结口径：current_url 按触发事件 tab 的最新观察，无法归属不取别的 tab 充数）
  const inferReturnedTab = () => {
    const evs = unclosedEvents();
    if (evs.length) { const ids = [...evs.at(-1).tabIds]; if (ids.length) return ids.at(-1); }
    const nc = g.pendingNavConfirms.at(-1);
    if (nc && nc.tabId != null) return nc.tabId;
    const pend = [...g.pendingActions.values()].filter((p) => !p.verified && p.tabId != null).at(-1);
    if (pend) return pend.tabId;
    // 失败账本兜底（B14）：未闭环失败进账时记过归属 tab 的，按最近一条取——
    // 交还面 current_url 不再因为「事件都已闭合」而退回空串
    let ft = null;
    for (const k of g.openFailures) { const t = g.failureTabs.get(k); if (t != null) ft = t; }
    if (ft != null) return ft;
    return null;
  };

  g.settle = (stopReason) => {
    if (stopReason === 'returned' || g.state === 'returned') {
      if (g.state !== 'returned') g.markReturned({ kind: 'nav-block', step: '任务已停止并交还用户处理', tabId: inferReturnedTab() });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    if (stopReason !== 'end') return null; // cancelled / error / max_steps：guard 随实例消亡
    if (g.state === 'blocked') {
      g.markReturned({ kind: 'nav-block', step: '任务在阻断状态下收尾', tabId: inferReturnedTab() });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    // 正常态收尾：有未解除的待验证动作 / 未闭环失败 / 待确认导航 → 交还
    const hasPending = [...g.pendingActions.values()].some((p) => !p.verified);
    if (hasPending) {
      // pending 结算为未验证失败
      for (const p of g.pendingActions.values()) if (p.key) g.recordAttempt(p.key, true, p.tabId, p.actionId);
      g.markReturned({ kind: 'nav-block', step: '操作结果未得到确认', tabId: inferReturnedTab() });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    if (g.openFailures.size > 0 || g.pendingNavConfirms.length > 0) {
      g.markReturned({ kind: 'nav-block', step: '存在未完成的导航或未确认的操作结果', tabId: inferReturnedTab() });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    return { terminal: 'completed' };
  };

  // ---------- r43 A：延迟终判生命周期（TRD 表冻结） ----------

  // 在途候选探针登记：dispose 统一 abort、settleAsync 有界等待（预算=剩余关联窗口）
  g.registerProbe = (probe) => {
    const id = `probe-${++g.probeSeq}`;
    g.probes.set(id, probe || {});
    const pr = probe && probe.promise;
    if (pr && typeof pr.then === 'function') {
      const drop = () => { if (g.probes.get(id) === probe) g.probes.delete(id); };
      pr.then(drop, drop);
    }
    return id;
  };

  /**
   * 收尾结算（异步版，chat-ui 收尾统一入口）。收尾轮次内幂等（首次持锁执行+缓存 Promise）：
   * 终判以关联窗口收敛为条件（r43 B02）——窗口开着且仍有探针证据可翻转的实例
   * （pending_settle / dispatched）就等满剩余关联窗口，与调用时有无在途探针无关（首败零候选
   * 也等满窗口：迟到证据才有机会冲销；探针提前落定不提前终判；等待期间经 registerProbe
   * 新登记的探针在同一份预算内照常覆盖）。无失败未开窗 / 窗口已到期 / 只剩证据不可翻转的
   * 实例（armed / settled-failed / dispatched-unknown）预算为 0 立即终判。等待过后把窗口内
   * 全部实例终判（settled-failed / pending_settle→returned；armed→cancelled；
   * dispatched→cancelled（守卫无副作用证据，保守）；dispatched-unknown→dispatched-unknown-final），
   * 最后复用 settle() 的任务级判定。实例级 returned/cancelled 不自动置 guard.state——任务终态
   * 只由这里 settle() 的结果驱动（D1 任务终态分离）。计时器经 deps.setTimer 注入（生产
   * setTimeout，QA 假时钟虚拟到点），dispose 仍可经 disposeWaiters 提前唤醒（只提前终判时点，
   * 不改变判定口径）。返回值形状同 settle()
   */
  g.settleAsync = (stopReason) => {
    if (g.lifecycle.settlePromise) return g.lifecycle.settlePromise;
    g.lifecycle.settled = true;
    g.lifecycle.disposeWaiters = g.lifecycle.disposeWaiters || [];
    const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : (fn, ms) => setTimeout(fn, ms);
    g.lifecycle.settlePromise = (async () => {
      const deadline = g.windowDeadlineTs;
      const budget = deadline != null ? Math.max(0, deadline - now()) : 0;
      const flippable = [...g.actions.values()].some((e) => e.status === 'pending_settle' || e.status === 'dispatched');
      if (budget > 0 && flippable) {
        const waited = new Promise((res) => {
          const timer = setTimer(res, budget);
          if (timer && typeof timer.unref === 'function') timer.unref(); // 收尾等待不吊住进程（Node 下）
          g.lifecycle.disposeWaiters.push(res);
        });
        await waited;
      }
      // 实例终判（settleAction 终态幂等，重复调用无害）
      for (const e of g.actions.values()) {
        if (LEDGER_TERMINAL_STATES.includes(e.status)) continue;
        if (e.status === 'settled-failed' || e.status === 'pending_settle') g.settleAction(e.actionId, 'returned');
        else if (e.status === 'dispatched') g.settleAction(e.actionId, 'cancelled');
        else if (e.status === 'dispatched-unknown') g.settleAction(e.actionId, 'dispatched-unknown-final');
        else if (e.status === 'armed') g.settleAction(e.actionId, 'cancelled');
      }
      const result = g.settle(stopReason);
      g.lifecycle.settleResult = result;
      return result;
    })();
    return g.lifecycle.settlePromise;
  };

  // pause：保留任务账本与额度，不 dispose（max_steps 时序 D1：先 pause → 保存正文 → 续轮 resume）
  g.pause = () => {
    if (g.lifecycle.disposed) return { mode: 'disposed' };
    if (g.lifecycle.mode !== 'paused') { g.lifecycle.mode = 'paused'; g.lifecycle.pausedAt = now(); }
    return { mode: 'paused', windowDeadlineTs: g.windowDeadlineTs };
  };

  // resume：按原 windowDeadlineTs（不重开窗口），重建收尾上下文
  g.resume = () => {
    if (g.lifecycle.disposed) return { mode: 'disposed' };
    g.lifecycle.mode = 'normal';
    return { mode: 'normal', windowDeadlineTs: g.windowDeadlineTs };
  };

  // dispose：最终释放（幂等）。abort 在途探针；窗口内全部实例终判（pending_settle /
  // settled-failed→returned；在途 dispatched→cancelled——守卫无副作用证据时保守；armed→cancelled）；
  // 唤醒全部 await（保守 verdict 不悬挂）；旧回调隔离——disposed 后 note*/arm* 一律拒绝
  g.dispose = () => {
    if (g.lifecycle.disposed) return;
    g.lifecycle.disposed = true;
    for (const p of g.probes.values()) { try { if (typeof p.abort === 'function') p.abort('disposed'); } catch { /* 探针自清理失败不阻断释放 */ } }
    g.probes.clear();
    for (const e of g.actions.values()) {
      if (LEDGER_TERMINAL_STATES.includes(e.status)) continue;
      if (e.status === 'pending_settle' || e.status === 'settled-failed') g.settleAction(e.actionId, 'returned');
      else if (e.status === 'dispatched') g.settleAction(e.actionId, 'cancelled');
      else if (e.status === 'dispatched-unknown') g.settleAction(e.actionId, 'dispatched-unknown-final');
      else if (e.status === 'armed') g.settleAction(e.actionId, 'cancelled');
    }
    for (const res of (g.lifecycle.disposeWaiters || []).splice(0)) { try { res(); } catch { /* 唤醒失败不阻断 */ } }
    g.lifecycle.mode = 'disposed';
  };

  // r43 R4-03：allow 观察护栏（browser-tools guardNewTabs 的 onCreated/onUpdated 监听）的
  // 生命周期询问——返回观察还应继续存活的毫秒数（0 = 没有要等的东西，可按本侧宽限 /
  // 加载上限收尾）。口径与 settleAsync 的等待一致，观察寿命服从动作的有效关联截止时间
  //（评审 R4-03：旧观察 = 固定 700ms 创建宽限 + 9000ms 加载上限，短于 20s 关联窗口——
  // 窗口内迟到的新页创建 / 加载完成事件无人接收，失败实例无人冲销）：
  // - 可翻转实例 = pending_settle / dispatched 且证据资格未否决（receiptConclusion 不是
  //   not-dispatched / unknown——R4-01：明确未分发与回执未知的实例不消费迟到成功证据，
  //   它们的候选已被撤销提案资格，观察再久也不会有可用的证据，提前清理）；
  // - 有可翻转实例、窗口开着 → 剩余窗口毫秒（迟到候选仍可冲销 / 归属，观察活到窗口截止）；
  // - 有可翻转实例、窗口未开：收尾未开始（轮次还在跑，提交验证还没落账）→ 保持一小拍再问
  //   （证据资格未定，不抢跑摘除——R2-01d 的验证失败在下一轮快照才开窗）；收尾已开始且
  //   窗口未开（settleAsync 对这种形态预算为 0、马上终判）→ 0。
  // - 其余（无可翻转实例 / 已 dispose）→ 0。已见标签页还没加载完的等待（complete 迟到
  //   登记，R2-03a）由调用方按自己的加载上限补等，不在这里管。
  g.observationHoldMs = () => {
    if (g.lifecycle.disposed) return 0;
    const flippable = [...g.actions.values()].some((e) =>
      (e.status === 'pending_settle' || e.status === 'dispatched')
      && e.receiptConclusion !== 'not-dispatched' && e.receiptConclusion !== 'unknown');
    if (!flippable) return 0;
    if (g.windowDeadlineTs != null) return Math.max(0, g.windowDeadlineTs - now());
    if (g.lifecycle.settled) return 0;
    // r43 R5-02：窗口未开、收尾未开始——不再返回固定一小拍（旧 NAV_OBS_REASK_MS）。
    // 旧值下 hold 在「首个验证落账前」任何钟域里都是常量：finishAwait 的无变化收摊阈
    //（15s）把观察截断，归属期限（dispatchedTs + 关联窗口）内迟到的新页事件丢失，失败
    // 实例无人冲销（评审 R5-02）。改为按可翻转 dispatched 实例的实际分发时刻外推剩余
    // 归属期限——hold 随钟递减，sig 每拍都在变，收摊阈只留给真没有可等证据的形态。
    // pending_settle 实例必然已开窗（走上面窗口分支），这里只剩 dispatched；
    // dispatchedTs 为空的形态生产不存在（dispatch 落账时必记时刻），全部过期 / 缺失按
    // 0 收（没有归属期限内可等的证据，调用方按自身宽限收尾）。
    let remain = 0;
    for (const e of g.actions.values()) {
      if (e.status !== 'dispatched' || e.dispatchedTs == null) continue;
      if (e.receiptConclusion === 'not-dispatched' || e.receiptConclusion === 'unknown') continue;
      const r = e.dispatchedTs + ASSOCIATE_WINDOW_MS - now();
      if (r > remain) remain = r;
    }
    return remain;
  };

  // ---------- r43 A：K2 候选 / 内容证据 / 任务目标 ----------

  // 候选归属索引（D2①）：登记时以「创建时刻 + opener」计算全部可能归属实例（含已
  // settled-failed / pending_settle 者——迟到关联证据仍可见），存 candidate.actionIds
  // 直至该实例窗口收敛；ambiguous = 归属索引 ≥2（不冲销任何一方）。同 tab 重复登记 →
  // 归属索引并入不新建。超 MAX_CANDIDATES_PER_ACTION：第 5+ 候选不登记，标 candidates-truncated
  g.noteCandidate = ({ tabId, openerTabId, source, baseline, detectedTs: tsHint } = {}) => {
    if (g.lifecycle.disposed) return { error: 'disposed' };
    // r43 R5-03：关联截止时间是成功证据消费的硬边界——窗口已开且已到期，登记拒收
    //（登记、探针回填与冲销都服从剩余预算；到期保守终判不重开窗，加载宽限不能延长
    // 证据有效期——评审 R5-03：窗口内创建、归属明确的新页过截止后才送 complete，
    // 旧口径按创建时刻归属照收、探针照冲销，pending_settle 被洗成 cleared）
    if (g.windowDeadlineTs != null && now() >= g.windowDeadlineTs) {
      return { candidateId: null, expired: true };
    }
    // R3-03：登记方可带「创建时刻」（tabs 创建事件当场记录的时钟值）——归属按创建时刻算，
    // 登记（complete / finish 迟到）不再把「创建后、登记前」分发的动作错收归属。缺省按现刻
    //（QA 手工布置等旧口径不变）
    const detectedTs = Number.isFinite(tsHint) ? tsHint : now();
    const owners = [];
    for (const e of g.actions.values()) {
      // 能开出新候选的动作类：click / nav，以及提交语义的代输入（R2-01——Enter 开出的
      // 结果页要能归属回带 submit 前缀的 type 实例；普通代输入 / read / wait 不算）
      if (e.kind !== 'click' && e.kind !== 'nav' && !isSubmitTypedAction(e)) continue;
      if (e.dispatchedTs == null || e.dispatchedTs > detectedTs) continue;
      // 同 opener（严格）：候选没有可靠 opener（用户手开 / 事件没带）不认领任何实例——
      // 无可靠关联证据不误冲销（验收 1h）；实例没记 tabId 同样不认
      if (openerTabId == null || e.tabId == null || e.tabId !== openerTabId) continue;
      if (detectedTs - e.dispatchedTs > ASSOCIATE_WINDOW_MS) continue; // 窗口重叠
      owners.push(e.actionId);
    }
    const existing = g.candidates.find((c) => c.tabId === tabId);
    if (existing) {
      for (const a of owners) if (!existing.actionIds.includes(a)) existing.actionIds.push(a);
      existing.ambiguous = existing.actionIds.length >= 2;
      return { candidateId: existing.candidateId, merged: true, actionIds: [...existing.actionIds] };
    }
    if (g.candidates.length >= MAX_CANDIDATES_PER_ACTION) {
      g.candidatesTruncated = true;
      return { candidateId: null, truncated: true };
    }
    const cand = {
      candidateId: `cand-${++g.candidateSeq}`,
      actionIds: owners,
      tabId: tabId ?? null,
      openerTabId: openerTabId ?? null,
      detectedTs,
      baseline: baseline || null, // { documentId?, submitWord?, chars?, nodes? }
      probes: [],
      permissionState: 'unknown', // 'unknown' | 'granted'（接线层探针前权限检查通过后置 granted）
      source: source === 'tabs-event' ? 'tabs-event' : 'probe',
      ambiguous: owners.length >= 2,
      superseded: false,
    };
    g.candidates.push(cand);
    return { candidateId: cand.candidateId, merged: false, actionIds: [...owners] };
  };

  // ---------- 内容证据三条件（D2② 冻结，纯函数可测） ----------
  // ① 正向：提交词在候选页标题 / URL 路径 / 正文前 HEAD 字符出现且非导航链接，∨ URL 查询
  //   参数值含提交词；② 负面：无登录 / 验证码 / 错误提示特征；③ 排除：广告域名特征不入候选
  //   （按域名形状关键词判，不写站点清单）。结构增长单独不充分（无提交词基线一律 insufficient）；
  //   提交词匹配优先于结构签名（多成功选取按 detectedTs，证据等价时最早验证成功者胜）；
  //   证据不足 → 保守保留失败
  const EVIDENCE_HEAD_CHARS = 400;
  const NEGATIVE_SIGNS = ['登录', '登陆', '请先登录', 'sign in', 'log in', 'sign-in', 'log-in',
    '验证码', 'captcha', '404', 'not found', '页面不存在', '页面已删除', '出错了', '出错了，', '访问出错'];
  const AD_HOST_HINTS = ['adservice', 'adserver', 'adsystem', 'adclick', 'pagead', 'syndication'];
  // r43 R2-10⑥：人工确认步骤与风控 / 反爬特征词（探针墙分类的另外两类；命中窗口与登录墙
  // 同款——title + 正文前 200 字符）。人工确认认「要人动手完成验证 / 审核」的明话；风控认
  // 站点侧拦截的频率 / 异常 / 限制明话。两类都只作用于探针分类，不碰红线判定层词表。
  const MANUAL_STEP_SIGNS = ['人机验证', '滑动验证', '滑块验证', '拖动滑块', '安全验证', '点击验证', '人工审核', '人工确认', '真人验证',
    'not a robot', "i'm not a robot", 'verify you are human', 'human verification', 'press and hold'];
  const RISK_SIGNS = ['访问过于频繁', '请求过于频繁', '操作过于频繁', '访问异常', '异常流量', '访问受限', '已被限制', '暂时封禁', '风险拦截', '访问被拒绝',
    'rate limit', 'too many requests', 'access denied', 'unusual traffic', 'temporarily blocked'];

  g.classifyContentEvidence = ({ candidate, probe } = {}) => {
    const p = probe || {};
    const url = String(p.url || '');
    const title = String(p.title || '');
    const text = String(p.text || '');
    const head = text.slice(0, EVIDENCE_HEAD_CHARS);
    const sw = candidate && candidate.baseline && candidate.baseline.submitWord != null
      ? String(candidate.baseline.submitWord).toLowerCase() : '';
    const hay = `${title}\n${head}`.toLowerCase();
    // ② 负面排除（登录 / 验证码 / 错误提示特征——命中即整体证据不足，登录类另起阻断）
    const negative = NEGATIVE_SIGNS.some((s) => hay.includes(s));
    const wallHay = `${title}\n${head.slice(0, 200)}`;
    const loginWall = /登录|登陆|sign\s?in|log\s?in|验证码|captcha/i.test(wallHay);
    const captchaWall = /验证码|captcha/i.test(wallHay);
    // r43 R2-10⑥：人工确认步骤与风控 / 反爬——登录墙 / 验证码之后（更具体的墙先认），
    // 风控优先于人工（站点侧阻断更严，且「访问受限，请完成滑动验证」这类混合文本按站点
    // 侧拦截算）。两类只在探针窗口判，不另起红线。
    const riskControl = !loginWall && !captchaWall
      && RISK_SIGNS.some((s) => wallHay.toLowerCase().includes(s));
    const manualStep = !loginWall && !captchaWall && !riskControl
      && MANUAL_STEP_SIGNS.some((s) => wallHay.toLowerCase().includes(s));
    // ③ 广告形状排除（主机名形状关键词；不带点裸主机按前缀判）
    let adHost = false;
    try {
      const h = new URL(url).hostname.toLowerCase();
      adHost = AD_HOST_HINTS.some((k) => h.includes(k)) || (h.includes('.') ? false : h.startsWith('ads'));
    } catch { adHost = false; }
    // ① 正向特征
    let positive = false;
    let paramHit = false;
    let titleHit = false;
    let bodyHit = false;
    if (sw) {
      const needle = sw;
      try {
        const u = new URL(url);
        for (const v of u.searchParams.values()) if (String(v).toLowerCase().includes(needle)) { paramHit = true; break; }
        titleHit = decodeURIComponent(u.pathname || '').toLowerCase().includes(needle) || title.toLowerCase().includes(needle);
      } catch {
        paramHit = /[?&][^=]+=[^&]*$/i.test(url) && url.toLowerCase().includes(needle);
        titleHit = title.toLowerCase().includes(needle);
      }
      bodyHit = head.toLowerCase().includes(needle);
      // 非导航链接：正文 / 标题命中必须不是纯导航链接文本（probe 报告 hitIsNavLink）
      const navBlocked = p.hitIsNavLink === true && !paramHit;
      positive = paramHit || (titleHit && !navBlocked) || (bodyHit && !navBlocked);
    }
    return {
      ok: positive && !negative && !adHost,
      positive, paramHit, titleHit, bodyHit, negative, adHost, loginWall, captchaWall,
      riskControl, manualStep, // r43 R2-10⑥：风控 / 人工步骤分类（行 16 / 行 15 的生产探针出口）
      matched: positive,
      structuralOnly: !sw, // 无提交词基线：结构增长单独不充分
    };
  };

  // 候选探针回填：documentId 绑定复核（基线主帧换代 → 拒绝 'doc-changed'，零内容入账）→
  // 内容证据分类 → 登录墙立即登记有范围阻断事件（优先级高于普通成功）→ 实例结算
  g.noteProbe = ({ candidateId, documentId, probe } = {}) => {
    if (g.lifecycle.disposed) return { ok: false, error: 'disposed' };
    const cand = g.candidates.find((c) => c.candidateId === candidateId);
    if (!cand) return { ok: false, error: 'candidate-unknown' };
    const baseDoc = cand.baseline && cand.baseline.documentId;
    // R2-02：文档身份三态拒收——变了（≠ 基线）与无法证明（回执带不出 documentId）都拒收。
    // 旧口径只在两边都非空时比较，复核探测失败返回空值时证据照收，可能误判 verified-success
    // 冲销失败实例。基线本身没绑文档（baseDoc == null）才没有可比身份，维持放行
    if (baseDoc != null && (documentId == null || documentId === '')) {
      cand.probes.push({ ts: now(), verdict: 'doc-changed', evidence: null });
      return { ok: false, error: 'doc-changed' };
    }
    if (baseDoc != null && documentId != null && baseDoc !== documentId) {
      cand.probes.push({ ts: now(), verdict: 'doc-changed', evidence: null });
      return { ok: false, error: 'doc-changed' };
    }
    const ev = g.classifyContentEvidence({ candidate: cand, probe: probe || {} });
    if (ev.loginWall || ev.captchaWall) {
      // 登录墙 / 验证码：立即登记有范围阻断事件（按候选 tabId + 当时 URL 记账；gateTool
      // 拦截范围=该 tab；优先级高于普通成功——先到 verified-success 也照样登记）
      cand.probes.push({ ts: now(), verdict: ev.captchaWall ? 'captcha-wall' : 'login-wall', evidence: ev });
      g.noteLoginWall({ tabId: cand.tabId, url: (probe && probe.url) || '', wall: ev.captchaWall ? 'captcha' : 'login-wall' });
      return { ok: true, verdict: ev.captchaWall ? 'captcha-wall' : 'login-wall', evidence: ev };
    }
    // r43 R2-10⑥（行 15/16 接通）：风控 / 反爬与人工确认步骤——同登录墙立即登记有范围
    // 阻断（wall='risk' / 'manual'，gateTool 经 WALL_EXIT_BY_WALL 给 site_blocked/site-block
    // 与 needs_user/manual-confirm 出口）。风控优先于人工（分类层已压制，这里顺序只作双保险）。
    if (ev.riskControl || ev.manualStep) {
      const wall = ev.riskControl ? 'risk' : 'manual';
      cand.probes.push({ ts: now(), verdict: wall === 'risk' ? 'risk-control' : 'manual-step', evidence: ev });
      g.noteLoginWall({ tabId: cand.tabId, url: (probe && probe.url) || '', wall });
      return { ok: true, verdict: wall === 'risk' ? 'risk-control' : 'manual-step', evidence: ev };
    }
    if (ev.ok) {
      cand.probes.push({ ts: now(), verdict: 'verified-success', evidence: ev });
      // 实例结算只属于「归属唯一」的候选（D2① 冻结：≥2 可能归属→ambiguous，不冲销任何一方
      // ——两个动作共用同一 opener 时证据指认不了哪一个，冲销会掩盖真失败，保守留账交还）。
      // dispatched → settled-success（重试链解除走效果段）；pending_settle → cleared（本实例
      // 验证成功冲销——含 D1① 失败即进可恢复态后的迟到证据，验收 1a/1b 的机制）；
      // settled-failed（窗口已到期才失败的实例）迟到证据不转移（冻结表无此出边，保守留失败）
      if (!cand.ambiguous) {
        for (const aid of cand.actionIds) {
          const e = g.actions.get(aid);
          if (!e || LEDGER_TERMINAL_STATES.includes(e.status)) continue;
          // r43 R5-03：已开窗实例的关联截止时间同样约束已登记候选的探针回填——截止后
          // 迟到到达的成功证据不再冲销（第二道硬边界：登记拒收盖不住截止前已登记、
          // 回填晚到的候选；到期保守终判，不重开窗）
          if (e.windowDeadlineTs != null && now() >= e.windowDeadlineTs) continue;
          // r43 R4-01：明确未分发（结构化拒绝 = 本次输入未执行的未分发证明）的实例不再消费
          // 迟到成功证据——评审复现表：拒绝回执先到（pending_settle）→ 候选探针后到 → 被
          // 冲销成 cleared、finishNavTurn 变 completed，与工具回执「本次输入未执行」矛盾。
          // 证据资格已挂账（markReceiptConclusion 'not-dispatched'），这里按资格跳过冲销；
          // unknown 实例由冻结转移表兜底（dispatched-unknown 无 settled-success 出边，
          // settleInstanceSuccess 自拒）。独立阻断证据（上方 loginWall 等分支）不受影响
          if (e.receiptConclusion === 'not-dispatched') continue;
          // R2-01：提交语义输入实例先核销仍在待验证的提交记录（expectSubmit 挂的）——
          // 与原页快照验证成功同一条结算路径（noteArrival ok → recordAttempt(false) →
          // 实例结算），核销后实例已成终态，下面的通用结算自然跳过。候选证据先到、原页
          // 复核还没跑时（R2-01b），记录不再滞留等下一次快照；迟到场景（原页已验证失败，
          // 记录已被 noteSnapshot 删除）走既有 pending_settle 分支。
          if (isSubmitTypedAction(e)) {
            let settledPending = false;
            for (const [pk, p] of g.pendingActions) {
              if (p.kind !== 'submit' || p.actionId !== aid || p.verified) continue;
              // r43 R3-01：写入回执还没分类（staged 预挂记录）——证据暂存到记录上，不结算：
              // 此刻实例仍在途，明确成功前不能提前打成功，也不能核销后让成功回执再挂幽灵记录；
              // 回执分类后由 releaseSubmitStage 一次性收场
              if (p.staged === true) {
                p.stagedEvidence = { url: String((probe && probe.url) || ''), tabId: p.tabId };
                settledPending = true;
                break;
              }
              g.pendingActions.delete(pk);
              g.noteArrival(p.kind, true, { key: p.key, actionId: p.actionId, evidence: String((probe && probe.url) || ''), tabId: p.tabId });
              settledPending = true;
              break;
            }
            if (settledPending) continue;
          }
          // r43 R5-01：点击路径回执未分类（pending）——不提前结算成功。评审复现：候选探针
          // 先落（全微任务）而点击回执延迟，此前的直接结算把在途实例提前打成 settled-success，
          // 随后的明确拒绝 / 未知回执无法纠正（失败被终态守卫丢弃 / 未知结算被幂等拒收，
          // finishNavTurn 变 completed、闭环失败 0）。成功证据暂存到实例上，回执分类为
          // verify-allowed 时由 markReceiptConclusion 一次性消费结算（R3-01 提交暂存的收场
          // 范本）；分类为 not-dispatched / unknown 废弃暂存资格。仅在途（dispatched）实例
          // 暂存——已进失败账（pending_settle / settled-failed）的实例按既有迟到冲销语义照常
          // 结算（验收 1a/1b/1g/1j 的手工与生产路径不变）；独立阻断证据（上方 loginWall 等
          // 分支）不受影响
          if (e.receiptConclusion === 'pending' && e.status === 'dispatched') {
            e.stagedSuccessEvidence = { url: String((probe && probe.url) || ''), tabId: cand.tabId };
            continue;
          }
          // R2-04：与确认成功收敛同一实例成功结算入口（settleInstanceSuccess）——
          // dispatched → settled-success（重试链解除走效果段）；pending_settle → cleared
          //（本实例验证成功冲销——含 D1① 失败即进可恢复态后的迟到证据，验收 1a/1b 的机制，
          // 冲销同时解除 retryOf 链）；settled-failed（窗口已到期才失败的实例）迟到证据不
          // 转移（冻结表无此出边，settleAction 拒绝，保守留失败）
          settleInstanceSuccess(aid, { via: 'own-verify', tabId: cand.tabId });
        }
      }
      resolveCandidateWinner();
      return { ok: true, verdict: 'verified-success', evidence: ev, ambiguous: cand.ambiguous === true };
    }
    cand.probes.push({ ts: now(), verdict: 'insufficient', evidence: ev });
    return { ok: true, verdict: 'insufficient', evidence: ev }; // 证据不足 → 保守保留失败（实例不动）
  };

  // 登录墙有范围阻断登记（origin='probe'；needs_user 只走工具错误协议，这里只记阻断）。
  // B11（D6 行 13/14）：wall 带探针分类（'captcha' | 'login-wall'，缺省 login-wall——
  // 登录墙是更宽的分类），gateTool 命中该事件时据此给 needs_user 出口的 reason。
  // r43 R2-10⑥：wall 词表扩 'risk' | 'manual'（行 15/16 的生产出口），未知值仍兜底 login-wall
  g.noteLoginWall = ({ tabId, url, wall } = {}) => {
    if (g.lifecycle.disposed || tabId == null) return false;
    g.blockedEvents.push({
      tabIds: new Set([tabId]),
      urls: new Set([normNavUrl(String(url || ''))]),
      keys: new Set(),
      origin: 'probe',
      wall: wall === 'captcha' || wall === 'risk' || wall === 'manual' ? wall : 'login-wall',
      ts: now(),
      closed: false,
    });
    // 新阻断事件命中目标 tab → targetGen 递增（D2④）
    if (g.target && g.target.tabId === tabId) g.bumpTargetGen('blocked-on-target');
    if (g.state === 'normal') g.state = 'blocked';
    return true;
  };

  // 候选权限回填（K2 生产 setter，r43 B01）：接线层在候选登记后、内容探针前做权限检查
  //（红线 / 网站禁止不通过就根本不登记），通过后置 granted——proposeCandidateTarget 只认
  // granted 候选。此前只有 QA 手工直改 cand.permissionState 的路径，生产零调用方（评审 B01）
  g.noteCandidatePermission = (candidateId, granted) => {
    if (g.lifecycle.disposed) return { ok: false, error: 'disposed' };
    const cand = g.candidates.find((c) => c.candidateId === candidateId);
    if (!cand) return { ok: false, error: 'candidate-unknown' };
    cand.permissionState = granted ? 'granted' : 'denied';
    return { ok: true, permissionState: cand.permissionState };
  };

  // r43 R4-01 + S04-02：候选资格单一谓词——胜出筛选与目标提案共同消费，不再两处各写一份
  //（漂移点：提案层此前漏查未闭合阻断，胜出层查；带阻断的较早候选把提案打死成 target-invalid，
  // 较晚合法候选救不回来）。R4-01 增补：唯一归属动作的证据资格是明确未分发 / 未知的候选
  // 不合格（回执分类结论挂账，markReceiptConclusion）——拒绝回执后提案不再返回该候选 tab，
  // 未知回执场景同样拿不到目标提案（评审复现两行）。归属动作查不到按不合格算（保守）
  const candidateQualified = (c) => !c.superseded && !c.ambiguous
    && Array.isArray(c.actionIds) && c.actionIds.length === 1
    && c.permissionState === 'granted'
    && c.probes.some((pr) => pr.verdict === 'verified-success')
    && (() => {
      const owner = g.actions.get(c.actionIds[0]);
      return !!owner && owner.receiptConclusion !== 'not-dispatched' && owner.receiptConclusion !== 'unknown';
    })()
    && !unclosedEvents().some((e) => e.tabIds.has(c.tabId));

  // 多成功候选选取（D2④）：最早验证成功者胜（detectedTs 最小且证据等价），其余 superseded
  //（诊断保留，不删账）。r43 R3-03：胜出先过资格筛选（唯一归属 + 权限已过 + 目标 tab 无
  // 未闭合阻断）——修复前只筛 verified-success，较早的零归属 / 歧义候选会把后续合法候选标
  // superseded，提案层资格过滤后池子清空 → target-invalid
  const resolveCandidateWinner = () => {
    const winners = g.candidates
      .filter(candidateQualified)
      .sort((a, b) => a.detectedTs - b.detectedTs);
    if (winners.length < 2) return winners[0] || null;
    const w = winners[0];
    for (const c of winners.slice(1)) { c.superseded = true; }
    return w;
  };

  // targetGen 递增（调用点：noteSnapshot 主帧换代 / noteLoginWall 阻断命中目标 tab；
  // 目标 tab 变更由 proposeCandidateTarget 新提案时自然携带新代次）
  g.bumpTargetGen = (reason) => {
    g.targetGen += 1;
    if (g.target) g.target.targetGen = g.targetGen;
    return { targetGen: g.targetGen, reason: String(reason || '') };
  };

  // 目标提案（D2④ 条件冻结）：候选合法 + tab 存活 + verified-success + 无优先阻断 + 权限已过。
  // 触发点冻结在 nextToolGate 与 resolveTarget 同点串行（接线在 browser-tools / tool-loop）。
  // r43 S04-02：资格谓词与胜出筛选同源（candidateQualified）——未闭合阻断检查从「选中后
  // 单查」并入池子过滤，带阻断的较早候选不再挡死池内较晚合法候选
  g.proposeCandidateTarget = async ({ taskId, actionId } = {}) => {
    // r43 R2-03（B02）：目标提案要求有效且唯一的归属——只排除 ambiguous 不够，零归属候选
    //（opener 上没有在途动作）同样不是任何已记账动作的结果页，提案会把无关页当成任务目标
    const pool = g.candidates.filter(candidateQualified);
    let cand = null;
    if (actionId) cand = pool.find((c) => c.actionIds.includes(actionId)) || null;
    if (!cand) cand = pool.sort((a, b) => a.detectedTs - b.detectedTs)[0] || null;
    if (!cand || cand.tabId == null) return { ...TARGET_INVALID };
    // tab 存活（deps.getTab 在场才复核；不在场按候选账本存活口径）
    if (getTab) {
      const tab = await getTab(cand.tabId);
      if (!tab || (tab.status && tab.status !== 'complete')) return { ...TARGET_INVALID };
    }
    const t = {
      taskId: String(taskId || ''),
      tabId: cand.tabId,
      targetGen: g.targetGen + 1,
      proposedByActionId: actionId || (cand.actionIds[0] || null),
      validUntilTs: g.windowDeadlineTs != null ? g.windowDeadlineTs : now() + ASSOCIATE_WINDOW_MS,
    };
    g.target = t;
    g.targetGen = t.targetGen;
    return { ...t };
  };

  // 执行前二次解析（D2⑤ 审批期间再校验）：targetGen 不符 → 拒绝本次调用（不改向当前页）
  g.resolveTarget = ({ taskId, targetGen } = {}) => {
    if (!g.target) return { ...TARGET_INVALID };
    if (taskId && g.target.taskId !== taskId) return { ...TARGET_INVALID };
    if (targetGen != null && g.target.targetGen !== targetGen) return { ...TARGET_INVALID };
    return { ...g.target };
  };

  return g;
}

/**
 * 生产收尾组合函数（r43 A；chat-ui 收尾与 verify-nav-ledger-qa 共用，TRD §六「可注入共用」）。
 * 按 stopReason 决定守卫收尾形态：max_steps → pause（账本与额度保留、窗口不终判，「继续」
 * resume 接回）并返回 null——调用方在这之后才保存正文（D1 时序：pause 先于保存正文）；
 * 其余（end / returned / error / cancelled）→ settleAsync 优先（窗口收敛驱动：窗口开着且有
 * 可翻转实例时等满剩余关联窗口 → 窗口内实例终判 → 任务级判定），旧守卫没有 settleAsync 时
 * 退 settle（r42 兼容）。无守卫返回 null。
 * 返回 settle 结果 { terminal, message? } 或 null（error / cancelled 结算为 null，不产生交还文本）。
 */
export async function finishNavTurn(guard, stopReason) {
  if (!guard) return null;
  if (stopReason === 'max_steps') {
    if (typeof guard.pause === 'function') guard.pause();
    return null;
  }
  return typeof guard.settleAsync === 'function' ? guard.settleAsync(stopReason) : guard.settle(stopReason);
}

// ---------- r43 C 包：ref 交付集契约（K3，TRD §3.2 冻结） ----------
// 交付协调器：任务级编号域 + 四接口 + resolveDeliveredRef 唯一解析入口（D3）。
// 纯逻辑、零浏览器依赖，Node 单测直接 import；SW 权威登记（na.delivery.*）与本工厂共用同一份
// 语义——guard 侧实例（LLM 链快速路径，任务内跨轮保留）与 SW 侧实例（权威判定）双持有，
// stage/commit/invalidate 经 na.* 消息镜像，verify 以 SW 为权威。
//
// 冻结口径（nav-contracts.js K3 段）：
//   EntryId = `<taskId>:<batchId>:<snapSeq>:<n>`；snapshotId = `<taskId>:<snapCounter>`
//   （同 snapshotId 重复 stage 幂等拒绝 'dup-stage'）；batchId = 任务内单调递增交付序号
//   （协调器分配，独立于 tool-loop step；续轮不重置）；externalRef = 任务内永不复用整数
//   （页内 omx-<innerN> 不暴露给模型——模型只见外部整数）；commit 只收「已实际发送」条目，
//   未提交的 staging（模型回.error / 轮次异常）discard 作废——同批猜号无路可走。
export function createDeliveryLedger(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const tasks = new Map(); // taskId → { externalSeq, batchSeq, snapSeq, delivered: Map, staging: Map, snapIds: Set, entryById: Map }

  const taskOf = (taskId) => {
    const k = String(taskId ?? '');
    let t = tasks.get(k);
    if (!t) {
      t = { externalSeq: 0, batchSeq: 0, snapSeq: 0, delivered: new Map(), staging: new Map(), snapIds: new Set(), entryById: new Map() };
      tasks.set(k, t);
    }
    return t;
  };

  // 交付协调器分配（TRD：batchId 由交付协调器分配，独立于 tool-loop step；续轮不重置）
  const assignBatch = (taskId) => {
    const t = taskOf(taskId);
    t.batchSeq += 1;
    return t.batchSeq;
  };
  const assignSnapshotId = (taskId) => {
    const t = taskOf(taskId);
    t.snapSeq += 1;
    return `${String(taskId)}:${t.snapSeq}`;
  };

  // stageSnapshot：登记一批未交付条目并分配外部整数。entries = [{tabId, docGen, documentId,
  // snapGen, innerN, token}]（DELIVERED_REF_FIELDS）；返回 {stagingId} 或
  // {ok:false, code:'dup-stage', ...}（同 snapshotId 重复 stage）。
  const stageSnapshot = (taskId, batchId, snapshotId, identity, entries) => {
    const t = taskOf(taskId);
    const sid = String(snapshotId ?? '');
    if (!sid || t.snapIds.has(sid)) return { ok: false, code: 'dup-stage', stagingId: null, message: '同 snapshotId 重复 stage' };
    const list = Array.isArray(entries) ? entries : [];
    const b = Number(batchId);
    const stored = new Map(); // entryId → entry（含 externalRef / entryId / stagedTs）
    for (const e of list) {
      if (!e || typeof e !== 'object') continue;
      // 编号域：调用方带 externalRef/entryId（guard 侧协调器已分配，SW 镜像登记）就沿用——
      // 两边实例共享同一编号域；不带（SW 桥链自 stage）由本实例分配（任务内永不复用）
      t.externalSeq += 1;
      const externalRef = Number.isInteger(e.externalRef) && e.externalRef > 0 ? e.externalRef : t.externalSeq;
      if (externalRef > t.externalSeq) t.externalSeq = externalRef;
      const snapSeq = Number(String(sid).split(':').pop()) || t.snapSeq;
      const entryId = typeof e.entryId === 'string' && e.entryId ? e.entryId : `${String(taskId)}:${b}:${snapSeq}:${e.innerN}`;
      const entry = {
        entryId, externalRef,
        tabId: e.tabId ?? null, docGen: e.docGen ?? null, documentId: e.documentId ?? null,
        snapGen: e.snapGen ?? null, innerN: e.innerN ?? null, token: String(e.token ?? ''),
        stagedTs: now(),
      };
      stored.set(entryId, entry);
    }
    const stagingId = `${sid}#${b}`;
    t.snapIds.add(sid);
    // sentIds：实际发送给模型的条目子集（RESULT_LIMIT 截断边界，snapshot 工具经 markBatchSent
    // 记账）；null = 未标记——commitPending 对未标记批次一条不提交（没发过的号不许进交付集）
    t.staging.set(b, { stagingId, snapshotId: sid, identity: identity && typeof identity === 'object' ? { ...identity } : null, entries: stored, sentIds: null, stagedTs: now() });
    // entries 一并带回（加法）：调用方（SW 桥链）需要 entryId 清单与 token→externalRef 映射
    return { stagingId, entries: stored };
  };

  // commitDelivery：把「已实际发送」条目从 staging 提交进权威交付集。generation = 提交时调用方
  // 所见的代次（{documentId?}——条目 documentId 已不符 → rejected，防跨文档提交）。
  const commitDelivery = (taskId, batchId, deliveredEntryIds, generation) => {
    const t = taskOf(taskId);
    const b = Number(batchId);
    const st = t.staging.get(b);
    if (!st) return { ok: false, code: 'no-staging', committed: 0, rejected: [] };
    const want = deliveredEntryIds instanceof Set ? deliveredEntryIds : new Set(Array.isArray(deliveredEntryIds) ? deliveredEntryIds : []);
    const gen = generation && typeof generation === 'object' ? generation : null;
    const committedIds = [];
    const rejected = [];
    for (const [entryId, e] of st.entries) {
      if (!want.has(entryId)) { rejected.push(entryId); continue; }
      if (gen && gen.documentId != null && e.documentId != null && gen.documentId !== e.documentId) { rejected.push(entryId); continue; }
      t.delivered.set(e.externalRef, e);
      t.entryById.set(entryId, e);
      committedIds.push(entryId);
    }
    t.staging.delete(b);
    // snapshotId 一次性（S01 与冻结口径一致）：commit / discard 都不归还 snapIds——同 snapshotId
    // 重新 stage 恒按 dup-stage 拒绝（重放 / 调用方 bug 不给二次登记；正常链路 assignSnapshotId
    // 每次分配新号，不受影响）
    return { committed: committedIds.length, rejected, committedEntryIds: committedIds };
  };

  // discardStaging：staging 作废（未提交的编号从此 resolve 不到——'not-delivered'）。
  // snapshotId 不归还（S01）：同 snapshotId 重新 stage 恒 dup-stage，作废的批不许借同号重来
  const discardStaging = (taskId, batchId) => {
    const t = taskOf(taskId);
    const b = Number(batchId);
    const st = t.staging.get(b);
    if (!st) return { discarded: 0 };
    t.staging.delete(b);
    return { discarded: st.entries.size };
  };

  // markBatchSent：快照工具在 RESULT_LIMIT 截断边界处记账「实际发送给模型」的条目 id 子集
  // （r43 C：编号只在模型见过的文本里可引用——没发过的条目永远不进交付集，同批猜号无路可走）。
  // 只收本批存在的 entryId；重复调用整体覆盖（最后一次发送状态为准）
  const markBatchSent = (taskId, batchId, sentIds) => {
    const t = taskOf(taskId);
    const b = Number(batchId);
    const st = t.staging.get(b);
    if (!st) return { marked: 0 };
    const want = sentIds instanceof Set ? sentIds : new Set(Array.isArray(sentIds) ? sentIds : []);
    const kept = new Set([...want].filter((id) => st.entries.has(id)));
    st.sentIds = kept;
    return { marked: kept.size };
  };

  // commitPending / discardPending：工具循环提交点与轮次异常清理（LLM 链，TRD 提交时点口径）。
  // commitPending 只提交各批 markBatchSent 标记过的子集（未标记批次一条不提交、槽位照常消费）；
  // mirrored 带回每批新提交的 entryIds，供工具循环向 SW 权威登记镜像（na.delivery.commit）
  const commitPending = (taskId) => {
    const t = taskOf(taskId);
    let committed = 0;
    const mirrored = [];
    for (const b of [...t.staging.keys()]) {
      const st = t.staging.get(b);
      const ids = st.sentIds ? [...st.sentIds] : [];
      const r = commitDelivery(taskId, b, ids, null);
      committed += r.committed || 0;
      if (r.committedEntryIds?.length) mirrored.push({ batchId: b, entryIds: r.committedEntryIds });
    }
    return { committed, mirrored };
  };
  const discardPending = (taskId) => {
    const t = taskOf(taskId);
    let discarded = 0;
    for (const b of [...t.staging.keys()]) discarded += discardStaging(taskId, b).discarded;
    return { discarded };
  };

  // taskEntryCount：任务条目计数（staging + delivered；加法助手，不在 K3 冻结四接口内）——
  // browser-tools 的 naActive 判「na 链是否激活」用：账本零条目 = 旧世界（单测直种快照账 /
  // 任务从未快照过），引用解析失败回落旧接线 omxRef 既有机械，不抢旧拒绝文案
  const taskEntryCount = (taskId) => {
    const t = tasks.get(String(taskId ?? ''));
    if (!t) return 0;
    let n = t.delivered.size;
    for (const st of t.staging.values()) n += st.entries.size;
    return n;
  };

  // invalidateDelivery：换代/取消失效。scope 'task' 清整个任务；'tab' 按 generation.tabId；
  // 'batch' 按 generation.batchId（staging 一并清）。幂等：重复 invalidate 同范围返回 0。
  const invalidateDelivery = (taskId, scope, generation) => {
    const t = taskOf(taskId);
    const gen = generation && typeof generation === 'object' ? generation : {};
    let invalidated = 0;
    if (scope === 'task') {
      invalidated = t.delivered.size;
      t.delivered.clear();
      for (const b of [...t.staging.keys()]) invalidated += discardStaging(taskId, b).discarded;
    } else if (scope === 'tab') {
      for (const [ref, e] of [...t.delivered]) {
        if (gen.tabId != null && e.tabId === gen.tabId) { t.delivered.delete(ref); invalidated += 1; }
      }
      for (const [b, st] of [...t.staging]) {
        if (gen.tabId != null && st.identity && st.identity.tabId === gen.tabId) invalidated += discardStaging(taskId, b).discarded;
      }
    } else if (scope === 'batch') {
      invalidated = discardStaging(taskId, gen.batchId).discarded;
    }
    return { invalidated };
  };

  // resolveDeliveredRef（D3 唯一解析入口）：facts / 审批预览 / meta / do 全消费本函数结果。
  // expectedIdentity {tabId?, documentId?, token?} 逐项复核；失败返回结构化
  // {ok:false, code, reason, message}（reason ∈ NAV_ERROR_REASONS 键）。
  const resolveDeliveredRef = (taskId, externalRef, expectedIdentity) => {
    const t = taskOf(taskId);
    const ref = Number(externalRef);
    const e = Number.isInteger(ref) && ref > 0 ? t.delivered.get(ref) : null;
    if (!e) return { ok: false, code: 'not-delivered', reason: 'ref-unknown', message: '编号不在当前页面或未交付' };
    const exp = expectedIdentity && typeof expectedIdentity === 'object' ? expectedIdentity : null;
    if (exp) {
      if (exp.tabId != null && e.tabId !== exp.tabId) {
        return { ok: false, code: 'stale-generation', reason: 'tab-changed', message: '目标已切换到其他标签页' };
      }
      if (exp.documentId != null && e.documentId != null && e.documentId !== exp.documentId) {
        return { ok: false, code: 'stale-generation', reason: 'doc-changed', message: '页面已跳转，请重新读取' };
      }
      if (exp.token != null && String(exp.token) !== e.token) {
        return { ok: false, code: 'stale-generation', reason: 'elem-replaced', message: '目标元素已被页面替换' };
      }
    }
    return { entryId: e.entryId, externalRef: e.externalRef, tabId: e.tabId, docGen: e.docGen, documentId: e.documentId, snapGen: e.snapGen, innerN: e.innerN, token: e.token };
  };

  return {
    assignBatch, assignSnapshotId, stageSnapshot, commitDelivery, discardStaging,
    markBatchSent, commitPending, discardPending, invalidateDelivery, resolveDeliveredRef,
    taskEntryCount,
    // 诊断/测试面
    deliveredCount: (taskId) => taskOf(taskId).delivered.size,
    stagingCount: (taskId) => taskOf(taskId).staging.size,
  };
}
