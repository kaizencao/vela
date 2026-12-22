// 三十一轮「整页滚动截图长图」核心纯函数（window 滚动面模式；r32 才做内滚动容器 /
// 虚拟列表，本轮一律按 ambiguous 拒绝）。风格对齐 r30 screenshot-qa.js：零依赖、不碰
// DOM / chrome（涉及 canvas 的编码器把 encodeOne 作为参数注入，Node 可直接 import 单测）。
// 钉值来源：设计书 §2 预算表与 §5 边界表（vela-round31-fullpage-design.md）。

import { SHOT_MAX_WIDTH, SHOT_MAX_BYTES, QUALITY_LADDER } from '../ui/screenshot-qa.js';

// ---- 预算钉值（设计书 §2）----

// 输出长图最多 20,000 行；超过按 too-tall 拒绝（验收线 2：不裁尾、不拆多张）
export const FP_MAX_OUT_ROWS = 20000;
// 输出总像素 25.6MP；超过按 too-big 拒绝
export const FP_MAX_OUT_PIXELS = 25.6e6;
// 全程最多 60 帧（含重试帧）；超过按 too-tall 拒绝（帧数预算先于行数预算触发时同文案）
export const FP_MAX_FRAMES = 60;
// 全程 90 秒预算；超时按 interrupted 拒绝
export const FP_MAX_MS = 90000;
// 单帧 PNG dataUrl 的 ASCII 长度上限 16MiB（超限帧丢弃按 too-big 处理，防巨帧撑爆消息通道）
export const FP_MAX_FRAME_PNG_CHARS = 16 * 1024 * 1024;
// captureVisibleTab 限频 2 次/秒 → 相邻两次采集至少间隔 550ms
export const FP_CAPTURE_INTERVAL_MS = 550;
// 帧间重叠：视口高的 15%，夹取 [64, 192] CSS px
export const FP_OVERLAP = { ratio: 0.15, min: 64, max: 192 };
// 拼接工作集预算 256MiB（最终画布 ×2 + 条带画布 + 单帧位图的粗估）
export const FP_MAX_WORKING_BYTES = 256 * 1024 * 1024;
// 稳定判定：连续 2 个 rAF、两次采样误差 ≤1 CSS px、DOM 变更静默 ≥150ms、视口内无待载图
export const FP_SETTLE = { rafs: 2, tolPx: 1, quietMs: 150, budgetMs: 2000, rounds: 2 };
// 内滚动容器判定：overflow-y auto/scroll、可滚 >2px、占视口面积 ≥35%（r34 起为主容器
// 资格线，不再一刀切拒绝）
export const FP_INNER_MIN_AREA = 0.35;
// 嵌套可滚区检测下限（r34）：主容器内实际可滚的后代占视口面积 ≥4% 才算「嵌套多滚」，
// 更小的次滚区（代码块 / 小面板）不当嵌套看——行为与 r31 的放行口径一致
export const FP_INNER_NEST_MIN_AREA = 0.04;
// 可裁剪吸附条判定：贴顶/贴底、宽 ≥60% 视口、高 ≤200px；其余吸附元素按 ambiguous 拒绝
export const FP_STICKY = { wRatio: 0.6, maxPx: 200 };
// 重叠区比对：灰度采样平均绝对差 ≤12 视为画面未变（超过先原位重试一次，再失败按 unstable）
export const FP_OVERLAP_TOL = 12;
// 采集缩放校验：位图宽/CSS 视口宽 与 DPR 的偏差超过 0.02 视为页面被缩放（resized）
export const FP_SCALE_TOL = 0.02;
// JPEG 编码梯子沿用 r30 钉值（0.85 → 0.7 → 0.5），最终 JPEG ≤2MB
export { SHOT_MAX_WIDTH, SHOT_MAX_BYTES, QUALITY_LADDER };

// ---- 几何与预算 ----

