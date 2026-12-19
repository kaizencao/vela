// 容量提示 + 写满处理 单元测试（node:test，不开浏览器、不联网、不连 bridge）。
// 第十九轮（TRD §4.6 / GB-1 写满时不丢内容）。这里钉住：
//   常量与文案  TRD 固定原文逐字（横幅 / 两个按钮 / 「已保存」）、重试 30s、防抖 200ms、
//               阈值 0.8（含 79.9%/80.0% 边界）、session 键前缀、配额兜底 10MB
//   用量读取    getBytesInUse(null) 优先 / 缺 API 自算 / 读失败按 0 不炸 / QUOTA_BYTES 缺失回退
//   未保存标记  mark / clear / 幂等 / session 镜像 / 跨视图事件互见 / 垃圾值不认 /
//               refresh 初读 / session 不可用只留内存（绝不炸）
//   差量写      逐条失败隔离（A 成 B 败 → A 落盘 B 报失败）/ 基线只在落盘成功后前进
//              （失败后重试必补写——旧病根的回归钉）/ 内容未变不重写 / 新会话记录与
//               顺序索引同一次 set / 换序单独写 index / 删除尽力而为且失败可重试
//   单键写      updateConversation 写满照旧抛错（存储层契约不变）、记录与基线不被污染
//   清理数据    listConversationSizes 只认会话记录、按字节降序、垃圾键不算
//   接线        chat-ui 保存包装（失败接住 → 标记 → 链不断）、三处帧持久化的内存真值同步、
//               收尾/同步整表替换的未保存并回、双触发自动重试（onChanged 防抖 + 30s 兜底）
//               与让路门禁、删除会话清标记、shell 结构（主数组 / 横幅 / 提示条）、
//               警示色 token（亮暗两套）、设置页存储占用面板与保存失败上报；
//               标记绝不进 chrome.storage.local / 会话记录字段
// 用法：node scripts/test-capacity-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  UNSAVED_BANNER_TEXT, UNSAVED_EXPORT_LABEL, UNSAVED_SETTINGS_LABEL, SAVED_TOAST,
  RETRY_INTERVAL_MS, RETRY_DEBOUNCE_MS, CAPACITY_WARN_RATIO, UNSAVED_PREFIX, FALLBACK_QUOTA_BYTES,
  capacityHintText, CAPACITY_FULL_HINT_TEXT,
  unsavedKey, isUnsavedKey, convIdOfUnsavedKey, isCapacityWarn,
  getStorageUsage, createUnsavedMarks, listConversationSizes,
} from '../src/storage/capacity.js';
import { fakeStorage, withChrome, mkConv, freshMod } from './lib/storage-test-util.mjs';

const srcOf = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
// 取 startMarker 与 endMarker 之间的源码段（接线断言用：只看那一段里有没有该有的调用）
function segment(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.ok(a >= 0, `源码里找不到段落起点：${startMarker}`);
  const b = src.indexOf(endMarker, a + startMarker.length);
  assert.ok(b > a, `源码里找不到段落终点：${endMarker}`);
  return src.slice(a, b);
}
const countOf = (src, needle) => src.split(needle).length - 1;

// ---------- 常量与文案（TRD 原文逐字） ----------

test('常量钉值：横幅 / 按钮 / toast 逐字 TRD 原文；间隔与阈值钉值', () => {
  assert.equal(UNSAVED_BANNER_TEXT, '未保存：存储已满，先导出或删除旧会话');
  assert.equal(UNSAVED_EXPORT_LABEL, '导出这个对话');
  assert.equal(UNSAVED_SETTINGS_LABEL, '去设置清理');
  assert.equal(SAVED_TOAST, '已保存');
  assert.equal(RETRY_INTERVAL_MS, 30_000);
  assert.equal(RETRY_DEBOUNCE_MS, 200);
  assert.equal(CAPACITY_WARN_RATIO, 0.8);
  assert.equal(UNSAVED_PREFIX, 'omUnsaved:');
  assert.equal(FALLBACK_QUOTA_BYTES, 10 * 1024 * 1024);
});

