// 多窗口占用提示 单元测试（node:test，不开浏览器、不联网）。
// 第十八轮（TRD §4.5）：界面跑任务时在 chrome.storage.session 登记 omOccupancy:<对话 id>
// → {viewId, updatedAt}，5 秒心跳；别的界面 15 秒内有心跳 → 只读 + 常驻提示条。
// 这里钉住：
//   纯函数     键名 / 归一（垃圾值当没有登记）/ 15 秒边界（14.9s 算占用、15.1s 不算）/
//              自排除（viewId 相同永不拦自己）
//   watch      hold 立即登记 + 心跳刷新 / release 立即清键 / 引用计数嵌套 / releaseAll（pagehide）/
//              双 watch 共享存储互相看见（onChanged 即时 + refresh 初读）/ 不同会话互不影响 /
//              崩溃模拟（只剩过期键，无事件无心跳）→ sweep 把解除推进界面 / sweep 门禁零成本 /
//              session 存储不可用整体静默降级（判定恒 false、hold 退 no-op）
//   接线       chat-ui.js 的写入口守卫与 hold、pagehide 清键、pendingTask 消费守卫；
//              shell.js 提示条（文案逐字 TRD 原文）；chat.css 样式（源码扫描钉住）
// 用法：node scripts/test-occupancy-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  OCCUPANCY_PREFIX, OCCUPANCY_HEARTBEAT_MS, OCCUPANCY_STALE_MS, OCCUPANCY_SWEEP_MS,
  OCCUPANCY_BANNER_TEXT, OCCUPANCY_TOAST_BLOCKED, OCCUPANCY_TOAST_TASK,
  occupancyKey, isOccupancyKey, convIdOfKey, parseOccupancy, isOccupancyFresh, makeViewId,
  createOccupancyWatch,
} from '../src/storage/occupancy.js';
import { fakeStorage, withChrome } from './lib/storage-test-util.mjs';

const srcOf = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
// 取 startMarker 与 endMarker 之间的源码段（接线断言用：只看那一段里有没有该有的调用）
function segment(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.ok(a >= 0, `源码里找不到段落起点：${startMarker}`);
  const b = src.indexOf(endMarker, a + startMarker.length);
  assert.ok(b > a, `源码里找不到段落终点：${endMarker}`);
  return src.slice(a, b);
}

// ---------- 常量与纯函数 ----------

test('常量钉值：心跳 5s / 过期 15s / 巡检 5s / 提示条文案逐字 TRD 原文', () => {
  assert.equal(OCCUPANCY_HEARTBEAT_MS, 5000);
  assert.equal(OCCUPANCY_STALE_MS, 15000);
  assert.equal(OCCUPANCY_SWEEP_MS, 5000);
  assert.equal(OCCUPANCY_BANNER_TEXT, '这个对话正在另一个窗口使用');
  assert.ok(OCCUPANCY_TOAST_BLOCKED.length > OCCUPANCY_BANNER_TEXT.length, '拦下 toast 带原因');
  assert.ok(OCCUPANCY_TOAST_TASK.includes('没有自动执行'), 'pendingTask 拦下 toast 说明任务被保留');
});

test('键名三件套：前缀、识别、回取会话 id（空 id / 非字符串不认）', () => {
  assert.equal(occupancyKey('conv:a'), 'omOccupancy:conv:a');
  assert.equal(occupancyKey(''), 'omOccupancy:');
  assert.equal(isOccupancyKey('omOccupancy:conv:a'), true);
  assert.equal(isOccupancyKey('omBypass:conv:a'), false);
  assert.equal(isOccupancyKey('omOccupancy:'), true, '空会话 id 的键也带前缀（hold 不接受空 id，不会真出现）');
  assert.equal(isOccupancyKey(123), false);
  assert.equal(convIdOfKey('omOccupancy:conv:a'), 'conv:a');
  assert.equal(convIdOfKey('pendingTask'), '');
});

