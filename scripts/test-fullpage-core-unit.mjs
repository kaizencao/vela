// 三十一轮整页长图核心纯函数单测（node:test，不开浏览器，登记在 offline 组）。
// 钉死：预算常量、D(t) 取整、设计书 §2 算例（1600/1900/800/120 → 1280×1520 三帧）与
// 条带连续性、20,000/20,001 行边界、滚动面 / 吸附条判定、重叠比对、编码梯子（恰好 2MB
// 算过）、单帧 PNG 护栏、缩放校验。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FP_MAX_OUT_ROWS, FP_MAX_OUT_PIXELS, FP_MAX_FRAMES, FP_MAX_MS,
  FP_MAX_FRAME_PNG_CHARS, FP_CAPTURE_INTERVAL_MS, FP_MAX_WORKING_BYTES,
  FP_SETTLE, FP_INNER_MIN_AREA, FP_INNER_NEST_MIN_AREA, FP_STICKY, FP_OVERLAP_TOL,
  outWidth, rowScale, absRow, destSpan, checkBudget, estimateOutput,
  overlapPx, planStep, estimateWorkingSet,
  classifySticky, stickyBandPx, pickSurface,
  frameClip, sampleColumns, sampleDiff, overlapMatch,
  encodeLadder, framePngOk, scaleOk,
} from '../src/page/fullpage-core.js';
import { SHOT_MAX_WIDTH, SHOT_MAX_BYTES, QUALITY_LADDER } from '../src/ui/screenshot-qa.js';

test('预算常量钉值', () => {
  assert.equal(FP_MAX_OUT_ROWS, 20000);
  assert.equal(FP_MAX_OUT_PIXELS, 25.6e6);
  assert.equal(FP_MAX_FRAMES, 60);
  assert.equal(FP_MAX_MS, 90000);
  assert.equal(FP_MAX_FRAME_PNG_CHARS, 16 * 1024 * 1024);
  assert.equal(FP_CAPTURE_INTERVAL_MS, 550);
  assert.equal(FP_MAX_WORKING_BYTES, 256 * 1024 * 1024);
  assert.deepEqual(FP_SETTLE, { rafs: 2, tolPx: 1, quietMs: 150, budgetMs: 2000, rounds: 2 });
  assert.equal(FP_INNER_MIN_AREA, 0.35);
  assert.equal(FP_INNER_NEST_MIN_AREA, 0.04);
  assert.deepEqual(FP_STICKY, { wRatio: 0.6, maxPx: 200 });
  assert.equal(FP_OVERLAP_TOL, 12);
  // 与 r30 附件管线共享同一组压缩钉值（单一定义点）
  assert.equal(SHOT_MAX_WIDTH, 1280);
  assert.equal(SHOT_MAX_BYTES, 2 * 1024 * 1024);
  assert.deepEqual(QUALITY_LADDER, [0.85, 0.7, 0.5]);
});

test('outWidth / rowScale：1280 上限、只缩不放、非法入参', () => {
  assert.equal(outWidth(1600, 2), 1280); // 3200 → 封顶 1280
  assert.equal(outWidth(1000, 1), 1000);
  assert.equal(outWidth(1000, 0.5), 500);
  assert.equal(outWidth(1265, 1), 1265); // 视口含滚动条时的文档宽
  assert.equal(outWidth(0, 2), null);
  assert.equal(outWidth(1600, 0), null);
  assert.equal(outWidth(-5, 2), null);
  assert.equal(outWidth('x', 2), null);
  assert.equal(rowScale(1600, 1280), 0.8);
  assert.equal(rowScale(0, 100), null);
});

test('absRow / destSpan：round 取整与边界共享（连续无洞）', () => {
  const k = 0.8;
  assert.equal(absRow(k, 0), 0);
  assert.equal(absRow(k, 800), 640);
  assert.equal(absRow(k, 1480), 1184);
  assert.equal(absRow(k, 1900), 1520);
  assert.equal(destSpan(k, 0, 800), 640);
  assert.equal(destSpan(k, 800, 1480), 544);
  assert.equal(destSpan(k, 1480, 1900), 336);
  // 连续性：相邻条带共享边界 → 总和等于 D(终)
  const total = destSpan(k, 0, 800) + destSpan(k, 800, 1480) + destSpan(k, 1480, 1900);
  assert.equal(total, absRow(k, 1900));
  assert.equal(absRow(1, -1), NaN);
  assert.equal(destSpan(0.8, 800, 700), NaN);
});

