// 后台 service worker：侧边栏行为、右键菜单（快捷动作组动态生成）、pendingTask 中转。
// 不做网络请求——流式 fetch 与页面功能编排全在面板/聊天页上下文里执行，规避 MV3 SW 30 秒回收。

import { loadSettings, DEFAULT_QUICK_ACTIONS } from '../llm/store.js';
import { DRAFT_KEY, DRAFT_MAX_PAGES, PAGE_CTX_MAX, pageKeyOf, addItem, removeItems, setPageText } from '../mindmap/draft.js';
import { isPdfUrl, pdfNameFromUrl } from '../page/pdf-doc.js';
import { pageToMarkdown, extractFrameText, extractPageStats, snapInteractive, clickByRef, typeByRef, waitSignal, pageFacts } from '../content/injected.js';
import { mergeFrameTexts, FRAME_TEXT_BUDGET_MS } from '../agent/frame-merge.js';
import { assemblePageStats, PAGE_STATS_BUDGET_MS } from '../agent/page-quality.js';
import { openOrFocusChatTab, rememberChatTab } from './chat-tab.js';
import { sendOffscreen, withOffscreenLease } from './offscreen-lease.js';
import { initFullpage, queuedCapture } from './fullpage.js';
import { isRestrictedPageUrl, restrictedPageMessage, truncateCodepoints, PAGE_READ_MAX_CODEPOINTS } from '../agent/page-read.js';
import { createDeliveryLedger } from '../llm/nav-guard.js';
import { createNaDeliveryHub } from '../llm/na-delivery.js';
import { navError, navErrorPayload, pageRefusalK6, classifyReceipt } from '../llm/nav-contracts.js';

const MENU_ROOT = 'om-root';
const MENU_CHAT_TAB = 'om-chat-tab';
const MENU_TRANSLATE = 'om-translate-page';
const MENU_READ_SERIES = 'om-read-series';
const MENU_DOWNLOAD_MD = 'om-download-md';
const MENU_PDF_SUM = 'om-pdf-sum';
const MENU_PDF_TRANS = 'om-pdf-trans';
const menuActionId = (actionId) => `om-qa:${actionId}`;

async function rebuildMenus() {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create(
    { id: MENU_ROOT, title: 'Vela', contexts: ['selection', 'page'] },
    () => void chrome.runtime.lastError,
  );
  chrome.contextMenus.create(
    { id: MENU_CHAT_TAB, parentId: MENU_ROOT, title: '打开独立聊天页', contexts: ['selection', 'page'] },
    () => void chrome.runtime.lastError,
  );
  chrome.contextMenus.create(
    { id: MENU_TRANSLATE, parentId: MENU_ROOT, title: '翻译此网页', contexts: ['page'] },
    () => void chrome.runtime.lastError,
  );
  chrome.contextMenus.create(
    { id: MENU_READ_SERIES, parentId: MENU_ROOT, title: '连读此文档（跟随下一页）', contexts: ['page'] },
    () => void chrome.runtime.lastError,
  );
  chrome.contextMenus.create(
    { id: MENU_DOWNLOAD_MD, parentId: MENU_ROOT, title: '下载此网页为 Markdown', contexts: ['page'] },
    () => void chrome.runtime.lastError,
  );
  // PDF 链接入口（内建 PDF 查看器注入不了内容脚本，链接右键是 PDF 的一期主入口）。
  // contextMenus 无法按链接目标过滤：所有链接右键都会显示，点击时非 PDF 静默忽略
  chrome.contextMenus.create(
    { id: MENU_PDF_SUM, title: 'Vela：总结此 PDF', contexts: ['link'] },
    () => void chrome.runtime.lastError,
  );
  chrome.contextMenus.create(
    { id: MENU_PDF_TRANS, title: 'Vela：翻译此 PDF', contexts: ['link'] },
    () => void chrome.runtime.lastError,
  );
  chrome.contextMenus.create(
    { id: 'om-qa-sep', parentId: MENU_ROOT, type: 'separator', contexts: ['selection'] },
    () => void chrome.runtime.lastError,
  );
  const { quickActions } = await loadSettings();
  for (const qa of quickActions) {
    chrome.contextMenus.create(
      { id: menuActionId(qa.id), parentId: MENU_ROOT, title: qa.title, contexts: ['selection'] },
      () => void chrome.runtime.lastError,
    );
  }
}

// 页面常驻浮窗 + 划词工具条：persistAcrossSessions 的注册在扩展重载后仍存活，Chrome 会继续用
// 缓存的旧脚本内容注入（改了脚本不重新注册的话，页面刷新拿到的还是旧代码，
// 表现为改完 logo/文案后浮窗一直不变）。每次 onInstalled 都 updateContentScripts
// 强制按当前磁盘文件重读；id 不存在时回落注册。
const WIDGET_SCRIPT = {
  id: 'om-widget',
  matches: ['http://*/*', 'https://*/*'],
  js: ['src/content/widget.js', 'src/content/selection-popup.js'],
  runAt: 'document_idle',
  persistAcrossSessions: true,
};
async function ensureWidgetRegistered() {
  try {
    const registered = await chrome.scripting.getRegisteredContentScripts();
    if (registered.some((s) => s.id === 'om-widget')) {
      await chrome.scripting.updateContentScripts([WIDGET_SCRIPT]);
      return;
    }
    await chrome.scripting.registerContentScripts([WIDGET_SCRIPT]);
  } catch (e) {
    console.error('浮窗注册失败:', e);
  }
}

// 安装/更新时向已打开的 http(s) 标签页补注浮窗（注册式注入只对之后加载的页面生效）。
// 安装窗口内（30 秒）还有加载中的页面：导航在注册生效前已开始的页面注册式注入赶不上，
// 立即 executeScript 又可能落进即将被替换的旧文档，两头落空（表现为装好/更新后该页划词无工具条、
// 后台 om:open-card 报 Receiving end does not exist）。窗口内每个加载完成的页面再补一次；
// 重复注入由脚本自身的单例守卫去重
async function backfillWidgetTabs() {
  const files = ['src/content/widget.js', 'src/content/selection-popup.js'];
  const inject = (tabId) => chrome.scripting.executeScript({ target: { tabId }, files }).catch(() => {});
  const onUpdated = (tabId, info, tab) => {
    if (info.status === 'complete' && /^https?:/i.test(tab?.url || '')) inject(tabId);
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  setTimeout(() => chrome.tabs.onUpdated.removeListener(onUpdated), 30000);
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    for (const t of tabs) if (t.id != null && !t.discarded) inject(t.id);
  } catch (e) {
    console.error('浮窗补注失败:', e);
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  // 工具栏图标 / Ctrl+M 不开原生侧边栏：原生面板窗口级常驻、跟随新标签页出现且无关闭 API。
  // 图标动作改由 action.onClicked 开关当前标签页的页内聊天卡；原生面板只能从
  // Chrome 自带的侧边栏下拉显式打开（不再设扩展自己的入口）。
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: false })
    .catch((e) => console.error('setPanelBehavior 失败:', e));
  await rebuildMenus();
  await ensureWidgetRegistered();
  await backfillWidgetTabs();
});

// 顶层聊天界面（原生侧边栏 / 独立聊天页）可见时广播：收起各页面浮窗的聊天卡，
// 避免侧边栏与聊天卡并存（原生侧边栏没有关闭 API，只能反向收卡）
async function closeCardsInAllTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
    await Promise.allSettled(tabs.map((t) => chrome.tabs.sendMessage(t.id, { type: 'om:close-card' })));
  } catch { /* 标签查询失败忽略 */ }
}