test('parseOccupancy：只认 {viewId 非空字符串, updatedAt 有限数字}，垃圾一律 null', () => {
  assert.equal(parseOccupancy(null), null);
  assert.equal(parseOccupancy(undefined), null);
  assert.equal(parseOccupancy('x'), null);
  assert.equal(parseOccupancy(42), null);
  assert.equal(parseOccupancy({}), null);
  assert.equal(parseOccupancy({ viewId: '', updatedAt: 1 }), null);
  assert.equal(parseOccupancy({ viewId: 'v' }), null);
  assert.equal(parseOccupancy({ viewId: 'v', updatedAt: 'soon' }), null);
  assert.equal(parseOccupancy({ viewId: 'v', updatedAt: NaN }), null);
  assert.equal(parseOccupancy({ viewId: 7, updatedAt: 1 }), null);
  assert.deepEqual(parseOccupancy({ viewId: 'v', updatedAt: 100 }), { viewId: 'v', updatedAt: 100 });
  // 多余字段不进结果（形状稳定，别的界面只读这两个字段）
  assert.deepEqual(parseOccupancy({ viewId: 'v', updatedAt: 100, junk: 1 }), { viewId: 'v', updatedAt: 100 });
});

test('isOccupancyFresh 15 秒边界：14.9s 算占用 / 15.0s 整点不算 / 15.1s 不算 / 未来心跳算占用', () => {
  const now = 1_000_000;
  const opts = { viewId: 'me', now };
  assert.equal(isOccupancyFresh({ viewId: 'other', updatedAt: now - 14900 }, opts), true, '14.9s：占用');
  assert.equal(isOccupancyFresh({ viewId: 'other', updatedAt: now - 15000 }, opts), false, '15.0s 整点：不算（< staleMs 才算）');
  assert.equal(isOccupancyFresh({ viewId: 'other', updatedAt: now - 15100 }, opts), false, '15.1s：过期');
  assert.equal(isOccupancyFresh({ viewId: 'other', updatedAt: now + 5000 }, opts), true, '时钟偏差的未来心跳：算占用（宁可误拦不可漏拦）');
});

test('isOccupancyFresh 降级：记录缺失 / 损坏 / 自己的 viewId 恒不算占用', () => {
  const now = 1_000_000;
  const opts = { viewId: 'me', now };
  assert.equal(isOccupancyFresh(undefined, opts), false);
  assert.equal(isOccupancyFresh(null, opts), false);
  assert.equal(isOccupancyFresh('garbage', opts), false, '损坏值：当没被占用');
  assert.equal(isOccupancyFresh({ viewId: 'me', updatedAt: now - 1 }, opts), false, '自己的登记永不拦自己');
  // 默认参数：now 缺省用 Date.now，staleMs 缺省 15000
  const fresh = isOccupancyFresh({ viewId: 'other', updatedAt: Date.now() - 1000 }, { viewId: 'me' });
  assert.equal(fresh, true);
});

test('makeViewId：两次调用不同；crypto 整个不可用时退随机串仍可用', () => {
  const a = makeViewId();
  const b = makeViewId();
  assert.notEqual(a, b);
  assert.equal(typeof a, 'string');
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    // Node 的 globalThis.crypto 是只读 getter，只能用 defineProperty 摘掉
    Object.defineProperty(globalThis, 'crypto', { configurable: true, get() { return undefined; } });
    const c = makeViewId();
    assert.ok(c.length > 8, `回退 id 可用：${c}`);
  } finally {
    Object.defineProperty(globalThis, 'crypto', desc);
  }
});

// ---------- watch：登记 / 心跳 / 清键 ----------

test('hold 立即写登记（键名与值形状），release 立即清键（任务结束不等过期）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const w = createOccupancyWatch({ viewId: 'v-a' });
    const t0 = Date.now();
    const hb = w.hold('conv:a');
    const store = st.storage.session.getStore();
    const rec = store[occupancyKey('conv:a')];
    assert.deepEqual(parseOccupancy(rec), { viewId: 'v-a', updatedAt: rec.updatedAt }, '登记形状 {viewId, updatedAt}');
    assert.ok(Math.abs(rec.updatedAt - t0) < 2000, '首个登记立即写（不是等第一个心跳）');
    const setCalls = st.calls.filter((c) => c.op === 'set' && c.area === 'session');
    assert.equal(setCalls.length, 1);
    assert.deepEqual(setCalls[0].keys, [occupancyKey('conv:a')]);
    await hb.release();
    assert.equal(st.storage.session.getStore()[occupancyKey('conv:a')], undefined, 'release 即清键');
    assert.ok(st.calls.some((c) => c.op === 'remove' && c.area === 'session'), '发生 session remove');
    w.stop();
  });
});

