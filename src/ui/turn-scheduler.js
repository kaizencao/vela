// 轮次渲染调度器（r43 B 包；r43 B08/S03 修复）：把「本轮增量何时上屏」收敛成一个可注入、离线可测的纯逻辑件。
// 修复的问题面：rAF 在隐藏页面（页内聊天卡收起 / 隐藏 iframe / 后台侧边栏）暂停，事件照常
// 到达但 flush 永不执行；正文兜底计时器与 pending 标志散在模块层，轮与轮之间残留。
// 行为契约（TRD §3.3 调度器 / PRD 验收 7a-c,e；B08/S03 增补）：
//   首次调度即竞速（B08）——schedule() 同时排 rAF 与兜底计时器：隐藏页 rAF 悬挂时兜底到点
//   接管渲染，审批元数据（permission_request）只经 scheduleAgentFlush 也能上屏，不依赖
//   flush 先跑过一次；
//   竞速去重——同一时刻至多一个 rAF 回调在途，schedule() 多次调用只渲染一次（7b）；
//   旧回调隔离——begin()/end()/dispose() 之后迟到的 rAF / 兜底计时器回调一律丢弃，不碰
//   新轮状态（7e）；代次在武装时捕获，回调先核对代次再动共享句柄（S03：旧回调不得把新轮
//   在途句柄抹成空闲）；
//   teardown 幂等——end()/dispose() 连调任意次不炸、不复活句柄；
//   可见性注销——dispose() 时注销可见性监听，注销的正是注册时的同一函数引用（S03）；
//   回前台补渲染（7c）——页面重新可见且队列无在途回调时立即 flush；有在途 rAF 时不重复排，
//   但也不再干等——武装兜底竞速（B08：悬挂 rAF 不吞掉回前台后的补渲染）。
// rAF 永不回调的兜底（7a）：兜底计时器照走接管 → 直渲；真 rAF 不可用时调用方可注入 timer
// 式 raf（如 setTimeout(cb, 16)），调度逻辑不变。
// DOM 零依赖：raf / timer / onVisible 等全部注入，Node 单测用假时钟直驱。

export function createTurnScheduler({
  raf = (cb) => requestAnimationFrame(cb),
  cancelRaf = (h) => cancelAnimationFrame(h),
  timer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = (h) => clearTimeout(h),
  // 注册「页面变为可见」的回调：cb 在每次回到可见时被调用；返回句柄供 offVisible 注销。
  // S03：返回的必须是 addEventListener 注册的同一引用——此前包装器把原回调存进 _omRaw、
  // 注销时传 _omRaw，监听器永不移除
  onVisible = (cb) => {
    const fn = () => { if (!document.hidden) cb(); };
    document.addEventListener('visibilitychange', fn);
    return fn;
  },
  offVisible = (fn) => { if (fn) document.removeEventListener('visibilitychange', fn); },
  now = () => Date.now(),
  bodyMs = 0, // 正文节流窗口（毫秒）；0 = 关闭正文兜底计时器
  catchupMs = bodyMs, // 兜底竞速窗口（毫秒）；默认跟正文节流窗一致；0 = 不武装兜底计时器
  flush = () => {}, // 渲染步（chat-ui 提供）；调度器只决定何时调用
} = {}) {
  let rafHandle = 0;
  let fallbackHandle = 0; // 兜底竞速计时器（schedule 武装；scheduleBodyCatchup 复用同一条）
  let gen = 0; // 轮代次：begin/end 各 +1，旧代回调一律丢弃（旧回调隔离）
  let disposed = false;
  let lastBodyAt = 0;
  let visibleHandle = null;
  // 共享 pending 标志（纳入轮生命周期：begin 清零）
  const flags = { content: false, thought: false, steps: false, meta: false };

  const stale = (g) => disposed || g !== gen;

  function cancelInFlight() {
    if (rafHandle) { try { cancelRaf(rafHandle); } catch { /* 替身句柄 */ } rafHandle = 0; }
    if (fallbackHandle) { try { clearTimer(fallbackHandle); } catch { /* 替身句柄 */ } fallbackHandle = 0; }
  }

  function anyPending() {
    return flags.content || flags.thought || flags.steps || flags.meta;
  }

  // 兜底竞速（B08）：schedule 首次调度即武装；scheduleBodyCatchup（正文节流后的补渲染）
  // 复用同一条。代次在武装时捕获（S03），回调先核对代次再动共享句柄
  function armFallback() {
    if (disposed || catchupMs <= 0 || fallbackHandle) return;
    const g = gen;
    fallbackHandle = timer(() => {
      if (stale(g)) return; // S03：旧回调不碰共享句柄（cancel 替身无效时迟到的回调也安全）
      fallbackHandle = 0;
      // 竞速已被 rAF 赢且无积压增量：什么都不做，只渲染一次（7b）
      if (!anyPending()) return;
      // 兜底直渲（7a）：rAF 在途（隐藏页永不回调）或节流窗到点有积压时，不再等 rAF——
      // 接管渲染链路直接 flush；孤儿 rAF 回调稍后落地只是幂等空转（flush 消费 pending 标志）
      rafHandle = 0;
      flush();
    }, catchupMs);
  }

  // 请求一次渲染：竞速去重（rAF 在途就不再排队）；回调落地时核对代次。
  // B08：首次调度即同时武装兜底计时器——隐藏页 rAF 悬挂时兜底到点接管，审批元数据
  //（permission_request 只经 scheduleAgentFlush）也能上屏
  function schedule() {
    if (disposed) return;
    if (!rafHandle) {
      const g = gen;
      rafHandle = raf(() => {
        // S03：先核对代次再动共享句柄——旧回调（cancel 替身无效等）不得把新轮在途
        // 句柄抹成空闲（抹掉后竞速去重失效，会重复排队出第二帧）
        if (stale(g)) return;
        rafHandle = 0;
        flush();
      });
    }
    armFallback();
  }

  // 正文兜底：flush 因节流窗口没渲染正文时把增量并回 pending，安排一次补渲染
  //（B08 起与 schedule 的兜底竞速共用同一条计时器）
  function scheduleBodyCatchup() {
    armFallback();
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
  // rAF 刚恢复也可能还没排上，flush 消费 pending 标志，空转无害）。
  // B08：有在途 rAF 时不重复排，但也不再干等——隐藏页的 rAF 可能悬挂到永不回调，
  // 武装兜底竞速，回前台后的补渲染不被悬挂句柄吞掉
  visibleHandle = onVisible(() => {
    if (disposed) return;
    if (rafHandle) { armFallback(); return; }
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
