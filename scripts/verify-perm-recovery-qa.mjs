#!/usr/bin/env node
// r43 B 包 QA verify（离线 Node，零浏览器、零第三方依赖）：PRD §七验收 7a-7h + TRD §3.3 迟到响应矩阵。
// 三块真实件直驱（禁替身 UI 状态）：
//   调度器 createTurnScheduler（假时钟 / 假 rAF）→ 7a 兜底渲染 / 7b 竞速仅一次 / 7c 回前台 / 7e 旧回调隔离 / teardown 幂等；
//   桥侧 createHub（真队列 / 票据 / 撤销 / 恢复登记）→ 7g 迟到允许 0 次执行 + 授权矩阵；
//   render.js applyEvent + perm-recovery-ui（真状态落地）→ 7d 无可操作旧卡 / 7f 响应锁最多发送一次。
// 另钉 client.permRecovery 的 bad-op→unsupported 翻译（假 ws 注入单例）与 K5 / grant 契约形状。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHub, REDLINE_TIMEOUT_TEXT } from '../bridge/turn.js';
import { createTurnScheduler } from '../src/ui/turn-scheduler.js';
import {
  createPermRespondTable, canSendResponse,
  isValidRecoveryResponse, recoveryResponseIsStale, recoveryApplyEvents,
} from '../src/ui/perm-recovery-ui.js';
import { createTurnState, applyEvent } from '../src/agent/render.js';
import { getAgentClient } from '../src/agent/client.js';
import {
  GRANT_FIELDS, TURN_CONTEXT_FIELDS,
  PERM_RECOVERY_REQUEST_FIELDS, PERM_RECOVERY_RESPONSE_FIELDS,
  PERM_RECOVERY_REQUEST_ITEM_FIELDS, PERM_RECOVERY_UNSUPPORTED,
} from '../src/llm/nav-contracts.js';

let passed = 0;
const groups = [];
function section(name) { groups.push(name); console.log(`\n== ${name}`); }
function ok(cond, msg) { assert.ok(cond, msg); passed += 1; console.log(`   ok ${msg}`); }
function eq(actual, expected, msg) { assert.deepEqual(actual, expected, msg); passed += 1; console.log(`   ok ${msg}`); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 门控挂起：agentClient 的 replay / permRecovery 返回挂在这类 deferred 上，测试按序放行，
// 精确编排多个恢复操作的交错时序（S04-01 同轮恢复交错用）
const deferGate = () => { let go; const p = new Promise((r) => { go = r; }); return { p, go: () => go() }; };

// hub 的审批计时器 unref'd（防挂死惯例）：裸 top-level await 时事件循环没有别的活计，
// unref'd setTimeout 到点不触发——保活一个 ref'd 空转 interval，收尾再清
const keepAlive = setInterval(() => {}, 1000);

// ---------- 假时钟 / 假 rAF（§1 调度器用） ----------

function makeClock() {
  const rafs = new Map();
  const timers = new Map();
  let rafId = 0;
  let timerId = 0;
  let nowMs = 1000;
  let visibleCbs = [];
  return {
    now: () => nowMs,
    raf(cb) { rafId += 1; rafs.set(rafId, cb); return rafId; },
    cancelRaf(id) { rafs.delete(id); },
    timer(cb, ms) { timerId += 1; timers.set(timerId, { cb, at: nowMs + ms }); return timerId; },
    clearTimer(id) { timers.delete(id); },
    onVisible(cb) { visibleCbs.push(cb); return cb; },
    offVisible(cb) { visibleCbs = visibleCbs.filter((f) => f !== cb); },
    fireRaf(id) {
      // 不带参：全部落地（旧测试用法）；带参：只落地指定句柄（S03 跨代隔离测试按 id 定向）
      const ids = id != null ? [id] : [...rafs.keys()];
      for (const i of ids) {
        const cb = rafs.get(i);
        if (!cb) continue;
        rafs.delete(i);
        cb();
      }
    },
    advance(ms) {
      nowMs += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= nowMs) { timers.delete(id); t.cb(); }
      }
    },
    goVisible() { for (const cb of [...visibleCbs]) cb(); },
    rafPending: () => rafs.size,
    rafIds: () => [...rafs.keys()],
    timerPending: () => timers.size,
    get visibleCount() { return visibleCbs.length; },
  };
}

// 调度器 + 计数 flush 的组合件：「渲染一次」按真正干了活的 flush 次数计（空转 flush 不计）
function makeFlushedScheduler(clock, bodyMs = 250, over = {}) {
  let renders = 0;
  let flags = null; // 指向待建调度器的 flags（闭包先建、后接线）
  const countFlush = () => {
    if (flags && (flags.content || flags.thought || flags.steps || flags.meta)) {
      renders += 1;
      flags.content = flags.thought = flags.steps = flags.meta = false;
    }
  };
  const scheduler = createTurnScheduler({
    raf: clock.raf, cancelRaf: clock.cancelRaf,
    timer: clock.timer, clearTimer: clock.clearTimer,
    onVisible: clock.onVisible, offVisible: clock.offVisible,
    now: clock.now, bodyMs,
    flush: countFlush,
    ...over,
  });
  flags = scheduler.flags;
  return { scheduler, renders: () => renders };
}

// ---------- §1 调度器（验收 7a / 7b / 7c / 7e + teardown 幂等） ----------

section('调度器：7a rAF 永不回调仍经兜底渲染');
{
  const clock = makeClock();
  const { scheduler: s, renders } = makeFlushedScheduler(clock, 250);
  s.flags.content = true;
  s.schedule(); // rAF 挂起后永不回调（隐藏页）
  s.scheduleBodyCatchup();
  ok(clock.rafPending() === 1, 'rAF 在途句柄已登记');
  clock.advance(250); // 正文兜底到点：接管渲染链路直渲
  ok(renders() === 1, '7a：rAF 永不回调，兜底计时器到点渲染了 1 次');
  s.flags.steps = true;
  s.schedule(); // 内部句柄已被兜底接管清零：能再次排队（孤儿回调留在假时钟里无碍）
  ok(clock.rafPending() === 2, '兜底接管后渲染链路未被占位堵死');
  s.dispose();
}

section('调度器：7b rAF + 定时器竞速仅渲染一次');
{
  // 方向一：rAF 先落地，兜底到点时已无积压 → 不再渲染
  const clock = makeClock();
  const { scheduler: s, renders } = makeFlushedScheduler(clock, 250);
  s.flags.content = true;
  s.schedule();
  s.scheduleBodyCatchup();
  clock.fireRaf(); // rAF 赢得竞速
  ok(renders() ===1, 'rAF 落地渲染 1 次');
  clock.advance(250); // 兜底到点：无积压，早退
  ok(renders() ===1, '7b：兜底不再二次渲染（合计恰好 1 次）');
  s.dispose();
  // 方向二：兜底先到点（rAF 慢），随后落地的 rAF 只幂等空转
  const clock2 = makeClock();
  const { scheduler: s2, renders: renders2 } = makeFlushedScheduler(clock2, 100);
  s2.flags.content = true;
  s2.schedule();
  s2.scheduleBodyCatchup();
  clock2.advance(100); // 兜底先赢
  ok(renders2() === 1, '兜底先到点渲染 1 次');
  clock2.fireRaf(); // 迟到 rAF：空转
  ok(renders2() === 1, '7b：迟到 rAF 空转不渲染（合计恰好 1 次）');
  s2.dispose();
}

section('调度器：7c 回前台立即补渲染 + dispose 注销可见性监听');
{
  const clock = makeClock();
  const { scheduler: s, renders } = makeFlushedScheduler(clock, 0);
  ok(clock.visibleCount === 1, '可见性监听已注册');
  s.flags.content = true;
  s.schedule();
  clock.goVisible(); // 回前台：有在途回调不重复排（等 rAF 落地）
  ok(renders() ===0, '在途回调存在时不重复排');
  clock.fireRaf();
  ok(renders() ===1, 'rAF 落地渲染');
  s.flags.meta = true;
  clock.goVisible(); // 无在途：立即补一次 flush（7c——不用等下一条消息）
  ok(renders() ===2, '7c：回前台立即补渲染');
  s.dispose();
  ok(clock.visibleCount === 0, 'dispose 注销了可见性监听');
  s.flags.meta = true;
  clock.goVisible();
  ok(renders() ===2, 'dispose 后回前台不再渲染');
  s.dispose(); // 幂等
  s.end(); // 已销毁的调度器 end 也不炸
  ok(true, 'teardown 幂等：dispose/end 重复调用不炸');
}

section('调度器：7e 旧回调隔离（begin/end 代次作废）');
{
  const clock = makeClock();
  const { scheduler: s, renders } = makeFlushedScheduler(clock, 100);
  s.begin(); // 第 1 轮
  s.flags.content = true;
  s.schedule();
  s.scheduleBodyCatchup();
  s.end(); // 轮收尾：作废在途 rAF 与兜底计时器
  ok(clock.rafPending() === 0, 'end 取消在途 rAF');
  ok(clock.timerPending() === 0, 'end 取消在途兜底计时器');
  clock.fireRaf();
  clock.advance(100);
  ok(renders() ===0, '7e：旧轮回调落地一律丢弃，新轮零污染');
  s.begin(); // 第 2 轮复用同一调度器
  ok(!s.flags.content && !s.flags.thought && !s.flags.steps && !s.flags.meta, 'begin 清空全部 pending 标志');
  ok(s.shouldRenderBodyNow(), 'begin 重置正文节流窗（lastBodyAt 清零）');
  s.dispose();
}