test('心跳：heartbeatMs 到点刷新 updatedAt（真实定时器）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const w = createOccupancyWatch({ viewId: 'v-a', heartbeatMs: 25 });
    const hb = w.hold('conv:a');
    const at1 = st.storage.session.getStore()[occupancyKey('conv:a')].updatedAt;
    await new Promise((r) => setTimeout(r, 70));
    const rec2 = st.storage.session.getStore()[occupancyKey('conv:a')];
    assert.ok(rec2, '心跳期间键一直在');
    const sets = st.calls.filter((c) => c.op === 'set' && c.area === 'session');
    assert.ok(sets.length >= 2, `心跳至少再写一次（实际 ${sets.length} 次 set）`);
    assert.ok(rec2.updatedAt > at1, 'updatedAt 被刷新');
    await hb.release();
    w.stop();
  });
});

test('引用计数：嵌套 hold（发送附件上传外层 + 发送管线内层）一次 release 不清键，归零才清', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const w = createOccupancyWatch({ viewId: 'v-a', heartbeatMs: 10000 });
    const h1 = w.hold('conv:a');
    const h2 = w.hold('conv:a');
    await h1.release();
    assert.ok(st.storage.session.getStore()[occupancyKey('conv:a')], '还有一层持有：键在');
    await h2.release();
    assert.equal(st.storage.session.getStore()[occupancyKey('conv:a')], undefined, '归零：键清');
    // 重复 release 幂等（done 标记）
    await h2.release();
    assert.equal(st.calls.filter((c) => c.op === 'remove' && c.area === 'session').length, 1, '不重复删键');
    w.stop();
  });
});

test('releaseAll（pagehide 路径）：清掉本视图全部占用键与心跳定时器；之后再 release 不再删键', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const w = createOccupancyWatch({ viewId: 'v-a', heartbeatMs: 10000 });
    const h1 = w.hold('conv:a');
    const h2 = w.hold('conv:b');
    assert.ok(st.storage.session.getStore()[occupancyKey('conv:a')]);
    assert.ok(st.storage.session.getStore()[occupancyKey('conv:b')]);
    const p = w.releaseAll();
    assert.ok(p instanceof Promise, '返回 promise（单测好断言，调用方不 await）');
    await p;
    assert.equal(st.storage.session.getStore()[occupancyKey('conv:a')], undefined);
    assert.equal(st.storage.session.getStore()[occupancyKey('conv:b')], undefined);
    const removes = st.calls.filter((c) => c.op === 'remove' && c.area === 'session').flatMap((c) => c.keys);
    assert.deepEqual(removes.sort(), ['omOccupancy:conv:a', 'omOccupancy:conv:b'], '一次批量删两个键');
    await h1.release(); // releaseAll 已收管：不再重复删
    assert.equal(st.calls.filter((c) => c.op === 'remove' && c.area === 'session').length, 1);
    w.stop();
  });
});

test('空会话 id / 空视图句柄：hold 退 no-op，不写任何键', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const w = createOccupancyWatch({ viewId: 'v-a' });
    const hb = w.hold('');
    hb.release();
    assert.equal(Object.keys(st.storage.session.getStore()).length, 0, '什么都没写');
    w.stop();
  });
});

// ---------- watch：互相看见与判定 ----------

// 两个 watch 共享同一份假存储：模拟两个扩展页。B 的事件经 fake session 的 onChanged 即时到达。
function twoWatches(st, optsB = {}) {
  const eventsB = [];
  const a = createOccupancyWatch({ viewId: 'v-a', heartbeatMs: 10000 });
  const b = createOccupancyWatch({ viewId: 'v-b', heartbeatMs: 10000, ...optsB, onStateChange: (id, occupied) => eventsB.push([id, occupied]) });
  return { a, b, eventsB };
}