// 三十六轮任务三：单屏截图藏 Vela UI。om:capture-visible-tab 与 shotActivePageForAgent
// 两条路径此前裸调 queuedCapture，聊天面板 / 悬浮球会被烤进截图还遮住正文。清单与
// src/content/fullpage-agent.js 的 VELA_HIDE_IDS 语义同源（SW 不能 import 内容模块，只能
// 复制，改清单两处同步，test-page-shot-unit 钉两份逐项一致）；隐藏前记原 display，
// 恢复只还原仍是「none」的（页面中途改过的不碰），try/finally 必恢复
const VELA_HIDE_IDS = [
  'om-widget-host', 'om-card-host', 'om-tx-runner-host', 'om-media-hover',
  'om-media-pop', 'om-sel-host', 'om-sel-panel-host', 'om-sel-cbtn-host',
  'om-sel-hlbtn-host', 'om-mm-collect-toast',
];
const hideVelaUiInTab = (tabId) => chrome.scripting.executeScript({
  target: { tabId },
  func: (ids) => {
    const recs = [];
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el || el.style.display === 'none') continue;
      recs.push({ id, prev: el.style.display || '' });
      el.style.display = 'none';
    }
    return recs;
  },
  args: [VELA_HIDE_IDS],
}).then((r) => ((r && r[0] && r[0].result) || [])).catch(() => []);
const restoreVelaUiInTab = (tabId, recs) => chrome.scripting.executeScript({
  target: { tabId },
  func: (list) => {
    for (const rec of list || []) {
      const el = rec && rec.id ? document.getElementById(rec.id) : null;
      if (el && el.style.display === 'none') el.style.display = rec.prev || '';
    }
    return true;
  },
  args: [recs],
}).catch(() => {});
// 截一张图：截前整帧藏 Vela 浮层、截完恢复（藏隐失败不挡截图本身，恢复尽力而为）
const withVelaUiHidden = async (tabId, capture) => {
  const recs = tabId != null ? await hideVelaUiInTab(tabId) : [];
  try { return await capture(); } finally { if (tabId != null) await restoreVelaUiInTab(tabId, recs); }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'om:refresh-menus') {
    rebuildMenus();
    return;
  }
  if (msg?.type === 'om:chat-page-open') {
    // 独立聊天页加载完报到：记下本窗口的聊天页标签页（工具栏图标回落路径复用，见 chat-tab.js）
    rememberChatTab(sender?.tab);
    return;
  }
  if (msg?.type === 'om:panel-visible') {
    closeCardsInAllTabs();
    return;
  }
  if (msg?.type === 'om:open-options') {
    chrome.runtime.openOptionsPage().catch(() => {});
    return;
  }
  if (msg?.type === 'om:capture-visible-tab') {
    // 高亮像素终验用：内容脚本无截屏权限，由 SW 截来源窗口的可见标签页回传 dataUrl。
    // host_permissions <all_urls> 已覆盖 captureVisibleTab 所需授权。
    // 三十一轮起走全局限频队列（captureVisibleTab 限 2 次/秒）：空闲时零延迟，回执形态不变
    // 三十六轮：截前整帧藏 Vela 自身浮层（球 / 胶囊 / 卡），截完原值恢复
    // 三十七轮：params 带明确 {tabId, windowId} 的是 capture_viewport（截图外发）——代次复核路径：
    // 队列在出队 / 返回时核对活动标签（queuedCapture 第二参数）；这里再挂切换监听兜「切走又切回」——
    // 等待期间用户切离开过（哪怕又切回来）也不外发，发往模型的图片数为零
    const cp = msg?.params || {};
    if (Number.isInteger(cp.tabId) && Number.isInteger(cp.windowId)) {
      let drifted = false;
      const markTab = (info) => { if (info && info.windowId === cp.windowId && info.tabId !== cp.tabId) drifted = true; };
      const markWin = (wid) => { if (wid !== chrome.windows.WINDOW_ID_NONE && wid !== cp.windowId) drifted = true; };
      try { chrome.tabs.onActivated.addListener(markTab); } catch { /* 监听挂不上就只靠队列里那两道核对 */ }
      try { chrome.windows.onFocusChanged.addListener(markWin); } catch { /* 同上 */ }
      withVelaUiHidden(cp.tabId, () => queuedCapture(cp.windowId, { expectTabId: cp.tabId }))
        .then((dataUrl) => sendResponse(drifted ? { ok: false, stale: true } : { ok: true, dataUrl }))
        .catch((e) => sendResponse({ ok: false, stale: e?.code === 'capture-stale' }))
        .finally(() => {
          try { chrome.tabs.onActivated.removeListener(markTab); } catch { /* 尽力摘除 */ }
          try { chrome.windows.onFocusChanged.removeListener(markWin); } catch { /* 尽力摘除 */ }
        });
      return true; // 异步 sendResponse
    }
    withVelaUiHidden(sender?.tab?.id, () => queuedCapture(sender?.tab?.windowId))
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch(() => sendResponse({ ok: false }));
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'om:widget-action') {
    handleWidgetAction(msg, sender.tab)
      .then((res) => sendResponse(res ?? { ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'om:mindmap-collect') {
    collectMindmap(msg, sender.tab)
      .then((res) => sendResponse(res ?? { ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'om:get-selection') {
    // 侧栏 / 独立聊天页「引用选中文字」（二十九轮）：读活动标签页的选中文本。
    // 注入不了（chrome:// / 扩展页 / PDF 等）按空选中收口，卡侧据此统一提示
    readActiveTabSelection()
      .then((text) => sendResponse({ ok: true, text }))
      .catch(() => sendResponse({ ok: true, text: '' }));
    return true; // 异步 sendResponse（MV3 口径：不 return true 回执发不回去）
  }
  if (msg?.type === 'om:read-active-page') {
    // agent 读页（r33）：桥反向请求 page.read 的执行端（client.js 从 WS 帧转发过来）。
    // meta=取活动标签页 {url,title,tabId}（审批卡展示用，只读元数据不注入）；full=注入
    // 读正文，扩展侧先按 50k codepoint 截断（桥侧复核同款截断）。受限页明确报错含地址。
    readActivePageForAgent(msg?.params || {})
      .then((result) => sendResponse({ ok: true, result }))
      .catch((e) => sendResponse({ ok: false, error: { code: e?.code || 'ext-error', message: e?.message || String(e) } }));
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'om:shot-active-page') {
    // agent 读页自动兜底截图（r35）：桥反向请求 page.shot 的执行端。按确认时的 tabId 定位
    // 标签页并核对仍是其所在窗口的活动标签（captureVisibleTab 只能截窗口可见标签，用户
    // 切走必截错页，宁可放弃），经既有全局限频队列取原始 PNG dataUrl 回执——压缩在
    // client.js 所在扩展页上下文做（SW 无 Image/canvas）。兜底只发生在已确认允许的读页
    // 调用内部，受限页走不到这里（full 读在受限页早已明确报错）。
    shotActivePageForAgent(msg?.params || {})
      .then((result) => sendResponse({ ok: true, result }))
      .catch((e) => sendResponse({ ok: false, error: { code: e?.code || 'ext-error', message: e?.message || String(e) } }));
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'om:page-snapshot') {
    // agent 页面操作原语（r40）：桥反向请求 page.snapshot 的执行端（client.js 从 WS 帧转发）。
    // meta=活动标签页 {url,title,tabId}（审批卡展示用，不注入，受限页不拦——与 page.read meta
    // 同口径）；full=注入 snapInteractive 编号可交互元素并打 data-om-ref（LLM 任务引擎同款
    // 页内核，敏感输入框值按 PS-3 遮罩）。tabId 钉住确认时看到的那页；受限页明确报错含地址。
    pageSnapshotForAgent(msg?.params || {})
      .then((result) => sendResponse({ ok: true, result }))
      // D6 错误协议入口（K6 七层映射）：K6 字段加法上抛（旧 code/message 形状与语义不动）；
      // read / shot 两个读类 op 不在 D 包七层映射范围，保持旧形状
      .catch((e) => sendResponse({ ok: false, error: navErrorPayload(e) }));
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'om:page-click') {
    // agent 页面操作原语（r40）：桥反向请求 page.click 的执行端。meta=活动标签 + 受限页校验
    //（含地址）+ pageFacts 反查点击目标实际文本（反查失败不拦审批——执行时同款查找会明确
    // 失败，不会误点别的元素）；do=核对 tabId 仍是活动标签（切走宁可不点）后 clickByRef 真点
    //（同页链接默认拦下注明地址），随后等待信号与新标签页护栏，600ms 宽限检测导航变化注明
    // 旧序号失效。恰一次确认在桥侧 handler，扩展侧不做任何二次确认。
    pageClickForAgent(msg?.params || {})
      .then((result) => sendResponse({ ok: true, result }))
      .catch((e) => sendResponse({ ok: false, error: navErrorPayload(e) })); // D6 错误协议入口
    return true; // 异步 sendResponse
  }
  if (msg?.type === 'om:page-type') {
    // agent 页面输入原语（r41）：桥反向请求 page.type 的执行端，链路与 page.click 同形。
    // meta=活动标签 + 受限页校验（含地址）+ pageFacts 反查目标输入框（敏感框带遮罩标注，
    // 反查失败不拦审批——执行时同款查找会明确失败，不会误写别的元素）；do=核对 tabId 仍是
    // 活动标签（切走宁可写不进）后 typeByRef 写入（只认 INPUT/TEXTAREA，敏感框值零回显），
    // submit 派发 Enter，随后等待信号与新标签页护栏（submit 开出的新标签页一律拦截关闭），
    // 600ms 宽限检测导航变化注明旧序号失效。恰一次确认在桥侧 handler，扩展侧不做任何二次确认。
    pageTypeForAgent(msg?.params || {})
      .then((result) => sendResponse({ ok: true, result }))
      .catch((e) => sendResponse({ ok: false, error: navErrorPayload(e) })); // D6 错误协议入口
    return true; // 异步 sendResponse
  }
  // ---- r43 C 包：na.* 交付登记四消息 + 就绪握手（K4 冻结：消息名/字段/返回值/幂等/失败码） ----
  // 发送方：browser-tools（LLM 链镜像）/ SW 自身（桥链）/ guard（换代失效）/ 执行前校验。
  // 处理核心在 src/llm/na-delivery.js（纯模块：离线 QA 驱与 SW 同一份语义）；这里只接线
  const naResp = naHub.handle(msg);
  if (naResp) {
    sendResponse(naResp);
    return true;
  }
});

// 活动标签页选中文本：一次性注入（world 默认、主 frame——iframe 内选中不支持，PRD 裁剪项）。
// 纯文本过 sendResponse、进聊天页的文本节点，无 HTML 注入面；不新增权限（scripting 已有）
async function readActiveTabSelection() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return '';
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => String(window.getSelection()?.toString() || ''),
  });
  return String(res?.result || '');
}

// agent 读页（r33）：page.read 反向请求的实现端。meta 只读标签页元数据（url/title/tabId，
// 审批卡展示用，不注入）；full 注入读 document.body.innerText，8 秒预算（PRD 非功能项），
// 50k codepoint 截断（src/agent/page-read.js 纯函数，桥侧同款复核）。params.tabId 带回时按
// 它读（确认间隙用户切走读错页的防护），标签页已关报明确错误。不新增权限：scripting 既有，
// url/title 可见性靠 <all_urls> host 权限——chrome:// 等受限页拿不到（undefined），按受限报错。
const READPAGE_EXEC_BUDGET_MS = 8000;
// r38：page.read 的子帧正文采集。与主帧注入并行（各自独立预算——桥侧反向请求 12s 超时，
// 串行 8+6 会撞线；并行总时长不超主帧既有 8s）。不抛错：超时 / 异常 / 不可注入一律返回
// 空行集，上层合并拿到空集 → 输出静默降级为主帧-only（与改动前逐字节一致）
async function captureFrameRowsForRead(tabId) {
  try {
    const rows = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: extractFrameText }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), FRAME_TEXT_BUDGET_MS)),
    ]);
    return (Array.isArray(rows) ? rows : []).filter((r) => !!r && typeof r === 'object' && r.frameId !== 0);
  } catch {
    return [];
  }
}
// r39：page.read 的质量统计采集（可见 iframe / canvas / 链接占比，供桥侧质量兜底判断）。
// 与主帧、子帧并行起跑、独立 6s 预算（PAGE_STATS_BUDGET_MS）。不抛错：超时 / 异常 /
// 返回形状不对一律返回 undefined——上层不回 stats 字段（不是回全零，全零会被桥侧误判成
// 弱正文触发兜底），正文结果绝不受影响
async function capturePageStatsForRead(tabId) {
  try {
    const [res] = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId }, func: extractPageStats }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), PAGE_STATS_BUDGET_MS)),
    ]);
    return res?.result && typeof res.result === 'object' ? res.result : undefined;
  } catch {
    return undefined;
  }
}
async function readActivePageForAgent(params = {}) {
  let tab;
  if (params.tabId != null) {
    try {
      tab = await chrome.tabs.get(Number(params.tabId));
    } catch {
      const e = new Error('目标标签页已关闭或不存在');
      e.code = 'tab-gone';
      throw e;
    }
  } else {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      const e = new Error('没有找到活动标签页');
      e.code = 'no-tab';
      throw e;
    }
  }
  const url = String(tab.url || '');
  const title = String(tab.title || '');
  if (params.mode === 'meta') return { url, title, tabId: tab.id };
  if (isRestrictedPageUrl(url)) {
    const e = new Error(restrictedPageMessage(url));
    e.code = 'restricted-page';
    throw e;
  }
  let text;
  // r38：子帧正文与主帧并行起跑（独立 6s 预算、内部吞错，绝不 reject）。主帧提取的
  // 语义、预算与错误路径逐字节不动；主帧失败时子帧结果自然作废（本调用已报错）
  const framesJob = captureFrameRowsForRead(tab.id);
  // r39：质量统计探针同样并行起跑（独立 6s 预算、内部吞错）。失败返回 undefined，
  // 结果不带 stats 字段；主帧正文路径零改动
  const statsJob = capturePageStatsForRead(tab.id);
  try {
    const exec = chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => String(document.body?.innerText || document.documentElement?.innerText || ''),
    });
    const [res] = await Promise.race([
      exec,
      new Promise((_, rej) => setTimeout(() => {
        const err = new Error('读取页面正文超时（页面可能没有响应）');
        err.code = 'exec-timeout';
        rej(err);
      }, READPAGE_EXEC_BUDGET_MS)),
    ]);
    text = String(res?.result || '');
  } catch (e) {
    if (e?.code) throw e;
    const err = new Error(`无法注入页面读取（页面不允许扩展访问）：${e?.message || e}`);
    err.code = 'inject-failed';
    throw err;
  }
  // r38：合并子帧正文（无一行通过过滤时与主帧文本逐字节一致），整体走既有 50k 截断
  const merged = mergeFrameTexts(text, await framesJob, { mainUrl: url });
  text = merged.text;
  const t = truncateCodepoints(text, PAGE_READ_MAX_CODEPOINTS);
  const result = { url, title, tabId: tab.id, text: t.text, truncated: t.truncated };
  // r39：质量统计加法字段（chars=合并后正文 codepoint 长度，截断前；iframes 换算成
  // 「未捕获数」：可见 iframe 数 − 已合并子帧数，下限 0）。探针失败（undefined）→
  // 整个 stats 字段不回——不是回全零，零会被桥侧误判成弱正文触发兜底（规格红线 4）
  const stats = assemblePageStats({ probe: await statsJob, captured: merged.captured, mergedText: text });
  if (stats) result.stats = stats;
  return result;
}

