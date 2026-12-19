// 备份 / 恢复 单元测试（node:test，不开浏览器、不联网、不连 bridge）。第二十轮（TRD §3.7）。
// 钉住：
//   生成       buildBackup 形状逐字段（format/version/exportedAt/appVersion/count/conversations）、
//              appVersion 与 now 参数化、count 含 0、记录原样保留
//   密钥剔除   递归（嵌套对象 + 数组内对象）像密钥的键整键剔除、正常字段原样；
//              loadConversations → buildBackup 全链不带入 llmSettings（API Key / bridge token）
//   文件名     backupFileName 钉值（本地时间补零）
//   解析       parseBackup 正常带回 / 三种格式错（format、version、conversations 不是数组）
//              与 JSON 坏都抛固定文案 / 坏条目跳过计数
//   合并       mergeConversations 全分支：全新插入 / 备份新更新 / 本机新跳过 / 相等跳过 /
//              缺 updatedAt 按 0 / 坏条目跳过 / 本机有备份无不受影响 / 备份内重复 id 只留新的
//   恢复导入   restoreFromBackup（假存储 + 假锁）：插入 = 记录 + index 追加同一次 set、
//              更新 = 单键 set、锁下重读（第二个恢复不覆盖先者）、写满逐条失败隔离、
//              基线维护（恢复后差量写不重写）、旧表先搬空再合并、锁名就是 MIGRATION_LOCK；
//              红线钉：先 ensureMigration 后进锁、锁内不再调 ensureMigration / loadConversations
//   接线       options.html 区块位置、options.js 动态挂载带 catch、data-panel 两按钮文字逐字 /
//              file input accept / 下载通道 saveAs / 计数文案接 restoreDoneText（含坏条目合流）、
//              不碰 llmSettings；backup.js 纯函数层不碰 chrome / DOM
// 用法：node scripts/test-backup-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BACKUP_FORMAT, BACKUP_VERSION, INVALID_BACKUP_TEXT, SECRET_KEY_RE, restoreDoneText,
  buildBackup, backupFileName, parseBackup, mergeConversations,
} from '../src/storage/backup.js';
import { fakeStorage, withChrome, withLocks, freshMod, mkConv } from './lib/storage-test-util.mjs';

const srcOf = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
function segment(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.ok(a >= 0, `源码里找不到段落起点：${startMarker}`);
  if (endMarker === undefined) return src.slice(a); // 到文件尾
  const b = src.indexOf(endMarker, a + startMarker.length);
  assert.ok(b > a, `源码里找不到段落终点：${endMarker}`);
  return src.slice(a, b);
}

const OLD_KEY = 'conversations';
const INDEX_KEY = 'conversations.index';

// ---------- 生成：buildBackup ----------

test('buildBackup：形状逐字段；appVersion 与 now 参数化；count 是记录条数（含 0）', () => {
  const a = mkConv('a', '甲', 100);
  const b = mkConv('b', '乙', 200);
  const bk = buildBackup([a, b], { appVersion: '9.9.9-test', now: 1769000000000 });
  assert.equal(bk.format, 'vela-conversations');
  assert.equal(bk.version, 1);
  assert.equal(bk.exportedAt, 1769000000000, 'exportedAt 用传入的 now');
  assert.equal(bk.appVersion, '9.9.9-test', 'appVersion 用传入值，不写死');
  assert.equal(bk.count, 2);
  assert.equal(bk.conversations.length, 2);
  // 无会话也允许备份：空数组 count 0
  const empty = buildBackup([], { appVersion: '1.1.13', now: 1 });
  assert.deepEqual({ format: empty.format, version: empty.version, count: empty.count, conversations: empty.conversations },
    { format: 'vela-conversations', version: 1, count: 0, conversations: [] });
  // 参数缺省不炸（防御）：now 缺按 0、appVersion 缺按空串、conversations 非数组按空表
  const bare = buildBackup(undefined);
  assert.equal(bare.count, 0);
  assert.equal(bare.exportedAt, 0);
  assert.equal(bare.appVersion, '');
});