// ---------- §1b 调度器 r43 B08 / S03 修复（评审复现时序，先红后绿） ----------

section('调度器 r43 B08①：审批元数据首次调度即建立 rAF/定时器竞速——隐藏页悬挂 rAF 不再吞渲染（生产调用形态）');
{
  const clock = makeClock();
  const { scheduler: s, renders } = makeFlushedScheduler(clock, 250);
  s.begin();
  // 生产等价形态：审批事件（permission_request）到达 → scheduleAgentFlush 落地待渲染标志后
  // 只调 schedule()（评审 B08 复现：旧测试手工 flags.content=true + scheduleBodyCatchup()，
  // 生产审批路径没有这两步——只有 schedule()，rAF 悬挂时计时器数量 0、flush 次数 0）
  s.flags.meta = true;
  s.schedule();
  ok(clock.timerPending() === 1, 'B08：首次调度即建立独立的兜底计时器（修复前计时器数量 0）');
  clock.goVisible(); // 用户切回前台
  clock.advance(250); // 兜底到点
  ok(renders() === 1, 'B08：悬挂 rAF 下审批元数据经兜底竞速上屏（修复前 flush 次数 0，审批卡永不上屏）');
  s.dispose();
}

section('调度器 r43 B08②：回前台不因悬挂 rAF 跳过补渲染——有在途 rAF 时武装兜底竞速');
{
  const clock = makeClock();
  const { scheduler: s, renders } = makeFlushedScheduler(clock, 250);
  s.flags.content = true;
  s.schedule();
  clock.goVisible(); // 有在途 rAF：不重复排（7c 语义保留），但也不干等
  ok(renders() === 0, '7c 语义保留：在途 rAF 未决时不重复排，当下不渲染');
  clock.advance(250); // 兜底到点：悬挂 rAF 被接管
  ok(renders() === 1, 'B08：悬挂 rAF 不再吞掉回前台后的补渲染（修复前 goVisible 直接 return，此后无人渲染）');
  s.dispose();
}

section('调度器 r43 S03①：默认可见性监听真 add/remove 身份配对——注销的是注册的同一引用');
{
  const added = [];
  const removed = [];
  globalThis.document = {
    hidden: false,
    addEventListener: (type, fn) => added.push(fn),
    removeEventListener: (type, fn) => removed.push(fn),
  };
  try {
    const s = createTurnScheduler({}); // 默认 onVisible / offVisible：走真 document 桩
    s.dispose();
    eq(removed, added, 'S03：removeEventListener 收到的正是 addEventListener 注册的同一函数（修复前注销传 fn._omRaw，监听器永不移除）');
  } finally {
    delete globalThis.document;
  }
}

section('调度器 r43 S03②：旧 rAF 回调不抹新轮在途句柄——代次武装时捕获、先核对再动共享状态');
{
  const clock = makeClock();
  const { scheduler: s, renders } = makeFlushedScheduler(clock, 100, { cancelRaf: () => {} }); // 替身：cancel 无效（timer 式 raf 等不可取消实现）
  s.begin();
  s.flags.content = true;
  s.schedule(); // 第 1 轮 rAF 在途（cancel 无效 → 稍后仍会落地）
  const [id1] = clock.rafIds();
  s.end(); // 轮收尾：代次作废（取消无效，回调仍挂在时钟里）
  s.begin(); // 第 2 轮
  s.flags.content = true;
  s.schedule(); // 新轮 rAF 在途
  const id2 = clock.rafIds().at(-1);
  ok(clock.rafPending() === 2, '新轮在途（第 1 轮回调 cancel 无效仍挂在时钟里）');
  clock.fireRaf(id2); // 新轮回调先落地
  ok(renders() === 1, '新轮回调正常渲染');
  s.flags.steps = true;
  s.schedule(); // 竞速去重：排下一帧（id3）
  const id3 = clock.rafIds().at(-1);
  ok(clock.rafPending() === 2, '下一帧在途（旧轮回调 + 新帧）');
  clock.fireRaf(id1); // 旧轮回调落地：不得碰新轮共享句柄
  s.schedule(); // 竞速去重：在途未决不得重复排队
  ok(clock.rafPending() === 1, 'S03：旧回调不抹新轮在途句柄——竞速去重仍只一帧（修复前旧回调先清 rafHandle 再判代次，schedule 会重复排队出第二帧）');
  clock.fireRaf(id3);
  ok(renders() === 2, '新轮第二次增量照常渲染');
  s.dispose();
}

section('调度器 r43 S03③：跨代旧兜底计时器到点丢弃——代次在武装时捕获（修复前回调执行时才读，旧计时器用新代次渲染）');
{
  const clock = makeClock();
  const { scheduler: s, renders } = makeFlushedScheduler(clock, 100, { clearTimer: () => {} }); // 替身：cancel 无效
  s.begin();
  s.flags.content = true;
  s.schedule(); // 武装 rAF + 兜底计时器（cancel 无效 → 到点仍会跑）
  s.end(); // gen+1（取消无效，计时器仍在时钟里）
  s.begin(); // 新轮：begin 清空标志
  s.flags.meta = true; // 新轮也有待渲染增量（此刻未调度）
  clock.advance(100); // 旧代兜底到点
  ok(renders() === 0, 'S03：旧代兜底回调跨代丢弃（修复前执行时才读 gen → 拿新代次接管渲染，旧回调污染新轮）');
  // 跨代丢弃后新轮的调度链路不受残留影响：正常武装 rAF + 兜底并渲染
  s.flags.meta = true;
  s.schedule();
  clock.fireRaf();
  ok(renders() === 1, '新轮自己的调度照常渲染');
  s.dispose();
}

section('调度器 r43 B08③：生产接线结构钉——scheduleAgentFlush 落地待渲染标志后才 schedule');
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'chat-ui.js'), 'utf8');
  const at = src.indexOf('function scheduleAgentFlush');
  ok(at > 0, 'scheduleAgentFlush 存在');
  const nextFn = src.indexOf('\n  function ', at + 10);
  const seg = src.slice(at, nextFn < 0 ? at + 600 : nextFn);
  ok(/flags\.content = true/.test(seg) && /flags\.meta = true/.test(seg) && /agentScheduler\.schedule\(\)/.test(seg),
    'B08：生产审批路径先落地待渲染标志再调度（修复后与 QA 手工步骤对齐，评审 B08 生产调用形态闭环）');
}

// ---------- §2 响应锁（验收 7f） ----------

section('响应锁：状态表三态与最多发送一次');
{
  const t = createPermRespondTable();
  eq(t.stateOf('p1'), 'open', '未登记请求默认 open');
  ok(t.actionable('p1'), 'open 可操作');
  ok(t.markSent('p1') === true, '首次占锁成功');
  eq(t.stateOf('p1'), 'sent', '已标 sent');
  ok(!t.markSent('p1'), '7f：已发送的请求二次占锁拒绝（最多发送一次）');
  ok(!t.actionable('p1'), 'sent 不可操作（结果未知保持锁定）');
  t.release('p1');
  eq(t.stateOf('p1'), 'open', 'release 后回到 open（桥侧 settled 收场释放）');
}

section('响应锁：旧 DOM 回调不能操作新会话 / 恢复核验期锁定');
{
  const t = createPermRespondTable();
  const liveTurn = { sessionId: 's:new', state: { permission: { requestId: 'p1' } } };
  const oldCard = { sessionId: 's:old', requestId: 'p1', at: liveTurn };
  ok(!canSendResponse(t, oldCard, liveTurn), '7f：旧回调持有旧 sessionId，不能操作新会话的请求');
  eq(t.stateOf('p1'), 'open', '被拒的占锁不落表（状态不被旧回调污染）');
  ok(canSendResponse(t, { sessionId: 's:new', requestId: 'p1', at: liveTurn }, liveTurn) === true,
    '身份一致 + open → 占锁发送');
  // 恢复核验期（S12）：一律 locked
  let verifying = true;
  const tv = createPermRespondTable({ verifying: () => verifying });
  eq(tv.stateOf('p9'), 'locked', '核验期 stateOf 一律 locked');
  ok(!tv.markSent('p9'), '核验期不发送');
  tv.lock('p9');
  verifying = false;
  eq(tv.stateOf('p9'), 'locked', '核验结束，显式 lock 的请求保持锁定');
  tv.release('p9');
  eq(tv.stateOf('p9'), 'open', 'release 解锁');
  tv.markSent('p2');
  tv.clear();
  eq(tv.stateOf('p2'), 'open', 'clear 清空全表（轮收尾：旧回调不能再对任何请求占锁）');
}

// ---------- B09：审批响应与恢复核验闭环（Codex R1 评审 B09） ----------