// agent 读页自动兜底截图（r35）：page.shot 反向请求的实现端。tabId 与 r33 读页同源
//（meta 回执、确认卡展示的那页）；标签页已关报 tab-gone，用户切走（不再 active 或所在
// 窗口丢失）报 tab-inactive——captureVisibleTab 截的是「所在窗口的活动标签」，切走必
// 截错页，宁可放弃让桥侧转降级文本。截图只取可见区像素，走既有全局限频队列
async function shotActivePageForAgent(params = {}) {
  let tab;
  if (params.tabId != null) {
    try {
      tab = await chrome.tabs.get(Number(params.tabId));
    } catch {
      const e = new Error('目标标签页已关闭或不存在');
      e.code = 'tab-gone';
      throw e;
    }
  } else {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) {
      const e = new Error('没有找到活动标签页');
      e.code = 'no-tab';
      throw e;
    }
  }
  if (tab.active !== true || !tab.windowId) {
    const e = new Error('目标标签页已不在前台（用户切走了），为免截错页放弃自动截图');
    e.code = 'tab-inactive';
    throw e;
  }
  // 三十六轮：同 om:capture-visible-tab，截前藏 Vela 浮层、截完恢复
  const dataUrl = await withVelaUiHidden(tab.id, () => queuedCapture(tab.windowId));
  return { dataUrl };
}

// ---- agent 页面操作原语（r40）：page.snapshot / page.click 反向请求的实现端 ----
// 页内核（snapInteractive / clickByRef / waitSignal / pageFacts）与 LLM 任务引擎共用同一份
//（injected.js 自包含函数，executeScript 注入；本文件只做定位 / 校验 / 预算 / 护栏，不改内核）。

// r40 常量：注入预算与读页同款 8s；导航检测宽限 600ms（地址提交反映到 tabs API 通常几十
// ms，600ms 覆盖慢一拍的站点，与 LLM 侧 CLICK_NAV_GRACE_MS 同值同义）；等待信号注入预算
// = 等待时长 + 5s 余量（与 LLM 侧 INJECT_HEADROOM_MS 同值同义）；新标签页护栏上限 3 个
//（与 LLM 侧 NEW_TAB_MAX 同值）。agent 侧只有拦截一种处置：点开的新标签页拿到地址就关，
// 地址写进结果（不读正文——capture 的代读留给 LLM 任务引擎，agent 的「读完即关」由
// system prompt 的标签页纪律引导、这里兜底防多开）
const PAGE_ACT_EXEC_BUDGET_MS = 8000;
const PAGE_ACT_NAV_GRACE_MS = 600;
const PAGE_ACT_HEADROOM_MS = 5000;
const PAGE_ACT_NEW_TAB_MAX = 3;
const PAGE_ACT_NEW_TAB_GRACE_MS = 700;

