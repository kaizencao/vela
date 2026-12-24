// 三十一轮「整页滚动截图长图」SW 侧编排：fp.* 端口协议（UI ↔ SW）、om:fp-* 消息中转
//（离屏拼接循环 ↔ 页面驱动）、captureVisibleTab 全局限频队列（2 次/秒 → 间隔 ≥550ms）、
// 任务注册表与事件取消（切页 / 失焦 / 关标签 / 导航）。
// MV3 约束：这里只做路由与调度，不解码图片、不拼接——拼接循环在 offscreen 文档
//（src/page/offscreen.js），页面滚动与量测在 fpDriver（src/content/fullpage-agent.js，
// executeScript 逐 op 注入）。

import { fpDriver } from '../content/fullpage-agent.js';
import {
  FP_CAPTURE_INTERVAL_MS, FP_MAX_MS, FP_MAX_FRAME_PNG_CHARS,
  framePngOk, estimateOutput, pickSurface, classifySticky,
} from '../page/fullpage-core.js';
import { isPdfUrl } from '../page/pdf-doc.js';
import { sendOffscreen, acquireOffscreen } from './offscreen-lease.js';

const PORT_NAME = 'om-fp';
const EXT_URL = `chrome-extension://${chrome.runtime.id}/`;

// ---- captureVisibleTab 全局限频队列 ----

// 测试缝（设计书 §5）：captureImpl 可被 CDP 注入的桩替换（真页像素冒烟不替换）。
// 只暴露函数句柄，无生产消息入口
let captureImpl = (windowId, opts, cb) => chrome.tabs.captureVisibleTab(windowId, opts, cb);

