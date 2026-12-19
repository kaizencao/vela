// 会话分键存储 单元测试（node:test，不开浏览器、不联网）。
// 第十七轮把 src/storage/conversations.js 从单键整表换成 conv:<id> 分键 + conversations.index
// 顺序索引 + 旧整表逐条迁移。这里钉住的是数据路径本身：
//   saveConversations   差量写：相同列表零写入、改一条只写一条、增删、新建记录+index 同一次 set
//   updateConversation  只碰 conv:<id> 单键、持锁（假 navigator.locks 记录了请求）、index 兜底追加
//   deleteConversation  两步（先删记录键再改 index）、迁移卡住时旧表兜底不复活
//   loadConversations   自愈（index 指向缺失记录剔除 / 旧表记录补进尾部）、迁移全链、
//                       中断恢复（新者胜 / 单条失败停在那条续搬）、不整表复制（配额档位）、分批 ≤500
// 对外 API 形状不变（找不到的 id update 返回 null、delete 不炸、newConversation 等构造原样）。
// 假存储支持按键断言写入调用次数与键名（差量写只能这么测），参照 test-perm-runtime-unit 的
// globalThis.chrome 假环境模式；模块级缓存（差量基准）用 query 参数每次拿一份全新模块实例。
// 用法：node scripts/test-storage-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkConv, fakeStorage, freshMod, withChrome, withLocks, withoutLocks, migrationSource,
} from './lib/storage-test-util.mjs';

const OLD_KEY = 'conversations';
const INDEX_KEY = 'conversations.index';
const rk = (id) => (String(id).startsWith('conv:') ? String(id) : `conv:${String(id)}`);

// ---------- 差量写 ----------

test('saveConversations：相同列表零写入（连续两次 / load 之后再存都算）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const list = [mkConv('a', '甲'), mkConv('b', '乙')];
    await mod.saveConversations(list);
    const afterFirst = st.calls.filter((c) => c.op !== 'get').length;
    assert.ok(afterFirst > 0, '第一次要写');
    await mod.saveConversations(list);
    assert.equal(st.calls.filter((c) => c.op !== 'get').length, afterFirst, '相同列表第二次零写入');
    // load 播种缓存后再存：同样零写入
    const loaded = await mod.loadConversations();
    assert.equal(loaded.length, 2);
    await mod.saveConversations(loaded);
    assert.equal(st.calls.filter((c) => c.op !== 'get').length, afterFirst, 'load 后原样再存零写入');
    // 键名正确：分键 + index，没有旧整表键
    const setKeys = st.calls.filter((c) => c.op === 'set').flatMap((c) => c.keys);
    assert.ok(setKeys.includes(INDEX_KEY), 'index 落盘');
    assert.ok(!setKeys.includes(OLD_KEY), '不再写旧整表键');
  });
});

test('saveConversations：改一条只写那一条 + index 不动（顺序没变）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲'), b = mkConv('b', '乙');
    await mod.saveConversations([a, b]);
    st.calls.length = 0;
    const a2 = { ...a, title: '甲改', updatedAt: a.updatedAt + 1 };
    await mod.saveConversations([a2, b]);
    const writes = st.calls.filter((c) => c.op === 'set');
    assert.equal(writes.length, 1, '只发生一次 set');
    assert.deepEqual(writes[0].keys, [rk('conv:a')], '只写改动的那条记录键');
    assert.ok(!writes[0].keys.includes(INDEX_KEY), 'index 顺序没变不重写');
    assert.equal(st.calls.filter((c) => c.op === 'remove').length, 0, '没有删除');
  });
});

test('saveConversations：新建会话的记录和顺序索引在同一次 set 里', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲');
    await mod.saveConversations([a]);
    st.calls.length = 0;
    const c = mkConv('c', '丙');
    await mod.saveConversations([a, c]);
    const writes = st.calls.filter((x) => x.op === 'set');
    assert.equal(writes.length, 1, '一次 set');
    assert.ok(writes[0].keys.includes(rk('conv:c')) && writes[0].keys.includes(INDEX_KEY), '记录 + index 同一次 set');
    assert.equal(st.storage.local.getStore()[INDEX_KEY].length, 2);
    assert.equal(st.calls.filter((x) => x.op === 'remove').length, 0);
  });
});