test('双视图互相看见：A hold 后 B 判定被占用；A 自己不算（自排除）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const { a, b } = twoWatches(st);
    const hb = a.hold('conv:a');
    assert.equal(b.isOccupied('conv:a'), true, 'B 看到 A 的登记（onChanged 即时同步缓存）');
    assert.equal(a.isOccupied('conv:a'), false, 'A 自己：viewId 相同永不拦自己');
    assert.equal(b.isOccupied('conv:b'), false, '不同会话互不影响');
    await hb.release();
    assert.equal(b.isOccupied('conv:a'), false, 'A 结束任务：B 立即解除');
    a.stop();
    b.stop();
  });
});

test('打开页面初读（refresh）：session 里已有的登记立刻判定为占用（打开就该看到提示条）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const now = Date.now();
    await st.storage.session.set({ [occupancyKey('conv:x')]: { viewId: 'ghost', updatedAt: now } });
    const events = [];
    const b = createOccupancyWatch({ viewId: 'v-b', onStateChange: (id, occupied) => events.push([id, occupied]) });
    await b.refresh();
    assert.equal(b.isOccupied('conv:x'), true);
    assert.deepEqual(events, [['conv:x', true]], '首次观察即占用：要通报（打开页面就显示提示条）');
    b.stop();
  });
});

test('onStateChange 只在翻转时回调；首次观察是「没占用」不通报', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const { a, b, eventsB } = twoWatches(st);
    const hb = a.hold('conv:a');
    await new Promise((r) => setTimeout(r, 40)); // A 的心跳（10s 间隔）不会打进来，只等事件派发
    assert.equal(eventsB.length, 1, 'hold 一件事');
    await hb.release();
    assert.deepEqual(eventsB, [['conv:a', true], ['conv:a', false]], 'true → false 两次翻转');
    a.stop();
    b.stop();
  });
});

test('崩溃模拟：登记后写入方消失（无心跳无 remove），sweep 把过期解除推进界面', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const events = [];
    const b = createOccupancyWatch({
      viewId: 'v-b', staleMs: 200, sweepMs: 50,
      onStateChange: (id, occupied) => events.push([id, occupied]),
    });
    // 模拟 A 写入登记后进程崩溃：键还在、心跳停更、永不 remove
    await st.storage.session.set({ [occupancyKey('conv:c')]: { viewId: 'ghost', updatedAt: Date.now() } });
    await b.refresh();
    assert.equal(b.isOccupied('conv:c'), true, '刚看到：占用');
    await new Promise((r) => setTimeout(r, 260)); // 过了 staleMs
    assert.equal(b.isOccupied('conv:c'), false, '判定现算：已过期（isOccupied 立即正确）');
    assert.deepEqual(events, [['conv:c', true]], 'sweep 之前界面还没被通知解除');
    b.sweep();
    assert.deepEqual(events, [['conv:c', true], ['conv:c', false]], 'sweep 把解除推进界面（崩溃没有存储事件可听）');
    b.sweep();
    assert.equal(events.length, 2, '不重复通报');
    assert.equal(b.isOccupied('conv:c'), false, '过期条目清出本地缓存（门禁回零成本）。存储里的幽灵键留着无害：判定现算过期即 false，浏览器会话结束自然消失');
    b.stop();
  });
});

test('sweep 门禁：无登记无持有时直接返回（平时零成本），垃圾键值一并清出', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const events = [];
    const b = createOccupancyWatch({ viewId: 'v-b', onStateChange: (id, occupied) => events.push([id, occupied]) });
    b.sweep(); // 空 cache 空 held：无事发生、不炸
    assert.equal(events.length, 0);
    // 垃圾键进缓存后 sweep 一并清出本地缓存（!r || 过期 && 不在本视图手里）：
    // 它永远判不占用，清掉只为 sweep 门禁回得到零成本
    await st.storage.session.set({ [occupancyKey('conv:j')]: 'garbage' });
    await b.refresh();
    assert.equal(b.isOccupied('conv:j'), false, '垃圾值不判占用');
    b.sweep();
    assert.equal(b.isOccupied('conv:j'), false);
    assert.equal(events.length, 0, '垃圾值从进场到清出全程不产生通知（对外行为无任何变化）');
    b.stop();
  });
});