test('buildBackup：记录原样放入（无密钥字段时逐字节等价，结构不增不删）', () => {
  const a = mkConv('a', '甲', 100);
  a.items = [{ id: 'msg:a1', type: 'question', content: '正文', createdAt: 1100, parentItemId: '' }];
  const bk = buildBackup([a], { appVersion: '1.1.13', now: 5 });
  assert.equal(JSON.stringify(bk.conversations[0]), JSON.stringify(a), '原样保留，字段一个不增不删');
});

test('密钥剔除：递归遍历（嵌套对象 + 数组内对象），像密钥的键整键剔除，正常字段原样', () => {
  const rec = {
    id: 'conv:x', title: '带密钥的会话', createdAt: 1, updatedAt: 2,
    items: [
      {
        id: 'msg:x', type: 'answer', content: '正文保留', model: 'm',
        meta: {
          agent: {
            agentId: 'claude-code', agentSessionId: 'sess-1', steps: [], thought: '',
            decoy: { apiKey: 'SK-DECOY-1', api_key: 'SK-DECOY-2', bridgeToken: 'TOK-DECOY-3', secret: 'SEC-DECOY-4' },
          },
          // 外层键名得不像密钥（'tokens' 本身命中词表会被整键剔除）：用 notes 装数组内对象的剔除
          notes: [{ token: 'TOK-DECOY-5', accessToken: 'TOK-DECOY-6', password: 'PW-DECOY-7', note: '数组内也剔' }],
          authToken: 'TOK-DECOY-8', userPassword: 'PW-DECOY-9', credential: 'CR-DECOY-10',
          keepMe: '正常字段保留',
        },
      },
    ],
  };
  const bk = buildBackup([rec], { appVersion: '1.1.13', now: 5 });
  const text = JSON.stringify(bk);
  for (const secret of ['SK-DECOY-1', 'SK-DECOY-2', 'TOK-DECOY-3', 'SEC-DECOY-4', 'TOK-DECOY-5', 'TOK-DECOY-6', 'PW-DECOY-7', 'TOK-DECOY-8', 'PW-DECOY-9', 'CR-DECOY-10']) {
    assert.ok(!text.includes(secret), `密钥值不进备份：${secret}`);
  }
  assert.ok(!text.includes('"apiKey"') && !text.includes('"bridgeToken"') && !text.includes('"authToken"') && !text.includes('"userPassword"'),
    '像密钥的键名整键剔除');
  const meta = bk.conversations[0].items[0].meta;
  assert.equal(meta.keepMe, '正常字段保留');
  assert.equal(meta.agent.agentSessionId, 'sess-1', '名字不像密钥的深层数据原样');
  assert.equal(meta.agent.decoy.note, undefined);
  assert.ok(!('apiKey' in meta.agent.decoy) && !('token' in meta.notes[0]), '剔除后对象成形');
  assert.equal(meta.notes[0].note, '数组内也剔', '数组内对象也走剔除、正常字段保留');
  // 词表本身钉住：api[-_]?key / token / secret / password / passwd / credential / auth
  for (const w of ['apikey', 'api-key', 'api_key', 'APIKEY', 'token', 'Token', 'secret', 'password', 'passwd', 'credential', 'auth', 'AUTH']) {
    assert.ok(SECRET_KEY_RE.test(w), `词表命中：${w}`);
  }
  assert.ok(!SECRET_KEY_RE.test('title') && !SECRET_KEY_RE.test('items') && !SECRET_KEY_RE.test('createdAt'), '正常字段名不命中');
});