test('saveConversations：列表里删掉一个 id = 删记录键 + 改 index（先落真值再删，防中断丢数据）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲'), b = mkConv('b', '乙');
    await mod.saveConversations([a, b]);
    st.calls.length = 0;
    await mod.saveConversations([b]);
    const ops = st.calls.filter((x) => x.op !== 'get');
    assert.equal(ops.length, 2, '一次 set + 一次 remove');
    assert.equal(ops[0].op, 'set', '先 set index');
    assert.deepEqual(ops[0].keys, [INDEX_KEY]);
    assert.equal(ops[1].op, 'remove', '后 remove 记录键');
    assert.deepEqual(ops[1].keys, [rk('conv:a')]);
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:b']);
    assert.equal(st.storage.local.getStore()[rk('conv:a')], undefined);
    assert.deepEqual(await mod.loadConversations().then((l) => l.map((c) => c.id)), ['conv:b']);
  });
});

test('saveConversations：删除以存储里的 index 为准（本上下文缓存里没有的 id 也删得掉）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    // 直接铺存储：index 有 z，模块缓存不知道它（模拟别的视图写入后本视图没同步过）
    const z = mkConv('z', '兹');
    await st.storage.local.set({ [rk('conv:z')]: z, [INDEX_KEY]: ['conv:z'] });
    const a = mkConv('a', '甲');
    await mod.saveConversations([a]);
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:a'], 'z 被真值语义删掉');
    assert.equal(st.storage.local.getStore()[rk('conv:z')], undefined);
  });
});

// ---------- updateConversation ----------

test('updateConversation：只碰 conv:<id> 单键（index 已含该 id 时不重写 index），持会话锁', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲'), b = mkConv('b', '乙');
    await mod.saveConversations([a, b]);
    st.calls.length = 0;
    const locks = [];
    withLocks(locks);
    try {
      const before = a.updatedAt;
      const saved = await mod.updateConversation('conv:a', (c) => { c.title = '甲改'; });
      assert.ok(saved && saved.title === '甲改', '返回改后的会话');
      assert.ok(saved.updatedAt >= before, '照旧写 updatedAt');
      const writes = st.calls.filter((x) => x.op === 'set');
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0].keys, [rk('conv:a')], '假存储只收到这一个键的写入');
      assert.deepEqual(locks, [`vela-conv:conv:a`], '锁名含会话 id');
      // b 的记录没被顺手重写（差量缓存不影响：update 走的是单键路径）
      assert.equal(JSON.stringify(st.storage.local.getStore()[rk('conv:b')]), JSON.stringify(b));
    } finally {
      withoutLocks();
    }
  });
});

test('updateConversation：存储里没有的 id 返回 null、不产生写入（照旧行为）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    await mod.saveConversations([mkConv('a', '甲')]);
    st.calls.length = 0;
    const out = await mod.updateConversation('conv:ghost', (c) => { c.title = 'x'; });
    assert.equal(out, null);
    assert.equal(st.calls.filter((x) => x.op !== 'get').length, 0, '零写入');
  });
});

test('updateConversation：记录在、index 缺 → 与记录同一次 set 追加进 index（防御路径）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲');
    await st.storage.local.set({ [rk('conv:a')]: a, [INDEX_KEY]: [] }); // 直接铺：记录在、index 缺
    st.calls.length = 0;
    await mod.updateConversation('conv:a', (c) => { c.title = '甲改'; });
    const writes = st.calls.filter((x) => x.op === 'set');
    assert.equal(writes.length, 1, '一次 set');
    assert.ok(writes[0].keys.includes(rk('conv:a')) && writes[0].keys.includes(INDEX_KEY), '记录 + index 同一次 set');
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:a']);
  });
});

