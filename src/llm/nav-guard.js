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
  const closeFailure = (key) => { if (key) g.openFailures.delete(String(key)); };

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
  g.noteNavigation = ({ requestedUrl, landedUrl, tabId, navStatus, reachedOutside, expectUrl, expectKey }) => {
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
      g.noteArrival('nav', expectOk, { key: exp.key, evidence: landedUrl, tabId });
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
  g.noteArrival = (kind, postcondOk, { key, evidence, tabId } = {}) => {
    const ok = postcondOk === true;
    if (ok) {
      g.recordAttempt(key, false, tabId);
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
      g.detour.attempts.push({ url: String(evidence || g.candidate || ''), count: g.detour.count, outcome: 'postcond-failed' });
    }
  };

  // 重试账本：≥2 次同键失败 → 超限（markReturned）。PRD：普通失败同动作原样重试 ≤1。
  // step 不回显键内容（B13③：键里可能带 URL / 元素描述原文，交还面不回显）
  g.checkRetry = (key, tabId) => {
    const rec = g.attempts.get(key);
    if (rec && rec.count >= RETRY_LIMIT + 1) {
      g.markReturned({ kind: 'retry', tabId, step: '同一操作已重试超限' });
      return { action: 'block', terminal: true, reason: 'returned', note: NAV_MESSAGES.retryExhausted, message: g.returnMessage() };
    }
    return null;
  };
  g.recordAttempt = (key, failed, tabId) => {
    const rec = g.attempts.get(key) || { count: 0, lastFailed: false };
    if (failed) {
      rec.count += 1;
      rec.lastFailed = true;
      noteFailure(key, tabId); // 按键记未闭环失败：只有同键的成功才解除（tabId 进归属账，B14）
      if (rec.count >= RETRY_LIMIT + 1) {
        g.markReturned({ kind: 'retry', tabId, step: '同一操作已重试超限', suggestedAction: '请检查地址或手动操作' });
      }
    } else {
      rec.count = 0;
      rec.lastFailed = false;
      closeFailure(key);
    }
    g.attempts.set(key, rec);
  };

  // type_text 重试键（文本经等值标识，键=ID 不落盘不出扩展；等长不同文本不同键）
  g.typeTextKey = ({ desc, text }) => `type_text ${String(desc || '')} ${textIdOf(text)}`;

  // ---------- 待验证动作（后置条件） ----------

  // click_element 用：注入前遮罩基线 >0 才登记（普通点击基线=0 不登记）。
  // 键带 kind（B05）：同一 tab 同一代次上的「遮罩验证」与「提交验证」是两条并行待验证
  //（先点掉弹层再提交表单是同一步里的常见次序），键不带 kind 会互相覆盖丢账
  g.expectOverlay = ({ tabId, baseline, key }) => {
    if (!baseline || !(baseline.maskCount > 0)) return;
    const gen = g.genOf(tabId);
    g.pendingActions.set(`${tabId}:${gen}:overlay`, { kind: 'overlay', tabId, gen, baseline, key, verified: false });
  };
  // type_text submit=true 用：提交前基线 { title, chars, nodes }
  g.expectSubmit = ({ tabId, baseline, key }) => {
    const gen = g.genOf(tabId);
    g.pendingActions.set(`${tabId}:${gen}:submit`, { kind: 'submit', tabId, gen, baseline, key, verified: false });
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
  // verify = 待验证动作的探针结果数组 [{ key, kind, ok, evidence? }]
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
        g.pendingActions.delete(`${p.tabId}:${p.gen}:${p.kind}`);
        // 提交验证成功：结算 pending 的未闭环失败（同键解除——提交类成功在此收口；
        // noteArrival ok 统一走 recordAttempt(false)，这里不再重复记，B12）
        g.noteArrival(p.kind, true, { key: p.key, evidence: v.evidence || '', tabId: p.tabId });
      } else if (v) {
        // 提交验证失败写重试账本 + 尝试明细进 tried_paths（B13③）
        g.pendingActions.delete(`${p.tabId}:${p.gen}:${p.kind}`);
        if (p.key) g.recordAttempt(p.key, true, p.tabId);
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
      for (const p of g.pendingActions.values()) if (p.key) g.recordAttempt(p.key, true, p.tabId);
      g.markReturned({ kind: 'nav-block', step: '操作结果未得到确认', tabId: inferReturnedTab() });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    if (g.openFailures.size > 0 || g.pendingNavConfirms.length > 0) {
      g.markReturned({ kind: 'nav-block', step: '存在未完成的导航或未确认的操作结果', tabId: inferReturnedTab() });
      return { terminal: 'returned', message: g.returnMessage() };
    }
    return { terminal: 'completed' };
  };

  return g;
}