// ---- r43 C 包：ref 交付集 SW 权威登记（K4，TRD §3.2 四消息表冻结） ----
// naLedger 与 guard 侧交付协调器（nav-guard.js createDeliveryLedger）同一份语义：SW 按
// taskId 隔离集合持有权威交付集；LLM 链 stage/commit 经 na.delivery.* 消息镜像到这里，
// 执行前 verify（LLM 直接注入链 do 前 + SW 桥链 do 前）以本登记为权威——「仅在快照时登记
// 无法证明执行前仍有效授权」。SW 实例重启 → 权威集清零重建，旧代次请求全部 'stale-generation'。
const naLedger = createDeliveryLedger();
// swGen：SW 顶层生成（每次实例启动新值）写 storage.session；UI 经 na.delivery.hello 请求-响应对
// 确认当前代次后才消费——禁止凭 storage 旧戳判断新实例就绪（D4）
const NA_SW_GEN = `sw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
try { chrome.storage.session.set({ omSwGen: NA_SW_GEN }).catch(() => {}); } catch { /* storage 不可用（单测直驱） */ }
// 桥链 tool_use_id → staging 关联（K4 前置验证①回填）：page.snapshot full 带 na.toolUseId 时
// 记下（toolUseId → {taskId, batchId, entryIds, snapshotId, ts}）；桥侧 claude.js 在 SDK
// tool_result（is_error=false）到达后经反向 op na.delivery.commit 关联提交，is_error=true
// 或超时未 commit → staging 丢弃（证据不足一律拒绝授权）
const naStageByToolUse = new Map();
const NA_TOOLUSE_LIMIT = 64;
// na.* 消息处理核心与桥链 do 前权威判定（naVerifyForBridge）都在 na-delivery.js 纯模块里，
// SW 只生成代次并接线——离线 QA（verify-sw-lifecycle / verify-ref-contract）驱动同一份语义
const naHub = createNaDeliveryHub({ ledger: naLedger, gen: NA_SW_GEN, stageByToolUse: naStageByToolUse });
const naVerifyForBridge = (params) => naHub.verifyForBridge(params);
// naGenOk：hub 内部同款核对（na-delivery.js）；pageSnapshotForAgent 的桥链 stage 在 SW 自身
//（快照 op=桥链 stage 发送方），沿用同一判定——请求带旧代次 swGen 直接 'stale-generation'
const naGenOk = (req) => !(req && req.swGen != null && String(req.swGen) !== NA_SW_GEN);

// r40：按 tabId 定位标签页（确认间隙用户切走的防护，与读页同源），缺省取活动标签页。
// 错误码与读页同族（tab-gone / no-tab）
async function agentTargetTab(params = {}) {
  if (params.tabId != null) {
    try {
      return await chrome.tabs.get(Number(params.tabId));
    } catch {
      // D6 出口映射「SW do tab-gone」行：K6 stale_ref/tab-gone（结构化明确回执，真输入前）
      throw navError('tab-gone', '目标标签页已关闭或不存在', { k6Code: 'stale_ref', k6Reason: 'tab-gone', messageKey: 'err-tab-gone' });
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    // D6 出口映射「SW do no-tab」行
    throw navError('no-tab', '没有找到活动标签页', { k6Code: 'stale_ref', k6Reason: 'no-tab', messageKey: 'err-no-tab' });
  }
  return tab;
}

// page.snapshot：meta 只读标签页元数据（审批卡展示用）；full 注入 snapInteractive
//（受限页明确报错含地址）。快照会在页内打 data-om-ref 标记——这发生在确认允许之后
async function pageSnapshotForAgent(params = {}) {
  const tab = await agentTargetTab(params);
  const url = String(tab.url || '');
  const title = String(tab.title || '');
  if (params.mode === 'meta') return { url, title, tabId: tab.id };
  if (isRestrictedPageUrl(url)) {
    // D6 出口映射「非副作用协议错误」行：保留原码（不入四码），结构化明确回执
    throw navError('restricted-page', restrictedPageMessage(url));
  }
  const max = Math.min(Math.max(Number(params.maxItems) || 80, 10), 300);
  let snap = null;
  let snapDocId = null; // r43 B04：主帧文档身份（交付项 docGen/documentId 钉住快照看到的那个文档）
  try {
    const exec = chrome.scripting.executeScript({ target: { tabId: tab.id }, args: [max], func: snapInteractive });
    const [res] = await Promise.race([
      exec,
      new Promise((_, rej) => setTimeout(() => {
        const err = new Error('页面快照超时（页面可能没有响应）');
        err.code = 'exec-timeout';
        rej(err);
      }, PAGE_ACT_EXEC_BUDGET_MS)),
    ]);
    snap = res?.result ?? null;
    snapDocId = res?.documentId ?? null;
  } catch (e) {
    if (e?.code) throw e;
    const err = new Error(`无法注入页面快照（页面不允许扩展访问）：${e?.message || e}`);
    err.code = 'inject-failed';
    throw err;
  }
  if (!snap || typeof snap !== 'object') {
    throw navError('snap-empty', '页面没有返回快照内容'); // D6 非副作用协议错误行（保留原码）
  }
  const items = Array.isArray(snap.items) ? snap.items : [];
  // r43 C 包（K4）：refContractV1 生效（params.na 在位）→ 快照进 SW 权威登记（桥链 stage
  // 发送方=SW 自身），模型面文本改用任务内永不复用的外部整数（页内 omx-<innerN> 不暴露给
  // 模型）；外部映射随回执 na.entries 带回桥侧换算文本行。未交付的编号 resolve 必失败——
  // 同批猜号无路可走（R2 C06）。
  let na = null;
  if (params.na && params.na.taskId != null && !naGenOk(params)) {
    // D6：SW 权威侧真输入前拒绝（保留原码，K6 四码体系之外）
    throw navError('stale-generation', 'SW 已换代，请重新快照');
  }
  if (params.na && params.na.taskId != null) {
    const taskId = String(params.na.taskId);
    const batchId = naLedger.assignBatch(taskId);
    const snapshotId = naLedger.assignSnapshotId(taskId);
    const entries = items.map((it) => {
      const n = Number(it?.n) || 0;
      // r43 B04：交付项 token = 快照页内登记的真实元素身份（随机 token，页内核 WeakMap 成对
      // 校验用），不再复用可猜的 omx-<n> 字符串——页内定位编号另存 innerN。docGen 钉主帧文档
      // 身份（documentId 同源），snapGen 钉本批快照序次
      const tok = snap.tokens && typeof snap.tokens === 'object' ? snap.tokens[`omx-${n}`] : null;
      return {
        tabId: tab.id, docGen: snapDocId, documentId: snapDocId, snapGen: snapshotId,
        innerN: n, token: String(tok ?? ''),
      };
    });
    const staged = naLedger.stageSnapshot(taskId, batchId, snapshotId, { tabId: tab.id, url }, entries);
    if (!staged || staged.ok === false) {
      throw navError(staged?.code || 'dup-stage', '快照登记失败（重复 stage）'); // D6：保留原码
    }
    if (params.na.toolUseId != null) {
      // 桥链 tool_use_id → staging 关联：等 SDK tool_result 成功写入后由桥侧反向 op 提交
      naStageByToolUse.set(String(params.na.toolUseId), {
        taskId, batchId, snapshotId,
        entryIds: [...staged.entries.keys()],
        stagedTs: Date.now(),
      });
      if (naStageByToolUse.size > NA_TOOLUSE_LIMIT) {
        const first = naStageByToolUse.keys().next().value;
        naStageByToolUse.delete(first);
      }
    }
    // r43 B04：外部整数映射按 innerN 建（token 已是真随机元素身份，不再当可复用键用）
    const extByInnerN = new Map();
    for (const [, e] of staged.entries) extByInnerN.set(e.innerN, e.externalRef);
    na = {
      taskId, batchId, snapshotId, stagingId: staged.stagingId, swGen: NA_SW_GEN,
      entries: items.map((it) => ({ n: Number(it?.n) || 0, external: extByInnerN.get(Number(it?.n) || 0) ?? null })),
    };
  }
  return {
    url: String(snap.url || url),
    title: String(snap.title || title),
    tabId: tab.id,
    total: Number(snap.total) || 0,
    truncated: snap.truncated === true,
    items,
    ...(na ? { na } : {}),
  };
}

// page.click meta：活动标签页定位 + 受限页校验（含地址）+ pageFacts 反查点击目标实际文本。
// 反查失败（序号过期 / 注入失败）不拦审批——element 置 null 或 {ok:false}，审批卡注明
// 「执行时若序号过期会失败，不会误点别的元素」；执行时同款查找会明确失败
async function pageClickMetaForAgent(params = {}) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    // D6 出口映射「SW do no-tab」行
    throw navError('no-tab', '没有找到活动标签页', { k6Code: 'stale_ref', k6Reason: 'no-tab', messageKey: 'err-no-tab' });
  }
  const url = String(tab.url || '');
  const title = String(tab.title || '');
  if (isRestrictedPageUrl(url)) {
    throw navError('restricted-page', restrictedPageMessage(url)); // D6 非副作用协议错误行（保留原码）
  }
  const ref = String(params.ref || '');
  let element = null;
  // r43 C 包（四象限第 1 行）：refContractV1 生效（params.na 在位）→ 先经 SW 权威登记解析
  // 外部整数（失败不拦审批——卡上注明执行时同款解析会明确失败，不会误点/误写别的元素）
  let pageFactsRef = /^omx-\d+$/.test(ref) ? ref : '';
  if (params.na && params.na.taskId != null) {
    try {
      // r43 B04：探针按页内定位编号查（omx-<innerN>）；token 是元素身份，不再当编号用
      const nvMeta = await naVerifyForBridge({ ...params, tabId: tab.id });
      pageFactsRef = `omx-${nvMeta.innerN}`;
    } catch (e) {
      element = { ok: false, naError: { code: String(e?.code || 'not-delivered'), reason: String(e?.reason || 'ref-unknown'), message: String(e?.message || e) } };
      pageFactsRef = '';
    }
  }
  if (pageFactsRef) {
    try {
      const exec = chrome.scripting.executeScript({ target: { tabId: tab.id }, args: [{ ref: pageFactsRef }], func: pageFacts });
      const [res] = await Promise.race([
        exec,
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), PAGE_ACT_EXEC_BUDGET_MS)),
      ]);
      const t = res?.result?.target;
      if (t && t.kind === 'element') {
        element = t.ok
          ? {
              tag: String(t.tag || ''),
              role: String(t.role || ''),
              text: String(t.text || ''),
              aria: String(t.aria || ''),
              value: String(t.value || ''),
              ...(t.note ? { note: String(t.note) } : {}),
              href: String(t.href || ''),
              link: t.link && typeof t.link === 'object' ? t.link : null,
              disabled: t.disabled === true,
            }
          : { ok: false };
      }
    } catch { /* 反查失败不拦审批：element 保持 null，卡上注明读不到目标 */ }
  }
  return { url, title, tabId: tab.id, element };
}

// r43 B04：当前主帧文档身份探测（只读注入，click / type do 共用）——拿不到（页面无响应 /
// 注入失败）回 null，调用方按「没探到」算：页内核身份复核兜底（新文档的隔离世界没有在册
// 身份，硬化注入必拒 identity-changed），documentId 定点注入也照带（打不进旧文档时注入层报错）
async function currentPageDocumentId(tabId) {
  try {
    const exec = chrome.scripting.executeScript({ target: { tabId }, args: [{}], func: pageFacts });
    const [res] = await Promise.race([
      exec,
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), PAGE_ACT_EXEC_BUDGET_MS)),
    ]);
    return res?.documentId ?? null;
  } catch { return null; }
}

// page.click do：核对 tabId 仍是活动标签（确认间隙用户切走宁可不点，与 r35 截图同口径）+
// 受限页校验后 clickByRef 真点。同页 <a> 默认拦下（suppressNav=true，原页面不动、heldNav
// 带回链接地址）；on_same_tab:'navigate' 显式真跳。点击结果不确定（注入撞上跳转的文档销毁
// 窗口）不报错——标注 uncertain 落到导航检测给说明，桥侧据此叮嘱模型不要假定成功。
// 拦下的同页链接跳过等待信号（页面没动没有内容加载）；等待信号超时注明不报错。
// 新标签页护栏（block-only）点击前挂上；600ms 宽限后经 tabs API 检测导航变化（含 SPA
// pushState，只比去 hash 的地址）注明旧快照序号失效
async function pageClickForAgent(params = {}) {
  if (params.mode === 'meta') return pageClickMetaForAgent(params);
  // r43 C 包（K4 执行前权威判定）：refContractV1 生效 → do 前经 na.delivery.verify（SW 权威），
  // 外部整数解析不到 / 代次不符 → 结构化错误，不注入；解析成功换真实页内 token 再点。
  // R2-06③：身份门从只查 taskId 收严为全字段——taskId + toolUseId + swGen 缺一即证据
  // 不足（naMode=false 走 cap-missing 结构化拒绝），不降级不注入
  const na = params.na;
  const naMode = !!(na && na.taskId != null && String(na.taskId) !== '' && na.toolUseId != null && String(na.toolUseId) !== '' && na.swGen != null && String(na.swGen) !== '');
  let ref = String(params.ref || '');
  let naExternal = null; // naMode 解析到的任务内外部整数（回执带回桥侧换算文本行）——声明必须在 naMode 复核之前（复核成功即赋值）
  if (!naMode && !/^omx-\d+$/.test(ref)) {
    throw navError('bad-ref', 'ref 要用 page_snapshot_interactive 返回的序号，如 "#3"'); // D6 非副作用协议错误行（保留原码）
  }
  if (params.tabId == null) {
    throw navError('bad-params', '缺少目标标签页（meta 回执的 tabId 必须带回）'); // D6：保留原码
  }
  let tab;
  try {
    tab = await chrome.tabs.get(Number(params.tabId));
  } catch {
    // D6 出口映射「SW do tab-gone」行
    throw navError('tab-gone', '目标标签页已关闭或不存在', { k6Code: 'stale_ref', k6Reason: 'tab-gone', messageKey: 'err-tab-gone' });
  }
  if (tab.active !== true || !tab.windowId) {
    // D6 出口映射「SW do tab-inactive」行
    throw navError('tab-inactive', '目标标签页已不在前台（用户切走了），为免点错页放弃本次点击', { k6Code: 'stale_ref', k6Reason: 'tab-inactive', messageKey: 'err-tab-inactive' });
  }
  const url = String(tab.url || '');
  if (isRestrictedPageUrl(url)) {
    throw navError('restricted-page', restrictedPageMessage(url)); // D6 非副作用协议错误行（保留原码）
  }
  // r43 修复 B06 身份严格（PRD §四 P0-3 / 验收 10，双向拒绝扩展侧半边）：旧桥不带 na
  //（没有交付登记链）的点击一律结构化拒绝，不再降级直注页内 token——缺证据链的副作用
  // 宁可不执行。排在页面级检查之后：先报页面本身的问题（tab-gone / 切走 / 受限页），
  // 再报版本问题；在权威判定之前：没有身份链就轮不到判定
  if (!naMode) {
    throw navError('cap-missing', '缺少身份关联（Vela 桥接组件版本过旧），为防无证据执行，本次点击不执行。请更新 Vela 桥接组件后重试');
  }
  // 执行前权威判定（na.delivery.verify 同源语义）：外部整数 → SW 交付集解析 + tabId 复核，
  // 失败结构化错误不注入；成功换真实页内 token（omx-<innerN>）注入，外部整数随回执带回。
  // D6：复核拒绝发生在真输入之前（页面零接触）= 结构化明确回执——reason 是 K6 词表内的
  // 身份理由（ref-unknown / not-delivered / tab-changed——r43 R2-10⑤：跨 tab 引用拒绝
  // 也是身份理由，不再落 plain 丢 K6）→ stale_ref 映射（出口映射「注入明确身份错误」行）；
  // 其余失败码（stale-generation 等协议行）保留原码
  let nv;
  try {
    nv = await naVerifyForBridge(params);
  } catch (err) {
    const rsn = err?.reason != null ? String(err.reason) : '';
    const msg0 = String(err?.message || err);
    throw (rsn === 'ref-unknown' || rsn === 'not-delivered' || rsn === 'tab-changed')
      ? navError(String(err?.code || 'not-delivered'), msg0, { k6Code: 'stale_ref', k6Reason: rsn, messageKey: 'err-identity' })
      : navError(String(err?.code || 'not-delivered'), msg0);
  }
  // r43 B04：主帧文档身份复核（文档与对象身份都在副作用发生前核）——探一次当前主帧
  // documentId（只读注入），与交付项登记的快照文档不一致 = 页面已跳转 / 换文档，序号随旧文档
  // 作废：确定性拒绝（真输入之前，页面零点击接触）。探针失败不拦（见 currentPageDocumentId）
  if (nv.documentId) {
    const curDocId = await currentPageDocumentId(tab.id);
    if (curDocId && String(curDocId) !== String(nv.documentId)) {
      throw navError('stale-generation', '页面已跳转或已更换文档，快照序号随旧文档失效，请重新 page_snapshot_interactive', { k6Code: 'stale_ref', k6Reason: 'doc-changed', messageKey: 'err-identity' });
    }
  }
  // r43 B04：页内定位编号（omx-<innerN>）与元素身份（nv.token，快照随机 token）分离——
  // 契约 do 注入带身份复核载荷 + identityStrict / sensitiveHardReject 独立布尔（TRD 五参拆分；
  // 点击保留遮罩回执语义，sensitiveHardReject=false）；documentId 在场时注入定点到快照看到的
  // 那个主帧文档。B06 后 do 必带 na（cap-missing 拦旧桥），无 legacy 分支
  ref = `omx-${nv.innerN}`;
  naExternal = nv.externalRef;
  const before = url.split('#')[0];
  const suppressNav = params.onSameTab !== 'navigate';
  const clickExpect = { token: String(nv.token ?? ''), ref };
  const clickArgs = [ref, suppressNav, clickExpect, true, false];
  const clickTarget = nv.documentId ? { tabId: tab.id, documentIds: [String(nv.documentId)] } : { tabId: tab.id };
  // 护栏必须在点击前挂上，否则 onCreated 已错过；finally 里统一摘监听并处置
  const guard = guardNewTabsBlock(tab.id);
  let clicked = '';
  let note = '';
  let heldNav = null;
  let wait = null;
  let uncertain = false;
  let navChanged = false;
  let navTo = '';
  let afterUrl = url;
  let newTabs = { closed: [], extra: 0 };
  try {
    let c = null;
    try {
      const exec = chrome.scripting.executeScript({
        target: clickTarget,
        args: clickArgs,
        func: clickByRef,
      });
      const [res] = await Promise.race([
        exec,
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), PAGE_ACT_EXEC_BUDGET_MS)),
      ]);
      c = res?.result ?? null;
    } catch {
      // 注入撞上整页跳转的文档销毁窗口会永不落定（预算兜底在这里收场）——点击可能已发生，
      // 不当失败处理：标注不确定，落到下方导航检测给说明（与 LLM 侧对跳转残余的兜底同思路）
      uncertain = true;
    }
    if (!c) {
      uncertain = true;
    } else {
      // R3-07：回执统一分类（classifyReceipt 单一分类源，与 LLM 侧同一次序）——未知标志
      //（dispatch-unknown / uncertain 单标志）、缺失结果、矛盾字段（成功带 error）、形状不可信
      // 一律按未知收口；明确 ok:false 且错误属已知未分发拒绝才判确定性失败
      const cls = classifyReceipt(c);
      if (cls.verdict === 'refusal') {
        // 已知未分发拒绝（ref-stale / identity-changed / sensitive…）：确定性错误，交桥侧转述。
        // D6 出口映射「注入明确身份错误（真输入前）」行：stale_ref——r43 R2-10 起走共用转换
        // 函数 pageRefusalK6（与 LLM 侧单一映射，防两处漂移）。S02 三组口径：identity-changed →
        // elem-replaced（目标元素已被页面替换）、sensitive → blocked_by_policy / sensitive-input
        //（敏感框硬拒）、其余（ref-stale / 内核文案拒绝）保守 ref-unknown 兜底；具体原委在
        // message 原样保留
        throw navError('click-failed', cls.code, pageRefusalK6(cls.code));
      } else if (cls.verdict !== 'success') {
        // 未知标志 / 缺失结果 / 矛盾字段 / 形状不可信——按未知结果收口（回执带 dispatchState，
        // executionHold 保持、桥链不解除记录），不判确定性失败
        uncertain = true;
      } else {
        clicked = String(c.clicked || '');
        note = String(c.note || '');
        heldNav = typeof c.heldNav === 'string' && c.heldNav ? c.heldNav : null;
        afterUrl = String(c.url || url);
      }
    }
    // 等待信号：拦下的同页链接（页面没动、本轮不代读）与不确定的点击都跳过
    if (!uncertain && !heldNav && (params.waitText || params.waitSelector || params.waitMs != null)) {
      const wms = Math.min(Math.max(Number(params.waitMs) || 8000, 200), 30000);
      try {
        const exec = chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [String(params.waitText || ''), String(params.waitSelector || ''), wms, params.gone === true],
          func: waitSignal,
        });
        const [res] = await Promise.race([
          exec,
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), wms + PAGE_ACT_HEADROOM_MS)),
        ]);
        const w = res?.result;
        wait = w && typeof w === 'object' ? { ok: w.ok === true, ms: Number(w.ms) || 0, ...(w.timeout ? { timeout: true } : {}) } : null;
      } catch {
        wait = null; // 点击引发整页跳转时注入撞文档销毁窗口——下方导航检测会给说明
      }
    }
    // 同页导航检测：链接点击最常见的效果就是当前页跳走，快照序号随旧文档作废，模型必须
    // 知道状态变了。经 tabs API 读提交后的地址（含 SPA pushState），不注入、不撞文档销毁
    // 窗口；只比去 hash 的地址，页内锚点不算
    await new Promise((r) => setTimeout(r, PAGE_ACT_NAV_GRACE_MS));
    let now = '';
    try { now = String((await chrome.tabs.get(tab.id)).url || ''); } catch { /* 标签页没了 */ }
    if (now) afterUrl = now.split('#')[0];
    navChanged = !!(now && before && now.split('#')[0] !== before);
    if (navChanged) navTo = now.split('#')[0];
  } finally {
    newTabs = await guard.finish();
  }
  return {
    url: afterUrl.split('#')[0],
    before,
    clicked,
    note,
    heldNav,
    wait,
    uncertain: uncertain || undefined,
    // r43 E（D8 架构图项）：不确定回执显式带 dispatchState——「已发未观察」明示给双链，
    // executionHold 据此保持限制、桥链据此不解除记录
    ...(uncertain ? { dispatchState: 'dispatch-unknown' } : {}),
    navChanged,
    ...(navChanged ? { navTo } : {}),
    ...(naMode && naExternal != null ? { naExternal } : {}),
    newTabs,
  };
}

// r40：agent 点击的新标签页护栏（block-only，LLM 侧 guardNewTabs 的 block 分支同款）：
// 只认 openerTabId == 源标签页的新标签页，拿到真实 URL 就关（onUpdated 往往比创建事件晚，
// 创建帧里地址常常还是空的）；超上限的直接关并计数。源标签页永不触碰。finish() 等宽限
//（window.open 可能晚于点击注入返回）与处置、摘监听，回 {closed:[地址…], extra}
function guardNewTabsBlock(sourceTabId) {
  const closed = [];
  const byId = new Map();
  let extra = 0;
  const settle = (ms) => new Promise((r) => setTimeout(r, ms));
  const onCreated = (tab) => {
    if (tab.openerTabId !== sourceTabId || tab.id === sourceTabId) return;
    if (closed.length >= PAGE_ACT_NEW_TAB_MAX) {
      extra++;
      chrome.tabs.remove(tab.id).catch(() => {});
      return;
    }
    const rec = { id: tab.id, url: tab.url || '', title: tab.title || '' };
    rec.loaded = new Promise((res) => { rec.resolve = res; });
    rec.loaded.then(() => { chrome.tabs.remove(rec.id).catch(() => {}); }); // URL 一到就关
    byId.set(tab.id, rec);
    closed.push(rec);
  };
  const onUpdated = (tabId, info) => {
    const rec = byId.get(tabId);
    if (!rec) return;
    if (info.url) rec.url = info.url;
    if (info.title) rec.title = info.title;
    if (rec.resolve && info.url) {
      rec.resolve();
      rec.resolve = null;
    }
  };
  chrome.tabs.onCreated.addListener(onCreated);
  chrome.tabs.onUpdated.addListener(onUpdated);
  return {
    async finish() {
      try {
        await settle(PAGE_ACT_NEW_TAB_GRACE_MS);
        if (closed.some((t) => t.loaded)) {
          await Promise.race([Promise.all(closed.map((t) => t.loaded)), settle(1200)]);
        }
        for (const t of closed) chrome.tabs.remove(t.id).catch(() => {}); // 兜底再关一次（幂等）
        return { closed: closed.map((t) => t.url || t.title || '（地址未知）'), extra };
      } finally {
        chrome.tabs.onCreated.removeListener(onCreated);
        chrome.tabs.onUpdated.removeListener(onUpdated);
      }
    },
  };
}

// page.type meta（r41）：活动标签页定位 + 受限页校验（含地址）+ pageFacts 反查目标输入框
//（敏感输入框带遮罩标注 note，pageFacts 的取值出口本身就不回原文——PS-3 同一份规则）。
// 反查失败（序号过期 / 注入失败）不拦审批——element 置 null 或 {ok:false}，审批卡注明
// 「执行时若序号过期会失败，不会误写别的元素」；执行时同款查找会明确失败
async function pageTypeMetaForAgent(params = {}) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    // D6 出口映射「SW do no-tab」行
    throw navError('no-tab', '没有找到活动标签页', { k6Code: 'stale_ref', k6Reason: 'no-tab', messageKey: 'err-no-tab' });
  }
  const url = String(tab.url || '');
  const title = String(tab.title || '');
  if (isRestrictedPageUrl(url)) {
    throw navError('restricted-page', restrictedPageMessage(url)); // D6 非副作用协议错误行（保留原码）
  }
  const ref = String(params.ref || '');
  let element = null;
  // r43 C 包（四象限第 1 行）：refContractV1 生效（params.na 在位）→ 先经 SW 权威登记解析
  // 外部整数（失败不拦审批——卡上注明执行时同款解析会明确失败，不会误点/误写别的元素）
  let pageFactsRef = /^omx-\d+$/.test(ref) ? ref : '';
  if (params.na && params.na.taskId != null) {
    try {
      // r43 B04：探针按页内定位编号查（omx-<innerN>）；token 是元素身份，不再当编号用
      const nvMeta = await naVerifyForBridge({ ...params, tabId: tab.id });
      pageFactsRef = `omx-${nvMeta.innerN}`;
    } catch (e) {
      element = { ok: false, naError: { code: String(e?.code || 'not-delivered'), reason: String(e?.reason || 'ref-unknown'), message: String(e?.message || e) } };
      pageFactsRef = '';
    }
  }
  if (pageFactsRef) {
    try {
      const exec = chrome.scripting.executeScript({ target: { tabId: tab.id }, args: [{ ref: pageFactsRef }], func: pageFacts });
      const [res] = await Promise.race([
        exec,
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), PAGE_ACT_EXEC_BUDGET_MS)),
      ]);
      const t = res?.result?.target;
      if (t && t.kind === 'element') {
        element = t.ok
          ? {
              tag: String(t.tag || ''),
              role: String(t.role || ''),
              text: String(t.text || ''),
              aria: String(t.aria || ''),
              value: String(t.value || ''),
              ...(t.note ? { note: String(t.note) } : {}),
              href: String(t.href || ''),
              link: t.link && typeof t.link === 'object' ? t.link : null,
              disabled: t.disabled === true,
            }
          : { ok: false };
      }
    } catch { /* 反查失败不拦审批：element 保持 null，卡上注明读不到目标 */ }
  }
  return { url, title, tabId: tab.id, element };
}

// page.type do（r41）：核对 tabId 仍是活动标签（确认间隙用户切走宁可不写，与 click 同口径）+
// 受限页校验后 typeByRef 写入。只认 INPUT/TEXTAREA（页内核明确中文报错 type-failed）；
// 写入结果不确定（注入撞上跳转的文档销毁窗口）不报错——标注 uncertain，桥侧据此叮嘱模型
// 不要假定输入 / 提交已发生。submit 派发的 Enter 最常见效果就是当前页跳走 / 表单提交开新页：
// 新标签页护栏（block-only）写入前挂上（submit 开出的一律拦截关闭）；600ms 宽限后经 tabs API
// 检测导航变化（含 SPA pushState，只比去 hash 的地址）注明旧快照序号失效。等待信号在不确定
// 时跳过；超时注明不报错。回执不含写入内容原文（敏感框连非敏感回执形状都没有原文可漏）
async function pageTypeForAgent(params = {}) {
  if (params.mode === 'meta') return pageTypeMetaForAgent(params);
  // r43 C 包（K4 执行前权威判定）：与 page.click do 同款——na 在位先权威解析换 token，
  // 解析不到不注入（结构化错误交桥侧转述）。R2-06③：身份门同款全字段收严
  const na = params.na;
  const naMode = !!(na && na.taskId != null && String(na.taskId) !== '' && na.toolUseId != null && String(na.toolUseId) !== '' && na.swGen != null && String(na.swGen) !== '');
  let ref = String(params.ref || '');
  let naExternal = null; // naMode 解析到的任务内外部整数（回执带回桥侧换算文本行）——声明必须在 naMode 复核之前（复核成功即赋值）
  if (!naMode && !/^omx-\d+$/.test(ref)) {
    throw navError('bad-ref', 'ref 要用 page_snapshot_interactive 返回的序号，如 "#3"'); // D6 非副作用协议错误行（保留原码）
  }
  if (typeof params.text !== 'string' || params.text.length === 0) {
    throw navError('bad-params', '缺少要写入的文字（text 必须是非空字符串）'); // D6：保留原码
  }
  if (params.tabId == null) {
    throw navError('bad-params', '缺少目标标签页（meta 回执的 tabId 必须带回）'); // D6：保留原码
  }
  let tab;
  try {
    tab = await chrome.tabs.get(Number(params.tabId));
  } catch {
    // D6 出口映射「SW do tab-gone」行
    throw navError('tab-gone', '目标标签页已关闭或不存在', { k6Code: 'stale_ref', k6Reason: 'tab-gone', messageKey: 'err-tab-gone' });
  }
  if (tab.active !== true || !tab.windowId) {
    // D6 出口映射「SW do tab-inactive」行
    throw navError('tab-inactive', '目标标签页已不在前台（用户切走了），为免写错页放弃本次输入', { k6Code: 'stale_ref', k6Reason: 'tab-inactive', messageKey: 'err-tab-inactive' });
  }
  const url = String(tab.url || '');
  if (isRestrictedPageUrl(url)) {
    throw navError('restricted-page', restrictedPageMessage(url)); // D6 非副作用协议错误行（保留原码）
  }
  // r43 修复 B06 身份严格（PRD §四 P0-3 / 验收 10，双向拒绝扩展侧半边）：旧桥不带 na
  //（没有交付登记链）的写入一律结构化拒绝，不再降级直注页内 token——缺证据链的写入宁可
  // 不执行（敏感框零回显防线依赖登记复核）。排在页面级检查之后、权威判定之前，与点击同序
  if (!naMode) {
    throw navError('cap-missing', '缺少身份关联（Vela 桥接组件版本过旧），为防无证据执行，本次输入不执行。请更新 Vela 桥接组件后重试');
  }
  // 执行前权威判定（na.delivery.verify 同源语义）：外部整数 → SW 交付集解析 + tabId 复核，
  // 失败结构化错误不注入；成功换真实页内 token（omx-<innerN>）注入，外部整数随回执带回。
  // D6：复核拒绝发生在真输入之前（页面零接触）= 结构化明确回执——reason 是 K6 词表内的
  // 身份理由（ref-unknown / not-delivered / tab-changed——r43 R2-10⑤：跨 tab 引用拒绝
  // 也是身份理由，不再落 plain 丢 K6）→ stale_ref 映射（出口映射「注入明确身份错误」行）；
  // 其余失败码（stale-generation 等协议行）保留原码
  let nv;
  try {
    nv = await naVerifyForBridge(params);
  } catch (err) {
    const rsn = err?.reason != null ? String(err.reason) : '';
    const msg0 = String(err?.message || err);
    throw (rsn === 'ref-unknown' || rsn === 'not-delivered' || rsn === 'tab-changed')
      ? navError(String(err?.code || 'not-delivered'), msg0, { k6Code: 'stale_ref', k6Reason: rsn, messageKey: 'err-identity' })
      : navError(String(err?.code || 'not-delivered'), msg0);
  }
  // r43 B04：主帧文档身份复核（与 click do 同款）——当前主帧 ≠ 快照文档 → 确定性拒绝不写入
  if (nv.documentId) {
    const curDocId = await currentPageDocumentId(tab.id);
    if (curDocId && String(curDocId) !== String(nv.documentId)) {
      throw navError('stale-generation', '页面已跳转或已更换文档，快照序号随旧文档失效，请重新 page_snapshot_interactive', { k6Code: 'stale_ref', k6Reason: 'doc-changed', messageKey: 'err-identity' });
    }
  }
  // r43 B04：页内定位编号（omx-<innerN>）与元素身份分离；契约写入改走硬化路径——expect 身份
  // 载荷（token=快照随机元素身份）+ identityStrict=true（写前复核 / 复核二段 / 写失败回
  // ok:false 结构化回执，不按旧路径 ok:true 吞掉）+ sensitiveHardReject=false（r43 R2-05 方案 A
  // 拆分：桥路径审批后可写，敏感信号不硬拒、转脱敏注记随回执带回，展示面掩码不变）；documentId
  // 在场时注入定点到快照看到的那个主帧文档。B06 后 do 必带 na（cap-missing 拦旧桥），无 legacy 分支
  ref = `omx-${nv.innerN}`;
  naExternal = nv.externalRef;
  const before = url.split('#')[0];
  const clearFirst = params.clearFirst !== false;
  const submit = params.submit === true;
  const typeExpect = { token: String(nv.token ?? ''), ref };
  const typeArgs = [ref, params.text, clearFirst, submit, typeExpect, true, false];
  const typeTarget = nv.documentId ? { tabId: tab.id, documentIds: [String(nv.documentId)] } : { tabId: tab.id };
  // 护栏必须在写入前挂上（submit 可能开出新标签页），否则 onCreated 已错过；finally 里统一摘监听并处置
  const guard = guardNewTabsBlock(tab.id);
  let typedLen = 0;
  let note = '';
  let wait = null;
  let uncertain = false;
  let navChanged = false;
  let navTo = '';
  let afterUrl = url;
  let newTabs = { closed: [], extra: 0 };
  try {
    let c = null;
    try {
      const exec = chrome.scripting.executeScript({
        target: typeTarget,
        args: typeArgs,
        func: typeByRef,
      });
      const [res] = await Promise.race([
        exec,
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), PAGE_ACT_EXEC_BUDGET_MS)),
      ]);
      c = res?.result ?? null;
    } catch {
      // 注入撞上整页跳转的文档销毁窗口会永不落定（预算兜底在这里收场）——写入可能已发生，
      // 不当失败处理：标注不确定（与 click 同思路），落到下方导航检测给说明
      uncertain = true;
    }
    if (!c) {
      uncertain = true;
    } else {
      // R3-07：回执统一分类（classifyReceipt 单一分类源，与 LLM 侧同一次序）——未知标志
      //（dispatch-unknown / uncertain 单标志）、缺失结果、矛盾字段（成功带 error）、形状不可信
      // 一律不给成功面；明确 ok:false 且错误属已知未分发拒绝才判确定性失败
      const cls = classifyReceipt(c);
      if (cls.verdict === 'refusal') {
        // 已知未分发拒绝（ref-stale / identity-changed / sensitive / 不是输入框…）：确定性错误，
        // 交桥侧转述。D6 出口映射「注入明确身份错误（真输入前）」行：stale_ref——r43 R2-10 起走
        // 共用转换函数 pageRefusalK6（与 LLM 侧单一映射，防两处漂移）。S02 三组口径：
        // identity-changed → elem-replaced、sensitive → blocked_by_policy / sensitive-input、
        // write-failed 与「不是文本输入框」走保留原码出口（k6Code/k6Reason 空缺——重新快照
        // 解决不了写入失败 / 类型不对，不再冒充 ref-unknown），其余（ref-stale / ref 过期文案）
        // 保守 ref-unknown 兜底；具体原委在 message 原样保留。
        const code0 = cls.code;
        if (code0 === 'sensitive') {
          // r43 R2-05 方案 A 拆分后桥路径 sensitiveHardReject=false，内核不再回 sensitive——
          // 敏感写入审批后照常执行、脱敏注记随回执走。此分支保留作开关接线的兜底防线：万一
          // 未来改动让敏感硬拒重新到达桥路径，宁可按冻结出口拒绝（不回显），不悄悄放开
          throw navError('type-failed', '这是敏感输入框，不能代填', pageRefusalK6('sensitive'));
        }
        throw navError('type-failed', code0, pageRefusalK6(code0));
      } else if (cls.verdict !== 'success') {
        // 未知标志 / 缺失结果 / 矛盾字段 / 形状不可信——按未知结果收口（回执带 dispatchState，
        // executionHold 保持、桥链不解除记录），不判确定性失败
        uncertain = true;
      } else {
        typedLen = Number(c.typedLen) || 0;
        note = String(c.note || '');
        afterUrl = String(c.url || url);
      }
    }
    // 等待信号：不确定的写入跳过（页面可能已跳走，注入只会撞文档销毁窗口）
    if (!uncertain && (params.waitText || params.waitSelector || params.waitMs != null)) {
      const wms = Math.min(Math.max(Number(params.waitMs) || 8000, 200), 30000);
      try {
        const exec = chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [String(params.waitText || ''), String(params.waitSelector || ''), wms, params.gone === true],
          func: waitSignal,
        });
        const [res] = await Promise.race([
          exec,
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), wms + PAGE_ACT_HEADROOM_MS)),
        ]);
        const w = res?.result;
        wait = w && typeof w === 'object' ? { ok: w.ok === true, ms: Number(w.ms) || 0, ...(w.timeout ? { timeout: true } : {}) } : null;
      } catch {
        wait = null; // 输入引发整页跳转时注入撞文档销毁窗口——下方导航检测会给说明
      }
    }
    // 导航检测：submit 的 Enter 最常见效果就是当前页跳走，快照序号随旧文档作废，模型必须
    // 知道状态变了。经 tabs API 读提交后的地址（含 SPA pushState），不注入、不撞文档销毁
    // 窗口；只比去 hash 的地址，页内锚点不算
    await new Promise((r) => setTimeout(r, PAGE_ACT_NAV_GRACE_MS));
    let now = '';
    try { now = String((await chrome.tabs.get(tab.id)).url || ''); } catch { /* 标签页没了 */ }
    if (now) afterUrl = now.split('#')[0];
    navChanged = !!(now && before && now.split('#')[0] !== before);
    if (navChanged) navTo = now.split('#')[0];
  } finally {
    newTabs = await guard.finish();
  }
  return {
    url: afterUrl.split('#')[0],
    before,
    typedLen,
    note,
    submit: submit || undefined,
    wait,
    uncertain: uncertain || undefined,
    // r43 E（D8 架构图项）：不确定回执显式带 dispatchState——「已发未观察」明示给双链，
    // executionHold 据此保持限制、桥链据此不解除记录
    ...(uncertain ? { dispatchState: 'dispatch-unknown' } : {}),
    navChanged,
    ...(navChanged ? { navTo } : {}),
    ...(naMode && naExternal != null ? { naExternal } : {}),
    newTabs,
  };
}

// 高亮 → 本页思维导图素材库（omMindmapInbox，按页 key 聚合）。只写 storage 属路由职责，
// 不碰网络；页来源以 sender 标签页为准（页 key 不可信内容拼不出来）。条目清空即删，
// 防无限增长按 updatedAt 淘汰最久未更新的页。
async function collectMindmap(msg, tab) {
  const texts = (Array.isArray(msg?.texts) ? msg.texts : [msg?.texts])
    .map((t) => String(t || ''))
    .filter((t) => t.trim())
    .slice(0, 20);
  if (!texts.length) return { ok: false };
  const key = pageKeyOf(tab?.url || msg?.url || '');
  if (!/^https?:/i.test(key)) return { ok: false, reason: 'not-web-page' };
  const title = String(msg?.title || tab?.title || '').slice(0, 200);
  const o = await chrome.storage.local.get(DRAFT_KEY);
  const all = o[DRAFT_KEY] || {};
  const cur = all[key] || { url: key, title: '', items: [] };
  const page = msg.op === 'remove' ? removeItems(cur, texts) : addItem(cur, { texts, title, ts: Date.now() });
  if (page.items.length) all[key] = page;
  else delete all[key];
  const keys = Object.keys(all);
  if (keys.length > DRAFT_MAX_PAGES) {
    keys.sort((a, b) => (all[a].updatedAt || 0) - (all[b].updatedAt || 0));
    for (const k of keys.slice(0, keys.length - DRAFT_MAX_PAGES)) delete all[k];
  }
  await chrome.storage.local.set({ [DRAFT_KEY]: all });
  return { ok: true, count: page.items.length };
}

async function resolveQuickAction(actionId) {
  const { quickActions } = await loadSettings();
  return quickActions.find((a) => a.id === actionId)
    ?? DEFAULT_QUICK_ACTIONS.find((a) => a.id === actionId);
}

// 浮窗动作 → 后台只写 pendingTask，LLM 由浮窗自行打开的页内聊天卡执行。
// 划词工具条（from: 'sel-popup'）没有本地开卡能力：写完任务后由后台回开聊天卡。
// ask 默认「快速提问」预填输入框；面板追问带 autoSend 直接发送。
async function handleWidgetAction(msg, tab) {
  const ts = Date.now();
  if (msg.kind === 'page-summary' || msg.kind === 'translate-page' || msg.kind === 'read-series') {
    await chrome.storage.session.set({ pendingTask: { kind: msg.kind, tabId: tab?.id ?? null, ts } });
    return { ok: true };
  }
  if (msg.kind === 'ask') {
    if (msg.from === 'sel-popup' && tab) await openChatInTab(tab);
    await chrome.storage.session.set({
      pendingTask: {
        kind: 'ask',
        title: '快速提问',
        prompt: (msg.selection || '').slice(0, 8000),
        sourceUrl: tab?.url || '',
        autoSend: msg.autoSend === true,
        ts,
      },
    });
    return { ok: true };
  }
  if (msg.kind === 'mindmap') {
    // 查看本页思维导图：任务参数一次性暂存 session 再开查看页（避开 URL 长度限制）。
    // 高亮素材来自 omMindmapInbox（见 om:mindmap-collect）；生成由用户在查看页里显式点击，
    // 流式生成也在查看页跑（MV3 约束，不进 SW）。内容脚本顺带带回页面正文快照，
    // 存进素材页条目——高亮模式作 LLM 上下文，整页模式是生成原料；没有条目也建
    //（items 为空）：整页生成不需要任何高亮素材。同样按 updatedAt 淘汰防增长。
    const url = tab?.url || '';
    if (msg.pageText && /^https?:/i.test(url)) {
      const o = await chrome.storage.local.get(DRAFT_KEY);
      const all = o[DRAFT_KEY] || {};
      const key = pageKeyOf(url);
      all[key] = setPageText(all[key] || { url: key, title: String(tab?.title || msg?.title || '').slice(0, 200), items: [], updatedAt: ts },
        { text: String(msg.pageText).slice(0, PAGE_CTX_MAX), ts });
      const keys = Object.keys(all);
      if (keys.length > DRAFT_MAX_PAGES) {
        keys.sort((a, b) => (all[a].updatedAt || 0) - (all[b].updatedAt || 0));
        for (const k of keys.slice(0, keys.length - DRAFT_MAX_PAGES)) delete all[k];
      }
      await chrome.storage.local.set({ [DRAFT_KEY]: all });
    }
    const jobId = `mmjob-${ts.toString(36)}`;
    await chrome.storage.session.set({
      [`omMindmapJob:${jobId}`]: {
        view: 1,
        url,
        title: String(tab?.title || msg.title || ''),
        ts,
      },
    });
    await chrome.tabs.create({ url: chrome.runtime.getURL(`src/mindmap/mindmap.html#job=${jobId}`) });
    return { ok: true };
  }
  if (msg.kind === 'download-md') {
    return downloadMarkdown(tab);
  }
  if (msg.kind === 'quick-action') {
    const qa = await resolveQuickAction(msg.actionId);
    if (!qa) return { ok: false };
    const selection = (msg.selection || '').slice(0, 8000);
    const prompt = qa.prompt.includes('{text}') ? qa.prompt.replace('{text}', selection) : `${qa.prompt}\n\n${selection}`;
    if (msg.from === 'sel-popup' && tab) await openChatInTab(tab);
    await chrome.storage.session.set({
      pendingTask: { kind: 'quick-action', actionId: msg.actionId, title: qa.title, prompt, sourceUrl: tab?.url || '', ts },
    });
    return { ok: true };
  }
  return { ok: false };
}