// ---------- deleteConversation ----------

test('deleteConversation：分两步——先删记录键、再改 index；删不存在的 id 不炸', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲'), b = mkConv('b', '乙');
    await mod.saveConversations([a, b]);
    st.calls.length = 0;
    await mod.deleteConversation('conv:a');
    const ops = st.calls.filter((x) => x.op !== 'get');
    assert.equal(ops[0].op, 'remove', '第一步删记录键');
    assert.deepEqual(ops[0].keys, [rk('conv:a')]);
    assert.equal(ops[1].op, 'set', '第二步改 index');
    assert.deepEqual(ops[1].keys, [INDEX_KEY]);
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:b']);
    assert.equal(st.storage.local.getStore()[rk('conv:a')], undefined);
    st.calls.length = 0;
    await mod.deleteConversation('conv:ghost'); // 不存在：不炸，只多一次无效 remove
    const ops2 = st.calls.filter((x) => x.op !== 'get');
    assert.deepEqual(ops2.map((x) => x.op), ['remove'], 'index 没变就不写');
    assert.deepEqual(await mod.loadConversations().then((l) => l.map((c) => c.id)), ['conv:b']);
  });
});

test('deleteConversation：迁移卡住、旧表还压着这个 id 时顺带从旧表拿掉，加载不复活', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲', 10), b = mkConv('b', '乙', 20), c = mkConv('c', '丙', 30);
    // 直接铺一个「迁移卡住」的形状：a 已搬，旧表压着 b、c，index 已含全部（归并补进过尾部）
    await st.storage.local.set({
      [rk('conv:a')]: a,
      [OLD_KEY]: [b, c],
      [INDEX_KEY]: ['conv:a', 'conv:b', 'conv:c'],
    });
    await mod.deleteConversation('conv:b');
    assert.deepEqual(st.storage.local.getStore()[OLD_KEY], [c], '旧表里也拿掉了');
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:a', 'conv:c']);
    const loaded = await mod.loadConversations();
    assert.deepEqual(loaded.map((x) => x.id), ['conv:a', 'conv:c'], 'b 不复活，c 照常归并');
  });
});

// ---------- load 自愈 ----------

test('loadConversations：index 指向缺失记录 → 自动剔除并落盘（删除两步被打断的修复）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲');
    await st.storage.local.set({ [rk('conv:a')]: a, [INDEX_KEY]: ['conv:a', 'conv:ghost'] });
    const loaded = await mod.loadConversations();
    assert.deepEqual(loaded.map((x) => x.id), ['conv:a']);
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:a'], '剔除落盘');
  });
});

test('loadConversations：损坏 index（脏条目 / 非数组 / 全量扫修复）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲');
    // 脏条目：去重 + 清洗，并把洗过的 index 落盘
    await st.storage.local.set({ [rk('conv:a')]: a, [INDEX_KEY]: ['conv:a', 'conv:a', 42, '', 'conv:a'] });
    const loaded = await mod.loadConversations();
    assert.deepEqual(loaded.map((x) => x.id), ['conv:a']);
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:a']);
    // index 键在但整个损坏（非数组）：防御性 get(null) 全量扫一遍，把孤儿记录补进 index 尾部
    await st.storage.local.set({ [INDEX_KEY]: '垃圾' });
    const again = await mod.loadConversations();
    assert.deepEqual(again.map((x) => x.id), ['conv:a'], '记录兜底补进 index');
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:a']);
    // index 键不在（新装的样子）不触发全量扫：孤儿记录不可见是设计内的边界
    await st.storage.local.remove(INDEX_KEY);
    const empty = await mod.loadConversations();
    assert.deepEqual(empty, []);
    assert.equal(st.storage.local.getStore()[INDEX_KEY], undefined, '没扫、没写');
  });
});

// ---------- 迁移 ----------

