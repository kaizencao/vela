// 网站规则：用户对某个「网站」选过「总是允许」「禁止」之后的存取。权限判定层里碰浏览器存储的只有这一个文件。
//
// 存在 chrome.storage.local 的 siteRules 里：
//   { v: 1, rules: { '<网站>': { mode: 'allow' | 'block', updatedAt, lastUsedAt? } } }
// 网站是 siteKey 归一以后的值（去掉 www.、不带端口、小写）。lastUsedAt（最近使用）只在网站规则自动放行了
// 一次有副作用的操作时由 touchSiteRule 更新，没记录就是从没用过。
//
// 读取走本页内存里的一份缓存，同时监听 chrome.storage.onChanged：别的界面改了规则，这里下一次读取就是新的。
// 缓存只信「读的时候」的存储，不信事件里带的新值——事件可能比存储晚到，也可能和本页自己的写入交错。
//
// chrome.storage 在调用的时候才取，模块加载时不碰（这个文件可以被 Node 单测直接 import，
// 测试往 globalThis.chrome 上装一个假存储）。
import { siteKey } from './decide.js';

export const SITE_RULES_KEY = 'siteRules';
export const SITE_RULES_LIMIT = 200; // 最多记这么多网站
export const TOUCH_INTERVAL_MS = 60 * 1000; // 同一个网站的「最近使用」一分钟最多真写一次

const EMPTY = { v: 1, rules: {} };

let cache = null; // { v: 1, rules }；null 表示缓存失效，要重新读
let loading = null; // 进行中的读取，后来的人等它，不重复读
let gen = 0; // 失效计数：缓存失效一次加一。读之前和读之后不一样，说明读到的可能旧，重读
let queue = Promise.resolve(); // 本页的写入排队，一个做完再做下一个（读-改-写不交错）
let listening = null; // 正在监听的 chrome.storage 对象
let listener = null;

/**
 * 取全部网站规则：{ '<网站>': { mode, updatedAt, lastUsedAt? } }。返回的是副本，改它不影响缓存。
 * @returns {Promise<Object<string, { mode: 'allow' | 'block', updatedAt: number, lastUsedAt?: number }>>}
 */
export async function loadSiteRules() {
  const data = await load();
  return Object.fromEntries(Object.entries(data.rules).map(([site, rule]) => [site, { ...rule }]));
}

/**
 * 某个网站现在的规则。
 * @param {string} host 网址或主机名
 * @returns {Promise<'none' | 'allow' | 'block'>} none 是没设置过（每次询问）
 */
export async function getSiteState(host) {
  const key = siteKey(host);
  const rule = key ? (await load()).rules[key] : null;
  return rule ? rule.mode : 'none';
}

/**
 * 给网站设规则。已有的网站覆盖（保留「最近使用」）。
 * @param {string} host 网址或主机名，存之前按 siteKey 归一
 * @param {'allow' | 'block'} mode
 * @returns {Promise<{ ok: true, site: string, mode: string } | { ok: false, error: 'invalid-host' | 'invalid-mode' | 'full', limit?: number }>}
 *   error 是 'full' 表示规则满了（已有 200 个网站，又要加新的）——界面据此提示用户先删掉几条。
 *   存储读写失败时 Promise 直接拒绝。
 */
export function setSiteRule(host, mode) {
  if (mode !== 'allow' && mode !== 'block') return Promise.resolve({ ok: false, error: 'invalid-mode' });
  const key = siteKey(host);
  if (!key) return Promise.resolve({ ok: false, error: 'invalid-host' });
  return enqueue(async () => {
    const data = await load();
    const rules = { ...data.rules };
    if (!rules[key] && Object.keys(rules).length >= SITE_RULES_LIMIT) {
      return { ok: false, error: 'full', limit: SITE_RULES_LIMIT };
    }
    rules[key] = { ...rules[key], mode, updatedAt: Date.now() };
    await commit({ v: 1, rules });
    return { ok: true, site: key, mode };
  });
}

/**
 * 删掉一个网站的规则：删掉以后回到「每次询问」。
 * @param {string} host 网址或主机名
 * @returns {Promise<{ ok: true, site: string, removed: boolean } | { ok: false, error: 'invalid-host' }>}
 *   removed 是 false 表示本来就没有这个网站的规则（结果一样，不算错）。
 */
export function removeSiteRule(host) {
  const key = siteKey(host);
  if (!key) return Promise.resolve({ ok: false, error: 'invalid-host' });
  return enqueue(async () => {
    const data = await load();
    if (!data.rules[key]) return { ok: true, site: key, removed: false };
    const rules = { ...data.rules };
    delete rules[key];
    await commit({ v: 1, rules });
    return { ok: true, site: key, removed: true };
  });
}

/**
 * 清空全部网站规则。
 * @returns {Promise<{ ok: true }>}
 */
export function clearSiteRules() {
  return enqueue(async () => {
    const s = storage();
    await s.local.remove(SITE_RULES_KEY);
    gen++;
    if (s.onChanged) cache = EMPTY; // 监听不了变化的环境不留缓存：下一次读取重新从存储读
    return { ok: true };
  });
}

/**
 * 记一次「最近使用」。只在有副作用的操作被网站规则自动放行时调（decide 返回 run、reason 是 site-allowed）。
 * 只有规则是「总是允许」的网站才记；同一个网站一分钟内重复调用不重复写存储。
 * @param {string} host 网址或主机名
 * @returns {Promise<{ ok: true, site: string, touched: boolean } | { ok: false, error: 'invalid-host' }>}
 *   touched 是 false 表示这次没有写（不是「总是允许」的网站，或者一分钟内已经记过）。
 */