// 向标签页浮窗发消息；无应答时先就地补注浮窗再试一次
//（扩展重载后旧页面浮窗上下文失效的常见场景，浮窗脚本自带失效自检重铺）。
// 返回 true 表示送达；页面不可注入（chrome:// 页等）返回 false。
async function messageWidget(tab, msg) {
  if (tab?.id == null) return false;
  try {
    await chrome.tabs.sendMessage(tab.id, msg);
    return true;
  } catch { /* 本页浮窗不可用 → 补注后重试 */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['src/content/widget.js'] });
    await chrome.tabs.sendMessage(tab.id, msg);
    return true;
  } catch { /* 页面不可注入 */ return false; }
}

// 在动作来源标签页展开页内聊天卡（Monica 式：聊天窗按标签页隔离，新标签页不出现）。
// 聊天卡与原生面板同为 sidepanel.html，pendingTask 的挂载消费与 onChanged 实时消费都能接住。
// 页面不可注入时开独立聊天页兜底。绝不开原生侧边栏：原生面板窗口级常驻、无关闭 API。
async function openChatInTab(tab) {
  if (await messageWidget(tab, { type: 'om:open-card' })) return 'card';
  await chrome.tabs.create({ url: chrome.runtime.getURL('src/chatpage/chat.html') });
  return 'tab';
}