test('checkBudget：20,000 行过 / 20,001 行 too-tall / 超像素 too-big / 行数优先', () => {
  assert.equal(checkBudget(1280, 20000), null);
  assert.equal(checkBudget(1280, 20001), 'too-tall'); // 行数判定先于像素（20,001×1280 同时超两条）
  assert.equal(checkBudget(2560, 10001), 'too-big'); // 25.6MP 判定
  assert.equal(checkBudget(1000, 0), 'too-big');
  assert.equal(checkBudget(0, 100), 'too-big');
});

test('estimateOutput：dpr 近似估算与拒绝码', () => {
  // 设计书算例：W=1600 sx=2 H=1900 → 1280×1520
  const ok = estimateOutput({ W: 1600, H: 1900, sx: 2 });
  assert.equal(ok.code, undefined);
  assert.equal(ok.w, 1280);
  assert.equal(ok.h, 1520);
  assert.ok(Math.abs(ok.k - 0.8) < 1e-12);
  // 20,001 行拒绝
  assert.equal(estimateOutput({ W: 1280, H: 20001, sx: 1 }).code, 'too-tall');
  assert.equal(estimateOutput({ W: 1280, H: 20000, sx: 1 }).code, undefined);
  // 4K 宽页面缩到 1280 后 1280×2560 合法放行（像素上限恰等于 1280×20000，too-big
  // 实际由工作集估算 estimateWorkingSet 与单帧 PNG 护栏触发）
  const wide = estimateOutput({ W: 4000, H: 8000, sx: 1 });
  assert.equal(wide.code, undefined);
  assert.deepEqual([wide.w, wide.h], [1280, 2560]);
  assert.equal(estimateOutput({ W: 0, H: 100, sx: 1 }).code, 'too-big');
});

test('overlapPx：15% 夹取 [64,192]', () => {
  assert.equal(overlapPx(800), 120); // 设计书算例
  assert.equal(overlapPx(400), 64); // 60 → 抬到 64
  assert.equal(overlapPx(1400), 192); // 210 → 压到 192
  assert.equal(overlapPx(1000), 150);
  assert.equal(overlapPx(0), NaN);
  assert.equal(overlapPx(-1), NaN);
});

test('planStep：设计书算例 0 → 680 → 1100，到底收口', () => {
  assert.equal(planStep(0, 800, 1900, 120), 680);
  assert.equal(planStep(680, 800, 1900, 120), 1100);
  assert.equal(planStep(1100, 800, 1900, 120), null); // 已到底，无进展
  // 单屏页直接无进展
  assert.equal(planStep(0, 800, 700, 120), null);
  // 视口太小推不出进展 → 跳底
  assert.equal(planStep(0, 100, 500, 120), 400);
  assert.equal(planStep(0, 800, 1900, 0), 800);
});

test('设计书 §2 算例全程模拟：三帧条带恰为 [0,640) [640,1184) [1184,1520)', () => {
  const W = 1600, H = 1900, V = 800, dpr = 2;
  const w = outWidth(W, dpr); // 1280
  const k = rowScale(W, w); // 0.8
  const ov = overlapPx(V); // 120
  let top = 0;
  let covered = 0;
  const bands = [];
  for (let frame = 0; top != null; frame++) {
    const clip = frameClip({ a: top, V, H, top: 0, bottom: 0, covered, k, sy: dpr });
    assert.ok(clip.ok, `帧 ${frame} 裁剪应通过`);
    bands.push([clip.destY0, clip.destY1]);
    covered = clip.R;
    const next = planStep(top, V, H, ov);
    if (next == null || next <= top) { top = null; break; }
    top = next;
  }
  assert.deepEqual(bands, [[0, 640], [640, 1184], [1184, 1520]]);
  // 拼起来连续无洞无缝
  assert.equal(bands[0][0], 0);
  for (let i = 1; i < bands.length; i++) assert.equal(bands[i][0], bands[i - 1][1]);
  assert.equal(bands.at(-1)[1], absRow(k, H));
});