test('键名三件套与阈值边界：前缀、识别、回取 id；0.8 含边界、79.9% 不警', () => {
  assert.equal(unsavedKey('conv:a'), 'omUnsaved:conv:a');
  assert.equal(isUnsavedKey('omUnsaved:conv:a'), true);
  assert.equal(isUnsavedKey('omBypass:conv:a'), false);
  assert.equal(isUnsavedKey('conversations'), false);
  assert.equal(isUnsavedKey(42), false);
  assert.equal(convIdOfUnsavedKey('omUnsaved:conv:a'), 'conv:a');
  assert.equal(convIdOfUnsavedKey('pendingTask'), '');
  assert.equal(isCapacityWarn(0.799), false, '79.9% 不警');
  assert.equal(isCapacityWarn(0.8), true, '80.0% 整警（含边界）');
  assert.equal(isCapacityWarn(1), true);
  assert.equal(isCapacityWarn('0.8'), true, '字符串数字也认（Number 归一）');
  assert.equal(isCapacityWarn(NaN), false);
});

test('提示文案：80% 文案含「存储」与百分比数字；写满文案是独立一句', () => {
  assert.ok(capacityHintText(84).includes('存储'));
  assert.ok(capacityHintText(84).includes('84%'));
  assert.ok(capacityHintText(80).includes('80%'));
  assert.ok(CAPACITY_FULL_HINT_TEXT.includes('存储'));
  assert.ok(CAPACITY_FULL_HINT_TEXT.includes('导出'));
  assert.notEqual(capacityHintText(80), CAPACITY_FULL_HINT_TEXT);
});

// ---------- getStorageUsage ----------

test('用量读取：getBytesInUse(null) 优先，QUOTA_BYTES 为分母', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    st.storage.local.setQuota(1000);
    await st.storage.local.set({ j: 'x'.repeat(797) }); // used = 1 + 799 = 800 → 恰 80%
    const u = await getStorageUsage();
    assert.equal(u.used, 800);
    assert.equal(u.quota, 1000);
    assert.equal(u.ratio, 0.8);
    assert.equal(st.calls.some((c) => c.op === 'getBytesInUse'), true, '走了 getBytesInUse');
  });
});

test('用量读取：缺 getBytesInUse 时 get(null) 自算（键名 + 值 JSON 字节）；缺 QUOTA_BYTES 回退 10MB', async () => {
  const st = fakeStorage();
  const localOnly = { get: st.storage.local.get, set: st.storage.local.set, remove: st.storage.local.remove };
  await withChrome({ storage: { local: localOnly } }, async () => {
    await st.storage.local.set({ j: 'x'.repeat(3) }); // used = 1 + 5 = 6
    const u = await getStorageUsage();
    assert.equal(u.used, 6);
    assert.equal(u.quota, FALLBACK_QUOTA_BYTES, 'QUOTA_BYTES 缺失按 chrome.storage.local 默认配额算');
    assert.ok(u.ratio > 0 && u.ratio < 0.001);
  });
});

test('用量读取：get 都失败按 0 算，绝不炸；chrome 缺席同理', async () => {
  await withChrome({ storage: { local: { QUOTA_BYTES: 100, get: async () => { throw new Error('boom'); }, getBytesInUse: async () => { throw new Error('boom'); } } } }, async () => {
    const u = await getStorageUsage();
    assert.equal(u.used, 0);
    assert.equal(u.ratio, 0);
  });
  await withChrome({}, async () => {
    const u = await getStorageUsage();
    assert.equal(u.used, 0);
    assert.equal(u.quota, FALLBACK_QUOTA_BYTES);
  });
});

// ---------- 未保存标记 ----------

test('标记生命周期：mark 写 session 镜像 / 幂等不覆盖首次时间 / clear 删镜像并派事件', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const events = [];
    const m = createUnsavedMarks({ onChange: (id, present) => events.push([id, present]) });
    m.mark('conv:a');
    assert.ok(m.has('conv:a'));
    const store = st.storage.session.getStore();
    assert.ok(store['omUnsaved:conv:a'], 'session 镜像落键');
    assert.ok(Number.isFinite(store['omUnsaved:conv:a'].at));
    assert.deepEqual(events, [['conv:a', true]]);
    m.mark('conv:a'); // 幂等：不覆盖首次时间、不重复派事件、不重复写
    assert.deepEqual(events, [['conv:a', true]]);
    assert.equal(Object.keys(st.storage.session.getStore()).length, 1);
    m.clear('conv:a');
    assert.ok(!m.has('conv:a'));
    assert.equal(st.storage.session.getStore()['omUnsaved:conv:a'], undefined);
    assert.deepEqual(events, [['conv:a', true], ['conv:a', false]]);
    m.clear('conv:a'); // 再清无害
    assert.deepEqual(events, [['conv:a', true], ['conv:a', false]]);
  });
});