// PDF 标签页 / PDF 链接 → 一次性任务写 storage.session，开独立聊天页按 hash 消费。
// 内建 PDF 查看器（PDFium plugin 文档）注入不了任何内容脚本，浮窗 / 页内聊天卡两路都不通；
// 聊天页里 fetch 字节 → 建知识库快照 → 跑 LLM，全在扩展页完成（流式不进 SW）。
// 返回 false 表示不是 PDF（调用方落回原有路径）
async function openPdfJob(tab, action) {
  const url = tab?.url || '';
  if (!isPdfUrl(url)) return false;
  const jobId = `pdf-${Date.now().toString(36)}`;
  await chrome.storage.session.set({
    [`omPdfJob:${jobId}`]: {
      v: 1,
      url,
      title: pdfNameFromUrl(url) || String(tab?.title || '').slice(0, 120),
      action, // 'summary' 总结 | 'translate' 翻译 | 'chat' 分析
      ts: Date.now(),
    },
  });
  await chrome.tabs.create({ url: chrome.runtime.getURL(`src/chatpage/chat.html#pdf=${jobId}`) });
  return true;
}

// ---- 网页下载为 Markdown ----
// 编排全在 SW：executeScript 注入 injected.js 的 pageToMarkdown 原样转换（自包含函数），
// 拿到 md 后交离屏文档造 Blob 落盘。SW 不能 URL.createObjectURL，data: URL 有 ~2MB 上限，
// chrome.offscreen 是官方给 blob 下载留的通道（minimum_chrome_version 116 > 109，可用）。