export function __setCaptureImplForTest(fn) {
  const orig = captureImpl;
  captureImpl = fn;
  return () => { captureImpl = orig; };
}
// CDP 只能摸 globalThis（模块作用域摸不到）：同名挂一份测试句柄，生产行为零变化。
// 用 globalThis 不用 self——本模块会被 Node 单测经 service-worker.js 链式 import，worker 里的
// self 在 Node 不存在（test-chat-tab-unit 实报 ReferenceError）
globalThis.__omFpTestSetCapture = __setCaptureImplForTest;
// 诊断句柄：当前任务注册表快照（e2e 查残留任务用）
globalThis.__omFpJobs = () => [...jobs.values()].map((j) => ({ id: j.jobId, tabId: j.tabId, lastSeq: j.lastSeq, cancelled: j.cancelled, cancelAt: j.cancelAt, cancelSrc: j.cancelSrc, finished: j.finished }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let captureChain = Promise.resolve();
let lastCaptureAt = 0;

const rawCapture = (windowId) => new Promise((res, rej) => {
  captureImpl(windowId, { format: 'png' }, (dataUrl) => {
    const err = chrome.runtime.lastError;
    if (err) rej(new Error(err.message || 'captureVisibleTab 失败'));
    else res(dataUrl);
  });
});

// 相邻两次采集 ≥550ms；配额错误（限 2 次/秒）退避 1 秒后重试一次。
// 空闲时零延迟（r30 单屏截图共用本队列：排队为空时直接执行，回执形态不变）
// expect（可选，r37 capture_viewport 用）：{ tabId }——代次复核。出队后、采集返回后各核对一次
// 活动标签（captureVisibleTab 截的是「当时的活动标签」，校验和抓取没有原子性，两头都要查）；
// 限频重试同样两头核对。不一致抛 code='capture-stale'，不返回图。不带 expect 的既有调用
//（长图 / 高亮像素终验 / r30 单屏截图按钮 / r35 agent 读页）行为零变化
async function checkActiveTab(wid, expectTabId) {
  const rows = await chrome.tabs.query({ active: true, windowId: wid });
  const act = Array.isArray(rows) ? rows[0] : null;
  if (!act || act.id !== expectTabId) {
    throw Object.assign(new Error('活动标签已切换，截图作废'), { code: 'capture-stale' });
  }
}

export function queuedCapture(windowId, expect = null) {
  const wid = Number(windowId);
  const expectTabId = expect && Number.isInteger(expect.tabId) ? expect.tabId : null;
  const guard = () => (expectTabId == null ? Promise.resolve() : checkActiveTab(wid, expectTabId));
  const run = captureChain.then(async () => {
    const wait = FP_CAPTURE_INTERVAL_MS - (Date.now() - lastCaptureAt);
    if (wait > 0) await sleep(wait);
    try {
      await guard(); // 出队后、采集前
      const dataUrl = await rawCapture(wid);
      await guard(); // 返回前：校验和抓取没有原子保证
      lastCaptureAt = Date.now();
      return dataUrl;
    } catch (e) {
      if (e?.code === 'capture-stale') throw e; // 作废不重试：限频退避也救不回错误的画面
      lastCaptureAt = Date.now();
      if (!/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(String(e?.message))) throw e;
      await sleep(1000); // 配额退避后复核重试一次（画面一致性由拼接侧重叠比对兜底）
      await guard(); // 限频重试同样两头核对
      const dataUrl = await rawCapture(wid);
      await guard();
      lastCaptureAt = Date.now();
      return dataUrl;
    }
  });
  captureChain = run.catch(() => {});
  return run;
}

// ---- 任务注册表 ----

// 单活动任务（captureVisibleTab 截的是窗口活动标签，全局同时只允许一个长图任务）。
// jobId → { jobId, tabId, windowId, tabUrl, docId, port, chain, lastSeq, cancelled,
//           finished, sticky, release, watch }
const jobs = new Map();

function jobPortPost(job, msg) {
  try { job.port.postMessage(msg); } catch { /* 端口已断：任务由超时/事件收尾 */ }
}

function finishJob(job, payload) {
  if (job.finished) return;
  job.finished = true;
  if (job.watch) { clearTimeout(job.watch); job.watch = null; }
  jobs.delete(job.jobId);
  try { job.release && job.release(); } catch { /* 尽力 */ }
  jobPortPost(job, { type: 'fp:done', jobId: job.jobId, ...payload });
}

// 取消：通知离屏中止（它负责调 restore 再回 ready）；3 秒没等到 ready 由 SW 兜底还原收尾
function cancelJob(job, code, src) {
  if (job.finished || job.cancelled) return;
  job.cancelled = code;
  job.cancelAt = Date.now(); // 诊断：取消时刻与来源（e2e 时序核对用）
  job.cancelSrc = src || '';
  sendOffscreen({ type: 'om:fp-cancel', jobId: job.jobId }).catch(() => {});
  setTimeout(() => {
    if (job.finished) return;
    driverCall(job, 'restore', null, { pin: false }).catch(() => {});
    finishJob(job, { ok: false, code });
  }, 3000);
}

// ---- 目标解析 ----

// 三宿主来源 → 要截的标签页：
//   页内聊天卡（sender.frameId > 0）→ 宿主标签页；
//   独立聊天页 / 设置页等扩展页标签（frameId === 0）→ 所在窗口的活动标签（活动标签就是
//     本页 → chat-front 拒绝：正看着聊天页没有「目标网页」可截）；
//   原生侧边栏（无 sender.tab）→ UI 经 chrome.windows.getCurrent() 传 windowId。
// sender 校验：只认本扩展自己的页面（内容脚本 / 页面脚本的 sender.url 是网页地址，拒）
async function resolveTarget(msg, sender) {
  if (sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(EXT_URL)) {
    return { code: 'restricted' };
  }
  let tab = null;
  if (sender.tab && sender.frameId > 0) {
    tab = sender.tab;
  } else if (sender.tab) {
    const [act] = await chrome.tabs.query({ active: true, windowId: sender.tab.windowId }).catch(() => [null]);
    if (!act?.id || act.id === sender.tab.id) return { code: 'chat-front' };
    tab = act;
  } else {
    const wid = Number(msg?.windowId);
    if (!Number.isFinite(wid)) return { code: 'restricted' };
    const [act] = await chrome.tabs.query({ active: true, windowId: wid }).catch(() => [null]);
    if (!act?.id) return { code: 'restricted' };
    tab = act;
  }
  if (!tab?.id) return { code: 'restricted' };
  // captureVisibleTab 截的是「所在窗口的活动标签」：目标必须是活动标签，否则截到别的页
  const [act] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => [null]);
  if (act?.id !== tab.id) return { code: 'chat-front' };
  return { tab };
}

// ---- 页面驱动注入 ----

function classifyExecError(job) {
  // prepare 注入失败：file:// 且用户没开文件访问权 → file；其余（chrome:// / PDF / web store）→ restricted。
  // 后续 op 注入失败 = 文档已换（导航 / 刷新）→ switched
  if (!job.docId && /^file:/i.test(job.tabUrl || '')) return 'file';
  return job.docId ? 'switched' : 'restricted';
}

async function driverCall(job, op, arg, { pin = true } = {}) {
  const target = pin && job.docId ? { tabId: job.tabId, documentIds: [job.docId] } : { tabId: job.tabId };
  try {
    const results = await chrome.scripting.executeScript({
      target,
      func: fpDriver,
      args: [op, arg == null ? null : arg],
      world: 'ISOLATED',
    });
    const r = results && results[0];
    if (!r) return { ok: false, code: classifyExecError(job) };
    return { ok: true, result: r.result, documentId: r.documentId };
  } catch {
    return { ok: false, code: classifyExecError(job) };
  }
}

// ---- 离屏 sender 校验 ----

function isOffscreenSender(sender) {
  return !sender.tab && String(sender.url || '').startsWith(`${EXT_URL}src/page/offscreen.html`);
}

// ---- fp:start（端口） ----

async function startJob(jobId, msg, port, sender) {
  const t = await resolveTarget(msg, sender);
  if (t.code) {
    port.postMessage({ type: 'fp:done', jobId, ok: false, code: t.code });
    return;
  }
  const tab = t.tab;
  // 地址可见时的预检（chrome:// 等地址不可见，交给注入结果统一收口）
  const tabUrl = String(tab.url || '');
  if (tabUrl) {
    if (isPdfUrl(tabUrl)) {
      port.postMessage({ type: 'fp:done', jobId, ok: false, code: 'pdf' });
      return;
    }
    if (!/^(https?|file):/i.test(tabUrl)) {
      port.postMessage({ type: 'fp:done', jobId, ok: false, code: 'restricted' });
      return;
    }
  }
  if (jobs.size > 0) {
    port.postMessage({ type: 'fp:done', jobId, ok: false, code: 'busy' });
    return;
  }
  const release = await acquireOffscreen();
  const job = {
    jobId: String(jobId).slice(0, 64),
    tabId: tab.id,
    windowId: tab.windowId,
    tabUrl,
    docId: null,
    port,
    chain: Promise.resolve(),
    lastSeq: 0,
    cancelled: null,
    finished: false,
    sticky: { topPx: 0, bottomPx: 0 },
    release,
    watch: null,
  };
  jobs.set(job.jobId, job);
  // 总时限（拼接侧 90s 预算 + 5s 收尾宽限）；到点强制取消 + 兜底还原
  job.watch = setTimeout(() => {
    if (!job.finished) { cancelJob(job, 'interrupted'); }
  }, FP_MAX_MS + 5000);
  port.postMessage({ type: 'fp:accepted', jobId: job.jobId });
  try {
    await sendOffscreen({ type: 'om:fp-start', jobId: job.jobId, tabId: job.tabId, windowId: job.windowId });
  } catch {
    await driverCall(job, 'restore', null, { pin: false }).catch(() => {});
    finishJob(job, { ok: false, code: 'interrupted' });
  }
}

// ---- 初始化 ----

export function initFullpage() {
  // 桩容错：Node 单测（test-chat-tab-unit 经 service-worker.js 链式 import 到本模块）的 chrome
  // 桩只覆盖它自己要测的路由命名空间，没有 onConnect / tabs.onActivated / windows / getContexts
  // 这些——缺命名空间就跳过注册（生产 SW 全都有），初始化保住、测试链不断
  const on = (ev, fn) => { try { ev.addListener(fn); } catch { /* 桩缺命名空间 */ } };
  on(chrome.runtime.onConnect, (port) => {
    if (port.name !== PORT_NAME) return;
    const sender = port.sender; // onConnect 只传 port；发起方信息在 port.sender 上
    let bound = null;
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'fp:start') {
        const jobId = String(msg.jobId || '').slice(0, 64);
        if (!/^[a-z0-9-]{6,64}$/i.test(jobId)) {
          port.postMessage({ type: 'fp:done', jobId, ok: false, code: 'restricted' });
          return;
        }
        startJob(jobId, msg, port, sender).catch(() => {
          try { port.postMessage({ type: 'fp:done', jobId, ok: false, code: 'interrupted' }); } catch { /* 端口已断 */ }
        });
        return;
      }
      if (msg?.type === 'fp:cancel') {
        const job = jobs.get(String(msg.jobId || ''));
        if (job && !bound) bound = job;
        if (job) cancelJob(job, 'cancelled');
        return;
      }
    });
    port.onDisconnect.addListener(() => {
      if (bound) cancelJob(bound, 'interrupted');
    });
  });

  // 离屏拼接循环的 op 中转（prepare / step / capturePre / capturePost / capture / restore）
  on(chrome.runtime.onMessage, (msg, sender, sendResponse) => {
    if (msg?.type === 'om:fp-op') {
      handleOp(msg, sender)
        .then(sendResponse)
        .catch(() => sendResponse({ ok: false, code: 'interrupted' }));
      return true; // 异步 sendResponse
    }
    if (msg?.type === 'om:fp-progress') {
      if (isOffscreenSender(sender)) {
        const job = jobs.get(String(msg.jobId || ''));
        if (job) jobPortPost(job, { type: 'fp:progress', jobId: job.jobId, done: Number(msg.done) || 0, total: Number(msg.total) || 0 });
      }
      return;
    }
    if (msg?.type === 'om:fp-ready') {
      if (!isOffscreenSender(sender)) return;
      const job = jobs.get(String(msg.jobId || ''));
      if (!job) return;
      const dataUrl = msg.ok ? String(msg.dataUrl || '') : '';
      if (msg.ok && (!dataUrl.startsWith('data:image/jpeg;base64,') || dataUrl.length > FP_MAX_FRAME_PNG_CHARS)) {
        finishJob(job, { ok: false, code: 'too-big' });
        return;
      }
      // 离屏对「为什么取消」不知情（op 被拒就统一报 cancelled）——SW 记着真正的取消原因
      //（切页 / 失焦 / 导航 → switched 等），据此修正 toast 文案；用户主动取消本来就是 cancelled
      let failCode = String(msg.code || 'interrupted');
      if (failCode === 'cancelled' && job.cancelled && job.cancelled !== 'cancelled') failCode = job.cancelled;
      finishJob(job, msg.ok
        ? { ok: true, dataUrl, w: Number(msg.w) || 0, h: Number(msg.h) || 0, frames: Number(msg.frames) || 0 }
        : { ok: false, code: failCode });
      return;
    }
  });

  // 切页 / 导航 / 关标签 / 失焦 → 取消（页面还原由离屏中止路径做，兜底在 cancelJob）
  on(chrome.tabs.onActivated, ({ tabId, windowId }) => {
    for (const job of jobs.values()) {
      if (tabId !== job.tabId && windowId === job.windowId) cancelJob(job, 'switched', 'onActivated');
    }
  });
  on(chrome.tabs.onRemoved, (tabId) => {
    for (const job of jobs.values()) {
      if (tabId === job.tabId) cancelJob(job, 'switched', 'onRemoved');
    }
  });
  on(chrome.tabs.onUpdated, (tabId, info) => {
    if (info.status !== 'loading') return;
    for (const job of jobs.values()) {
      if (tabId === job.tabId) cancelJob(job, 'switched', 'onUpdated'); // 导航 / 刷新：文档即将换掉
    }
  });
  on(chrome.windows?.onFocusChanged, (windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    for (const job of jobs.values()) {
      if (windowId !== job.windowId) cancelJob(job, 'switched', 'onFocusChanged'); // 失焦到别的窗口
    }
  });

  // SW 重启恢复：注册表已空，通知离屏把可能还在跑的旧循环中止还原（下载不受影响）。
  // 不在这里等离屏就绪（冷启动没有离屏文档时不该白等 3 秒）
  try {
    chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
      .then((ctxs) => {
        if (ctxs.length) chrome.runtime.sendMessage({ type: 'om:fp-sweep' }).catch(() => {});
      })
      .catch(() => {});
  } catch { /* 桩缺 getContexts */ }
}