test('frameClip：首帧 L=0、吸附条裁剪、covered 越过 R 报 unstable、无洞约束', () => {
  const k = 1, sy = 1;
  // 首帧
  const f0 = frameClip({ a: 0, V: 500, H: 2000, top: 0, bottom: 0, covered: 0, k, sy });
  assert.deepEqual({ L: f0.L, R: f0.R, destY0: f0.destY0, destY1: f0.destY1 }, { L: 0, R: 500, destY0: 0, destY1: 500 });
  // 第二帧贴顶吸附条 80px：有效行 [500+80, 1000)，covered=500 < L → 有洞 unstable
  const hole = frameClip({ a: 500, V: 500, H: 2000, top: 80, bottom: 0, covered: 500, k, sy });
  assert.equal(hole.ok, false);
  assert.equal(hole.code, 'unstable');
  // covered 跟上（重叠区 100px：a=400 时 L=480 ≤ covered=500 < R=900）
  const f1 = frameClip({ a: 400, V: 500, H: 2000, top: 80, bottom: 0, covered: 500, k, sy });
  assert.ok(f1.ok);
  assert.equal(f1.L, 480);
  assert.equal(f1.srcY0, 100); // covered − a
  assert.equal(f1.srcY1, 500); // R − a（R=900，无底部吸附条）
  assert.equal(f1.destY0, 500);
  // 文档底截断：R 夹到 H
  const fEnd = frameClip({ a: 1800, V: 500, H: 2000, top: 0, bottom: 0, covered: 1800, k, sy });
  assert.equal(fEnd.R, 2000);
  // 底部吸附条 60px：R = a+V−60
  const fB = frameClip({ a: 0, V: 500, H: 2000, top: 0, bottom: 60, covered: 0, k, sy });
  assert.equal(fB.R, 440);
  // 非法入参
  assert.equal(frameClip({ a: 0, V: 500, H: 2000, covered: 0, k: 0, sy: 1 }).ok, false);
  assert.equal(frameClip({ a: 0, V: 500, H: 2000, covered: -1, k: 1, sy: 1 }).ok, false);
});

test('estimateWorkingSet：粗估与预算', () => {
  // 1280×20000 最终画布 ≈ 102MB ×2 + 条带 + 位图 < 256MiB
  const ws = estimateWorkingSet({ w: 1280, h: 20000, bmpW: 2560, bmpH: 1800 });
  assert.ok(ws < FP_MAX_WORKING_BYTES, `工作集 ${ws} 应在预算内`);
  // 25.6MP 上限附近：两份画布已逼近预算
  const big = estimateWorkingSet({ w: 1280, h: 20000, bmpW: 2560, bmpH: 2880 });
  assert.ok(big < FP_MAX_WORKING_BYTES + 64 * 1024 * 1024);
  assert.equal(estimateWorkingSet({ w: NaN, h: 1, bmpW: 1, bmpH: 1 }), Infinity);
});

test('classifySticky：宽贴顶/贴底可裁，窄条 / 高条 / 居中浮层拒绝', () => {
  const iw = 1200;
  const top = classifySticky([{ mode: 'top', w: 1200, h: 56 }], iw);
  assert.deepEqual(top, { ok: true, topPx: 56, bottomPx: 0 });
  const both = classifySticky([{ mode: 'top', w: 1000, h: 40 }, { mode: 'bottom', w: 1100, h: 48 }], iw);
  assert.equal(both.ok, true);
  assert.equal(both.topPx, 40);
  assert.equal(both.bottomPx, 48);
  // 窄悬浮钮（如回顶部）→ ambiguous
  assert.equal(classifySticky([{ mode: 'other', w: 48, h: 48 }], iw).code, 'ambiguous');
  assert.equal(classifySticky([{ mode: 'top', w: 300, h: 40 }], iw).code, 'ambiguous');
  // 高侧栏（>200px）→ ambiguous
  assert.equal(classifySticky([{ mode: 'top', w: 1200, h: 400 }], iw).code, 'ambiguous');
  // 零尺寸 / 空列表放行
  assert.deepEqual(classifySticky([], iw), { ok: true, topPx: 0, bottomPx: 0 });
  assert.deepEqual(classifySticky([{ mode: 'top', w: 0, h: 0 }], iw), { ok: true, topPx: 0, bottomPx: 0 });
  assert.equal(classifySticky([{ mode: 'side' }], iw).code, 'ambiguous');
  assert.equal(classifySticky(null, iw).ok, true);
  assert.equal(classifySticky([], 0).code, 'ambiguous');
});