// 文件名：<页面标题>.md。safeFilename（browser-tools.js）同规则就地内联——那是页面模块，SW 不 import
function mdFilename(title) {
  const safe = String(title || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '').slice(0, 80).trim();
  return `${safe || 'page'}.md`;
}

// 离屏锚点点击后立即回执；落定由 SW 查 downloads 记录确认（blob URL 精确匹配），250ms × 120 ≈ 30s
async function waitDownloadDone(url) {
  for (let i = 0; i < 120; i++) {
    const list = await chrome.downloads.search({ url }).catch(() => []);
    const rec = list[0];
    if (rec && (rec.state === 'complete' || rec.state === 'interrupted')) {
      return rec.state === 'complete' ? { ok: true } : { ok: false, error: rec.error || '下载中断' };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ok: false, error: '下载超时' };
}

async function downloadViaOffscreen(content, filename) {
  // 共享租约（offscreen-lease.js，三十一轮起下载与截图任务共用一份在途计数 + 延时关闭）
  return withOffscreenLease(() =>
    Promise.race([
      (async () => {
        const res = await sendOffscreen({ type: 'om:offscreen-download', content, filename });
        if (!res?.ok) return res ?? { ok: false, error: '离屏文档无回执' };
        return waitDownloadDone(res.url);
      })(),
      new Promise((r) => setTimeout(() => r({ ok: false, error: '下载超时' }), 30000)),
    ]).catch((e) => ({ ok: false, error: e?.message || String(e) })),
  );
}

// 入口（右键菜单 / 浮窗「下载 MD」钮）都汇到这里。不可注入或空内容返回 { ok:false }：
// 菜单侧静默忽略，浮窗侧据此亮「动作失败」提示
async function downloadMarkdown(tab) {
  if (!tab?.id || !/^https?:/i.test(tab.url || '')) return { ok: false };
  let first;
  try {
    [first] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pageToMarkdown });
  } catch {
    return { ok: false }; // PDF / chrome:// 等页面注入不了：静默
  }
  const { title, md } = first?.result || {};
  if (!md || !String(md).trim()) return { ok: false };
  return downloadViaOffscreen(String(md), mdFilename(title));
}