// 输出宽度：w = min(1280, round(W × sx))，W 为文档 CSS 宽（clientWidth，不含滚动条），
// sx 为设备像素/CSS 像素横向比（位图宽 ÷ CSS 视口宽）。入参不合法返回 null
export function outWidth(docW, sx) {
  const W = Number(docW);
  const s = Number(sx);
  if (!Number.isFinite(W) || !Number.isFinite(s) || W <= 0 || s <= 0) return null;
  return Math.max(1, Math.min(SHOT_MAX_WIDTH, Math.round(W * s)));
}

// 输出行比例 k = w / W（输出像素 / 文档 CSS 行）
export function rowScale(docW, w) {
  const W = Number(docW);
  const ww = Number(w);
  if (!Number.isFinite(W) || !Number.isFinite(ww) || W <= 0 || ww <= 0) return null;
  return ww / W;
}

// 绝对行边界 D(t) = round(k × t)：条带边界一律落在文档绝对行上取整，避免逐帧累加漂移
export function absRow(k, t) {
  const kk = Number(k);
  const tt = Number(t);
  if (!Number.isFinite(kk) || !Number.isFinite(tt) || kk <= 0 || tt < 0) return NaN;
  return Math.round(kk * tt);
}

// 条带输出高度 = D(t1) − D(t0)：相邻条带共享边界值，拼接天然连续无洞无缝
export function destSpan(k, t0, t1) {
  const d0 = absRow(k, t0);
  const d1 = absRow(k, t1);
  if (!Number.isFinite(d0) || !Number.isFinite(d1) || d1 < d0) return NaN;
  return d1 - d0;
}

// 预算检查：返回 null（通过）或 'too-tall' / 'too-big'。行数先查（20,001 行样例的拒绝文案
// 必须是「页面过长」而不是「长图太大」）
export function checkBudget(w, h) {
  const ww = Number(w);
  const hh = Number(h);
  if (!Number.isFinite(ww) || !Number.isFinite(hh) || ww <= 0 || hh <= 0) return 'too-big';
  if (hh > FP_MAX_OUT_ROWS) return 'too-tall';
  if (ww * hh > FP_MAX_OUT_PIXELS) return 'too-big';
  return null;
}

// 采集前估算：按给定 sx（prepare 阶段还没有位图时传 dpr 近似）估输出尺寸并查预算。
// 返回 { w, h, k } 或 { code: 'too-tall'|'too-big' }
export function estimateOutput({ W, H, sx }) {
  const w = outWidth(W, sx);
  if (w == null) return { code: 'too-big' };
  const hEst = absRow(w / W, Number(H) || 0);
  if (!Number.isFinite(hEst)) return { code: 'too-big' };
  const h = Math.max(1, hEst);
  const code = checkBudget(w, h);
  if (code) return { code };
  return { w, h, k: w / W };
}

// 帧间重叠 px：夹取 [64, 192]
export function overlapPx(V) {
  const v = Number(V);
  if (!Number.isFinite(v) || v <= 0) return NaN;
  return Math.min(FP_OVERLAP.max, Math.max(FP_OVERLAP.min, Math.round(v * FP_OVERLAP.ratio)));
}

// 下一屏滚动目标：top + (V − ov)，夹到文档底部（H − V）。无进展（≤当前 top）返回 null
// （调用方收尾）。设计书算例核对：W=1600 sx=2 V=800 H=1900 ov=120 → 0, 680, 1100
export function planStep(top, V, H, ov) {
  const t = Number(top);
  const v = Number(V);
  const h = Number(H);
  const o = Number(ov);
  if (![t, v, h, o].every(Number.isFinite) || v <= 0 || h <= 0 || o < 0) return null;
  const maxTop = Math.max(0, h - v);
  let target = t + (v - o);
  if (target <= t) target = maxTop; // 视口太小推不出进展：直接跳到底
  target = Math.min(target, maxTop);
  if (target <= t) return null;
  return target;
}