test('跨视图互见：别的视图经 session 事件即时同步；垃圾值不认；本视图自写的回声被吸收', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const events = [];
    const m = createUnsavedMarks({ onChange: (id, present) => events.push([id, present]) });
    st.storage.session.emit('omUnsaved:conv:b', undefined, { at: 5 }); // 别的界面标了
    assert.ok(m.has('conv:b'));
    st.storage.session.emit('omUnsaved:conv:b', { at: 5 }, undefined); // 别的界面清了
    assert.ok(!m.has('conv:b'));
    st.storage.session.emit('omUnsaved:conv:c', undefined, 'garbage'); // 形状不对不认
    st.storage.session.emit('omUnsaved:conv:c', undefined, { novalue: 1 });
    assert.ok(!m.has('conv:c'));
    st.storage.session.emit('omOccupancy:conv:d', undefined, { at: 1 }); // 别的键不认
    assert.ok(!m.has('conv:d'));
    // 本视图自写引发的回声事件：内存已同步过，不重复派事件
    m.mark('conv:e'); // session.set 会 fire 一次回声
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(events.filter(([id]) => id === 'conv:e'), [['conv:e', true]], '回声被吸收，只留本视图那一次');
    assert.deepEqual(events, [['conv:b', true], ['conv:b', false], ['conv:e', true]]);
  });
});

test('refresh 初读：session 里还在的标记装进内存（重载 / 新开视图）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    await st.storage.session.set({ 'omUnsaved:conv:d': { at: 9 }, 'omUnsaved:conv:junk': '垃圾' });
    const m = createUnsavedMarks({});
    await m.refresh();
    assert.ok(m.has('conv:d'));
    assert.ok(!m.has('conv:junk'), '垃圾值不装');
    assert.deepEqual(m.ids().sort(), ['conv:d']);
  });
});

test('session 不可用：只留内存标记，mark / clear / refresh 全程不炸', async () => {
  await withChrome({ storage: { local: fakeStorage().storage.local } }, async () => {
    const events = [];
    const m = createUnsavedMarks({ onChange: (id, present) => events.push([id, present]) });
    m.mark('conv:a');
    assert.ok(m.has('conv:a'));
    m.clear('conv:a');
    await m.refresh();
    assert.deepEqual(events, [['conv:a', true], ['conv:a', false]]);
  });
  await withChrome({}, async () => {
    const m = createUnsavedMarks({});
    m.mark('conv:a');
    assert.ok(m.has('conv:a'));
    m.clear('conv:a');
    await m.refresh();
    assert.ok(!m.has('conv:a'));
  });
});

// ---------- 差量写：逐条失败隔离 + 基线只在落盘成功后前进 ----------

test('逐条隔离：A 成 B 败 → A 落盘、B 进 failedIds；本条失败不拦后面的条目', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const m = await freshMod();
    const a = mkConv('a', '甲', 1);
    const b = mkConv('b', '乙', 2);
    const c = mkConv('c', '丙', 3);
    st.storage.local.failSet((k) => (k === 'conv:b' ? 'quota exceeded' : null));
    const r = await m.saveConversations([a, b, c]);
    assert.deepEqual(r, { savedIds: ['conv:a', 'conv:c'], failedIds: ['conv:b'] }, '中间失败不拦后面');
    const store = st.storage.local.getStore();
    assert.ok(store['conv:a'] && store['conv:c'], '成功的真的落盘');
    assert.equal(store['conv:b'], undefined, '失败的没落盘');
  });
});

test('基线只在落盘成功后前进（回归钉）：失败后重放必补写；成功过的不重写', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const m = await freshMod();
    const a = mkConv('a', '甲', 1);
    const b = mkConv('b', '乙', 2);
    st.storage.local.failSet((k) => (k === 'conv:b' ? 'quota exceeded' : null));
    const r1 = await m.saveConversations([a, b]);
    assert.deepEqual(r1.failedIds, ['conv:b']);
    // 旧病根：基线在 await 前前进 → 下次差量把 B 当「没变化」跳过 → B 静默永久丢失。
    // 修后：B 的基线没前进，放开配额再存必补写
    st.storage.local.failSet(() => null);
    const before = st.calls.length;
    const r2 = await m.saveConversations([a, b]);
    assert.deepEqual(r2, { savedIds: ['conv:b'], failedIds: [] }, '失败记录重试补写');
    const sets = st.calls.slice(before).filter((x) => x.op === 'set');
    assert.equal(sets.length, 1, '只补写 B 一次');
    assert.ok(sets[0].keys.includes('conv:b'), '补的是 B');
    assert.ok(!sets[0].keys.includes('conv:a'), 'A 基线已前进（首轮真落盘），不再重写');
  });
});

