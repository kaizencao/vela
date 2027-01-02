// 共享聊天视图：侧边栏面板和独立聊天页共用。
// 职责：会话列表（侧栏+过滤）、消息渲染（气泡/来源 chip/Markdown）、流式接收与节流持久化、
// 页面功能（总结/翻译）接线、pendingTask 消费。DOM 骨架由 shell.js 提供。

import { renderMarkdown } from './markdown.js';
import { streamChat, loadSettings, saveSettings } from '../llm/store.js';
import {
  loadConversations, saveConversations as storeSaveConversations, newConversation,
  newUserItem, newAssistantItem, updateConversation as storeUpdateConversation, deleteConversation, makeTitle,
} from '../storage/conversations.js';
import {
  createUnsavedMarks, getStorageUsage, isCapacityWarn,
  SAVED_TOAST, UNSAVED_SETTINGS_FAIL_TOAST,
  RETRY_INTERVAL_MS, RETRY_DEBOUNCE_MS,
  capacityHintText, CAPACITY_FULL_HINT_TEXT,
} from '../storage/capacity.js';
import { buildShell, showToast, ICONS } from './shell.js';
import { summarizeCurrentTab, translateCurrentTab, cancelTranslate, readSeriesFirstPage } from '../page/page-actions.js';
import { buildSeriesPagePrompt, buildSeriesDigestPrompt, buildPdfSummaryPrompt, buildPdfTranslatePrompt, buildPdfAgentPrompt } from '../llm/tasks.js';
import { SERIES_MAX_PAGES, SERIES_DELAY_MS, normalizeUrl, pickNextLink, fetchSeriesPage } from '../read/series.js';
import { fetchPdfDocument, pdfNameFromUrl, PDF_QA_MAX_FILES, PDF_QA_MAX_TOTAL_BYTES } from '../page/pdf-doc.js';
import { getAgentClient } from '../agent/client.js';
import { buildAgentPrompt, buildConversationMarkdown, knowledgeLocalDirs } from '../agent/compose.js';
import { createTurnState, applyEvent, markRendered, turnStateToMeta, stateFromMeta } from '../agent/render.js';
import { runToolLoop, repairToolTrail } from '../llm/tool-loop.js';
import { BROWSER_TOOLS, TOOLS_SYSTEM_PROMPT, buildDisplayArgs, resolveTarget, setNavHostProvider } from '../llm/browser-tools.js';
import { createPermGate } from '../perm/runtime.js';
import { createNavGuard, finishNavTurn } from '../llm/nav-guard.js';
import { NAV_MESSAGES, PERM_RECOVERY_UNSUPPORTED } from '../llm/nav-contracts.js';
import {
  BYPASS_PREFIX, bypassKey, isBypassKey, effectivePermMode, normalizeDefaultMode, normalizeBypassEngine, engineKind,
  bypassConfirmLines, bypassEnabledToast, bypassOffToast, BYPASS_CONFIRM_TITLE, BYPASS_ERROR_TOAST, BYPASS_OFF_ERROR_TOAST,
} from '../perm/perm-mode.js';
import { getSiteState, touchSiteRule, loadSiteRules, setSiteRule, removeSiteRule, onSiteRulesChanged } from '../perm/site-rules.js';
import { createOccupancyWatch, OCCUPANCY_TOAST_BLOCKED, OCCUPANCY_TOAST_TASK } from '../storage/occupancy.js';
import { siteKey } from '../perm/decide.js';
import { shouldShowSite, shouldShowSiteAllow, settingsSiteHash, toastSiteStored, toastSiteFull, toastSiteSaveFailed, siteAllowNote } from './perm-card-logic.js';
import { plainDetailEl, redlineCardEl } from './perm-card.js';
import { createCommandPalette, nextOptionValue } from './command-palette.js';
import { buildQuoteBlock, clipChipText } from './selection-ref.js';
import { createTurnScheduler } from './turn-scheduler.js';
import {
  createPermRespondTable, canSendResponse, isValidRecoveryResponse,
  recoveryResponseIsStale, recoveryApplyEvents,
} from './perm-recovery-ui.js';
import { compressShot, withoutStaleShots, shotFileName, fileToBase64Data, dataUrlToFile } from './screenshot-qa.js';
import { createFsTools, discoverSkills, fsSystemPrompt } from '../llm/fs-tools.js';
import { putHandle, putSnapshot, deleteHandle, loadRoots, ensurePermission } from '../kb/store.js';
import { readFileHandle, LIMITS, fmtSize } from '../kb/files.js';
import { syncRootsToWorkspace } from '../kb/sync.js';
import { loadBridgeRoots } from '../kb/bridge-fs.js';
import { installCtxGuard } from '../util/ctx-guard.js';

const ENGINE_LABELS = { agent: 'Agent', llm: 'LLM 问答', 'llm-tools': 'LLM 任务' };

const PERSIST_THROTTLE_MS = 500;
const AGENTS_CACHE_MS = 30000;
const AGENT_NAMES = { 'claude-code': 'Claude Code', codex: 'Codex CLI' };
// 流式正文的 Markdown 重渲染节流：每帧全量重解析是 O(n²)，长回答后期会卡
const BODY_RENDER_MS = 250;