// 工作集粗估（字节）：最终画布两份（绘制 + 编码副本）+ 一条 1024 行条带 + 一帧位图。
// 超过 256MiB 按 too-big 拒绝
export function estimateWorkingSet({ w, h, bmpW, bmpH }) {
  const W4 = (x, y) => (Number.isFinite(x) && Number.isFinite(y) && x > 0 && y > 0 ? x * y * 4 : Infinity);
  const total = W4(w, h) * 2 + W4(w, Math.min(1024, h)) + W4(bmpW, bmpH);
  return total;
}

// ---- 吸附元素与滚动面判定（driver 采集事实，这里纯判定）----

// 吸附条分类：list 为 driver 量得的吸附元素 [{mode:'top'|'bottom', w, h, tag?}]（已滤掉
// 不可见 / 零尺寸的；tag 是驱动的 data-om-fp-sticky 标记序号，r36 任务四起带）。宽 ≥60%
// 视口、高 ≤200px 的贴顶/贴底条可裁剪（帧内裁掉）。r36 任务四：判不动的条目不再一律
// 拒绝——全部条目都带标记时改给隐藏清单（capturePre 整帧隐藏、长图不含它们，复刻
// Flink 文档站的全高 fixed 侧栏由此出图）；隐藏模式下不裁剪，可裁条也一并藏（清单收
// 全部条目）。有任一条目没标记（合成清单 / 旧驱动）就照旧纯拒绝——只藏一半会把条目
// 漏进帧里。返回 { ok:true, topPx, bottomPx }（无 hide 字段）或
// { ok:false, code:'ambiguous', hide?: [tag…] }
export function classifySticky(list, innerW) {
  const iw = Number(innerW);
  if (!Number.isFinite(iw) || iw <= 0) return { ok: false, code: 'ambiguous' };
  let topPx = 0;
  let bottomPx = 0;
  const hide = [];
  let bad = false;
  let untagged = 0;
  for (const it of Array.isArray(list) ? list : []) {
    const tag = it && it.tag;
    if (typeof tag === 'string' && tag) hide.push(tag);
    else if (Number.isFinite(tag)) hide.push(String(tag));
    else untagged += 1;
    if (!it || it.mode !== 'top' && it.mode !== 'bottom') { bad = true; continue; }
    const w = Number(it.w);
    const h = Number(it.h);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) continue;
    if (w < iw * FP_STICKY.wRatio || h > FP_STICKY.maxPx) { bad = true; continue; }
    if (it.mode === 'top') topPx = Math.max(topPx, Math.round(h));
    else bottomPx = Math.max(bottomPx, Math.round(h));
  }
  if (!bad) return { ok: true, topPx, bottomPx };
  return hide.length && !untagged ? { ok: false, code: 'ambiguous', hide } : { ok: false, code: 'ambiguous' };
}

// 帧内顶部裁剪行：第 0 帧吸附条在自然位置（就是文档顶部的内容），整帧照画；
// 第 1 帧起贴顶吸附条会一直钉在视口顶，按 topPx 裁掉
export function stickyBandPx(topPx, frameIndex) {
  const p = Number(topPx);
  if (!Number.isFinite(p) || p < 0) return 0;
  return frameIndex > 0 ? Math.round(p) : 0;
}