test('迁移全链：seed 旧表 → load → 分键落位、旧表键删除、顺序与内容逐字不变', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲', 10), b = mkConv('b', '乙', 20), c = mkConv('c', '丙', 30);
    await st.storage.local.set({ [OLD_KEY]: [a, b, c] });
    const loaded = await mod.loadConversations();
    assert.deepEqual(loaded.map((x) => x.id), ['conv:a', 'conv:b', 'conv:c'], '侧栏顺序保持旧表顺序');
    const store = st.storage.local.getStore();
    assert.equal(store[OLD_KEY], undefined, '旧表键删除');
    assert.deepEqual(store[INDEX_KEY], ['conv:a', 'conv:b', 'conv:c']);
    for (const [i, conv] of [a, b, c].entries()) {
      assert.equal(JSON.stringify(store[rk(conv.id)]), JSON.stringify(conv), `第 ${i + 1} 条逐字节一致`);
      assert.equal(JSON.stringify(loaded[i]), JSON.stringify(conv), 'load 返回也逐字节一致');
    }
    // 迁移完再 load：不再有迁移动作，结果稳定
    st.calls.length = 0;
    const again = await mod.loadConversations();
    assert.deepEqual(again.map((x) => x.id), ['conv:a', 'conv:b', 'conv:c']);
    assert.equal(st.calls.filter((x) => x.op !== 'get').length, 0, '第二次加载零写入');
  });
});

test('迁移中断恢复：旧表 3 条 + 分键已有其中 1 条的旧版本 → 新者胜、旧表清空', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const oldA = mkConv('a', '甲新', 200), b = mkConv('b', '乙', 20), c = mkConv('c', '丙', 30);
    const staleA = { ...mkConv('a', '甲旧', 10), updatedAt: 100 };
    await st.storage.local.set({
      [OLD_KEY]: [oldA, b, c],
      [rk('conv:a')]: staleA, // 上次中断留下的旧版本
      [INDEX_KEY]: ['conv:a'],
    });
    const loaded = await mod.loadConversations();
    assert.deepEqual(loaded.map((x) => x.id), ['conv:a', 'conv:b', 'conv:c']);
    const store = st.storage.local.getStore();
    assert.equal(store[OLD_KEY], undefined, '旧表清空');
    assert.equal(JSON.stringify(store[rk('conv:a')]), JSON.stringify(oldA), 'updatedAt 新的胜');
    assert.deepEqual(store[INDEX_KEY], ['conv:a', 'conv:b', 'conv:c']);
  });
});

test('迁移中断恢复（反方向）：分键里的版本比旧表新 → 留分键的，旧表照样清空', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const staleA = { ...mkConv('a', '甲旧', 10), updatedAt: 100 };
    const freshA = { ...mkConv('a', '甲新', 300), updatedAt: 200 };
    await st.storage.local.set({
      [OLD_KEY]: [staleA],
      [rk('conv:a')]: freshA,
      [INDEX_KEY]: ['conv:a'],
    });
    const loaded = await mod.loadConversations();
    assert.deepEqual(loaded.map((x) => x.id), ['conv:a']);
    assert.equal(st.storage.local.getStore()[OLD_KEY], undefined);
    assert.equal(JSON.stringify(st.storage.local.getStore()[rk('conv:a')]), JSON.stringify(freshA));
  });
});