test('classifySticky：带标记的 ambiguous 返回隐藏清单（r36 任务四，全高侧栏改隐藏）', () => {
  const iw = 1200;
  // 全高 fixed 侧栏（复刻 Flink 文档站 256×625）：超 200px 上限，但带标记 → 给隐藏清单
  const side = classifySticky([
    { mode: 'top', w: 256, h: 625, tag: '0' },
    { mode: 'other', w: 256, h: 625, tag: '1' },
  ], iw);
  assert.deepEqual(side, { ok: false, code: 'ambiguous', hide: ['0', '1'] });
  // 混有可裁条也不挑：隐藏模式下不裁剪，清单收全部条目
  const mixed = classifySticky([
    { mode: 'top', w: 1200, h: 56, tag: 'a' },
    { mode: 'top', w: 300, h: 40, tag: 'b' },
  ], iw);
  assert.deepEqual(mixed, { ok: false, code: 'ambiguous', hide: ['a', 'b'] });
  // 全部可裁且全带标记 → 照旧 ok 分支（带裁剪），无 hide 字段
  assert.deepEqual(classifySticky([{ mode: 'top', w: 1200, h: 56, tag: 't' }], iw), { ok: true, topPx: 56, bottomPx: 0 });
  // 数字 tag 也收（驱动侧按量测序号打标）
  assert.deepEqual(classifySticky([{ mode: 'top', w: 1200, h: 400, tag: 2 }], iw), { ok: false, code: 'ambiguous', hide: ['2'] });
  // 无标记的老形状（合成清单 / 旧驱动）照旧纯拒绝
  assert.deepEqual(classifySticky([{ mode: 'top', w: 1200, h: 400 }], iw), { ok: false, code: 'ambiguous' });
  // 半带标记不给清单（只藏一半会漏帧）
  assert.deepEqual(classifySticky([
    { mode: 'top', w: 1200, h: 400, tag: 'x' },
    { mode: 'top', w: 1200, h: 400 },
  ], iw), { ok: false, code: 'ambiguous' });
  // 量测失败（innerW 非法）照旧拒绝且无清单
  assert.deepEqual(classifySticky([{ mode: 'top', w: 1200, h: 400, tag: 'x' }], 0), { ok: false, code: 'ambiguous' });
});

test('stickyBandPx：首帧不裁、第 1 帧起裁', () => {
  assert.equal(stickyBandPx(56, 0), 0);
  assert.equal(stickyBandPx(56, 1), 56);
  assert.equal(stickyBandPx(56, 5), 56);
  assert.equal(stickyBandPx(0, 3), 0);
  assert.equal(stickyBandPx(NaN, 3), 0);
});