// 滚动面判定（r34：window 滚动面 + 内滚主容器两种）。facts 由 driver 采集：
//   { scrollW, docW, docH, docV, innerW, innerH,
//     inners: [{ oy:'auto'|'scroll'|'overlay'|其他, sh, ch, w, h, editable?, vela?,
//                idx?, pa? }] }
// idx 是 driver 侧候选序号（SW 拿它调驱动的 base op 定滚动基），pa 是最近候选祖先的
// idx（-1 = 无候选祖先；缺省按无祖先算）。
// 返回：
//   { ok: true }                       —— root 滚动面（无合格主容器；小滚区放行，同 r31）
//   { ok: true, mode:'inner', idx }    —— 内滚主容器（最大可滚容器启发式，面积占优者）
//   { ok: false, code }                —— 'ambiguous'（事实残缺）/ 'h-scroll'（横向溢出，
//                                          r34 从 ambiguous 细分）/ 'nested-scroll'
//                                          （主容器嵌套多滚，r34 细分）
// 主容器资格：实际可滚（sh−ch > 2px）、面积 ≥ FP_INNER_MIN_AREA×视口、不可编辑、非 Vela
// UI；同面积取文档序靠前（driver 按文档序上报）。嵌套检测：主容器的候选祖先链上有实际
// 可滚区，或主容器内含面积 ≥ FP_INNER_NEST_MIN_AREA×视口的实际可滚后代。
export function pickSurface(facts) {
  const f = facts || {};
  const n = (x) => Number(x);
  const docW = n(f.docW);
  const docH = n(f.docH);
  const docV = n(f.docV);
  const iw = n(f.innerW);
  const ih = n(f.innerH);
  if (![docW, docH, docV, iw, ih].every(Number.isFinite) || docW <= 0 || docH <= 0 || docV <= 0 || iw <= 0 || ih <= 0) {
    return { ok: false, code: 'ambiguous' };
  }
  if (n(f.scrollW) > docW + 2) return { ok: false, code: 'h-scroll' }; // 横向溢出
  const vpArea = iw * ih;
  const entries = (Array.isArray(f.inners) ? f.inners : []).map((c, i) => {
    const e = c && typeof c === 'object' ? c : {};
    const w = n(e.w);
    const h = n(e.h);
    const area = Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? w * h : 0;
    const oy = String(e.oy || '');
    const idx = Number(n(e.idx));
    const pa = Number(n(e.pa));
    return {
      idx: Number.isFinite(idx) ? idx : i,
      pa: Number.isFinite(pa) ? pa : -1,
      // 实际可滚（>2px）且 overflow-y 可滚：static 大容器照旧放行
      scrollable: (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && n(e.sh) - n(e.ch) > 2,
      area,
      skip: !!e.editable || !!e.vela,
    };
  });
  const nestMin = vpArea * FP_INNER_NEST_MIN_AREA;
  const isNesty = (e) => !e.skip && e.scrollable && e.area >= nestMin;
  const chain = (startIdx) => {
    const out = [];
    const seen = new Set();
    let cur = startIdx;
    while (Number.isFinite(cur) && cur >= 0 && !seen.has(cur)) {
      seen.add(cur);
      const e = entries.find((x) => x.idx === cur);
      if (!e) break;
      out.push(e);
      cur = e.pa;
    }
    return out;
  };
  // 主容器资格名单（可滚、面积占视口 ≥35%、非编辑 / Vela）；无 → root 滚动面
  const eligible = entries.filter((e) => !e.skip && e.scrollable && e.area >= vpArea * FP_INNER_MIN_AREA);
  if (!eligible.length) return { ok: true };
  let win = eligible[0];
  for (const e of eligible) if (e.area > win.area) win = e;
  // 嵌套多滚容器：主容器自己还套在另一滚区里，或内部还有够大的实际可滚区
  if (chain(win.pa).some(isNesty)) return { ok: false, code: 'nested-scroll' };
  for (const e of entries) {
    if (e === win || !isNesty(e)) continue;
    if (chain(e.pa).some((x) => x.idx === win.idx)) return { ok: false, code: 'nested-scroll' };
  }
  return { ok: true, mode: 'inner', idx: win.idx };
}

// ---- 帧裁剪（拼接条带的唯一算式）----

// 一帧该画的文档行区间：帧滚到 a，视口 [a, a+V)，吸附条裁剪 top/bottom 后有效行
// [a+top, a+V−bottom)，再与文档底取交。covered 为已画到的文档行（下一帧从它继续）。
// 要求 L ≤ covered < R（否则有洞 / 空帧）。返回
//   { ok:true, L, R, srcY0, srcY1, destY0, destY1, sy }（src 为帧内 CSS 行，sy 为
//   位图像素/CSS 行纵向比；dest 为输出行）或 { ok:false, code:'unstable' }
export function frameClip({ a, V, H, top, bottom, covered, k, sy }) {
  const aa = Number(a);
  const v = Number(V);
  const h = Number(H);
  const tp = Number(top) || 0;
  const bt = Number(bottom) || 0;
  const cv = Number(covered);
  const kk = Number(k);
  const syy = Number(sy);
  if (![aa, v, h, cv, kk, syy].every(Number.isFinite) || v <= 0 || h <= 0 || cv < 0 || kk <= 0 || syy <= 0) {
    return { ok: false, code: 'unstable' };
  }
  const L = Math.max(0, Math.round(aa + tp));
  const R = Math.min(h, Math.round(aa + v - bt));
  if (!(L <= cv && cv < R)) return { ok: false, code: 'unstable' };
  const destY0 = absRow(kk, cv);
  const destY1 = absRow(kk, R);
  if (!Number.isFinite(destY0) || !Number.isFinite(destY1) || destY1 <= destY0) return { ok: false, code: 'unstable' };
  return {
    ok: true,
    L,
    R,
    srcY0: cv - aa, // 帧内 CSS 行起点（可能带小数，绘制时 ×sy）
    srcY1: R - aa,
    destY0,
    destY1,
    sy: syy,
  };
}

// ---- 重叠区比对 ----

// 采样列 x 坐标（帧宽的 10% / 50% / 90%）：两帧在相同的列上采样才能逐点比对
export function sampleColumns(w) {
  const ww = Number(w);
  if (!Number.isFinite(ww) || ww <= 0) return [];
  return [Math.round(ww * 0.1), Math.round(ww * 0.5), Math.round(ww * 0.9)];
}

// 重叠区匹配：prev / cur 为两帧在各自重叠段按同布局采得的灰度数组（同长），
// 平均绝对差 ≤ tol（默认 FP_OVERLAP_TOL）判一致
export function sampleDiff(prev, cur) {
  const p = Array.isArray(prev) ? prev : [];
  const c = Array.isArray(cur) ? cur : [];
  if (!p.length || p.length !== c.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < p.length; i++) sum += Math.abs(Number(p[i]) - Number(c[i]));
  return sum / p.length;
}

export function overlapMatch(prev, cur, tol = FP_OVERLAP_TOL) {
  return sampleDiff(prev, cur) <= tol;
}

// ---- 编码梯子与单帧护栏 ----

// JPEG 质量梯子：encodeOne(q) 返回 Promise<{ blob } | null>（offscreen 传 canvas.toBlob
// 包装，单测传假实现）。返回第一个 ≤2MB 的 { blob, quality }；走完仍超限返回 null
export async function encodeLadder(encodeOne, ladder = QUALITY_LADDER, maxBytes = SHOT_MAX_BYTES) {
  if (typeof encodeOne !== 'function') return null;
  for (const q of Array.isArray(ladder) && ladder.length ? ladder : QUALITY_LADDER) {
    let r = null;
    try {
      r = await encodeOne(q);
    } catch {
      return null;
    }
    const blob = r && r.blob;
    if (blob && Number(blob.size) >= 0 && Number(blob.size) <= maxBytes) return { blob, quality: q };
  }
  return null;
}

// 单帧 PNG dataUrl 护栏：非字符串 / 超 16MiB ASCII 长度 / 非 image/png 头 → false
export function framePngOk(dataUrl, maxChars = FP_MAX_FRAME_PNG_CHARS) {
  const s = String(dataUrl || '');
  if (!s.startsWith('data:image/png;base64,')) return false;
  return s.length <= maxChars;
}

// 采集缩放校验：位图宽 / CSS 视口宽 相对 DPR 偏差 > FP_SCALE_TOL 视为页面被缩放
export function scaleOk(bmpW, cssW, dpr, tol = FP_SCALE_TOL) {
  const bw = Number(bmpW);
  const cw = Number(cssW);
  const d = Number(dpr);
  if (!Number.isFinite(bw) || !Number.isFinite(cw) || !Number.isFinite(d) || cw <= 0 || d <= 0) return false;
  const sx = bw / cw;
  return Math.abs(sx - d) <= tol + 1e-9; // 1e-9 吃掉浮点表示误差，语义是「偏差 ≤ tol」
}
