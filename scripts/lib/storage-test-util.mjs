// 会话分键存储单元测试（scripts/test-storage-unit.mjs）的假环境工具。
// 假存储按 chrome.storage.local 的语义实现 get / set / remove：值经 JSON 序列化往返（undefined
// 字段像真存储一样被丢掉），可配配额（按 键名 + 值 JSON 字节数 计）与按键注入 set 失败，
// 并把每一次调用的操作与键名记进 calls——差量写只有靠「断言写入调用次数与键名」才测得出来。
// 模块级差量缓存要每份测试全新：freshMod() 用 query 参数拿一份全新的 conversations.js 实例。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 一个最小会话：id 前缀 conv:，updatedAt 可指定（迁移新旧比较用），contentLen 给正文长度（配额测试用）
export function mkConv(suffix, title, updatedAt = 0, contentLen = 0) {
  return {
    id: `conv:${suffix}`,
    title,
    createdAt: 1000,
    updatedAt,
    items: contentLen
      ? [{ id: `msg:${suffix}`, type: 'question', content: '甲'.repeat(contentLen), createdAt: 1000, parentItemId: '' }]
      : [],
  };
}

export function fakeStorage() {
  const data = new Map();
  const calls = [];
  let quota = Infinity;
  let failSet = null; // (key) => 失败原因字符串 | null
  const bytes = (v) => JSON.stringify(v).length;
  const clone = (v) => JSON.parse(JSON.stringify(v)); // 与真存储一致：JSON 序列化往返
  const usedBytes = () => {
    let n = 0;
    for (const [k, v] of data) n += k.length + bytes(v);
    return n;
  };
  const local = {
    async get(keys) {
      const want = keys === null || keys === undefined ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
      calls.push({ op: 'get', keys: [...want] });
      const out = {};
      for (const k of want) if (data.has(k)) out[k] = clone(data.get(k));
      return out;
    },
    async set(obj) {
      const keys = Object.keys(obj);
      calls.push({ op: 'set', keys, obj: clone(obj) });
      if (failSet) for (const k of keys) { const why = failSet(k); if (why) throw new Error(why); }
      let delta = 0;
      for (const k of keys) delta += k.length + bytes(obj[k]) - (data.has(k) ? k.length + bytes(data.get(k)) : 0);
      if (usedBytes() + delta > quota) throw new Error('quota exceeded');
      for (const k of keys) data.set(k, clone(obj[k]));
    },
    async remove(keys) {
      const ks = Array.isArray(keys) ? keys : [keys];
      calls.push({ op: 'remove', keys: [...ks] });
      for (const k of ks) data.delete(k);
    },
    // MV3 有 getBytesInUse(null)（chrome.storage.local 全部已用字节）：与配额同一套口径
    // （键名 + 值 JSON 字节数）；第十九轮容量提示（80%）的用量读取走这里
    async getBytesInUse(keys) {
      const want = keys === null || keys === undefined ? [...data.keys()] : Array.isArray(keys) ? keys : [keys];
      calls.push({ op: 'getBytesInUse', keys: [...want] });
      let n = 0;
      for (const k of want) if (data.has(k)) n += k.length + bytes(data.get(k));
      return n;
    },
    // QUOTA_BYTES 镜像 setQuota 的配额旋钮：一处设置，set 抛错与用量占比同一口径
    get QUOTA_BYTES() { return quota; },
    // ---- 下面三个是测试专用旋钮，不是 chrome API ----
    getStore() {
      const out = {};
      for (const [k, v] of data) out[k] = clone(v);
      return out;
    },
    setQuota(n) { quota = n; },
    failSet(fn) { failSet = fn; },
  };

  // ---- session 区（第十八轮多窗口占用测试用）：与 local 同语义，外加 onChanged——
  // 真实 chrome.storage.session 的 set/remove 会以 {[键]: {oldValue, newValue}} 通知全部
  // 监听者，两个 watch 共享同一份假存储时靠它互相看见对方的登记 / 清键。
  // emit 是注入旋钮：不走 set 直接派发变化事件（模拟外部界面写入 / 键消失） ----
  const sessionData = new Map();
  const sessionListeners = new Set();
  const fireSession = (changes) => { for (const fn of [...sessionListeners]) fn(changes); };
  const session = {
    async get(keys) {
      const want = keys === null || keys === undefined ? [...sessionData.keys()] : Array.isArray(keys) ? keys : [keys];
      calls.push({ op: 'get', area: 'session', keys: [...want] });
      const out = {};
      for (const k of want) if (sessionData.has(k)) out[k] = clone(sessionData.get(k));
      return out;
    },
    async set(obj) {
      const keys = Object.keys(obj);
      calls.push({ op: 'set', area: 'session', keys, obj: clone(obj) });
      const changes = {};
      for (const k of keys) {
        changes[k] = { oldValue: sessionData.has(k) ? clone(sessionData.get(k)) : undefined, newValue: clone(obj[k]) };
        sessionData.set(k, clone(obj[k]));
      }
      fireSession(changes);
    },
    async remove(keys) {
      const ks = Array.isArray(keys) ? keys : [keys];
      calls.push({ op: 'remove', area: 'session', keys: [...ks] });
      const changes = {};
      for (const k of ks) {
        if (!sessionData.has(k)) continue;
        changes[k] = { oldValue: clone(sessionData.get(k)), newValue: undefined };
        sessionData.delete(k);
      }
      if (Object.keys(changes).length) fireSession(changes);
    },
    // ---- 测试专用旋钮，不是 chrome API ----
    onChanged: {
      addListener(fn) { sessionListeners.add(fn); },
      removeListener(fn) { sessionListeners.delete(fn); },
    },
    emit(key, oldValue, newValue) {
      if (newValue === undefined) sessionData.delete(key);
      else sessionData.set(key, clone(newValue));
      fireSession({ [key]: { oldValue, newValue } });
    },
    getStore() {
      const out = {};
      for (const [k, v] of sessionData) out[k] = clone(v);
      return out;
    },
  };
  return { storage: { local, session }, calls, data, sessionData, usedBytes };
}

let runSeq = 0; // 每次全新模块实例：conversations.js 的差量缓存是模块级的，测试之间不能串
export const freshMod = () => import(`../../src/storage/conversations.js?run=${++runSeq}`);

export async function withChrome(st, fn) {
  const had = globalThis.chrome;
  globalThis.chrome = { storage: st.storage }; // st.storage = { local }，即 chrome.storage 的形状
  try {
    return await fn();
  } finally {
    if (had === undefined) delete globalThis.chrome;
    else globalThis.chrome = had;
  }
}

const REAL_LOCKS = typeof navigator !== 'undefined' ? navigator.locks : undefined;
const setLocks = (value) => {
  Object.defineProperty(navigator, 'locks', { configurable: true, get() { return value; } });
};
// 假 navigator.locks：记录请求过的锁名，回调直接执行
export function withLocks(record = []) {
  setLocks({ request: async (name, fn) => { record.push(name); return fn(); } });
  return record;
}
// 摘掉 locks：钉住「假环境没有 navigator.locks 时降级为不持锁直接做」的路径
export function withoutLocks() {
  setLocks(undefined);
}
export const restoreLocks = () => setLocks(REAL_LOCKS);

// 红线钉子：迁移的「写 → 读回核对逐字节一致 → 才从旧表拿掉」顺序直接在源码层钉住，
// 有人把核对删了 / 挪到删旧表之后，这条先红（行为层的等价钉子在「迁移单条失败」那条测试里）。
export function migrationSource() {
  return readFileSync(fileURLToPath(new URL('../../src/storage/conversations.js', import.meta.url)), 'utf8');
}