test('全链：loadConversations → buildBackup 不带入 llmSettings（API Key / bridge token 结构上进不来）', async () => {
  const st = fakeStorage();
  await withChrome(st, async () => {
    const mod = await freshMod();
    await st.storage.local.set({
      llmSettings: {
        providers: [{ id: 'p', name: '中转', apiKey: 'SK-PROVIDER-KEY-DECOY', models: ['m'] }],
        agentBridge: { url: 'ws://127.0.0.1:39217', token: 'BRIDGE-TOKEN-DECOY' },
      },
      [INDEX_KEY]: ['conv:a'],
      'conv:a': mkConv('a', '甲', 100),
    });
    const list = await mod.loadConversations();
    const bk = buildBackup(list, { appVersion: '1.1.13', now: 9 });
    const text = JSON.stringify(bk);
    assert.ok(!text.includes('SK-PROVIDER-KEY-DECOY') && !text.includes('BRIDGE-TOKEN-DECOY'), '设置键的密钥值不进备份');
    assert.ok(!text.includes('llmSettings') && !text.includes('agentBridge'), '设置键根本不在备份结构里');
    assert.equal(bk.count, 1);
  });
});

// ---------- 文件名 ----------

test('backupFileName：钉值（本地时间补零；Date 与时间戳都收）', () => {
  assert.equal(backupFileName(new Date(2026, 11, 20, 6, 45)), 'vela-backup-2026-12-20-06-45.json');
  assert.equal(backupFileName(new Date(2026, 0, 5, 3, 7)), 'vela-backup-2026-01-05-03-07.json', '单位数月 / 日 / 时 / 分补零');
  assert.equal(backupFileName(new Date(2026, 11, 31, 23, 59)), 'vela-backup-2026-12-31-23-59.json');
  // 时间戳入参与等价 Date 同结果（本地时区换算）
  const d = new Date(2026, 5, 1, 12, 34);
  assert.equal(backupFileName(d.getTime()), backupFileName(d));
});

// ---------- 解析：parseBackup ----------

test('parseBackup：正常带回 conversations / badCount / exportedAt / appVersion / count', () => {
  const a = mkConv('a', '甲', 100);
  const doc = { format: 'vela-conversations', version: 1, exportedAt: 42, appVersion: '1.1.13', count: 1, conversations: [a] };
  const parsed = parseBackup(JSON.stringify(doc));
  assert.equal(parsed.conversations.length, 1);
  assert.deepEqual(parsed.conversations[0], a);
  assert.equal(parsed.badCount, 0);
  assert.equal(parsed.exportedAt, 42);
  assert.equal(parsed.appVersion, '1.1.13');
  assert.equal(parsed.count, 1);
});

test('parseBackup：三种格式错 + JSON 坏，都抛固定文案（逐字）', () => {
  const bad = (doc) => assert.throws(() => parseBackup(doc), (e) => e.message === INVALID_BACKUP_TEXT);
  bad(JSON.stringify({ format: 'other', version: 1, conversations: [] }), 'format 不对');
  bad(JSON.stringify({ format: 'vela-conversations', version: 2, conversations: [] }), 'version 不是 1');
  bad(JSON.stringify({ format: 'vela-conversations', version: 1, conversations: '不是数组' }), 'conversations 不是数组');
  bad('这不是 JSON', '连 JSON 都不是');
  bad(JSON.stringify({ format: 'vela-conversations', version: 1 }), '缺 conversations 字段');
  bad('null');
  assert.equal(INVALID_BACKUP_TEXT, '不是有效的 Vela 备份文件', '文案常量逐字');
});

test('parseBackup：坏条目（缺 id / 空 id / 非 id）跳过并计数，好条目照常带回', () => {
  const good = mkConv('a', '甲', 100);
  const doc = {
    format: 'vela-conversations', version: 1, exportedAt: 1, appVersion: '1.1.13', count: 5,
    conversations: [good, null, { title: '没 id' }, { id: '' }, { id: 42 }, '字符串条目', { id: 'conv:ok', title: '乙', updatedAt: 7 }],
  };
  const parsed = parseBackup(JSON.stringify(doc));
  assert.equal(parsed.conversations.length, 2, '两条好条目');
  assert.equal(parsed.badCount, 5, '五个坏条目');
  assert.deepEqual(parsed.conversations.map((c) => c.id), ['conv:a', 'conv:ok']);
});

// ---------- 合并：mergeConversations 全分支 ----------

