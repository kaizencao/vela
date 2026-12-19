// 多窗口占用提示（TRD §4.5，第十八轮）：一个界面跑任务时在 chrome.storage.session 登记
// omOccupancy:<对话 id> → { viewId, updatedAt }，任务期间每 5 秒心跳刷新 updatedAt；
// 别的界面看到 15 秒内有心跳就把该会话设成只读并常驻提示「这个对话正在另一个窗口使用」。
// 任务结束 / 页面关闭立即清键；页面崩溃心跳停更，15 秒后过期自动解除（5 秒巡检兜底）。
// 不做自动合并：两视图几乎同时点发送的竞窗按既有 last-writer-wins 落盘（TRD 认可「先占住」）。
//
// 纪律（沿用十七轮 doctrine）：心跳是标记不是锁，是优化不是正确性依赖——
//   - 登记只给别的视图看，不挡登记视图自己的任何写入（viewId 相同永不拦自己）；
//   - chrome.storage.session 不可用 / 键值损坏 / 读写失败：占用功能整体静默不生效，
//     绝不因为占用检查挡住正常使用（判定按「没被占用」收口）；
//   - 只读守卫挂在视图的写入口（chat-ui.js），不在存储层拦截。
//
// 零依赖、不碰 DOM；Node 单测（scripts/test-occupancy-unit.mjs）往 globalThis.chrome 装假
// storage.session（scripts/lib/storage-test-util.mjs 的 session 区，带 onChanged 事件注入）。

export const OCCUPANCY_PREFIX = 'omOccupancy:';

// 心跳间隔（TRD：每 5 秒更新一次）与过期时长（TRD：15 秒内有心跳才算占用）
export const OCCUPANCY_HEARTBEAT_MS = 5000;
export const OCCUPANCY_STALE_MS = 15000;
// 兜底巡检间隔：崩溃没有存储事件可听，靠它把「过期解除」推进界面（有登记 / 有缓存时才干活）
export const OCCUPANCY_SWEEP_MS = 5000;

// 常驻提示条文案（TRD 原文，逐字钉在单测里；不可手动关闭，解除自动消失）
export const OCCUPANCY_BANNER_TEXT = '这个对话正在另一个窗口使用';
// 拦下的写操作（改名 / 删除 / 切引擎 / 换模型 / 发送…）的 toast 原因
export const OCCUPANCY_TOAST_BLOCKED = '这个对话正在另一个窗口使用，暂时不能修改';
// pendingTask 自动消费被占用拦下时的 toast（保留任务不消费，与「未配供应商保留任务」同语义）
export const OCCUPANCY_TOAST_TASK = '这个对话正在另一个窗口使用，任务没有自动执行，稍后可手动发送';

export function occupancyKey(convId) { return OCCUPANCY_PREFIX + String(convId || ''); }

// 是不是占用的 session 键（前缀匹配；前缀以外的键一律不认）
export function isOccupancyKey(key) { return typeof key === 'string' && key.startsWith(OCCUPANCY_PREFIX); }

export function convIdOfKey(key) { return isOccupancyKey(key) ? key.slice(OCCUPANCY_PREFIX.length) : ''; }

// 键值归一：只认 { viewId: 非空字符串, updatedAt: 有限数字 }；旧值 / 垃圾 / 缺字段一律当没有登记
export function parseOccupancy(v) {
  if (!v || typeof v !== 'object') return null;
  const viewId = typeof v.viewId === 'string' ? v.viewId : '';
  const updatedAt = Number(v.updatedAt);
  if (!viewId || !Number.isFinite(updatedAt)) return null;
  return { viewId, updatedAt };
}

// 唯一判定：记录有效 + viewId 不是本视图 + now 距 updatedAt 不足 15 秒 → 被别的界面占用。
// 记录缺失 / 损坏按「没被占用」算（降级全放行）；now / staleMs 可注入（单测钉 14.9s / 15.1s
// 边界与崩溃过期解除，不用真等 15 秒）
export function isOccupancyFresh(rec, { viewId, now, staleMs = OCCUPANCY_STALE_MS } = {}) {
  const r = parseOccupancy(rec);
  if (!r) return false;
  if (r.viewId === viewId) return false;
  const t = Number.isFinite(now) ? now : Date.now();
  return t - r.updatedAt < staleMs;
}