test('pickSurface：root 放行；内滚主容器 / 横向溢出分码（r34）', () => {
  const base = { scrollW: 1200, docW: 1200, docH: 5000, docV: 800, innerW: 1200, innerH: 800, inners: [] };
  assert.deepEqual(pickSurface(base), { ok: true });
  // 静态大 div（overflow auto 但不可滚）放行
  assert.deepEqual(pickSurface({ ...base, inners: [{ oy: 'auto', sh: 600, ch: 600, w: 1200, h: 700 }] }), { ok: true });
  // 大且真可滚的内滚动容器 → 内滚主容器（r34 起支持；idx 是驱动候选序号）
  assert.deepEqual(pickSurface({ ...base, inners: [{ oy: 'auto', sh: 5000, ch: 600, w: 1200, h: 700 }] }), { ok: true, mode: 'inner', idx: 0 });
  // 小滚动容器（<35% 视口面积）放行（root 模式，r31 口径不变）
  assert.deepEqual(pickSurface({ ...base, inners: [{ oy: 'scroll', sh: 5000, ch: 400, w: 300, h: 200 }] }), { ok: true });
  // 可编辑区 / Vela UI 的滚动容器不算
  assert.deepEqual(pickSurface({ ...base, inners: [{ oy: 'auto', sh: 9999, ch: 100, w: 1200, h: 700, editable: true }] }), { ok: true });
  assert.deepEqual(pickSurface({ ...base, inners: [{ oy: 'auto', sh: 9999, ch: 100, w: 1200, h: 700, vela: true }] }), { ok: true });
  // 横向溢出 → h-scroll（r34 从 ambiguous 细分出的新码，文案按场景细化）
  assert.equal(pickSurface({ ...base, scrollW: 2400 }).code, 'h-scroll');
  // 恰好在阈值上（≤2px 溢出）放行
  assert.deepEqual(pickSurface({ ...base, scrollW: 1202 }), { ok: true });
  // 面积 ≥35% 视口判主容器：h=280 恰在阈值上（1200×280 = 35%×960000）→ inner；小一点 root
  assert.deepEqual(pickSurface({ ...base, inners: [{ oy: 'auto', sh: 5000, ch: 100, w: 1200, h: 280 }] }), { ok: true, mode: 'inner', idx: 0 });
  assert.deepEqual(pickSurface({ ...base, inners: [{ oy: 'auto', sh: 5000, ch: 100, w: 1200, h: 279 }] }), { ok: true });
  // 事实残缺按最保守拒绝
  assert.equal(pickSurface({ ...base, docW: 0 }).code, 'ambiguous');
  assert.equal(pickSurface(null).code, 'ambiguous');
});

test('pickSurface：嵌套多滚拒绝；两个合格主容器取面积大；idx/pa 缺省', () => {
  const base = { scrollW: 1200, docW: 1200, docH: 5000, docV: 800, innerW: 1200, innerH: 800 };
  // 主容器（1200×700）内嵌 ≥4% 视口面积（38400）的可滚区 → nested-scroll
  const inner = { oy: 'auto', sh: 5000, ch: 600, w: 1200, h: 700, idx: 0, pa: -1 };
  const sub = { oy: 'auto', sh: 3000, ch: 200, w: 600, h: 300, idx: 1, pa: 0 }; // 180000 ≥ 38400
  assert.equal(pickSurface({ ...base, inners: [inner, sub] }).code, 'nested-scroll');
  // 主容器套在可滚祖先里（外层也是合格主容器但更小）→ nested-scroll
  const outer = { oy: 'auto', sh: 4000, ch: 400, w: 1000, h: 500, idx: 0, pa: -1 }; // 500000
  const main = { oy: 'auto', sh: 3000, ch: 300, w: 1200, h: 700, idx: 1, pa: 0 }; // 840000 赢家
  assert.equal(pickSurface({ ...base, inners: [outer, main] }).code, 'nested-scroll');
  // 小于 4% 视口面积的次滚区不当嵌套（640×59=37760 < 38400）→ 照常 inner
  const tiny = { oy: 'auto', sh: 2000, ch: 100, w: 640, h: 59, idx: 1, pa: 0 };
  assert.deepEqual(pickSurface({ ...base, inners: [{ ...inner }, tiny] }), { ok: true, mode: 'inner', idx: 0 });
  // skip（Vela UI / 可编辑）的可滚后代不算嵌套
  const velaSub = { oy: 'auto', sh: 3000, ch: 200, w: 600, h: 300, idx: 1, pa: 0, vela: true };
  assert.deepEqual(pickSurface({ ...base, inners: [{ ...inner }, velaSub] }), { ok: true, mode: 'inner', idx: 0 });
  const editSub = { oy: 'auto', sh: 3000, ch: 200, w: 600, h: 300, idx: 1, pa: 0, editable: true };
  assert.deepEqual(pickSurface({ ...base, inners: [{ ...inner }, editSub] }), { ok: true, mode: 'inner', idx: 0 });
  // 两个不相交的合格主容器：取面积大的
  const a = { oy: 'auto', sh: 4000, ch: 300, w: 800, h: 600, idx: 0, pa: -1 }; // 480000
  const b = { oy: 'auto', sh: 4000, ch: 300, w: 1200, h: 500, idx: 1, pa: -1 }; // 600000 赢家
  assert.deepEqual(pickSurface({ ...base, inners: [a, b] }), { ok: true, mode: 'inner', idx: 1 });
  // idx 缺省按数组序、pa 缺省按无祖先算（老 driver 事实也判得动）
  const n1 = { oy: 'auto', sh: 4000, ch: 300, w: 900, h: 600 };
  const n2 = { oy: 'auto', sh: 4000, ch: 300, w: 1200, h: 700 };
  assert.deepEqual(pickSurface({ ...base, inners: [n1, n2] }), { ok: true, mode: 'inner', idx: 1 });
});