test('mergeConversations：全新插入 / 备份新更新 / 本机新跳过 / 相等跳过 / 本机有备份无不受影响', () => {
  const local = [mkConv('a', '甲本机', 100), mkConv('b', '乙本机', 200), mkConv('keep', '只有本机有', 50)];
  const incoming = [
    mkConv('a', '甲备份旧', 99),   // 本机新 → 跳过
    mkConv('b', '乙备份新', 201),  // 备份新 → 更新
    mkConv('c', '丙全新', 300),    // 本机无 → 插入
    mkConv('d', '丁相等', 100),    // 与甲的 updatedAt 相等？不——丁本机没有，走插入
  ];
  const r = mergeConversations(local, incoming);
  assert.deepEqual(r.inserted.map((c) => c.id), ['conv:c', 'conv:d']);
  assert.deepEqual(r.updated.map((c) => c.id), ['conv:b']);
  assert.equal(r.skipped, 1);
  assert.equal(r.inserted[0].title, '丙全新');
  assert.equal(r.updated[0].title, '乙备份新');
  // 相等算本机新：跳过
  const eq = mergeConversations([mkConv('a', '甲本机', 100)], [mkConv('a', '甲备份', 100)]);
  assert.deepEqual({ inserted: eq.inserted, updated: eq.updated, skipped: eq.skipped }, { inserted: [], updated: [], skipped: 1 });
  // 只合并不删除：本机有、备份没有的 id 不出现在任何结果列表里
  assert.ok(!JSON.stringify(r).includes('conv:keep'));
  // 结果列表是备份记录原样（不增不删字段）
  assert.equal(JSON.stringify(r.updated[0]), JSON.stringify(incoming[1]));
});

test('mergeConversations：缺 updatedAt 按 0（与迁移 conversations.js:119 同口径）', () => {
  // 本机缺 updatedAt（按 0）、备份有 → 备份新 → 更新
  const noTs = mkConv('a', '本机没时间', 100);
  delete noTs.updatedAt;
  const r1 = mergeConversations([noTs], [mkConv('a', '备份有时间', 1)]);
  assert.deepEqual({ i: r1.inserted.length, u: r1.updated.map((c) => c.title), s: r1.skipped }, { i: 0, u: ['备份有时间'], s: 0 });
  // 备份缺 updatedAt（按 0）、本机有 → 本机新 → 跳过
  const bakNoTs = mkConv('a', '备份没时间', 0);
  delete bakNoTs.updatedAt;
  const r2 = mergeConversations([mkConv('a', '本机有时间', 50)], [bakNoTs]);
  assert.deepEqual({ i: r2.inserted.length, u: r2.updated.length, s: r2.skipped }, { i: 0, u: 0, s: 1 });
  // 两边都缺（都按 0，相等算本机新）→ 跳过
  const locNoTs = mkConv('a', '本机没时间', 0);
  delete locNoTs.updatedAt;
  const r3 = mergeConversations([locNoTs], [bakNoTs]);
  assert.deepEqual({ i: r3.inserted.length, u: r3.updated.length, s: r3.skipped }, { i: 0, u: 0, s: 1 });
  // 本机缺 updatedAt、备份也缺 → 相等 → 跳过
  const r4 = mergeConversations([noTs], [bakNoTs]);
  assert.deepEqual({ i: r4.inserted.length, u: r4.updated.length, s: r4.skipped }, { i: 0, u: 0, s: 1 });
});

test('mergeConversations：坏条目跳过计数；备份内重复 id 只留 updatedAt 新的一份（另一份计跳过）', () => {
  const r = mergeConversations(
    [mkConv('a', '甲本机', 100)],
    [null, '坏', { title: '没 id' }, { id: '', updatedAt: 5 },
      mkConv('dup', '旧的一份', 10), mkConv('dup', '新的一份', 20)],
  );
  assert.deepEqual(r.inserted.map((c) => c.title), ['新的一份'], '重复 id 留新的');
  assert.equal(r.updated.length, 0);
  assert.equal(r.skipped, 5, '四个坏条目 + 一个重复的旧份');
  // 非数组入参防御：当空表
  assert.deepEqual(mergeConversations(undefined, undefined), { inserted: [], updated: [], skipped: 0 });
});

// ---------- 文案常量 ----------

