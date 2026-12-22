// 离屏文档：r30 下载中转 + 三十一轮整页长图拼接循环。
// 下载：收 SW 的 {type:'om:offscreen-download', content, filename}，造 Blob → <a download>
// 锚点点击触发下载。离屏文档是精简 API 面（没有 chrome.downloads），blob 落盘只能走锚点
// 下载流；本文档留活由 SW 按在途计数延时关闭，关闭时 blob URL 随之失效，无需 revoke。
// 整页长图：拼接循环跑在这里（MV3：SW 空闲 30 秒回收，挂不起几十秒的循环；解码位图 /
// canvas 也只有文档上下文有）。页面滚动 / 量测在 fpDriver（executeScript 逐 op 注入，经 SW
// 中转 captureVisibleTab——SW 是唯一能调它的地方且走全局限频队列）。判定规则 import
// fullpage-core.js（单一来源）；循环里只做编排与像素操作。

import {
  FP_MAX_MS, FP_MAX_FRAMES,
  overlapPx, planStep, estimateOutput, checkBudget, absRow,
  classifySticky, stickyBandPx, frameClip,
  sampleColumns, sampleDiff, overlapMatch, scaleOk,
  encodeLadder, QUALITY_LADDER, SHOT_MAX_BYTES,
} from './fullpage-core.js';

// ---- r30：网页 Markdown 下载中转（行为不变） ----

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'om:offscreen-download') return; // 不处理也不拦别人的消息
  let url = '';
  try {
    const blob = new Blob([String(msg.content ?? '')], { type: 'text/markdown;charset=utf-8' });
    url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = String(msg.filename || 'page.md');
    document.body.appendChild(a);
    a.click();
    a.remove();
    sendResponse({ ok: true, url }); // 落定由 SW 侧查 downloads 记录确认（blob URL 精确匹配）
  } catch (e) {
    if (url) URL.revokeObjectURL(url);
    sendResponse({ ok: false, error: e?.message || String(e) });
  }
});

// ---- 三十一轮：整页长图拼接循环 ----

// 单活动循环（SW 侧也只有一个任务，双保险）。
// st = { jobId, tabId, windowId, seq, cancelRequested, testHook }
let active = null;
// 最近一次循环的像素测试钩子（fp:done 发出后 active 已清空，e2e 断言仍要能读成品画布）
let lastTest = null;

// 给 SW 的 op 调用（SW 转成 executeScript 注入 / 限频采集）。失败抛 {code} 错误
async function opCall(st, op, arg) {
  st.seq += 1;
  const resp = await chrome.runtime.sendMessage({ type: 'om:fp-op', jobId: st.jobId, seq: st.seq, op, arg: arg ?? null });
  if (!resp || typeof resp !== 'object') throw Object.assign(new Error('op 无回执'), { code: 'interrupted' });
  if (resp.ok !== true) throw Object.assign(new Error(resp.code || 'interrupted'), { code: resp.code || 'interrupted' });
  return resp;
}

const isCancelled = (st) => st.cancelRequested;

function decodePng(dataUrl) {
  // dataUrl → 位图（offscreen 文档有完整 DOM / fetch，fetch+createImageBitmap 都可用）
  return fetch(dataUrl).then((r) => r.blob()).then((b) => createImageBitmap(b));
}

// r34 内滚模式：整窗位图裁到容器可视盒（CSS rect × dpr）。rect 为 null（root 模式）原样
// 返回；裁出的是 canvas，没有 .close()——调用侧的 bmp.close() 全部带 try/catch，不炸
function cropToRect(raw, rect, dpr) {
  if (!rect) return raw;
  const x = Math.max(0, Math.round(rect.x * dpr));
  const y = Math.max(0, Math.round(rect.y * dpr));
  const w = Math.min(raw.width - x, Math.max(1, Math.round(rect.w * dpr)));
  const h = Math.min(raw.height - y, Math.max(1, Math.round(rect.h * dpr)));
  if (w < 1 || h < 1) throw Object.assign(new Error('resized'), { code: 'resized' });
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  c.getContext('2d').drawImage(raw, x, y, w, h, 0, 0, w, h);
  try { raw.close(); } catch { /* ImageBitmap 才有 close；canvas 没有 */ }
  return c;
}

// 位图某横带（device 行 [y0,y1)）的灰度采样：3 列 × ≤40 行，供相邻帧重叠比对
async function sampleBand(bmp, y0, y1) {
  const h = Math.max(1, Math.round(y1 - y0));
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, y0, bmp.width, h, 0, 0, bmp.width, h);
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  const cols = sampleColumns(c.width);
  const step = Math.max(1, Math.floor(h / 40));
  const out = [];
  for (let y = 0; y < c.height; y += step) {
    for (const x of cols) {
      const i = (y * c.width + Math.max(0, Math.min(c.width - 1, x))) * 4;
      out.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    }
  }
  c.width = 0;
  c.height = 0;
  return out;
}