// 视图实例 id：uuid（每个视图实例启动时生成；crypto 不可用时退随机串，只要求实例内唯一）
export function makeViewId() {
  try { if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID(); } catch { /* 继续走回退 */ }
  return `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// 每个视图实例一份的占用观测器。hold/release 管本视图的任务登记（引用计数，嵌套持有安全）；
// cache 跟踪 session 存储里见过的全部占用登记（初始读 + onChanged 增量），isOccupied 对任何
// 会话同步判定（过期在判定时现算，不需要失效通知）；sweep 只负责把「崩溃过期」的解除推给界面。
// 所有 chrome.storage.session 访问都包 try/catch：不可用时整体静默降级（hold 退 no-op、判定恒 false）。
export function createOccupancyWatch({
  viewId = makeViewId(),
  heartbeatMs = OCCUPANCY_HEARTBEAT_MS,
  sweepMs = OCCUPANCY_SWEEP_MS,
  staleMs = OCCUPANCY_STALE_MS,
  onStateChange,
} = {}) {
  const held = new Map(); // convId → { count, timer }：本视图正在跑任务的会话（引用计数）
  const cache = new Map(); // convId → 原始记录：session 存储里见过的占用登记（含自己写的）
  const lastSent = new Map(); // convId → 上次通报给 onStateChange 的占用态：只在翻转时回调
  let sweepTimer = 0;
  let stopped = false;

  const session = () => {
    try { return globalThis.chrome?.storage?.session || null; } catch { return null; }
  };
  const judge = (convId) => isOccupancyFresh(cache.get(convId), { viewId, now: Date.now(), staleMs });

  function notify(convId, occupied) {
    if (lastSent.get(convId) === occupied) return;
    // 首次观察：空态不通报（省一遍启动回调），占用态要通报（打开页面就该看到占用条）
    if (!lastSent.has(convId) && !occupied) { lastSent.set(convId, false); return; }
    lastSent.set(convId, occupied);
    try { onStateChange?.(convId, occupied); } catch { /* 回调异常不外泄 */ }
  }

  // 启动读一遍：session 存储里已有的登记装进 cache 并对占用中的会话通报（打开页面的瞬间就能看到占用条）
  async function refresh() {
    const sess = session();
    if (!sess?.get) return;
    try {
      const all = await sess.get(null);
      for (const [k, v] of Object.entries(all || {})) {
        if (!isOccupancyKey(k)) continue;
        const id = convIdOfKey(k);
        cache.set(id, v);
        notify(id, judge(id));
      }
    } catch { /* session 存储不可用：静默降级 */ }
  }

  try {
    session()?.onChanged?.addListener((changes) => {
      for (const [k, ch] of Object.entries(changes || {})) {
        if (!isOccupancyKey(k)) continue;
        const id = convIdOfKey(k);
        if (ch.newValue === undefined) cache.delete(id);
        else cache.set(id, ch.newValue);
        notify(id, judge(id));
      }
    });
  } catch { /* 事件源不可用：还有巡检兜底 */ }

  // 占用登记：首个 hold 立即写登记并起心跳（每 5s 刷 updatedAt）；引用计数归零即清键停心跳。
  // 会话写不进去（session 不可用）时退 no-op 句柄——不挡本视图任务，占用功能对别人失效而已
  function hold(convId) {
    const id = String(convId || '');
    if (!id || stopped) return { release() {} };
    const entry = held.get(id) || { count: 0, timer: 0 };
    entry.count += 1;
    held.set(id, entry);
    if (entry.count === 1) {
      const beat = () => {
        const sess = session();
        if (!sess?.set) return;
        try { sess.set({ [occupancyKey(id)]: { viewId, updatedAt: Date.now() } }).catch(() => { /* 已失效 */ }); } catch { /* 上下文已失效 */ }
      };
      beat(); // 首个登记立即写（对方 ≤10s 内就要看到）
      entry.timer = setInterval(beat, heartbeatMs);
    }
    let done = false;
    return {
      release() {
        if (done) return;
        done = true;
        const e = held.get(id);
        if (!e) return; // releaseAll 已收过：不重复删键
        e.count -= 1;
        if (e.count > 0) return;
        if (e.timer) clearInterval(e.timer);
        held.delete(id);
        const sess = session();
        if (!sess?.remove) return;
        try { sess.remove(occupancyKey(id)).catch(() => { /* 已失效 */ }); } catch { /* 页面销毁中 */ }
      },
    };
  }

  // 页面销毁前尽力清掉本视图的全部占用键（fire-and-forget；清不掉靠 15s 过期兜底）。
  // 返回 remove 的 promise 只为单测好断言，调用方（pagehide）不 await
  function releaseAll() {
    const keys = [];
    for (const [id, e] of held) {
      if (e?.timer) clearInterval(e.timer);
      held.delete(id);
      keys.push(occupancyKey(id));
    }
    const sess = session();
    if (!keys.length || !sess?.remove) return Promise.resolve();
    try { return sess.remove(keys).catch(() => {}); } catch { return Promise.resolve(); }
  }

  // 兜底巡检（每 5s 一拍）：把「心跳停更过期的会话」的解除推进界面（没有存储事件可听）。
  // 门禁：没有任何登记缓存 / 本视图没有 held 时直接返回——平时零成本。
  // 判定本身在 judge 里现算（过期即 false），这里再把过期条目清出 cache，让门禁回到零成本
  function sweep() {
    if (!cache.size && !held.size) return;
    for (const id of [...cache.keys()]) {
      notify(id, judge(id));
      const r = parseOccupancy(cache.get(id));
      // 垃圾值（解析得 null）同样清出本地缓存：它永远判不占用，留着只会让 sweep 门禁回不到零成本
      if ((!r || Date.now() - r.updatedAt >= staleMs) && !held.has(id)) cache.delete(id);
    }
  }

  function startSweep() {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => { if (!stopped) sweep(); }, sweepMs);
  }

  function stop() {
    stopped = true;
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = 0;
  }

  // 只读守卫用的同步判定：本视图自己（viewId 相同）恒 false，绝不拦自己的写入
  function isOccupied(convId) {
    const id = String(convId || '');
    if (!id) return false;
    return judge(id);
  }

  return { viewId, hold, releaseAll, isOccupied, refresh, sweep, startSweep, stop };
}