test('restoreDoneText：逐字「已导入 {n} 个会话，跳过 {m} 个」', () => {
  assert.equal(restoreDoneText(0, 0), '已导入 0 个会话，跳过 0 个');
  assert.equal(restoreDoneText(2, 1), '已导入 2 个会话，跳过 1 个');
  assert.equal(restoreDoneText(12, 34), '已导入 12 个会话，跳过 34 个');
});

// ---------- 恢复导入：restoreFromBackup（假存储 + 假锁） ----------

test('restoreFromBackup：插入 = 记录 + index 追加到末尾同一次 set；更新 = 单键 set；返回计数', async () => {
  const st = fakeStorage();
  const locks = withLocks();
  await withChrome(st, async () => {
    const mod = await freshMod();
    await mod.saveConversations([mkConv('a', '甲本机', 100), mkConv('b', '乙本机', 200)]);
    st.calls.length = 0;
    const r = await mod.restoreFromBackup([
      mkConv('a', '甲备份旧', 99),    // 跳过
      mkConv('b', '乙备份新', 201),   // 更新
      mkConv('c', '丙全新', 300),     // 插入
    ]);
    assert.deepEqual(r, { imported: 2, skipped: 1, failed: 0 });
    const sets = st.calls.filter((c) => c.op === 'set');
    assert.equal(sets.length, 2, '一次插入 set + 一次更新 set；跳过的不写');
    const ins = sets.find((s) => s.keys.includes('conv:c'));
    assert.ok(ins.keys.includes(INDEX_KEY), '插入：记录与 index 同一次 set');
    assert.deepEqual(ins.obj[INDEX_KEY], ['conv:a', 'conv:b', 'conv:c'], 'index 追加到末尾');
    const upd = sets.find((s) => s.keys.includes('conv:b'));
    assert.deepEqual(upd.keys, ['conv:b'], '更新：单键 set，不碰 index');
    const store = st.storage.local.getStore();
    assert.equal(store['conv:b'].title, '乙备份新');
    assert.equal(store['conv:a'].title, '甲本机', '本机新的没动');
    assert.ok(locks.includes('vela-migration'), '持迁移全局锁（不是另起的锁名）');
  });
});

test('restoreFromBackup：锁下重读——第二个恢复以锁内存储为准，不覆盖先者的结果', async () => {
  const st = fakeStorage();
  withLocks();
  await withChrome(st, async () => {
    const mod = await freshMod();
    await mod.saveConversations([mkConv('a', '甲本机', 100)]);
    // 第一个界面：插入 b、把 a 更新到 200
    const r1 = await mod.restoreFromBackup([mkConv('a', '甲备份200', 200), mkConv('b', '乙', 300)]);
    assert.deepEqual(r1, { imported: 2, skipped: 0, failed: 0 });
    // 先者落定后，本机 a 又被改新（另一界面 / 用户继续用的写入，绕过差量缓存直写）
    const cur = (await chrome.storage.local.get('conv:a'))['conv:a'];
    cur.updatedAt = 400;
    cur.title = '甲最新';
    await chrome.storage.local.set({ 'conv:a': cur });
    // 第二个界面拿同一份旧备份恢复：锁下重读，a 本机 400 新 → 跳过，不覆盖回 200
    const r2 = await mod.restoreFromBackup([mkConv('a', '甲备份200', 200), mkConv('b', '乙', 300)]);
    assert.deepEqual(r2, { imported: 0, skipped: 2, failed: 0 }, '全部跳过，零写入');
    const store = st.storage.local.getStore();
    assert.equal(store['conv:a'].title, '甲最新', '先者之后的新写入没被覆盖');
    assert.equal(store['conv:b'].title, '乙', '先者插入的结果还在');
    assert.deepEqual(store[INDEX_KEY], ['conv:a', 'conv:b'], 'index 不重复、不换序');
  });
});