test('不同会话互不影响：各自只在自己占着的会话上被判占用，没占的会话不受牵连', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const { a, b } = twoWatches(st);
    const hbA = a.hold('conv:a');
    const hbB = b.hold('conv:b');
    assert.equal(a.isOccupied('conv:b'), true, 'B 占着 conv:b：对 A 算占用（这正是占用该有的样子）');
    assert.equal(a.isOccupied('conv:a'), false, 'A 自己的会话：永不拦自己');
    assert.equal(b.isOccupied('conv:a'), true);
    assert.equal(b.isOccupied('conv:b'), false);
    assert.equal(b.isOccupied('conv:c'), false, '没人登记的会话：两边都不占用');
    await hbA.release();
    await hbB.release();
    assert.equal(a.isOccupied('conv:a'), false);
    assert.equal(b.isOccupied('conv:b'), false);
    a.stop();
    b.stop();
  });
});

// ---------- 降级：session 存储不可用 ----------

test('降级（无 chrome 环境）：整特性静默关闭——hold no-op、判定恒 false、refresh/sweep 不炸', async () => {
  const had = globalThis.chrome;
  delete globalThis.chrome;
  try {
    const events = [];
    const w = createOccupancyWatch({ viewId: 'v-a', onStateChange: (id, o) => events.push([id, o]) });
    const hb = w.hold('conv:a');
    hb.release();
    await w.refresh();
    w.sweep();
    assert.equal(w.isOccupied('conv:a'), false, '判定恒 false：绝不挡正常使用');
    assert.deepEqual(events, [], '无事可通报');
    w.stop();
  } finally {
    if (had === undefined) delete globalThis.chrome;
    else globalThis.chrome = had;
  }
});

test('降级（chrome.storage 没有 session 区）：同样全放行', async () => {
  const had = globalThis.chrome;
  globalThis.chrome = { storage: { local: fakeStorage().storage.local } };
  try {
    const w = createOccupancyWatch({ viewId: 'v-a' });
    const hb = w.hold('conv:a');
    hb.release();
    await w.refresh();
    assert.equal(w.isOccupied('conv:a'), false);
    w.stop();
  } finally {
    if (had === undefined) delete globalThis.chrome;
    else globalThis.chrome = had;
  }
});

test('降级（session.get 同步抛错）：refresh 收口不外泄，判定按没被占用', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    st.storage.session.get = () => { throw new Error('session gone'); };
    const w = createOccupancyWatch({ viewId: 'v-a' });
    await w.refresh(); // 不抛
    assert.equal(w.isOccupied('conv:a'), false);
    w.stop();
  });
});

// ---------- fakeStorage session 区自身语义（测试基建钉住） ----------

test('假 session 区：set/remove 以 {oldValue, newValue} 通知监听者；emit 注入；get(null) 全量', async () => {
  const st = fakeStorage();
  const seen = [];
  st.storage.session.onChanged.addListener((changes) => seen.push(changes));
  await st.storage.session.set({ k1: { a: 1 } });
  assert.deepEqual(seen[0], { k1: { oldValue: undefined, newValue: { a: 1 } } });
  await st.storage.session.set({ k1: { a: 2 } });
  assert.deepEqual(seen[1].k1.oldValue, { a: 1 }, 'oldValue 是改前值');
  await st.storage.session.remove('k1');
  assert.equal(seen[2].k1.newValue, undefined);
  assert.deepEqual(seen[2].k1.oldValue, { a: 2 });
  await st.storage.session.remove('k1'); // 删不存在的键：不派发事件
  assert.equal(seen.length, 3);
  st.storage.session.emit('k2', undefined, { viewId: 'v', updatedAt: 1 });
  assert.deepEqual(seen[3], { k2: { oldValue: undefined, newValue: { viewId: 'v', updatedAt: 1 } } });
  st.storage.session.emit('k2', { viewId: 'v', updatedAt: 1 }, undefined);
  assert.equal(st.storage.session.getStore().k2, undefined, 'emit undefined 等于删键');
  await st.storage.session.set({ k3: 1, k4: 2 });
  const all = await st.storage.session.get(null);
  assert.deepEqual(all, { k3: 1, k4: 2 });
});