// 条带绘制：文档行 [R0,R1) 的帧内容按 DEST 行分块（1024 行一块）画进工作画布。
// destY0 对应文档行 R0（= covered，D(covered)），块边界同取文档绝对行 → 源行与目标行
// 都精确衔接，无洞无叠。sy 为该帧位图的设备像素/CSS 行纵比
function drawStrip(work, bmp, { R0, R1, a, sy, destY0, k }) {
  const w = work.canvas.width;
  const destY1 = absRow(k, R1);
  const chunk = 1024;
  for (let d0 = destY0; d0 < destY1; ) {
    const dEnd = Math.min(d0 + chunk, destY1);
    if (dEnd <= d0) break;
    // 目标行反推文档行（k 恒定，destY0 ↔ R0 线性）
    const t0 = R0 + (d0 - destY0) / k;
    const t1 = R0 + (dEnd - destY0) / k;
    const sy0 = Math.max(0, (t0 - a) * sy);
    const sy1 = (t1 - a) * sy;
    if (sy1 > sy0) work.ctx.drawImage(bmp, 0, sy0, bmp.width, sy1 - sy0, 0, d0, w, dEnd - d0);
    d0 = dEnd;
  }
}

function newCanvas(w, h, white) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  const ctx = c.getContext('2d');
  if (white && ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
  }
  return { canvas: c, ctx };
}