section('B09① canSendResponse 三重身份：会话 + 轮次 + 请求身份');
{
  const t = createPermRespondTable();
  const turn = { sessionId: 's:1', state: { permission: { requestId: 'p1' } } };
  const cap = { sessionId: 's:1', requestId: 'p1', at: turn }; // 建卡时钉住当轮对象
  ok(canSendResponse(t, cap, turn) === true, '三重身份一致 → 占锁发送');
  ok(!canSendResponse(t, cap, turn), '已 sent：二次点击拒绝（最多发送一次）');
  t.release('p1');
  // 请求身份：captured.requestId 不是当前挂着的请求（旧回调不能对别的请求占锁）
  ok(!canSendResponse(t, { sessionId: 's:1', requestId: 'pX', at: turn }, turn),
    'B09：请求身份不符（captured.requestId ≠ 当前单槽）→ 拒绝');
  // 当前槽空（卡已收场 / 已撤）：没有可应答的请求
  turn.state.permission = null;
  ok(!canSendResponse(t, { sessionId: 's:1', requestId: 'p1', at: turn }, turn),
    'B09：当前轮 permission 已收场（单槽空）→ 拒绝');
  // 轮身份：同会话，但轮对象已换代（重发 / 收尾后再起一轮）
  const turn2 = { sessionId: 's:1', state: { permission: { requestId: 'p1' } } };
  ok(!canSendResponse(t, { sessionId: 's:1', requestId: 'p1', at: turn2 }, turn),
    'B09：轮身份不符（captured.at ≠ 当轮对象）→ 拒绝');
  // 会话身份兜底 + 缺参保守拒绝
  ok(!canSendResponse(t, { sessionId: 's:old', requestId: 'p1', at: turn2 }, turn),
    'B09：会话身份不符 → 拒绝');
  ok(!canSendResponse(t, null, turn) && !canSendResponse(t, cap, null), 'B09：缺 captured / 缺当轮对象 → 保守拒绝');
}

section('B09② respond 占锁保持至权威结算（chat-ui 结构钉）');
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'chat-ui.js'), 'utf8');
  const at = src.indexOf('const respond = (outcome)');
  ok(at > 0, 'respond 闭包存在');
  const end = src.indexOf('notifyHostTask', at);
  const seg = src.slice(at, end);
  ok(!seg.includes('permRespond.release'), 'B09：respond 发送后不即时释放——结果未知保持锁定（权威结算才释放）');
  ok(seg.includes('canSendResponse(permRespond, captured, agentTurn)'), 'B09：占锁核对传当轮对象（三重身份）');
  ok(src.includes('at: agentTurn'), 'B09：建卡捕获钉住当轮对象（轮身份）');
  // 权威结算释放点 1：桥侧 settled 事件（handleAgentFrame 实时帧）
  const live = src.indexOf("frame.event.kind === 'permission_settled'");
  ok(live > 0, 'handleAgentFrame settled 分支存在');
  ok(src.slice(live, live + 300).includes('permRespond.release'), 'B09：桥侧 settled（权威结算）释放响应锁');
  // 权威结算释放点 2：补帧回放里的 settled（catchUp 循环）
  const loop = src.indexOf('拒过期帧');
  const loopEnd = src.indexOf('await recoverPermissions', loop);
  const loopSeg = src.slice(loop, loopEnd);
  ok(loopSeg.includes("kind === 'permission_settled'") && loopSeg.includes('permRespond.release'),
    'B09：补帧 settled 同步释放响应锁');
}

section('B09③ 恢复核验失败保持禁用（recoverPermissions 三态结果 + finally 分流）');
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'chat-ui.js'), 'utf8');
  const at = src.indexOf('async function recoverPermissions');
  ok(at > 0, 'recoverPermissions 存在');
  const end = src.indexOf('\n  // ---- 设置页', at);
  const seg = src.slice(at, end);
  ok(/return \{ status: 'failed'/.test(seg), 'B09：核验失败返回 failed（不再静默吞掉；R3-06 起对象形带 currentOpen）');
  ok(/return \{ status: 'ok'/.test(seg) && /return \{ status: 'unsupported'/.test(seg), 'B09：ok / unsupported 与 failed 三态可分（R3-06 起对象形）');
  const fin = src.indexOf('permRecoveryVerifying = false');
  const finSeg = src.slice(fin, fin + 1400); // R3-06：finally 注释加长，窗口随之放宽
  ok(finSeg.includes('permRespond.lock('), 'B09：核验未完成 → 显式 lock 保持禁用');
  ok(/recoveryResult\?\.status === 'ok'/.test(finSeg), 'B09：finally 按对账结果分流开放/禁用（R3-06：对象形 status）');
}

section('B09④ perm.recovery 覆盖当前有效审批：open 不受 sinceSeq 过滤 + 挤出兜底');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const p1 = hub.requestPermission(s, { title: '还挂着' }, { sessionCtx: ctx });
  const cardSeq = hub.replay(s, 0)[0].seq; // 发卡帧的 seq——UI 先 replay 推进 lastSeq 后 sinceSeq 已 ≥ 它
  const open = hub.recoveryRequests(s, null, cardSeq);
  eq(open.map((i) => i.state), ['open'], 'B09：open 审批不受 sinceSeq 过滤（当前有效审批必须补回）');
  eq(open[0].requestId, [...s.pending.keys()][0], 'B09：补回的正是这张挂着卡');
  // R3-06 口径取代 B09 旧 settled 过滤：respond 收场不发事件帧，按发卡 seq 滤 settled 会把
  // 已结算审批从权威快照里滤没（UI 把「对账 ok」当「桥侧确认还开着」，重新开放已结算的卡）
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  await p1;
  eq(hub.recoveryRequests(s, null, cardSeq).map((i) => i.state), ['settled'],
    'R3-06：已结算（respond 收场、无事件帧）进权威快照——不再按发卡 seq 滤没');
  eq(hub.recoveryRequests(s, null, cardSeq - 1).map((i) => i.state), ['settled'],
    'R3-06：快照口径与 sinceSeq 无关（完整有效审批集合）');
  // permLog 挤出兜底：open 登记被挤出登记簿时卡还挂着，从 pending 补回
  const p2 = hub.requestPermission(s, { title: '挤出后仍有效' }, { sessionCtx: ctx });
  const rid2 = [...s.pending.keys()][0];
  s.permLog.delete(rid2); // 模拟 PERM_LOG_LIMIT 溢出把 open 登记挤出
  const backstop = hub.recoveryRequests(s, null, s.seq);
  // R3-06：快照是完整有效审批集合——settled p1 也返回，挤出兜底的 open 照样补回（排序：登记簿在前、pending 兜底在后）
  eq(backstop.map((i) => i.state), ['settled', 'open'], 'B09：permLog 被挤出的 open 审批从 pending 兜底补回（R3-06 起 settled 同在快照）');
  eq(backstop[1].requestId, rid2, 'B09：兜底条目身份正确');
  hub.abortAllPermissions(ctx);
  await p2.catch(() => {});
}

section('B10①/R2-08 hook 独立中止进整轮撤销：排队卡收场 + 票据作废 + 后续审批按中止收场');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  // 第一张：grant 路径获批 → 票据在手（未消费，占着队列位）
  const pGrant = hub.requestPermissionWithGrant(ctx, { title: '页面执行' }, { actionRef: 'a1', tabId: 1 });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  const rGrant = await pGrant;
  ok(rGrant.ok === true, '第一张 allow 建票据');
  // 第二张：红线 hook 审批带自己的 hookSignal，排队中（票据占位）
  const hookAc = new AbortController();
  const pHook = hub.requestPermission(s, { title: '红线', redLine: true }, { sessionCtx: ctx, abortSignal: hookAc.signal });
  let hookResolved = false;
  pHook.then(() => { hookResolved = true; }).catch(() => {});
  await sleep(10);
  ok(!hookResolved, '第二张排队中未激活（票据占位）');
  ok(s.pending.size === 0, '活审批在位判定：pending 空、票据未消费');
  hookAc.abort(); // hook 独立中止（D5③）
  eq(await pHook, 'aborted', 'hook 中止 → 排队红线卡按中止收场');
  // 整轮撤销边界：该轮票据一并作废（评审复现：hook abort 后原 grant 仍核销成功）
  ok(hub.consumeGrant(ctx, rGrant.grantTicket, { actionRef: 'a1', tabId: 1 }) === false,
    'B10：hook 中止作废该轮票据——原 grant 不能再核销');
  eq(s.grants.size, 0, 'B10：票据从表中移除');
  // R2-08 评审：撤销必须是轮次级不可逆状态——abortQueued 删队列不留痕、ctxLive 在轮未结束时
  // 仍真，迟到的 meta 请求会重建开放队列、grant 可再核销（旧行为「照常激活」正是漏洞面）
  eq(await hub.requestPermission(s, { title: '后来的审批' }, { sessionCtx: ctx }), 'aborted',
    'R2-08：hook 中止撤销该轮后，迟到的新审批一律按中止收场（不重建开放队列）');
  eq(s.pending.size, 0, 'R2-08：零 pending（零审批）');
}