test('restoreFromBackup：写满逐条失败隔离——失败的插入回退 index、失败的更新不动记录，failed 计数', async () => {
  const st = fakeStorage();
  withLocks();
  await withChrome(st, async () => {
    const mod = await freshMod();
    await mod.saveConversations([mkConv('a', '甲本机', 100)]);
    st.storage.local.failSet((k) => (k === 'conv:c' || k === 'conv:a' ? 'quota exceeded' : null));
    const r = await mod.restoreFromBackup([
      mkConv('a', '甲备份新', 200),  // 更新失败
      mkConv('c', '丙插入失败', 300), // 插入失败
      mkConv('d', '丁插入成功', 400), // 排在失败后面照样写
    ]);
    assert.deepEqual(r, { imported: 1, skipped: 0, failed: 2 }, '失败的计数，后面的条目不受拦');
    const store = st.storage.local.getStore();
    assert.equal(store['conv:c'], undefined, '失败的插入没落盘');
    assert.equal(store['conv:a'].title, '甲本机', '失败的更新没动记录');
    assert.equal(store['conv:d'].title, '丁插入成功');
    assert.deepEqual(store[INDEX_KEY], ['conv:a', 'conv:d'], '失败插入的 index 回退，成功插入的追加');
    // 放开配额再恢复：失败的那两条补上
    st.storage.local.failSet(() => null);
    const r2 = await mod.restoreFromBackup([
      mkConv('a', '甲备份新', 200),
      mkConv('c', '丙插入失败', 300),
    ]);
    assert.deepEqual(r2, { imported: 2, skipped: 0, failed: 0 }, '重试补上');
    assert.deepEqual(st.storage.local.getStore()[INDEX_KEY], ['conv:a', 'conv:d', 'conv:c']);
  });
});

test('restoreFromBackup：基线维护——恢复过的记录再 saveConversations 不重写（零写入）', async () => {
  const st = fakeStorage();
  withLocks();
  await withChrome(st, async () => {
    const mod = await freshMod();
    await mod.saveConversations([mkConv('a', '甲本机', 100)]);
    const aBak = mkConv('a', '甲备份新', 200);
    const bBak = mkConv('b', '乙备份', 300);
    await mod.restoreFromBackup([aBak, bBak]);
    st.calls.length = 0;
    const r = await mod.saveConversations([aBak, bBak]);
    assert.equal(st.calls.filter((c) => c.op === 'set' || c.op === 'remove').length, 0, '恢复落定后同内容差量写零写入');
    assert.deepEqual(r.savedIds, []);
  });
});

test('restoreFromBackup：旧表还在先搬空再合并——迁移归并后的本机版本参与比较，旧表键消失', async () => {
  const st = fakeStorage();
  withLocks();
  await withChrome(st, async () => {
    const mod = await freshMod();
    await st.storage.local.set({
      [OLD_KEY]: [{ ...mkConv('o', '旧表独有', 500) }, { ...mkConv('a', '旧表版甲', 999) }],
      [INDEX_KEY]: ['conv:a'],
      'conv:a': mkConv('a', '甲本机', 100),
    });
    const r = await mod.restoreFromBackup([mkConv('a', '甲备份', 200), mkConv('b', '乙备份', 300)]);
    const store = st.storage.local.getStore();
    assert.equal(store[OLD_KEY], undefined, '旧表搬空');
    assert.equal(store['conv:a'].title, '旧表版甲', '迁移先归并（旧表 999 新），恢复的 200 跳过');
    assert.equal(store['conv:b'].title, '乙备份', '备份新的照常插入');
    assert.equal(store['conv:o'].title, '旧表独有', '旧表独有的记录迁进来');
    assert.deepEqual(store[INDEX_KEY], ['conv:a', 'conv:o', 'conv:b'], 'index：原有 + 迁移追加 + 恢复追加');
    assert.deepEqual(r, { imported: 1, skipped: 1, failed: 0 });
  });
});

// ---------- 红线钉：锁顺序与纯函数层 ----------

