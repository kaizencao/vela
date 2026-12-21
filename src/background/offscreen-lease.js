// 三十一轮：offscreen 文档共享租约（下载 + 整页截图任务两个租户）。
// r30 只有下载一个租户（service-worker.js 里的 offscreenBusy 计数 + 15 秒延时关文档）；
// 本轮截图拼接也常驻离屏文档，抽成独立模块统一计数：任一租户在途都不关文档、
// 新租约取消挂起的关闭、全部归零后 15 秒再关（createDocument 有冷启动开销）。

let busyCount = 0;
let closeTimer = null;

export async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: 'src/page/offscreen.html',
    reasons: ['BLOBS'],
    justification: '网页 Markdown 经 Blob 落盘下载与整页长图拼接（SW 不能 createObjectURL / 不能解码图片）',
  });
}

// createDocument 返回时离屏模块脚本可能还没挂上 onMessage（报 Receiving end does not exist）：
// 轮询重发直到送达（上限约 3s）。只对「未送达」类错误重试——「message port closed」说明已送达
// 只是没等到回执，重发可能触发第二次执行，直接抛给上层按失败处理。
export async function sendOffscreen(msg) {
  for (let i = 0; i < 12; i++) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      const text = e?.message || String(e);
      if (!/Receiving end does not exist/i.test(text)) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error('离屏文档未就绪');
}

// 在途计数 + 共享延时关闭。fn 里做真正的离屏往返（异常也算释放）。
// 回传 Promise.race 的超时由调用方自己包（下载 30s / 截图任务 90s 时限不同）
export async function withOffscreenLease(fn) {
  await ensureOffscreen();
  busyCount += 1;
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
  try {
    return await fn();
  } finally {
    busyCount -= 1;
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (busyCount <= 0) chrome.offscreen.closeDocument().catch(() => { /* 已关或不存在 */ });
    }, 15000);
  }
}

// 手动租约（截图任务生命周期横跨多次消息往返，回调式不顺手）：acquire 拿释放函数，
// release 走与 withOffscreenLease 同一套计数与延时关闭。释放函数幂等（重复调用只减一次）
export async function acquireOffscreen() {
  await ensureOffscreen();
  busyCount += 1;
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    busyCount -= 1;
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (busyCount <= 0) chrome.offscreen.closeDocument().catch(() => { /* 已关或不存在 */ });
    }, 15000);
  };
}

// 诊断 / 测试用：当前在途租约数
export function leaseBusy() {
  return busyCount;
}