section('R2-08 撤销不可逆：hook 中止后同轮迟到 grant 请求零审批零事件、核销拒绝、下一轮不受影响');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const hookAc = new AbortController();
  const p1 = hub.requestPermissionWithGrant(ctx, { title: '第一张' }, { actionRef: 'a1', tabId: 1, abortSignal: hookAc.signal });
  ok(s.pending.size === 1, '第一张激活');
  hookAc.abort(); // hook 独立中止 → 整轮撤销（撤卡 + 作废票据 + 封闭队列 + 落不可逆标记）
  eq(await p1, { ok: false, outcome: 'aborted' }, '活审批按中止收场');
  const seqAtRevoke = s.seq;
  // 评审复现链：hook 中止不改原 turn 的 signal，ctxLive 仍真——迟到 meta 在旧实现里会
  // 重建开放队列并把 grant 变成可消费；R2-08 后注册检查按撤销标记直接收场
  const pLate = hub.requestPermissionWithGrant(ctx, { title: '迟到的 meta' }, { actionRef: 'a2', tabId: 1 });
  eq(await pLate, { ok: false, outcome: 'aborted' }, 'R2-08：迟到 grant 请求按中止收场（零审批零 do）');
  ok(s.pending.size === 0, 'R2-08：零 pending');
  ok(s.seq === seqAtRevoke, 'R2-08：零事件（不发卡、不发 settled——注册前检查静默收场）');
  ok(s.turnQueues.get(ctx.turnId) === undefined, 'R2-08：不重建开放队列');
  ok(s.grants.size === 0, 'R2-08：零票据');
  ok(hub.consumeGrant(ctx, 'g-forge', { actionRef: 'a2', tabId: 1 }) === false,
    'R2-08：撤销轮的核销一律拒绝（标记检查不依赖票据表状态）');
  // 标记按 turnId 记：下一轮（新 turnId）不受上一轮撤销影响
  s.turnSeq += 1;
  const ctx2 = { sessionId: s.id, turnId: s.turnSeq, signal: new AbortController().signal };
  s.turnCtx = ctx2;
  const p2 = hub.requestPermissionWithGrant(ctx2, { title: '下一轮' }, { actionRef: 'a', tabId: 1 });
  ok(s.pending.size === 1, 'R2-08：下一轮（新 turnId）照常激活');
  hub.abortAllPermissions(ctx2); // 清场
  eq(await p2, { ok: false, outcome: 'aborted' }, '清场');
}

section('B10② 过期票据核销失败立即推进队列');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const p1 = hub.requestPermissionWithGrant(ctx, { title: '第一张' }, { actionRef: 'a1', tabId: 1 });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  const r1 = await p1;
  ok(r1.ok === true, '第一张 allow 建票据');
  const p2 = hub.requestPermissionWithGrant(ctx, { title: '第二张' }, { actionRef: 'a2', tabId: 1 });
  ok(s.pending.size === 0, '票据未消费：第二张在队列（pending 0）');
  // 时钟推进 6 秒（评审复现）：票据过期（GRANT_TTL_MS=5000），核销被拒
  const origNow = Date.now;
  Date.now = () => origNow.call(Date) + 6000;
  let expiredRejected = false;
  try {
    expiredRejected = hub.consumeGrant(ctx, r1.grantTicket, { actionRef: 'a1', tabId: 1 }) === false;
  } finally { Date.now = origNow; }
  ok(expiredRejected, '过期票据核销拒绝');
  ok(s.pending.size === 1, 'B10：过期核销释放队列位——第二张立即出队激活（不卡队列）');
  hub.respondPermission(s, [...s.pending.keys()][0], 'deny');
  eq(await p2, { ok: false, outcome: 'deny' }, 'B10：出队后的卡正常收场');
}

// ---------- §3 桥侧 hub：迟到响应矩阵（验收 7g）+ 授权矩阵 ----------

// 起一个带不可变 turn 上下文的会话（模拟 server.runTurn 的捕获）
function makeTurn(hub) {
  const s = hub.create({ agentId: 'claude' });
  s.turnSeq += 1;
  const ac = new AbortController();
  const ctx = { sessionId: s.id, turnId: s.turnSeq, signal: ac.signal };
  s.turnCtx = ctx;
  return { s, ctx, ac };
}

section('hub：grant 正常链路——allow 建票据、同步核销恰一次');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const p = hub.requestPermissionWithGrant(ctx, { title: '点击「发布」' }, { actionRef: 'omx-1', tabId: 7 });
  const req = hub.replay(s, 0)[0].event;
  eq(req.kind, 'permission_request', '发卡事件');
  ok(typeof req.issuedTs === 'number' && typeof req.expiresTs === 'number' && req.expiresTs >= req.issuedTs,
    '第 7 条契约：permission_request 带 issuedTs/expiresTs');
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow'); // 用户点「允许」
  const r = await p;
  ok(r.ok === true && typeof r.grantTicket === 'string', 'allow → {ok:true, grantTicket}');
  eq(Object.keys(s.grants.get(r.grantTicket)), [...GRANT_FIELDS], '票据键序与 GRANT_FIELDS 逐字一致');
  const expected = { actionRef: 'omx-1', tabId: 7 };
  ok(hub.consumeGrant(ctx, r.grantTicket, expected) === true, '首次核销成功');
  ok(hub.consumeGrant(ctx, r.grantTicket, expected) === false, '二次核销失败（consumed）');
  ok(hub.consumeGrant(ctx, 'g999', expected) === false, '伪造票据核销失败');
  ok(hub.consumeGrant(ctx, r.grantTicket, { actionRef: 'omx-other', tabId: 7 }) === false, 'actionRef 不一致核销失败');
  ok(hub.consumeGrant(ctx, r.grantTicket, { actionRef: 'omx-1', tabId: 8 }) === false, 'tabId 不一致核销失败');
  hub.abortAllPermissions(ctx); // 清场（票据作废）
}

section('hub：字符串路径 allow 不建票据、队列位立即释放');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const pStr = hub.requestPermission(s, { title: '读页面' }, { sessionCtx: ctx });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  eq(await pStr, 'allow', '字符串路径返回 allow');
  ok(s.grants.size === 0, '字符串消费者的 allow 不建票据');
  const pGrant = hub.requestPermissionWithGrant(ctx, { title: '点击' }, { actionRef: 'a', tabId: 1 });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  const r = await pGrant;
  ok(r.ok === true, '字符串收场后队列位释放，grant 请求立即激活（不再等待）');
  hub.consumeGrant(ctx, r.grantTicket, { actionRef: 'a', tabId: 1 }); // 清场（释放队列位）
}

section('hub：验收 7h——同轮两个待审批，队列串行出队');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const p1 = hub.requestPermissionWithGrant(ctx, { title: '第一张' }, { actionRef: 'a1', tabId: 1 });
  const p2 = hub.requestPermissionWithGrant(ctx, { title: '第二张' }, { actionRef: 'a2', tabId: 1 });
  ok(s.pending.size === 1, '活审批在位时第二张入队不激活');
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow'); // 第一张 allow
  const r1 = await p1;
  ok(r1.ok === true, '第一张 allow 建票据');
  ok(s.pending.size === 0, '票据未消费：第二张仍在队列（不出队）');
  ok(hub.consumeGrant(ctx, r1.grantTicket, { actionRef: 'a1', tabId: 1 }) === true, '核销票据');
  ok(s.pending.size === 1, '票据核销 → 队列位释放，第二张立即出队激活');
  hub.respondPermission(s, [...s.pending.keys()][0], 'deny');
  eq(await p2, { ok: false, outcome: 'deny' }, '出队后的卡正常收场');
  // 消费票据后「新来的」请求也立即激活（活审批判定：挂起卡 或 未消费票据）
  const p3 = hub.requestPermissionWithGrant(ctx, { title: '第三张' }, { actionRef: 'a3', tabId: 1 });
  ok(s.pending.size === 1, '票据已消费、无挂起卡：新请求直接激活');
  hub.abortAllPermissions(ctx);
  eq(await p3, { ok: false, outcome: 'aborted' }, '清场');
}

section('hub：7g——取消后迟到允许，票据 0 次建立、核销 0 次成功');
{
  const hub = createHub();
  const { s, ctx, ac } = makeTurn(hub);
  const p = hub.requestPermissionWithGrant(ctx, { title: '点击' }, { actionRef: 'a', tabId: 1 });
  const seq0 = s.seq;
  ac.abort();
  hub.abortAllPermissions(ctx); // cancel / hook 中止接的同一撤销路径
  eq(await p, { ok: false, outcome: 'aborted' }, '挂起中的审批按中止收场');
  const settled = hub.replay(s, seq0).map((f) => f.event);
  const settledEv = settled.find((e) => e.kind === 'permission_settled');
  ok(settledEv && settledEv.reason === 'aborted', '补 permission_settled 作失效依据（前端撤卡）');
  ok(!hub.respondPermission(s, settledEv.requestId, 'allow'), '7g：取消后迟到的「允许」落不到任何条目');
  ok(s.grants.size === 0, '票据 0 次建立');
  ok(hub.consumeGrant(ctx, 'g1', {}) === false, '核销 0 次成功');
  // 撤销后同一上下文再注册：注册前检查直接按中止收场
  eq(await hub.requestPermissionWithGrant(ctx, { title: '再点' }, { actionRef: 'a', tabId: 1 }),
    { ok: false, outcome: 'aborted' }, 'signal 已 aborted：注册前检查拒绝，不挂 pending');
  ok(s.pending.size === 0, '未挂 pending');
}