// 工具栏图标 / Ctrl+M（_execute_action）：开关当前标签页的页内聊天卡（与浮窗胶囊同一个卡、
// 同一个会话）；PDF 页默认发起总结（注入不了浮窗）；无浮窗页面（chrome:// 新标签页等）回落
// 独立聊天页——已有的聊天页标签页切过去复用，不再每点一次开一个新标签（见 chat-tab.js）。
// 当前就在聊天页上点：聊天页自己应答 om:toggle-card（停在最近活跃会话），不落到回落路径
chrome.action.onClicked.addListener(async (tab) => {
  if (await openPdfJob(tab, 'summary')) return;
  if (!(await messageWidget(tab, { type: 'om:toggle-card' }))) await openOrFocusChatTab(tab.windowId);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === MENU_CHAT_TAB) {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/chatpage/chat.html') });
    return;
  }
  if (info.menuItemId === MENU_PDF_SUM || info.menuItemId === MENU_PDF_TRANS) {
    await openPdfJob({ url: info.linkUrl || '' }, info.menuItemId === MENU_PDF_TRANS ? 'translate' : 'summary');
    return; // 非 PDF 链接：静默忽略（菜单无法按目标过滤）
  }
  if (info.menuItemId === MENU_TRANSLATE) {
    if (await openPdfJob(tab, 'translate')) return; // PDF 页没有可注入的正文：转整份文档管线
    await openChatInTab(tab); // 先开聊天界面再写任务，界面加载后经 onChanged 消费
    await chrome.storage.session.set({
      pendingTask: { kind: 'translate-page', tabId: tab?.id ?? null, ts: Date.now() },
    });
    return;
  }
  if (info.menuItemId === MENU_READ_SERIES) {
    if (await openPdfJob(tab, 'summary')) return; // PDF 没有「下一页」可跟：连读退化为总结
    await openChatInTab(tab);
    await chrome.storage.session.set({
      pendingTask: { kind: 'read-series', tabId: tab?.id ?? null, ts: Date.now() },
    });
    return;
  }
  if (info.menuItemId === MENU_DOWNLOAD_MD) {
    await downloadMarkdown(tab); // 不可注入页面（PDF 等）静默失败，与 PDF 链接菜单同约定
    return;
  }
  if (typeof info.menuItemId === 'string' && info.menuItemId.startsWith('om-qa:')) {
    const actionId = info.menuItemId.slice(6);
    const qa = await resolveQuickAction(actionId);
    if (!qa) return;
    const selection = (info.selectionText || '').slice(0, 2000);
    const prompt = qa.prompt.includes('{text}') ? qa.prompt.replace('{text}', selection) : `${qa.prompt}\n\n${selection}`;
    await openChatInTab(tab);
    await chrome.storage.session.set({
      pendingTask: {
        kind: 'quick-action',
        actionId,
        title: qa.title,
        prompt,
        sourceUrl: tab?.url || '',
        ts: Date.now(),
      },
    });
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command === 'open-chat-tab') {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/chatpage/chat.html') });
  }
  // _execute_action（Ctrl+M）与工具栏图标同走 action.onClicked：开关本页聊天卡
});

// 整页长图编排（三十一轮）：fp.* 端口协议 / 任务注册表 / captureVisibleTab 限频队列都在
// fullpage.js；SW 本体只挂初始化，r30 既有职责（菜单 / pendingTask / 浮窗路由）不动。
// 放在文件末尾：既有监听器先注册（Node 单测按注册序取 W.on.message[0]，取的是聊天页记账）
initFullpage();
