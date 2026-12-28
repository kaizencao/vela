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

import { NAV_DETOUR_LIMIT, RETRY_LIMIT, NAV_MESSAGES, RETURN_SCHEMA_KEYS } from './nav-contracts.js';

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
    blockedEvents: [], // [{ tabIds: Set, urls: Set, origin: 'signal-a'|'signal-b', ts, closed }]
    pendingNavConfirms: [], // [{ requestedUrl, preNavUrl, tabId, gen, ts }] 导航 timeout 一律待确认
    detour: { count: 0, attempts: [] }, // attempts: [{ url, count, outcome }]
    attempts: new Map(), // 键 → { count, lastFailed }
    pendingActions: new Map(), // `${tabId}:${gen}` → { kind: 'overlay'|'submit', baseline, key }
    snapshotState: new Map(), // tabId → { docId, gen, refIdentity: Map }
    lastObserved: new Map(), // tabId → 最近观察 URL（五字段 current_url 与信号 B 定位用）
    openFailed: 0, // 未闭环失败数（失败后无成功结算）
    navExpect: null, // { tabId, url } 最近一次 planNav 的到达态期望
    candidate: null, // 阻断态换路候选（未计数；commitDetour 时落账）
    returnedInfo: null, // markReturned 的触发描述（五字段生成输入）
    textIds: new Map(), // type_text 文本等值标识：文本 → 内部 ID（键不落盘不出扩展，等长不同文本不同键）
  };

  // ---------- 内部小工具 ----------

  const textIdOf = (text) => {
    const s = String(text ?? '');
    if (!g.textIds.has(s)) g.textIds.set(s, `t${g.textIds.size + 1}`);
    return g.textIds.get(s);
  };

  const unclosedEvents = () => g.blockedEvents.filter((e) => !e.closed);

  const hasCandidates = () => g.detour.count < NAV_DETOUR_LIMIT;

  const noteFailure = () => { g.openFailed += 1; };
  const closeFailure = () => { g.openFailed = 0; };

  // ---------- 观察与导航回写 ----------

  // open_tab 全路径回写：触发事件的三元组增广；reachedOutside → enterBlocked('signal-a')。
  // 返回 { postcondOk }（navStatus 非 completed 时为 null）——接线层必须把它并进重试账本的
  // failed 位，否则同事件的「成功」回写会把刚记的未闭环失败洗掉（重定向改路径的保守交还永不触发）
  g.noteNavigation = ({ requestedUrl, landedUrl, tabId, navStatus, reachedOutside }) => {
    const req = normNavUrl(requestedUrl);
    if (tabId != null) g.lastObserved.set(tabId, String(landedUrl || ''));
    // 到达态后置条件：navStatus completed 前置 + origin+路径前缀匹配
    const expectOk = navStatus === 'completed' && (!g.navExpect || pathPrefixMatch(g.navExpect.url, landedUrl));
    if (g.navExpect && navStatus === 'completed') {
      if (expectOk) g.noteArrival('nav', true, landedUrl);
      else g.noteArrival('nav', false, landedUrl);
      g.navExpect = null;
    } else if (navStatus === 'completed') {
      closeFailure();
    }
    if (reachedOutside) {
      // 信号 A：新阻断事件（三元组=该 tab + 请求/落地两 URL），两 URL 进永久禁试
      g.blockedUrls.add(req);
      if (landedUrl) g.blockedUrls.add(normNavUrl(landedUrl));
      g.blockedEvents.push({
        tabIds: new Set([tabId]),
        urls: new Set([req, normNavUrl(landedUrl)].filter(Boolean)),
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

  // 读类 / click 成功回写最近观察；存在待确认时先复核落地（异步）
  g.noteObservation = async ({ tabId, url }) => {
    if (tabId != null && url) g.lastObserved.set(tabId, String(url));
    const pending = g.pendingNavConfirms.find((r) => r.tabId === tabId);
    if (pending && getTab) {
      const t = await getTab(tabId).catch(() => null);
      if (t && t.status !== 'loading') {
        // 可确认：按当前 URL 结算（跨主域补触发信号 A）
        g.confirmPendingNav(tabId);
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

  // facts 注入前复核：loading → 拒绝；可确认 → 主域比较 + guard 更新 → 清记录放行
  g.confirmPendingNav = async (tabId) => {
    const at = g.pendingNavConfirms.findIndex((r) => r.tabId === tabId);
    if (at < 0) return { ok: true };
    const rec = g.pendingNavConfirms[at];
    if (!getTab) {
      // 读不到标签页（无注入依赖）：保守当还在跳，拒绝但不移除记录
      return { ok: false, reason: NAV_MESSAGES.navigating };
    }
    const t = await getTab(tabId).catch(() => null);
    if (!t) {
      // 标签页已关：记录清掉，放行（后续工具会因页面读不到而自然失败）
      g.pendingNavConfirms.splice(at, 1);
      return { ok: true, settled: 'failed' };
    }
    if (t.status === 'loading') return { ok: false, reason: NAV_MESSAGES.navigating };
    g.pendingNavConfirms.splice(at, 1);
    const outside = crossMainDomain(rec.requestedUrl, t.url);
    g.noteNavigation({ requestedUrl: rec.requestedUrl, landedUrl: t.url, tabId, navStatus: 'completed', reachedOutside: outside });
    if (outside) return { ok: false, reason: NAV_MESSAGES.reachedOutside };
    return { ok: true, landedUrl: t.url };
  };

  // ---------- 信号 ----------

  // 信号 A 的进入口在 noteNavigation(reachedOutside)；这里是信号 B（manual_step_required）
  g.signalB = (tabId) => {
    if (g.state === 'returned') return;
    // 已阻断：同范围幂等（合并不重置）
    if (g.state === 'blocked') {
      const ev = unclosedEvents().find((e) => tabId == null || e.tabIds.has(tabId));
      if (ev) return { message: NAV_MESSAGES.signalBAcked };
      // 别的 tab 的阻断：新事件并存
    }
    if (!hasCandidates()) {
      g.markReturned({ kind: 'signal-b', tabId, step: '页面要求人工步骤，且没有可用的换路路径' });
      return { message: NAV_MESSAGES.returned };
    }
    // 阻断态（新事件=该 tab 触发三元组+观察）
    const urls = new Set();
    const obs = tabId != null ? g.lastObserved.get(tabId) : '';
    if (obs) urls.add(normNavUrl(obs));
    g.blockedEvents.push({ tabIds: new Set([tabId]), urls, origin: 'signal-b', ts: now(), closed: false });
    g.state = 'blocked';
    g.candidate = null;
    return { message: NAV_MESSAGES.signalBAck };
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

  // returned 终局的工具结果：五字段 JSON（机器生成）
  g.returnMessage = () => {
    const info = g.returnedInfo || {};
    const step = info.step || '任务停止';
    const expected = info.expectedVsActual || '未到达预期状态';
    const tried = Array.isArray(g.detour.attempts) ? g.detour.attempts : [];
    const tabId = info.tabId;
    const currentUrl = (tabId != null && g.lastObserved.get(tabId)) || (g.lastObserved.size ? [...g.lastObserved.values()].at(-1) : '') || '';
    const suggested = info.suggestedAction || '请在页面上完成所需的人工步骤后继续';
    const out = {};
    for (const k of RETURN_SCHEMA_KEYS) out[k] = '';
    out.step = step;
    out.expected_vs_actual = expected;
    out.tried_paths = tried;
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
      return { action: 'block', reason: 'nav-blocked-url', note: NAV_MESSAGES.reachedOutside, message: NAV_MESSAGES.blockedScope };
    }

    // timeout 待确认：facts 注入前先复核落地（loading → 拒绝；跨主域 → 结算成信号 A）
    if (tabId != null && g.pendingNavConfirms.some((r) => r.tabId === tabId)) {
      const c = await g.confirmPendingNav(tabId);
      if (!c.ok) {
        return { action: 'block', reason: c.reason === NAV_MESSAGES.reachedOutside ? 'nav-reached-outside' : 'navigating', note: c.reason, message: c.reason };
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
        return { action: 'block', reason: 'nav-blocked-scope', note: NAV_MESSAGES.reachedOutside, message: NAV_MESSAGES.blockedScope };
      }
    }

    // 提交结果尚未确认：无有效新快照前拒绝重试（snapshot_interactive 豁免——解除 pending 的快照不受此拒）
    if (tabId != null && name !== 'snapshot_interactive') {
      for (const [, p] of g.pendingActions) {
        if (p.kind === 'submit' && p.tabId === tabId && !p.verified) {
          return { action: 'block', reason: 'resnapshot-first', note: NAV_MESSAGES.resnapshotFirst, message: NAV_MESSAGES.resnapshotFirst };
        }
      }
    }

    // 同地址重复导航的重试上限（URL 工具；键=工具名+规范化 URL）
    if (URL_TOOLS.has(name) && url) {
      const rej = g.checkRetry(urlRetryKey(name, a));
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
    if (g.detour.count >= NAV_DETOUR_LIMIT) {
      g.markReturned({ kind: 'detour-limit', tabId, step: '换路次数用尽' });
      return { action: 'block', terminal: true, reason: 'returned', note: NAV_MESSAGES.returned, message: g.returnMessage() };
    }
    // 记换路候选（阻断态）与到达态期望（正常 + 换路共用）
    g.candidate = g.state === 'blocked' ? u : g.candidate;
    g.navExpect = { tabId: tabId != null ? tabId : null, url: u };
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
    }
  };

  // 到达态判定回写：postcondOk 缺省=false 保守
  g.noteArrival = (kind, postcondOk, evidence) => {
    const ok = postcondOk === true;
    if (ok) {
      closeFailure();
      // 成功换路：触发事件 closed + 回正常态（blockedUrls、detour.count 保留）
      if (g.state === 'blocked') {
        for (const e of unclosedEvents()) {
          if (g.candidate && e.urls.has(g.candidate)) {
            e.closed = true;
            break;
          }
        }
        // 没有 URL 匹配的候选（如信号 B 的阻断被真实路径解除）：把该 tab 的未闭合事件一并闭合
        g.blockedEvents.forEach((e) => { if (!e.closed) e.closed = true; });
        g.state = 'normal';
        g.candidate = null;
      }
    } else {
      noteFailure();
      g.detour.attempts.push({ url: String(evidence || g.candidate || ''), count: g.detour.count, outcome: 'postcond-failed' });
    }
  };

  // 重试账本：≥2 次同键失败 → 超限（markReturned）。PRD：普通失败同动作原样重试 ≤1
  g.checkRetry = (key) => {
    const rec = g.attempts.get(key);
    if (rec && rec.count >= RETRY_LIMIT + 1) {
      g.markReturned({ kind: 'retry', step: `同一操作已重试超限（${key}）` });
      return { action: 'block', terminal: true, reason: 'returned', note: NAV_MESSAGES.retryExhausted, message: g.returnMessage() };
    }
    return null;
  };
  g.recordAttempt = (key, failed) => {
    const rec = g.attempts.get(key) || { count: 0, lastFailed: false };
    if (failed) {
      rec.count += 1;
      rec.lastFailed = true;
      noteFailure();
      if (rec.count >= RETRY_LIMIT + 1) {
        g.markReturned({ kind: 'retry', step: `同一操作已重试超限（${key}）`, suggestedAction: '请检查地址或手动操作' });
      }
    } else {
      rec.count = 0;
      rec.lastFailed = false;
      closeFailure();
    }
    g.attempts.set(key, rec);
  };

  // type_text 重试键（文本经等值标识，键=ID 不落盘不出扩展；等长不同文本不同键）
  g.typeTextKey = ({ desc, text }) => `type_text ${String(desc || '')} ${textIdOf(text)}`;

  // ---------- 待验证动作（后置条件） ----------

  // click_element 用：注入前遮罩基线 >0 才登记（普通点击基线=0 不登记）
  g.expectOverlay = ({ tabId, baseline, key }) => {
    if (!baseline || !(baseline.maskCount > 0)) return;
    const gen = g.genOf(tabId);
    g.pendingActions.set(`${tabId}:${gen}`, { kind: 'overlay', tabId, gen, baseline, key, verified: false });
  };
  // type_text submit=true 用：提交前基线 { title, chars, nodes }
  g.expectSubmit = ({ tabId, baseline, key }) => {
    const gen = g.genOf(tabId);
    g.pendingActions.set(`${tabId}:${gen}`, { kind: 'submit', tabId, gen, baseline, key, verified: false });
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
  // verify = 待验证动作的探针结果数组 [{ key, kind, ok }]
  g.noteSnapshot = ({ tabId, docId, refIdentity, verify }) => {
    const prev = g.snapshotState.get(tabId);
    const gen = (prev ? prev.gen : 0) + 1;
    g.snapshotState.set(tabId, { docId, gen, refIdentity: refIdentity instanceof Map ? refIdentity : new Map() });
    // 后置条件判定（按 tab 匹配的未解除 pending）
    const pend = g.pendingFor(tabId);
    for (const p of pend) {
      const v = (verify || []).find((x) => x && x.key === p.key);
      if (v && v.ok === true) {
        p.verified = true;
        g.pendingActions.delete(`${p.tabId}:${p.gen}`);
        g.noteArrival(p.kind, true, v.evidence || '');
      } else if (v) {
        // 提交验证失败写重试账本
        g.pendingActions.delete(`${p.tabId}:${p.gen}`);
        if (p.key) g.recordAttempt(p.key, true);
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
   * { terminal:'completed' } = 正常收尾；{ terminal:'returned', message } = 渲染并持久化交还结果
   */
  g.settle = (stopReason) => {
    if (stopReason !== 'end') return null; // cancelled / error / max_steps：guard 随实例消亡
    if (g.state === 'returned') return { terminal: 'returned', message: g.returnMessage() };
    if (g.state === 'blocked') {
      g.markReturned({ kind: 'nav-block', step: '任务在阻断状态下收尾' });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    // 正常态收尾：有未解除的待验证动作 / 未闭环失败 / 待确认导航 → 交还
    const hasPending = [...g.pendingActions.values()].some((p) => !p.verified);
    if (hasPending) {
      // pending 结算为未验证失败
      for (const p of g.pendingActions.values()) if (p.key) g.recordAttempt(p.key, true);
      g.markReturned({ kind: 'nav-block', step: '操作结果未得到确认' });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    if (g.openFailed > 0 || g.pendingNavConfirms.length > 0) {
      g.markReturned({ kind: 'nav-block', step: '存在未完成的导航或未确认的操作结果' });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    return { terminal: 'completed' };
  };

  return g;
}