async function handleOp(msg, sender) {
  if (!isOffscreenSender(sender)) return { ok: false, code: 'forbidden' };
  const job = jobs.get(String(msg.jobId || ''));
  if (!job) return { ok: false, code: 'interrupted' };
  const seq = Number(msg.seq);
  if (!Number.isFinite(seq) || seq <= job.lastSeq) return { ok: false, code: 'stale' };
  job.lastSeq = seq;
  // 串行化：同一标签页的注入与采集不并发
  const run = job.chain.then(() => dispatchOp(job, msg));
  job.chain = run.catch(() => {});
  return run;
}

async function dispatchOp(job, msg) {
  // 已取消的任务拒掉一切新工作，但 restore 放行——它是取消路径的页面还原本身
  //（离屏循环中止后的收尾 restore 若也被拒，驱动状态就没人清了：残样式 / 残监听 / 残 token
  // 卡到 12 秒 touchTimer 才自愈，期间重试任务 prepare 吃 busy）
  if (job.cancelled && msg.op !== 'restore') return { ok: false, code: 'cancelled' };
  if (msg.op === 'capture') {
    try {
      const dataUrl = await queuedCapture(job.windowId);
      if (!framePngOk(dataUrl)) return { ok: false, code: 'too-big' }; // 巨帧护栏（16MiB ASCII）
      return { ok: true, dataUrl };
    } catch (e) {
      const text = String(e?.message || e);
      if (/was not found|tab/i.test(text)) return { ok: false, code: 'switched' };
      return { ok: false, code: 'interrupted' };
    }
  }
  // r36 任务四：隐藏清单转传——capturePre 的 arg 换成带 hide，驱动按标记整帧隐藏
  const opArg = msg.op === 'capturePre' && Array.isArray(job.stickyHide) && job.stickyHide.length
    ? { hide: job.stickyHide }
    : msg.arg;
  const r = await driverCall(job, msg.op, opArg, { pin: msg.op !== 'prepare' });
  if (!r.ok) return { ok: false, code: r.code };
  const res = r.result;
  if (!res || typeof res !== 'object' || res.ok !== true) {
    // 驱动层拒绝：busy（页面里已有残驱动态）按 interrupted 收口，cancelled 原样透传
    if (res?.code === 'cancelled') return { ok: false, code: 'cancelled', why: res.why };
    if (res?.code === 'expired') return { ok: false, code: 'interrupted' };
    if (res?.code === 'gone') return { ok: false, code: 'interrupted' };
    if (res?.code === 'busy') return { ok: false, code: 'interrupted' };
    return { ok: false, code: 'ambiguous' };
  }
  if (msg.op === 'prepare') {
    job.docId = r.documentId || job.docId;
    const geom0 = res.geom || {};
    // 判定全走 core（单一来源）；拒绝时先还原页面再回码
    const surf = pickSurface({
      scrollW: geom0.scrollW, docW: geom0.W, docH: geom0.H, docV: geom0.V,
      innerW: geom0.innerW, innerH: geom0.innerH, inners: res.inners,
    });
    // r34：主滚动面是内滚容器 → 向驱动要 base op 换到容器坐标基（几何 / 吸附条 /
    // 之后每帧的滚动量测都以容器为准）；失败按 ambiguous 收口
    let geom = geom0;
    let stickies = res.stickies;
    if (surf.ok && surf.mode === 'inner') {
      const b = await driverCall(job, 'base', { idx: surf.idx });
      const bres = b.ok ? b.result : null;
      if (!bres || bres.ok !== true || !bres.geom) {
        await driverCall(job, 'restore', null, { pin: false });
        return { ok: false, code: 'ambiguous' };
      }
      geom = bres.geom;
      stickies = bres.stickies;
    }
    const stick = surf.ok ? classifySticky(stickies, geom.innerW) : surf;
    // r36 任务四：带标记的 ambiguous 改隐藏口径——清单转存任务，capturePre 经驱动整帧
    // 隐藏吸附元素（隐藏模式下无裁剪带，topPx/bottomPx 归零）；量测失败 / 没标记照旧拒绝
    const stickyHide = surf.ok && !stick.ok && Array.isArray(stick.hide) && stick.hide.length ? stick.hide : null;
    const proceedSticky = surf.ok && (stick.ok || stickyHide != null);
    const est = proceedSticky ? estimateOutput({ W: geom.W, H: geom.H, sx: geom.dpr }) : { code: surf.code || stick.code };
    if (!proceedSticky || est.code) {
      await driverCall(job, 'restore', null, { pin: false });
      const code = !surf.ok ? surf.code : (!stick.ok && stickyHide == null ? stick.code : est.code);
      return { ok: false, code: code || 'ambiguous' };
    }
    job.sticky = { topPx: stick.ok ? stick.topPx : 0, bottomPx: stick.ok ? stick.bottomPx : 0 };
    job.stickyHide = stickyHide;
    return { ok: true, geom, sticky: job.sticky };
  }
  if (msg.op === 'restore') {
    // restore 成功即驱动状态清掉了；任务收尾由离屏的 om:fp-ready 走
    return { ok: true };
  }
  return { ok: true, result: res };
}