section('hub：turn 结束（换代）后迟到允许——上下文核对拒绝');
{
  const hub = createHub();
  const t1 = makeTurn(hub);
  const p = hub.requestPermissionWithGrant(t1.ctx, { title: '点击' }, { actionRef: 'a', tabId: 1 });
  hub.abortAllPermissions(t1.ctx); // runTurn finally 撤审批
  eq(await p, { ok: false, outcome: 'aborted' }, 'T1 收尾撤销挂起审批');
  t1.s.turnSeq += 1; // T2 启动：换代
  const ctx2 = { sessionId: t1.s.id, turnId: t1.s.turnSeq, signal: new AbortController().signal };
  t1.s.turnCtx = ctx2;
  ok(!hub.respondPermission(t1.s, [...t1.s.permLog.keys()][0], 'allow'), 'turn 结束后迟到允许落不到条目（已收场）');
  // T1 的 meta 迟到遇 T2：用旧上下文注册 → 注册前检查按中止收场（引用不相等）
  eq(await hub.requestPermissionWithGrant(t1.ctx, { title: '旧轮点击' }, { actionRef: 'a', tabId: 1 }),
    { ok: false, outcome: 'aborted' }, 'T1 迟到请求遇 T2：上下文核对拒绝');
  ok(t1.s.pending.size === 0, '不挂 pending 不弹卡');
  const okP = hub.requestPermissionWithGrant(ctx2, { title: '新轮点击' }, { actionRef: 'a', tabId: 1 });
  ok(t1.s.pending.size === 1, 'T2 上下文正常激活');
  hub.abortAllPermissions(ctx2);
  eq(await okP, { ok: false, outcome: 'aborted' }, '清场');
}

section('hub：超时收场——普通 deny / 红线 timeout 定格文案');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const seq0 = s.seq;
  const pNormal = hub.requestPermission(s, { title: '普通' }, { sessionCtx: ctx, timeoutMs: 30 });
  const pRed = hub.requestPermission(s, { title: '红线', redLine: true, matched: ['验证码'], reason: '命中' },
    { sessionCtx: ctx, timeoutMs: 30 });
  eq(await pNormal, 'deny', '普通审批超时按 deny 收场');
  eq(await pRed, 'timeout', '红线审批超时按 timeout 收场');
  const settledEvs = hub.replay(s, seq0).map((f) => f.event).filter((e) => e.kind === 'permission_settled');
  ok(settledEvs.length === 2, '两张卡各补一条 settled 事件（可验证的失效依据）');
  eq(settledEvs.find((e) => e.message)?.message, REDLINE_TIMEOUT_TEXT, '红线超时事件带定格文案');
  ok(s.grants.size === 0, '超时不建票据');
  ok(hub.respondPermission(s, [...s.permLog.keys()][0], 'allow') === false, '已收场卡 respond 无效');
}

section('R2-09 grant 审批超时明确化：真实计时器 → outcome timeout（不再冒充用户拒绝）');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const seq0 = s.seq;
  const p = hub.requestPermissionWithGrant(ctx, { title: '点击' }, { actionRef: 'a', tabId: 1, timeoutMs: 30 });
  eq(await p, { ok: false, outcome: 'timeout' }, 'R2-09：grant 审批超时返回明确 timeout（旧值 deny 把超时冒充成用户拒绝）');
  const settledEvs = hub.replay(s, seq0).map((f) => f.event).filter((e) => e.kind === 'permission_settled');
  ok(settledEvs.length === 1 && settledEvs[0].reason === 'timeout', 'R2-09：settled 失效依据 reason=timeout');
  const rec = [...s.permLog.values()][0];
  ok(rec && rec.state === 'settled' && rec.settledOutcome === 'timeout',
    'R2-09：permLog settledOutcome=timeout（perm.recovery 权威状态不再冒充用户拒绝）');
  // 字符串路径普通审批维持 deny（旧字符串消费者的 deny 语义适配层）
  const pStr = hub.requestPermission(s, { title: '普通' }, { sessionCtx: ctx, timeoutMs: 30 });
  eq(await pStr, 'deny', 'R2-09：字符串路径普通审批超时维持 deny（适配层不变）');
}

section('hub：到期前批准、到期后消费——同步 Date.now 拒绝');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const p = hub.requestPermissionWithGrant(ctx, { title: '点击' }, { actionRef: 'a', tabId: 1, timeoutMs: 40 });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow'); // 到期内批准
  const r = await p;
  ok(r.ok === true, '批准成功建票据');
  ok(hub.consumeGrant(ctx, r.grantTicket, { actionRef: 'a', tabId: 1 }) === true, '到期内核销成功');
  // 票据过期后再消费（惰性过期：Date.now 现查）——短 TTL 审批的票据 expiresTs 取 min
  const p2 = hub.requestPermissionWithGrant(ctx, { title: '点击2' }, { actionRef: 'a2', tabId: 1, timeoutMs: 30 });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  const r2 = await p2;
  ok(r2.ok === true, '第二张批准建票据');
  await sleep(45); // 审批 30ms 到期 < GRANT_TTL 5s：票据此刻已过期
  ok(hub.consumeGrant(ctx, r2.grantTicket, { actionRef: 'a2', tabId: 1 }) === false,
    '到期后消费被同步 Date.now 拒绝（到期前批准、到期后消费的竞态封死）');
  ok(s.grants.get(r2.grantTicket) === undefined, '过期票据已惰性清理');
  hub.abortAllPermissions(ctx);
}

section('hub：排队条目 hook 独立中止——票据占位时静默落地（零事件）');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const pGrant = hub.requestPermissionWithGrant(ctx, { title: '建票' }, { actionRef: 'a', tabId: 1 });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  const r = await pGrant;
  ok(r.ok === true, '票据在手（占队列位）');
  const hook2 = new AbortController();
  const seq0 = s.seq;
  const p2 = hub.requestPermissionWithGrant(ctx, { title: '第二张' }, { actionRef: 'a', tabId: 1, abortSignal: hook2.signal });
  ok(s.pending.size === 0, '票据占位：第二张排队中');
  hook2.abort(); // 排队条目的 hook 超时
  eq(await p2, { ok: false, outcome: 'aborted' }, '排队条目按中止落地（静默，没发过卡）');
  ok(s.seq === seq0, '排队条目没发过卡：零事件（票据作废也不发事件）');
  eq(s.grants.size, 0, 'B10：占位的票据一并作废');
}

section('hub：hook 独立中止进整轮撤销（B10，TRD §3.3 D5③）——活审批一并收场');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const hook1 = new AbortController();
  const hook2 = new AbortController();
  const p1 = hub.requestPermissionWithGrant(ctx, { title: '第一张' }, { actionRef: 'a', tabId: 1, abortSignal: hook1.signal });
  const p2 = hub.requestPermissionWithGrant(ctx, { title: '第二张' }, { actionRef: 'a', tabId: 1, abortSignal: hook2.signal });
  const p3 = hub.requestPermissionWithGrant(ctx, { title: '第三张' }, { actionRef: 'a', tabId: 1 });
  ok(s.pending.size === 1, '第二、三张排队中');
  const seq0 = s.seq;
  hook2.abort(); // 排队条目的 hook 超时 → 整轮撤销（撤挂起审批 + 作废票据 + 封闭队列）
  eq(await p2, { ok: false, outcome: 'aborted' }, '排队条目按中止落地（静默，没发过卡）');
  eq(await p3, { ok: false, outcome: 'aborted' }, '同队其余条目一并按中止落地（原子封闭）');
  eq(await p1, { ok: false, outcome: 'aborted' }, 'B10：活审批也进整轮撤销——不再「不受影响」');
  ok(s.seq === seq0 + 1, 'B10：唯一事件是活审批的 settled 失效依据（排队条目仍零事件）');
  eq(s.pending.size, 0, 'B10：该轮审批全清');
}

section('hub：perm.recovery 状态源——只给发过的审批、形状逐字钉契约');
{
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const pFirst = hub.requestPermissionWithGrant(ctx, { title: '先收场' }, { actionRef: 'a', tabId: 1 });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  const rFirst = await pFirst;
  hub.consumeGrant(ctx, rFirst.grantTicket, { actionRef: 'a', tabId: 1 }); // 队列位释放
  const pGone = hub.requestPermission(s, { title: '已超时' }, { sessionCtx: ctx, timeoutMs: 20 });
  eq(await pGone, 'deny', '第二张激活后超时收场');
  const pOpen = hub.requestPermissionWithGrant(ctx, { title: '还开着' }, { actionRef: 'a', tabId: 1 });
  hub.requestPermissionWithGrant(ctx, { title: '还在排队' }, { actionRef: 'a', tabId: 1 }); // 排队：没发过卡不进登记
  let openResolved = false;
  pOpen.then(() => { openResolved = true; }).catch(() => {});
  await sleep(10);
  ok(!openResolved, '活审批 promise 仍挂起（未收场）');
  const items = hub.recoveryRequests(s, null, 0);
  eq(items.map((i) => i.state), ['settled', 'settled', 'open'], '恢复登记按发卡序，排队条目不在（没发过卡）');
  for (const item of items) {
    eq(Object.keys(item), [...PERM_RECOVERY_REQUEST_ITEM_FIELDS], `K5 item 字段逐字一致（${item.requestId}）`);
  }
  const byTurn = hub.recoveryRequests(s, ctx.turnId, 0);
  ok(byTurn.length === items.length, '同轮登记按 turnId 过滤后一致');
  eq(hub.recoveryRequests(s, null, s.seq).map((i) => i.state), ['settled', 'settled', 'open'],
    'R3-06：快照是完整有效审批集合——settled 全量返回（不按 seq 滤），仍开的审批照样在');
  hub.abortAllPermissions(ctx); // open 卡撤销 + 排队条目封闭落地
  await pOpen;
  const after = hub.recoveryRequests(s, null, 0);
  eq(after.map((i) => i.state), ['settled', 'settled', 'settled'], '撤销后全部 settled（无可操作旧卡）');
  ok(after.every((i) => ['allow', 'deny', 'timeout', 'aborted'].includes(i.settledOutcome)),
    'settledOutcome 是四种收场之一');
}

