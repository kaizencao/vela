// e2e 共用：会话存储新布局（r17）的读写助手。
// r17 起会话不再存整表键 `conversations`，改为 conv:<id> 单键记录 + conversations.index 顺序索引
// （旧键只在升级迁移期存在，搬空后删除）。旧测试脚本里 `get/set({conversations})` 一族在全量组
// 必败（迁移搬空后旧键读出来是 undefined），统一换这里的助手：
//   - readConvsExpr()  浏览器求值表达式 → 会话数组（index 序；记录在、index 缺的补尾部，
//                      与扩展侧 loadConversations 的自愈方向一致）
//   - writeConvsExpr() 替换语义整表写：写全部 conv:<id> 记录 + index，不在名单里的旧记录键删掉
//                      （与旧 `set({conversations:[...]})` 整表替换同语义）
//   - modConvsExpr()   读 → fn(列表) 返回新列表 → 写回（「在现有会话前插一条」一类播种用）
//   - convSeedObj()    Node 侧：把会话数组展开成 seedStorage 可直接用的键值对象
// 表达式经 Runtime.evaluate（returnByValue + awaitPromise）在扩展页 / SW 上下文里跑，
// 两处都有 chrome.storage.local；函数源码内联进每条表达式（evaluate 无法引用 Node 侧函数）。
// 语义基线：src/storage/conversations.js（index 只认非空字符串 id 并按首现去重）。

// 浏览器侧实现源码（嵌进每条表达式；改动时保持无反引号、无模板插值，避免破坏外层拼接）
const CORE = `
const __velaKey = (id) => (String(id).startsWith('conv:') ? String(id) : 'conv:' + String(id));
async function __velaReadConvs() {
  const all = await chrome.storage.local.get(null);
  const idx = Array.isArray(all['conversations.index']) ? all['conversations.index'] : [];
  const byId = new Map();
  for (const k of Object.keys(all)) {
    if (!k.startsWith('conv:')) continue;
    const v = all[k];
    if (v && typeof v === 'object' && typeof v.id === 'string' && v.id) byId.set(v.id, v);
  }
  const out = [];
  const seen = new Set();
  for (const id of idx) {
    if (typeof id !== 'string' || !id || seen.has(id) || !byId.has(id)) continue;
    out.push(byId.get(id));
    seen.add(id);
  }
  for (const [id, v] of byId) if (!seen.has(id)) out.push(v);
  return out;
}
async function __velaWriteConvs(list) {
  const arr = Array.isArray(list) ? list : [];
  const set = {};
  const ids = [];
  for (const c of arr) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !c.id) continue;
    ids.push(c.id);
    set[__velaKey(c.id)] = c;
  }
  const all = await chrome.storage.local.get(null);
  const stale = Object.keys(all).filter((k) => k.startsWith('conv:') && !(k in set));
  set['conversations.index'] = ids;
  await chrome.storage.local.set(set);
  if (stale.length) await chrome.storage.local.remove(stale);
  return ids.length;
}`;

// 读全部会话记录（index 序），表达式结果就是数组
export const readConvsExpr = () => `(async () => { ${CORE} return await __velaReadConvs(); })()`;

// 整表替换写：listSrc 是「会话数组」的字面源码（通常 JSON.stringify(数组) 或浏览器侧现算的字面量）
export const writeConvsExpr = (listSrc) =>
  `(async () => { ${CORE} return await __velaWriteConvs(${listSrc}); })()`;

// 读改写：fnSrc 是 (会话数组, arg) => 新会话数组 的函数源码；argSrc 缺省 undefined
export const modConvsExpr = (fnSrc, argSrc = 'undefined') =>
  `(async () => { ${CORE}
    const next = await (${fnSrc})(await __velaReadConvs(), ${argSrc});
    return await __velaWriteConvs(next);
  })()`;

// Node 侧播种：展开成 { 'conv:<id>': 记录, …, 'conversations.index': [id…] }，
// 与 seedStorage（整对象一次 set）搭配：seedStorage(sw, { llmSettings, ...convSeedObj(SEED) })
export function convSeedObj(list) {
  const obj = { 'conversations.index': [] };
  const ids = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !c.id) continue;
    ids.push(c.id);
    obj[String(c.id).startsWith('conv:') ? c.id : 'conv:' + c.id] = c;
  }
  obj['conversations.index'] = ids;
  return obj;
}