test('sampleColumns / sampleDiff / overlapMatch', () => {
  assert.deepEqual(sampleColumns(100), [10, 50, 90]);
  assert.deepEqual(sampleColumns(1280), [128, 640, 1152]);
  assert.deepEqual(sampleColumns(0), []);
  assert.equal(sampleDiff([10, 20, 30], [10, 20, 30]), 0);
  assert.equal(sampleDiff([10, 20], [12, 22]), 2);
  assert.equal(sampleDiff([10], [30]), 20);
  assert.equal(sampleDiff([], [1]), Infinity);
  assert.equal(sampleDiff([1, 2], [1]), Infinity);
  assert.ok(overlapMatch([10, 20], [12, 22])); // 差 2 ≤ 12
  assert.ok(!overlapMatch([10], [30])); // 差 20 > 12
  assert.ok(overlapMatch([10], [22])); // 恰好 12 算过
});

test('encodeLadder：梯子降质、恰好 2MB 算过、走完仍超限返回 null', async () => {
  // 第一档就过
  let res = await encodeLadder(async () => ({ blob: { size: 1000 } }));
  assert.equal(res.quality, 0.85);
  assert.equal(res.blob.size, 1000);
  // 0.85 超限 → 0.7 过
  res = await encodeLadder(async (q) => ({ blob: { size: q === 0.85 ? SHOT_MAX_BYTES + 1 : 500 } }));
  assert.equal(res.quality, 0.7);
  // 恰好 2MB 算过
  res = await encodeLadder(async () => ({ blob: { size: SHOT_MAX_BYTES } }));
  assert.equal(res.quality, 0.85);
  // 全档超限
  res = await encodeLadder(async () => ({ blob: { size: SHOT_MAX_BYTES + 1 } }));
  assert.equal(res, null);
  // encodeOne 抛错 → null
  res = await encodeLadder(async () => { throw new Error('boom'); });
  assert.equal(res, null);
  // 坏返回（无 blob）→ 收口 null
  res = await encodeLadder(async () => null);
  assert.equal(res, null);
  // 非函数入参
  assert.equal(await encodeLadder('x'), null);
});

test('framePngOk：png 头与 16MiB ASCII 护栏', () => {
  const head = 'data:image/png;base64,';
  assert.ok(framePngOk(head + 'a'.repeat(1000)));
  assert.ok(framePngOk(head + 'a'.repeat(FP_MAX_FRAME_PNG_CHARS - head.length))); // 恰好上限
  assert.ok(!framePngOk(head + 'a'.repeat(FP_MAX_FRAME_PNG_CHARS - head.length + 1)));
  assert.ok(!framePngOk('data:image/jpeg;base64,aaaa'));
  assert.ok(!framePngOk(''));
  assert.ok(!framePngOk(null));
});

test('scaleOk：偏差 0.02 内过、缩放变化拒绝', () => {
  assert.ok(scaleOk(2560, 1280, 2));
  assert.ok(scaleOk(2560 * 1.01, 1280, 2)); // 1% 偏差
  assert.ok(!scaleOk(2560 * 1.05, 1280, 2)); // 5% 偏差 → resized
  assert.ok(!scaleOk(1280, 1280, 2));
  assert.ok(!scaleOk(0, 1280, 2));
  assert.ok(!scaleOk(2560, 0, 2));
  assert.ok(!scaleOk(2560, 1280, 0));
});