section('hub：字符串路径四消费者回归（无 sessionCtx 直通）');
{
  const hub = createHub();
  const s = hub.create({ agentId: 'claude' }); // 生产接线恒带 sessionCtx；无 ctx 是旧行为兼容面
  let p = hub.requestPermission(s, { title: 'a' });
  hub.respondPermission(s, [...s.pending.keys()][0], 'allow');
  eq(await p, 'allow', 'respond allow → allow');
  p = hub.requestPermission(s, { title: 'b' });
  hub.respondPermission(s, [...s.pending.keys()][0], 'deny');
  eq(await p, 'deny', 'respond deny → deny');
  p = hub.requestPermission(s, { title: 'c', redLine: true }, { timeoutMs: 20 });
  eq(await p, 'timeout', '超时 → timeout');
  p = hub.requestPermission(s, { title: 'd' }, { abortSignal: AbortSignal.abort() });
  eq(await p, 'aborted', '预中止信号 → aborted');
  eq(Object.keys(hub.recoveryRequests(s, null, 0)[0]), [...PERM_RECOVERY_REQUEST_ITEM_FIELDS],
    '登记形状同契约（对外投影剥内部 turnId/emitSeq）');
}

// ---------- §4 前端恢复链（验收 7d）+ K5 纯函数 ----------

section('恢复链：7d——撤销 / 超时 / turn 结束后无可操作旧卡（普通 + 红线）');
{
  // 普通卡 + 桥侧中止：settled 无 reason 定格 → 卡撤下（state.permission = null）
  const st1 = createTurnState();
  applyEvent(st1, { kind: 'permission_request', requestId: 'p1', title: '点击', issuedTs: 1, expiresTs: 2 });
  ok(st1.permission?.requestId === 'p1', '卡在画');
  applyEvent(st1, { kind: 'permission_settled', requestId: 'p1', outcome: 'deny', reason: 'aborted' });
  eq(st1.permission, null, '7d（普通×中止）：卡撤下，无可操作旧卡');
  // 红线卡 + 超时：定格已拒绝状态（不可操作）
  const st2 = createTurnState();
  applyEvent(st2, { kind: 'permission_request', requestId: 'p2', title: '内网地址', redLine: true, matched: ['192.168.1.1'], reason: 'r' });
  ok(st2.permission?.redLine === true, '红线卡带装饰');
  applyEvent(st2, { kind: 'permission_settled', requestId: 'p2', outcome: 'deny', reason: 'timeout', message: REDLINE_TIMEOUT_TEXT });
  eq(st2.permission.settled, { reason: 'timeout', message: REDLINE_TIMEOUT_TEXT }, '7d（红线×超时）：卡定格已拒绝，无可点按钮态');
  // turn 结束：stopReason 落地；残卡在中止 settled 后撤下
  const st3 = createTurnState();
  applyEvent(st3, { kind: 'permission_request', requestId: 'p3', title: 'x' });
  applyEvent(st3, { kind: 'turn_end', stopReason: 'interrupted' });
  eq(st3.stopReason, 'interrupted', 'turn 结束落地');
  applyEvent(st3, { kind: 'permission_settled', requestId: 'p3', outcome: 'deny', reason: 'aborted' });
  eq(st3.permission, null, '7d（turn 结束×中止）：卡撤下');
  // 别的 requestId 的 settled 不误撤当前卡
  applyEvent(st3, { kind: 'permission_request', requestId: 'p4', title: 'y' });
  applyEvent(st3, { kind: 'permission_settled', requestId: 'p9', outcome: 'deny', reason: 'aborted' });
  ok(st3.permission?.requestId === 'p4', '单槽保留：异 id settled 不动当前卡');
}

section('恢复链：recoveryApplyEvents 只补仍 open 且不在画的卡');
{
  const evs = recoveryApplyEvents([
    { requestId: 'p1', kind: 'normal', title: '还开着', issuedTs: 11, expiresTs: 22, state: 'open', settledOutcome: null },
    { requestId: 'p2', kind: 'normal', title: '已收场', state: 'settled', settledOutcome: 'deny' },
    { requestId: 'p3', kind: 'redline', title: '当前卡', state: 'open', settledOutcome: null },
    { requestId: '', kind: 'normal', title: '畸形', state: 'open', settledOutcome: null },
    null,
  ], 'p3');
  eq(evs.length, 1, '只补一张（settled 跳过不复活、当前卡跳过、畸形跳过）');
  eq(evs[0], { kind: 'permission_request', requestId: 'p1', title: '还开着', issuedTs: 11, expiresTs: 22 },
    '恢复事件形状：标题 + 时限，无 detail（K5 item 冻结无 detail）');
  const st = createTurnState();
  applyEvent(st, evs[0]); // 补事件经真实 applyEvent 落地：卡重建
  ok(st.permission?.requestId === 'p1' && st.permission.title === '还开着', '恢复卡经真 applyEvent 重建');
  ok(recoveryApplyEvents('x', null).length === 0, '非数组输入保守返回空');
}

section('恢复链：响应形状核对与单调序号');
{
  const good = { seq: 9, requests: [] };
  ok(isValidRecoveryResponse(good), '形状齐 → 通过');
  eq(Object.keys(good), [...PERM_RECOVERY_RESPONSE_FIELDS], '响应键序与契约逐字一致');
  ok(!isValidRecoveryResponse({ seq: 9 }), '缺 requests → 丢弃');
  ok(!isValidRecoveryResponse({ requests: [] }), '缺 seq → 丢弃');
  ok(!isValidRecoveryResponse({ seq: 9, requests: 'x' }), 'requests 非数组 → 丢弃');
  ok(!isValidRecoveryResponse(null), 'null → 丢弃');
  ok(!recoveryResponseIsStale({ seq: 5 }, 5), 'seq == lastSeq 不是过期帧（R2-07① 反转：恢复快照允许相等——replay 推进 lastSeq 后桥侧没有新事件是正常重连的常态，旧 <= 把有效审批永久锁住）');
  ok(recoveryResponseIsStale({ seq: 4 }, 5), 'seq < lastSeq 是过期帧');
  ok(!recoveryResponseIsStale({ seq: 6 }, 5), 'seq > lastSeq 接受');
  ok(!recoveryResponseIsStale({ seq: 'x' }, 5), 'seq 非数字不判过期（保守放行给形状核对兜底）');
}

section('R2-07 恢复链收严：sent 不被恢复释放 / unsupported 禁用 / 轮次引用捕获（chat-ui 结构钉）');
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'chat-ui.js'), 'utf8');
  const cuAt = src.indexOf('async function catchUpAgentTurn');
  ok(cuAt > 0, 'catchUpAgentTurn 存在');
  const cuEnd = src.indexOf('\n  // ---- 设置页', cuAt);
  const cuSeg = src.slice(cuAt, cuEnd);
  ok(cuSeg.includes('at: agentTurn, gen }'), 'R2-07③：catchUp 捕获轮次引用 at（不只 sessionId；S04-01：代次随捕获传给对账）');
  ok((cuSeg.match(/agentTurn !== captured\.at/g) || []).length >= 2, 'R2-07③：每个 await 后核对轮次引用（replay 与 recovery 两处）');
  ok(cuSeg.includes('agentTurn === captured.at && agentTurn?.sessionId === captured.sessionId'), 'R2-07③：finally 收尾按轮次引用核对（同会话换轮的新轮不被旧恢复收尾误伤）');
  ok(!/recoveryResult === 'ok' \|\| recoveryResult === 'unsupported'/.test(cuSeg), 'R2-07③：unsupported 不再进开放分支（TRD §3.3 保守禁用，旧桥无权威状态源不放开）');
  ok(cuSeg.includes('!permRespond.sentRaw(curReq)'), 'R2-07②：恢复收尾不释放 sent 锁（sent 只能由权威结算或轮收尾释放，桥侧仍 open 不洗掉已发送未知；S04-01：sent 判定走不受 verifying 遮蔽的原始查询）');
  const rpAt = cuSeg.indexOf('async function recoverPermissions');
  const rpSeg = cuSeg.slice(rpAt);
  ok(rpSeg.includes("req.state === 'settled'"), 'R2-07②：对账按 requestId 逐条处理——settled 是权威结算，逐条释放对应锁');
}

