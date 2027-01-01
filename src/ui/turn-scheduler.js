// 轮次渲染调度器（r43 B 包）：把「本轮增量何时上屏」收敛成一个可注入、离线可测的纯逻辑件。
// 修复的问题面：rAF 在隐藏页面（页内聊天卡收起 / 隐藏 iframe / 后台侧边栏）暂停，事件照常
// 到达但 flush 永不执行；正文兜底计时器与 pending 标志散在模块层，轮与轮之间残留。
// 四条行为契约（TRD §3.3 调度器 / PRD 验收 7a-c,e）：
//   竞速去重——同一时刻至多一个 rAF 回调在途，schedule() 多次调用只渲染一次（7b）；
//   旧回调隔离——begin()/end()/dispose() 之后迟到的 rAF / 计时器回调一律丢弃，不碰新轮状态（7e）；
//   teardown 幂等——end()/dispose() 连调任意次不炸、不复活句柄；
//   可见性注销——dispose() 时注销可见性监听；页面重新可见且队列无在途回调时自动补一次
//   flush（7c：回前台后无需等下一条消息即可渲染）。
// rAF 永不回调的兜底（7a）：正文兜底计时器照走 scheduleBodyCatchup → schedule；真 rAF 不可用
// 时调用方可注入 timer 式 raf（如 setTimeout(cb, 16)），调度逻辑不变。
// DOM 零依赖：raf / timer / onVisible 等全部注入，Node 单测用假时钟直驱。

export function createTurnScheduler({
  raf = (cb) => requestAnimationFrame(cb),
  cancelRaf = (h) => cancelAnimationFrame(h),
  timer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = (h) => clearTimeout(h),
  // 注册「页面变为可见」的回调：cb 在每次回到可见时被调用；返回句柄供 offVisible 注销
  onVisible = (cb) => {
    const fn = () => { if (!document.hidden) cb(); };
    fn._omRaw = cb;
    document.addEventListener('visibilitychange', fn);
    return fn;
  },
  offVisible = (fn) => { if (fn?._omRaw) document.removeEventListener('visibilitychange', fn._omRaw); },
  now = () => Date.now(),
  bodyMs = 0, // 正文节流窗口（毫秒）；0 = 关闭正文兜底计时器
  flush = () => {}, // 渲染步（chat-ui 提供）；调度器只决定何时调用
} = {}) {
  let rafHandle = 0;
  let bodyHandle = 0;
  let gen = 0; // 轮代次：begin/end 各 +1，旧代回调一律丢弃（旧回调隔离）
  let disposed = false;
  let lastBodyAt = 0;
  let visibleHandle = null;
  // 共享 pending 标志（纳入轮生命周期：begin 清零）
  const flags = { content: false, thought: false, steps: false, meta: false };

  const stale = (g) => disposed || g !== gen;

  function cancelInFlight() {
    if (rafHandle) { try { cancelRaf(rafHandle); } catch { /* 替身句柄 */ } rafHandle = 0; }
    if (bodyHandle) { try { clearTimer(bodyHandle); } catch { /* 替身句柄 */ } bodyHandle = 0; }
  }

  function anyPending() {
    return flags.content || flags.thought || flags.steps || flags.meta;
  }

  function runBodyCatchup() {
    bodyHandle = 0;
    const g = gen;
    if (stale(g)) return; // 旧回调隔离
    // 竞速已被 rAF 赢且无积压增量：什么都不做，只渲染一次（7b）
    if (!anyPending()) return;
    // 兜底直渲（7a）：rAF 在途（隐藏页永不回调）或节流窗到点有积压时，不再等 rAF——
    // 接管渲染链路直接 flush；孤儿 rAF 回调稍后落地只是幂等空转（flush 消费 pending 标志）
    rafHandle = 0;
    flush();
  }

  // 请求一次渲染：竞速去重（已在途就不再排队）；回调落地时核对代次
  function schedule() {
    if (disposed || rafHandle) return;
    const g = gen;
    rafHandle = raf(() => {
      rafHandle = 0;
      if (stale(g)) return; // 旧回调隔离：代次已过 / 已销毁，不碰新轮
      flush();
    });
  }

  // 正文兜底：flush 因节流窗口没渲染正文时把增量并回 pending，安排一次补渲染
  function scheduleBodyCatchup() {
    if (disposed || bodyMs <= 0 || bodyHandle) return;
    bodyHandle = timer(runBodyCatchup, bodyMs);
  }

  // 正文节流判定（chat-ui flush 用）：stopReason 收尾轮不受窗口限制，由调用方短路
  function shouldRenderBodyNow() {
    return bodyMs <= 0 || now() - lastBodyAt >= bodyMs;
  }

  function noteBodyRendered() { lastBodyAt = now(); }

  // 轮开始：清标志与正文时间，作废上一轮在途回调（旧回调隔离）
  function begin() {
    if (disposed) return;
    gen += 1;
    cancelInFlight();
    flags.content = flags.thought = flags.steps = flags.meta = false;
    lastBodyAt = 0;
  }

  // 轮结束（幂等）：作废在途回调、清标志；调度器本体可复用（下一轮 begin）
  function end() {
    if (disposed) return;
    gen += 1;
    cancelInFlight();
    flags.content = flags.thought = flags.steps = flags.meta = false;
  }

  // 永久销毁（幂等）：注销可见性监听（可见性注销），之后一切调度一律丢弃
  function dispose() {
    if (disposed) return;
    disposed = true;
    gen += 1;
    cancelInFlight();
    if (visibleHandle) { try { offVisible(visibleHandle); } catch { /* 替身 */ } visibleHandle = null; }
    flags.content = flags.thought = flags.steps = flags.meta = false;
  }

  // 页面重新可见：无在途回调就直接补一次渲染（7c——回前台立即见，不等下一帧；
  // rAF 刚恢复也可能还没排上，flush 消费 pending 标志，空转无害）
  visibleHandle = onVisible(() => {
    if (disposed || rafHandle) return;
    flush();
  });

  return {
    flags,
    schedule,
    scheduleBodyCatchup,
    shouldRenderBodyNow,
    noteBodyRendered,
    begin,
    end,
    dispose,
    anyPending,
    get disposed() { return disposed; },
    get generation() { return gen; },
  };
}