test('红线钉：restoreFromBackup 先 ensureMigration 搬空旧表再进锁；锁内不再调 ensureMigration / loadConversations（同锁同上下文二次请求会死等）', () => {
  const src = srcOf('../src/storage/conversations.js');
  const fn = segment(src, 'export async function restoreFromBackup');
  const migAt = fn.indexOf('await ensureMigration()');
  const lockAt = fn.indexOf('withLock(MIGRATION_LOCK');
  assert.ok(migAt >= 0, '先调 ensureMigration');
  assert.ok(lockAt > migAt, '进锁在搬空旧表之后');
  assert.ok(fn.includes('mergeConversations('), '合并用 backup.js 的纯函数');
  const body = fn.slice(fn.indexOf('async () => {', lockAt));
  assert.ok(!body.includes('ensureMigration'), '锁内不碰迁移');
  assert.ok(!body.includes('loadConversations'), '锁内不碰 loadConversations');
  assert.ok(!fn.includes("withLock('vela-migration'"), '锁名用 MIGRATION_LOCK 常量，不另起锁名');
});

test('backup.js 是纯函数层：不碰 chrome / DOM，Node 可直接 import', () => {
  const src = srcOf('../src/storage/backup.js');
  assert.ok(!src.includes('chrome.'), '不碰 chrome API');
  assert.ok(!src.includes('document') && !src.includes('window.'), '不碰 DOM');
  assert.ok(src.includes('export function buildBackup') && src.includes('export function parseBackup')
    && src.includes('export function mergeConversations') && src.includes('export function backupFileName'),
  '四个纯函数都在这一层');
});

// ---------- 接线：设置页区块与面板 ----------

test('接线：options.html「数据与备份」区块在存储占用之后、保存区之前；options.js 动态挂载带 catch', () => {
  const html = srcOf('../src/options/options.html');
  const dataAt = html.indexOf('<h2>数据与备份</h2>');
  const cardAt = html.indexOf('id="om-data-card"');
  assert.ok(dataAt > html.indexOf('id="om-capacity-card"'), '在存储占用卡片之后');
  assert.ok(cardAt > dataAt && cardAt < html.indexOf('id="om-status"'), '卡片在保存区（#om-status）之前');
  const js = srcOf('../src/options/options.js');
  assert.ok(js.includes("import('./data-panel.js').then((m) => m.mountDataPanel($('#om-data-card')))"), '动态挂载');
  assert.ok(segment(js, "import('./data-panel.js')", '});').includes('.catch'), '挂载失败兜住，不炸整页');
});

test('接线：data-panel 两按钮文字逐字（PRD §5.3）、file input accept、下载通道 saveAs、计数文案接 restoreDoneText', () => {
  const src = srcOf('../src/options/data-panel.js');
  assert.ok(src.includes("backupBtn.textContent = '备份全部会话';"), '按钮一逐字');
  assert.ok(src.includes("restoreBtn.textContent = '从备份恢复';"), '按钮二逐字');
  assert.ok(src.includes("fileInput.accept = '.json,application/json';"), '文件选择只收 JSON');
  assert.ok(src.includes("type: 'application/json'"), 'Blob 是 JSON 类型');
  assert.ok(src.includes('chrome.downloads.download({ url, filename: backupFileName(new Date()), saveAs: true })'),
    '下载走 chrome.downloads（与 Markdown 导出同通道，saveAs 让用户选位置）');
  assert.ok(src.includes('chrome.runtime.getManifest().version'), 'appVersion 从 manifest 取，不写死');
  assert.ok(src.includes('buildBackup(list,') && src.includes('await loadConversations()'), '备份数据源是 loadConversations 全量');
  assert.ok(src.includes('parseBackup(text)'), '恢复先解析');
  assert.ok(src.includes('restoreDoneText(r.imported, r.skipped + parsed.badCount)'),
    '完成文案 = 导入 / 跳过计数，坏条目并入跳过');
  assert.ok(src.includes('restoreFromBackup(parsed.conversations)'), '恢复走存储层锁内导入');
  assert.ok(src.includes('URL.revokeObjectURL'), 'objectURL 释放');
  assert.ok(src.includes('fileInput.value = \'\';'), 'change 后清掉选择（同一份文件可再选、重复触发不重复处理）');
  assert.ok(!src.includes('llmSettings') && !src.includes('agentBridge'), '面板不碰设置键（API Key / bridge token 不进备份）');
});