test('不整表复制：配额调到「整表复制必炸、逐条搬刚好够」的档位，迁移照样完成', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const convs = ['a', 'b', 'c'].map((id, i) => mkConv(id, `${id}的标题`, 100 + i, 400)); // 每条带 400 字符正文
    // 配额 = 最终分键布局（3 条记录 + index）+ 最大一条的空间（逐条搬的峰值只多在途这一条）+ 余量
    const recordBytes = (c) => JSON.stringify(c).length + rk(c.id).length;
    const finalBytes = convs.reduce((s, c) => s + recordBytes(c), 0)
      + JSON.stringify(convs.map((c) => c.id)).length + INDEX_KEY.length;
    const maxOne = Math.max(...convs.map(recordBytes));
    st.storage.local.setQuota(finalBytes + maxOne + 64);
    // 先钉住档位本身：整表复制（旧表 + 全部分键同时存在）必然超限
    const wholeCopy = {};
    for (const c of convs) wholeCopy[rk(c.id)] = c;
    wholeCopy[OLD_KEY] = convs;
    await assert.rejects(() => st.storage.local.set(wholeCopy), /quota/, '档位验证：整表复制必炸');
    await st.storage.local.set({ [OLD_KEY]: convs });
    const loaded = await mod.loadConversations();
    assert.deepEqual(loaded.map((x) => x.id), convs.map((c) => c.id), '逐条搬完成迁移');
    assert.equal(st.storage.local.getStore()[OLD_KEY], undefined);
    for (const c of convs) {
      assert.equal(JSON.stringify(st.storage.local.getStore()[rk(c.id)]), JSON.stringify(c));
    }
  });
});

test('迁移单条失败：set 半路抛配额 → 停在那条、旧表保留、已搬的不回滚、下次 load 续搬', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲', 10), b = mkConv('b', '乙', 20), c = mkConv('c', '丙', 30);
    await st.storage.local.set({ [OLD_KEY]: [a, b, c] });
    let failB = true;
    st.storage.local.failSet((k) => (failB && k === rk('conv:b') ? 'quota' : null));
    const loaded1 = await mod.loadConversations(); // 不抛给调用方
    const store1 = st.storage.local.getStore();
    assert.deepEqual(loaded1.map((x) => x.id), ['conv:a', 'conv:b', 'conv:c'], '卡住的用户照样看到全部（旧表归并）');
    assert.deepEqual(store1[OLD_KEY], [b, c], '旧表保留 a 之后的部分（a 已搬走）');
    assert.deepEqual(store1[INDEX_KEY], ['conv:a'], 'index 只落了搬成的');
    assert.equal(JSON.stringify(store1[rk('conv:a')]), JSON.stringify(a));
    assert.equal(store1[rk('conv:b')], undefined, '失败的那条没有半成品');
    // 下次 load：失败解除，续搬完成
    failB = false;
    const loaded2 = await mod.loadConversations();
    const store2 = st.storage.local.getStore();
    assert.equal(store2[OLD_KEY], undefined, '旧表清空');
    assert.deepEqual(store2[INDEX_KEY], ['conv:a', 'conv:b', 'conv:c']);
    assert.equal(JSON.stringify(store2[rk('conv:a')]), JSON.stringify(a), '已搬的不回滚');
    assert.equal(JSON.stringify(loaded2[0]), JSON.stringify(a));
    assert.deepEqual(loaded2.map((x) => x.id), ['conv:a', 'conv:b', 'conv:c']);
  });
});

test('迁移持全局锁：假 navigator.locks 记录到 vela-migration；没有 locks 时降级照常迁移', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲'), b = mkConv('b', '乙');
    await st.storage.local.set({ [OLD_KEY]: [a, b] });
    const locks = [];
    withLocks(locks);
    try {
      await mod.loadConversations();
      assert.ok(locks.includes('vela-migration'), '迁移走了全局锁');
    } finally {
      withoutLocks();
    }
    // 降级：没有 navigator.locks 也能迁移（锁是并发优化不是正确性依赖）
    await st.storage.local.set({ [OLD_KEY]: [a, b] });
    withoutLocks();
    const loaded = await mod.loadConversations();
    assert.deepEqual(loaded.map((x) => x.id), ['conv:a', 'conv:b']);
    assert.equal(st.storage.local.getStore()[OLD_KEY], undefined);
  });
});