test('新会话记录与顺序索引同一次 set（原子）；内容未变不重写；换序单独写 index', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const m = await freshMod();
    const a = mkConv('a', '甲', 1);
    await m.saveConversations([a]);
    // 新会话：记录 + index 同一次 set
    const b = mkConv('b', '乙', 2);
    let before = st.calls.length;
    await m.saveConversations([a, b]);
    let sets = st.calls.slice(before).filter((x) => x.op === 'set');
    assert.equal(sets.length, 1);
    assert.ok(sets[0].keys.includes('conv:b') && sets[0].keys.includes('conversations.index'), '原子 set');
    // 内容未变：一次写都不发生
    before = st.calls.length;
    await m.saveConversations([a, b]);
    assert.equal(st.calls.slice(before).filter((x) => x.op === 'set' || x.op === 'remove').length, 0, '零变化零写');
    // 换序（无新键）：单独写一次 index
    before = st.calls.length;
    await m.saveConversations([b, a]);
    sets = st.calls.slice(before).filter((x) => x.op === 'set');
    assert.equal(sets.length, 1);
    assert.deepEqual(sets[0].keys, ['conversations.index'], '只有 index');
  });
});

test('删除：不在列表里的 id 被 remove（尽力而为；remove 失败下次差量再试）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const m = await freshMod();
    const a = mkConv('a', '甲', 1);
    const b = mkConv('b', '乙', 2);
    await m.saveConversations([a, b]);
    let before = st.calls.length;
    await m.saveConversations([a]); // b 不在列表 = 删除
    const rm = st.calls.slice(before).filter((x) => x.op === 'remove');
    assert.equal(rm.length, 1, '有 remove 调用');
    assert.ok(rm[0].keys.includes('conv:b'), '删的是记录键');
    assert.equal(st.storage.local.getStore()['conv:b'], undefined);
    assert.ok(!st.storage.local.getStore()['conversations.index'].includes('conv:b'), 'index 同步更新');
    // remove 失败：基线已清，下次差量重试删除（记录还在时 removeIds 以存储 index 为准会再算上它）
    st.storage.local.failSet(() => null);
    await m.saveConversations([a, b]);
    st.storage.local.failSet((k) => (k === 'conv:b' ? 'boom' : null)); // 只让 remove 撞（set 对 conv:b 不再发生——内容已存）
    await m.saveConversations([a]);
    assert.equal(st.storage.local.getStore()['conv:b'], undefined, 'remove 失败后重试删掉');
  });
});

test('失败的新会话：下次差量必补写，记录落盘且索引收敛（index 可能已先行落盘——单独写不拦记录重试）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const m = await freshMod();
    const a = mkConv('a', '甲', 1);
    st.storage.local.failSet((k) => (k === 'conv:a' ? 'quota exceeded' : null));
    const r = await m.saveConversations([a]);
    assert.deepEqual(r.failedIds, ['conv:a']);
    st.storage.local.failSet(() => null);
    before_count = st.calls.length;
    const r2 = await m.saveConversations([a]);
    assert.deepEqual(r2.savedIds, ['conv:a']);
    const sets = st.calls.slice(before_count).filter((x) => x.op === 'set');
    assert.equal(sets.length, 1);
    assert.ok(sets[0].keys.includes('conv:a'), '记录补写');
    assert.ok(st.storage.local.getStore()['conversations.index'].includes('conv:a'), '索引收敛');
    assert.equal(st.storage.local.getStore()['conv:a'].title, '甲', '内容完整');
  });
});
let before_count = 0; // 上一个测试用（模块顶层 let，测试间互不依赖）

// ---------- 单键写：存储层契约不变（抛错照旧抛），基线不被污染 ----------