async function runLoop(st) {
  // prepare：驱动量测（滚动面 / 吸附条 / 预算判定已在 SW 侧做，拒绝码也那边回的）
  const prep = await opCall(st, 'prepare', null);
  const geom = prep.geom;
  const ov = overlapPx(geom.V);
  if (!Number.isFinite(ov)) return { ok: false, code: 'ambiguous' };
  let H = geom.H;
  const est0 = estimateOutput({ W: geom.W, H, sx: geom.dpr });
  if (est0.code) return { ok: false, code: est0.code };

  // r34 内滚主容器模式：geom.rect 是容器可视盒（CSS px，窗口视口坐标）。每帧位图是
  // 整窗截图，先裁到容器可视区再进下游——裁完的位图宽高 = 容器 clientWidth/Height × dpr，
  // sy = bmp.height / V 等公式按容器坐标基自然成立，下游（条带绘制 / 重叠比对 / 预算）
  // 一行不改。rect 每帧从 capturePre 现读（容器挪位跟着走），prepare 的只当兜底
  const innerRect0 = geom.mode === 'inner' && geom.rect
    && Number.isFinite(geom.rect.x) && Number.isFinite(geom.rect.y)
    && Number.isFinite(geom.rect.w) && geom.rect.w > 0 && Number.isFinite(geom.rect.h) && geom.rect.h > 0
    ? geom.rect : null;

  const t0 = Date.now();
  let work = newCanvas(est0.w, est0.h, true);
  let k = est0.k;
  let sx0 = null; // 首帧校准的设备像素/CSS 比横比（位图宽 / winW）
  let canvasH = est0.h;
  let covered = 0;
  let frameCount = 0;
  let prevSamples = null; // 上一帧重叠带的灰度采样
  let prevBandDocs = null; // 上一帧底部带的文档行区间 {b0, b1}（当前帧按同区间顶部采样比对）
  let prevStick = { topPx: 0, bottomPx: 0 }; // 最近一帧的吸附条量测（算下一帧步进重叠用）
  let top = 0; // 下一帧滚动位；null = 到底，进收尾复量
  let estFrames = Math.max(1, Math.ceil(H / Math.max(1, geom.V - ov)));
  let V = geom.V;

  const fail = (code) => ({ ok: false, code });

  const growCanvas = (needH) => {
    if (needH <= canvasH) return;
    const bigger = newCanvas(work.canvas.width, needH, true);
    bigger.ctx.drawImage(work.canvas, 0, 0);
    work = bigger;
    canvasH = needH;
  };

  // 采集一帧（含 capturePre/capture/capturePost 与身份复核、原位重试一次的重叠比对）。
  // 返回 { bmp, clip, stick, sy }；失败抛 {code}。bmp 由调用方 close
  const captureFrame = async (stepR, a) => {
    const pre = await opCall(st, 'capturePre', null);
    if (isCancelled(st)) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    if (pre.result.href !== stepR.result.href) throw Object.assign(new Error('switched'), { code: 'switched' });
    if (Math.abs(pre.result.a - a) > 1 || pre.result.layoutV !== stepR.result.V) {
      throw Object.assign(new Error('resized'), { code: 'resized' });
    }
    const stick = classifySticky(pre.result.stickies, geom.innerW);
    if (!stick.ok) throw Object.assign(new Error('ambiguous'), { code: 'ambiguous' });
    const cap = await opCall(st, 'capture', null);
    if (isCancelled(st)) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    const post = await opCall(st, 'capturePost', null);
    if (post.result.href !== pre.result.href) throw Object.assign(new Error('switched'), { code: 'switched' });
    if (Math.abs(post.result.a - pre.result.a) > 1 || post.result.layoutV !== pre.result.layoutV) {
      throw Object.assign(new Error('resized'), { code: 'resized' });
    }
    // r34 内滚模式：容器可视盒以 capturePre 现读为准（采集那一刻的状态）；
    // pre/post 盒子挪位超 1px = 采集期间页面在动，位图与量测对不上，按 resized 收口
    let rectC = null;
    if (innerRect0) {
      const p = pre.result.rect;
      if (!p || !(p.w > 0) || !(p.h > 0)) throw Object.assign(new Error('resized'), { code: 'resized' });
      const q = post.result.rect;
      if (!q || Math.abs(p.x - q.x) > 1 || Math.abs(p.y - q.y) > 1
        || Math.abs(p.w - q.w) > 1 || Math.abs(p.h - q.h) > 1) {
        throw Object.assign(new Error('resized'), { code: 'resized' });
      }
      rectC = p;
    }
    let bmp = await decodePng(cap.dataUrl);
    try {
      if (!scaleOk(bmp.width, stepR.result.winW, stepR.result.dpr)) {
        throw Object.assign(new Error('resized'), { code: 'resized' });
      }
      bmp = cropToRect(bmp, rectC, stepR.result.dpr);
      const sy = bmp.height / stepR.result.V;
      const clipTop = stickyBandPx(stick.topPx, frameCount - 1 < 0 ? 0 : frameCount - 1);
      const clip = frameClip({
        a, V: stepR.result.V, H, top: clipTop, bottom: stick.bottomPx, covered, k, sy,
      });
      if (!clip.ok) { console.error('[om-fp] unstable@clip', JSON.stringify({ a, V: stepR.result.V, H, top: clipTop, bottom: stick.bottomPx, covered, k, sy })); throw Object.assign(new Error('unstable'), { code: 'unstable' }); }
      // 重叠比对（第 2 帧起）：本帧顶部按上一帧底部带的同批文档行采样
      if (prevSamples && prevBandDocs) {
        const { b0, b1 } = prevBandDocs;
        // 上一帧的底部带必须还落在本帧可见区（否则两帧比的不是同一批行：页面在动）
        if (b0 < clip.L) { console.error('[om-fp] unstable@band', JSON.stringify({ b0, b1, L: clip.L, a })); throw Object.assign(new Error('unstable'), { code: 'unstable' }); }
        const cur = await sampleBand(bmp, Math.max(0, (b0 - a) * sy), Math.max(1, (b1 - a) * sy));
        if (!overlapMatch(prevSamples, cur)) {
          // 原位重试一次：内容仍在变的页面给一次机会
          frameCount += 1;
          if (frameCount > FP_MAX_FRAMES) throw Object.assign(new Error('too-tall'), { code: 'too-tall' });
          const pre2 = await opCall(st, 'capturePre', null);
          if (pre2.result.href !== pre.result.href || Math.abs(pre2.result.a - a) > 1) {
            throw Object.assign(new Error('switched'), { code: 'switched' });
          }
          const cap2 = await opCall(st, 'capture', null);
          const post2 = await opCall(st, 'capturePost', null);
          if (post2.result.href !== pre2.result.href || Math.abs(post2.result.a - pre2.result.a) > 1) {
            throw Object.assign(new Error('switched'), { code: 'switched' });
          }
          try { bmp.close(); } catch { /* 已关 */ } // ImageBitmap.close() 返回 undefined，无 Promise
          bmp = await decodePng(cap2.dataUrl);
          if (!scaleOk(bmp.width, stepR.result.winW, stepR.result.dpr)) {
            throw Object.assign(new Error('resized'), { code: 'resized' });
          }
          bmp = cropToRect(bmp, rectC, stepR.result.dpr);
          const cur2 = await sampleBand(bmp, Math.max(0, (b0 - a) * sy), Math.max(1, (b1 - a) * sy));
          if (!overlapMatch(prevSamples, cur2)) {
            const d = sampleDiff(prevSamples, cur2);
            console.error('[om-fp] unstable@match2', JSON.stringify({ diff: d, b0, b1, a, sy, n: prevSamples.length }));
            throw Object.assign(new Error('unstable'), { code: 'unstable' });
          }
        }
      }
      return { bmp, clip, stick, sy };
    } catch (e) {
      try { bmp.close(); } catch { /* 已关 */ }
      throw e;
    }
  };

  try {
    while (top != null) {
      if (isCancelled(st)) return fail('cancelled');
      if (Date.now() - t0 > FP_MAX_MS) return fail('interrupted');
      if (frameCount >= FP_MAX_FRAMES) return fail('too-tall');

      // 滚动 + 稳定（driver；同位滚动兼作复量）
      const stepR = await opCall(st, 'step', { target: top });
      if (isCancelled(st)) return fail('cancelled');
      const a = stepR.result.a;
      H = stepR.result.H;
      V = stepR.result.V;

      // 页面长高：预算复核 + 工作画布扩容（k 不变，条带对齐不受影响）
      const estN = estimateOutput({ W: stepR.result.W, H, sx: sx0 ?? geom.dpr });
      if (estN.code) return fail(estN.code);
      k = estN.k;
      growCanvas(absRow(k, H));

      let r;
      try {
        frameCount += 1;
        r = await captureFrame(stepR, a);
      } catch (e) {
        if (e?.code === 'unstable') {
          // 裁剪失败 = 页面在两帧之间动过；直接按 unstable 收口（预算内已给过重叠重试）
          return fail('unstable');
        }
        return fail(e?.code || 'interrupted');
      }

      const { bmp, clip, stick, sy } = r;
      try {
        // 画条带 [covered, R)（吸附顶带首帧在自然位置不裁，后续帧已含在 clip 里）
        drawStrip(work, bmp, { R0: covered, R1: clip.R, a, sy, destY0: clip.destY0, k });
        covered = clip.R;
        // 留下一帧比对用的底部带：文档行 [max(L, R−ov), R)，按文档行记（同批行才可比）。
        // 顶部留 4 行余量：下一帧的裁剪线 L = a′+topPx 与这里规划的 b0 理论上重合，但实际
        // 滚动位带小数（Chrome 亚像素吸附，实测 ±1~1.5 CSS 行）+ round 取整会把裁剪线推到
        // b0+1——带上第一行落进吸附条底下采到条像素，毫厘之差整单按 unstable 拒掉
        const band0 = Math.min(Math.max(clip.L, clip.R - ov) + 4, clip.R - 1);
        prevBandDocs = { b0: band0, b1: clip.R };
        prevSamples = await sampleBand(bmp, Math.max(0, (band0 - a) * sy), Math.max(1, (clip.R - a) * sy));
        prevStick = stick;
      } finally {
        try { bmp.close(); } catch { /* 已关 */ }
      }

      try {
        await chrome.runtime.sendMessage({ type: 'om:fp-progress', jobId: st.jobId, done: frameCount, total: estFrames });
      } catch { /* SW 忙：进度丢失无害 */ }

      // 下一帧滚动位；到底（本帧已覆盖文档尾）收尾。
      // 步进重叠 = 吸附条高度 + max(ov, bottom+32)：重叠带既要盖住吸附条带（否则两帧无公共
      // 可见行），还要整体落在下一帧裁剪线（L = a+topPx）之下——否则比对带采到吸附条像素，
      // 永远 mismatch（条带内容与文档行不对应）
      const bandOv = prevStick.topPx + Math.max(ov, prevStick.bottomPx + 32);
      let next = planStep(a, V, H, bandOv);
      if (next != null && a + V >= H - 1) next = null;
      top = next;

      // 到底后的落定复量：页面还在长（懒加载）就续拍，稳定即出图
      if (top == null) {
        for (let i = 0; i < 2 && !isCancelled(st); i++) {
          const re = await opCall(st, 'step', { target: Math.max(0, covered - 1) });
          if (isCancelled(st)) return fail('cancelled');
          const H2 = re.result.H;
          if (H2 > covered + 2 && Date.now() - t0 <= FP_MAX_MS && frameCount < FP_MAX_FRAMES) {
            const estG = estimateOutput({ W: re.result.W, H: H2, sx: sx0 ?? geom.dpr });
            if (estG.code) return fail(estG.code);
            H = H2;
            V = re.result.V;
            k = estG.k;
            growCanvas(absRow(k, H));
            estFrames = Math.max(estFrames, Math.ceil(H / Math.max(1, V - ov)));
            // 从上一条带尾往前退一个重叠带续拍；退的量还要盖住下一帧的吸附条带，
            // 保证 L ≤ covered 无洞、重叠带仍可见（见 core.frameClip）
            const clipTopNext = stickyBandPx(prevStick.topPx, frameCount);
            top = Math.max(0, Math.min(covered - ov - clipTopNext, Math.max(0, H - V)));
            if (top <= re.result.a - 1) top = Math.max(0, covered - 1); // 至少别原地空转
            break;
          }
        }
      }
    }
  } catch (e) {
    // 无 code 的异常（拼接 / 解码 bug）按 interrupted 收口，但留下现场日志供诊断
    console.error('[om-fp] loop fail:', e && (e.stack || e.message || String(e)), 'job=' + st.jobId);
    return fail(e?.code || 'interrupted');
  }

  // 成品：裁到实际覆盖行数（白底已铺；covered ≥ 1 恒成立——首帧必画出至少一行）
  const outH = Math.max(1, absRow(k, covered));
  const budget = checkBudget(work.canvas.width, outH);
  if (budget) return fail(budget);
  const fin = newCanvas(work.canvas.width, outH, false);
  fin.ctx.drawImage(work.canvas, 0, 0, fin.canvas.width, outH, 0, 0, fin.canvas.width, outH);

  // 像素测试钩子（CDP eval 可达 offscreen 目标；生产路径不读它）
  st.testHook = {
    dims: () => ({ w: fin.canvas.width, h: fin.canvas.height }),
    px: (x, y) => {
      const d = fin.ctx.getImageData(
        Math.max(0, Math.min(fin.canvas.width - 1, Math.round(x))),
        Math.max(0, Math.min(fin.canvas.height - 1, Math.round(y))), 1, 1,
      ).data;
      return [d[0], d[1], d[2]];
    },
  };
  lastTest = st.testHook;

  // JPEG 质量梯子（0.85 → 0.7 → 0.5），≤2MB；恰好 2MB 算过
  const enc = await encodeLadder(
    (q) => new Promise((res) => fin.canvas.toBlob((b) => res({ blob: b }), 'image/jpeg', q)),
    QUALITY_LADDER,
    SHOT_MAX_BYTES,
  );
  if (!enc || !enc.blob) return fail('too-big');
  const dataUrl = await new Promise((res) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result || ''));
    fr.onerror = () => res('');
    fr.readAsDataURL(enc.blob);
  });
  if (!dataUrl.startsWith('data:image/jpeg;base64,')) return fail('too-big');
  return { ok: true, dataUrl, w: fin.canvas.width, h: outH, frames: frameCount };
}