// ---------- 接线（源码扫描钉住：守卫挂入口，不在存储层） ----------

const chatUiSrc = () => srcOf('../src/ui/chat-ui.js');

test('接线：chat-ui.js 引入占用模块、建 watch、startSweep、初始 refresh', () => {
  const src = chatUiSrc();
  assert.ok(src.includes("from '../storage/occupancy.js'"), '引入占用模块');
  assert.ok(src.includes('createOccupancyWatch({'), '建 watch');
  assert.ok(src.includes('occupancy.startSweep()'), '巡检兜底启动');
  assert.ok(src.includes('await occupancy.refresh()'), '初始读一遍（初始只读态与任务自动消费都要用）');
  assert.ok(src.includes('occupancy.releaseAll()'), 'pagehide 清键');
  const pagehide = segment(src, "window.addEventListener('pagehide'", 'return { renderMessages');
  assert.ok(pagehide.includes('occupancy.releaseAll()'), 'releaseAll 挂在 pagehide 里');
});

test('接线：convWriteBlocked 守卫挂在全部写入口（发送 / 重命名 / 删除 / 重发 / 引擎 / 模型 / 权限档 / 连读 / 网页上下文移除）', () => {
  const src = chatUiSrc();
  assert.ok(src.includes('function convWriteBlocked('), '统一守卫存在');
  const sendSeg = segment(src, 'async function send() {', 'const hb = occupancy.hold(conv.id)');
  assert.ok(sendSeg.includes('convWriteBlocked(currentId)'), 'send 入口');
  assert.ok(segment(src, 'async function regenerate() {', 'const hb = occupancy.hold(conv.id)').includes('convWriteBlocked(conv.id)'), 'regenerate 入口');
  assert.ok(segment(src, 'function startConvRename(item, conv) {', 'const title = item.querySelector').includes('convWriteBlocked(conv.id)'), '重命名入口');
  assert.ok(segment(src, 'async function removeConversation(id) {', 'if (streaming) return;').includes('convWriteBlocked(id)'), '删除入口');
  assert.ok(segment(src, "R.engine.addEventListener('change'", 'defaultEngine = key;').includes('convWriteBlocked(currentId)'), '切引擎入口（写会话记录）');
  assert.ok(segment(src, "R.model.addEventListener('change'", 'const sel = selectedLlm();').includes('convWriteBlocked(currentId)'), 'LLM 模型入口');
  assert.ok(segment(src, "R.agentModel.addEventListener('change'", 'const v = R.agentModel.value;').includes('convWriteBlocked(conv.id)'), 'agent 模型入口');
  assert.ok(segment(src, "R.permSelect.addEventListener('change'", 'const v = R.permSelect.value;').includes('convWriteBlocked(conv.id)'), '权限档入口（写会话记录）');
  assert.ok(segment(src, 'async function readSeries(task = {}) {', "showToast(R.toast, '正在读取当前页").includes('convWriteBlocked(currentId)'), '连读入口');
  assert.ok(segment(src, "rm.addEventListener('click', async () => {", 'c.pageCtx = null;').includes('convWriteBlocked(c.id)'), '网页上下文移除入口');
});

test('接线：hold 覆盖全部占用任务（发送管线 / 附件上传 / 重发 / 翻译 / 连读 / PDF）', () => {
  const src = chatUiSrc();
  assert.ok(segment(src, 'async function sendPreparedInner(', 'const userItem = newUserItem(').includes('const hb = occupancy.hold(conv.id)'), '发送管线（含 agent 排队早退前）');
  assert.ok(segment(src, 'const hb = occupancy.hold(conv.id);\n      try {\n        const settings = await loadSettings();', 'attachments.push').includes('uploadFile'), '附件上传路径（上传期就占）');
  assert.ok(segment(src, 'async function regenerate() {', 'renderMessages();').includes('const hb = occupancy.hold(conv.id)'), '重发（动会话之前占住）');
  assert.ok(segment(src, 'translating = true;', 'setBusyUi();').includes('const hb = occupancy.hold(currentId)'), '翻译（占流式的都算任务）');
  assert.ok(segment(src, 'async function readSeries(task = {}) {', 'if (conv.items.length === 0)').includes('const hb = occupancy.hold(conv.id)'), '连读');
  assert.ok(segment(src, 'const conv = newConv(job.title || name);', 'await saveConversations(conversations);').includes('const hb = occupancy.hold(conv.id)'), 'PDF（新会话一建就占）');
  // 每个 hold 的 finally 里 release（任务结束 / 出错 / 停止都放）
  assert.ok(src.includes('hb.release(); // 任务结束（完成 / 出错 / 停止 / 入队）立即清占用键'));
  const releases = src.split('hb.release()').length - 1;
  assert.ok(releases >= 6, `六处 hold 各有配对的 release（实际 ${releases} 处）`);
});