test('updateConversation：写满照旧抛错给上层接（chat-ui 包装）；记录与基线不被污染；放开后成功', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const m = await freshMod();
    const a = mkConv('a', '甲', 1);
    await m.saveConversations([a]);
    st.storage.local.failSet(() => 'quota exceeded');
    await assert.rejects(
      m.updateConversation('conv:a', (c) => { c.pinned = true; }),
      /quota/,
      '存储层契约不变：单键写失败抛错',
    );
    const store = st.storage.local.getStore();
    assert.equal(store['conv:a'].pinned, undefined, '记录没被改坏');
    // 放开后重试成功，改动落盘；之后整表差量不再重写（基线被 updateConversation 正确推进）
    st.storage.local.failSet(() => null);
    const saved = await m.updateConversation('conv:a', (c) => { c.pinned = true; });
    assert.equal(saved.pinned, true);
    const before = st.calls.length;
    await m.saveConversations([{ ...a, pinned: true, updatedAt: saved.updatedAt }]);
    assert.equal(st.calls.slice(before).filter((x) => x.op === 'set').length, 0, '基线已推进，无重写');
  });
});

test('updateConversation：记录不存在照旧返回 null（不抛错、不落盘）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const m = await freshMod();
    assert.equal(await m.updateConversation('conv:ghost', (c) => { c.x = 1; }), null);
  });
});

// ---------- 设置页清理数据 ----------

test('listConversationSizes：只认会话记录、按字节降序、标题缺省兜底、读失败空列表', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const big = mkConv('big', '大', 1);
    big.items = [{ id: 'msg:big', type: 'question', content: '甲'.repeat(200), createdAt: 1, parentItemId: '' }];
    const small = mkConv('small', '小', 2);
    await st.storage.local.set({
      'conv:big': big,
      'conv:small': small,
      'conv:notitle': { id: 'conv:notitle', items: [] },
      'junk:1': 'x'.repeat(5000),
      'conversations.index': ['conv:big', 'conv:small'],
      conversations: { v: 0, conversations: [] },
    });
    const rows = await listConversationSizes();
    assert.deepEqual(
      [...rows.map((r) => r.id)].sort(),
      ['conv:big', 'conv:notitle', 'conv:small'],
      '垃圾键 / 索引 / 旧表不算',
    );
    assert.ok(rows.every((r, i) => i === 0 || rows[i - 1].bytes >= r.bytes), '按记录字节降序');
    assert.equal(rows.find((r) => r.id === 'conv:notitle').title, '（无标题）');
    assert.ok(rows[0].bytes > rows[2].bytes);
  });
  await withChrome({}, async () => {
    assert.deepEqual(await listConversationSizes(), []);
  });
});

// ---------- 接线：chat-ui 保存包装与三处帧持久化的内存真值同步 ----------

test('接线：保存包装存在——storeSaveConversations/storeUpdateConversation 遮蔽、失败接住标「未保存」、链不被毒死', () => {
  const src = srcOf('../src/ui/chat-ui.js');
  const wrap = segment(src, '// ---- 保存包装（第十九轮', '// 会话字段小改');
  assert.ok(src.includes('saveConversations as storeSaveConversations'), '导入别名遮蔽');
  assert.ok(src.includes('updateConversation as storeUpdateConversation'), '导入别名遮蔽');
  assert.ok(wrap.includes('async function saveConversations(list)'), '本地同名包装（调用点零改动）');
  assert.ok(wrap.includes('await storeSaveConversations(list)'));
  assert.ok(wrap.includes('async function updateConversation(convId, fn)'));
  assert.ok(wrap.includes('await storeUpdateConversation(convId, fn)'));
  assert.ok(wrap.includes('unsaved.clear(id)'), '成功清标记');
  assert.ok(wrap.includes(`showToast(R.toast, SAVED_TOAST)`), '保存成功 toast「已保存」');
  assert.ok(wrap.includes("for (const id of r?.failedIds || []) unsaved.mark(id);"), '结构化失败（failedIds）也标——发送第一笔提问落盘走的就是这条路');
  assert.ok(wrap.includes('unsaved.mark(c.id)'), '整层失败整批标');
  assert.ok(wrap.includes('unsaved.mark(convId)'), '单键失败标该会话');
  assert.ok(wrap.includes('return { savedIds: [], failedIds: [] }'), '整层失败返回空结果不抛');
  assert.ok(wrap.includes('return null'), '单键失败返回 null 不抛');
});