async function startLoop(msg) {
  if (active) return { ok: false, code: 'busy' };
  const st = {
    jobId: String(msg.jobId || ''),
    tabId: msg.tabId,
    windowId: msg.windowId,
    seq: 0,
    cancelRequested: false,
    testHook: null,
  };
  active = st;
  (async () => {
    let result;
    try {
      result = await runLoop(st);
    } catch (e) {
      result = { ok: false, code: e?.code || 'interrupted' };
    }
    // 还原兜底（成功路径驱动已 restore：再调一次幂等；失败路径靠这里还原页面）
    try { await opCall(st, 'restore', null); } catch { /* 文档已换 / 任务已删：无状态可还原 */ }
    if (active === st) active = null;
    try {
      await chrome.runtime.sendMessage({ type: 'om:fp-ready', jobId: st.jobId, ...result });
    } catch { /* SW 重启中：新 SW 的 fp-sweep 兜底不了已丢的成品，按中断收口 */ }
  })();
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'om:fp-start') {
    startLoop(msg).then(sendResponse).catch(() => sendResponse({ ok: false, code: 'busy' }));
    return true;
  }
  if (msg?.type === 'om:fp-op') {
    // 纯转发给 SW（校验 / 注入 / 限频都在那边）
    chrome.runtime.sendMessage({ type: 'om:fp-op', jobId: msg.jobId, seq: msg.seq, op: msg.op, arg: msg.arg ?? null })
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, code: 'interrupted' }));
    return true;
  }
  if (msg?.type === 'om:fp-cancel') {
    if (active && active.jobId === String(msg.jobId || '')) active.cancelRequested = true;
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === 'om:fp-sweep') {
    // SW 重启恢复：旧循环的 op 会拿到 unknown-job，这里主动中止，别等下一个 op
    if (active) active.cancelRequested = true;
    sendResponse({ ok: true });
    return;
  }
});

// 测试钩子入口（CDP 在 offscreen 目标上 eval `window.__omFpTest()` 拿当前/最近任务的像素读取器）
self.__omFpTest = () => (active && active.testHook ? active.testHook : lastTest);