export function touchSiteRule(host) {
  const key = siteKey(host);
  if (!key) return Promise.resolve({ ok: false, error: 'invalid-host' });
  return enqueue(async () => {
    const data = await load();
    const rule = data.rules[key];
    if (!rule || rule.mode !== 'allow') return { ok: true, site: key, touched: false };
    const now = Date.now();
    if (typeof rule.lastUsedAt === 'number' && now - rule.lastUsedAt < TOUCH_INTERVAL_MS) {
      return { ok: true, site: key, touched: false };
    }
    const next = { v: 1, rules: { ...data.rules, [key]: { ...rule, lastUsedAt: now } } };
    await commit(next);
    return { ok: true, site: key, touched: true };
  });
}

// ---------- 内部 ----------

// 读到最新的一份规则（缓存有效就用缓存）
async function load() {
  const s = storage();
  let data = EMPTY;
  for (let guard = 0; guard < 10; guard++) {
    if (cache) return cache;
    const before = gen;
    data = await (loading || readStorage(s));
    // 读取期间缓存失效过（别的界面改了规则、本页写了规则）：这一份可能旧，回到开头重读。
    // 自己刚写完的话缓存已经有效，开头直接返回
    if (gen !== before) continue;
    // 没法监听变化（非正常环境）就不留缓存，每次都读
    if (!cache && s.onChanged) cache = data;
    return cache || data;
  }
  return data; // 一直有人在改（极端情况）：把最后读到的一份返回
}

// 从存储读一份；进行中的读取记在 loading 上，后来的人等它
function readStorage(s) {
  const tracked = s.local
    .get(SITE_RULES_KEY)
    .then((got) => normalize(got && got[SITE_RULES_KEY]))
    .finally(() => {
      if (loading === tracked) loading = null;
    });
  loading = tracked;
  return tracked;
}

// 写入成功后缓存直接换成新的，不等存储的变化事件
async function commit(next) {
  const s = storage();
  await s.local.set({ [SITE_RULES_KEY]: next });
  gen++;
  if (s.onChanged) cache = next; // 监听不了变化的环境不留缓存：下一次读取重新从存储读
}

// 本页的写入排队：一个做完（不管成败）再做下一个
function enqueue(job) {
  const run = queue.then(job, job);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// 存下来的规则只留格式对的部分；网站名再归一一次（存的时候已经归一过，这里是防手改）
function normalize(raw) {
  const rules = {};
  const map = raw && raw.rules;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { v: 1, rules };
  for (const [site, rule] of Object.entries(map)) {
    if (!rule || (rule.mode !== 'allow' && rule.mode !== 'block')) continue;
    const key = siteKey(site);
    if (!key) continue;
    const entry = { mode: rule.mode, updatedAt: Number.isFinite(rule.updatedAt) ? rule.updatedAt : 0 };
    if (Number.isFinite(rule.lastUsedAt)) entry.lastUsedAt = rule.lastUsedAt;
    rules[key] = entry;
  }
  return { v: 1, rules };
}

// 调用时才取 chrome.storage，并保证监听挂在当前这个对象上。对象换了（单测里换了假存储）就清掉缓存重新来
function storage() {
  const s = globalThis.chrome && globalThis.chrome.storage;
  if (!s || !s.local || typeof s.local.get !== 'function' || typeof s.local.set !== 'function' || typeof s.local.remove !== 'function') {
    throw new Error('chrome.storage.local 不可用');
  }
  if (listening !== s) {
    if (listening && listener && listening.onChanged && typeof listening.onChanged.removeListener === 'function') {
      listening.onChanged.removeListener(listener);
    }
    listening = s;
    cache = null;
    loading = null;
    gen++;
    if (s.onChanged && typeof s.onChanged.addListener === 'function') {
      listener = (changes, area) => {
        if (area === 'local' && changes && changes[SITE_RULES_KEY]) invalidate();
      };
      s.onChanged.addListener(listener);
    }
  }
  return s;
}

// 缓存失效：下一次读取重新从存储读。进行中的读取也不再复用——它可能是改动之前发起的
function invalidate() {
  gen++;
  cache = null;
  loading = null;
  notify();
}

// ---------- 变化通知 ----------

// 订阅者：invalidate() 被调（存储里的规则被别处改了）时挨个通知。本页自己的写入走 commit()、
// 不经过 invalidate——订阅者关心的「别人改了」不会和自己写的回声混在一起（chrome.storage.onChanged
// 在本页也会收到，但那时缓存已被 commit 换成新值，下一次读取就是新的）。
const subscribers = new Set();

/**
 * 订阅规则变化：别的界面改了规则（cache 失效）时回调。回调里应该重新 loadSiteRules() 拿最新值。
 * @param {() => void} fn
 * @returns {() => boolean} 取消订阅
 */
export function onSiteRulesChanged(fn) {
  if (typeof fn === 'function') subscribers.add(fn);
  return () => subscribers.delete(fn);
}

// 通知订阅者；某一个回调出错不影响别的
function notify() {
  for (const fn of [...subscribers]) {
    try {
      fn();
    } catch {
      /* 订阅者的错不外抛 */
    }
  }
}