test('接线：三处帧持久化都先同步内存真值（LLM / agent / 连读；persistNow 补 stopped 同在内）', () => {
  const src = srcOf('../src/ui/chat-ui.js');
  const MEM_SYNC = 'const mem = conversations.find((c) => c.id === conv.id)?.items.find((i) => i.id === answer.id);';
  assert.equal(countOf(src, MEM_SYNC), 6, 'LLM persist+persistNow、agent persist、agent stopped、连读 persist+persistNow');
  // agent 轮的额外链路也同步内存：会话 id（resume 不断）、上下文注入标记、停止标记
  assert.ok(src.includes('if (agentTurn?.state.agentSessionId) conv.agentSessionId = agentTurn.state.agentSessionId;'), 'agentSessionId 内存同步');
  assert.ok(src.includes('conv.pageCtxSent = true;'), 'pageCtxSent 内存同步');
  assert.ok(src.includes('turnStateToMeta(agentTurn.state, agentId)'), 'agent meta 内存同步与存储写同源');
});

test('接线：全部整表替换点都过 keepUnsavedConvs（init / 删除后 / LLM 收尾 / agent 收尾 / 停止轮 / 连读收尾 / 多视图同步）', () => {
  const src = srcOf('../src/ui/chat-ui.js');
  assert.equal(countOf(src, 'keepUnsavedConvs('), 8, '定义 + 7 个调用点');
  assert.ok(src.includes('conversations = keepUnsavedConvs(await loadConversations());'), 'init / 删除后 / 停止轮 / 连读收尾');
  assert.equal(countOf(src, 'conversations = keepUnsavedConvs(await loadConversations());'), 4);
  assert.equal(countOf(src, 'conversations = keepUnsavedConvs(fresh);'), 3, 'LLM 收尾 / agent 收尾 / 多视图同步');
  const def = segment(src, 'function keepUnsavedConvs(fresh)', '// 会话字段小改');
  assert.ok(def.includes('unsaved.has(c.id)'), '只并带标记的');
  assert.ok(def.includes('out[k] = conv;'), 'fresh 里有的原位换内存版');
  assert.ok(def.includes('out.splice(at, 0, conv);'), 'fresh 缺的原位并回');
});

// ---------- 接线：双触发自动重试 + 让路门禁 + 删除清标记 ----------

test('接线：本地 onChanged 双职责——删除的会话清标记（删除意图优先）+ 防抖重试与用量刷新', () => {
  const src = srcOf('../src/ui/chat-ui.js');
  const seg = segment(src, '// 本地存储变化（第十九轮', '// 多视图同步');
  assert.ok(seg.includes("if (area !== 'local') return;"), '只看本地');
  assert.ok(seg.includes("k.startsWith('conv:') && ch.newValue === undefined"), '记录键被删');
  assert.ok(seg.includes('unsaved.clear(k)'), '删除意图优先：清标记，不再并回不再重试');
  assert.ok(seg.includes('refreshCapacityUsage();'), '用量跟上（80% 提示）');
  assert.ok(seg.includes('clearTimeout(retryDebounce)'), '防抖');
  assert.ok(seg.includes(`setTimeout(() => { retryDebounce = 0; void retryUnsavedSaves(); }, RETRY_DEBOUNCE_MS)`), '触发一：存储变化 200ms 后重试');
});

test('接线：30 秒兜底定时器由标记启停；重试让路（streaming / preparing / patchPending）', () => {
  const src = srcOf('../src/ui/chat-ui.js');
  const cap = segment(src, '// ---- 容量与自动重试（第十九轮', '// 本地存储变化（第十九轮');
  assert.ok(cap.includes(`setInterval(() => { void retryUnsavedSaves(); }, RETRY_INTERVAL_MS)`), '触发二：30 秒兜底');
  assert.ok(cap.includes('if (retryTimer || !unsaved.ids().length) return;'), '不空转不重复');
  assert.ok(cap.includes('clearInterval(retryTimer); retryTimer = 0;'), '标记清零即停');
  const retry = segment(cap, 'async function retryUnsavedSaves()', 'function ensureRetryTimer');
  assert.ok(retry.includes('if (!unsaved.ids().length) return;'));
  assert.ok(retry.includes('if (streaming || preparing || patchPending) return;'), '让路门禁：不与帧写交错');
  assert.ok(retry.includes('await saveConversations(conversations);'), '重试 = 现成保存路径重放');
  const marks = segment(src, 'const unsaved = createUnsavedMarks({', '});');
  assert.ok(marks.includes('ensureRetryTimer()') && marks.includes('stopRetryTimerIfIdle()'), '标记增删启停定时器');
  assert.ok(marks.includes('syncUnsavedUi()'), '标记变化推进横幅');
});