section('R3-06：respond 收场（无 settled 事件帧）的审批必须进权威快照——UI 据此撤当前卡');
{
  // 评审复现（真实 createHub）：桥发卡 p1 → 用户点「允许」（respondPermission 以
  // settledEvent=null 结算，不发事件帧）→ replay 永远只有发卡帧 → UI 带 lastSeq=发卡 seq
  // 来对账 → 旧口径按发卡 emitSeq 过滤 settled，p1 被滤没 → 快照为空 → UI 把「对账 ok」
  // 当「桥侧确认当前卡还开着」释放卡锁——已结算的失效旧卡重新可操作（违反验收 7d）
  const hub = createHub();
  const { s, ctx } = makeTurn(hub);
  const p = hub.requestPermission(s, { title: 'page_click', detail: 'x' }, { sessionCtx: ctx });
  const openFrame = hub.replay(s, 0).at(-1);
  const reqId = openFrame.event.requestId;
  const lastSeq = openFrame.seq; // UI replay 只推进到发卡帧
  hub.respondPermission(s, reqId, 'allow'); // 用户点「允许」：settledEvent=null，无事件帧
  eq(await p, 'allow', 'respond 收场');
  eq(hub.replay(s, 0).filter((f) => f.event.kind === 'permission_settled').length, 0,
    '评审复现前置：respond 收场不发 settled 事件帧（replay 永远只有发卡帧）');
  const items = hub.recoveryRequests(s, ctx.turnId, lastSeq); // 评审复现第 4 步：UI 携 lastSeq 对账
  const rec = items.find((i) => i.requestId === reqId);
  ok(!!rec, 'R3-06：已结算审批出现在权威快照（不再按发卡 emitSeq 滤没）');
  ok(rec?.state === 'settled' && rec?.settledOutcome === 'allow',
    'R3-06：结算状态与结果可辨——UI 合成收场事件撤卡，不把「对账 ok」当「桥侧确认还开着」');
  const items0 = hub.recoveryRequests(s, ctx.turnId, 0);
  ok(items0.length === items.length && items0.every((i, k) => i.requestId === items[k].requestId && i.state === items[k].state),
    'R3-06：快照 = 完整有效审批集合，口径与 sinceSeq 无关');
}

section('R3-06：权威结算合成事件形状与 render.js 分支兼容（无 reason → 撤卡）');
{
  const st = createTurnState();
  applyEvent(st, { kind: 'permission_request', requestId: 'p1', title: 'x' });
  applyEvent(st, { kind: 'permission_settled', requestId: 'p1', outcome: 'allow' }); // R3-06 合成形状
  eq(st.permission, null, 'R3-06：合成收场事件（无 reason、带 outcome）经 applyEvent 撤下当前卡——可操作旧卡消失');
}

section('R3-06：chat-ui 恢复对账结构钉——当前卡权威结算经真实 applyEvent 撤下 / 快照缺席不自动开放 / 恢复代次隔离');
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'chat-ui.js'), 'utf8');
  const cuAt = src.indexOf('async function catchUpAgentTurn');
  ok(cuAt > 0, 'catchUpAgentTurn 存在');
  const cuEnd = src.indexOf('\n  // ---- 设置页', cuAt);
  const cuSeg = src.slice(cuAt, cuEnd);
  ok(cuSeg.includes('const gen = ++permRecoveryGen'), 'R3-06：恢复操作记代次');
  ok(cuSeg.includes('if (gen === permRecoveryGen) permRecoveryVerifying = false'),
    'R3-06：只有当前代次的恢复操作能结束核验（旧恢复收尾不清新轮的核验开关——:878 无条件清除的修法）');
  ok(cuSeg.includes("recoveryResult?.status === 'ok'"), 'R3-06：对账结果升级为对象形（status + currentOpen）');
  ok(cuSeg.includes('recoveryResult.currentOpen === true'),
    'R3-06：自动开放加严——ok 且权威快照明确列当前请求为 open 才开放（缺席 / 已结算不算确认）');
  const rpAt = cuSeg.indexOf('async function recoverPermissions');
  const rpSeg = cuSeg.slice(rpAt);
  ok(rpSeg.includes("kind: 'permission_settled'"),
    'R3-06：当前卡被权威结算 → 合成真实收场事件（respond 收场无事件帧，replay 永远只有发卡帧）');
  ok((rpSeg.match(/applyEvent\(agentTurn\.state/g) || []).length >= 2,
    'R3-06：收场事件与补卡事件都经真实 applyEvent 落地（禁替身 UI 状态）');
  ok(rpSeg.includes('openIds.add(req.requestId)') && rpSeg.includes('openIds.has(finalReq)'),
    'R3-06：open 确认来自权威快照逐条判定（R4-05 起：收权威 open 集合，补卡落地后按最终当前请求判定）');
}

// R4-05 / S04-01 共用的真实组合夹具：catchUpAgentTurn / recoverPermissions 生产函数体切片 +
// 真 hub + 真响应锁 + 真 applyEvent（禁替身 UI 状态）。
// 评审 R4-05 复现：recoverPermissions 在补卡之前读 agentTurn.state.permission.requestId——
// 发卡帧被挤出 500 帧 replay 缓冲时本地无卡（curReq 空串），权威快照的 open 条目匹配不上，
// currentOpen 恒 false，catchUp 的 finally 把补回来的卡 lock 死（第一次恢复无法响应，
// 第二次恢复才解锁）。修法：从权威应答收集 open 集合，settled 释放与补卡事件全部落地后，
// 按最终 agentTurn.state.permission.requestId 判定开放；sent 不被自动解锁的约束不动。
// 提取方式：两个生产函数体原样切片，闭包自由变量经参数注入（全部真件或真 hub 代理）。
const uiSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'chat-ui.js'), 'utf8');
const cutUi = (startMark, endMark) => {
  const a = uiSrc.indexOf(startMark);
  const b = a > 0 ? uiSrc.indexOf(endMark, a) : -1;
  ok(a > 0 && b > a, `提取生产函数体：${startMark} → ${endMark.trim()}（切片标记在位）`);
  return uiSrc.slice(a, b);
};
const catchUpSrc = cutUi('async function catchUpAgentTurn', '\n  // 审批恢复对账');
const recoverSrc = cutUi('async function recoverPermissions', '\n  // ---- 设置页');
const makeWorld = async (title, opts = {}) => {
    // evict：真桥复现挤出（发卡 → 501 个填充事件把发卡帧推出 500 环形缓冲 → 权威快照仍返回 open）；
    // gates：replay / permRecovery 返回挂在 deferred 队列上待放行（S04-01 交错时序编排用）
    const evict = opts.evict !== false;
    const gates = opts.gates || null;
    if (gates) { gates.replay = []; gates.perm = []; }
    const hub = createHub();
    const { s, ctx } = makeTurn(hub);
    const cardPromise = hub.requestPermission(s, { title }, { sessionCtx: ctx });
    const cardReqId = [...s.pending.keys()][0];
    if (evict) {
      for (let i = 0; i < 501; i++) hub.emit(s, { kind: 'message_chunk', text: `填充 ${i}` });
      ok(hub.replay(s, 0).some((f) => f.event.kind === 'permission_request') === false,
        `「${title}」发卡帧已被挤出 replay 缓冲（本地无卡的前提成立）`);
      eq(hub.recoveryRequests(s, ctx.turnId, s.seq).map((r) => r.state), ['open'],
        `「${title}」权威快照仍确认该审批 open（桥侧真挂着）`);
    }
    // UI 侧起点：视图刚重载，已 replay 到最新但没有审批卡（evict=发卡帧在 replay 窗口之前
    // 就被挤出；gates=从头 replay，卡帧还在缓冲里，由第一次恢复的补帧落地）
    const agentTurn = {
      sessionId: s.id, lastSeq: evict ? s.seq : 0,
      state: createTurnState(), changed: {}, done: null, interrupt: null,
    };
    const agentClient = {
      replay: async (sessionId, fromSeq) => {
        if (gates) { const d = deferGate(); gates.replay.push(d); await d.p; }
        return { events: hub.replay(s, fromSeq) };
      },
      permRecovery: async (sessionId, _x, sinceSeq) => {
        if (gates) { const d = deferGate(); gates.perm.push(d); await d.p; }
        return {
          seq: s.seq,
          requests: hub.recoveryRequests(s, ctx.turnId, sinceSeq),
        };
      },
    };
    let flushes = 0;
    const factoryBody = [
      'const { agentClient, applyEvent, PERM_RECOVERY_UNSUPPORTED, isValidRecoveryResponse,',
      '  recoveryResponseIsStale, recoveryApplyEvents, createPermRespondTable } = deps;',
      'let agentTurn = deps.agentTurn;',
      'let permRecoveryGen = 0;',
      'let permRecoveryVerifying = false;',
      // 与 chat-ui.js:2339 同款接线：verifying 闭包读工厂内本地开关（核验期全锁）
      'const permRespond = createPermRespondTable({ verifying: () => permRecoveryVerifying });',
      catchUpSrc,
      recoverSrc,
      'return { run: catchUpAgentTurn, table: permRespond };',
    ].join('\n');
    const world = new Function('deps', 'scheduleAgentFlush', factoryBody)(
      {
        agentClient, applyEvent, PERM_RECOVERY_UNSUPPORTED,
        isValidRecoveryResponse, recoveryResponseIsStale, recoveryApplyEvents, createPermRespondTable,
        agentTurn,
      },
      () => { flushes += 1; },
    );
    if (!gates) await world.run(); // gates 模式由调用方按门控次序驱动（首跑内部自跑会死等没人放的门）
    return { s, cardReqId, cardPromise, permRespond: world.table, agentTurn, run: world.run, flushes, gates };
  };

  section('R4-05 发卡帧被挤出、首次恢复立即可响应（catchUpAgentTurn / recoverPermissions 生产函数体 × 真 hub × 真响应锁 × 真 applyEvent）');
  {
  for (const title of ['普通审批：点击「发布」按钮', '红线审批：在登录页点击「登录」']) {
    const w = await makeWorld(title);
    ok(w.agentTurn.state.permission?.requestId === w.cardReqId,
      `「${title}」恢复补卡落地——本地当前卡回到该审批（经真实 applyEvent）`);
    ok(w.permRespond.stateOf(w.cardReqId) === 'open',
      `「${title}」首次恢复即开放（修复前：finally 按 currentOpen=false 把补回的卡 lock，第二次恢复才解锁）`);
    ok(canSendResponse(w.permRespond, { sessionId: w.s.id, requestId: w.cardReqId, at: w.agentTurn }, w.agentTurn) === true,
      `「${title}」canSendResponse===true——恢复完成立即可应答（会话 / 轮次 / 请求三重身份在位）`);
    ok(w.s.pending.has(w.cardReqId) === true, `「${title}」桥侧审批仍挂起（补的是真 open 卡，不是替身）`);
    ok(w.flushes >= 2, `「${title}」对账与 finally 都调度了重渲染`);
    // 第二次对账：已发送的请求不被恢复流程复活（R2-07②不变量在挤出场景同样成立）
    await w.run();
    ok(w.permRespond.stateOf(w.cardReqId) === 'sent',
      `「${title}」第二次恢复不复活已发送的锁（sent 只能由权威结算释放）`);
  }
}