// 步骤/轮耗时展示：<60s 显示「12s」，更长显示「1m03s」
function formatDur(ms) {
  if (ms == null || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

function svgIcon(name, size = 14) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = ICONS[name];
  return svg;
}

// 上传相对路径清洗（扩展侧第一道，bridge sanitizeRelPath 第二道）：
// 保留 / 作段分隔，段内 Windows 非法字符与控制字符替换 _，段尾点/空格剥掉
function sanitizeName(name) {
  return String(name || '')
    .replace(/\\/g, '/')
    .replace(/[:*?"<>|\u0000-\u001f]/g, '_')
    .split('/')
    .map((seg) => seg.replace(/[. ]+$/, '') || '_')
    .join('/');
}

export async function createChatView() {
  // 扩展被重新加载 / 更新后，页面里还开着的旧聊天卡 / 面板：嵌在网页里的聊天卡自动重载成新版，
  // 顶层页面只提示（重载会丢掉未发送的输入）
  installCtxGuard(() => {
    if (window.parent !== window) {
      let again = false;
      try { again = Date.now() - Number(sessionStorage.getItem('om-ctx-reload') || 0) < 15000; sessionStorage.setItem('om-ctx-reload', String(Date.now())); } catch { /* 存储不可用时直接重载一次 */ }
      if (!again) { location.reload(); return; } // 15 秒内已重载过一次仍失效：不循环，转为提示
    }
    const t = document.getElementById('om-toast');
    if (t) { t.textContent = '扩展已更新或重新加载：请刷新本页面后继续使用'; t.className = 'om-toast om-toast--error om-toast--show'; }
  });
  const variant = location.pathname.includes('chatpage') ? 'wide' : 'panel';
  const R = buildShell({ variant });

  // 知识库按钮数量角标（syncEngineUi 维护）
  const kbBadge = document.createElement('span');
  kbBadge.className = 'om-kb-badge';
  kbBadge.hidden = true;
  R.kbBtn.appendChild(kbBadge);

  // ---- 写满不丢内容（第十九轮，TRD §4.6 / GB-1）：状态先行。标记实例 / 重试定时器 /
  // 容量提示的闭包变量要在任何回调可能触达前就位（函数体在下方「容量与自动重试」块，
  // 声明提升到这里可见）。onChange：标记增删 → 界面（横幅 / 容量提示）与 30 秒兜底
  // 重试定时器跟着启停。conversations / currentId 先声明再赋值：keepUnsavedConvs 在
  // 下面的初始化表达式里就要读内存列表（TDZ）----
  let conversations = [];
  let currentId = '';
  let capRatio = 0;          // 最近一次读到的用量占比（0-1；读不到保持旧值）
  let capHintClosed = false; // 80% 提示的 ×：本次页面会话不再因 80% 出现（写满时仍强制显示）
  let retryTimer = 0;        // 30 秒兜底重试（存在未保存会话期间才跑）
  let retryDebounce = 0;     // storage.onChanged 触发的 200ms 防抖
  const unsaved = createUnsavedMarks({
    onChange: (id, present) => {
      if (present) ensureRetryTimer(); else stopRetryTimerIfIdle();
      if (id === currentId) syncUnsavedUi();
    },
  });
  await unsaved.refresh(); // 初读 session 镜像：重载前 / 别的视图标的会话先回到内存（下面的并回要用）
  conversations = keepUnsavedConvs(await loadConversations());
  // 初始会话（聊天卡按宿主页绑定）：?conv=<id>（本标签页手动选择记忆）优先；其次 ?page=
  // 匹配该页自己的会话（pageKey 字段优先，老会话按 pageCtx.url 推导认领——零迁移）。
  // 都没有时不再回退「全局最近活跃」——那会把 A 页的会话串到 B 页的卡里；改为标记
  // cardNew，在文件尾的初始会话块创建绑本页的会话（那里 newConv 依赖的模块常量才就绪，
  // 此处直接建会 ReferenceError）。顶层视图（侧边栏 / 聊天页）与缺 ?page 的卡
  // （旧版缓存 widget 开的）保持旧回退。pt 是 widget 顺带传来的页面标题，用作新会话标题
  let cardNew = null; // { pageKey, title }：卡按页新建会话的参数（初始会话块消费）
  let cardAdopt = null; // 卡续用的无页绑定会话 id：宿主页上下文回来后补挂上下文并绑页（settleAdopted 消费）
  const isCard = window.parent !== window;
  const cardParams = isCard ? new URLSearchParams(location.search) : null;
  // r42 导航宿主形态（TRD §3.4 宿主矩阵）：浮窗（卡 iframe）本 tab 导航会被宿主导航销毁——
  // open_tab target:'current' 在 'card' 宿主下由执行端拒绝（panelBound，owner 2026-12-28 裁决①）
  setNavHostProvider(() => (isCard ? 'card' : variant === 'wide' ? 'standalone' : 'sidepanel'));
  const wantedConv = cardParams?.get('conv') || '';
  const cardPageKey = cardParams?.get('page') ? pageKey(cardParams.get('page')) : '';
  if (wantedConv) {
    // 页绑定约束记忆：记忆会话属于别的页时不恢复（?conv 走 sessionStorage 跨导航存活，
    // 无条件优先会让 A 页的会话跟到 B 页——正是页绑定要拦的串会话；随后 reconcileHostCtx
    // 还会按绑定把它拽走换新建，卡闪空）。记忆只在本页内生效（同页多会话续聊），或会话无绑定
    const w = conversations.find((c) => c.id === wantedConv);
    if (w && (!cardPageKey || !w.pageKey || pageKey(w.pageKey) === cardPageKey)) currentId = w.id;
  }
  if (!currentId && cardPageKey) currentId = conversations.find((c) => pageKey(c.pageKey) === cardPageKey
    || (c.pageCtx && pageKey(c.pageCtx.url) === cardPageKey))?.id ?? '';
  if (!currentId && cardPageKey) {
    // 本页还没有自己的会话：先看全局最近活跃的那个能不能续——它没绑任何页（在独立聊天页 /
    // 原生侧边栏里聊的，还没在任何网页的卡里出现过）且已有消息，就在卡里续聊。图标落在开不了
    // 页内卡的页面（新标签页 / chrome:// 等）时开的是独立聊天页，在那边聊到一半回到网页上
    // 点胶囊，不该另起一个空会话——两个入口看着像互不相干的两个聊天框。只认「最近活跃」
    // 这一个（更早的旧会话不翻出来）；绑了别的页的不认（页绑定要拦的串会话）；
    // 空会话不认（照旧按页新建）
    const latest = conversations.slice().sort((a, b) => lastActive(b) - lastActive(a))[0];
    if (latest && latest.items?.length && !pageKey(latest.pageKey) && !(latest.pageCtx && pageKey(latest.pageCtx.url))) {
      currentId = latest.id;
      cardAdopt = latest.id;
    }
  }
  if (!currentId && cardPageKey) cardNew = { pageKey: cardPageKey, title: (cardParams.get('pt') || '').trim() || '新对话' };
  if (!currentId && !cardNew) currentId = conversations.slice().sort((a, b) => lastActive(b) - lastActive(a))[0]?.id ?? '';
  let streaming = null; // {kind:'llm', abort, flushNow, persistStopped} | {kind:'agent', sessionId}
  // 任务状态上报宿主页浮窗：卡收起（隐藏）后任务照跑，浮窗球/胶囊亮角标提醒「在跑 / 干完了」。
  // 只在卡形态（iframe 里有 parent）发，侧边栏 / 聊天页没有浮窗可挂
  const notifyHostTask = (state) => {
    try { if (window.parent !== window) parent.postMessage({ type: 'om:card-task', state }, '*'); } catch { /* 跨源受限时忽略 */ }
  };
  // agent 轮运行中用户仍可发消息：入队（userItem 已落盘，关页不丢），本轮结束自动逐条发出
  const agentQueue = [];
  let translating = false;
  let exporting = false; // LLM 引擎一次性总结导出进行中（agent 引擎直接写盘，瞬时完成）
  let providersEmpty = false;

  // 网站规则 → 步骤行按钮（「撤销」/「解除禁止」）：site → mode 对照表。null = 还没读到（不放按钮，
  // 宁缺勿错）。启动时读一次；存储里的规则一变（包括本页自己写的）经订阅重读替换。读失败保持旧值
  let siteRuleModes = null;
  let refreshingSiteRules = false;
  let siteRulesRefreshQueued = false;
  async function refreshSiteRuleModes() {
    // 读的过程中又来一次通知：直接丢的话，正在进行的这次读可能发起于改动之前、带回旧值，
    // 步骤行按钮要等下一次规则变化才对得上——记个标记，这次读完立刻再读一次
    if (refreshingSiteRules) { siteRulesRefreshQueued = true; return; }
    refreshingSiteRules = true;
    try {
      do {
        siteRulesRefreshQueued = false;
        const rules = await loadSiteRules();
        const modes = {};
        for (const [site, rule] of Object.entries(rules)) {
          if (rule && (rule.mode === 'allow' || rule.mode === 'block')) modes[site] = rule.mode;
        }
        const changed = JSON.stringify(modes) !== JSON.stringify(siteRuleModes);
        siteRuleModes = modes;
        // 空闲才立刻重画；流式期间不整列重画（会打断滚动位置），等这轮收尾的 renderMessages
        //（任务模式里步骤区随 flush 也会用上新值）自然带上
        if (changed && !streaming) renderMessages();
      } while (siteRulesRefreshQueued);
    } catch {
      /* 读不出来保持旧值；没读过就一直不放按钮 */
    } finally {
      refreshingSiteRules = false;
    }
  }

  // ---- agent 引擎：bridge 客户端（每页单例） + 当前 turn + 探测缓存 ----
  let agentTurn = null; // {sessionId, state, answer, conv, done, lastSeq, liveEl, interrupt}
  let agentStopPending = false; // agent 轮启动窗口（streaming 已置、agentTurn 未建）收到过停止；
  // runAgentTurn 建好 agentTurn 后就地按「已停止」收场，新轮开始时清掉防残留
  let agentLastEventAt = 0; // 最近一帧 agent 事件（含流式增量）的到达时刻，卡死提示用它
  let turnLossTimer = 0; // 断线宽限定时器：超时未重连则本地收尾当前 agent 轮
  let agentsCache = [];
  let agentsCacheAt = 0;
  const agentClient = getAgentClient({
    onEvent: handleAgentEvent,
    onStatus: handleAgentStatus,
  });

  // ---- 保存包装（第十九轮，TRD §4.6 / GB-1 写满时不丢内容）：全文的保存调用都走这两个
  // 本地包装（与 storage 层导入同名遮蔽，调用点一行不用改）。失败接住：标「未保存」→
  // 返回 null / 空结果，绝不把抛错漏给调用方——发送 / 流式 / 补丁流程照常走完，消息留在
  // 界面，内存真值完整；成功交由差量写 saveConversations 清标记（见下）----
  async function saveConversations(list) {
    try {
      const r = await storeSaveConversations(list);
      // 逐条隔离的失败也在结构化返回里（failedIds）：不抛错但没写上——照标。发送的第一笔
      // 提问落盘走的就是这条路（差量 set 失败返回 failedIds）；不标的话后续 persist 的
      // read-modify-write 全在陈旧存储副本上做，可能永远撞不上配额，横幅就永远不出现
      for (const id of r?.failedIds || []) unsaved.mark(id);
      const newly = (r?.savedIds || []).filter((id) => unsaved.has(id));
      for (const id of newly) unsaved.clear(id);
      if (newly.length) showToast(R.toast, SAVED_TOAST);
      return r;
    } catch {
      // 逐条隔离后只剩整层失败（getIndex 读存储都失败）：变更过的会话整批标上——
      // 无从知道具体哪条失败，宁多勿漏；重试的差量写自然收敛
      for (const c of Array.isArray(list) ? list : []) {
        if (c && typeof c === 'object' && typeof c.id === 'string' && c.id) unsaved.mark(c.id);
      }
      return { savedIds: [], failedIds: [] };
    }
  }
  async function updateConversation(convId, fn) {
    try {
      const saved = await storeUpdateConversation(convId, fn);
      return saved || null;
    } catch {
      unsaved.mark(convId); // 写满 / 损坏：标上，等自动重试；绝不打断调用方（writeChain 不再被毒死）
      return null;
    }
  }

  // 存储快照替换内存前的并回（TRD §4.6）：带「未保存」标记的会话，存储里的快照必然落后
  //（失败 = 没写进去），整表替换会把没存上的内容从内存里洗掉——本轮收尾重载 / 多视图同步 /
  // 停止轮重载都走这里。fresh 里有的用内存版原位替换（内存 ≥ 存储：失败意味着没写入），
  // fresh 缺的按内存原位并回（插在内存里它前面第一个仍在 fresh 的会话之后）。
  // 删除例外：记录键被删时标记已先清（见本地 storage.onChanged），不会把删掉的并回来
  function keepUnsavedConvs(fresh) {
    const marked = conversations.filter((c) => unsaved.has(c.id));
    if (!marked.length) return fresh;
    const out = fresh.slice();
    for (const conv of marked) {
      const k = out.findIndex((f) => f.id === conv.id);
      if (k >= 0) { out[k] = conv; continue; }
      let at = 0;
      const from = conversations.indexOf(conv);
      for (let i = from - 1; i >= 0; i--) {
        const j = out.findIndex((f) => f.id === conversations[i].id);
        if (j >= 0) { at = j + 1; break; }
      }
      out.splice(at, 0, conv);
    }
    return out;
  }

  // 会话字段小改：内存与存储同改，并把存储侧刷新的 updatedAt 同步回内存。
  // 只写存储会让多视图同步（storage.onChanged 200ms 防抖、内容比对）判定为外部改动而
  // 整表重载内存——若恰逢一次发送正在进行，进行中的会话对象被换掉，刚发的消息随即丢失。
  // patchPending 期间多视图同步不让位（见 storage.onChanged），否则同步读到旧存储把 patch 回滚
  let patchPending = 0;
  async function patchConversation(conv, fn) {
    fn(conv);
    patchPending += 1;
    try {
      let saved = await updateConversation(conv.id, fn);
      if (!saved) {
        // 存储里还没有这个会话：init 建初始会话的写盘可能还在途（打开页面立刻改引擎 / 选模型即撞上）。
        // 稍候重试一次；仍未命中（多半已被别处删除）就放弃，交由同步流程以存储为准
        await new Promise((r) => setTimeout(r, 250));
        saved = await updateConversation(conv.id, fn);
      }
      if (saved) conv.updatedAt = saved.updatedAt;
    } finally {
      patchPending -= 1;
    }
  }

  // 对话所在的引擎大类：没配供应商时 LLM 不可选，一律按 agent 处理（和界面一致）
  function convEngineKind(conv) {
    const eng = conv?.engine || 'llm';
    return engineKind(providersEmpty && eng === 'llm' ? 'agent' : eng);
  }
  function currentEngine() {
    return convEngineKind(conversations.find((c) => c.id === currentId));
  }

  // 顶栏引擎下拉的取值：agent | llm（问答）| llm-tools（任务模式，可调用浏览器工具）
  function engineKey(conv) {
    if (!conv) return 'agent';
    const eng = conv.engine || 'llm';
    if (eng !== 'llm' || providersEmpty) return 'agent';
    return conv.llmMode === 'tools' ? 'llm-tools' : 'llm';
  }

  function applyEngineKey(conv, key) {
    if (key === 'agent') {
      conv.engine = 'agent';
      delete conv.llmMode;
    } else {
      conv.engine = 'llm';
      conv.llmMode = key === 'llm-tools' ? 'tools' : 'chat';
    }
  }

  function selectedAgent() {
    return R.agentSelect.value || '';
  }

  // 新会话引擎：设置页 / 顶栏最近一次选择的默认值（未配供应商时 LLM 不可用，落回 agent）
  let defaultEngine = 'agent';
  let toolMaxSteps = 12;
  function newConv(title) {
    const conv = newConversation(title);
    applyEngineKey(conv, providersEmpty && defaultEngine !== 'agent' ? 'agent' : defaultEngine);
    return conv;
  }

  let agentsError = '';

  async function refreshAgents(force = false) {
    if (!force && agentsCache.length && Date.now() - agentsCacheAt < AGENTS_CACHE_MS) return agentsCache;
    const emptyWasVisible = agentEmptyVisible();
    try {
      await agentClient.ensureReady();
      const { agents } = await agentClient.listAgents();
      agentsCache = agents;
      agentsCacheAt = Date.now();
      agentsError = '';
    } catch (e) {
      agentsCache = [];
      agentsCacheAt = 0;
      agentsError = e.message || String(e);
    }
    R.agentSelect.innerHTML = '';
    const authed = agentsCache.filter((a) => a.authed);
    if (!authed.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = agentsCache.length
        ? '没有已登录的 agent'
        : `bridge 未连接：${agentsError}`;
      opt.disabled = true;
      opt.selected = true;
      R.agentSelect.appendChild(opt);
      syncAgentModelOptions(conversations.find((c) => c.id === currentId));
      rerenderOnAgentEmptyFlip(emptyWasVisible);
      return agentsCache;
    }
    for (const a of authed) {
      const opt = document.createElement('option');
      opt.value = a.id;
      opt.textContent = `${a.name}${a.version ? ` · ${a.version}` : ''}`;
      R.agentSelect.appendChild(opt);
    }
    const settings = await loadSettings();
    const preferred = settings.agentBridge.defaultAgentId;
    const prevAgent = R.agentSelect.value;
    if (authed.some((a) => a.id === preferred)) R.agentSelect.value = preferred;
    // 重建选项可能换了所选 agent（程序设值不触发 change）：模型缓存按新 agent 重拉
    if (R.agentSelect.value !== prevAgent) {
      agentModels = null;
      agentModelsAgent = '';
      agentModelsAt = 0;
      refreshAgentModels();
    }
    // 默认项文字依赖探测回传的 CLI 默认模型，缓存刷新后重同步
    syncAgentModelOptions(conversations.find((c) => c.id === currentId));
    rerenderOnAgentEmptyFlip(emptyWasVisible);
    return agentsCache;
  }

  // Agent 引导卡的可见性：引擎为 agent、已至少探测过一次 bridge、且没有可选的已登录 agent。
  // 探测前（agentsCacheAt=0 且无 agentsError）不显示，防启动瞬间闪卡
  function agentEmptyVisible() {
    return currentEngine() === 'agent' && !selectedAgent() && !!(agentsError || agentsCacheAt > 0);
  }

  // 探测结果决定引导卡去留：可见性翻转才重渲染消息区（避免无谓重置滚动位置），
  // 流式 / 准备发送期间不动 DOM，等下一次自然渲染
  function rerenderOnAgentEmptyFlip(wasVisible) {
    if (agentEmptyVisible() !== wasVisible && !streaming && !preparing) renderMessages();
  }

  // 引擎是会话级属性，顶栏不再放切换框（默认本地 Agent 模式）：
  // 这里只按当前引擎同步模型/agent 选择器、输入框下方的权限模式与 agent 模型选择器、知识库按钮状态
  let permDefault = 'default'; // 设置页全局默认；renderModelOptions 时刷新
  let modelDefault = ''; // 设置页默认模型；留空=用 SDK/CLI 默认
  const PERM_LABELS = { default: '每步审批', acceptEdits: '自动接受编辑', bypassPermissions: '自动放行' };

  // ---- 自动放行（第六轮）：不再写进对话记录，「开着」记 chrome.storage.session 的
  // omBypass:<对话 id>，值是用户确认过的引擎大类（'agent' | 'llm'；对话换了大类同一份确认
  // 不跟过去）。bypassMap 是内存缓存（界面显示只看它，同步不闪），启动读一遍、之后靠 session
  // 存储变化事件维护；每轮开始另用 readBypassFresh 现读，以存储为准 ----
  let bypassMap = new Map(); // 对话 id → 确认过的引擎大类（'agent' | 'llm'）
  let bypassConfirmConvId = ''; // 确认框是给哪个对话开的；落定时已不在那个对话上按取消处理
  let bypassConfirmEngine = ''; // 开确认框时的引擎大类；期间换了大类同样按取消收场

  const bypassEngineOf = (convId) => bypassMap.get(convId) || '';

  // 界面（下拉显示值 / 标记 / 提示里的档位）用的生效档位：走唯一算法，看缓存
  function displayPermMode(conv) {
    return effectivePermMode({ bypassEngine: bypassEngineOf(conv?.id), engine: convEngineKind(conv), convMode: conv?.permissionMode, defaultMode: permDefault });
  }

  // 每轮开始现读 session 键：存储为准（别的界面刚关掉、缓存事件还没到的窗口也兜住）。
  // 返回存的大类（'agent' / 'llm'）或 ''（没开 / 值不是有效大类）
  async function readBypassFresh(convId) {
    try {
      const o = await chrome.storage.session.get(bypassKey(convId));
      const kind = normalizeBypassEngine(o?.[bypassKey(convId)]);
      if (kind) bypassMap.set(convId, kind); else bypassMap.delete(convId);
      return kind;
    } catch {
      return bypassEngineOf(convId); // session 存储不可用：退回缓存
    }
  }

  // 写 session 存储（kind = 'agent' / 'llm' 开键；'' 或别的值归一成 '' 按关删键）。
  // 失败返回 false：开失败要退回下拉并提示；关失败界面保持开着（与存储一致），
  // 调用方负责提示（BYPASS_OFF_ERROR_TOAST），下一轮现读以存储为准
  async function writeBypass(convId, kind) {
    const v = normalizeBypassEngine(kind);
    try {
      if (v) await chrome.storage.session.set({ [bypassKey(convId)]: v });
      else await chrome.storage.session.remove(bypassKey(convId));
    } catch {
      return false;
    }
    if (v) bypassMap.set(convId, v); else bypassMap.delete(convId);
    return true;
  }

  // 只刷标记与下拉（不重渲染消息区）：session 存储的旁路事件不值得一次全量重画，
  // 轮运行期间开关自动放行更不能动消息区（挂着的审批卡、agent 的实时区都住在里面）。
  // 常驻标记只跟当前对话生效档位里的自动放行；确认框是给某个对话开的——现在不在那个
  // 对话上（换对话 / 删对话）或引擎大类换了，按取消收场，哪个对话都不开
  function syncBypassUi() {
    const conv = conversations.find((c) => c.id === currentId);
    R.bypassBanner.hidden = displayPermMode(conv) !== 'bypassPermissions';
    R.permSelect.value = displayPermMode(conv);
    if (!R.bypassConfirm.hidden && (bypassConfirmConvId !== currentId || bypassConfirmEngine !== currentEngine())) {
      closeBypassConfirm();
    }
  }

  // ---- 多窗口占用（第十八轮）：session 键 omOccupancy:<对话 id> = {viewId, updatedAt}，
  // 本界面跑任务时每 5 秒心跳；别的界面 15 秒内有心跳 → 本界面对该对话只读（提示条 +
  // 输入区禁用 + 写入口拦截），任务结束 / 关页 / 崩溃后 15 秒过期自动解除。标记不是锁：
  // 只拦别的界面的入口，从不拦标记主人自己的写盘；自己是主人（viewId 相同）永不算被占用。
  // session 存储不可用时整特性静默关闭（isOccupied 恒 false），一切照常 ----
  const occupancy = createOccupancyWatch({
    onStateChange: (convId) => {
      if (convId !== currentId) return; // 别的对话：等切过去时 syncEngineUi 自然带上
      syncOccupancyUi();
      setBusyUi();
    },
  });
  occupancy.startSweep();

  // 写入口统一守卫：被占用 → toast 说明并拦下。只读操作（导出 / 复制 / 查看）不经这里
  function convWriteBlocked(convId) {
    if (!occupancy.isOccupied(convId)) return false;
    showToast(R.toast, OCCUPANCY_TOAST_BLOCKED, 'error');
    return true;
  }

  // 占用只读态的界面同步：提示条显隐 + 输入 / 发送 / 附件 / 知识库禁用 + 知识库弹层收起。
  // 无条件赋值（occupied 与禁用互为镜像），兼作 send 上传路径 finally 里的恢复调用
  function syncOccupancyUi() {
    const occupied = occupancy.isOccupied(currentId);
    R.occupancyBanner.hidden = !occupied;
    R.input.disabled = occupied;
    R.send.disabled = occupied;
    R.attachBtn.disabled = occupied;
    R.kbBtn.disabled = occupied;
    if (occupied && !kbPop.hidden) kbPop.hidden = true;
  }
  // 模型下拉选项经 bridge 的 models.list 动态拉取（agent 背后的 LLM 网关 /v1/models，
  // 与 Orca 同思路）；拉不到时回退别名。别名按 agent 家族区分：claude 系 CLI 认
  // opus/sonnet/haiku；codex 系模型名随版本迭代快，离线时不硬编码错误名字，只留默认项
  const MODEL_FALLBACKS = {
    claude: [['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']],
    codex: [],
  };
  const modelFallback = (agentId) => MODEL_FALLBACKS[String(agentId || '').startsWith('codex') ? 'codex' : 'claude'];
  let agentModels = null; // null=未拉到（bridge 离线/网关不支持），用回退别名
  let agentModelsAgent = ''; // 现列表对应的 agentId——切换 agent 后旧列表不能沿用
  let agentModelsAt = 0; // 上次尝试时间；同一 agent 失败 60s 内不重试，避免每次引擎同步都打 bridge

  async function refreshAgentModels() {
    const agentId = R.agentSelect.value || (await loadSettings()).agentBridge.defaultAgentId;
    if (!agentId) { agentModels = null; agentModelsAgent = ''; agentModelsAt = 0; return; }
    if (agentModels && agentModelsAgent === agentId) return;
    if (agentModelsAgent === agentId && Date.now() - agentModelsAt < 60000) return;
    agentModelsAgent = agentId;
    agentModelsAt = Date.now();
    try {
      await agentClient.ensureReady();
      const { models } = await agentClient.listModels(agentId);
      // 新 agent 拉不到也不能沿用上一个 agent 的列表
      agentModels = Array.isArray(models) && models.length ? models.slice(0, 50) : null;
    } catch {
      agentModels = null;
    }
    syncAgentModelOptions(conversations.find((c) => c.id === currentId));
  }

  // agent 模型下拉：动态模型列表 + 会话已存的自定义值；默认项文字带出真实落点
  // （设置页默认 > CLI 默认，即 env ANTHROPIC_MODEL——probe 探测回传）
  function syncAgentModelOptions(conv) {
    const cur = conv?.model || '';
    // 只用当前所选 agent 拉到的列表（防 fetch 竞态：切 agent 后旧列表迟到）
    const list = agentModels && agentModelsAgent === R.agentSelect.value
      ? agentModels.map((id) => [id, id])
      : modelFallback(R.agentSelect.value);
    const cliDefault = agentsCache.find((a) => a.id === R.agentSelect.value && a.authed)?.defaultModel || '';
    const eff = modelDefault || cliDefault;
    const opts = [['', eff ? `默认模型（${eff}）` : '默认模型'], ...list];
    if (cur && !list.some(([v]) => v === cur)) opts.push([cur, cur]);
    R.agentModel.innerHTML = '';
    for (const [v, t] of opts) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = t;
      // [1M] 后缀 = 网关 1M 上下文变体，长任务生成明显更慢；点名提示显式选网关模型
      if (!v && eff.includes('[1M]')) {
        o.title = '当前默认是 1M 上下文变体（[1M] 后缀），长任务可能明显更慢；建议从列表显式选择模型';
      }
      R.agentModel.appendChild(o);
    }
    R.agentModel.value = cur;
  }

  function syncEngineUi() {
    const engine = currentEngine();
    const conv = conversations.find((c) => c.id === currentId);
    R.engine.value = engineKey(conv);
    R.model.style.display = engine === 'llm' ? '' : 'none';
    R.agentSelect.style.display = engine === 'agent' ? '' : 'none';
    if (engine === 'llm') syncLlmModelSelect(conv);
    // 权限档对两引擎生效：agent 每轮传 bridge，LLM 任务在工具审批闸门里判；
    // LLM 问答不调工具，下拉隐藏
    R.permSelect.style.display = (engine === 'agent' || (engine === 'llm' && conv?.llmMode === 'tools')) ? '' : 'none';
    // 下拉显示生效档位（唯一算法）：自动放行开着显示自动放行；旧对话记录里存过的
    // bypassPermissions 按不存在处理，不再显示出来。标记与确认框归 syncBypassUi
    R.permSelect.value = displayPermMode(conv);
    syncBypassUi();
    syncOccupancyUi();
    syncUnsavedUi(); // 未保存横幅随当前会话跟人走（切到没存上的会话显、切走隐）
    if (engine === 'agent') {
      R.agentModel.style.display = '';
      syncAgentModelOptions(conv);
    } else {
      R.agentModel.style.display = 'none';
    }
    const kbCount = conv?.knowledge?.length || 0;
    R.kbBtn.classList.toggle('om-active', kbCount > 0);
    kbBadge.textContent = kbCount > 99 ? '99+' : String(kbCount);
    kbBadge.hidden = kbCount === 0;
    R.kbBtn.title = conv?.projectDir
      ? `知识库；工作目录已绑定 ${conv.projectDir}`
      : '知识库';
    R.exportBtn.disabled = !!streaming || translating || exporting || !hasExportableItems();
    if (engine === 'agent') { refreshAgents(); refreshAgentModels(); }
    renderMessages();
  }

  // 引擎切换（会话级）：一律原地换——历史原样保留，后续轮次按新引擎走。agent 的记忆在
  // SDK 会话里（resume 只接自己的轮次），LLM 每轮全量带历史，两引擎互不读对方轮次，混排不串上下文。
  // 所选值记为新会话默认
  R.engine.addEventListener('change', async () => {
    const key = R.engine.value;
    if (streaming || translating) {
      syncEngineUi();
      showToast(R.toast, '请等待当前回复完成后再切换引擎', 'error');
      return;
    }
    if (key !== 'agent' && providersEmpty) {
      syncEngineUi();
      showToast(R.toast, 'LLM 引擎需要先在设置页配置供应商', 'error');
      return;
    }
    if (convWriteBlocked(currentId)) { // 占用下不写会话记录；下拉显示值由 syncEngineUi 弹回
      syncEngineUi();
      return;
    }
    defaultEngine = key;
    loadSettings().then((s) => saveSettings({ ...s, chat: { ...s.chat, defaultEngine: key } })).catch(() => {});
    const conv = conversations.find((c) => c.id === currentId);
    if (conv) {
      const switched = conv.items.length > 0 && engineKey(conv) !== key;
      applyEngineKey(conv, key); // 内存立即生效（发送路径同步读内存）
      // 存储副本同改：patchConversation 的 fn 会原样落盘副本，传空函数等于把旧引擎写回去
      await patchConversation(conv, (c) => applyEngineKey(c, key));
      if (switched) showToast(R.toast, `已切换为「${ENGINE_LABELS[key]}」，本对话后续消息按新引擎处理`);
    }
    renderConvList();
    syncEngineUi();
    R.input.focus();
  });

  // LLM 模型选择（会话级）：存 [providerId, model]，发送时按会话精确路由到该供应商
  R.model.addEventListener('change', async () => {
    const conv = conversations.find((c) => c.id === currentId);
    if (convWriteBlocked(currentId)) { syncEngineUi(); return; } // 占用下不改会话记录
    const sel = selectedLlm();
    if (!conv || !sel.model) return;
    await patchConversation(conv, (c) => { c.llmProviderId = sel.providerId; c.llmModel = sel.model; });
  });

  // 会话级权限模式：只有 default / acceptEdits 写回会话记录（session.new/resume 每轮带上）。
  // 选「自动放行」不再直接生效：下拉先退回原档位，弹应用内确认框，点「开启」才记 session 键。
  // 从自动放行切到别的档位：先落档位，再关掉（含停掉在放行下开始的这一轮）
  R.permSelect.addEventListener('change', async () => {
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv) return;
    if (convWriteBlocked(conv.id)) { syncBypassUi(); return; } // 占用下不改会话记录；下拉弹回
    const v = R.permSelect.value;
    if (v === 'bypassPermissions') {
      R.permSelect.value = displayPermMode(conv); // 确认框开着时下拉显示原来的值
      openBypassConfirm(conv.id);
      return;
    }
    const convId = conv.id;
    const wasBypass = displayPermMode(conv) === 'bypassPermissions';
    await patchConversation(conv, (c) => { c.permissionMode = v; });
    // 开着自动放行时换档等于切回：先落档位，再停掉在放行下开始的那轮、删键。
    // 停轮会重载会话列表，后面只用 id，不再用上面那个 conv 引用
    const stopped = wasBypass ? await turnBypassOff(convId) : false;
    const label = PERM_LABELS[v] || v;
    // 提示交给调用方（只有它知道用户刚选了哪档）；停了轮带「本轮已停止」
    if (stopped) showToast(R.toast, bypassOffToast(label, true));
    else if (wasBypass) showToast(R.toast, bypassOffToast(label, false));
    else showToast(R.toast, `权限模式：${label}（下一轮生效）`);
  });

  // ---- 自动放行：确认框 / 常驻标记 / 切回停轮 ----

  // 确认框文字按引擎大类逐字填（textContent，不拼 HTML）；Claude Code 与 Codex 现为同一段
  function openBypassConfirm(convId) {
    const conv = conversations.find((c) => c.id === convId);
    if (!conv) return;
    bypassConfirmConvId = convId;
    bypassConfirmEngine = currentEngine();
    R.bypassTitle.textContent = BYPASS_CONFIRM_TITLE;
    R.bypassLines.textContent = '';
    for (const line of bypassConfirmLines({ engine: bypassConfirmEngine, agentId: R.agentSelect.value || '' })) {
      const p = document.createElement('p');
      p.className = 'om-bypass-line';
      p.textContent = line;
      R.bypassLines.appendChild(p);
    }
    R.bypassConfirm.hidden = false;
    R.bypassCancel.focus(); // 焦点落在「取消」，不默认落在「开启」
  }

  // 收起确认框（取消 / Esc / 点框外 / 换对话兜底）。焦点回权限下拉；不在这里同步
  // 界面——调用方（syncEngineUi / change 处理器）各自已把下拉与标记摆到位
  function closeBypassConfirm() {
    if (R.bypassConfirm.hidden) return;
    R.bypassConfirm.hidden = true;
    bypassConfirmConvId = '';
    bypassConfirmEngine = '';
    try { R.permSelect.focus(); } catch { /* 下拉隐藏时 focus 无效，忽略 */ }
  }

  // 点「开启」：落定时已不在当初那个对话上按取消；存储写不进去就不开，下拉退回原值。
  // 记下的是开确认框那一刻的引擎大类——期间换了大类按取消（closeBypassConfirm 会清它）
  R.bypassOk.addEventListener('click', async () => {
    const convId = bypassConfirmConvId;
    const kind = bypassConfirmEngine;
    closeBypassConfirm();
    if (!convId || convId !== currentId || !kind) return;
    const ok = await writeBypass(convId, kind);
    if (!ok) {
      syncBypassUi();
      showToast(R.toast, BYPASS_ERROR_TOAST, 'error');
      return;
    }
    showToast(R.toast, bypassEnabledToast({ engine: kind, agentId: R.agentSelect.value || '' }));
    syncBypassUi();
  });
  R.bypassCancel.addEventListener('click', () => closeBypassConfirm());
  // 点遮罩空白 = 取消；Esc = 取消；Tab / Shift+Tab 只在两个按钮之间转（模态期间接管）
  R.bypassConfirm.addEventListener('mousedown', (e) => {
    if (e.target === R.bypassConfirm) closeBypassConfirm();
  });
  document.addEventListener('keydown', (e) => {
    if (R.bypassConfirm.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeBypassConfirm();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      (document.activeElement === R.bypassOk ? R.bypassCancel : R.bypassOk).focus();
    }
  });

  // 常驻标记：点按切回该对话原来的档位（文字在 buildShell 里已放好）
  R.bypassBanner.addEventListener('click', async () => {
    const convId = currentId;
    const conv = conversations.find((c) => c.id === convId);
    if (!conv || displayPermMode(conv) !== 'bypassPermissions') return;
    const stopped = await turnBypassOff(convId);
    // 删键失败时 turnBypassOff 已提示「没能关掉自动放行」：不再盖一条「已切回」，标记留着可再点
    if (bypassMap.has(convId)) return;
    // 切回到的档位：删键后按会话记录与全局默认算（停轮会重载会话，重新取一次）
    const conv2 = conversations.find((c) => c.id === convId);
    const label = PERM_LABELS[effectivePermMode({ convMode: conv2?.permissionMode, defaultMode: permDefault })] || '每步审批';
    showToast(R.toast, bypassOffToast(label, stopped));
  });

  // 关掉一个对话的自动放行：停掉在放行下开始、还在跑的那轮，再删 session 键、刷标记与
  // 下拉。不重画消息区（轮运行期间开关自动放行更不能动消息区，见 syncBypassUi 注释）。
  // 「已切回…」的提示交给调用方（只有它知道切回到的档位叫什么）；删键失败在这里报
  // 返回是否停了轮
  async function turnBypassOff(convId) {
    const stopped = await stopRunningTurnFor(convId);
    const ok = await writeBypass(convId, '');
    if (!ok && convId === currentId) showToast(R.toast, BYPASS_OFF_ERROR_TOAST, 'error');
    syncBypassUi();
    return stopped;
  }

  // 停掉「在这个对话上、于自动放行下开始、还在跑」的那一轮。不是那个对话 / 那一轮不是
  // 在放行下开始的（含连读、翻译等其他占用 streaming 的任务，没带 bypass 标记）→ 不动。
  // 返回是否真停了（stopAgentTurn 的启动窗口也要占住，false 表示没停成）
  async function stopRunningTurnFor(convId) {
    if (!streaming || streaming.convId !== convId || !streaming.bypass) return false;
    if (streaming.kind === 'agent') return stopAgentTurn();
    return await stopLlmTurn();
  }

  // 会话级 agent 模型：空=用设置页默认；写回会话记录，下一轮生效
  R.agentModel.addEventListener('change', async () => {
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv) return;
    if (convWriteBlocked(conv.id)) { syncEngineUi(); return; } // 占用下不改会话记录
    const v = R.agentModel.value;
    await patchConversation(conv, (c) => {
      if (v) c.model = v; else delete c.model;
    });
    showToast(R.toast, v ? `模型：${v}（下一轮生效）` : '模型：回到默认（下一轮生效）');
  });

  // 切换 agent：模型下拉立即按新 agent 重建（先回退别名），动态列表拉到后再刷新。
  // 旧缓存必须清掉——claude 与 codex 背后的模型列表完全不同
  R.agentSelect.addEventListener('change', () => {
    agentModels = null;
    agentModelsAgent = '';
    agentModelsAt = 0;
    syncAgentModelOptions(conversations.find((c) => c.id === currentId));
    refreshAgentModels();
  });

  // agent 事件帧 → 当前 turn；断线重连后补帧。
  // 单调序号（r43 B 包）：落后于已应用 seq 的帧一律丢弃（恢复 / 补帧竞态下的过期帧）
  function handleAgentEvent(frame) {
    if (!agentTurn || frame.sessionId !== agentTurn.sessionId) return;
    if (Number.isFinite(frame.seq) && frame.seq <= agentTurn.lastSeq) return;
    agentTurn.lastSeq = frame.seq;
    agentLastEventAt = Date.now();
    applyEvent(agentTurn.state, frame.event);
    // 审批卡在消息流里，滚出视口就看不见——30 分钟无人应答按拒绝收场，
    // 看起来就是「卡死」。toast 提醒用户去看审批卡
    if (frame.event.kind === 'permission_request') {
      // 形态即状态（二十五轮）：审批等待中，宿主页浮窗角标转琥珀脉冲
      notifyHostTask('awaiting');
      if (frame.event.redLine) showToast(R.toast, 'AI 要访问本机或内网地址，需要你确认');
      else showToast(R.toast, `等待权限审批：${frame.event.title || ''}`, 'info');
    }
    if (frame.event.kind === 'permission_settled') {
      permRespond.release(frame.event.requestId); // B09：权威结算——响应锁在这里才释放
      notifyHostTask('running');
    }
    if (frame.event.kind === 'turn_end') agentTurn.done?.();
    else scheduleAgentFlush();
  }

  // bridge 状态变化：主动提示 + 有轮次在等时限时中断。
  // 断线只在「曾连上过」时 toast（启动时 bridge 未开不刷屏）；重连成功补一条恢复提示。
  // 轮次等待给 5 秒重连窗口（重连退避 1s→2s→4s，瞬时抖动能接上），
  // 超时仍未连上或重连后 replay 失败（bridge 重启后 session 已丢），本地收尾当前轮，
  // 否则 turn_end 永不到达，UI 卡在「停止」态点不动
  let lastAgentStatus = '';
  let warnedDisconnect = false;
  function handleAgentStatus(s) {
    const wasReady = lastAgentStatus === 'ready';
    lastAgentStatus = s;
    if (s === 'ready') {
      clearTimeout(turnLossTimer);
      catchUpAgentTurn();
      refreshAgents(true); // 重连后下拉与引导卡尽快反映真实状态
      if (warnedDisconnect) {
        warnedDisconnect = false;
        showToast(R.toast, 'bridge 已重连');
      }
      return;
    }
    if (wasReady) {
      warnedDisconnect = true;
      showToast(R.toast, 'bridge 连接断开，正在自动重连…', 'error', true);
    }
    if (!agentTurn?.interrupt) return;
    clearTimeout(turnLossTimer);
    turnLossTimer = setTimeout(() => {
      if (agentClient.status !== 'ready' && agentTurn?.interrupt) {
        agentTurn.interrupt('bridge 连接中断，本轮未完成；恢复后可重新生成');
        showToast(R.toast, 'bridge 连接未恢复，已中断本轮等待', 'error');
        warnedDisconnect = false; // 结论已给，不再重复刷恢复提示
      }
    }, 5000);
  }

  // 重连补帧 + 审批恢复对账（r43 B 包）。回调捕获（TRD §3.3）：await 前捕获身份
  // {sessionId, at}，at 钉住本轮 agentTurn 对象（每轮新建，引用即轮身份）——每个 await
  // 后核对引用未变才继续/应用（R2-07③：只捕 sessionId 时同会话换轮的新轮会被旧恢复
  // 的收尾误伤）。补帧带单调序号拒过期帧；补帧完成后走权威 perm.recovery 对账，按
  // requestId 逐条处理（R2-07②）：settled 是权威结算，逐条释放对应锁（sent 也释）；
  // open 且本地已 sent 的保持锁定——sent 只能由权威结算或轮次结束释放。本地已收场的
  // 不复活，桥侧仍挂起的把卡补回来（S12：对账期间卡先出禁用态，返回后按对账结果
  // 分流——只有 ok 开放；failed / unsupported 保持禁用（R2-07③：旧桥无权威状态源，
  // 按 TRD §3.3 保守禁用并提示，不再开放））。
  async function catchUpAgentTurn() {
    if (!agentTurn) return;
    const gen = ++permRecoveryGen; // R3-06：本操作的恢复代次
    // r43 S04-01：代次随捕获传给对账——recoverPermissions 里每个异步返回的状态写入前都核
    const captured = { sessionId: agentTurn.sessionId, at: agentTurn, gen };
    let recoveryResult = null; // B09：对账结果对象 {status, currentOpen}，finally 按它分流开放/保持禁用
    permRecoveryVerifying = true; // 核验开始：这之后新画的卡一律禁用（S12 先渲染后权威）
    try {
      const { events } = await agentClient.replay(captured.sessionId, captured.at.lastSeq);
      if (!agentTurn || agentTurn !== captured.at || agentTurn.sessionId !== captured.sessionId
        || captured.gen !== permRecoveryGen) return; // await 后核对（含轮次引用；S04-01：换代后旧补帧不再落地）
      for (const e of events) {
        if (Number.isFinite(e.seq) && e.seq <= agentTurn.lastSeq) continue; // 拒过期帧
        agentTurn.lastSeq = e.seq;
        applyEvent(agentTurn.state, e.event);
        if (e.event.kind === 'permission_settled') {
          permRespond.release(e.event.requestId); // B09：补帧的 settled 同样是权威结算
        }
        if (e.event.kind === 'turn_end') agentTurn.done?.();
      }
      recoveryResult = await recoverPermissions(captured);
      scheduleAgentFlush();
    } catch {
      // 已 ready 还 replay 失败，基本是 bridge 重启丢了会话：本地收尾，不再死等
      if (agentTurn === captured.at) agentTurn.interrupt?.('bridge 已重启，本轮上下文丢失；请重新发送');
    } finally {
      // R3-06：核验的结束权属于当前代次——旧恢复操作收尾时已有新恢复在跑（换代）就不清
      // 开关，由新恢复自己的 finally 收（旧无条件清除会让旧收尾提前解除新轮的核验禁用）
      if (gen === permRecoveryGen) permRecoveryVerifying = false;
      // 核验结束按对账结果分流（B09 + R2-07②③）：只有 'ok'（对账完成、桥侧权威确认）
      // 才解除当前卡的核验禁用；'failed' / 'unsupported' / 未完成一律显式 lock——旧桥
      // 无权威状态源按 TRD §3.3 保守禁用，结果未知时开放会让人对可能已收场的请求再
      // 应答，等下次对账（重连会再跑 catchUp）。当前卡本地已是 'sent'（已发送结果未知）
      // 时保持锁定不解除也不降格（R2-07②：sent 只能由权威结算或轮次结束释放，「桥侧
      // 仍 open」不洗掉它——评审复现 finally 无条件 release 后同一请求可再次发送）。
      // 并强制下一帧重建过程块（没补到事件时 changed 标志是干净的，不置位就不会重画，
      // 禁用态会一直留在屏上）
      if (gen === permRecoveryGen && agentTurn === captured.at && agentTurn?.sessionId === captured.sessionId && agentTurn.state.permission) {
        const curReq = agentTurn.state.permission.requestId;
        // r43 S04-01：分流只属于当前代次——旧恢复的收尾不得在新恢复核验期动卡（旧快照 +
        // verifying 遮蔽下的 stateOf 会把已 sent 的锁误 release）。sent 判定走原始查询，
        // 不受核验遮蔽（R2-07②：sent 只能由权威结算或轮收尾释放）。
        if (!permRespond.sentRaw(curReq)) {
          // R3-06：只有对账 ok 且权威快照明确把当前请求列为 open 才自动开放——快照里缺席
          //（已结算无事件帧 / 登记被挤出 / 属别的轮次）不算确认，保持锁定（验收 7d）
          if (recoveryResult?.status === 'ok' && recoveryResult.currentOpen === true) {
            permRespond.release(curReq);
          } else {
            permRespond.lock(curReq);
          }
        }
        agentTurn.state.changed.meta = true;
        scheduleAgentFlush();
      }
    }
  }

  // 审批恢复对账：perm.recovery 返回完整有效审批集合及权威状态（R3-06：open 与 settled
  // 都不按 seq 过滤——respond 收场不发事件帧，滤了会把已结算从快照里滤没）。
  // 对账按 requestId 逐条处理（R2-07②）：settled 条目是权威结算，释放对应本地锁
  // （含 sent）；当前卡被权威结算时合成真实收场事件经 applyEvent 落地撤卡（R3-06——
  // 用户 respond 的收场 replay 永远只有发卡帧，不落地就会留下可操作的失效旧卡，验收 7d）；
  // 只有「桥侧仍 open 且本地没在画」的才补 permission_request（恢复卡先禁用，核对完成后
  // 由 catchUp 的 finally 按对账结果分流）；已收场的跳过不复活可操作旧卡（普通与红线同路）。
  // 返回对象（B09 三态 + R3-06 开放确认）：{status:'ok', currentOpen}——currentOpen 表示
  // 权威快照明确把当前请求列为 open（finally 只有 ok 且 currentOpen 才自动开放）；|
  // {status:'unsupported'}（旧桥无权威状态源——catchUp 的 finally 按禁用分流，R2-07③）|
  // {status:'failed'}（形状不齐 / 过期帧 / 查询失败 / 轮次已换代——核验没有完成，卡保持
  // 禁用等下次对账，不能当作「没有挂起审批」放行）。
  async function recoverPermissions(captured) {
    try {
      const r = await agentClient.permRecovery(captured.sessionId, null, captured.at.lastSeq);
      // R2-07③：await 后核对轮次引用——同会话换轮的新轮不受旧恢复结果影响
      if (!agentTurn || agentTurn !== captured.at || agentTurn.sessionId !== captured.sessionId) return { status: 'failed', currentOpen: false };
      // r43 S04-01：代次核对——已有新恢复在跑（换代）时，旧对账不再落任何状态写入
      //（release / 补卡 / openIds 收集），交给新恢复自己的对账；failed 按核验未完成收口
      if (captured.gen !== permRecoveryGen) return { status: 'failed', currentOpen: false };
      if (r === PERM_RECOVERY_UNSUPPORTED) return { status: 'unsupported', currentOpen: false }; // 旧桥：无权威状态源，保守不补
      if (!isValidRecoveryResponse(r)) return { status: 'failed', currentOpen: false }; // 形状不齐：整体丢弃（保守）
      if (recoveryResponseIsStale(r, agentTurn.lastSeq)) return { status: 'failed', currentOpen: false }; // 过期帧：丢弃
      const curReq = agentTurn.state.permission?.requestId || '';
      const openIds = new Set(); // r43 R4-05：权威 open 集合——开放判定推迟到补卡落地之后
      for (const req of r.requests) {
        if (!req || typeof req !== 'object' || typeof req.requestId !== 'string' || req.requestId === '') continue;
        if (req.state === 'settled') {
          permRespond.release(req.requestId); // R2-07②：权威结算逐条释放（open/sent 均释）
          // R3-06：当前卡被权威结算 → 合成收场事件经真实 applyEvent 撤下（禁替身 UI 状态；
          // 对照冻结的进门前当前请求——补卡落地后才出现的卡不在画上，无需撤）
          if (req.requestId === curReq) {
            applyEvent(agentTurn.state, { kind: 'permission_settled', requestId: req.requestId, outcome: req.settledOutcome ?? 'deny' });
          }
        } else if (req.state === 'open') {
          openIds.add(req.requestId);
        }
      }
      for (const ev of recoveryApplyEvents(r.requests, agentTurn.state.permission?.requestId)) {
        applyEvent(agentTurn.state, ev);
      }
      // r43 R4-05：补卡之后再判开放——发卡帧被挤出 replay 缓冲时本地无卡，进门前 curReq
      // 是空串，提前判会把权威确认的 open 漏成 false，finally 反把补回来的卡 lock 死
      //（首次恢复无法响应，第二次恢复才解锁）。按补卡落地的最终当前请求对照权威 open 集合。
      const finalReq = agentTurn.state.permission?.requestId || '';
      return { status: 'ok', currentOpen: openIds.has(finalReq) };
    } catch {
      // 恢复查询失败（瞬断 / 超时）：核验没完成——返回 failed，保持禁用等下次对账
      return { status: 'failed', currentOpen: false };
    }
  }

  // ---- 设置页（顶栏齿轮 + 侧栏底部，双入口） ----
  // hash 可省略：审批卡「管理网站规则」传 #site=<网站>，设置页定位到那一行；不传行为不变。
  // 这个函数同时被直挂成 click 监听器（下面两处 + 两张空状态卡）：浏览器传进来的是 MouseEvent，
  // 不是字符串——非字符串一律当「没传 hash」，否则四个入口全在 hash.startsWith 上抛 TypeError
  const openSettings = (hash) => {
    const h = typeof hash === 'string' ? hash.trim() : '';
    const suffix = h ? (h.startsWith('#') ? h : `#${h}`) : '';
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options/options.html') + suffix });
  };
  R.topSettingsBtn.addEventListener('click', openSettings);
  R.settingsBtn.addEventListener('click', openSettings);

  // ---- 侧栏抽屉（panel 变体） ----
  const closeDrawer = () => document.body.classList.remove('om-side-open');
  R.menuBtn.addEventListener('click', () => document.body.classList.toggle('om-side-open'));
  R.scrim.addEventListener('click', closeDrawer);

  // ---- 会话列表：按活跃时间（最后一条消息时间）从新到旧 ----
  function lastActive(c) {
    return c.items?.[c.items.length - 1]?.createdAt ?? c.createdAt ?? 0;
  }

  // 相对时间（二十五轮会话列表行尾）：刚刚 / N 分钟前 / N 小时前 / 昨天 / M月D日（跨年带年份）。
  // 绝对时间放 title；排序与存储不动
  function convTimeLabel(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const diff = Date.now() - ts;
    if (diff < 60e3) return '刚刚';
    if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
    if (diff < 86400e3 && d.getDate() === now.getDate()) return `${Math.floor(diff / 3600e3)} 小时前`;
    const yest = new Date(now);
    yest.setDate(now.getDate() - 1);
    if (d.toDateString() === yest.toDateString()) return '昨天';
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
  }

  // 标题行内编辑：铅笔按钮或双击进入；Enter/blur 提交（空值回退原标题），Esc 取消
  function startConvRename(item, conv) {
    if (convWriteBlocked(conv.id)) return; // 占用下不重命名
    const title = item.querySelector('.om-conv-title');
    if (!title) return;
    const input = document.createElement('input');
    input.className = 'om-conv-title-input';
    input.value = conv.title;
    input.addEventListener('click', (e) => e.stopPropagation());
    let done = false;
    const commit = async (save) => {
      if (done) return;
      done = true;
      const v = input.value.trim();
      if (save && v && v !== conv.title) {
        await patchConversation(conv, (c) => { c.title = v; });
      }
      renderConvList();
    };
    input.addEventListener('keydown', (e) => {
      // stopPropagation 顺带让 document 级 Ctrl+K 收不到：重命名进行中命令面板不呼出
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    });
    input.addEventListener('blur', () => commit(true));
    title.replaceWith(input);
    input.focus();
    input.select();
  }

  function renderConvList() {
    const q = R.filter.value.trim().toLowerCase();
    R.convList.innerHTML = '';
    const list = conversations
      .filter((c) => !q || c.title.toLowerCase().includes(q))
      .sort((a, b) => lastActive(b) - lastActive(a));
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'om-conv-empty';
      empty.textContent = q ? '没有匹配的对话' : '暂无对话';
      R.convList.appendChild(empty);
      return;
    }
    for (const c of list) {
      const item = document.createElement('div');
      item.className = `om-conv-item${c.id === currentId ? ' om-active' : ''}`;
      item.dataset.convId = c.id;
      // 引擎小图标（二十五轮）：一眼区分 Agent / LLM 任务 / LLM 问答
      const ico = document.createElement('span');
      ico.className = 'om-conv-ico';
      ico.setAttribute('aria-hidden', 'true');
      ico.appendChild(svgIcon(c.engine === 'agent' ? 'bot' : c.engine === 'llm-tools' ? 'wrench' : 'message', 14));
      const title = document.createElement('span');
      title.className = 'om-conv-title';
      title.textContent = c.title;
      title.title = c.title;
      title.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        startConvRename(item, c);
      });
      // 行尾相对时间（二十五轮）；绝对时间在 title
      const when = document.createElement('span');
      when.className = 'om-conv-time';
      const at = lastActive(c);
      const atDate = at ? new Date(at) : null;
      when.textContent = convTimeLabel(at);
      when.title = atDate && !Number.isNaN(atDate.getTime()) ? atDate.toLocaleString('zh-CN') : '';
      const edit = document.createElement('button');
      edit.className = 'om-conv-edit';
      edit.title = '重命名对话';
      edit.appendChild(svgIcon('edit', 12));
      edit.addEventListener('click', (e) => {
        e.stopPropagation();
        startConvRename(item, c);
      });
      const del = document.createElement('button');
      del.className = 'om-conv-del';
      del.title = '删除对话';
      del.appendChild(svgIcon('close', 12));
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        removeConversation(c.id);
      });
      item.append(ico, title, when, edit, del);
      item.addEventListener('click', () => {
        if (streaming) return;
        currentId = c.id;
        renderConvList();
        renderMessages();
        syncEngineUi();
        closeDrawer();
      });
      R.convList.appendChild(item);
    }
    // 聊天卡模式：当前会话变化即上报宿主页，widget 存 sessionStorage，重开卡时按标签页恢复
    if (window.parent !== window && currentId) {
      try { parent.postMessage({ type: 'om:card-conv', convId: currentId }, '*'); } catch { /* 宿主页不可达时忽略 */ }
    }
  }

  async function removeConversation(id) {
    if (convWriteBlocked(id)) return; // 占用下不删除
    if (streaming) return;
    if (!confirm('删除该对话？')) return;
    await deleteConversation(id);
    unsaved.clear(id); // 删除即放弃：清掉未保存标记（记录键移除也会经本地 onChanged 兜底清一次）
    writeBypass(id, ''); // 自动放行确认跟着对话删（session 键；尽力清，失败无妨）
    // 同步删掉 baseDir/<会话 id> 工作区（bridge 不在也不阻塞删除；幂等，失败静默）
    loadSettings()
      .then((settings) => agentClient.removeWorkspace({
        cwdBase: settings.agentBridge.baseDir || '',
        workspaceId: id,
      }))
      .catch(() => {});
    conversations = keepUnsavedConvs(await loadConversations());
    if (currentId === id) currentId = '';
    if (!conversations.length) {
      const conv = newConv('新对话');
      conversations.push(conv);
      currentId = conv.id;
      await saveConversations(conversations);
    }
    if (!currentId) currentId = conversations[0].id;
    renderConvList();
    renderMessages();
    syncEngineUi();
  }

  // ---- 模型选择器 ----
  let llmDefaultVal = ''; // 激活供应商首个模型：会话没存过选择时的落点
  async function renderModelOptions() {
    const settings = await loadSettings();
    providersEmpty = !settings.providers.length;
    // 设置默认档位归一：存过的 bypassPermissions 读作每步审批（自动放行不能设为默认）
    permDefault = normalizeDefaultMode(settings.agentBridge.permissionMode);
    modelDefault = settings.agentBridge.model || '';
    defaultEngine = ENGINE_LABELS[settings.chat.defaultEngine] ? settings.chat.defaultEngine : 'agent';
    toolMaxSteps = Number(settings.chat.toolMaxSteps) || 12;
    // 引擎下拉：未配供应商时 LLM 两项置灰
    for (const opt of R.engine.options) {
      if (opt.value === 'agent') continue;
      opt.disabled = providersEmpty;
      opt.textContent = ENGINE_LABELS[opt.value] + (providersEmpty ? '（未配置供应商）' : '');
    }
    R.model.innerHTML = '';
    for (const p of settings.providers) {
      for (const m of p.models) {
        const opt = document.createElement('option');
        opt.value = JSON.stringify([p.id, m]);
        opt.textContent = `${p.name} / ${m}`;
        R.model.appendChild(opt);
      }
    }
    const provider = settings.providers.find((p) => p.id === settings.activeProviderId);
    llmDefaultVal = provider?.models[0] ? JSON.stringify([provider.id, provider.models[0]]) : '';
    if (!hasModelOption(llmDefaultVal)) llmDefaultVal = R.model.options[0]?.value || '';
    if (llmDefaultVal) R.model.value = llmDefaultVal;
    if (!settings.providers.length) {
      const opt = document.createElement('option');
      opt.textContent = '未配置供应商';
      opt.disabled = true;
      opt.selected = true;
      R.model.appendChild(opt);
    }
  }

  function hasModelOption(val) {
    return !!val && [...R.model.options].some((o) => o.value === val);
  }

  // 切到某会话时恢复它记住的 [供应商, 模型]；记的模型已从设置页删掉则落回默认
  function syncLlmModelSelect(conv) {
    const saved = conv?.llmModel ? JSON.stringify([conv.llmProviderId || '', conv.llmModel]) : '';
    if (hasModelOption(saved)) R.model.value = saved;
    else if (llmDefaultVal) R.model.value = llmDefaultVal;
  }

  // 当前选中的 { providerId, model }：两者必须一起走，streamChat 按 providerId 精确路由
  function selectedLlm() {
    try {
      const [providerId, model] = JSON.parse(R.model.value);
      return { providerId: providerId || '', model: model || '' };
    } catch {
      return { providerId: '', model: '' };
    }
  }

  function selectedModel() {
    return selectedLlm().model;
  }

  // ---- 消息渲染 ----
  function chipEl(meta) {
    const chip = document.createElement('div');
    chip.className = 'om-chip';
    chip.appendChild(svgIcon(meta.kind === 'page-summary' || meta.kind === 'pdf-doc' ? 'doc' : 'globe', 13));
    const a = document.createElement('a');
    a.href = meta.url || '#';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = meta.title || meta.url || '来源网页';
    a.title = `${meta.title || ''} ${meta.url || ''}`.trim();
    chip.appendChild(a);
    return chip;
  }

  // 历史消息附件 chips（发送成功后 meta.attachments 回显）；title 放绝对路径
  function attachmentChipsEl(attachments) {
    const row = document.createElement('div');
    row.className = 'om-attach-row';
    for (const a of attachments) {
      const chip = document.createElement('div');
      chip.className = 'om-attach-chip';
      chip.appendChild(svgIcon('file', 12));
      const name = document.createElement('span');
      name.className = 'om-chip-name';
      name.textContent = a.name;
      chip.appendChild(name);
      chip.title = a.path || a.relPath || a.name;
      row.appendChild(chip);
    }
    return row;
  }

  // agent 过程渲染：思考（可折叠）+ 工具步骤行。live 与离线回放共用。
  function agentThoughtEl(thought, open = false) {
    if (!thought) return null;
    const det = document.createElement('details');
    det.className = 'om-agent-thought';
    if (open) det.open = true;
    const sum = document.createElement('summary');
    sum.textContent = '思考过程';
    const body = document.createElement('div');
    body.className = 'om-agent-thought-body';
    body.textContent = thought;
    det.append(sum, body);
    return det;
  }

  // 计划预览（bridge 的 TodoWrite → plan 事件）：思考块上方的任务清单卡。
  // 状态 ○ 待办 / ◐ 进行中（品牌色）/ ● 完成；完成不清空——本轮怎么走的，留档可查
  function agentPlanEl(plan) {
    if (!Array.isArray(plan) || !plan.length) return null;
    const det = document.createElement('details');
    det.className = 'om-plan-card';
    det.open = true;
    const sum = document.createElement('summary');
    const done = plan.filter((e) => e?.status === 'completed').length;
    sum.textContent = `计划 · ${done}/${plan.length}`;
    const body = document.createElement('div');
    body.className = 'om-plan-body';
    for (const e of plan) {
      const status = e?.status === 'completed' ? 'completed' : e?.status === 'in_progress' ? 'in_progress' : 'pending';
      const row = document.createElement('div');
      row.className = `om-plan-row is-${status}`;
      const mark = document.createElement('span');
      mark.className = 'om-plan-mark';
      mark.textContent = status === 'completed' ? '●' : status === 'in_progress' ? '◐' : '○';
      const label = document.createElement('span');
      label.className = 'om-plan-label';
      // 进行中优先显示 activeForm（CLI 侧给的动作短语，如「正在跑测试」）；其余显示正文
      label.textContent = (status === 'in_progress' && e.activeForm) ? e.activeForm : String(e?.content || '');
      label.title = String(e?.content || '');
      row.append(mark, label);
      body.appendChild(row);
    }
    det.append(sum, body);
    return det;
  }

  // 时间线：本轮各步骤的开始时刻 + 耗时流水（tool_call 带 ts 的新版 bridge 才有）。
  // 旧记录 / LLM 任务步骤没有 ts——全是 --:--:-- 的列表没有意义，不画
  function agentTimelineEl(steps) {
    if (!steps.length || !steps.some((s) => s.ts)) return null;
    const det = document.createElement('details');
    det.className = 'om-timeline';
    const sum = document.createElement('summary');
    sum.textContent = '时间线';
    const body = document.createElement('div');
    body.className = 'om-timeline-body';
    for (const s of steps) {
      const row = document.createElement('div');
      row.className = 'om-timeline-row';
      const t = document.createElement('span');
      t.className = 'om-timeline-time';
      t.textContent = s.ts ? new Date(s.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '--:--:--';
      const icon = document.createElement('span');
      icon.className = 'om-timeline-icon';
      icon.appendChild(toolIconEl(s.title));
      const label = document.createElement('span');
      label.className = 'om-timeline-label';
      label.textContent = s.title;
      label.title = s.title;
      row.append(t, icon, label);
      if (s.durationMs != null) {
        const d = document.createElement('span');
        d.className = 'om-timeline-dur';
        d.textContent = formatDur(s.durationMs);
        row.appendChild(d);
      }
      body.appendChild(row);
    }
    det.append(sum, body);
    return det;
  }

  // 工具名：title 前缀（适配器格式「ToolName: 摘要」）
  function toolKey(title) {
    return String(title || '').split(':')[0].trim() || '工具';
  }

  const TOOL_ICONS = [
    [/^(read|notebookread)$/i, 'file'],
    [/^(edit|write|multiedit|notebookedit)$/i, 'edit'],
    [/^(bash|bashoutput|powershell)$/i, 'bash'],
    [/^(grep|glob)$/i, 'search'],
    [/^(websearch|webfetch|fetch)$/i, 'globe'],
    [/^(task|agent)$/i, 'bot'],
    [/^(todo|todowrite|todoread|plan)$/i, 'doc'],
    // LLM 任务模式的浏览器工具
    [/^(get_current_page|get_selection|read_tab|list_tabs)$/i, 'doc'],
    [/^(fetch_url|open_tab)$/i, 'globe'],
    [/^download_file$/i, 'download'],
    // 本机知识库文件工具
    [/^(list_files|load_skill)$/i, 'folder'],
    [/^search_files$/i, 'search'],
    [/^read_file$/i, 'file'],
    [/^(write_file|edit_file)$/i, 'edit'],
  ];

  // 聚合行的中文工具名（对齐 Orca 的「搜索 6 次」「读取 7 文件」）；未命中用原始名
  const TOOL_LABELS = {
    read: '读取', notebookread: '读取',
    edit: '编辑', write: '写入', multiedit: '编辑', notebookedit: '编辑',
    bash: '执行', bashoutput: '执行', powershell: '执行',
    grep: '搜索', glob: '查找', websearch: '联网搜索', webfetch: '网页读取', fetch: '网页读取',
    task: '子任务', agent: '子任务',
    todo: '任务清单', todowrite: '任务清单', todoread: '任务清单', plan: '计划',
    get_current_page: '读取网页', get_selection: '读取选中', list_tabs: '列出标签页', read_tab: '读取标签页',
    fetch_url: '联网读取', open_tab: '打开网页', download_file: '下载文件',
    list_files: '列目录', search_files: '搜索文件', read_file: '读取文件', write_file: '写入文件', edit_file: '编辑文件', load_skill: '加载 skill',
  };

  function toolIconEl(title) {
    const key = toolKey(title);
    const hit = TOOL_ICONS.find(([re]) => re.test(key));
    return svgIcon(hit ? hit[1] : 'wrench', 13);
  }

  // 行尾状态标记：完成 ✓ / 失败 ✕ / 运行中 spinner / 取消 –（对齐 Orca 的极简状态）
  function statusMarkEl(status) {
    const m = document.createElement('span');
    m.className = 'om-agent-step-mark';
    if (status === 'failed') { m.textContent = '✕'; m.classList.add('is-failed'); }
    else if (status === 'in_progress') m.classList.add('om-spin');
    else if (status === 'cancelled') m.textContent = '–';
    else m.textContent = '✓';
    return m;
  }

  // 步骤列表：parentId 非空的步骤是子智能体内部的工具调用，折叠到对应的 Task 步骤下；
  // 顶部汇总行显示子智能体数量；连续同名已完成步骤聚合为一行「工具 · N 次」（对齐 Orca）
  function agentStepsEl(steps) {
    if (!steps.length) return null;
    const ids = new Set(steps.map((s) => s.id));
    const groups = new Map(); // 父 id -> 子步骤数组
    for (const s of steps) {
      if (s.parentId && ids.has(s.parentId)) {
        if (!groups.has(s.parentId)) groups.set(s.parentId, []);
        groups.get(s.parentId).push(s);
      }
    }
    const list = document.createElement('div');
    list.className = 'om-agent-steps';
    if (groups.size) {
      const head = document.createElement('div');
      head.className = 'om-agent-subagents';
      head.textContent = `运行了 ${groups.size} 个子智能体`;
      list.appendChild(head);
    }
    // 顶层步骤按顺序聚合：连续 completed 且同名工具并入同一 run；其余各自成 run。
    // 带放行说明的步骤（哪条规则让它直接执行 / 跳过）不并——并进「N 次」里说明就被折起来看不见了
    const noted = (run) => run.items.some((s) => s.note);
    const runs = [];
    for (const s of steps) {
      if (s.parentId && ids.has(s.parentId)) continue; // 子智能体内部步骤：归组渲染
      if (groups.has(s.id)) { runs.push({ group: s }); continue; } // Task 父步骤：整组折叠
      const key = toolKey(s.title);
      const last = runs.at(-1);
      if (s.status === 'completed' && !s.note && last && !last.group && last.key === key && !noted(last)) last.items.push(s);
      else runs.push({ key, items: [s] });
    }
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      if (r.group) { list.appendChild(agentGroupEl(r.group, groups.get(r.group.id))); continue; }
      const allDone = r.items.every((s) => s.status === 'completed');
      // 与前一个 run 同名且都已完成 → 并入（子智能体组、未完成步骤、带放行说明的步骤会打断聚合）
      const prev = runs[i - 1];
      if (allDone && !noted(r) && prev && !prev.group && prev.key === r.key && prev.merged !== false && !noted(prev)) {
        prev.items.push(...r.items);
        runs.splice(i, 1);
        i--;
        continue;
      }
      r.merged = allDone;
      list.appendChild(r.items.length > 1 ? agentBurstEl(r) : agentStepEl(r.items[0]));
    }
    const tl = agentTimelineEl(steps);
    if (tl) list.appendChild(tl);
    return list;
  }

  // 聚合行：「Bash · 3 次」可展开看每步明细（明细行各自可再展开输入/结果）
  function agentBurstEl(run) {
    const det = document.createElement('details');
    det.className = 'om-agent-step om-agent-step-burst';
    const head = document.createElement('summary');
    head.appendChild(toolIconEl(run.items[0].title));
    const label = document.createElement('span');
    label.className = 'om-agent-step-title';
    const zh = TOOL_LABELS[run.key.toLowerCase()] || run.key;
    label.textContent = `${zh} ${run.items.length} 次`;
    head.appendChild(label);
    const total = run.items.reduce((a, s) => a + (s.durationMs || 0), 0);
    if (total > 0) head.appendChild(durBadgeEl(total));
    head.appendChild(statusMarkEl('completed'));
    const body = document.createElement('div');
    body.className = 'om-agent-step-children';
    for (const s of run.items) body.appendChild(agentStepEl(s));
    det.append(head, body);
    return det;
  }

  // 子智能体组：Task 调用行做 summary，内部步骤折叠（可再嵌套）
  function agentGroupEl(parent, children) {
    const det = document.createElement('details');
    det.className = 'om-agent-step om-agent-step-group';
    const head = document.createElement('summary');
    head.appendChild(toolIconEl(parent.title));
    const label = document.createElement('span');
    label.className = 'om-agent-step-title';
    label.textContent = parent.title;
    label.title = parent.title;
    const count = document.createElement('span');
    count.className = 'om-agent-step-count';
    count.textContent = `${children.length} 步`;
    head.append(label, count);
    if (parent.durationMs != null) head.appendChild(durBadgeEl(parent.durationMs));
    head.appendChild(statusMarkEl(parent.status));
    const body = document.createElement('div');
    body.className = 'om-agent-step-children';
    if (parent.detail || parent.result) body.appendChild(agentStepEl(parent));
    const ids = new Set(children.map((c) => c.id));
    const nested = new Map();
    for (const c of children) {
      if (c.parentId && ids.has(c.parentId)) {
        if (!nested.has(c.parentId)) nested.set(c.parentId, []);
        nested.get(c.parentId).push(c);
      }
    }
    for (const c of children) {
      if (nested.has(c.id)) body.appendChild(agentGroupEl(c, nested.get(c.id)));
      else if (!(c.parentId && ids.has(c.parentId))) body.appendChild(agentStepEl(c));
    }
    det.append(head, body);
    return det;
  }

  function durBadgeEl(ms) {
    const b = document.createElement('span');
    b.className = 'om-agent-step-dur';
    b.textContent = formatDur(ms);
    return b;
  }

  // 步骤行上的网站规则按钮文字：这条步骤记了 rowAction、且那条规则现在还是同一个方向，才放
  //（规则删掉 / 改成另一档后，旧步骤不再有按钮）。没读到规则表时不放
  function stepRowActionText(step) {
    const ra = step && step.rowAction;
    if (!ra || !siteRuleModes) return '';
    const mode = siteRuleModes[ra.site];
    if (ra.kind === 'site-blocked' && mode === 'block') return '解除禁止';
    if (ra.kind === 'site-allowed' && mode === 'allow') return '撤销';
    return '';
  }

  // 点「撤销 / 解除禁止」：删掉这条规则，重读 + 重画（按钮随之消失，备注行留着）。
  // 删失败不弹对话框，在按钮旁边提示一句，几秒后消失
  async function undoStepRule(ra, btn) {
    if (!ra || btn.disabled) return;
    btn.disabled = true;
    try {
      const r = await removeSiteRule(ra.site);
      if (!r || r.ok !== true) throw new Error('remove failed');
    } catch {
      const tip = document.createElement('span');
      tip.className = 'om-agent-step-tip';
      tip.textContent = '没删掉，请到设置页里删';
      btn.after(tip);
      setTimeout(() => tip.remove(), 4000);
      btn.disabled = false;
      return;
    }
    await refreshSiteRuleModes();
  }

  // 步骤行：无详情时单行；有输入/结果时包 <details> 可展开（textContent 赋值，防注入）
  function agentStepEl(step) {
    const hasDetail = !!(step.detail || step.result);
    const row = document.createElement(hasDetail ? 'details' : 'div');
    row.className = `om-agent-step is-${step.status || 'pending'}`;
    const head = hasDetail ? document.createElement('summary') : row;
    head.appendChild(toolIconEl(step.title));
    const label = document.createElement('span');
    label.className = 'om-agent-step-title';
    label.textContent = step.title;
    label.title = step.title;
    head.appendChild(label);
    // 放行说明（权限闸门写上的：自动放行已开启 / 已按网站规则跳过 …），紧跟标题
    if (step.note) {
      const note = document.createElement('span');
      note.className = 'om-agent-step-note';
      note.textContent = step.note;
      head.appendChild(note);
    }
    // 网站规则的步骤行按钮（「撤销」/「解除禁止」）：备注之后、耗时徽标之前。
    // 只有这条步骤带 rowAction、且那条规则现在还是同一个方向才有
    const actionText = stepRowActionText(step);
    if (actionText) {
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'om-agent-step-action';
      actBtn.textContent = actionText;
      actBtn.addEventListener('click', () => undoStepRule(step.rowAction, actBtn));
      head.appendChild(actBtn);
    }
    if (step.durationMs != null) head.appendChild(durBadgeEl(step.durationMs));
    head.appendChild(statusMarkEl(step.status));
    if (hasDetail) {
      row.appendChild(head);
      const body = document.createElement('div');
      body.className = 'om-agent-step-body';
      if (step.detail) {
        const input = document.createElement('pre');
        input.className = 'om-agent-step-input';
        input.textContent = step.detail;
        body.appendChild(input);
      }
      if (step.result) {
        const res = document.createElement('div');
        res.className = 'om-agent-step-result';
        const cap = document.createElement('div');
        cap.className = 'om-agent-step-cap';
        cap.textContent = '工具结果';
        const pre = document.createElement('pre');
        pre.textContent = step.result;
        res.append(cap, pre);
        body.appendChild(res);
      }
      row.appendChild(body);
    }
    return row;
  }

  // ---- 渲染截断（卡死恢复的兜底）----
  // 巨长消息（多 MB 的提问 / 回答）每次渲染都要全量软换行排版，切换回会话就卡死整框——
  // 输入上限挡不住存量数据，这里按显示层截断：只渲染前 RENDER_MAX_CHARS 字符 + 折叠提示，
  // 存储与发送 / 复制 / 导出仍用全文，任何来源的超长消息都不再拖垮渲染
  const RENDER_MAX_CHARS = 30000;
  function renderBodyInto(el, text, plain = false) {
    if (text && text.length > RENDER_MAX_CHARS) {
      const head = text.slice(0, RENDER_MAX_CHARS);
      if (plain) el.textContent = head; else el.innerHTML = renderMarkdown(head);
      const note = document.createElement('div');
      note.className = 'om-clamp-note';
      note.textContent = `内容过长（共 ${text.length.toLocaleString()} 字符），超出部分已折叠不显示；发送 / 复制 / 导出仍用全文`;
      el.appendChild(note);
      return;
    }
    if (plain) el.textContent = text; else el.innerHTML = renderMarkdown(text);
  }

  // ---- 回滚本轮改动（F4/F5）----
  // 桥每轮 turn 前快照工作区，prompt 响应带 rollbackable 时该轮回答记 meta.agentRollback
  // （bridge 会话 id）。快照只保留最近一份，按钮只画在对话里最新的一条可回滚轮上；
  // 回滚成功记 done 落盘 → 按钮消失、系统提示行带还原计数。旧 bridge 无 session.rollback
  // op（回 bad-op）或快照已不在：toast 说明 + 本界面降级隐藏（不落盘，桥升级后自然恢复）。
  const rollbackHidden = new Set();
  function rollbackUiState(item) {
    const rb = item?.meta?.agentRollback;
    if (!rb || !rb.rollbackable || rb.done || rollbackHidden.has(item.id)) return null;
    const conv = conversations.find((c) => c.id === item.conversationId);
    if (!conv) return null;
    // 从后往前找最新的「可回滚且未回滚」的轮：不是本轮就不画（旧按钮还原的也是最近那轮）
    for (let i = conv.items.length - 1; i >= 0; i--) {
      const it = conv.items[i];
      if (it.meta?.agentRollback?.rollbackable && !it.meta.agentRollback.done) {
        return it.id === item.id ? rb : null;
      }
    }
    return null;
  }

  function rollbackNoteEl(done) {
    const note = document.createElement('div');
    note.className = 'om-rollback-note';
    note.textContent = `已回滚本轮改动：删除新增 ${done.added} 项、还原 ${done.restored} 项。只还原本会话工作区；项目目录与网页操作的改动不受影响。`;
    return note;
  }

  function rollbackRowEl(item, rb) {
    const row = document.createElement('div');
    row.className = 'om-rollback-row';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'om-rollback-btn';
    btn.textContent = '回滚本轮改动';
    btn.addEventListener('click', () => {
      // 行内确认（点掉按钮、原地展开说明 + 确认/取消），不用弹窗
      row.textContent = '';
      const tip = document.createElement('div');
      tip.className = 'om-rollback-tip';
      tip.textContent = '把本会话工作区还原到本轮开始前的快照：删除本轮新增的文件，恢复被修改 / 删除的文件。只还原本会话工作区；项目目录与网页操作的改动不可回滚。';
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'om-rollback-btn is-confirm';
      ok.textContent = '确认回滚';
      ok.addEventListener('click', () => doRollback(item, rb, ok));
      const no = document.createElement('button');
      no.type = 'button';
      no.className = 'om-rollback-btn';
      no.textContent = '取消';
      no.addEventListener('click', () => renderMessages());
      row.append(tip, ok, no);
      ok.focus();
    });
    row.appendChild(btn);
    return row;
  }

  async function doRollback(item, rb, btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const r = await agentClient.rollback(rb.sessionId);
      const done = { added: r?.added ?? 0, restored: r?.restored ?? 0 };
      const rbMeta = { ...rb, done };
      const mem = conversations.find((c) => c.id === item.conversationId)?.items.find((i) => i.id === item.id);
      if (mem) mem.meta = { ...(mem.meta ?? {}), agentRollback: rbMeta };
      await updateConversation(item.conversationId, (c) => {
        const it = c.items.find((i) => i.id === item.id);
        if (it) it.meta = { ...(it.meta ?? {}), agentRollback: rbMeta };
      });
      renderMessages();
      showToast(R.toast, `已回滚本轮改动：删除新增 ${done.added} 项、还原 ${done.restored} 项`);
    } catch (e) {
      const code = e?.code || '';
      const msg = code === 'bad-op' || code === 'protocol-version' ? '当前 bridge 版本太旧，不支持回滚；升级 bridge 后可用'
        : code === 'turn-busy' ? '上一轮还没结束，等它收场再回滚'
        : code === 'no-session' ? 'bridge 会话已不在（可能重启过），无法回滚'
        : code === 'no-snapshot' ? '没有可回滚的快照'
        : `回滚失败：${e?.message || e}`;
      showToast(R.toast, msg, 'error');
      // busy 只是「现在不行」：按钮留着下次再点；其余（旧桥 / 无快照 / 会话没了）降级隐藏
      if (code !== 'turn-busy') rollbackHidden.add(item.id);
      renderMessages();
    }
  }

  function messageEl(item) {
    const wrap = document.createElement('div');
    wrap.className = `om-msg om-msg-${item.type}`;
    wrap.dataset.itemId = item.id;
    if (item.type === 'question') {
      if (item.meta?.kind) wrap.appendChild(chipEl(item.meta));
      if (item.meta?.attachments?.length) wrap.appendChild(attachmentChipsEl(item.meta.attachments));
      // 网页总结：prompt 里整页正文只以「一行指令 + 折叠原文」呈现，长页面不再刷屏。
      // content 本身不动——发给模型 / 复制 / 导出 / 追问历史用的都是全文
      if (item.meta?.kind === 'page-summary') {
        const cap = document.createElement('div');
        cap.className = 'om-body om-summary-cap';
        cap.textContent = '总结这个网页';
        const det = document.createElement('details');
        det.className = 'om-agent-thought om-summary-src';
        const sum = document.createElement('summary');
        sum.textContent = `网页正文 · ${item.meta.chars || item.content.length} 字`;
        const src = document.createElement('div');
        src.className = 'om-agent-thought-body';
        renderBodyInto(src, item.content, true);
        det.append(sum, src);
        wrap.append(cap, det);
        return wrap;
      }
      const body = document.createElement('div');
      body.className = 'om-body';
      renderBodyInto(body, item.content, true);
      wrap.appendChild(body);
      return wrap;
    }
    // answer：头部统一 om-msg-head（二十五轮）——品牌帆形头像 + 名称（om-meta 原样保留）+ 时间；
    // 用户消息不带头像，不加头
    const head = document.createElement('div');
    head.className = 'om-msg-head';
    const avatar = document.createElement('span');
    avatar.className = 'om-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.appendChild(svgIcon('logo', 13));
    head.appendChild(avatar);
    const meta = document.createElement('div');
    meta.className = 'om-meta';
    meta.textContent = item.model || '助手';
    const agentMeta = item.meta?.agent;
    if (agentMeta) {
      // 轮级统计：总耗时（result.duration_ms）与费用（total_cost_usd）
      const stats = [];
      const dur = formatDur(agentMeta.durationMs);
      if (dur) stats.push(`已工作 ${dur}`);
      if (typeof agentMeta.costUSD === 'number' && agentMeta.costUSD > 0) {
        stats.push(`$${agentMeta.costUSD < 0.01 ? agentMeta.costUSD.toFixed(4) : agentMeta.costUSD.toFixed(2)}`);
      }
      if (stats.length) {
        const tag = document.createElement('span');
        tag.className = 'om-meta-stats';
        tag.textContent = stats.join(' · ');
        meta.appendChild(document.createTextNode(' · '));
        meta.appendChild(tag);
      }
    }
    head.appendChild(meta);
    // 时间（二十五轮）：今天只给 时:分，更早带 M月D日；完整时间在 title
    const at = item.createdAt ? new Date(item.createdAt) : null;
    if (at && !Number.isNaN(at.getTime())) {
      const hm = at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      const today = new Date();
      const t = document.createElement('span');
      t.className = 'om-msg-time';
      t.textContent = at.toDateString() === today.toDateString() ? hm : `${at.getMonth() + 1}月${at.getDate()}日 ${hm}`;
      t.title = at.toLocaleString('zh-CN');
      head.appendChild(t);
    }
    wrap.appendChild(head);
    if (item.meta?.agent) {
      const st = stateFromMeta(item.meta.agent);
      const plan = agentPlanEl(st.plan);
      const thought = agentThoughtEl(st.thought);
      const steps = agentStepsEl([...st.steps.values()]);
      if (plan) wrap.appendChild(plan);
      if (thought) wrap.appendChild(thought);
      if (steps) wrap.appendChild(steps);
    }
    // LLM 任务模式的工具步骤：与 agent 步骤同一套渲染（克隆后回放，不改写已存记录）
    if (item.meta?.tools?.steps?.length) {
      const st = stateFromMeta(structuredClone({ steps: item.meta.tools.steps }));
      const steps = agentStepsEl([...st.steps.values()]);
      if (steps) wrap.appendChild(steps);
    }
    const body = document.createElement('div');
    body.className = 'om-body markdown';
    renderBodyInto(body, item.content);
    wrap.appendChild(body);
    if (item.error) {
      const err = document.createElement('div');
      err.className = 'om-error';
      err.textContent = `出错：${item.error}`;
      wrap.appendChild(err);
    } else if (item.stopped) {
      const tag = document.createElement('div');
      tag.className = 'om-stopped';
      tag.textContent = '已停止';
      wrap.appendChild(tag);
    }
    // 回滚本轮改动（F4/F5）：done 的画系统提示行（还原计数）；最新一条可回滚轮画按钮
    if (item.meta?.agentRollback?.done) wrap.appendChild(rollbackNoteEl(item.meta.agentRollback.done));
    else if (rollbackUiState(item)) wrap.appendChild(rollbackRowEl(item, item.meta.agentRollback));
    // 尾部动作行（对齐 Orca）：复制整条回答的 Markdown 原文；回到本轮提问的位置。
    // 流式期间由 CSS 隐藏（.om-streaming），轮结束 renderMessages 重建后出现
    wrap.appendChild(answerActionsEl(item));
    return wrap;
  }

  // 剪贴板兜底：聊天卡是嵌在宿主页里的扩展源 iframe，宿主页的
  // Permissions-Policy 会挡 Clipboard API（报 permissions policy has blocked），
  // 此时退回 execCommand；独立聊天页/原生侧边栏不受影响
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* 走兜底 */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }

  function answerActionsEl(item) {
    const actions = document.createElement('div');
    actions.className = 'om-msg-actions';
    const copyBtn = document.createElement('button');
    copyBtn.className = 'om-msg-act';
    copyBtn.title = '复制 Markdown';
    copyBtn.setAttribute('aria-label', '复制 Markdown');
    copyBtn.appendChild(svgIcon('copy', 13));
    copyBtn.addEventListener('click', async () => {
      if (await copyText(item.content || '')) showToast(R.toast, '已复制 Markdown');
      else showToast(R.toast, '复制失败：页面限制了剪贴板', 'error');
    });
    const upBtn = document.createElement('button');
    upBtn.className = 'om-msg-act';
    upBtn.title = '回到该问题';
    upBtn.setAttribute('aria-label', '回到该问题');
    upBtn.appendChild(svgIcon('arrowUp', 13));
    upBtn.addEventListener('click', () => {
      const q = item.parentItemId && R.column.querySelector(`[data-item-id='${item.parentItemId}']`);
      if (!q) return;
      // 语义同用户上滚翻历史：暂停贴底跟随、浮出「最新」按钮
      scrollPinned = false;
      R.jump.hidden = false;
      q.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    actions.append(copyBtn, upBtn);
    return actions;
  }

  // 无供应商时的引导卡：只在 LLM 引擎下提示，agent 引擎不需要供应商
  function emptyCardEl() {
    const card = document.createElement('div');
    card.className = 'om-empty-card';
    const title = document.createElement('div');
    title.className = 'om-empty-title';
    title.textContent = 'LLM 引擎需要先配置供应商';
    const desc = document.createElement('div');
    desc.className = 'om-empty-desc';
    desc.textContent = '两条路任选：打开设置，填入任意 OpenAI 或 Anthropic 兼容的 Base URL 和 API Key；或者把顶栏引擎切到 Agent，用本机 Claude Code 等登录态聊天，无需任何 Key。网页总结与翻译仍走 LLM 供应商。';
    const btn = document.createElement('button');
    btn.id = 'om-empty-settings';
    btn.className = 'om-empty-btn';
    btn.textContent = '打开设置';
    btn.addEventListener('click', openSettings);
    card.append(title, desc, btn);
    return card;
  }

  // Agent 引擎无可用 agent 时的引导卡：新会话默认引擎就是 agent，没装 bridge 的
  // 首启用户缺这张卡时只能靠发送后的 toast 猜原因。bridge 未连 / 已连但没登录两种形态
  function agentEmptyCardEl() {
    const connected = !agentsError && agentsCacheAt > 0;
    const card = document.createElement('div');
    card.className = 'om-empty-card';
    const title = document.createElement('div');
    title.className = 'om-empty-title';
    title.textContent = connected ? '还没有已登录的 agent' : 'Agent 引擎需要本机 bridge';
    const desc = document.createElement('div');
    desc.className = 'om-empty-desc';
    desc.textContent = connected
      ? 'bridge 已连接，但未检测到已登录的 Claude Code / Codex。在本机终端完成一次对应 CLI 的登录后回到这里；也可以在设置页配置供应商后，把顶栏引擎切到 LLM。'
      : 'Agent 引擎经本机 bridge 进程调用已登录的 Claude Code / Codex，不消耗 API Key。两条路任选：在设置页点「启动 bridge」（或双击 bridge 目录的 start.bat）；或在设置页配置任意 OpenAI / Anthropic 兼容供应商后，把顶栏引擎切到 LLM。';
    const btn = document.createElement('button');
    btn.id = 'om-empty-agent-settings';
    btn.className = 'om-empty-btn';
    btn.textContent = '打开设置';
    btn.addEventListener('click', openSettings);
    card.append(title, desc, btn);
    return card;
  }

  // 空会话建议 chips（二十五轮引入，三十六轮起点击即发送）：填入后走与发送按钮 / Enter
  // 完全同一条 send() 链——上下文 chip、附件、站点规则、流式与占用守卫全在链上，不复制发送逻辑。
  // 文案与真实能力对齐——有页面上下文给页面向，没有给通用向。引导卡在场时不出（同一位置两套会挤）
  function suggestChipsEl(conv) {
    const box = document.createElement('div');
    box.className = 'om-suggest';
    const label = document.createElement('div');
    label.className = 'om-suggest-label';
    label.textContent = '可以试试';
    box.appendChild(label);
    const row = document.createElement('div');
    row.className = 'om-suggest-row';
    const hasPage = !!(conv?.pageCtx?.text);
    const items = hasPage
      ? ['总结这个网页的要点', '这篇文章的目标读者是谁？', '提炼文中可执行的建议']
      : ['帮我写一封请假邮件', '用一句话解释什么是 HTTP', '你能帮我做什么？'];
    for (const text of items) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'om-suggest-chip';
      chip.textContent = text;
      chip.addEventListener('click', () => {
        R.input.value = text;
        autoGrow();
        R.input.focus();
        send(); // 点击即发送。守卫拦下时 send() 不清输入框，文本原地保留——等同旧「只填不发」当兜底回填
      });
      row.appendChild(chip);
    }
    box.appendChild(row);
    return box;
  }

  function renderMessages() {
    const conv = conversations.find((c) => c.id === currentId);
    R.column.innerHTML = '';
    const guiding = (providersEmpty && currentEngine() === 'llm') || agentEmptyVisible();
    if (providersEmpty && currentEngine() === 'llm') R.column.appendChild(emptyCardEl());
    else if (agentEmptyVisible()) R.column.appendChild(agentEmptyCardEl());
    renderCtxRow();
    if (!conv) return;
    // 空会话建议 chips：只在会话真空着、且没有引导卡占位时出现
    if (!conv.items?.length && !guiding) R.column.appendChild(suggestChipsEl(conv));
    for (const item of conv.items) R.column.appendChild(messageEl(item));
    R.messages.scrollTop = R.messages.scrollHeight;
    scrollPinned = true;
    R.jump.hidden = true;
  }

  // 滚动跟随：贴底时流式自动滚，用户上滚翻历史即停（浮出「最新」按钮，点按回底恢复）
  let scrollPinned = true;
  R.messages.addEventListener('scroll', () => {
    const m = R.messages;
    const atBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 40;
    if (atBottom !== scrollPinned) {
      scrollPinned = atBottom;
      R.jump.hidden = atBottom;
    }
  }, { passive: true });
  R.jump.addEventListener('click', () => {
    scrollPinned = true;
    R.jump.hidden = true;
    R.messages.scrollTo({ top: R.messages.scrollHeight, behavior: 'smooth' });
  });

  function setStreamingUi(on) {
    // agent 轮发送按钮保持「发送」：消息进队列轮转发出；停止走独立的 #om-stop。
    // LLM 轮维持「发送 ⇄ 停止」一体按钮
    const agent = on && streaming?.kind === 'agent';
    R.send.classList.toggle('om-streaming', !!on && !agent);
    R.send.querySelector('.om-send-text').textContent = on && !agent ? '停止' : '发送';
    R.stop.hidden = !agent;
  }

  function setBusyUi() {
    const busy = !!streaming || translating;
    const occupied = occupancy.isOccupied(currentId); // 占用只拦写：重生成 / 删除禁用，导出照常
    R.regenBtn.disabled = busy || occupied;
    R.delBtn.disabled = busy || occupied;
    R.exportBtn.disabled = busy || exporting || !hasExportableItems();
  }

  // 导出需要会话里已有内容；空会话按钮置灰
  function hasExportableItems() {
    return !!(conversations.find((c) => c.id === currentId)?.items?.length);
  }

  // ---- 流式控制 ----
  // 存储写入串行化 + 节流：增量期间 500ms 一写（内存 localContent 是权威值），
  // 结束/停止/出错强制落盘。并发 updateConversation 会互相覆盖丢字，必须排队。
  // sel = { providerId, model }：随会话记住，发送时精确路由到该供应商。
  // opts.temperature：调用级覆盖（PDF 翻译要 0），透传 streamChat overrides。
  // 会话 llmMode='tools' 时走任务模式：工具循环（tool-loop.js）+ 浏览器工具，步骤与 agent 同款渲染。
  async function runAssistantTurn(conv, userItem, sel, opts = {}) {
    const toolsMode = conv.llmMode === 'tools';
    // 本轮是否在自动放行下开始（session 键现读，存储为准）：存的是确认过的引擎大类，
    // 与本轮引擎大类对上才算开；生效档位与切回停轮都用它
    const turnKind = await readBypassFresh(conv.id);
    const turnBypass = turnKind === 'llm';
    let permMode = 'default'; // 任务轮生效权限档：toolsMode 分支里每轮读（bypass/acceptEdits 贯通工具审批）
    // 用户亲手发起的这一轮所在的网站（siteKey 归一；空 = 不是从网页上发起的）：闸门据此放行
    // 本轮只读工具读这个被禁止的网页本身。声明在函数层——闸门的构造在另一个 toolsMode 块里
    let userSite = '';
    // 截图外发（r37）：本轮共享状态袋（capture_viewport 的额度记账 shotUsed，经 runToolLoop
    // 透传给工具）与确认卡「接收方」一行（当前对话的模型）。只在 toolsMode 分支里赋值
    let turnState = null;
    let turnReceiver = '';
    // 任务轮的正文只是展示层（各段文本拼起来的渲染稿）：真实上下文是持久化的消息轨迹
    // （工具调用 + 工具结果 + 各段正文）。回传轨迹而不是纯文本，「继续」与追问才能带着
    // 已做过的工具结果接着做——否则模型看不到自己做过什么，整个任务从零重来，步数永远不够
    let history = [];
    for (const i of conv.items) {
      if (i.type === 'question') { history.push({ role: 'user', content: i.content }); continue; }
      if (i.error) continue;
      // 轨迹优先于正文：任务轮的真实上下文是轨迹里的工具调用 + 结果 + 各段正文；
      // 纯工具轮正文可以为空，只回传正文会丢掉整段任务进度
      const trail = i.meta?.tools?.trail;
      if (Array.isArray(trail) && trail.length) history.push(...trail);
      else if (i.content) history.push({ role: 'assistant', content: i.content });
    }
    // 旧版本停止的工具轮可能存下「assistant 带工具调用却没有结果消息」的残缺轨迹（协议
    // 要求每个 tool_call_id 都有响应，缺了整轮请求被服务端 400 拒掉）：拼装后统一修复
    history = repairToolTrail(history);
    // 网页上下文：LLM 引擎无状态，每轮请求都注入 system 消息（chip 上可移除）
    if (conv.pageCtx) history.unshift({ role: 'system', content: pageCtxPrompt(conv.pageCtx) });
    let tools = BROWSER_TOOLS;
    if (toolsMode) {
      // 本机知识库（浏览器授权）：文件读写工具 + 说明型 skill（.vela/skills/*/SKILL.md）
      const roots = await grantedRoots(conv, { bridge: true });
      const skills = roots.length ? await discoverSkills(roots).catch(() => []) : [];
      tools = [...BROWSER_TOOLS, ...createFsTools(roots, skills)];
      // 自带 system 时 streamChat 不再注入设置页全局 System Prompt，这里一并带上；
      // 步数上限每轮发送读当前值：模块变量只在初始化时刷新，设置页把 12 调到 50 后
      // 已开着的聊天窗仍会按 12 中止任务（storage.onChanged 不监听 llmSettings）
      const settings = await loadSettings();
      toolMaxSteps = Number(settings.chat?.toolMaxSteps) || 12;
      // 截图外发（r37）：每轮一个状态袋（capture_viewport 在上面记额度），确认卡的
      // 「接收方」一行按会话路由到的供应商 / 模型写。r42 导航守卫也挂在袋上（TRD §3.8）。
      // 接回条件收窄（B14）：只有真「继续」类消息（exact 匹配，见 isContinuationText）才接回
      // 上一轮 max_steps 暂停留下的守卫（三本账）；其余一律新实例——同会话里的全新任务
      // 不继承上一任务的禁试 URL / 失败计数 / 新标签页额度 / 待验证动作。判定不了按新任务算
      const pausedGuard = navGuards.get(conv.id);
      const isContinuation = pausedGuard?.paused && isContinuationText(userItem?.content);
      // r43 A：放弃续轮 / 新任务 → dispose 旧守卫（释放探针、窗口内实例终判，不悬挂）
      if (pausedGuard?.guard && !isContinuation && typeof pausedGuard.guard.dispose === 'function') pausedGuard.guard.dispose();
      const navGuard = isContinuation ? pausedGuard.guard : createNavGuard({ getTab: guardGetTab });
      navGuards.delete(conv.id);
      if (isContinuation && typeof navGuard.resume === 'function') navGuard.resume(); // r43 A：续轮 resume（按原 windowDeadlineTs，不重开窗口）
      turnState = { shotUsed: 0, navGuard };
      const prov = settings.providers.find((p) => p.id === sel.providerId);
      turnReceiver = `${sel.model}${prov?.name ? `（${prov.name}）` : ''}`;
      // 生效权限档走唯一算法（perm-mode.js）：自动放行按 session 键现读；会话档位只认
      // default / acceptEdits；设置页默认归一（存过的 bypassPermissions 读作每步审批）。
      // 每轮读当前值，设置页改默认档对已开会话的下一轮生效
      permMode = effectivePermMode({ bypassEngine: turnKind, engine: 'llm', convMode: conv.permissionMode, defaultMode: settings.agentBridge?.permissionMode });
      // 用户亲手发起的这一轮（划词提问、总结此页、页面追问，userItem.meta.url 带着所在网页）：
      // 这一轮里只读工具可以读这个被禁止的网页本身——人自己就在页面上；有副作用的操作照常受
      // 规则约束。只这一轮、只这一个网站有效
      userSite = siteKey(String(userItem.meta?.url || ''));
      history.unshift({ role: 'system', content: [TOOLS_SYSTEM_PROMPT, fsSystemPrompt(roots, skills), settings.defaults?.systemPrompt].filter(Boolean).join('\n\n') });
    } else {
      // 问答模式不调工具：知识库文本读成 system 上下文；PDF 转附件挂在最近一条 user 消息上
      //（不能挂 system——anthropic 适配器会整体丢弃 system 消息，附件只能随 user 走）。
      // 每轮重读重挂：字节在知识库快照 / 句柄里持久存在，追问自动带上
      const kb = await llmKbContext(conv);
      if (kb.text) history.unshift({ role: 'system', content: kb.text });
      if (kb.attachments?.length) {
        const lastUser = [...history].reverse().find((m) => m.role === 'user');
        if (lastUser) lastUser.attachments = kb.attachments;
      }
      // 截图 / 图片附件（三十轮）：同 PDF 附件挂最近一条 user 消息随当轮请求走
      //（不能挂 system——anthropic 适配器会整体丢弃 system 消息）。base64 只进请求，
      // 不落 storage；追问不带图（每轮只挂本轮发来的图片）
      if (opts.turnImages?.length) {
        const lastUser = [...history].reverse().find((m) => m.role === 'user');
        if (lastUser) lastUser.attachments = [...(lastUser.attachments || []), ...opts.turnImages];
      }
    }

    conv.llmProviderId = sel.providerId;
    conv.llmModel = sel.model;
    const answer = newAssistantItem(conv.id, userItem.id, sel.model);
    if (toolsMode) answer.meta = { tools: { steps: [] } };
    conv.items.push(answer);
    await saveConversations(conversations);
    renderMessages();
    setBusyUi();

    let localContent = '';
    let localError = '';
    let localSteps = null; // 任务模式：工具步骤（持久化到 answer.meta.tools）
    let localTrail = null; // 任务模式：本轮消息轨迹（assistant 工具调用 + 工具结果 + 各段正文）
    let lastPersist = 0;
    let writeChain = Promise.resolve();
    const persist = () => {
      // 内存真值同步（第十九轮，TRD §4.6）：帧内容此前只在闭包 localContent 与存储副本之间
      // 流动，内存会话对象不跟着走。写满时存储写不进、收尾整表重载被「未保存并回」拦下，
      // 内存对象就是唯一真源——重试的差量写（比内存与基线）与界面重渲染都靠它；保存成功时
      // 收尾重载换回权威快照，这里的同步不留偏差
      const mem = conversations.find((c) => c.id === conv.id)?.items.find((i) => i.id === answer.id);
      if (mem) {
        mem.content = localContent;
        mem.error = localError;
        if (localSteps) mem.meta = { ...(mem.meta || {}), tools: { steps: localSteps, ...(localTrail ? { trail: localTrail } : {}) } };
      }
      writeChain = writeChain.then(() =>
        updateConversation(conv.id, (c) => {
          const it = c.items.find((i) => i.id === answer.id);
          if (!it) return;
          it.content = localContent;
          it.error = localError;
          if (localSteps) it.meta = { ...(it.meta || {}), tools: { steps: localSteps, ...(localTrail ? { trail: localTrail } : {}) } };
        }),
      );
      return writeChain;
    };
    const persistThrottled = () => {
      const now = Date.now();
      if (now - lastPersist >= PERSIST_THROTTLE_MS) {
        lastPersist = now;
        persist();
      }
    };
    const persistNow = async (patchStopped = false) => {
      if (patchStopped) {
        const mem = conversations.find((c) => c.id === conv.id)?.items.find((i) => i.id === answer.id);
        if (mem) mem.stopped = true;
        writeChain = writeChain.then(() =>
          updateConversation(conv.id, (c) => {
            const it = c.items.find((i) => i.id === answer.id);
            if (it) it.stopped = true;
          }),
        );
      }
      lastPersist = 0;
      await persist();
    };

    const bodyEl = () => R.column.querySelector(`[data-item-id='${answer.id}'] .om-body`);
    // 任务模式的实时步骤区：插在正文前，步骤变化时整块重建（步骤数有限，开销可忽略）
    const toolState = toolsMode ? createTurnState() : null;
    let stepsDirty = false;
    const liveStepsEl = () => {
      const wrap = R.column.querySelector(`[data-item-id='${answer.id}']`);
      if (!wrap) return null;
      let box = wrap.querySelector('.om-llm-steps');
      if (!box) {
        box = document.createElement('div');
        box.className = 'om-llm-steps';
        wrap.insertBefore(box, wrap.querySelector('.om-body'));
      }
      return box;
    };
    let raf = 0;
    const flush = () => {
      raf = 0;
      if (stepsDirty && toolState) {
        stepsDirty = false;
        const box = liveStepsEl();
        const steps = box && agentStepsEl([...toolState.steps.values()]);
        box?.querySelector('.om-agent-steps')?.remove();
        if (steps) box.prepend(steps);
      }
      const el = bodyEl();
      if (el) {
        renderBodyInto(el, localContent);
        if (scrollPinned) R.messages.scrollTop = R.messages.scrollHeight;
      }
    };
    const scheduleFlush = () => {
      if (!raf) raf = requestAnimationFrame(flush);
    };

    const abort = new AbortController();
    // kind:'llm' + convId/bypass：pagehide 按它中止；关自动放行按 convId+bypass 决定停不停这轮
    streaming = {
      kind: 'llm',
      convId: conv.id,
      bypass: turnBypass,
      abort,
      flushNow: flush,
      persistStopped: async () => {
        abort.abort();
        await persistNow(true);
      },
    };
    notifyHostTask('running');
    // 发送按钮切成「停止」：流式期间点它是停止本轮（旧版漏了这句，按钮仍显示「发送」，
    // 用户以为在发新消息，实际把正在生成的回答停掉了）
    setStreamingUi(true);
    const answerWrap = R.column.querySelector(`[data-item-id='${answer.id}']`);
    answerWrap?.classList.add('om-streaming');

    // 准备阶段里自动放行被关掉了（上面读键时这一轮还按开着算）：请求还没发出去，就地按
    // 「停止」收场，不留一个放行下没人看管的轮
    if (turnBypass && (await readBypassFresh(conv.id)) !== 'llm') {
      await stopLlmTurn();
      return;
    }

    // 既有权限闸门（r42 起由组合闸门在守卫结论之后调用）：构造一次，每工具调用一次
    const permGate = createPermGate({
      getMode: () => permMode,
      isAllowed: (name) => toolAllow.get(conv.id)?.has(name) === true,
      getSiteState,
      touchSiteRule,
      ...(userSite ? { userSite } : {}),
    });

    let finished = false;
    try {
      if (toolsMode) {
        const result = await runToolLoop({
          messages: history,
          tools,
          maxSteps: toolMaxSteps,
          signal: abort.signal,
          state: turnState, // capture_viewport 的本轮额度袋（循环只透传，不读写）
          callModel: async ({ messages, tools, signal, onText }) => {
            const out = {};
            await streamChat({
              messages,
              tools,
              model: sel.model,
              providerId: sel.providerId,
              signal,
              onDelta: (d) => {
                if (d.error) out.error = d.error.message || JSON.stringify(d.error);
                else if (d.text) onText(d.text);
                if (d.finished && d.toolCalls) out.toolCalls = d.toolCalls;
              },
            });
            return out;
          },
          // 权限闸门：每个工具调用先判（红线 > 网站规则 > 档位 > 本对话不再询问），结论决定直接执行 /
          // 普通审批卡 / 红线卡 / 不执行。档位一轮读一次；「本对话不再询问」是勾在审批卡上的那份。
          // r42 导航守卫：gate 链第一步 resolveTarget 算调用级目标（同一 target 贯穿守卫→facts→
          // judge→run，§3.8），守卫结论优先于权限判定（returned 终局 / 禁试 URL / 阻断范围 /
          // 待确认复核 / 重试超限）；守卫自己出错按「全拒」收口——每个工具都拒，不悄悄放行
          gate: async ({ tool, args, bag }) => {
            // 守卫挂在状态袋上（§3.8：守卫实例在上方 toolsMode 声明块里构造，作用域到不了这里，
            // 经 bag 贯穿；袋上没有守卫 = 接线断了，按「全拒」同款收口，不悄悄放行）
            const guard = bag && bag.navGuard;
            let target = null;
            try {
              // 第三参把守卫交给 resolveTarget（r42 最小修复 P0-2）：隐式解析认任务目标页——
              // 判定与执行共用同一个解析结果，同页不变量不变
              target = await resolveTarget(tool, args, guard);
              if (bag) bag.target = target;
              if (!guard) throw new Error('导航守卫不在状态袋上');
              const gv = await guard.gateTool({ tool, args, target });
              if (gv) return gv;
            } catch {
              return { action: 'block', reason: 'guard-error', message: NAV_MESSAGES.guardError };
            }
            // r42 §3.8：nav = 任务级导航守卫，工具 facts（type_text 写前探针的代次 / ref 身份分类）要查它
            return permGate({ tool, args, target, nav: guard });
          },
          // 走到这里的都是闸门要问的（含闸门自己出错时按「问」收口的）：自动放行 / 自动接受编辑的放行
          // 在闸门里判，这里不再按档位拦一道
          approve: (req) => askToolApproval(conv.id, answer.id, { ...req, receiver: turnReceiver }, abort.signal),
          onEvent: (e) => {
            applyEvent(toolState, e);
            // 闸门的放行说明与网站规则的步骤行按钮数据挂在步骤上（render.js 只认它自己那几个
            // 字段，note / rowAction 得这里补；随 localSteps 一起持久化，离线回放还在）
            if (e.kind === 'tool_call_update' && (e.note || e.rowAction)) {
              const step = toolState.steps.get(e.id);
              if (step) {
                if (e.note) step.note = e.note;
                if (e.rowAction) step.rowAction = e.rowAction;
              }
            }
            localContent = toolState.content;
            if (toolState.changed.steps) {
              stepsDirty = true;
              localSteps = [...toolState.steps.entries()].map(([id, s]) => ({ ...s, id }));
            }
            markRendered(toolState);
            persistThrottled();
            scheduleFlush();
          },
        });
        if (result.stopReason === 'error') {
          // r37 §六：带截图的请求发送失败（400 / 413 等）——本轮已执行的工具调用与文本结果
          // 原样保留（轨迹照常落 meta），错误整句换成一次性说明（循环已停：不重放已执行的
          // 操作、不自动换供应商、不重试截图）；没带图的轮维持原有错误文案不变
          const shotTrail = result.messages.slice(history.length).some((m) => m.role === 'tool' && (m.attachments || []).some((a) => a.kind === 'image'));
          localError = shotTrail
            ? `图片未能被模型可靠识别（${result.error}）。已执行的操作与已取得的文本结果保留在上方，可直接继续提问。`
            : result.error;
        } else if (result.stopReason === 'max_steps') {
          // r43 A max_steps 时序（D1）：先 pause（账本与额度原样保留，在途探针不打断）——
          // 「保存正文」在这之后；不 settleAsync（窗口不终判），「继续」resume 接回。
          // 组合逻辑在 finishNavTurn（nav-guard.js 导出，verify-nav-ledger-qa 同源共用）
          await finishNavTurn(turnState?.navGuard, 'max_steps');
          localContent += `${localContent ? '\n\n' : ''}> 已达到单轮最多 ${toolMaxSteps} 步工具调用，任务暂停。回复「继续」可从中断处接着做，或在设置页调大步数上限（已开的聊天窗即时生效）。`;
          // 「继续」=同一任务延续（owner 2026-12-28 裁决③）：守卫三本账跨轮保留，下一轮接回
          navGuards.set(conv.id, { guard: turnState?.navGuard, paused: true });
        }
        // r42 导航守卫收尾结算（TRD §3.8；r43 A 改走 settleAsync，D1 时序）：'end' 收尾但
        // 守卫状态不干净（阻断态 / 未解除的待验证动作 / 未闭环失败 / 待确认导航）→ 机器交还
        // 结果在此渲染并持久化；stopReason 'returned'（守卫 terminal block / B12 终态停轮）也在
        // 此结算——五字段 JSON 的唯一正文通道就是这里（B13①：进正文并持久化，不靠步骤详情；
        // finish 写进工具结果的同一份 JSON 只落在步骤行 / 轨迹里，两者同源不矛盾）。
        // settleAsync 幂等：先等在途候选探针（剩余窗口预算内）→ 窗口内全部实例终判 → 任务级
        // 判定；实例级 returned/cancelled 不触任务终态，任务终态只由这里的返回值驱动（D1 分离）。
        // 收尾组合（max_steps → pause 不结算、其余 → settleAsync）在 finishNavTurn 一处收口
        const navSettled = await finishNavTurn(turnState?.navGuard, result.stopReason);
        if (navSettled && navSettled.terminal === 'returned' && navSettled.message) {
          localContent += `${localContent ? '\n\n' : ''}${navSettled.message}`;
        }
        // 本轮新增的消息轨迹落 meta：下一轮（「继续」/追问）原样回传，模型才接得上进度。
        // base64 附件不落 storage（体积大且只在本轮在途有效），其余原样保留（结果已在
        // 工具循环里按 24K 上限截断）
        const trail = result.messages.slice(history.length);
        if (trail.length) {
          localTrail = trail.map((m) => {
            if (!m.attachments) return m;
            const { attachments, ...rest } = m;
            return rest;
          });
        }
      } else {
        await streamChat({
          messages: history,
          model: sel.model,
          providerId: sel.providerId,
          overrides: opts.temperature != null ? { temperature: opts.temperature } : undefined,
          signal: abort.signal,
          onDelta: (d) => {
            if (d.error) {
              localError = d.error.message || JSON.stringify(d.error);
              persistNow();
            } else if (d.text) {
              localContent += d.text;
              persistThrottled();
              scheduleFlush();
            }
            if (d.finished && !finished) finished = true;
          },
        });
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        localError = err.message || String(err);
        await persistNow();
      }
    }
    if (!finished) finished = true; // abort / adapter 提前返回
    await persistNow();
    if (raf) cancelAnimationFrame(raf);
    answerWrap?.classList.remove('om-streaming');
    flush();
    streaming = null;
    notifyHostTask('done');
    setStreamingUi(false);
    setBusyUi();
    // 收尾重载是存储兜底。但重载 await 期间可能已有新发送把提问推进内存版（按钮一恢复
    // 可点，点击立刻走 send()）——存储快照不含那条消息，整表换过去会把刚发出的提问从
    // DOM 和后续落盘里洗掉（吞发送竞态的根子）。等待期 preparing 有增量就保持内存版
    const basePreparing = preparing;
    const fresh = await loadConversations();
    if (preparing === basePreparing) conversations = keepUnsavedConvs(fresh); // 没存上的会话留在内存（TRD §4.6）
    renderConvList();
    renderMessages();
  }

  // ---- agent turn：bridge 会话 + 事件流渲染 + 审批卡 ----
  // 与 runAssistantTurn 同一套持久化纪律：内存权威、写入串行化、500ms 节流、结束强制落盘。
  // 渲染调度走 turn-scheduler（r43 B 包）：rAF 竞速去重 / 旧轮回调隔离 / 隐藏页可见性补渲染，
  // pending 标志与正文兜底定时器纳入轮生命周期（begin/end）
  const agentScheduler = createTurnScheduler({
    bodyMs: BODY_RENDER_MS,
    flush: () => flushAgentTurn(),
  });
  // 审批响应锁（r43 B 包）：requestId → 'open'|'sent'|'locked'。最多发送一次（验收 7f）：
  // 只有 open 可发；发送后结果未知保持 sent；恢复核验期间一律 locked（S12，verifying 全局开关）
  const permRespond = createPermRespondTable({ verifying: () => permRecoveryVerifying });
  let permRecoveryVerifying = false; // 恢复核验进行中：审批卡先出禁用态，对账完成后开放
  let permRecoveryGen = 0; // R3-06：恢复代次——只有最新一次恢复操作可以结束核验（旧操作换代后收尾不清开关）

  function scheduleAgentFlush() {
    // r43 B08：待渲染标志在调度时落地——此前只在 flushAgentTurn 进入时才从 state.changed
    // 复制，隐藏页 rAF 悬挂时兜底竞速回查 anyPending 看到全空、永不接管。审批事件
    //（permission_request）走的就是这条路径：卡片渲染不依赖 flush 先跑过一次
    const at = agentTurn;
    if (at) {
      const c = at.state.changed;
      const flags = agentScheduler.flags;
      if (c.content) flags.content = true;
      if (c.thought) flags.thought = true;
      if (c.steps) flags.steps = true;
      if (c.meta) flags.meta = true;
    }
    agentScheduler.schedule();
  }

  function scheduleBodyCatchup() {
    agentScheduler.scheduleBodyCatchup();
  }

  function flushAgentTurn() {
    if (!agentTurn) return;
    const { state, liveEl, answer } = agentTurn;
    const wrap = R.column.querySelector(`[data-item-id='${answer.id}']`);
    if (!wrap) return;
    const c = state.changed;
    const flags = agentScheduler.flags;
    if (c.content) flags.content = true;
    if (c.thought) flags.thought = true;
    if (c.steps) flags.steps = true;
    if (c.meta) flags.meta = true;
    markRendered(state);
    let touched = false;
    // 思考/步骤/审批卡按各自事件到达重建——文本增量帧完全不碰这三块。
    // 步骤整块重建仍是 O(n)，但每轮只发生 ~步骤数次，不再逐 token 触发
    if (flags.thought || flags.steps || flags.meta) {
      // 重建前记下时间线的展开态：整块重建不把用户手动展开的时间线折回去
      const tlOpen = liveEl.querySelector('.om-timeline')?.open ?? null;
      liveEl.querySelector('.om-agent-live-top')?.remove();
      const top = document.createElement('div');
      top.className = 'om-agent-live-top';
      const plan = agentPlanEl(state.plan);
      const thought = agentThoughtEl(state.thought, true);
      const steps = agentStepsEl([...state.steps.values()]);
      if (plan) top.appendChild(plan);
      if (thought) top.appendChild(thought);
      if (steps) top.appendChild(steps);
      if (tlOpen != null) { const tl = top.querySelector('.om-timeline'); if (tl) tl.open = tlOpen; }
      if (state.permission) top.appendChild(permissionEl(state.permission));
      // 计时头常驻最顶：过程块插在它后面（轮结束 renderMessages 全量重建时一并消失）
      const anchor = liveEl.querySelector('.om-agent-running');
      if (anchor) anchor.after(top); else liveEl.prepend(top);
      flags.thought = false;
      flags.steps = false;
      flags.meta = false;
      touched = true;
    }
    // 正文全量重解析按 250ms 节流；轮结束强制渲染一次
    if (flags.content) {
      if (state.stopReason || agentScheduler.shouldRenderBodyNow()) {
        const bodyEl = wrap.querySelector('.om-body');
        if (bodyEl) renderBodyInto(bodyEl, state.content);
        agentScheduler.noteBodyRendered();
        flags.content = false;
        touched = true;
      } else {
        agentScheduler.scheduleBodyCatchup();
      }
    }
    if (touched && scrollPinned) R.messages.scrollTop = R.messages.scrollHeight;
  }

  // LLM 问答模式的知识库上下文：返回 { text, attachments }。
  // 文本 / Office 文件读成文本（单文件 30000 字符、合计 80000 字符预算）；
  // PDF 不再跳过：转成附件随本轮 user 消息下发（模型原生读，字节预算 PDF_QA_*，
  // 与字符预算分开算——PDF 走字节通道）；图片仍不读取；文件夹不展开，提示改用任务模式
  async function llmKbContext(conv) {
    const roots = await grantedRoots(conv, { bridge: true });
    if (!roots.length) return { text: '', attachments: null };
    const parts = [];
    const attachments = [];
    let budget = 80000;
    let pdfCount = 0;
    let pdfBytes = 0;
    for (const r of roots.filter((x) => x.kind === 'file')) {
      try {
        const { text, attachments: atts } = await readFileHandle(r.handle, r.name);
        if (atts) {
          if (atts[0]?.kind !== 'pdf') { parts.push(`（${r.name} 是图片，问答模式不读取；请切到「LLM 任务」）`); continue; }
          // 轮级字节预算：超了本轮不附（base64 长度 ≈ 原字节 × 4/3）
          const size = Math.round((atts[0].data.length * 3) / 4);
          if (pdfCount >= PDF_QA_MAX_FILES || pdfBytes + size > PDF_QA_MAX_TOTAL_BYTES) {
            parts.push(`（${r.name} 本轮未附：问答模式每轮最多 ${PDF_QA_MAX_FILES} 份 PDF、合计 ${Math.round(PDF_QA_MAX_TOTAL_BYTES / 1048576)} MB，可在知识库移除部分条目）`);
            continue;
          }
          pdfCount += 1;
          pdfBytes += size;
          attachments.push(...atts);
          continue;
        }
        const t = text.slice(0, Math.min(30000, budget));
        budget -= t.length;
        parts.push(t);
        if (budget <= 0) break;
      } catch (e) {
        parts.push(`（${r.name} 读取失败：${e.message}）`);
      }
    }
    const dirs = roots.filter((x) => x.kind === 'dir').map((x) => x.name);
    if (dirs.length) parts.push(`知识库还包含文件夹 ${dirs.join('、')}，问答模式无法读取；如需分析请告诉用户切换到「LLM 任务」引擎。`);
    let text = parts.length ? `以下是用户知识库中的文件内容，回答时作为参考：\n\n${parts.join('\n\n---\n\n')}` : '';
    if (attachments.length) {
      text = [text, '用户知识库中的 PDF 文档已作为文件附件附在本轮用户消息上，回答请直接阅读其内容。'].filter(Boolean).join('\n\n');
    }
    return { text, attachments: attachments.length ? attachments : null };
  }

  // diff 预览：+ / - 行着色（textContent 赋值，防注入）
  function diffEl(text) {
    const pre = document.createElement('pre');
    pre.className = 'om-diff';
    for (const line of String(text).split('\n')) {
      const row = document.createElement('div');
      row.className = line.startsWith('+') ? 'is-add' : line.startsWith('-') ? 'is-del' : '';
      row.textContent = line || ' ';
      pre.appendChild(row);
    }
    return pre;
  }

  // 本轮回答的步骤区（没有就现建一个）；这条回答已经不在页面上时返回 null
  const stepsHostOf = (answerId) => {
    const wrap = R.column.querySelector(`[data-item-id='${answerId}']`);
    if (!wrap) return null;
    let host = wrap.querySelector('.om-llm-steps');
    if (!host) {
      host = document.createElement('div');
      host.className = 'om-llm-steps';
      wrap.insertBefore(host, wrap.querySelector('.om-body'));
    }
    return host;
  };

  // LLM 任务模式的工具审批卡：挂在本轮回答的步骤区下方，Promise 落定为允许/拒绝。
  // 勾「本对话不再询问」后同一工具在本对话（本页面存活期间）自动放行；停止本轮即按拒绝收场。
  // decision 是权限闸门的结论（src/perm/runtime.js）：红线走红线卡——不看、也不记「本对话不再询问」；
  // 「本对话不再询问」的放行也在闸门里判，这里不再自己放行（闸门要问的就是要问）
  const toolAllow = new Map(); // convId -> Set<toolName>
  // r42 导航守卫实例池：convId -> { guard, paused }。「继续」接回上一轮 max_steps 暂停的守卫
  // （三本账跨轮保留，TRD §3.8 owner 裁决③）；其余收尾一律丢弃——下轮新任务开新实例
  const navGuards = new Map();
  // 真「继续」类消息判定（B14）：exact 匹配收窄——只有这类消息才接回上一轮暂停的导航守卫
  //（同一任务延续，三本账随任务走）；判定不了（追问、新指令、划词提问）一律按新任务开新实例。
  // 提示语里给的「继续」是主入口；剥离尾部标点后再比对，中英各收几个明确变体
  const CONTINUATION_WORDS = new Set(['继续', '继续做', '接着做', '接着来', '请继续', 'continue', 'go on', 'go ahead', 'keep going']);
  const isContinuationText = (content) => {
    const t = String(content ?? '').trim().replace(/[。.！!？?、,，\s]+$/g, '').toLowerCase();
    return CONTINUATION_WORDS.has(t);
  };
  // 守卫的 tabs.get 收窄包装（待确认导航复核用）：只取 url / status，读不到返回 null（守卫按保守侧收口）
  const guardGetTab = (tabId) =>
    chrome.tabs.get(tabId).then((t) => ({ url: t?.url, status: t?.status })).catch(() => null);
  function askToolApproval(convId, answerId, { tool, args, decision, receiver }, signal) {
    if (decision?.action === 'redline') return askRedlineApproval(answerId, { tool, args, decision }, signal);
    // 闸门自己出错时按「问」收口（decision.reason === 'gate-failed'）：只读工具也会走到这里。
    // 卡上多一行说明（标题下面）；网站相关的三样都不画——连落在哪个网站都不可信
    const gateFailed = decision?.reason === 'gate-failed';
    // 截图外发（r37）：强制确认卡——标题钉死「截图外发确认」，不画网站行和「在本网站总是允许」
    //（站点规则不放行截图），不记「本对话不再询问」（每张都要问），按钮是「允许本次」
    const forceConfirm = decision?.forceConfirm === true;
    // r42 导航确认卡（TRD §3.4，不复用 forceConfirm 变量）：标题钉死「导航确认」，正文按绑定
    // 说两行——「AI 将在任务目标标签页打开 {requestedUrl}」+「被替换页面：{bind.sourceUrl 的
    // host}」（R2-F2：导航落在的是任务目标标签页，不是「当前标签页」——前台页与目标页不是
    // 同一页时，旧文案指错被替换的页面），按钮「允许本次 / 拒绝」；不画网站行、「总是允许」、
    // 「本对话不再询问」，不记 toolAllow，不重复显示 approvalEffect（正文已把后果说清）
    const navConfirm = decision?.navConfirm === true;
    // 绑定复核（§3.4 复核协议③）：审批期间挂焦点监听，任一焦点变化事件→绑定立即失效标记，
    // run 前复核对已失效绑定直接拒绝（「切走再切回通过」的轨迹闭合）；监听在审批结算时清理
    const navBind = navConfirm && decision?.bind && typeof decision.bind === 'object' ? decision.bind : null;
    const markBindAway = () => { if (navBind) navBind.focusedAway = true; };
    let focusArmed = false;
    const armFocusWatch = () => {
      if (!navConfirm || !navBind || focusArmed) return;
      focusArmed = true;
      try {
        chrome.tabs.onActivated.addListener(markBindAway);
        chrome.windows.onFocusChanged.addListener(markBindAway);
      } catch { /* 监听不可用：执行端仍按 tabId+windowId 比对兜底 */ }
    };
    const disarmFocusWatch = () => {
      if (!focusArmed) return;
      focusArmed = false;
      try {
        chrome.tabs.onActivated.removeListener(markBindAway);
        chrome.windows.onFocusChanged.removeListener(markBindAway);
      } catch { /* 同上 */ }
    };
    armFocusWatch();
    const site = !forceConfirm && !navConfirm && shouldShowSite(decision) ? decision.site : '';
    return new Promise((resolve) => {
      let settled = false; // 落定一次就收口：「停止」和「总是允许」的存储等待可能撞在一起
      const card = document.createElement('div');
      card.className = 'om-perm om-llm-perm';
      const title = document.createElement('div');
      title.className = 'om-perm-title';
      // 只读工具没有 approvalText（平时不弹卡）：标题用步骤行上的摘要
      title.textContent = navConfirm
        ? '导航确认'
        : forceConfirm
          ? '截图外发确认'
          : `请求执行：${tool.approvalText?.(args) || tool.summarize?.(args) || tool.name}`;
      const mk = (t) => {
        const d = document.createElement('div');
        d.className = 'om-perm-effect';
        d.textContent = t;
        return d;
      };
      // 截图外发确认卡的三行必备正文（规格 §四.2）：目标页（绑定的那个网页）、接收方（当前对话
      // 的模型）、第三方内容提示。绑定地址是闸门读页时记的那一版（decision.bind）
      const extraLines = [];
      if (forceConfirm) {
        const bind = decision?.bind && typeof decision.bind === 'object' ? decision.bind : null;
        let host = '';
        try { host = bind?.url ? new URL(bind.url).host : ''; } catch { host = ''; }
        extraLines.push(
          mk(`目标页：${host || '（未知）'}`),
          mk(`接收方：${receiver || '当前对话的模型'}`),
          mk('图片将包含页面上可见的第三方内容'),
        );
      } else if (navConfirm) {
        // 卡面用 bind 说清两件事（R2-F2）：导航落在任务目标标签页；被替换的是那一页（只展示
        // host，不展示完整地址）。绑定缺失（闸门期目标页解析已失败，runtime 不带 bind）时
        // 明确说目标信息拿不到：允许后执行端绑定复核多半会拒绝
        if (navBind && typeof navBind.sourceUrl === 'string' && navBind.sourceUrl) {
          let host = '';
          try { host = new URL(navBind.sourceUrl).host; } catch { host = ''; }
          extraLines.push(
            mk(`AI 将在任务目标标签页打开 ${decision.requestedUrl || ''}`),
            mk(`被替换页面：${host || '（未知）'}`),
          );
        } else {
          extraLines.push(mk('任务目标标签页信息缺失，允许后多半会被拒绝'));
        }
      }
      const note = document.createElement('div');
      note.className = 'om-perm-note';
      note.textContent = '权限检查没有完成，这次按最谨慎的方式问你。';
      // 网站一行：这次操作落在哪个网站（有副作用的操作都按网站算；点「管理网站规则」去设置页）
      const siteLine = document.createElement('div');
      siteLine.className = 'om-perm-site-line';
      siteLine.textContent = `网站 ${site}`;
      // 「做了会怎样」：tool.approvalEffect（字符串或 (args)=>string），大白话、不出现工具名。
      // 没配这句的工具不画这一行；求值出错当没写
      const effect = document.createElement('div');
      effect.className = 'om-perm-effect';
      let effectText = '';
      try {
        effectText = typeof tool.approvalEffect === 'function'
          ? String(tool.approvalEffect(args) || '')
          : String(tool.approvalEffect || '');
      } catch { effectText = ''; }
      // 导航确认卡不重复显示 approvalEffect（卡面正文两行已把后果说清，互斥延伸断言）
      if (navConfirm) effectText = '';
      if (effectText) effect.textContent = effectText;
      // 参数详情默认折叠（二十五轮）：details + summary 一行摘要（工具名 + 关键参数截断），
      // 点击 / Enter 展开，键盘可达；异步详情（diff / 目标反查）到达后自动展开并更新摘要。
      // 卡的子元素序列不变（.om-perm-detail 还是同一个 className），详情文本断言（正则 /
      // includes）读 textContent 时摘要行在前、照常包含全部内容
      const detail = document.createElement('details');
      detail.className = 'om-perm-detail';
      const detailSum = document.createElement('summary');
      const detailBody = document.createElement('div');
      detailBody.className = 'om-perm-detail-body';
      detail.append(detailSum, detailBody);
      // 一行摘要：前 3 个参数「键: 值」各截 40 字符；求不出就给通用提示
      const summarizeArgs = (a) => {
        let inner = '';
        try {
          inner = Object.entries(a && typeof a === 'object' ? a : {})
            .slice(0, 3)
            .map(([k, v]) => `${k}: ${String(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 40)}`)
            .join(' · ');
        } catch { inner = ''; }
        return inner || '查看完整参数';
      };
      // 第一帧脱敏（B03）：待输入文本这类敏感线索不进 DOM——折叠摘要与参数 JSON 都按展示
      // 副本单点（buildDisplayArgs）画，type_text 第一帧只见序号与字符数；其余工具副本与原
      // 参数同形（行为不变）。异步 approvalDetail 随后替换（同为脱敏文案）。原文只存在于
      // 模型协议面与轨迹，不进卡片
      const displayArgs = buildDisplayArgs(tool, args);
      detailSum.textContent = `${tool.name} · ${summarizeArgs(displayArgs)}`;
      const fillDetail = (node) => {
        detailBody.replaceChildren(node);
        detailSum.textContent = `${tool.name} · 已读取详情`;
        detail.open = true;
      };
      const argsPre = document.createElement('pre');
      argsPre.className = 'om-perm-args';
      argsPre.textContent = JSON.stringify(displayArgs, null, 2).slice(0, 1200);
      detailBody.appendChild(argsPre);
      // 写文件类工具换修改前后 diff（+/- 着色）；点击类工具换目标元素的纯文本描述
      //（异步算好后替换默认的参数 JSON；闸门已经读过页面的话直接复用它读到的目标，不再注入一次）。
      // 导航确认卡短路这条异步管道（标题防覆写——「导航确认」是钉死的）
      if (tool.approvalDetail && !navConfirm) {
        detailSum.textContent = `${tool.name} · 正在读取详情…`;
        Promise.resolve(tool.approvalDetail(args, decision?.target, decision)).then((d) => {
          title.textContent = `请求执行：${d.title}`;
          fillDetail(d.diff != null ? diffEl(d.diff || '（无改动）') : plainDetailEl(d.detail || '（无详情）'));
        }).catch((e) => {
          const p = document.createElement('div');
          p.textContent = `无法生成预览：${e.message}（允许后执行多半也会失败）`;
          fillDetail(p);
        });
      }
      const always = document.createElement('label');
      always.className = 'om-perm-always';
      const box = document.createElement('input');
      box.type = 'checkbox';
      always.append(box, document.createTextNode(' 本对话不再询问此类操作'));
      const actions = document.createElement('div');
      actions.className = 'om-perm-actions';
      const allow = document.createElement('button');
      allow.className = 'om-perm-allow';
      allow.textContent = forceConfirm || navConfirm ? '允许本次' : '允许一次';
      const deny = document.createElement('button');
      deny.className = 'om-perm-deny';
      deny.textContent = '拒绝';
      // 「在本网站总是允许」：这次照常执行，同时把网站记成总是允许（setSiteRule）。
      // 规则满了 / 存储坏了只放行这一次，步骤行没有「撤销」；两个允许按钮都照原样记勾选框
      const siteAllow = document.createElement('button');
      siteAllow.className = 'om-perm-site-allow';
      siteAllow.textContent = '在本网站总是允许';
      const done = (ok, result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        disarmFocusWatch(); // 焦点监听在审批结算时清理（§3.4 复核协议③）
        if (ok && box.checked) {
          if (!toolAllow.has(convId)) toolAllow.set(convId, new Set());
          toolAllow.get(convId).add(tool.name);
        }
        card.remove();
        // 形态即状态（二十五轮）：卡落定后恢复任务态——轮还在跑回「running」，已收尾由轮收尾的上报兜底
        notifyHostTask(streaming ? 'running' : 'done');
        resolve(result !== undefined ? result : ok);
      };
      const onAbort = () => done(false);
      signal?.addEventListener('abort', onAbort, { once: true });
      allow.addEventListener('click', () => done(true));
      deny.addEventListener('click', () => done(false));
      siteAllow.addEventListener('click', () => {
        if (settled) return;
        for (const b of [allow, deny, siteAllow]) b.disabled = true;
        // setSiteRule 最多等 3 秒：超时按没存上收口，这一次照常放行。
        // 存储拒绝也收口成同一种结果；等待期间用户停了本轮就按拒绝落定，结果回来不再提示
        Promise.race([
          Promise.resolve(setSiteRule(site, 'allow')).catch(() => ({ ok: false })),
          new Promise((r) => setTimeout(() => r({ ok: false }), 3000)),
        ]).then((r) => {
          if (settled) return;
          if (r && r.ok === true) {
            showToast(R.toast, toastSiteStored(site));
            done(true, { ok: true, site, stored: true, note: siteAllowNote(site) });
          } else if (r && r.error === 'full') {
            showToast(R.toast, toastSiteFull(), 'error');
            done(true, { ok: true, site, stored: false });
          } else {
            showToast(R.toast, toastSiteSaveFailed(), 'error');
            done(true, { ok: true, site, stored: false });
          }
        });
      });
      // 「管理网站规则」：新开设置页并定位到这个网站；不影响卡，回来还能接着点
      const manage = document.createElement('button');
      manage.type = 'button';
      manage.className = 'om-perm-manage';
      manage.textContent = '管理网站规则';
      manage.addEventListener('click', () => openSettings(settingsSiteHash(site)));
      // 本机 / 内网的网站上不画「在本网站总是允许」（PS-4）：这一项一句话就能跨过「不得访问本机」
      // 的边界，这类网站的存量 allow 规则在判定层也当没设规则算。网站行和「管理网站规则」照旧画——
      // 用户还能进去加「禁止」或清理不再生效的存量规则。
      // 截图外发确认卡（r37）：不画「本对话不再询问」勾选框（每张都要问），只有「允许本次 · 拒绝」
      if (forceConfirm || navConfirm) actions.append(allow, deny);
      else if (shouldShowSiteAllow(decision)) actions.append(allow, siteAllow, deny);
      else actions.append(allow, deny);
      card.append(
        title,
        ...(gateFailed ? [note] : []),
        ...extraLines,
        ...(site ? [siteLine] : []),
        ...(effectText ? [effect] : []),
        detail, ...((forceConfirm || navConfirm) ? [] : [always]), actions,
        ...(site ? [manage] : []),
      );
      const host = stepsHostOf(answerId);
      if (!host) { done(false); return; }
      host.appendChild(card);
      if (scrollPinned) R.messages.scrollTop = R.messages.scrollHeight;
      // 形态即状态（二十五轮）：审批等待中，宿主页浮窗角标转琥珀脉冲（卡形态才有宿主页可报）
      notifyHostTask('awaiting');
      showToast(R.toast, gateFailed ? '权限检查没有完成，需要你确认一个操作' : '任务需要你确认一个操作');
    });
  }

  // 红线卡：闸门判出红线时走这里（任何权限档位、勾没勾过「本对话不再询问」都一样）。
  // 只有「允许一次」「拒绝」，不看不记「本对话不再询问」；目标一栏复用闸门已经读到的目标，
  // 不再注入一次；联网读取 / 打开标签页没有页面目标，显示的是要访问的地址
  function askRedlineApproval(answerId, { tool, args, decision }, signal) {
    const ui = redlineCardEl(decision.card, { signal });
    if (decision.card.url) ui.setTarget(decision.card.url);
    else if (typeof tool.approvalDetail === 'function') {
      Promise.resolve()
        .then(() => tool.approvalDetail(args, decision.target, decision))
        .then((d) => ui.setTarget(d?.detail || ''))
        .catch((e) => ui.setTarget(`（读取目标失败：${e?.message || e}）`));
    }
    const host = stepsHostOf(answerId);
    if (!host) return Promise.resolve(false);
    host.appendChild(ui.el);
    if (scrollPinned) R.messages.scrollTop = R.messages.scrollHeight;
    // 形态即状态（二十五轮）：红线卡同样上报等待态；落定恢复任务态
    notifyHostTask('awaiting');
    showToast(R.toast, 'AI 要做的操作有风险，需要你确认');
    return ui.result.finally(() => notifyHostTask(streaming ? 'running' : 'done'));
  }

  // Agent 审批卡。普通审批（每步审批档）是「允许 / 拒绝」两钮；红线审批（perm.redLine，
  // 自动放行下桥侧钩子查到本机 / 内网地址）与 LLM 任务的红线卡同款视觉：⚠、原因一行、
  // 命中的地址逐行列出，只有「允许一次」「拒绝」，没有「本对话不再询问」。
  // perm.settled = 桥侧超时自动拒绝后的定格态：只展示文案，不给按钮。
  function permissionEl(perm) {
    const redline = !!perm.redLine;
    const card = document.createElement('div');
    card.className = redline ? 'om-perm om-llm-perm om-perm-redline' : 'om-perm'; // 带 om-llm-perm：步骤区里认审批卡的选择器照常认得
    if (redline) card.setAttribute('role', 'alert');
    const parts = [];
    if (redline) {
      const head = document.createElement('div');
      head.className = 'om-perm-redline-head';
      const warn = document.createElement('span');
      warn.className = 'om-perm-warn';
      warn.setAttribute('aria-hidden', 'true');
      // 二十五轮：与 LLM 红线卡同款，字符「⚠」换 triangle-alert 内联 SVG
      warn.appendChild(svgIcon('triangle-alert', 16));
      const title = document.createElement('div');
      title.className = 'om-perm-title';
      title.textContent = `请求执行：${perm.title}`;
      head.append(warn, title);
      parts.push(head);
    } else {
      const title = document.createElement('div');
      title.className = 'om-perm-title';
      title.textContent = `请求执行：${perm.title}`;
      parts.push(title);
    }
    if (redline && (perm.matched || []).length) {
      const target = document.createElement('div');
      target.className = 'om-perm-target';
      perm.matched.forEach((addr, i) => {
        const row = document.createElement('div');
        row.className = 'om-perm-target-line';
        if (i === 0) {
          const cap = document.createElement('span');
          cap.className = 'om-perm-cap';
          cap.textContent = '目标：';
          row.append(cap, document.createTextNode(String(addr)));
        } else {
          row.textContent = String(addr);
        }
        target.appendChild(row);
      });
      parts.push(target);
    }
    if (redline && perm.reason) {
      const reason = document.createElement('div');
      reason.className = 'om-perm-reason';
      reason.textContent = perm.reason;
      parts.push(reason);
    }
    if (perm.detail) {
      const detail = document.createElement('div');
      detail.className = 'om-perm-detail';
      detail.textContent = perm.detail;
      parts.push(detail);
    }
    if (perm.settled) {
      const note = document.createElement('div');
      note.className = 'om-perm-reason';
      note.textContent = perm.settled.message || '用户未在时限内决定，已按拒绝处理';
      parts.push(note);
      card.append(...parts);
      return card;
    }
    // 响应锁（r43 B 包 / 验收 7f）：建卡时捕获身份，渲染按状态表定按钮可用性——
    // 'locked'（恢复核验中，S12：先出禁用卡，对账完成后整体重画开放）/'sent'（已发送
    // 结果未知，保持锁定）→ 禁用；'open' → 可点。locked 是核验期的临时态（verifying
    // 全局开关），不写进状态表，核验结束自然开放
    const captured = { sessionId: agentTurn.sessionId, requestId: perm.requestId, at: agentTurn };
    const respondState = permRespond.stateOf(perm.requestId);
    const actions = document.createElement('div');
    actions.className = 'om-perm-actions';
    const allow = document.createElement('button');
    allow.className = 'om-perm-allow';
    allow.textContent = redline ? '允许一次' : '允许';
    const deny = document.createElement('button');
    deny.className = 'om-perm-deny';
    deny.textContent = '拒绝';
    if (respondState !== 'open') {
      allow.disabled = true;
      deny.disabled = true;
      if (respondState === 'locked') {
        const note = document.createElement('div');
        note.className = 'om-perm-reason';
        note.textContent = '恢复核验中，稍候可操作…';
        parts.push(note);
      }
    }
    const respond = (outcome) => {
      // 最多发送一次（B09 三重身份：会话 + 轮次 + 请求）；非 open 状态的点击一律忽略，
      // 旧 DOM 回调（会话已换代 / 已占锁 / 请求已收场）不发送
      if (!canSendResponse(permRespond, captured, agentTurn)) return;
      applyEvent(agentTurn.state, { kind: 'permission_settled', requestId: perm.requestId });
      agentClient.respondPermission(captured.sessionId, perm.requestId, outcome).catch((e) => {
        // 已发送结果未知：保持锁定不回退可点，等桥侧 settled / 超时收场
        showToast(R.toast, `审批发送失败：${e.message}`, 'error');
      });
      card.remove();
      // B09：发送后不在这里释放——结果未知时保持锁定（'sent'），等权威结算才释放
      // （handleAgentFrame / catchUp 补帧的 permission_settled 事件、轮收尾 permRespond.clear()）
      // 形态即状态（二十五轮）：应答即回「running」（与 bridge 回帧的 settled 复位重复也无妨，状态幂等）
      notifyHostTask('running');
    };
    allow.addEventListener('click', () => respond('allow'));
    deny.addEventListener('click', () => respond('deny'));
    actions.append(allow, deny);
    parts.push(actions);
    card.append(...parts);
    return card;
  }

  // Agent 引擎读不到浏览器授权的句柄与快照副本（拿不到绝对路径）：发送前增量上传到工作区 wsPath。
  // 返回本轮真正同步（含增量跳过）的条目 id 集合，prompt 据此标注未同步的条目
  async function syncKbToWorkspace(conv) {
    const entries = (conv.knowledge ?? []).filter((k) => k.kind === 'handle' || k.kind === 'snapshot');
    if (!entries.length) return new Set();
    const roots = await grantedRoots(conv);
    if (!roots.length) return new Set();
    const settings = await loadSettings();
    const r = await syncRootsToWorkspace({
      roots,
      wsPaths: new Map(entries.map((k) => [k.id, k.wsPath])),
      convId: conv.id,
      cwdBase: settings.agentBridge.baseDir || '',
      uploadFile: (p) => agentClient.uploadFile(p),
      sanitize: sanitizeName,
      onProgress: (name, done, total) => showToast(R.toast, `同步知识库 ${done + 1}/${total}：${name}`, 'info', true),
    });
    if (r.uploaded) showToast(R.toast, `知识库已同步 ${r.uploaded} 个文件到工作区${r.truncated ? '（文件过多 / 过大，部分跳过）' : ''}`);
    else if (r.truncated) showToast(R.toast, '知识库文件过多 / 过大，部分未同步', 'error');
    return new Set(roots.map((root) => root.id));
  }

  async function runAgentTurn(conv, userItem, agentId) {
    agentStopPending = false; // 上一轮启动窗口里点过停止却没等到 agentTurn 建好：残flag不留到新轮
    if (!agentId) {
      showToast(R.toast, '没有可用的 agent：请启动 bridge 并在设置页完成登录', 'error');
      return;
    }
    const label = agentsCache.find((a) => a.id === agentId)?.name || AGENT_NAMES[agentId] || agentId;
    const answer = newAssistantItem(conv.id, userItem.id, `agent · ${label}`);
    conv.items.push(answer);
    await saveConversations(conversations);
    renderMessages();
    setBusyUi();

    let localError = '';
    let promptRes = null; // session.prompt 的响应：新版 bridge 带 rollbackable（本轮有可回滚快照）
    let rbAnchor = null; // 回滚锚点（F4/F5）：prompt 被接受且桥带 rollbackable → 记 bridge 会话 id，经 persist 链落盘
    let lastPersist = 0;
    let writeChain = Promise.resolve();
    const persist = () => {
      // 内存真值同步（第十九轮，TRD §4.6，同 LLM 轮）：agentTurn.state 只在闭包里，
      // 写满时内存会话对象是唯一真源——重试的差量写与界面重渲染都靠它
      const mem = conversations.find((c) => c.id === conv.id)?.items.find((i) => i.id === answer.id);
      if (mem) {
        mem.content = agentTurn?.state.content ?? mem.content;
        mem.error = localError;
        const meta = agentTurn ? turnStateToMeta(agentTurn.state, agentId) : mem.meta?.agent;
        if (meta) mem.meta = { ...(mem.meta ?? {}), agent: meta };
        if (rbAnchor) mem.meta = { ...(mem.meta ?? {}), agentRollback: rbAnchor };
      }
      writeChain = writeChain.then(() =>
        updateConversation(conv.id, (c) => {
          const it = c.items.find((i) => i.id === answer.id);
          if (!it) return;
          it.content = agentTurn?.state.content ?? it.content;
          it.error = localError;
          const meta = agentTurn ? turnStateToMeta(agentTurn.state, agentId) : it.meta?.agent;
          if (meta) it.meta = { ...(it.meta ?? {}), agent: meta };
          if (rbAnchor) it.meta = { ...(it.meta ?? {}), agentRollback: rbAnchor };
        }),
      );
      return writeChain;
    };
    const persistThrottled = () => {
      const now = Date.now();
      if (now - lastPersist >= PERSIST_THROTTLE_MS) {
        lastPersist = now;
        persist();
      }
    };

    // 本轮是否在自动放行下开始（session 键现读，存储为准）：存的是确认过的引擎大类，
    // 与本轮引擎大类对上才算开；发 bridge 的档位与切回停轮都用它
    const turnKind = await readBypassFresh(conv.id);
    const turnBypass = turnKind === 'agent';
    streaming = { kind: 'agent', convId: conv.id, bypass: turnBypass };
    notifyHostTask('running');
    setStreamingUi(true);
    const answerWrap = R.column.querySelector(`[data-item-id='${answer.id}']`);
    answerWrap?.classList.add('om-streaming');
    const liveEl = document.createElement('div');
    liveEl.className = 'om-agent-live';
    const bodyEl = answerWrap?.querySelector('.om-body');
    bodyEl?.before(liveEl);
    // 运行计时头（对齐 Orca 的「已工作 2m 34s」）：每秒独立走字，不参与事件驱动重建
    const running = document.createElement('div');
    running.className = 'om-agent-running';
    const runTime = document.createElement('span');
    runTime.className = 'om-agent-running-time';
    runTime.textContent = '已工作 0s';
    running.append(runTime);
    liveEl.appendChild(running);
    const turnT0 = Date.now();
    const runTimer = setInterval(() => {
      runTime.textContent = `已工作 ${formatDur(Date.now() - turnT0)}`;
      // 长时间无任何事件帧（增量 / 工具 / 审批都算）：多半是 SDK 或 CLI 卡死。
      // 只提示不自动收尾——长工具（大安装 / 长构建）本来就静默，误杀比提示代价高
      if (agentTurn && !agentTurn.stallHinted && Date.now() - agentLastEventAt > 120000) {
        agentTurn.stallHinted = true;
        showToast(R.toast, '本轮已 2 分钟无新事件，可能卡住了——点「停止」结束（bridge 无响应时会本地收尾）', 'info', true);
      }
    }, 1000);

    // bridge 会话 id 与工作区路径：try 外声明——收尾的回滚锚点（rbAnchor）在 try/catch
    // 之后还要引用 sessionId，块内声明会 ReferenceError
    let sessionId = '';
    let workspacePath = '';
    try {
      await agentClient.ensureReady();
      const syncedKbIds = await syncKbToWorkspace(conv);
      // 工作区 = baseDir/<会话 id>（bridge 侧解析并创建，上传/知识库都落这里）；
      // 绑定 projectDir 时它覆盖 cwd，工作区自动加入 additionalDirectories；
      // 知识库本地目录走 additionalDirectories；权限模式会话级覆盖设置页默认
      const settings = await loadSettings();
      const bridgeParams = {
        cwdBase: settings.agentBridge.baseDir || '',
        workspaceId: conv.id,
        contextDirs: knowledgeLocalDirs(conv),
        // 生效权限档走唯一算法（perm-mode.js）：自动放行按 session 键现读的大类（不进对话
        // 记录），会话档位只认 default / acceptEdits，设置页默认归一
        permissionMode: effectivePermMode({ bypassEngine: turnKind, engine: 'agent', convMode: conv.permissionMode, defaultMode: settings.agentBridge.permissionMode }),
        projectDir: conv.projectDir || '',
        model: conv.model || settings.agentBridge.model || '',
      };
      // conv.agentSessionId 存 SDK 会话 id（session_info 事件给的）；旧版本存过 bridge
      // 会话 id（s: 前缀），那种不能拿去 resume，直接开新会话
      const canResume = conv.agentId === agentId
        && conv.agentSessionId && !conv.agentSessionId.startsWith('s:');
      if (canResume) {
        // bridge 重启后 resume 会返回新的 bridge 会话 id，必须接住再 prompt
        ({ sessionId, workspacePath } = await agentClient.resumeSession({
          agentId, agentSessionId: conv.agentSessionId, ...bridgeParams,
        }));
      } else {
        ({ sessionId, workspacePath } = await agentClient.newSession({ agentId, ...bridgeParams }));
      }
      conv.agentId = agentId;
      agentScheduler.begin(); // 轮生命周期起点：清 pending 标志与正文时间，作废上一轮在途回调
      agentTurn = {
        sessionId,
        state: createTurnState(),
        answer,
        conv,
        lastSeq: 0,
        liveEl,
        done: null,
      };
      agentTurn.donePromise = new Promise((resolve) => { agentTurn.done = resolve; });
      agentLastEventAt = Date.now();
      // 断线/重启兜底：置 localError 后 resolve donePromise，走正常收尾链落盘
      agentTurn.interrupt = (message) => {
        if (agentTurn.settled) return;
        localError = message;
        agentTurn.done();
      };
      // 建会话期间（ensureReady/同步知识库/建 session 多次 await）点过「停止」：轮还没发出去，
      // 不用问 bridge，就地按「已停止」收场（stopReason=cancelled 走统一收尾链）
      if (agentStopPending) {
        agentStopPending = false;
        agentTurn.stopHit = true;
        agentTurn.state.stopReason = 'cancelled';
        agentTurn.settled = true;
        agentTurn.done();
      } else {
        promptRes = await agentClient.prompt(sessionId, buildAgentPrompt(conv, userItem, { workspacePath, syncedIds: syncedKbIds }));
        await agentTurn.donePromise;
        agentTurn.settled = true; // 收尾中：迟到的 interrupt 不再覆盖结论
        // 网页上下文已并入本条 prompt（compose 检测 pageCtxSent）：agent 会话有记忆，只注入一次
        if (conv.pageCtx && !conv.pageCtxSent) {
          conv.pageCtxSent = true; // 内存同步（TRD §4.6）：写满丢失时重试写回的是已注入状态，下轮不会重复注入
          writeChain = writeChain.then(() => updateConversation(conv.id, (c) => { c.pageCtxSent = true; }));
        }
      }
    } catch (err) {
      localError = err.message || String(err);
      // 轮没跑起来（bridge 不在线 / 建会话失败）：除消息条错误外，主动 toast 一次
      showToast(R.toast, `本轮发送失败：${localError}`, 'error');
    }
    await persist();
    agentScheduler.end(); // 轮收尾：作废在途 rAF / 正文兜底回调（幂等）
    permRespond.clear(); // 响应锁随轮清空：旧 DOM 回调（持有旧 requestId）不能再对任何请求占锁
    clearInterval(runTimer);
    answerWrap?.classList.remove('om-streaming');
    liveEl.querySelector('.om-perm')?.remove();
    const stopped = agentTurn?.state.stopReason === 'cancelled';
    if (stopped) {
      const mem = conversations.find((c) => c.id === conv.id)?.items.find((i) => i.id === answer.id);
      if (mem) mem.stopped = true;
      writeChain = writeChain.then(() =>
        updateConversation(conv.id, (c) => {
          const it = c.items.find((i) => i.id === answer.id);
          if (it) it.stopped = true;
        }),
      );
    }
    // SDK 会话 id 写回会话记录，下一轮才能 resume（agentTurn 置空前取值）。
    // 内存同步（TRD §4.6）：写满丢失时重试把会话 id 写回，下一轮 resume 不断
    if (agentTurn?.state.agentSessionId) conv.agentSessionId = agentTurn.state.agentSessionId;
    writeChain = writeChain.then(() =>
      updateConversation(conv.id, (c) => {
        c.agentId = agentId;
        if (agentTurn?.state.agentSessionId) c.agentSessionId = agentTurn.state.agentSessionId;
      }),
    );
    // 回滚锚点（F4/F5）：prompt 被接受且桥带了快照（rollbackable）→ 记 bridge 会话 id，
    // 该轮回答底部画「回滚本轮改动」。旧 bridge 响应只有 accepted，rbAnchor 保持 null，
    // 按钮自然不画。停止的轮也记（快照在发消息前已拍好，停止轮的工作区改动同样可回滚）；
    // 落盘走 persist 链（内存真值同步与存储写与帧持久化同一条链），就地等它落定
    if (promptRes?.rollbackable === true && sessionId) {
      rbAnchor = { sessionId, rollbackable: true };
      await persist();
    }
    await writeChain;
    renderBodyInto(bodyEl, agentTurn?.state.content || '');
    clearTimeout(turnLossTimer);
    agentTurn = null;
    streaming = null;
    notifyHostTask('done');
    setStreamingUi(false);
    setBusyUi();
    // 与 LLM 轮收尾同款守卫：重载 await 期间有新发送（或排队消息）推进内存版时保持内存版，
    // 存储快照不含那条消息，整表替换会把刚发出的提问洗掉
    const basePreparing = preparing;
    const fresh = await loadConversations();
    if (preparing === basePreparing) conversations = keepUnsavedConvs(fresh); // 没存上的会话留在内存（TRD §4.6）
    renderConvList();
    renderMessages();
    drainAgentQueue(agentId);
  }

  // 发队列里的排队消息。loadConversations 刚替换过 conversations 对象，必须重查引用。
  // 用户在轮间切走会话即停止排空（消息已落盘，回原会话可见）
  async function drainAgentQueue(agentId) {
    while (agentQueue.length && currentId === agentQueue[0].convId) {
      const q = agentQueue.shift();
      const conv = conversations.find((c) => c.id === q.convId);
      const item = conv?.items.find((i) => i.id === q.userItem.id);
      if (!conv || !item) continue;
      await runAgentTurn(conv, item, agentId || selectedAgent());
    }
  }

  // 组装一条用户消息并跑回复。meta：{kind,url,title} 附着在消息上渲染来源 chip；
  // turnOpts：LLM 轮的额外参数（截图问答的 {turnImages}，runAssistantTurn 里挂最近一条
  // user 消息随请求走），agent 轮不用
  async function sendPreparedInner(text, meta = undefined, title = '', turnOpts = undefined) {
    let conv = conversations.find((c) => c.id === currentId);
    if (!conv) {
      conv = newConv(title || makeTitle(text));
      conversations.unshift(conv);
      currentId = conv.id;
    }
    // 占用登记（第十八轮）：从落盘提问起就占（含 agent 队列早退前的写入），轮结束 / 出错 /
    // 排队即放。重复 hold 靠引用计数嵌套（send 附件上传路径外层已 hold 过）
    const hb = occupancy.hold(conv.id);
    try {
      if (conv.items.length === 0) conv.title = title || makeTitle(text);
      if (attachPageCtx(conv)) renderCtxRow();
      const userItem = newUserItem(conv.id, text, conv.items.at(-1)?.id ?? '');
      if (meta) userItem.meta = meta;
      conv.items.push(userItem);
      await saveConversations(conversations);
      renderConvList();
      renderMessages();
      syncEngineUi();
      // agent 轮进行中：入队，本轮结束后自动发出（userItem 已落盘，关页不丢）
      if (streaming?.kind === 'agent') {
        agentQueue.push({ convId: conv.id, userItem });
        showToast(R.toast, `已排队（第 ${agentQueue.length} 条），本轮结束后自动发送`);
        return;
      }
      if (currentEngine() === 'agent') await runAgentTurn(conv, userItem, selectedAgent());
      else await runAssistantTurn(conv, userItem, selectedLlm(), turnOpts);
    } finally {
      hb.release(); // 任务结束（完成 / 出错 / 停止 / 入队）立即清占用键，不等 15 秒过期
    }
  }

  // 发送准备期（落盘提问 → 流式开始之间有多次 await）：多视图同步不得整表替换内存，
  // 否则进行中的会话对象被换掉、刚追加的消息丢失。runAssistantTurn 收尾会重载存储兜底
  let preparing = 0;
  async function sendPrepared(...args) {
    preparing++;
    try {
      await sendPreparedInner(...args);
    } finally {
      preparing--;
    }
  }

  // ---- 模型守卫：未配置/未选择供应商必须给出可见提示，不能静默返回 ----
  function ensureModel() {
    if (selectedModel()) return true;
    showToast(R.toast, '请先在设置页配置供应商并保存', 'error');
    return false;
  }

  // 翻译编排可能嵌在页内聊天卡 iframe 中：未开始 / 失败时通知宿主页浮窗复位按钮并提示
  function notifyTxFailed(message) {
    try { if (window.parent !== window) parent.postMessage({ type: 'om:tx-failed', message }, '*'); } catch { /* 跨源受限时忽略 */ }
  }

  // 引擎守卫：LLM 看模型选择，agent 看 bridge 里有没有已登录的 agent
  function ensureEngine() {
    if (currentEngine() === 'llm') return ensureModel();
    if (selectedAgent()) return true;
    showToast(R.toast, '没有可用的 agent：先运行 bridge（node bridge/index.js）并确认 agent 已登录', 'error');
    return false;
  }

  // 自动发送链路（面板追问 / 快捷动作）专用守卫：聊天卡 iframe 可能刚加载，
  // refreshAgents 的 bridge 连接 + listAgents 还没跑完，agentSelect 尚空——
  // 同步 ensureEngine 会把竞态误报成「没有可用的 agent」。先等 agent 就绪再判
  async function ensureEngineAsync(waitMs = 8000) {
    if (currentEngine() === 'agent') {
      const deadline = Date.now() + waitMs;
      while (!selectedAgent() && Date.now() < deadline) {
        await refreshAgents(true);
        if (selectedAgent()) break;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    return ensureEngine();
  }

  // LLM 轮的停止（发送按钮在流式中切停 / 关自动放行时复用）：中止请求 + 按「已停止」落盘
  // + 重载渲染。重复调用安全（streaming 已清空时直接返回）
  async function stopLlmTurn() {
    if (!streaming || streaming.kind === 'agent') return false;
    const s = streaming;
    streaming = null;
    notifyHostTask('done'); // 手动停止也是轮收尾，角标状态一致
    setStreamingUi(false);
    await s.persistStopped();
    conversations = keepUnsavedConvs(await loadConversations());
    renderConvList();
    renderMessages();
    return true;
  }

  async function send() {
    if (streaming && streaming.kind !== 'agent') {
      await stopLlmTurn();
      return;
    }
    const text = R.input.value.trim();
    const pending = [...pendingAttachments];
    if (!text && !pending.length) return;
    if (convWriteBlocked(currentId)) return; // 占用下不发送（界面禁用只是第一道）
    if (!ensureEngine()) return;
    await ensureKbAccess(conversations.find((c) => c.id === currentId));
    // LLM 引擎带附件的口径（三十轮起放宽）：问答引擎且全部是图片附件 → 放行（截图问答
    // 走这条，base64 直进当轮消息）；含非图片文件或任务引擎仍按原口径拦下——任务轮消息
    // 轨迹要回传续跑，base64 附件会被剥掉，图片到不了下一轮
    if (pending.length && currentEngine() !== 'agent') {
      const imagesOk = currentEngine() === 'llm' && pending.every((p) => p.file?.type && String(p.file.type).startsWith('image/'));
      if (!imagesOk) {
        showToast(R.toast, 'LLM 引擎会话不支持附件，请新建 Agent 引擎对话再发', 'error');
        return;
      }
    }
    // 引用选中内容（二十九轮）拼进本条消息：只发生在用户亲手 send() 的这一刻——
    // 总结 / 翻译 / 连读等 sendPrepared 调用方不带引用。拼接先行（快照出 quotedText），
    // chip 在各自路径里清（都要在 await 整轮收尾之前——sendPrepared 等整轮结束，
    // agent 轮几分钟很常见，不先清「发送后清空」就拖到轮末）
    const quotedText = buildQuoteBlock(selQuote, text);
    if (!pending.length) {
      if (selQuote) { selQuote = ''; renderCtxRow(); }
      R.input.value = '';
      autoGrow();
      await sendPrepared(quotedText);
      return;
    }
    // 图片附件（三十轮「截图提问」的发送路径）：问答引擎 + 全图片时转 base64 直接进当轮
    // LLM 请求（openai image_url / anthropic image 块，媒体面板同款），不上传工作区。
    // meta.attachments 只留 {name, size} 供气泡 chip 渲染；base64 不落 storage（任务轮
    // 轨迹剥附件同款纪律）。读取失败整体拦下，chips 原地保留可重试
    if (currentEngine() !== 'agent') {
      const turnImages = [];
      for (const p of pending) {
        const data = await fileToBase64Data(p.file);
        if (!data) {
          showToast(R.toast, `${p.name} 读取失败，请重试`, 'error');
          return;
        }
        turnImages.push({ kind: 'image', mime: p.file.type, name: p.name, data });
      }
      for (const p of pendingAttachments) releaseThumbUrl(p); // 缩略图 objectURL 随清空释放
      pendingAttachments = [];
      sendSeq++; // composer 即刻清空：在途截图落定守卫以此为据（见 captureScreenshotQuestion / fpCommit）
      renderAttachRow();
      if (selQuote) { selQuote = ''; renderCtxRow(); }
      R.input.value = '';
      autoGrow();
      await sendPrepared(
        quotedText,
        { attachments: pending.map((p) => ({ name: p.name, size: p.size })) },
        text ? '' : (pending.length === 1 ? pending[0].name : `图片消息（${pending.length} 张图片）`),
        { turnImages },
      );
      return;
    }
    // 带附件：先确保会话存在（工作区 id = 会话 id，先建会话再上传）→ 逐个上传 → 成功后才清输入。
    // 大附件上传可能跑几分钟，上传期就占住会话（发送管线 sendPreparedInner 里的 hold 与这里嵌套）
    R.send.disabled = true;
    try {
      let conv = conversations.find((c) => c.id === currentId);
      if (!conv) {
        conv = newConv(pending.length === 1 ? pending[0].name : '附件消息');
        conversations.unshift(conv);
        currentId = conv.id;
        await saveConversations(conversations);
        renderConvList();
      }
      const hb = occupancy.hold(conv.id);
      try {
        const settings = await loadSettings();
        const cwdBase = settings.agentBridge.baseDir || '';
        const attachments = [];
        for (const p of pending) {
          showToast(R.toast, `上传 ${p.name}…`, 'info', true);
          const r = await agentClient.uploadFile({
            cwdBase,
            workspaceId: conv.id,
            relPath: 'uploads/' + sanitizeName(p.name),
            file: p.file,
            onProgress: (done, total) => {
              showToast(R.toast, `上传 ${p.name} ${Math.round((done / total) * 100)}%`, 'info', true);
            },
          });
          attachments.push({ name: p.name, path: r.path, relPath: 'uploads/' + r.name });
        }
        for (const p of pendingAttachments) releaseThumbUrl(p); // 缩略图 objectURL 随清空释放
        pendingAttachments = [];
        sendSeq++; // 同上：agent 附件上传成功后的清空也递增
        renderAttachRow();
        if (selQuote) { selQuote = ''; renderCtxRow(); } // 引用 chip 同附件：上传成功才清，失败保留重试
        R.input.value = '';
        autoGrow();
        await sendPrepared(
          quotedText,
          { attachments },
          text ? '' : (pending.length === 1 ? pending[0].name : `附件消息（${pending.length} 个文件）`),
        );
      } finally {
        hb.release();
      }
    } catch (e) {
      // 上传失败：文本与 chips 原地保留，可重试（bridge 侧重名自动加后缀，不会覆盖）
      showToast(R.toast, `附件上传失败：${e.message}`, 'error');
    } finally {
      syncOccupancyUi(); // 恢复发送钮：占用态由它统一判（含占用恰好在恢复前开始的情况）
    }
  }

  // 撤掉一个会话的排队消息：排队消息已作为 user 消息落盘（留在会话记录里），撤的只是
  // 自动发送——否则本轮收尾后 drainAgentQueue 立刻开下一轮，看起来像停不掉
  function dropAgentQueueFor(convId) {
    let dropped = 0;
    for (let i = agentQueue.length - 1; i >= 0; i--) {
      if (agentQueue[i].convId === convId) { agentQueue.splice(i, 1); dropped++; }
    }
    if (dropped) showToast(R.toast, `已停止本轮，并取消 ${dropped} 条排队消息的自动发送（消息仍在会话中）`);
  }

  // agent 轮的停止（停止按钮 / 关自动放行时复用）：撤排队 + bridge cancel + 本地兜底收尾。
  // 幂等：点标记与停止按钮连着来、或 session 存储事件与本地点击先后到达，都不会重复撤
  // 队列 / 重复发取消。返回是否真发起了停止（false = 本来就没在跑 / 已停过）。
  // 启动窗口（streaming 已置、agentTurn 还没建：ensureReady / 同步知识库 / 建 session 在途）
  // 记下 pending，runAgentTurn 建好 agentTurn 后就地按「已停止」收场——此刻 prompt 还没发出，
  // bridge 无从取消，也不发
  function stopAgentTurn() {
    const turn = agentTurn;
    if (turn?.stopHit) return false;
    if (!turn) {
      if (streaming?.kind !== 'agent' || agentStopPending) return false;
      agentStopPending = true;
      dropAgentQueueFor(streaming.convId);
      return true;
    }
    turn.stopHit = true;
    dropAgentQueueFor(turn.conv.id);
    // 正常路径：bridge 送达取消，turn_end(cancelled) 事件驱动收尾；
    // bridge 不在线时 cancel 发不出去（30s 超时或当场 reject），turn_end 不会来——本地按「已停止」收尾
    agentClient.cancel(turn.sessionId).catch(() => {
      if (agentTurn?.interrupt) {
        agentTurn.state.stopReason = 'cancelled';
        agentTurn.interrupt(''); // 空错误 + stopReason=cancelled → 按已停止收尾
      }
    });
    // cancel 送达也未必出 turn_end：老版本 bridge 没有 abort 宽限收场，SDK 卡死时
    // for await 永不返回。8 秒还没收场就本地收尾，UI 不永久卡流式态；bridge 端轮次
    // 可能还活着，提示重启 bridge 兜底
    setTimeout(() => {
      if (agentTurn === turn && !turn.settled && turn.interrupt) {
        turn.state.stopReason = 'cancelled';
        turn.interrupt('');
        showToast(R.toast, 'SDK 未响应取消，已本地停止本轮；bridge 进程可能仍在跑，可在设置页重启 bridge 兜底', 'error', true);
      }
    }, 8000);
    return true;
  }

  // 停止按钮：仅 agent 轮（LLM 轮的停止仍是发送按钮切换）。发送按钮在 agent 轮走正常发送 → 入队
  R.stop.addEventListener('click', () => {
    stopAgentTurn();
  });

  async function regenerate() {
    if (streaming) return;
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv) return;
    if (convWriteBlocked(conv.id)) return; // 占用下不重发
    await ensureKbAccess(conv);
    const lastUserIdx = conv.items.map((i) => i.type).lastIndexOf('question');
    if (lastUserIdx === -1) return;
    const hb = occupancy.hold(conv.id);
    try {
      // 丢弃最后的助手回复（如有），重发最后一条用户消息
      if (lastUserIdx < conv.items.length - 1) {
        conv.items = conv.items.slice(0, lastUserIdx + 1);
        await saveConversations(conversations);
      }
      renderMessages();
      if (currentEngine() === 'agent') await runAgentTurn(conv, conv.items[lastUserIdx], selectedAgent());
      else await runAssistantTurn(conv, conv.items[lastUserIdx], selectedLlm());
    } finally {
      hb.release();
    }
  }

  // ---- 附件（本条消息）：回形针 / 拖放 / 粘贴，发送时上传工作区 uploads/ ----
  const MAX_ATTACH_BYTES = 100 * 1024 * 1024;
  let pendingAttachments = []; // {file, name, size, thumbUrl?}（thumbUrl：图片附件的本地预览 objectURL，惰性建）
  let sendSeq = 0; // send() 清空 composer 时递增：异步完成的截图凭开始时的快照判断「点下按钮后用户是否已发送」，迟到即弃

  // 图片附件缩略图（三十四轮任务 B）：File 已在手，本地 objectURL 直出（不重压缩）。
  // 惰性创建、失败记 null——chip 退回纯文件图标形态，不挡发送
  function ensureThumbUrl(p) {
    if (!p || !p.file || !String(p.file.type || '').startsWith('image/')) return null;
    if (p.thumbUrl !== undefined) return p.thumbUrl;
    try {
      p.thumbUrl = URL.createObjectURL(p.file);
    } catch {
      p.thumbUrl = null;
    }
    return p.thumbUrl;
  }

  // 释放缩略图 objectURL（移除 chip / 发送清空 / 截图顶替的时机都要放，防内存滞留）。
  // 预览 lightbox 若正开着同一张图：图已加载完成，revoke 不影响已上屏的显示
  function releaseThumbUrl(p) {
    if (p && p.thumbUrl) {
      try { URL.revokeObjectURL(p.thumbUrl); } catch { /* 尽力 */ }
    }
    if (p) p.thumbUrl = null;
  }

  // 图片放大预览（三十四轮任务 B）：轻量 lightbox（点图不关、点背板 / Esc 关）。
  // Esc 用捕获层并停传播——整页截图进行中按 Esc 是取消长图，预览开着时 Esc 只该关预览
  let lightboxEl = null;
  const lightboxOpen = () => !!lightboxEl;
  function closeImgLightbox() {
    if (!lightboxEl) return;
    const el = lightboxEl;
    lightboxEl = null;
    el.remove();
  }
  function openImgLightbox(src, name) {
    closeImgLightbox();
    const box = document.createElement('div');
    box.className = 'om-img-lightbox';
    const img = document.createElement('img');
    img.src = src;
    if (name) img.alt = name;
    box.appendChild(img);
    box.addEventListener('click', (e) => { if (e.target === box) closeImgLightbox(); });
    document.body.appendChild(box);
    lightboxEl = box;
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && lightboxEl) {
      e.stopPropagation();
      closeImgLightbox();
    }
  }, true);

  function renderAttachRow() {
    R.attachRow.innerHTML = '';
    pendingAttachments.forEach((p, i) => {
      const chip = document.createElement('div');
      chip.className = 'om-attach-chip';
      const thumb = ensureThumbUrl(p);
      if (thumb) {
        // 图片附件：chip 前端放本地缩略图（36px 高圆角），点开放大预览；文件图标省略
        const img = document.createElement('img');
        img.className = 'om-chip-thumb';
        img.src = thumb;
        img.alt = '';
        img.addEventListener('click', () => openImgLightbox(thumb, p.name));
        chip.appendChild(img);
      } else {
        chip.appendChild(svgIcon('file', 12));
      }
      const name = document.createElement('span');
      name.className = 'om-chip-name';
      name.textContent = p.name;
      chip.appendChild(name);
      chip.title = `${p.name}（${(p.size / 1048576).toFixed(2)} MB）`;
      const del = document.createElement('button');
      del.textContent = '×';
      del.title = '移除';
      del.addEventListener('click', () => {
        releaseThumbUrl(pendingAttachments[i]);
        pendingAttachments.splice(i, 1);
        renderAttachRow();
      });
      chip.appendChild(del);
      R.attachRow.appendChild(chip);
    });
  }

  function addPendingFiles(files) {
    for (const f of files) {
      if (f.size > MAX_ATTACH_BYTES) {
        showToast(R.toast, `${f.name} 超过 100MB，已跳过`, 'error');
        continue;
      }
      const total = pendingAttachments.reduce((s, p) => s + p.size, 0) + f.size;
      if (total > MAX_ATTACH_BYTES) {
        showToast(R.toast, '附件总量超过 100MB，后面的文件未加入', 'error');
        break;
      }
      if (pendingAttachments.some((p) => p.name === f.name && p.size === f.size)) continue;
      pendingAttachments.push({ file: f, name: f.name, size: f.size });
    }
    renderAttachRow();
  }

  const attachInput = document.createElement('input');
  attachInput.type = 'file';
  attachInput.multiple = true;
  attachInput.hidden = true;
  R.composer.appendChild(attachInput);
  attachInput.addEventListener('change', () => {
    addPendingFiles(attachInput.files);
    attachInput.value = '';
  });
  R.attachBtn.addEventListener('click', () => attachInput.click());

  // 拖放目标盖整个 composer；带文件的拖拽才拦截（文本拖放不响应）
  const inputCard = R.composer.querySelector('.om-input-card');
  R.composer.addEventListener('dragover', (e) => {
    if (![...(e.dataTransfer?.types ?? [])].includes('Files')) return;
    e.preventDefault();
    inputCard.classList.add('om-dragover');
  });
  R.composer.addEventListener('dragleave', () => inputCard.classList.remove('om-dragover'));
  R.composer.addEventListener('drop', (e) => {
    inputCard.classList.remove('om-dragover');
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    addPendingFiles(e.dataTransfer.files);
  });
  R.input.addEventListener('paste', (e) => {
    if (!e.clipboardData?.files?.length) return;
    e.preventDefault();
    addPendingFiles(e.clipboardData.files);
  });

  // ---- 知识库（会话级）：上传件进工作区 knowledge/；本地路径原地引用（additionalDirectories） ----
  const kbPop = document.createElement('div');
  kbPop.className = 'om-kb-pop';
  kbPop.hidden = true;
  R.composer.appendChild(kbPop);

  async function saveKnowledge(conv, knowledge) {
    await patchConversation(conv, (c) => { c.knowledge = knowledge; });
    syncEngineUi();
    renderKbPop();
  }

  function kbEntryEl(entry, conv) {
    const row = document.createElement('div');
    row.className = 'om-kb-item';
    row.dataset.kbId = entry.id;
    const isDir = entry.kind === 'local' || ((entry.kind === 'handle' || entry.kind === 'snapshot') && entry.handleKind === 'dir');
    row.appendChild(svgIcon(isDir ? 'folder' : 'file', 13));
    const path = document.createElement('span');
    path.className = 'om-kb-path';
    if (entry.kind === 'handle' || entry.kind === 'snapshot') {
      path.textContent = entry.name; // 文件夹靠图标区分：路径格是 RTL 省略，尾斜杠会跑到前面
      path.title = entry.kind === 'snapshot'
        ? `只读快照（已复制进扩展存储${entry.count ? `，${entry.count} 个文件` : ''}，无需 bridge）：LLM 任务可列 / 搜 / 读；要修改请到侧边栏 / 聊天页授权`
        : '本机授权（浏览器直接读取，无需 bridge）：LLM 任务按需读写；Agent 发送前自动同步到工作区';
    } else {
      path.textContent = entry.kind === 'local' ? entry.path : `${entry.relPath}（${entry.name}）`;
      path.title = entry.kind === 'local' ? entry.path : entry.relPath;
    }
    row.appendChild(path);
    if (entry.kind === 'handle' || entry.kind === 'snapshot') {
      const tag = document.createElement('span');
      tag.className = 'om-kb-tag';
      tag.textContent = entry.kind === 'snapshot' ? '快照' : '本机授权';
      row.appendChild(tag);
    }
    const del = document.createElement('button');
    del.textContent = '×';
    del.title = '移除';
    del.addEventListener('click', () => {
      if (entry.kind === 'handle' || entry.kind === 'snapshot') deleteHandle(entry.id).catch(() => {});
      saveKnowledge(conv, (conv.knowledge || []).filter((k) => k.id !== entry.id));
    });
    row.appendChild(del);
    return row;
  }

  function renderKbPop() {
    if (kbBrowser.open) {
      renderKbBrowser();
      return;
    }
    if (projDirBrowser.open) {
      renderProjDirBrowser();
      return;
    }
    const conv = conversations.find((c) => c.id === currentId);
    kbPop.innerHTML = '';
    const entries = conv?.knowledge ?? [];
    const head = document.createElement('div');
    head.className = 'om-kb-head';
    head.textContent = `知识库（本对话，${entries.length} 项）`;
    kbPop.appendChild(head);
    // 工作目录绑定：agent 的 cwd。未绑定时是 baseDir/<会话 id> 独立工作区
    const dirRow = document.createElement('div');
    dirRow.className = 'om-kb-cwd';
    const dirLabel = document.createElement('span');
    dirLabel.className = 'om-kb-cwd-path';
    dirLabel.textContent = conv?.projectDir ? `工作目录：${conv.projectDir}` : '工作目录：默认独立工作区';
    dirLabel.title = conv?.projectDir || '未绑定项目目录，agent 在会话专属工作区内工作';
    dirRow.appendChild(dirLabel);
    if (conv) {
      const bind = document.createElement('button');
      bind.textContent = conv.projectDir ? '更改' : '绑定';
      bind.title = '把本机项目目录设为 agent 工作目录（cwd），下一轮生效';
      bind.addEventListener('click', () => {
        projDirBrowser.open = true;
        fsBrowse(projDirBrowser, projDirBrowser.path || conv.projectDir || '~', kbPop, renderKbPop);
      });
      dirRow.appendChild(bind);
      if (conv.projectDir) {
        const unbind = document.createElement('button');
        unbind.textContent = '清除';
        unbind.title = '解绑项目目录，恢复独立工作区';
        unbind.addEventListener('click', async () => {
          await patchConversation(conv, (c) => { delete c.projectDir; });
          renderKbPop();
          syncEngineUi();
          showToast(R.toast, '已恢复独立工作区（下一轮生效）');
        });
        dirRow.appendChild(unbind);
      }
    }
    // 工作目录绑定与 bridge 类入口只对 Agent 引擎有意义；LLM 引擎只留浏览器授权
    const agentMode = currentEngine() === 'agent';
    if (agentMode) kbPop.appendChild(dirRow);
    const list = document.createElement('div');
    list.className = 'om-kb-list';
    if (conv) for (const k of entries) list.appendChild(kbEntryEl(k, conv));
    kbPop.appendChild(list);
    const actions = document.createElement('div');
    actions.className = 'om-kb-actions';
    // 浏览器授权（File System Access）：不依赖 bridge，LLM 任务直接读写；Agent 发送前自动同步到工作区
    const grantDir = document.createElement('button');
    grantDir.className = 'om-kb-primary';
    grantDir.dataset.kbAct = 'grant-dir';
    grantDir.textContent = '授权文件夹';
    grantDir.title = '选择本机文件夹并授权浏览器访问（无需 bridge）：LLM 任务可读取 / 搜索 / 修改；Agent 发送前自动同步';
    grantDir.addEventListener('click', () => addKbHandle('dir'));
    const grantFile = document.createElement('button');
    grantFile.className = 'om-kb-primary';
    grantFile.dataset.kbAct = 'grant-file';
    grantFile.textContent = '授权文件';
    grantFile.title = '选择本机文件（可多选）并授权浏览器访问（无需 bridge）';
    grantFile.addEventListener('click', () => addKbHandle('file'));
    const browse = document.createElement('button');
    browse.textContent = '浏览本机…';
    browse.title = '经 bridge 在文件系统里勾选真实路径，零拷贝引用（Agent 引擎）';
    browse.addEventListener('click', () => kbBrowse(kbBrowser.path || '~'));
    const pickFiles = document.createElement('button');
    pickFiles.textContent = '上传文件';
    pickFiles.title = '经 bridge 把内容拷贝进工作区 knowledge/（Agent 引擎）';
    pickFiles.addEventListener('click', () => kbFileInput.click());
    const pickDir = document.createElement('button');
    pickDir.textContent = '上传目录';
    pickDir.title = '经 bridge 把目录内容拷贝进工作区 knowledge/（保留层级，Agent 引擎）';
    pickDir.addEventListener('click', () => kbDirInput.click());
    const pathInput = document.createElement('input');
    pathInput.type = 'text';
    pathInput.placeholder = '本地绝对路径（目录或文件），回车添加';
    pathInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        const p = pathInput.value.trim();
        if (p) {
          pathInput.value = '';
          addKbLocalPath(p);
        }
      }
    });
    // Agent：全部入口。LLM：浏览器授权 + 走 bridge 的「浏览本机…」/ 路径输入（聊天卡里浏览器弹不了
    // 文件选择框，这是卡片里零拷贝引用的办法）；「上传」是把内容拷进 Agent 工作区，LLM 用不上。
    // 网页里的聊天卡（跨源 iframe）：「授权文件夹 / 文件」降级为只读快照（input file 复制进
    // IndexedDB，无需 bridge）——没装 bridge 的机器上卡片也有完整的本机知识库入口
    const inCard = window.parent !== window;
    if (inCard) {
      grantDir.title = '选择文件夹做只读快照（聊天卡无法弹授权框；无需 bridge）：LLM 任务可列 / 搜 / 读，Agent 发送前自动同步；要修改文件请到侧边栏 / 聊天页授权';
      grantFile.title = '选择文件（可多选）做只读快照（聊天卡无法弹授权框；无需 bridge）：LLM 问答 / 任务可用';
    }
    if (agentMode) actions.append(grantDir, grantFile, browse, pickFiles, pickDir, pathInput);
    else actions.append(grantDir, grantFile, browse, pathInput);
    kbPop.appendChild(actions);
    if (!agentMode) {
      const hint = document.createElement('div');
      hint.className = 'om-kb-hint';
      hint.textContent = currentEngine() === 'llm' && conversations.find((c) => c.id === currentId)?.llmMode !== 'tools'
        ? 'LLM 问答：单个文件会附进上下文；分析文件夹 / 项目请切到「LLM 任务」。'
        : 'LLM 任务：模型可列目录、搜索、读取（代码 / Markdown / Word / Excel / PPT / PDF / 图片），修改文件前会先给你看 diff 确认。';
      hint.textContent += inCard
        ? ' 聊天卡里「授权文件夹 / 文件」以只读快照添加（复制进扩展存储，无需 bridge、不可写）；持久授权与写入请到侧边栏 / 聊天页。「浏览本机…」/ 粘贴路径需 bridge 在运行。'
        : ' 「授权文件夹 / 文件」用浏览器选择框（无需 bridge）；「浏览本机…」/ 粘贴路径经 bridge 读取。';
      kbPop.appendChild(hint);
    }
    // 本地路径存在性复查：不存在的划线提示，不拦截发送
    if (conv) {
      for (const k of entries.filter((x) => x.kind === 'local')) {
        agentClient.fsCheck(k.path)
          .then((r) => {
            if (!r.exists) kbPop.querySelector(`[data-kb-id='${k.id}']`)?.classList.add('is-missing');
          })
          .catch(() => {});
      }
    }
  }

  const kbFileInput = document.createElement('input');
  kbFileInput.type = 'file';
  kbFileInput.multiple = true;
  kbFileInput.hidden = true;
  R.composer.appendChild(kbFileInput);
  kbFileInput.addEventListener('change', () => {
    addKbUploads([...kbFileInput.files].map((f) => ({ f, rel: f.name })));
    kbFileInput.value = '';
  });

  const kbDirInput = document.createElement('input');
  kbDirInput.type = 'file';
  kbDirInput.webkitdirectory = true;
  kbDirInput.multiple = true;
  kbDirInput.hidden = true;
  R.composer.appendChild(kbDirInput);
  kbDirInput.addEventListener('change', () => {
    addKbUploads([...kbDirInput.files].map((f) => ({ f, rel: f.webkitRelativePath || f.name })));
    kbDirInput.value = '';
  });

  async function addKbUploads(files) {
    if (!files.length) return;
    if (files.length > 200) {
      showToast(R.toast, '一次最多上传 200 个文件：大目录请改用「本地路径」引用', 'error');
      return;
    }
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv) return;
    R.send.disabled = true;
    try {
      await agentClient.ensureReady();
      const settings = await loadSettings();
      const cwdBase = settings.agentBridge.baseDir || '';
      const added = [];
      for (const { f, rel } of files) {
        showToast(R.toast, `上传 ${rel}…`, 'info', true);
        const r = await agentClient.uploadFile({
          cwdBase,
          workspaceId: conv.id,
          relPath: 'knowledge/' + sanitizeName(rel),
          file: f,
        });
        added.push({ id: crypto.randomUUID(), kind: 'upload', name: f.name, relPath: 'knowledge/' + r.name });
      }
      await saveKnowledge(conv, [...(conv.knowledge ?? []), ...added]);
      showToast(R.toast, `知识库已添加 ${added.length} 项`);
    } catch (e) {
      showToast(R.toast, `知识库上传失败：${e.message}`, 'error');
    } finally {
      syncOccupancyUi(); // 恢复发送钮：占用态由它统一判
    }
  }

  // 浏览器授权的本机文件夹 / 文件：句柄存 IndexedDB（kb/store.js），会话里只记元数据。
  // wsPath：Agent 同步到工作区的落点（knowledge/<名称>，与已有条目重名时加序号）
  async function addKbHandle(kind) {
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv) return;
    // 网页里的聊天卡（跨源 iframe）：Chrome 禁弹 File System Access 选择框、也禁跨源
    // requestPermission（侧边栏授过的句柄在卡片里读不了）——降级为只读快照，无需 bridge
    if (window.parent !== window) return addKbSnapshot(kind, conv);
    let handles;
    try {
      if (kind === 'dir') {
        if (typeof window.showDirectoryPicker !== 'function') throw new Error('当前浏览器不支持');
        handles = [await window.showDirectoryPicker({ id: 'om-kb', mode: 'read' })];
      } else {
        if (typeof window.showOpenFilePicker !== 'function') throw new Error('当前浏览器不支持');
        handles = await window.showOpenFilePicker({ id: 'om-kb', multiple: true });
      }
    } catch (e) {
      if (e?.name === 'AbortError') return; // 用户取消
      showToast(R.toast, `无法打开本机文件选择框：${e.message}`, 'error');
      return;
    }
    const used = new Set((conv.knowledge ?? []).map((k) => k.wsPath).filter(Boolean));
    const added = [];
    for (const h of handles) {
      const id = crypto.randomUUID();
      await putHandle(id, h);
      let ws = `knowledge/${sanitizeName(h.name)}`;
      for (let i = 2; used.has(ws); i++) ws = `knowledge/${sanitizeName(h.name)}-${i}`;
      used.add(ws);
      added.push({ id, kind: 'handle', name: h.name, handleKind: h.kind === 'directory' ? 'dir' : 'file', wsPath: ws });
    }
    await saveKnowledge(conv, [...(conv.knowledge ?? []), ...added]);
    const hint = currentEngine() === 'llm' && conv.llmMode !== 'tools' && added.some((a) => a.handleKind === 'dir')
      ? '（LLM 问答只附带单个文件，分析文件夹请切到「LLM 任务」）' : '';
    showToast(R.toast, `知识库已添加 ${added.map((a) => a.name).join('、')}${hint}`);
  }

  // 聊天卡降级添加：<input type="file">（跨源 iframe 里也能弹）选文件 → 只读快照条目
  // （kind:'snapshot'）。字节复制进扩展 IndexedDB：LLM 问答 / LLM 任务 / Agent 同步都能用，
  // 不依赖原文件还在、不需要 bridge；不可写。上限与 Agent 同步一致，超了提示去侧边栏按需授权
  async function addKbSnapshot(kind, conv) {
    const files = await pickSnapshotFiles(kind);
    if (!files.length) return; // 用户取消
    let bytes = 0;
    for (const f of files) bytes += f.size;
    if (files.length > 200 || files.some((f) => f.size > 50 * 1024 * 1024) || bytes > 200 * 1024 * 1024) {
      showToast(R.toast, `快照过大（${files.length} 个文件、${Math.round(bytes / 1048576)} MB；上限 200 个、单个 50 MB、合计 200 MB）：请在侧边栏 / 聊天页「授权文件夹」，按需读取不用拷贝`, 'error');
      return;
    }
    const used = new Set((conv.knowledge ?? []).map((k) => k.wsPath).filter(Boolean));
    const wsOf = (base) => {
      let p = `knowledge/${sanitizeName(base)}`;
      for (let i = 2; used.has(p); i++) p = `knowledge/${sanitizeName(base)}-${i}`;
      used.add(p);
      return p;
    };
    const added = [];
    if (kind === 'dir') {
      // webkitdirectory 的相对路径是「所选文件夹/内部路径」，剥掉首段挂进快照
      const rels = files.map((f) => String(f.webkitRelativePath || ''));
      const rootName = rels.find(Boolean)?.split('/')[0] || '快照';
      const id = crypto.randomUUID();
      await putSnapshot(id, { files: files.map((f, i) => ({ rel: rels[i] ? rels[i].split('/').slice(1).join('/') : f.name, file: f })) });
      added.push({ id, kind: 'snapshot', name: rootName, handleKind: 'dir', wsPath: wsOf(rootName), count: files.length });
    } else {
      for (const f of files) {
        const id = crypto.randomUUID();
        await putSnapshot(id, { files: [{ rel: '', file: f }] });
        added.push({ id, kind: 'snapshot', name: f.name, handleKind: 'file', wsPath: wsOf(f.name) });
      }
    }
    await saveKnowledge(conv, [...(conv.knowledge ?? []), ...added]);
    const hint = currentEngine() === 'llm' && conv.llmMode !== 'tools' && added.some((a) => a.handleKind === 'dir')
      ? '（LLM 问答只附带单个文件，分析文件夹请切到「LLM 任务」）' : '';
    showToast(R.toast, `已添加快照${kind === 'dir' ? `（${files.length} 个文件）` : ''}：只读副本、无需 bridge${hint}`);
  }

  // 快照的文件选择：挂进 DOM（隐藏）。真实用户点击弹系统选择框（iframe 内允许）；
  // 自动化测试可直接对它赋 files 后派发 change
  function pickSnapshotFiles(kind) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.dataset.omSnapshot = kind;
      if (kind === 'dir') input.webkitdirectory = true;
      input.hidden = true;
      const done = (files) => { input.remove(); resolve(files); };
      input.addEventListener('change', () => done([...input.files]), { once: true });
      input.addEventListener('cancel', () => done([]), { once: true });
      R.composer.appendChild(input);
      input.click();
    });
  }

  // 发送前确认本机授权（此时处在点击 / 回车的用户手势内，可弹浏览器授权提示）。
  // 浏览器重启后授权会回到「询问」状态，这里一次性补授；被拒的条目本轮跳过
  async function ensureKbAccess(conv) {
    const entries = (conv?.knowledge ?? []).filter((k) => k.kind === 'handle');
    if (!entries.length) return;
    const { roots, missing } = await loadRoots(entries);
    const denied = [];
    for (const r of roots) {
      if ((await ensurePermission(r.handle, 'read', true)) !== 'granted') denied.push(r.name);
    }
    if (missing.length || denied.length) {
      showToast(R.toast, [
        missing.length ? `${missing.map((m) => m.name).join('、')} 的授权已失效（浏览器数据被清理），请在知识库里移除后重新添加` : '',
        denied.length ? `未获得 ${denied.join('、')} 的访问授权，本轮跳过` : '',
      ].filter(Boolean).join('；'), 'error');
    }
  }

  // 可用的本机知识库根；不弹提示。
  //   浏览器授权的句柄（kind:'handle'）：要有 read 授权；
  //   只读快照（kind:'snapshot'，聊天卡降级添加）：字节已在 IndexedDB，直接可用、无需授权；
  //   bridge 管的本机路径（kind:'local'，「浏览本机…」/ 路径输入添加）：bridge 在线才能读。
  //     LLM 引擎用 bridge:true 一并带上——聊天卡里浏览器弹不了文件选择框，走 bridge 就没有这个限制；
  //     Agent 同步（syncKbToWorkspace）只要句柄，bridge 路径 Agent 本来就能直接读，别再拷一份
  async function grantedRoots(conv, { bridge = false } = {}) {
    const { roots } = await loadRoots(conv?.knowledge ?? []);
    const out = [];
    for (const r of roots) if ((await ensurePermission(r.handle, 'read', false)) === 'granted') out.push(r);
    if (bridge) {
      const { roots: br, skipped } = await loadBridgeRoots(agentClient, conv?.knowledge ?? [], new Set(out.map((r) => r.name)));
      out.push(...br);
      if (skipped.length) {
        showToast(R.toast, `知识库里的本机路径本轮不可用：${skipped.map((s) => `${s.name}（${s.reason}）`).join('；')}`, 'error');
      }
    }
    return out;
  }

  async function addKbLocalPath(path) {
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv) return;
    try {
      await agentClient.ensureReady();
      const r = await agentClient.fsCheck(path);
      if (!r.exists) {
        showToast(R.toast, `路径不存在：${path}`, 'error');
        return;
      }
      await saveKnowledge(conv, [...(conv.knowledge ?? []), { id: crypto.randomUUID(), kind: 'local', path }]);
      showToast(R.toast, '已添加本地路径');
    } catch (e) {
      showToast(R.toast, `无法校验路径（bridge 未连接？）：${e.message}`, 'error');
    }
  }

  // ---- 通用本机目录浏览器（fs.list）：knowledge 模式勾选真实路径零拷贝引用、跨目录累积；
  // pickDir 模式无勾选，确认即返回当前目录。知识库面板与导出弹层各持一个 state 实例 ----
  function createFsBrowserState() {
    return { open: false, path: '', parent: '', entries: [], truncated: false, selected: new Set() };
  }

  async function fsBrowse(state, path, host, rerender) {
    try {
      await agentClient.ensureReady();
      // 异步往返期间给出加载态，避免点击后界面无变化像「没反应」
      if (state.open) {
        const crumb = host.querySelector('.om-kb-crumb');
        if (crumb) crumb.textContent = `${path} …`;
        const list = host.querySelector('.om-kb-list');
        if (list) list.textContent = '加载中…';
      }
      const r = await agentClient.fsList(path || '~');
      Object.assign(state, { open: true, path: r.path, parent: r.parent, entries: r.entries, truncated: r.truncated });
      rerender();
    } catch (e) {
      rerender(); // 恢复原列表（加载态只是替换文本）
      showToast(R.toast, `无法浏览目录（bridge 未连接或路径不可读？）：${e.message}`, 'error');
    }
  }

  function renderFsBrowser(host, state, { mode, navigate, onConfirm, onClose }) {
    const picking = mode === 'pickDir';
    host.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'om-kb-head';
    const crumb = document.createElement('span');
    crumb.className = 'om-kb-crumb';
    crumb.textContent = state.path;
    crumb.title = state.path;
    const up = document.createElement('button');
    up.textContent = '↑ 上级';
    up.title = state.parent;
    up.disabled = !state.parent || state.parent === state.path;
    up.addEventListener('click', () => navigate(state.parent));
    // 路径跳转：粘贴绝对路径（如 E:\code）回车直达，跨盘不用层层上级
    const jump = document.createElement('input');
    jump.type = 'text';
    jump.className = 'om-kb-jump';
    jump.placeholder = '路径跳转';
    jump.title = '输入或粘贴本机绝对路径，回车进入';
    jump.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        const p = jump.value.trim();
        if (p) navigate(p);
      }
    });
    const close = document.createElement('button');
    close.textContent = '✕';
    close.title = '关闭浏览器';
    close.addEventListener('click', onClose);
    head.append(crumb, jump, up, close);
    host.appendChild(head);
    const list = document.createElement('div');
    list.className = 'om-kb-list om-kb-browser';
    for (const entry of state.entries) {
      const row = document.createElement('div');
      row.className = 'om-kb-row';
      const box = picking ? null : document.createElement('input');
      if (box) {
        box.type = 'checkbox';
        box.checked = state.selected.has(entry.path);
        box.addEventListener('change', () => {
          if (box.checked) state.selected.add(entry.path);
          else state.selected.delete(entry.path);
          updateConfirm();
        });
        row.appendChild(box);
      }
      row.appendChild(svgIcon(entry.isDirectory ? 'folder' : 'file', 13));
      const name = document.createElement('span');
      name.className = 'om-kb-name';
      name.textContent = entry.name;
      name.title = entry.path;
      row.appendChild(name);
      if (entry.isDirectory) {
        const enter = document.createElement('button');
        enter.className = 'om-kb-enter';
        enter.textContent = '进入';
        enter.addEventListener('click', (e) => { e.stopPropagation(); navigate(entry.path); });
        row.appendChild(enter);
      }
      row.addEventListener('click', (e) => {
        if ((box && e.target === box) || e.target.tagName === 'BUTTON') return;
        if (entry.isDirectory) navigate(entry.path);
        else if (box) box.click();
      });
      list.appendChild(row);
    }
    host.appendChild(list);
    const actions = document.createElement('div');
    actions.className = 'om-kb-actions';
    const confirmBtn = document.createElement('button');
    if (picking) confirmBtn.textContent = '选择此目录';
    confirmBtn.addEventListener('click', () => onConfirm(state.path));
    const updateConfirm = () => {
      if (picking) return; // pickDir：目标就是当前目录，恒可确认
      const n = state.selected.size;
      confirmBtn.textContent = n ? `添加所选（${n}）` : '添加所选';
      confirmBtn.disabled = !n;
    };
    const cancel = document.createElement('button');
    cancel.textContent = '取消';
    cancel.addEventListener('click', onClose);
    actions.append(confirmBtn, cancel);
    if (state.truncated) {
      const note = document.createElement('span');
      note.className = 'om-kb-note';
      note.textContent = '目录超 1000 项已截断，可直接键入路径定位';
      actions.appendChild(note);
    }
    host.appendChild(actions);
    updateConfirm();
  }

  // 知识库实例：多选真实路径加入会话知识库
  const kbBrowser = createFsBrowserState();

  function kbBrowse(path) {
    return fsBrowse(kbBrowser, path, kbPop, renderKbPop);
  }

  function closeKbBrowser() {
    kbBrowser.open = false;
    kbBrowser.selected.clear();
    renderKbPop();
  }

  async function commitKbBrowser() {
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv || !kbBrowser.selected.size) return;
    const added = [...kbBrowser.selected].map((path) => ({ id: crypto.randomUUID(), kind: 'local', path }));
    kbBrowser.open = false;
    kbBrowser.selected.clear();
    await saveKnowledge(conv, [...(conv.knowledge ?? []), ...added]);
    showToast(R.toast, `知识库已添加 ${added.length} 项`);
  }

  function renderKbBrowser() {
    renderFsBrowser(kbPop, kbBrowser, { mode: 'knowledge', navigate: kbBrowse, onConfirm: commitKbBrowser, onClose: closeKbBrowser });
  }

  // 工作目录绑定实例：pickDir 单目录模式，确认即写 conv.projectDir
  const projDirBrowser = createFsBrowserState();

  function closeProjDirBrowser() {
    projDirBrowser.open = false;
    projDirBrowser.selected.clear();
    renderKbPop();
  }

  async function commitProjDirBrowser(path) {
    projDirBrowser.open = false;
    projDirBrowser.selected.clear();
    const conv = conversations.find((c) => c.id === currentId);
    if (conv) {
      await patchConversation(conv, (c) => { c.projectDir = path; });
      syncEngineUi();
      showToast(R.toast, `工作目录已绑定 ${path}（下一轮生效）`);
    }
    renderKbPop();
  }

  function renderProjDirBrowser() {
    renderFsBrowser(kbPop, projDirBrowser, {
      mode: 'pickDir',
      navigate: (p) => fsBrowse(projDirBrowser, p, kbPop, renderKbPop),
      onConfirm: commitProjDirBrowser,
      onClose: closeProjDirBrowser,
    });
  }

  R.kbBtn.addEventListener('click', () => {
    // 三种引擎共用知识库：LLM 引擎用浏览器授权的本机文件夹 / 文件，bridge 类条目只对 Agent 生效
    kbPop.hidden = !kbPop.hidden;
    if (!kbPop.hidden) {
      renderKbPop();
      kbPop.querySelector('.om-kb-actions input')?.focus();
    }
  });
  // 点到面板与按钮之外即关闭
  document.addEventListener('click', (e) => {
    if (kbPop.hidden) return;
    if (kbPop.contains(e.target) || R.kbBtn.contains(e.target)) return;
    kbPop.hidden = true;
  });

  // ---- 导出会话为 Markdown：agent 引擎按会话记录拼全文，经 bridge fs.write 落盘
  // （默认工作区 docs/，绑定项目目录时落项目 docs/）；LLM 引擎一次性 streamChat
  // 总结生成后走 chrome.downloads 系统保存对话框 ----
  const exportPop = document.createElement('div');
  exportPop.className = 'om-export-pop';
  exportPop.hidden = true;
  R.topbar.appendChild(exportPop);

  const dirBrowser = createFsBrowserState();
  let exportName = '';
  let exportDir = '';

  // 文件名 YYYYMMDD-HHmm_<主题>.md：本地时间 + 标题清洗（非法字符→_、去尾点/空格、≤60 字）
  function defaultExportName(conv) {
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;
    const title = String(conv?.title || '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/, '')
      .trim()
      .slice(0, 60)
      .trim();
    return `${stamp}_${title || '会话总结'}.md`;
  }

  function closeExportPop() {
    dirBrowser.open = false;
    dirBrowser.selected.clear();
    exportPop.hidden = true;
  }

  function renderExportPop() {
    exportPop.innerHTML = '';
    if (dirBrowser.open) {
      renderFsBrowser(exportPop, dirBrowser, {
        mode: 'pickDir',
        navigate: (p) => fsBrowse(dirBrowser, p, exportPop, renderExportPop),
        onConfirm: (path) => {
          dirBrowser.open = false;
          dirBrowser.selected.clear();
          exportDir = path;
          renderExportPop();
        },
        onClose: () => {
          dirBrowser.open = false;
          dirBrowser.selected.clear();
          renderExportPop();
        },
      });
      return;
    }
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv) return;
    const form = document.createElement('div');
    form.className = 'om-export-form';
    const head = document.createElement('div');
    head.className = 'om-kb-head';
    head.textContent = '导出会话为 Markdown（完整内容）';
    form.appendChild(head);
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'om-export-name';
    nameInput.value = exportName;
    nameInput.placeholder = '文件名（.md）';
    nameInput.addEventListener('input', () => { exportName = nameInput.value; });
    form.appendChild(nameInput);
    if (currentEngine() === 'agent') {
      const where = document.createElement('div');
      where.className = 'om-export-where';
      const def = document.createElement('label');
      const defRadio = document.createElement('input');
      defRadio.type = 'radio';
      defRadio.name = 'om-export-where';
      defRadio.checked = !exportDir;
      def.append(defRadio, document.createTextNode('当前工作目录 docs/'));
      const custom = document.createElement('label');
      const customRadio = document.createElement('input');
      customRadio.type = 'radio';
      customRadio.name = 'om-export-where';
      customRadio.checked = !!exportDir;
      custom.append(customRadio, document.createTextNode('自定义目录'));
      const dirInput = document.createElement('input');
      dirInput.type = 'text';
      dirInput.className = 'om-export-dirpath';
      dirInput.value = exportDir;
      dirInput.placeholder = '本机绝对路径';
      dirInput.addEventListener('input', () => {
        exportDir = dirInput.value.trim();
        if (exportDir) customRadio.checked = true;
        else defRadio.checked = true;
      });
      const browseBtn = document.createElement('button');
      browseBtn.textContent = '浏览…';
      browseBtn.title = '在文件系统里选择目录';
      browseBtn.addEventListener('click', () => {
        dirBrowser.open = true;
        fsBrowse(dirBrowser, dirBrowser.path || exportDir || '~', exportPop, renderExportPop);
      });
      where.append(def, custom, dirInput, browseBtn);
      form.appendChild(where);
    } else {
      const note = document.createElement('div');
      note.className = 'om-export-note';
      note.textContent = 'LLM 引擎会话：导出时弹出系统保存对话框选择位置';
      form.appendChild(note);
    }
    const actions = document.createElement('div');
    actions.className = 'om-kb-actions';
    const go = document.createElement('button');
    go.textContent = '导出';
    go.addEventListener('click', exportSummary);
    const cancel = document.createElement('button');
    cancel.textContent = '取消';
    cancel.addEventListener('click', closeExportPop);
    actions.append(go, cancel);
    form.appendChild(actions);
    exportPop.appendChild(form);
  }

  async function exportSummary() {
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv || !conv.items.length || exporting || streaming) return;
    const raw = (exportName || '').trim() || defaultExportName(conv);
    const filename = raw.toLowerCase().endsWith('.md') ? raw : `${raw}.md`;
    if (/[\\/:*?"<>|]/.test(filename.slice(0, -3))) {
      showToast(R.toast, '文件名不能包含 \\ / : * ? " < > |', 'error');
      return;
    }
    const dir = exportDir.trim();
    closeExportPop();
    if (currentEngine() === 'agent') {
      // 全量整理导出：文档由扩展按会话记录拼好，经 bridge fs.write 直接落盘。
      // 不再让 agent 凭会话记忆总结——长会话被 agent 侧压缩后记忆只剩尾部，
      // 导出的文档会缺早期内容
      try {
        await agentClient.ensureReady();
        const md = buildConversationMarkdown(conv);
        let write;
        if (dir) {
          const r = await agentClient.fsCheck(dir);
          if (!r.exists || !r.isDirectory) {
            showToast(R.toast, `目录不存在或不是目录：${dir}`, 'error');
            return;
          }
          write = await agentClient.fsWrite({ path: `${dir.replace(/[\\/]+$/, '')}\\${filename}`, content: md });
        } else if (conv.projectDir) {
          // 会话绑定项目目录时 agent 的 cwd 是项目目录，docs/ 跟着落在项目里
          write = await agentClient.fsWrite({ path: `${conv.projectDir.replace(/[\\/]+$/, '')}\\docs\\${filename}`, content: md });
        } else {
          const settings = await loadSettings();
          write = await agentClient.fsWrite({
            cwdBase: settings.agentBridge.baseDir || '',
            workspaceId: conv.id,
            relPath: `docs/${filename}`,
            content: md,
          });
        }
        showToast(R.toast, `已导出：${write.path}`);
      } catch (e) {
        showToast(R.toast, `无法导出：${e.message}`, 'error');
      }
      return;
    }
    // LLM 引擎：不进 transcript，一次性生成后交给浏览器下载
    if (!ensureModel()) return;
    exporting = true;
    setBusyUi();
    showToast(R.toast, '正在生成总结…', 'info', true);
    try {
      const messages = conv.items
        .filter((i) => i.type === 'question' || (i.content && !i.error))
        .map((i) => ({ role: i.type === 'question' ? 'user' : 'assistant', content: i.content }));
      messages.push({
        role: 'user',
        content:
          `请把以上对话总结成一份 Markdown 文档。` +
          `结构：# ${conv.title}（含保存时间）；## 概述；## 关键结论与决定；## 重要代码与命令；## 待办事项。` +
          '只输出 Markdown 正文，不要输出其他说明。',
      });
      let md = '';
      let exportErr = '';
      const sel = selectedLlm();
      await streamChat({
        messages,
        model: sel.model,
        providerId: sel.providerId,
        onDelta: (d) => {
          if (d.error) exportErr = d.error.message || JSON.stringify(d.error);
          else if (d.text) md += d.text;
        },
      });
      if (exportErr) throw new Error(exportErr);
      if (!md.trim()) throw new Error('模型没有返回内容');
      const url = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
      await chrome.downloads.download({ url, filename, saveAs: true });
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      showToast(R.toast, '已生成总结，请在保存对话框中选择位置');
    } catch (e) {
      showToast(R.toast, `导出失败：${e.message}`, 'error');
    } finally {
      exporting = false;
      setBusyUi();
    }
  }

  // 导出弹层开关：顶栏导出钮与未保存横幅「导出这个对话」共用同一处理（TRD §4.6——
  // 写满也能导出，导出不写本地存储）。作用于当前会话
  function openExportPop() {
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv?.items?.length) return; // 空会话按钮已置灰，这里双保险
    exportName = defaultExportName(conv); // 每次打开重取：时间戳跟随当前时刻
    exportPop.hidden = !exportPop.hidden;
    if (!exportPop.hidden) {
      renderExportPop();
      exportPop.querySelector('.om-export-name')?.select();
    }
  }
  R.exportBtn.addEventListener('click', openExportPop);

  // ---- 未保存横幅动作（第十九轮，TRD §4.6） ----
  R.unsavedExport.addEventListener('click', openExportPop);
  R.unsavedSettings.addEventListener('click', () => {
    try {
      const p = chrome.runtime.openOptionsPage?.();
      if (p?.catch) p.catch(() => showToast(R.toast, UNSAVED_SETTINGS_FAIL_TOAST, 'error'));
    } catch {
      showToast(R.toast, UNSAVED_SETTINGS_FAIL_TOAST, 'error'); // 上下文失效等同步抛错
    }
  });
  document.addEventListener('click', (e) => {
    if (exportPop.hidden) return;
    if (exportPop.contains(e.target) || R.exportBtn.contains(e.target) || R.unsavedExport.contains(e.target)) return;
    closeExportPop();
  });

  // ---- 网页上下文（页内聊天卡） ----
  // 卡片打开时向宿主页索取正文提炼（widget.js 提取回传），挂到会话 pageCtx：
  // LLM 轮每轮注入 system 消息、agent 轮并入首条 prompt，提问/翻译不因缺上下文产生幻觉。
  // 首条消息发送前挂上；chip 可一键移除。
  let cardCtx = null;
  const ctxRow = document.createElement('div');
  ctxRow.className = 'om-attach-row';
  R.input.parentElement.insertBefore(ctxRow, R.input);

  function pageCtxPrompt(ctx) {
    return [
      '以下是用户当前浏览网页的正文内容，作为回答后续问题的背景上下文；与问题无关时忽略。',
      `网页标题：${ctx.title || '（无标题）'}`,
      `网页地址：${ctx.url || '（未知）'}`,
      '',
      '网页正文（可能截断）：',
      (ctx.text || '').slice(0, 6000),
    ].join('\n');
  }

  function renderCtxRow() {
    const ctx = conversations.find((c) => c.id === currentId)?.pageCtx;
    ctxRow.innerHTML = '';
    // 引用选中 chip（二十九轮）：与网页上下文 chip 同 row 并列，无引用时不画
    if (selQuote) ctxRow.appendChild(quoteChipEl());
    if (!ctx) return;
    const chip = document.createElement('div');
    chip.className = 'om-attach-chip';
    chip.appendChild(svgIcon('doc', 12));
    const name = document.createElement('span');
    name.className = 'om-chip-name';
    name.textContent = `网页上下文：${ctx.title || ctx.url || '当前页面'}`;
    chip.appendChild(name);
    chip.title = `回答将附带该网页正文（${ctx.url || ''}）`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.title = '移除网页上下文';
    rm.textContent = '×';
    rm.addEventListener('click', async () => {
      const c = conversations.find((x) => x.id === currentId);
      if (!c || convWriteBlocked(c.id)) return; // 占用下不移除上下文
      c.pageCtx = null;
      await saveConversations(conversations);
      renderCtxRow();
    });
    chip.appendChild(rm);
    ctxRow.appendChild(chip);
  }

  // ---- 引用选中文字（二十九轮）：选中即上下文 ----
  // 点击按钮时一次性读取当前页选区，挂成输入框上方的引用 chip，随下一条消息以
  // 【引用选中内容】块拼进消息文本（buildQuoteBlock，发送处在 send()）。红线：
  // 不新增任何 selectionchange / mouseup / keyup 全局监听——划词通路是 selection-popup
  // 的领地，本功能只做点击时读取；页面没选中就轻提示，不产生空 chip。
  let selQuote = ''; // 当前引用文本（'' = 无）；新读取覆盖旧的，发送后清空
  function quoteChipEl() {
    const chip = document.createElement('div');
    chip.className = 'om-attach-chip om-selref-chip';
    chip.appendChild(svgIcon('quote', 12));
    const name = document.createElement('span');
    name.className = 'om-chip-name';
    name.textContent = clipChipText(selQuote);
    chip.appendChild(name);
    chip.title = selQuote; // 悬停看全文（chip 上只显示截断）
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.title = '移除引用';
    rm.textContent = '×';
    rm.addEventListener('click', () => {
      selQuote = '';
      renderCtxRow();
    });
    chip.appendChild(rm);
    return chip;
  }

  // 卡宿主回应通道：widget 在页面上下文读到选区后 postMessage 回来。只认 parent
  //（widget 在宿主页），一次性回调；请求超时 / 页面无浮窗（被暂停等）按空选中落定
  let selResWaiter = null;
  if (window.parent !== window) {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window.parent || ev.data?.type !== 'om:card-sel-res') return;
      const w = selResWaiter;
      selResWaiter = null;
      w?.(typeof ev.data?.text === 'string' ? ev.data.text : '');
    });
  }
  function askHostSelection() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); selResWaiter = null; resolve(v); } };
      const timer = setTimeout(() => finish(''), 800); // 宿主没回也不悬挂：按空选中收场
      selResWaiter = finish;
      try { parent.postMessage({ type: 'om:card-sel' }, '*'); } catch { finish(''); } // 上下文失效按空选中
    });
  }

  // F1 入口：点击触发读取，不做实时禁用（不监听 selectionchange）。流式 / 准备期 /
  // 翻译中 / 他窗占用期间不新增（F3），提示口径与翻译等页面功能一致
  async function captureSelectionQuote() {
    if (streaming || preparing || translating) {
      showToast(R.toast, '请等待当前回复完成', 'error');
      return;
    }
    if (convWriteBlocked(currentId)) {
      showToast(R.toast, OCCUPANCY_TOAST_BLOCKED, 'error');
      return;
    }
    let raw = '';
    if (isCard) raw = await askHostSelection();
    else {
      // 侧栏 / 独立聊天页：SW 在活动标签页 executeScript 读选区。扩展重载后旧页面的
      // runtime 已失效，sendMessage 同步抛错 / 永不回调——按空选中收场，不把异常漏给用户
      try {
        const res = await chrome.runtime.sendMessage({ type: 'om:get-selection' });
        raw = typeof res?.text === 'string' ? res.text : '';
      } catch { raw = ''; }
    }
    const sel = String(raw || '').trim();
    if (!sel) {
      showToast(R.toast, '先在网页上选中文字');
      return;
    }
    selQuote = sel; // 截断在显示（clipChipText）与发送（buildQuoteBlock）各按各的口径做
    renderCtxRow();
  }
  R.selRefBtn.addEventListener('click', () => { captureSelectionQuote(); });

  // F2 入口（三十轮「截图提问」）：SW 截当前可视区（captureVisibleTab）→ 压缩 → 挂成
  // 附件 chip。守卫口径与引用选中一致；受限页（chrome:// 等）截图失败 / 压缩后仍超 2MB
  // 都给可见提示，不静默。已有截图 chip 时覆盖替换（只留最新一张），其他附件不受影响。
  // 三十六轮起支持 quiet 模式（整页长图拒绝自动补截专用）：失败不弹自己的 toast、改返回
  // 状态串由调用方统一措辞；按钮路径（不传参）行为与提示一字不变。
  // 返回：true = chip 已挂上；'busy' = 当前不能添加；'unsupported' = 页面不支持截图；
  //       'too-big' = 压缩后仍超限；'stale' = 期间已发送（落定守卫口径，静默丢弃）
  async function captureScreenshotQuestion(opts = {}) {
    const quiet = !!opts.quiet;
    if (streaming || preparing || translating) {
      if (!quiet) showToast(R.toast, '请等待当前回复完成', 'error');
      return 'busy';
    }
    if (convWriteBlocked(currentId)) {
      if (!quiet) showToast(R.toast, OCCUPANCY_TOAST_BLOCKED, 'error');
      return 'busy';
    }
    const seq0 = sendSeq; // 点下按钮那一刻的发送代数：发送会清空 composer，在途截图据此判断要不要落回
    let res = null;
    try {
      // 扩展重载后旧页面的 runtime 已失效，sendMessage 同步抛错——按不支持收场
      res = await chrome.runtime.sendMessage({ type: 'om:capture-visible-tab' });
    } catch {
      res = null;
    }
    if (!res?.ok || !res.dataUrl) {
      if (!quiet) showToast(R.toast, '当前页面不支持截图', 'error');
      return 'unsupported';
    }
    const shot = await compressShot(res.dataUrl, shotFileName(new Date()));
    if (!shot) {
      if (!quiet) showToast(R.toast, '截图太大，请重试', 'error');
      return 'too-big';
    }
    // 落定守卫：r31 起 captureVisibleTab 走限频队列，截图可能在用户点发送之后才落定——
    // 那张截图属于已发出那一轮之前的意图，悄悄丢弃不加回输入框（追问不带旧图）；
    // 其余占位（流式 / 翻译中 / 被他窗占用）提示后保留原附件
    if (seq0 !== sendSeq) return 'stale';
    if (streaming || preparing || translating || convWriteBlocked(currentId)) {
      if (!quiet) showToast(R.toast, '截图已完成，但当前不能添加附件，已保留原附件', 'error');
      return 'busy';
    }
    const keptShots = withoutStaleShots(pendingAttachments);
    for (const p of pendingAttachments) if (!keptShots.includes(p)) releaseThumbUrl(p); // 被顶掉的旧截图释放缩略图
    pendingAttachments = keptShots;
    addPendingFiles([shot.file]);
    return true;
  }
  R.shotBtn.addEventListener('click', () => { captureScreenshotQuestion(); });

  // F4 入口（三十一轮「整页长图」）：逐屏滚动 + captureVisibleTab + 离屏拼接一张 JPEG，
  // 完成后挂成附件 chip（覆盖旧截图 chip，与 r30 同管线）。协议：fp.* 端口（SW 编排，
  // 限频采集在 SW、滚动量测在页面驱动、拼接在离屏文档）。进行中再点一次 = 取消；
  // Esc 也取消。任何失败都保留旧草稿与旧附件（含非截图附件），toast 说明原因
  const FP_TOASTS = {
    restricted: '当前页面不支持整页截图，请切换到普通网页',
    file: '请先允许 Vela 访问文件网址',
    pdf: 'PDF 查看器暂不支持整页截图，可尝试截取当前屏',
    'chat-front': '请切回目标网页，从侧栏或页内卡启动整页截图',
    ambiguous: '无法确定完整正文区域，已自动改截当前屏',
    'h-scroll': '页面横向超宽，暂不支持整页长图，已自动改截当前屏',
    'nested-scroll': '页面里有多层滚动区域，暂不支持整页长图，已自动改截当前屏',
    'too-tall': '页面过长，未生成长图，已自动改截当前屏',
    unstable: '页面内容仍在变化，请加载完成后重试',
    cancelled: '已取消整页截图',
    switched: '页面已切换，整页截图已停止',
    resized: '页面尺寸已变化，请重新截图',
    'too-big': '长图太大，请缩小页面后重试或截取当前屏',
    interrupted: '整页截图已中断，请重试',
    busy: '已有整页截图在进行中',
  };
  let fpJob = null; // { jobId, port }

  // 四条「已自动改截当前屏」拒绝码（三十六轮）：不再把操作甩回用户——收尾弹 toast 的同时
  // 自动补一张当前屏截图。补截调用点在 captureFullpageQuestion 的流式 / 占用守卫之后
  //（fpFinish 只从任务收尾到达，不绕守卫）；只挂 chip 不发消息，问题仍由用户输入
  const FP_AUTO_SHOT_CODES = new Set(['ambiguous', 'h-scroll', 'nested-scroll', 'too-tall']);
  // 自动补截失败（受限页 / 压缩仍超限等）时的说明：toast 换回「请改截当前屏」口径并注明
  // 无法自动截图，不吞错
  const FP_AUTO_SHOT_FAIL = {
    unsupported: '当前页面不支持自动截图，请改截当前屏',
    'too-big': '当前屏截图太大没能自动加入，请改截当前屏',
    busy: '当前回复还没完成，没能自动加图，稍后可手动截当前屏',
  };

  // 长图拒绝后的自动补截：quiet 复用「截图提问」整条管线（captureVisibleTab → 压缩 →
  // 覆盖挂 chip），成功即 toast 文案成立（「已自动改截当前屏」）；失败把 toast 换回
  // 「请改截当前屏」口径并注明原因；期间用户已发送的按 r31 落定守卫口径静默丢弃
  async function autoShotAfterFullpageFail(code) {
    const got = await captureScreenshotQuestion({ quiet: true });
    if (got === true || got === 'stale') return;
    const reason = String(FP_TOASTS[code] || '').replace('，已自动改截当前屏', '');
    const note = FP_AUTO_SHOT_FAIL[got] || '自动截取当前屏没有完成，请改截当前屏';
    showToast(R.toast, reason ? `${reason}，${note}` : note, 'error');
  }

  function fpBusyUi(on) {
    R.fpBtn.classList.toggle('om-fp-busy', on);
    R.fpBtn.title = on ? '整页长图：进行中，点击或按 Esc 取消' : '整页长图';
  }

  function fpFinish(code, ok) {
    if (!fpJob) return;
    const job = fpJob;
    fpJob = null;
    try { job.port.disconnect(); } catch { /* 已断 */ }
    fpBusyUi(false);
    if (ok) showToast(R.toast, '整页长图已加入输入框', 'success');
    else showToast(R.toast, FP_TOASTS[code] || FP_TOASTS.interrupted, code === 'cancelled' ? 'info' : 'error');
    // 三十六轮：四条拒绝码不止于提示——同一分支里自动补截当前屏（位于流式守卫之后）
    if (!ok && FP_AUTO_SHOT_CODES.has(code)) autoShotAfterFullpageFail(code);
  }

  function fpCancel() {
    if (!fpJob) return;
    try { fpJob.port.postMessage({ type: 'fp:cancel', jobId: fpJob.jobId }); } catch { /* 已断 */ }
  }

  async function fpCommit(res, seq0) {
    // 落定守卫：采集期间用户可能已发送（sendSeq 已递增、composer 已清空——长图属已发出那轮
    // 之前的意图，悄悄丢弃不加回输入框）、或已开始流式 / 翻译 / 被他窗占用——都不落附件，
    // 旧草稿与旧附件原样保留
    if (seq0 !== undefined && seq0 !== sendSeq) return;
    if (streaming || preparing || translating || convWriteBlocked(currentId)) {
      showToast(R.toast, '长图已完成，但当前不能添加附件，已保留原附件', 'error');
      return;
    }
    const file = dataUrlToFile(res.dataUrl, shotFileName(new Date()));
    if (!file) {
      showToast(R.toast, '长图处理失败，请重试', 'error');
      return;
    }
    const keptShots = withoutStaleShots(pendingAttachments);
    for (const p of pendingAttachments) if (!keptShots.includes(p)) releaseThumbUrl(p); // 被顶掉的旧截图释放缩略图
    pendingAttachments = keptShots;
    addPendingFiles([file]);
  }

  async function captureFullpageQuestion() {
    if (fpJob) { fpCancel(); return; } // 进行中再点 = 取消
    if (streaming || preparing || translating) {
      showToast(R.toast, '请等待当前回复完成', 'error');
      return;
    }
    if (convWriteBlocked(currentId)) {
      showToast(R.toast, OCCUPANCY_TOAST_BLOCKED, 'error');
      return;
    }
    const jobId = `fp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    let port;
    try {
      port = chrome.runtime.connect({ name: 'om-fp' });
    } catch {
      showToast(R.toast, FP_TOASTS.interrupted, 'error'); // 扩展重载后旧页面 runtime 失效
      return;
    }
    // 原生侧边栏 / 独立聊天页要告诉 SW 哪个窗口；页内聊天卡 SW 自己按宿主标签页定位
    let windowId = null;
    if (!isCard) {
      try { const w = await chrome.windows.getCurrent(); windowId = w?.id ?? null; } catch { windowId = null; }
    }
    const job = { jobId, port, seq0: sendSeq }; // 开始采集那一刻的发送代数，落定时比对（见 fpCommit）
    fpJob = job;
    fpBusyUi(true);
    showToast(R.toast, '正在截取整页长图…', 'info', true);
    port.onMessage.addListener((msg) => {
      if (msg?.jobId !== jobId) return;
      if (msg.type === 'fp:progress') {
        showToast(R.toast, `整页长图 ${msg.done}/${msg.total}`, 'info', true);
        return;
      }
      if (msg.type === 'fp:done') {
        if (msg.ok && msg.dataUrl) {
          fpFinish(null, true);
          fpCommit(msg, job.seq0);
        } else {
          fpFinish(msg.code, false);
        }
      }
    });
    port.onDisconnect.addListener(() => {
      if (fpJob === job) fpFinish('interrupted', false); // SW 重启 / 端口断
    });
    port.postMessage({ type: 'fp:start', jobId, windowId });
  }
  R.fpBtn.addEventListener('click', () => { captureFullpageQuestion(); });
  // Esc 取消（capture 层：比命令面板等 Esc 处理先走；任务不在跑时无副作用）。
  // 图片预览 lightbox 开着时 Esc 归预览（它自己的捕获层监听已停传播，这里双保险）
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !lightboxOpen() && fpJob) fpCancel();
  }, true);

  // 只挂到「还没说过话」的会话：进行中的会话不悄悄换上下文
  function attachPageCtx(conv) {
    if (!cardCtx || !conv || conv.items.length > 0 || conv.pageCtx) return false;
    conv.pageCtx = cardCtx;
    return true;
  }

  // 宿主页变了（新开页面续用旧会话 / 同一标签页 SPA 跳转）：网页上下文必须跟着换，
  // 否则回答一直拿上一个网页当背景（旧版只在会话「还没说过话」时挂一次，之后永不更新，
  // 只有在顶栏切引擎——顺带新建了会话——才会换到新网页）。
  //   - 当前会话没说过话：原地换成当前页（当前页没有可用正文就清掉）
  //   - 当前会话已有消息且绑的是别的页：新建一个绑当前页的对话，原对话保留在列表里
  //   - 当前会话没绑任何页（用户点 × 移除过 / 来自独立聊天页）：不动，尊重用户选择
  let uiReady = false; // 初始化完成前不动会话（引擎默认值等还没加载）
  let hostUrl = ''; // 宿主页最新地址
  let hostSeen = false;
  let hostResolve = null;
  const hostReady = new Promise((res) => { hostResolve = res; setTimeout(res, 800); }); // 宿主没回应也不能卡住启动
  function pageKey(u) {
    // 只取 origin + pathname：#hash 与 query 都不算换页。query 参与身份曾导致「收起卡片 /
    // 刷新页面后新建会话」——站点翻页 / 筛选 / 刷新时加跟踪参数都会让键漂走，绑定的会话
    // 找不回来。正文变化由 om:card-ctx 重发解决（widget 侧的 pageKeyNow 保留 query，专门
    // 负责发现参数变化并刷新上下文），这里只管「是哪个页面」。老数据里的 pageKey 带 query，
    // 比对前统一过一遍本函数归一（零迁移）
    try { const x = new URL(u); return x.origin + x.pathname; } catch { return String(u || ''); }
  }
  let reconcileTries = 0;
  async function reconcileHostCtx() {
    if (!uiReady || !hostSeen) return;
    // 流式期间锁定会话切换；发送准备期同理。稍后重试（最多约 90 秒）
    if (streaming || preparing || translating) {
      if (reconcileTries++ < 60) setTimeout(reconcileHostCtx, 1500);
      return;
    }
    reconcileTries = 0;
    const conv = conversations.find((c) => c.id === currentId);
    if (!conv) return;
    const hostK = pageKey(hostUrl);
    // 页绑定优先用持久 pageKey 字段（建会话 / 绑页时写入），老会话回退按 pageCtx.url
    // 推导（零迁移）；两者都没有 = 从没绑过页（侧边栏会话），不悄悄换绑。
    // 存量 pageKey 可能是带 query 的旧格式，归一后再比对
    const bound = pageKey(conv.pageKey) || (conv.pageCtx ? pageKey(conv.pageCtx.url) : '');
    if (bound === hostK) {
      // 老会话按 pageCtx 推导命中本页：补写 pageKey 字段（写一次即定格，之后按字段比对）
      if (!conv.pageKey) { conv.pageKey = hostK; await saveConversations(conversations); }
      if (!conv.pageCtx && attachPageCtx(conv)) { conv.pageKey = hostK; await saveConversations(conversations); renderCtxRow(); }
      // 同页正文漂移（翻页 / 筛选换 query、动态内容重渲染）：网页上下文跟着刷新，
      // 下轮提问拿当前视图的正文；agent 的「已注入一次」标记作废，下轮重注入
      else if (conv.pageCtx && cardCtx && (conv.pageCtx.text !== cardCtx.text || conv.pageCtx.title !== cardCtx.title)) {
        conv.pageCtx = cardCtx;
        delete conv.pageCtxSent;
        await saveConversations(conversations);
        renderCtxRow();
      }
      return;
    }
    if (!bound) {
      if (attachPageCtx(conv)) { conv.pageKey = hostK; await saveConversations(conversations); renderCtxRow(); }
      return;
    }
    if (!conv.items.length) {
      if (cardCtx) conv.pageCtx = cardCtx; else delete conv.pageCtx;
      conv.pageKey = hostK;
      delete conv.pageCtxSent; // agent 会话：新网页上下文要随首条 prompt 再注入一次
      await saveConversations(conversations);
      renderCtxRow();
      return;
    }
    const nc = newConv('新对话');
    nc.pageKey = hostK;
    attachPageCtx(nc);
    conversations.unshift(nc);
    currentId = nc.id;
    await saveConversations(conversations);
    renderConvList();
    renderMessages();
    syncEngineUi();
    showToast(R.toast, '页面已变化：已为当前网页新建对话，原对话保留在列表里');
  }

  // 卡续用的无页绑定会话（init 顶部 cardAdopt）：补挂当前页网页上下文并绑到本页——续聊的
  // 同时能就当前网页提问（上下文 chip 可移除）；之后在本页重开卡续这个会话，别的页不会串到它。
  // 不走 attachPageCtx（它只挂「还没说过话」的会话，防进行中的会话被悄悄换上下文）：
  // 这里是无上下文的会话首次挂上，不是换
  async function settleAdopted() {
    if (!cardAdopt || cardAdopt !== currentId) return;
    const conv = conversations.find((c) => c.id === cardAdopt);
    cardAdopt = null;
    if (!conv) return;
    if (!conv.pageCtx && cardCtx) conv.pageCtx = cardCtx;
    conv.pageKey = cardPageKey;
    delete conv.pageCtxSent; // agent 会话：新网页上下文要随下一条 prompt 注入
    await saveConversations(conversations);
    renderCtxRow();
  }

  if (window.parent !== window) {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window.parent || ev.data?.type !== 'om:card-ctx') return;
      const d = ev.data;
      hostUrl = String(d?.url || '');
      const text = typeof d?.text === 'string' ? d.text.trim() : '';
      // 当前页没有可用正文（不足 80 字）时必须清空：否则新建对话会挂上上一个网页的正文
      cardCtx = text.length >= 80 ? { title: String(d.title || ''), url: hostUrl, text } : null;
      hostSeen = true;
      hostResolve?.();
      void reconcileHostCtx();
    });
    try { parent.postMessage({ type: 'om:card-ctx-req' }, '*'); } catch { /* 跨源受限时忽略 */ }
  }

  // ---- 页面功能 ----
  async function summarizePage() {
    if (streaming || translating) return;
    if (!ensureEngine()) return;
    try {
      showToast(R.toast, '正在提取正文…', 'info', true);
      const { prompt, meta } = await summarizeCurrentTab();
      showToast(R.toast, '');
      await sendPrepared(prompt, meta, '网页总结');
    } catch (e) {
      showToast(R.toast, e.message, 'error');
    }
  }

  // 视口驱动翻译：进度由页面浮球呈现，这里不再弹「提取/进度/块数」提示。
  // 可见范围译完（onEvent done）即恢复输入；滚动续译在后台继续，不阻塞聊天。
  function translatePage() {
    if (translating) {
      cancelTranslate();
      showToast(R.toast, '已取消翻译');
      return;
    }
    if (streaming) {
      showToast(R.toast, '请等待当前回复完成', 'error');
      notifyTxFailed('请等待当前回复完成');
      return;
    }
    if (!ensureModel()) {
      notifyTxFailed('请先在设置页配置供应商并保存');
      return;
    }
    translating = true;
    const hb = occupancy.hold(currentId); // 翻译也占线（TRD §4.5：占流式的都算任务）；挂在当前会话上
    setBusyUi();
    loadSettings().then((settings) => translateCurrentTab(settings, (ev) => {
      if (ev.phase === 'done') {
        translating = false;
        hb.release();
        setBusyUi();
      }
    })).catch((e) => {
      translating = false;
      hb.release();
      setBusyUi();
      if (e?.name === 'AbortError') showToast(R.toast, '翻译已取消');
      else if (e?.message === '用户关闭翻译') { /* 浮球「关闭」：静默收场 */ }
      else {
        showToast(R.toast, e.message, 'error');
        notifyTxFailed(e.message);
      }
    });
  }

  // ---- 连续阅读（连读）：从当前文档页开始，自动跟随「下一页」链接逐页读完并汇总 ----
  // 导航是确定性规则（src/read/series.js 打分挑下一页，同源、去 hash、上限、礼貌间隔），
  // 不走引擎对话管线：无论当前会话是什么引擎，逐页总结都直接走 streamChat（连读是页面功能，
  // 与翻译同类）。入口：浮窗「连读」钮 / 右键菜单「连读此文档」→ SW 写 pendingTask。
  async function readSeries(task = {}) {
    if (streaming || translating) { showToast(R.toast, '请等待当前任务完成再开始连读', 'error'); return; }
    if (!ensureModel()) return;
    if (convWriteBlocked(currentId)) return; // 占用下不开始（首页提取之前的提前拦截）
    showToast(R.toast, '正在读取当前页…', 'info', true);
    let first;
    try {
      first = await readSeriesFirstPage(task.tabId);
    } catch (e) {
      showToast(R.toast, e.message, 'error');
      return;
    }
    showToast(R.toast, '');
    let conv = conversations.find((c) => c.id === currentId);
    if (!conv) {
      conv = newConv('连续阅读');
      conversations.unshift(conv);
      currentId = conv.id;
    }
    const hb = occupancy.hold(conv.id); // 连读逐页总结占线整个期间；出错 / 完成即放
    try {
      if (conv.items.length === 0) conv.title = `连读：${first.title || first.url}`.slice(0, 60);
      const userItem = newUserItem(conv.id, `请从本页开始连续阅读，自动跟随「下一页」链接读完这组文档并汇总。起始页：${first.url}`, conv.items.at(-1)?.id ?? '');
      userItem.meta = { kind: 'read-series', url: first.url, title: first.title };
      conv.items.push(userItem);
      await saveConversations(conversations);
      renderConvList();
      renderMessages();
      syncEngineUi();
      await runReadSeriesTurn(conv, userItem, first, selectedLlm());
    } finally {
      hb.release();
    }
  }

  // 可中止的等待：礼貌间隔期间点「停止」立刻结束
  const sleepAbortable = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
  });

  // 连读轮次：与 runAssistantTurn 同一套持久化纪律（内存权威、写入串行化、500ms 节流、
  // 结束强制落盘）。正文 = 状态行 + 逐页小结（每页一次无状态 LLM 调用，边读边流式追加）
  // + 收尾总览（逐页摘要 reduce 成一篇整体笔记）。
  async function runReadSeriesTurn(conv, userItem, first, sel) {
    const settings = await loadSettings();
    const maxPages = Math.min(SERIES_MAX_PAGES, Math.max(1, Number.parseInt(settings.readSeries?.maxPages, 10) || SERIES_MAX_PAGES));
    conv.llmProviderId = sel.providerId;
    conv.llmModel = sel.model;
    const answer = newAssistantItem(conv.id, userItem.id, sel.model);
    conv.items.push(answer);
    await saveConversations(conversations);
    renderMessages();
    setBusyUi();

    const pages = []; // { index, url, title, summary, error, thin, pending }
    let stopReason = ''; // no-next / visited / max-pages / error / aborted
    let errNote = '';
    let digest = '';
    let statusLine = '连读准备中…';
    let localContent = '';
    let localError = '';
    let lastPersist = 0;
    let writeChain = Promise.resolve();
    const SECTIONS = () => pages.map((p) => {
      const head = `## ${p.index}. ${p.title || p.url}`;
      const note = p.thin ? '\n\n> 本页正文提取过短（站点可能需要脚本渲染，建议开标签页阅读原文）。' : '';
      const err = p.error ? `\n\n> ⚠ 本页总结失败：${p.error}` : '';
      const body = p.summary || (p.pending ? '（正在总结这一页…）' : '');
      return `${head}${note}${err}\n\n${body}\n\n原文：${p.url}`;
    });
    const assemble = () => {
      localContent = `> ${statusLine}\n\n${SECTIONS().join('\n\n')}${digest ? `\n\n## 总览\n\n${digest}` : ''}`;
    };
    const persist = () => {
      // 内存真值同步（第十九轮，TRD §4.6，同 LLM 轮）：写满时内存会话对象是唯一真源
      const mem = conversations.find((c) => c.id === conv.id)?.items.find((i) => i.id === answer.id);
      if (mem) {
        mem.content = localContent;
        mem.error = localError;
        if (pages.length) mem.meta = { ...(mem.meta || {}), readSeries: { pages: pages.map(({ index, url, title }) => ({ index, url, title })), stopReason } };
      }
      writeChain = writeChain.then(() => updateConversation(conv.id, (c) => {
        const it = c.items.find((i) => i.id === answer.id);
        if (!it) return;
        it.content = localContent;
        it.error = localError;
        if (pages.length) it.meta = { ...(it.meta || {}), readSeries: { pages: pages.map(({ index, url, title }) => ({ index, url, title })), stopReason } };
      }));
      return writeChain;
    };
    const persistThrottled = () => {
      const now = Date.now();
      if (now - lastPersist >= PERSIST_THROTTLE_MS) { lastPersist = now; persist(); }
    };
    const persistNow = async (patchStopped = false) => {
      if (patchStopped) {
        const mem = conversations.find((c) => c.id === conv.id)?.items.find((i) => i.id === answer.id);
        if (mem) mem.stopped = true;
        writeChain = writeChain.then(() => updateConversation(conv.id, (c) => {
          const it = c.items.find((i) => i.id === answer.id);
          if (it) it.stopped = true;
        }));
      }
      lastPersist = 0;
      await persist();
    };

    const bodyEl = () => R.column.querySelector(`[data-item-id='${answer.id}'] .om-body`);
    let raf = 0;
    const flush = () => {
      raf = 0;
      const el = bodyEl();
      if (el) {
        renderBodyInto(el, localContent);
        if (scrollPinned) R.messages.scrollTop = R.messages.scrollHeight;
      }
    };
    const scheduleFlush = () => { if (!raf) raf = requestAnimationFrame(flush); };

    const abort = new AbortController();
    streaming = { abort, flushNow: flush, persistStopped: async () => { abort.abort(); await persistNow(true); } };
    notifyHostTask('running');
    setStreamingUi(true);
    const answerWrap = R.column.querySelector(`[data-item-id='${answer.id}']`);
    answerWrap?.classList.add('om-streaming');

    try {
      const visited = new Set([normalizeUrl(first.url)].filter(Boolean));
      let page = first;
      for (let index = 1; index <= maxPages; index++) {
        if (abort.signal.aborted) { stopReason = 'aborted'; break; }
        const pending = { index, url: page.url, title: page.title, summary: '', error: '', thin: (page.text || '').trim().length < 80, pending: true };
        pages.push(pending);
        statusLine = `连读进行中：已到第 ${index} 页，正在总结…（点「停止」可随时结束）`;
        assemble(); scheduleFlush(); persistThrottled();
        let failed = '';
        try {
          await streamChat({
            messages: [{ role: 'user', content: buildSeriesPagePrompt({ index, title: page.title, url: page.url, text: page.text }) }],
            model: sel.model, providerId: sel.providerId, signal: abort.signal,
            overrides: { temperature: 0 },
            onDelta: (d) => {
              if (d.error) { failed = d.error.message || '请求失败'; return; }
              if (d.text) { pending.summary += d.text; assemble(); persistThrottled(); scheduleFlush(); }
            },
          });
        } catch (e) {
          if (e.name !== 'AbortError') failed = e.message || String(e);
          else { stopReason = 'aborted'; break; }
        }
        pending.pending = false;
        if (stopReason || abort.signal.aborted) { stopReason = stopReason || 'aborted'; break; }
        if (failed) pending.error = failed;
        // 连续两页总结失败：多半是供应商层面的问题（key / 限流 / 断网），不再往后烧调用
        if (pages.slice(-2).filter((p) => p.error).length >= 2) {
          stopReason = 'error'; errNote = failed; localError = failed;
          break;
        }
        // 翻页判定在总结之后：先读完这页再决定去不去下一页
        if (index === maxPages) { stopReason = 'max-pages'; break; }
        const next = pickNextLink({ anchors: page.anchors, linkNext: page.linkNext, currentUrl: page.url });
        if (!next) { stopReason = 'no-next'; break; }
        if (visited.has(next.url)) { stopReason = 'visited'; break; }
        try { await sleepAbortable(SERIES_DELAY_MS, abort.signal); }
        catch { stopReason = 'aborted'; break; }
        statusLine = `连读进行中：已读 ${index} 页，正在抓取第 ${index + 1} 页…（点「停止」可随时结束）`;
        assemble(); scheduleFlush();
        try {
          page = await fetchSeriesPage(next.url, abort.signal);
        } catch (e) {
          if (abort.signal.aborted || e.name === 'AbortError') { stopReason = 'aborted'; break; }
          stopReason = 'error'; errNote = e.message;
          break;
        }
        const nu = normalizeUrl(page.url);
        if (visited.has(nu)) { stopReason = 'visited'; break; } // 重定向落回已读页
        visited.add(nu);
      }
      if (!stopReason) stopReason = 'no-next';
      const notes = {
        'no-next': '后续没有再找到「下一页」链接，这组文档读完了',
        'visited': '「下一页」指回了已读过的页面，判定这组文档读完',
        'max-pages': `已到单次连读上限（${maxPages} 页）：可从最后一页再发起连读继续往后读`,
        'error': `后续页面读取中止：${errNote}`,
        'aborted': `已手动停止，读到了第 ${pages.length} 页`,
      };
      // 收尾总览：至少两页、且不是被手动停掉 / 供应商出错时才做（单页连读就是普通总结）
      if (pages.length >= 2 && stopReason !== 'aborted' && !localError) {
        statusLine = `连读完成：共 ${pages.length} 页 — ${notes[stopReason] || ''}`;
        assemble(); scheduleFlush(); persistThrottled();
        let digestFailed = '';
        try {
          await streamChat({
            messages: [{ role: 'user', content: buildSeriesDigestPrompt({ start: first.url, pages }) }],
            model: sel.model, providerId: sel.providerId, signal: abort.signal,
            overrides: { temperature: 0 },
            onDelta: (d) => {
              if (d.error) { digestFailed = d.error.message || '请求失败'; return; }
              if (d.text) { digest += d.text; assemble(); persistThrottled(); scheduleFlush(); }
            },
          });
        } catch (e) { if (e.name !== 'AbortError') digestFailed = e.message || String(e); }
        if (digestFailed && !digest) {
          digest = `> 总览生成失败：${digestFailed}（逐页小结如上）`;
          assemble();
        }
      } else {
        statusLine = `连读结束：共 ${pages.length} 页 — ${notes[stopReason] || ''}`;
        assemble();
      }
    } catch (err) {
      if (err.name !== 'AbortError') localError = err.message || String(err);
    }
    await persistNow();
    if (raf) cancelAnimationFrame(raf);
    answerWrap?.classList.remove('om-streaming');
    flush();
    streaming = null;
    notifyHostTask('done');
    setStreamingUi(false);
    setBusyUi();
    conversations = keepUnsavedConvs(await loadConversations()); // 连读收尾重载：没存上的会话留在内存（TRD §4.6）
    renderConvList();
    renderMessages();
  }

  // ---- PDF 标签页管线（SW 经 chat.html#pdf=<jobId> 派发的一次性任务） ----
  // 顺序刻意为「先拿数据、再建会话、最后引擎守卫」：下载失败不建会话（无半截副作用）；
  // 引擎守卫放最后，失败时会话 + 知识库快照已就位，prompt 预填输入框，配好后手动发送即可
  async function runPdfJob(job) {
    const name = pdfNameFromUrl(job.url) || job.title || 'document.pdf';
    showToast(R.toast, `正在下载 PDF：${name}…`, 'info', true);
    let doc;
    try {
      doc = await fetchPdfDocument(job.url);
    } catch (e) {
      showToast(R.toast, `PDF 下载失败：${e.message}`, 'error');
      return;
    }
    const sizeText = fmtSize(doc.size);
    const oversize = doc.size > LIMITS.pdfBytes; // 模型附件单文件上限：超了转 Agent（read_file 分段读）
    const conv = newConv(job.title || name);
    applyEngineKey(conv, 'llm'); // PDF 会话以问答起步（可手动切 Agent；切后快照自动同步工作区）
    conversations.unshift(conv);
    currentId = conv.id;
    const hb = occupancy.hold(conv.id); // PDF 任务（下载后的整段处理）占线新会话；预填早退同样立即放
    try {
      await saveConversations(conversations);
      renderConvList();
      renderMessages();
      syncEngineUi();
      // PDF 入会话知识库（快照条目）：字节进 IndexedDB，追问 / 切引擎都在，不用重下
      const kbId = crypto.randomUUID();
      const wsPath = `knowledge/${sanitizeName(name)}`;
      await putSnapshot(kbId, { files: [{ rel: '', file: new File([doc.bytes], name, { type: 'application/pdf' }) }] });
      await saveKnowledge(conv, [...(conv.knowledge ?? []), { id: kbId, kind: 'snapshot', name, handleKind: 'file', wsPath }]);

      if (job.action === 'chat') {
        // 分析：只预填不自动发，用户按需改问法
        if (oversize) showToast(R.toast, `文档 ${sizeText}，超过附件上限 ${fmtSize(LIMITS.pdfBytes)}：问答模式带不上全文，建议切到 Agent 引擎处理`, 'error');
        R.input.value = '请分析这份 PDF 文档';
        autoGrow();
        R.input.focus();
        return;
      }
      if (oversize) {
        const agentPrompt = buildPdfAgentPrompt({ name, wsPath, outName: `${name.replace(/\.pdf$/i, '')}-译稿.md` });
        if (!selectedAgent()) {
          showToast(R.toast, `PDF ${sizeText} 超过附件上限 ${fmtSize(LIMITS.pdfBytes)}：需要 Agent 引擎处理——请先启动 bridge 并登录 agent`, 'error');
          R.input.value = agentPrompt;
          autoGrow();
          R.input.focus();
          return;
        }
        applyEngineKey(conv, 'agent');
        syncEngineUi();
        const userItem = newUserItem(conv.id, agentPrompt, '');
        userItem.meta = { kind: 'pdf-doc', url: job.url, title: job.title || name, action: job.action, sizeText, via: 'agent' };
        conv.items.push(userItem);
        await saveConversations(conversations);
        renderMessages();
        await runAgentTurn(conv, userItem, selectedAgent());
        return;
      }
      const targetLang = await txTargetLang();
      const content = job.action === 'translate'
        ? buildPdfTranslatePrompt({ name, sizeText, targetLang })
        : buildPdfSummaryPrompt({ name, sizeText });
      if (!(await ensureEngineAsync())) {
        R.input.value = content;
        autoGrow();
        R.input.focus();
        return;
      }
      const userItem = newUserItem(conv.id, content, '');
      userItem.meta = { kind: 'pdf-doc', url: job.url, title: job.title || name, action: job.action, sizeText };
      conv.items.push(userItem);
      await saveConversations(conversations);
      renderConvList();
      renderMessages();
      // 翻译要可复现、不串味：temperature 0；总结走默认参数
      if (job.action === 'translate') await runAssistantTurn(conv, userItem, selectedLlm(), { temperature: 0 });
      else await runAssistantTurn(conv, userItem, selectedLlm());
    } finally {
      hb.release();
    }
  }

  // PDF 翻译目标语言：跟随设置页「网页翻译」的目标语言配置
  async function txTargetLang() {
    const settings = await loadSettings();
    const code = settings.translation?.targetLang;
    const names = {
      'zh-CN': '简体中文', 'zh-TW': '繁体中文', en: '英文', ja: '日文', ko: '韩文',
      fr: '法文', de: '德文', es: '西班牙文', ru: '俄文', pt: '葡萄牙文', it: '意大利文',
    };
    return names[code] || code || '简体中文';
  }

  // 消费 SW 派发的 PDF 任务（chat.html#pdf=<jobId>）：剥 hash（刷新 / 转发不重放）→
  // 取一次性任务 → runPdfJob。面板 / 聊天卡没有这个 hash，天然跳过
  async function consumePdfJob() {
    const raw = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
    const jobId = new URLSearchParams(raw).get('pdf');
    if (!jobId) return;
    history.replaceState(null, '', location.pathname + location.search);
    const key = `omPdfJob:${jobId}`;
    const o = await chrome.storage.session.get(key);
    const job = o[key];
    if (!job) {
      showToast(R.toast, 'PDF 任务已过期或不存在，请回到原页面重新发起', 'error');
      return;
    }
    await chrome.storage.session.remove(key);
    try {
      await runPdfJob(job);
    } catch (e) {
      showToast(R.toast, `PDF 处理失败：${e.message || e}`, 'error');
    }
  }

  // ---- 输入框 ----
  // 输入上限：textarea 软换行重排是全量 O(n)，几十万字符起每敲一键就要全量重排几十上百毫秒，
  // 多 MB 直接按秒卡死整框；LLM 上下文也装不下这种量级，超长文本应走知识库 / 图片附件。
  // 超限即截断并提示（实测 400KB 每键 ~45ms、1MB ~145ms）。IME 组合输入期间不截，
  // 收词后下一次 input 收口，防打断候选词
  const INPUT_MAX_CHARS = 100000;
  let inputOverToldAt = 0;
  function autoGrow() {
    const v = R.input.value;
    let nl = 0;
    for (let i = 0; i < v.length; i++) if (v.charCodeAt(i) === 10) nl++;
    // 内容「长高了」才走免 auto 的快路径：定高下 scrollHeight 只能给出不小于当前高的内容高。
    // 字符与换行数都不小于上一次才算长高（选区替换可能字数变多行数变少），否则 auto 态全量重量
    const grew = v.length >= (autoGrow.prevLen ?? Infinity) && nl >= (autoGrow.prevNl ?? Infinity);
    if (!grew) R.input.style.height = 'auto';
    R.input.style.height = Math.min(R.input.scrollHeight, 160) + 'px';
    autoGrow.prevLen = v.length;
    autoGrow.prevNl = nl;
  }
  R.input.addEventListener('input', (e) => {
    if (!e.isComposing && R.input.value.length > INPUT_MAX_CHARS) {
      R.input.value = R.input.value.slice(0, INPUT_MAX_CHARS);
      if (Date.now() - inputOverToldAt > 3000) {
        inputOverToldAt = Date.now();
        showToast(R.toast, `输入超长，已截断到 ${INPUT_MAX_CHARS / 10000} 万字符；继续贴大段内容请用知识库或附件`, 'error');
      }
    }
    autoGrow();
  });
  R.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  R.send.addEventListener('click', send);
  R.regenBtn.addEventListener('click', regenerate);

  // ---- 侧栏事件 ----
  R.newBtn.addEventListener('click', async () => {
    if (streaming) return;
    const conv = newConv('新对话');
    attachPageCtx(conv); // 卡内新建对话同样带上当前网页上下文
    conversations.unshift(conv);
    currentId = conv.id;
    await saveConversations(conversations);
    renderConvList();
    renderMessages();
    syncEngineUi();
    closeDrawer();
    R.input.focus();
  });
  R.filter.addEventListener('input', renderConvList);

  // ---- pendingTask 消费（SW 右键菜单/页面浮窗写入 storage.session） ----
  // 未配置供应商时保留任务不消费：配置好后重开面板自动继续
  async function consumePendingTask() {
    try {
      const { pendingTask, pendingPrompt } = await chrome.storage.session.get(['pendingTask', 'pendingPrompt']);
      if (pendingTask) {
        // 多窗口占用（第十八轮）：目标会话被别的界面占用时不自动执行——保留任务不消费
        // （与「未配置供应商时保留任务」同语义），提示稍后手动发送。翻译不写会话记录，照常执行
        if (pendingTask.kind !== 'translate-page' && occupancy.isOccupied(currentId)) {
          showToast(R.toast, OCCUPANCY_TOAST_TASK, 'error');
          return;
        }
        // 划词提问 / 面板追问是 LLM 快问：卡按页新建的空白会话引擎取全局默认（常为 agent），
        // 不掰到 LLM 会被下方 agent 守卫拦住等 bridge，提问石沉大海。只动零消息的空白会话，
        // 用户已有内容的会话引擎不碰（那才是用户自己的选择）。
        if (pendingTask.kind === 'ask') {
          const cur = conversations.find((c) => c.id === currentId);
          if (cur && cur.items.length === 0 && currentEngine() === 'agent') {
            applyEngineKey(cur, 'llm');
            await saveConversations(conversations);
            syncEngineUi();
          }
        }
        // 翻译不走聊天引擎，只受 translatePage 内的供应商守卫约束；连读同理（只看 LLM 供应商）。
        // 聊天类任务（快捷动作 / 旧版预填）仍按引擎守卫拦截并保留任务
        if (pendingTask.kind !== 'translate-page' && pendingTask.kind !== 'read-series' && !(await ensureEngineAsync())) return;
        await chrome.storage.session.remove('pendingTask');
        if (pendingTask.kind === 'quick-action') {
          const meta = pendingTask.sourceUrl
            ? { kind: 'selection', url: pendingTask.sourceUrl, title: pendingTask.title }
            : undefined;
          await sendPrepared(pendingTask.prompt, meta, pendingTask.title);
        } else if (pendingTask.kind === 'ask') {
          if (pendingTask.autoSend) {
            // 面板追问：用户已输入完问题，直接发送（与 quick-action 同管线）
            const meta = pendingTask.sourceUrl
              ? { kind: 'selection', url: pendingTask.sourceUrl, title: pendingTask.title }
              : undefined;
            await sendPrepared(pendingTask.prompt, meta, pendingTask.title);
          } else {
            // 快速提问（划词工具条）：选中内容以引用格式预填输入框并聚焦，不自动发送
            const quote = String(pendingTask.prompt || '')
              .split('\n').map((l) => `> ${l}`).join('\n');
            R.input.value = `${quote}\n\n`;
            autoGrow();
            R.input.focus();
          }
        } else if (pendingTask.kind === 'translate-page') {
          translatePage();
        } else if (pendingTask.kind === 'page-summary') {
          summarizePage();
        } else if (pendingTask.kind === 'read-series') {
          readSeries(pendingTask);
        }
        return;
      }
      // v1 兼容：旧 pendingPrompt 只预填输入框
      if (pendingPrompt) {
        if (!(await ensureEngineAsync())) return;
        await chrome.storage.session.remove('pendingPrompt');
        R.input.value = pendingPrompt;
        autoGrow();
        send();
      }
    } catch { /* storage.session 不可用时忽略 */ }
  }

  await renderModelOptions();
  // 老数据对齐：从未显式选过引擎（无 engine 字段）且未配供应商的会话，默认切到 agent，
  // 显式选过 llm 的不动；agentSessionId 存过 bridge 会话 id（s: 前缀）的清空——
  // 那不是 SDK 会话 id，拿去 resume 会失败，丢一轮续聊但 transcript 完整保留
  {
    let migrated = false;
    for (const c of conversations) {
      if (providersEmpty && !c.engine) { c.engine = 'agent'; migrated = true; }
      if (typeof c.agentSessionId === 'string' && c.agentSessionId.startsWith('s:')) {
        delete c.agentSessionId;
        migrated = true;
      }
    }
    if (migrated) await saveConversations(conversations);
  }
  // 自动放行确认缓存：启动从 storage.session 读一遍（键 omBypass:<对话 id>，值是确认过的
  // 引擎大类；浏览器重启即清，新对话自然没有），之后靠 session 存储变化事件增量维护；
  // 界面显示只看缓存。值不是有效大类（旧版存过 true）按没开算
  try {
    const omSessKeys = await chrome.storage.session.get(null);
    for (const k of Object.keys(omSessKeys || {})) {
      if (!isBypassKey(k)) continue;
      const kind = normalizeBypassEngine(omSessKeys[k]);
      if (kind) bypassMap.set(k.slice(BYPASS_PREFIX.length), kind);
    }
  } catch { /* session 存储不可用：当没有开着的 */ }
  // 聊天卡按页新建（cardNew 来自 init 顶部的 ?page 标记）：先于「空列表兜底」，
  // 建出来就置为当前——B 页开卡永远看到自己页的会话，不串全局最近活跃
  if (cardNew) {
    const conv = newConv(cardNew.title);
    conv.pageKey = cardNew.pageKey;
    conversations.unshift(conv);
    currentId = conv.id;
    await saveConversations(conversations);
  } else if (!conversations.length) {
    const conv = newConv('新对话');
    conversations.push(conv);
    currentId = conv.id;
    await saveConversations(conversations);
  }
  if (!currentId) currentId = conversations[0].id;
  renderConvList();
  renderMessages();
  syncEngineUi();
  setBusyUi();
  await occupancy.refresh(); // 占用缓存先就位：初始只读态与接下来的任务自动消费都要用它
  syncOccupancyUi();
  syncUnsavedUi(); // 未保存横幅就位（session 镜像已在 init 顶部初读过）
  refreshCapacityUsage(); // 用量初读：≥80% 时容量提示出现
  setBusyUi();
  R.input.focus();
  // 聊天卡：等宿主页上下文回来再对齐会话、再消费 pendingTask——从某个网页触发的动作
  // （划词翻译 / 总结 / 追问）必须用该网页的上下文，而不是续用会话里上一个网页的
  (window.parent !== window ? hostReady : Promise.resolve()).then(async () => {
    uiReady = true;
    await reconcileHostCtx();
    await settleAdopted(); // 卡续用的无绑定会话：补挂网页上下文并绑到本页
    await consumePdfJob(); // PDF 标签页任务（独立聊天页专用 hash），无 hash 即跳过
    consumePendingTask();
  });
  // 面板已打开时，浮窗/右键新写入的任务实时消费（无需重开面板）。
  // 只让可见的实例消费：别的标签页里开着的聊天卡同样在监听 storage.session，不拦的话
  // 任务会被后台标签页的卡片抢走，用那个页面的上下文回答（再也不是用户当前在看的网页）
  chrome.storage.session?.onChanged?.addListener((changes) => {
    if (changes.pendingTask?.newValue && document.visibilityState === 'visible') consumePendingTask();
  });

  // 自动放行的多界面同步：别的界面（聊天页 / 卡 / 侧边栏）开了或关了 omBypass:<对话 id>，
  // 缓存跟上，标记与下拉刷新（syncBypassUi，不重渲染消息区）。当前对话被关掉时，
  // 在放行下开始、还在跑的轮同样停掉并提示——本界面自己写关也会触发本事件，但那时
  // 轮已被 turnBypassOff 停掉（streaming 已清 / stopHit 已置），不会停第二遍、不会重复提示
  chrome.storage.session?.onChanged?.addListener((changes) => {
    const ids = [];
    for (const [k, ch] of Object.entries(changes)) {
      if (!isBypassKey(k)) continue;
      const id = k.slice(BYPASS_PREFIX.length);
      const kind = normalizeBypassEngine(ch.newValue); // 旧版 true / 垃圾值一律当没开
      if (kind) bypassMap.set(id, kind); else bypassMap.delete(id);
      ids.push(id);
    }
    if (!ids.length || !ids.includes(currentId)) return; // 别的对话：缓存已同步，界面等自然刷新
    if (bypassMap.has(currentId)) { syncBypassUi(); return; } // 别处开了：标记与下拉跟上
    (async () => {
      const stopped = await stopRunningTurnFor(currentId);
      if (stopped) {
        const conv = conversations.find((c) => c.id === currentId);
        const label = PERM_LABELS[effectivePermMode({ convMode: conv?.permissionMode, defaultMode: permDefault })] || '每步审批';
        showToast(R.toast, bypassOffToast(label, true));
      }
      syncBypassUi();
    })();
  });

  // 网站规则：启动读一次（步骤行的「撤销」/「解除禁止」按钮要用）；别的界面（设置页、别的聊天窗）
  // 改了规则经订阅重读。回调里不做别的——refreshSiteRuleModes 读到新值后自己决定要不要重画
  onSiteRulesChanged(() => refreshSiteRuleModes());
  refreshSiteRuleModes();

  // ---- 容量与自动重试（第十九轮，TRD §4.6 / GB-1）----
  // 界面同步：横幅只跟当前会话（切到没存上的会话显、切走隐）；容量提示 = 写满强制显示
  //（换成写满文案），否则用量 ≥80% 时显示（× 关闭后本次页面会话不再出现）。
  // syncEngineUi（含会话切换 / 收尾重渲染）与标记变化都会调到
  function syncUnsavedUi() {
    R.unsavedBanner.hidden = !unsaved.has(currentId);
    syncCapacityHint();
  }
  function syncCapacityHint() {
    const full = unsaved.ids().length > 0;
    const show = full || (isCapacityWarn(capRatio) && !capHintClosed);
    R.capacityHint.hidden = !show;
    R.capacityHint.querySelector('.om-cap-hint-text').textContent = full
      ? CAPACITY_FULL_HINT_TEXT
      : capacityHintText(Math.min(100, Math.round(capRatio * 100)));
  }
  async function refreshCapacityUsage() {
    try { capRatio = (await getStorageUsage()).ratio; } catch { /* 读不到保持旧值 */ }
    syncCapacityHint();
  }
  // 自动重试 = 现成保存路径重放：saveConversations 差量写只补「基线之外」的记录（失败的
  // 基线没前进），帧类内容已在 persist 里同步进内存会话对象，整表重放即按内存真值重写。
  // 让路约定与多视图同步相同：streaming / preparing / patchPending 任一在途就跳过这一拍——
  // 进行中的帧由 writeChain 串行写，重试插进来会与帧写交错；跳过的拍不补，下一拍
  //（30 秒内）/ 下一轮收尾自然收敛。重试成功会清标记 + toast「已保存」
  async function retryUnsavedSaves() {
    if (!unsaved.ids().length) return;
    if (streaming || preparing || patchPending) return;
    await saveConversations(conversations);
    refreshCapacityUsage();
  }
  function ensureRetryTimer() {
    if (retryTimer || !unsaved.ids().length) return;
    retryTimer = setInterval(() => { void retryUnsavedSaves(); }, RETRY_INTERVAL_MS);
  }
  function stopRetryTimerIfIdle() {
    if (retryTimer && !unsaved.ids().length) { clearInterval(retryTimer); retryTimer = 0; }
  }
  R.capacityHint.querySelector('.om-cap-hint-close')?.addEventListener('click', () => {
    capHintClosed = true; // × 只关本次页面会话（不落盘，会话级内存标记）；写满时提示会强制回来
    syncCapacityHint();
  });

  // 本地存储变化（第十九轮，TRD §4.6）：记录键被删 = 有视图 / 设置页删掉了那个会话——
  // 删除意图优先，清掉它的未保存标记（不再并回内存版、不再重试写回）。其余变化 →
  // 刷新用量（80% 提示跟上）+ 200ms 防抖重试一拍（写满期间空间被释放 / 设置页清理后，
  // 自动把没存上的补进存储；仍失败继续标着等下一拍）。注意键即会话 id（第十七轮起
  // 记录键就是 conv:<id> 本身），与多视图同步监听互不干扰（那边只认会话键变化）
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [k, ch] of Object.entries(changes)) {
      if (k.startsWith('conv:') && ch.newValue === undefined) unsaved.clear(k);
    }
    refreshCapacityUsage();
    clearTimeout(retryDebounce);
    retryDebounce = setTimeout(() => { retryDebounce = 0; void retryUnsavedSaves(); }, RETRY_DEBOUNCE_MS);
  });

  // 多视图同步：侧边栏/聊天页/聊天卡各自持有内存 conversations，任一视图
  // 写 storage 后其余视图重载。流式中跳过（turn 收尾本就 loadConversations 兜底），
  // 防止 stale 全量写复活已删会话。防抖 200ms 合并连续写；内容一致即自己写的，跳过。
  // patchConversation 在途（含存储尚无会话的重试窗口）同样让路：内存已含 patch，
  // 此时以存储刷新内存会把 patch 回滚掉
  let syncTimer = 0;
  chrome.storage.onChanged.addListener((changes, area) => {
    // 第十七轮起会话存储分键（conv:<id> 记录 + conversations.index 顺序索引），旧整表键
    // conversations 只在迁移期出现——三个键名任一变化都触发重载。这里看的是原始存储键名，
    // 不是四个存储函数的调用点（那些一行没动）。
    if (area !== 'local' || !(changes.conversations || changes['conversations.index'] || Object.keys(changes).some((k) => k.startsWith('conv:')))) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      if (streaming || preparing || patchPending) return;
      const fresh = await loadConversations();
      if (streaming || preparing || patchPending) return; // 读存储期间 patch 又启动了：同样放弃替换
      if (JSON.stringify(fresh) === JSON.stringify(conversations)) return;
      conversations = keepUnsavedConvs(fresh); // 没存上的会话不被存储快照洗掉（TRD §4.6）
      if (!conversations.some((c) => c.id === currentId)) currentId = conversations[0]?.id ?? '';
      if (!conversations.length) {
        const conv = newConv('新对话');
        conversations.push(conv);
        currentId = conv.id;
        await saveConversations(conversations);
      }
      renderConvList();
      renderMessages();
      syncEngineUi();
    }, 200);
  });

  // 独立聊天页（wide 变体）与工具栏图标的配合——图标落在开不了页内聊天卡的页面（新标签页 /
  // chrome:// 等）时后台回落到独立聊天页，且不再每点一次新开一个标签页（chat-tab.js）：
  //   报到：后台看不到扩展自己页面的地址，记不下「哪个标签页是聊天页」，由本页加载完自报；
  //   om:chat-show-latest：后台正把本页切到前台 → 停到最近活跃会话（与新开一页初始所见一致，
  //     接着刚才的话聊）；应答同时证明本页确实是加载完的聊天页；
  //   om:toggle-card：图标落在聊天页自己身上——后台照例向当前标签页发开关卡消息，本页没有卡
  //     可开（聊天界面就是当前页）：同样停到最近活跃会话并应答，后台据此不再回落另开聊天页。
  // 流式 / 发送准备 / 翻译进行中不切会话（与会话列表点击同约定），照常应答。
  // 聊天卡与原生侧边栏不参与
  if (!isCard && variant === 'wide') {
    try { chrome.runtime.sendMessage({ type: 'om:chat-page-open' }).catch(() => {}); } catch { /* 上下文失效：忽略 */ }
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg?.type !== 'om:chat-show-latest' && msg?.type !== 'om:toggle-card') return;
      if (!streaming && !preparing && !translating) {
        const latest = conversations.slice().sort((a, b) => lastActive(b) - lastActive(a))[0];
        if (latest && latest.id !== currentId) {
          currentId = latest.id;
          renderConvList();
          renderMessages();
          syncEngineUi();
        }
      }
      sendResponse({ ok: true });
    });
  }

  // 页面销毁前尽力收尾（聊天卡随宿主页关闭 / 独立聊天页与侧边栏关标签页都触发）：
  // agent 轮向 bridge 发取消——pagehide 时 WS 通常还开着，帧能发出；bridge「断开不杀、
  // 重连补帧」语义不动（扩展页重载重连靠它），帧丢失的残窗口接受。LLM 流式中止请求并
  // 尽力落盘尾部。全部 fire-and-forget，页面销毁路径里不能 await
  window.addEventListener('pagehide', () => {
    if (agentTurn?.sessionId) {
      try { agentClient.cancel(agentTurn.sessionId).catch(() => { /* 已断开 */ }); } catch { /* 上下文已失效 */ }
    }
    if (streaming?.kind === 'llm') {
      try { streaming.abort?.abort(); } catch { /* 已中止 */ }
      try { streaming.flushNow?.(); } catch { /* 页面正在销毁 */ }
    }
    // 尽力清掉本视图持有的占用键（15 秒过期是兜底，主动清让别的界面立刻解除只读）。
    // fire-and-forget：销毁路径里不能 await
    occupancy.releaseAll();
  });

  // ---- ⌘K 命令面板（第二十八轮）：一次呼出、输入即过滤、回车执行。动作注册表全路由
  // 既有 handler（不新建业务逻辑）；面板是覆盖层——呼出 / 过滤 / 关闭不重画消息区
  // （流式期间重画会清审批卡）。互斥：bypass 确认层开着时不呼出；Esc 分层自然成立——
  // 面板开着时面板侧吞 Esc 先关面板，关闭后这里不拦，确认层的既有 Esc 处理照常工作
  const paletteActions = [
    { label: '新对话', icon: 'plus', run: () => R.newBtn.click() }, // 侧栏「新对话」同一 handler（流式守卫在里面）
    {
      label: '切换引擎', icon: 'bot', run: () => {
        // 与顶栏引擎下拉手动切换完全同路径：循环下一档 + 派发 change（流式 / 占用 /
        // 未配供应商等守卫都在既有 change 处理器里）
        const values = [...R.engine.options].map((o) => o.value);
        R.engine.value = nextOptionValue(values, R.engine.value);
        R.engine.dispatchEvent(new Event('change'));
      },
    },
    {
      label: '切换权限档', icon: 'triangle-alert', run: () => {
        // 与权限下拉同路径：循环下一档 + change。选到「自动放行」时既有 change 处理器
        // 自己弹确认框（面板此时已先关）——不绕过确认
        const values = [...R.permSelect.options].map((o) => o.value);
        R.permSelect.value = nextOptionValue(values, R.permSelect.value);
        R.permSelect.dispatchEvent(new Event('change'));
      },
    },
    { label: '导出当前对话', icon: 'download', run: () => openExportPop() }, // 顶栏导出钮同一处理
    { label: '打开设置', icon: 'gear', run: () => openSettings() }, // settingsBtn 同一函数
    // 「管理网站规则」同走 openSettings；#site= 需要具体网站名而面板没有站点语境，
    // 改用设置页网站规则面板的容器锚点（options.html#om-site-card，原生片段定位滚到面板）
    { label: '打开网站规则页', icon: 'globe', run: () => openSettings('#om-site-card') },
    // 与右键菜单「打开独立聊天页」（SW MENU_CHAT_TAB）同一 URL 直开
    { label: '打开独立聊天页', icon: 'message', run: () => chrome.tabs.create({ url: chrome.runtime.getURL('src/chatpage/chat.html') }) },
    { label: '跳到最新', icon: 'arrowDown', run: () => R.jump.click() }, // 「最新」浮钮同一 handler
  ];
  // 会话切换：与 om-conv-item 点击同一语义（renderConvList 冻结不重构，这里按同一顺序
  // 接线；流式期间不切换与列表点击一致——面板本身不打断流式，只有显式执行的既有行为才可能）
  const switchConvFromPalette = (convId) => {
    if (streaming) return;
    currentId = convId;
    renderConvList();
    renderMessages();
    syncEngineUi();
    closeDrawer();
  };
  const palette = createCommandPalette({
    getActions: () => paletteActions,
    getConvs: () => conversations,
    currentId: () => currentId,
    isBlocked: () => !R.bypassConfirm.hidden,
    switchConv: switchConvFromPalette,
    icon: (name) => svgIcon(name, 16),
    onFocusComposer: () => R.input.focus(),
  });
  // document 级 Ctrl+K / Cmd+K：命中即 toggle。composer 聚焦时同样呼出（composer 的
  // keydown 只拦 Enter，Ctrl+K 冒泡到这里）；重命名输入 stopPropagation 天然不呼出
  document.addEventListener('keydown', (e) => {
    if (!((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k')) return;
    e.preventDefault();
    if (!R.bypassConfirm.hidden) return; // 自动放行确认开着：Ctrl+K 不呼出（互斥）
    palette.toggle();
  });

  return { renderMessages, renderConvList, renderModelOptions };
}

// 顶层实例（原生侧边栏 / 独立聊天页）可见时通知后台：收起各页面里的聊天卡，
// 避免侧边栏与聊天卡两个聊天窗并存。聊天卡 iframe 不是顶层，不参与。
if (window.self === window.top) {
  const notifyPanelVisible = () => {
    if (document.visibilityState !== 'visible') return;
    try { chrome.runtime.sendMessage({ type: 'om:panel-visible' }); } catch { /* 上下文失效时忽略 */ }
  };
  document.addEventListener('visibilitychange', notifyPanelVisible);
  notifyPanelVisible();
}

// 本模块只被两个页面 HTML 直接加载，自启动视图
createChatView().catch((e) => {
  document.body.innerHTML = `<pre style="color:#cf222e;padding:16px">初始化失败：${e.stack || e.message}</pre>`;
});