test('接线：容量提示——写满强制显示并换写满文案；80% 可关闭（本次页面会话）；× 不落盘', () => {
  const src = srcOf('../src/ui/chat-ui.js');
  const cap = segment(src, '// ---- 容量与自动重试（第十九轮', '// 本地存储变化（第十九轮');
  assert.ok(cap.includes('const full = unsaved.ids().length > 0;'));
  assert.ok(cap.includes('isCapacityWarn(capRatio) && !capHintClosed'), '80% 且未被 × 关');
  assert.ok(cap.includes('CAPACITY_FULL_HINT_TEXT'), '写满换写满文案');
  assert.ok(cap.includes('capacityHintText('), '80% 文案按实时占比生成');
  assert.ok(cap.includes('capHintClosed = true;'), '× 只关本次页面会话');
  assert.ok(!cap.includes("storage.session"), '× 状态不落任何盘');
  assert.ok(src.includes('refreshCapacityUsage(); // 用量初读'), '加载时读一次用量');
  assert.ok(src.includes('syncUnsavedUi(); // 未保存横幅就位'), '加载时就位');
});

test('接线：横幅动作——导出与顶栏导出钮共用同一处理；去设置清理走 openOptionsPage 失败 toast', () => {
  const src = srcOf('../src/ui/chat-ui.js');
  const open = segment(src, 'function openExportPop()', 'R.exportBtn.addEventListener');
  assert.ok(open.includes('conversations.find((c) => c.id === currentId)'), '作用于当前会话');
  assert.ok(src.includes("R.exportBtn.addEventListener('click', openExportPop);"));
  assert.ok(src.includes("R.unsavedExport.addEventListener('click', openExportPop);"), '横幅导出共用');
  const act = segment(src, '// ---- 未保存横幅动作（第十九轮', '// ---- 网页上下文');
  assert.ok(act.includes('R.unsavedExport.contains(e.target)'), '点横幅导出钮本身不触发导出弹层的「点外收起」');
  assert.ok(act.includes('chrome.runtime.openOptionsPage'), '去设置清理');
  assert.ok(act.includes('UNSAVED_SETTINGS_FAIL_TOAST'), '失败 toast 兜底');
});

test('接线：标记绝不进 chrome.storage.local、绝不进会话记录字段', () => {
  const chatUi = srcOf('../src/ui/chat-ui.js');
  assert.equal(countOf(chatUi, 'omUnsaved'), 0, 'chat-ui 不碰标记键（镜像全在 capacity.js）');
  const cap = srcOf('../src/storage/capacity.js');
  assert.ok(cap.includes('storage?.session'), '标记只走 session');
  assert.equal(countOf(cap, 'local.set'), 0, 'capacity.js 从不写 local');
  assert.equal(countOf(cap, 'local.remove'), 0);
  const convSrc = srcOf('../src/storage/conversations.js');
  assert.equal(countOf(convSrc, 'omUnsaved'), 0, '标记不进会话记录键空间');
  assert.equal(countOf(convSrc, UNSAVED_BANNER_TEXT), 0, '横幅文案不进存储层');
});

// ---------- 接线：shell 结构 ----------

test('shell：主数组恰为 [topbar, bypassBanner, occupancyBanner, unsavedBanner, messages, composer, jump]', () => {
  const shell = srcOf('../src/ui/shell.js');
  assert.ok(shell.includes("import {\n  UNSAVED_BANNER_TEXT, UNSAVED_EXPORT_LABEL, UNSAVED_SETTINGS_LABEL,"), '文案来自模块常量');
  assert.ok(shell.includes('[topbar, bypassBanner, occupancyBanner, unsavedBanner, messages, composer, jump]'), '主数组钉死');
  const banner = segment(shell, "const unsavedExport = el('button'", 'jump.hidden = true;');
  assert.ok(banner.includes('UNSAVED_BANNER_TEXT'), '横幅文案 TRD 原文');
  assert.ok(banner.includes('UNSAVED_EXPORT_LABEL'), '导出按钮 TRD 原文');
  assert.ok(banner.includes('UNSAVED_SETTINGS_LABEL'), '设置按钮 TRD 原文');
  assert.ok(banner.includes("'om-unsaved-export'"), '按钮 id 给 e2e / 单测');
  assert.ok(banner.includes("'om-unsaved-settings'"));
  assert.ok(banner.includes('unsavedBanner.hidden = true'), '默认隐藏');
  assert.ok(shell.includes('unsavedBanner, unsavedExport, unsavedSettings, capacityHint,'), 'R 导出给 chat-ui 用');
  const composer = segment(shell, 'const composer = el(\'footer\', \'om-composer\', [', 'composer.id');
  assert.ok(composer.indexOf('capacityHint') < composer.indexOf("el('div', 'om-input-card'"), '容量提示是 composer 第一个孩子（输入框上方）');
  const hint = segment(shell, "const capacityHint = el('div', 'om-cap-hint'", 'const composer = ');
  assert.ok(hint.includes('om-cap-hint-text'), '文案容器');
  assert.ok(hint.includes('om-cap-hint-close'), '× 关闭钮');
  assert.ok(hint.includes('capacityHint.hidden = true'), '默认隐藏');
});