section('S04-01 同轮恢复交错：旧代次收尾不得在核验期动已 sent 的锁（真实组合 × 门控放行）');
{
  // 评审 S04-01 复现：gen 只护全局核验开关，release/lock 与 recoverPermissions 的状态写入
  // 不核代次。时序（门控精确编排）：#0 完整跑完（补帧落卡→对账→finally 开放）→
  // canSendResponse 建 sent 锁（UI 已发送、桥侧仍 open）→ #1（gen2）挂起在 permRecovery 门
  // → #2（gen3）启动即开核验（verifying=true，replay 门不放）→ 旧代次 #1 在核验期醒来收尾：
  // finally 分流不核代次、stateOf 被 verifying 遮蔽成 'locked'（读不出 sent）→ 按旧快照
  // currentOpen=true 把 sent 锁 release 掉 → #2 收尾后同一 p1 再次通过 canSendResponse。
  // 修法（评审建议三件套）：gen 入 captured、每个异步返回的状态写入前核代次、响应表提供
  // 不受 verifying 遮蔽的原始 sent 查询（sentRaw）。
  const g = await makeWorld('普通审批：点击「发布」按钮', { gates: {}, evict: false });
  const capture = () => ({ sessionId: g.s.id, requestId: g.cardReqId, at: g.agentTurn });
  // #0（gen1）：全链放行 → 补帧落卡 → 对账 → finally 开放
  const run0 = g.run(); await sleep(0); // #0 停在 replay 门
  g.gates.replay[0].go(); await sleep(0); // 补帧落地 → #0 停在 perm 门
  g.gates.perm[0].go(); await run0; // 对账 + finally 开放
  ok(g.agentTurn.state.permission?.requestId === g.cardReqId, 'S04-01：#0 补帧落卡——当前卡在位');
  eq(g.permRespond.stateOf(g.cardReqId), 'open', 'S04-01：#0 对账后开放');
  ok(canSendResponse(g.permRespond, capture(), g.agentTurn) === true,
    'S04-01：sent 锁建立（UI 已发送、桥侧仍 open）');
  eq(g.permRespond.stateOf(g.cardReqId), 'sent', 'S04-01：stateOf 确认 sent 在位');
  // #1（gen2）：挂起——先 replay 门（空帧：lastSeq 已到）再 perm 门
  const run1 = g.run(); await sleep(0);
  g.gates.replay[1].go(); await sleep(0);
  // #2（gen3）：启动即开核验窗口（同步段置 verifying=true），replay 门暂不放
  const run2 = g.run(); await sleep(0);
  ok(g.gates.replay.length === 3 && g.gates.perm.length === 2,
    'S04-01：门控队列按启动次序排队（#0 已走完、#1 停在 perm 门、#2 停在 replay 门）');
  // 旧代次 #1 在 #2 核验期醒来：
  g.gates.perm[1].go(); await run1;
  // 收尾 #2：放行全链（核验结束、当前代次的分流落地）
  g.gates.replay[2].go(); await sleep(0);
  g.gates.perm[2].go(); await run2;
  ok(canSendResponse(g.permRespond, capture(), g.agentTurn) === false,
    'S04-01：同一 p1 不能再次通过 canSendResponse（修复前：旧收尾在核验期把 sent 锁 release，#2 收尾后二次发送得手）');
  ok(g.permRespond.sentRaw(g.cardReqId) === true,
    'S04-01：原始 sent 查询不受 verifying 遮蔽——sent 锁全程在位');
  ok(g.s.pending.has(g.cardReqId) === true, 'S04-01：桥侧审批仍挂起（交错全程无 respond）');
}

section('R2-08 撤销不可逆：turn.js 撤销标记结构钉（落一处、查四处）');
{
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'bridge', 'turn.js'), 'utf8');
  ok(src.includes('revokedTurns: new Set()'), 'R2-08：session 建轮次级撤销标记容器');
  ok((src.match(/revokedTurns\.add\(/g) || []).length === 1
    && /abortAllPermissions[\s\S]*?revokedTurns\.add\(sessionCtx\.turnId\)/.test(src),
    'R2-08：标记只在 abortAllPermissions 落（唯一撤销路径：cancel / hook 中止 / finally 同入口）');
  ok((src.match(/revokedTurns\.has\(turnId\)/g) || []).length === 2,
    'R2-08：注册（registerApproval）与出队（drainQueue）两处按 turnId 查标记');
  ok((src.match(/revokedTurns\.has\(entry\.turnId\)/g) || []).length === 1,
    'R2-08：激活（activate）查标记——queued → open 之间撤销也收场');
  ok((src.match(/revokedTurns\.has\(sessionCtx\.turnId\)/g) || []).length === 1,
    'R2-08：核销（consumeGrant）查标记——三处统一检查之核销');
}

section('恢复链：契约常量两端一致（扩展权威源 = 桥侧镜像）');
{
  const bridge = await import('../bridge/agents/contracts.js');
  eq([...TURN_CONTEXT_FIELDS], [...bridge.TURN_CONTEXT_FIELDS], 'TURN_CONTEXT_FIELDS 两端一致');
  eq([...PERM_RECOVERY_REQUEST_FIELDS], [...bridge.PERM_RECOVERY_REQUEST_FIELDS], 'PERM_RECOVERY_REQUEST_FIELDS 两端一致');
  eq([...PERM_RECOVERY_RESPONSE_FIELDS], [...bridge.PERM_RECOVERY_RESPONSE_FIELDS], 'PERM_RECOVERY_RESPONSE_FIELDS 两端一致');
  eq([...PERM_RECOVERY_REQUEST_ITEM_FIELDS], [...bridge.PERM_RECOVERY_REQUEST_ITEM_FIELDS], 'ITEM_FIELDS 两端一致');
  eq({ ...PERM_RECOVERY_UNSUPPORTED }, { ...bridge.PERM_RECOVERY_UNSUPPORTED }, 'UNSUPPORTED 信号两端一致');
  ok(bridge.GRANT_TTL_MS === 5000, 'GRANT_TTL_MS=5000（票据不延长原审批有效期的上限）');
}

// ---------- §5 client.permRecovery：bad-op → unsupported 翻译（假 ws 注入单例） ----------

section('client.permRecovery：请求形状、bad-op 翻译、正常响应');
{
  const client = getAgentClient({});
  const sent = [];
  const reply = (m, body) => queueMicrotask(() => client._onMessage(JSON.stringify({ id: m.id, ...body })));
  client._ws = {
    readyState: 1, // WebSocket.OPEN
    send(raw) {
      const m = JSON.parse(raw);
      sent.push(m);
      reply(m, { ok: false, error: { code: 'bad-op', message: 'unknown op: perm.recovery' } }); // 旧桥
    },
  };
  eq(await client.permRecovery('s:abc', null, 5), { ...PERM_RECOVERY_UNSUPPORTED },
    '旧桥 bad-op → 翻译成 PERM_RECOVERY_UNSUPPORTED（保守降级信号）');
  eq(sent[0].op, 'perm.recovery', 'op 名逐字一致');
  eq(Object.keys(sent[0].params), PERM_RECOVERY_REQUEST_FIELDS.filter((k) => k !== 'op'),
    '请求参数键与契约逐字一致（op 在帧顶、其余在 params）');
  eq(sent[0].params.turnId, null, 'turnId 缺省传 null（全会话口径）');
  client._ws.send = (raw) => { // 新桥正常响应
    const m = JSON.parse(raw);
    sent.push(m);
    reply(m, { ok: true, result: { seq: 9, requests: [{ requestId: 'p1', state: 'open' }] } });
  };
  eq(await client.permRecovery('s:abc', 3, 7), { seq: 9, requests: [{ requestId: 'p1', state: 'open' }] },
    '新桥正常响应原样返回');
  ok(sent[1].params.turnId === 3 && sent[1].params.sinceSeq === 7, 'turnId / sinceSeq 透传');
  client._ws = null;
}

// ---------- 汇总 ----------

clearInterval(keepAlive);
console.log(`\n全部通过：${passed} 项断言（${groups.length} 个组）`);