test('load 分批取记录：一批 ≤500 键，不 get(null) 全读', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const convs = Array.from({ length: 501 }, (_, i) => mkConv(`c${i}`, `会话${i}`, i + 1));
    await mod.saveConversations(convs);
    st.calls.length = 0;
    const loaded = await mod.loadConversations();
    assert.equal(loaded.length, 501, '501 条全读到');
    assert.deepEqual(loaded.map((c) => c.id), convs.map((c) => c.id), '顺序不变');
    const gets = st.calls.filter((x) => x.op === 'get');
    assert.ok(gets.length > 1, '确实分了批');
    for (const g of gets) {
      assert.ok(Array.isArray(g.keys) && g.keys.length <= 500, `每批 ≤500 键（实际 ${g.keys.length}）`);
      assert.ok(g.keys.every((k) => typeof k === 'string'), '按键名取，不 get(null)');
    }
  });
});

// ---------- 对外 API 形状 ----------

test('对外 API 形状：构造函数与 makeTitle 原样不动；空存储 load 返回空数组', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    assert.deepEqual(await mod.loadConversations(), [], '空存储 → 空数组');
    const conv = mod.newConversation();
    assert.equal(typeof conv.id, 'string');
    assert.ok(conv.id.startsWith('conv:'));
    assert.equal(conv.title, '新对话');
    assert.equal(typeof conv.createdAt, 'number');
    assert.equal(typeof conv.updatedAt, 'number');
    assert.deepEqual(conv.items, []);
    const named = mod.newConversation('自定义');
    assert.equal(named.title, '自定义');
    const u = mod.newUserItem('conv:x', '正文', 'msg:p');
    assert.ok(u.id.startsWith('msg:'));
    assert.deepEqual({ ...u, id: '', createdAt: 0 }, { id: '', conversationId: 'conv:x', type: 'question', parentItemId: 'msg:p', content: '正文', createdAt: 0 });
    const asis = mod.newAssistantItem('conv:x', 'msg:p', '模型');
    assert.deepEqual({ ...asis, id: '', createdAt: 0 }, { id: '', conversationId: 'conv:x', type: 'answer', parentItemId: 'msg:p', content: '', model: '模型', createdAt: 0, stopped: false, error: '' });
    const noParent = mod.newAssistantItem('conv:x', '');
    assert.deepEqual({ ...noParent, id: '', createdAt: 0, model: '' }, { id: '', conversationId: 'conv:x', type: 'answer', parentItemId: '', content: '', model: '', createdAt: 0, stopped: false, error: '' });
    assert.notEqual(mod.uuid(), mod.uuid());
    assert.equal(mod.makeTitle('  a   b  '), 'a b');
    assert.equal(mod.makeTitle('x'.repeat(30)), 'x'.repeat(24) + '…');
    assert.equal(mod.makeTitle('x'.repeat(24)), 'x'.repeat(24));
    assert.equal(mod.makeTitle(''), '新对话');
    assert.equal(mod.makeTitle('   '), '新对话');
  });
});

test('updateConversation 不存在 + deleteConversation 之后 update：语义与旧版一致', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    const a = mkConv('a', '甲');
    await mod.saveConversations([a]);
    await mod.deleteConversation('conv:a');
    assert.equal(await mod.updateConversation('conv:a', () => {}), null, '删掉之后 update 找不到 → null');
    // update 传非函数：不炸（防御，钉住新边界）
    await mod.saveConversations([a]);
    assert.equal(await mod.updateConversation('conv:a', null), null, 'fn 不是函数返回 null 不抛');
    const still = await mod.loadConversations();
    assert.equal(still.length, 1, '坏调用不写坏数据');
  });
});

test('红线钉子：迁移源码里「读回核对」先于「从旧表拿掉」（行为层等价钉子在单条失败那条）', () => {
  const src = migrationSource();
  const verify = src.indexOf('migrate-verify-failed');
  assert.ok(verify > 0, '读回核对存在');
  const shrink = src.lastIndexOf('remaining = remaining.slice(1)');
  assert.ok(shrink > verify, '核对抛错点在正常路径「从旧表拿掉」之前');
});