test('接线：占用只读态界面同步（提示条 / 输入 / 发送 / 附件 / 知识库 / 弹层收起），syncEngineUi 调用它', () => {
  const src = chatUiSrc();
  const seg = segment(src, 'function syncOccupancyUi() {', '\n  }');
  assert.ok(seg.includes('R.occupancyBanner.hidden = !occupied'), '提示条显隐');
  assert.ok(seg.includes('R.input.disabled = occupied'), '输入禁用');
  assert.ok(seg.includes('R.send.disabled = occupied'), '发送禁用');
  assert.ok(seg.includes('R.attachBtn.disabled = occupied'), '附件禁用');
  assert.ok(seg.includes('R.kbBtn.disabled = occupied'), '知识库禁用');
  assert.ok(seg.includes('kbPop.hidden = true'), '开着的知识库弹层收起');
  assert.ok(segment(src, 'function syncEngineUi() {', "if (engine === 'agent') {").includes('syncOccupancyUi()'), 'syncEngineUi 里同步占用态');
  // setBusyUi：占用禁重发 / 删除，导出（读操作）照常
  const busy = segment(src, 'function setBusyUi() {', '\n  }');
  assert.ok(busy.includes('occupancy.isOccupied(currentId)'));
  assert.ok(busy.includes('R.exportBtn.disabled = busy || exporting || !hasExportableItems()'), '导出不因占用禁用（读操作放行）');
});

test('接线：pendingTask 自动消费不写被占用的会话（保留任务 + toast；翻译除外）', () => {
  const src = chatUiSrc();
  const seg = segment(src, 'async function consumePendingTask() {', "if (pendingTask.kind === 'ask')");
  assert.ok(seg.includes("pendingTask.kind !== 'translate-page' && occupancy.isOccupied(currentId)"), '翻译不写会话记录，不拦');
  assert.ok(seg.includes('OCCUPANCY_TOAST_TASK'), 'toast 说明任务被保留');
});

test('接线：shell.js 提示条元素（TRD 文案、默认隐藏、插在顶栏与消息区之间）与 chat.css 样式', () => {
  const shell = srcOf('../src/ui/shell.js');
  assert.ok(shell.includes("import { OCCUPANCY_BANNER_TEXT } from '../storage/occupancy.js'"));
  const seg = segment(shell, "const occupancyBanner = el('div', 'om-occupancy-banner'", '// 跳到最新');
  assert.ok(seg.includes("occupancyBanner.id = 'om-occupancy-banner'"));
  assert.ok(seg.includes('OCCUPANCY_BANNER_TEXT'), '文案来自模块常量（TRD 原文）');
  assert.ok(seg.includes('occupancyBanner.hidden = true'), '默认隐藏');
  // 第十九轮在其后插入了未保存警示条（unsavedBanner），主数组随之演进
  assert.ok(shell.includes('[topbar, bypassBanner, occupancyBanner, unsavedBanner, messages, composer, jump]'), '插在顶栏与消息区之间');
  assert.ok(shell.includes('occupancyBanner,'), 'R 导出给 chat-ui 用');
  const css = srcOf('../src/ui/chat.css');
  assert.ok(css.includes('.om-occupancy-banner {'), '样式块存在');
  assert.ok(css.includes('.om-occupancy-banner[hidden] { display: none; }'), 'hidden 显式兜底（防别的 display 规则盖掉）');
});