// ---------- 接线：样式与警示色 token ----------

test('样式：警示条与容量提示用警示色 token 且带 hidden 兜底；tokens 亮暗两套 --om-warn', () => {
  const css = srcOf('../src/ui/chat.css');
  const banner = segment(css, '.om-unsaved-banner {', '.om-cap-hint {');
  assert.ok(banner.includes('var(--om-warn-bg)') && banner.includes('var(--om-warn-fg)'), '警示色（橙）');
  assert.ok(banner.includes('.om-unsaved-banner[hidden] { display: none; }'), 'hidden 显式兜底（防别的 display 规则盖掉）');
  const hint = segment(css, '.om-cap-hint {', '.om-cap-hint[hidden]');
  assert.ok(hint.includes('var(--om-warn-'), '容量提示同用警示色');
  assert.ok(css.includes('.om-cap-hint[hidden] { display: none; }'), 'hidden 兜底');
  const tokens = srcOf('../src/styles/tokens.css');
  assert.equal(countOf(tokens, '--om-warn-fg:'), 2, '亮 + 暗两套');
  assert.equal(countOf(tokens, '--om-warn-bg:'), 2);
  const dark = segment(tokens, '@media (prefers-color-scheme: dark)', undefined ?? '}');
  assert.ok(dark.includes('--om-warn-fg:'), '暗色有覆盖');
});

// ---------- 接线：设置页存储占用面板 ----------

test('设置页：存储占用小节（进度条 + 百分比 + 清理列表）；≥80% 警示橙；保存失败上报不再静默', () => {
  const html = srcOf('../src/options/options.html');
  assert.ok(html.includes('<h2>存储占用</h2>'));
  assert.ok(html.includes("id=\"om-cap-fill\""), '进度条');
  assert.ok(html.includes("id=\"om-cap-text\""), '百分比文案');
  assert.ok(html.includes("id=\"om-cap-list\""), '清理列表');
  assert.ok(html.indexOf('存储占用') < html.indexOf('id="om-status"'), '小节在保存区之前');

  const js = srcOf('../src/options/options.js');
  assert.ok(js.includes("from '../storage/capacity.js'"), '容量模块');
  assert.ok(js.includes('getStorageUsage') && js.includes('listConversationSizes') && js.includes('isCapacityWarn'));
  assert.ok(js.includes("import { deleteConversation } from '../storage/conversations.js'"), '清理走既有删除路径');
  const cap = segment(js, '// ---- 存储占用（第十九轮', undefined || '\nlet capDebounce');
  assert.ok(js.includes("capFill.classList.toggle('om-cap-warn', isCapacityWarn(ratio))"), '≥80% 转警示橙');
  assert.ok(js.includes('rows.slice(0, 10)'), '只列最大的 10 个');
  assert.ok(js.includes('await deleteConversation(r.id);'), '删除按钮接 deleteConversation');
  assert.ok(js.includes('await refreshCapacity();'), '删完刷新进度条与列表');
  const listener = segment(js, 'let capDebounce = 0;', 'refreshCapacity();');
  assert.ok(listener.includes("if (area !== 'local') return;"));
  assert.ok(listener.includes('setTimeout'), '存储变化防抖刷新');
  const save = segment(js, '写失败不再静默', 'setStatus(`已保存');
  assert.ok(save.includes('try {'), '保存接住');
  assert.ok(save.includes("setStatus(`保存失败：${err.message || err}"), '失败报 #om-status');
  assert.ok(save.includes('return;'), '失败不再往下走');
  const css = srcOf('../src/options/options.css');
  assert.ok(css.includes('.om-cap-fill.om-cap-warn { background: var(--om-warn-fg); }'), '橙色类（亮暗由 token 给）');
  assert.ok(css.includes('.om-cap-bar {') && css.includes('.om-cap-item {'), '进度条与列表样式');
});
