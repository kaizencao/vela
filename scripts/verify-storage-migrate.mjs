// e2e：会话分键存储 + 旧表迁移（第十七轮，TRD §3.6 / §4.7）。三个场景，各自起独立临时
// profile（launch() 默认 mkdtemp，绝不碰本机日常 profile 的真实数据；seed 的都是假会话）：
//   ① 全新装（无旧表）：开聊天页自动建会话 → 记录落 conv:<id> 分键 + conversations.index，
//      不写旧整表键；点「新对话」再建一个；整页重载后会话都还在（走分键读路径）。
//   ② 带旧数据升级：seed 旧整表（conversations 键）若干会话 → 开聊天页触发迁移 →
//      分键落位、旧表键消失、index 顺序与记录内容逐字不变、侧栏照常渲染。
//   ③ 坏状态自愈：index 塞一条指向缺失记录的 id → 重载自动剔除并落盘、无未捕获异常。
// 用法：node scripts/verify-storage-migrate.mjs
import { launch, sleep, waitFor, createChecker, seedStorage } from './lib/cdp.mjs';

const { check, summary } = createChecker();
const PORT = 9387; // 与相邻 e2e 错开
const CHAT_URL = (extId) => `chrome-extension://${extId}/src/chatpage/chat.html`;
// 会话存储断言共用：递归排序键名后 JSON 串化（chrome.storage 往返不保证键序，内容一致即可）。
// Node 侧一份、页面 evaluate 里注入一份，两边同一个实现。
const sortDeep = (x) => Array.isArray(x) ? x.map(sortDeep)
  : (x && typeof x === 'object'
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, sortDeep(v)]))
    : x);
const norm = (x) => JSON.stringify(sortDeep(x));
const NORM_FN = `
  const sortDeep = ${sortDeep.toString()};
  const norm = (x) => JSON.stringify(sortDeep(x));
`;
// 三个场景都不发消息，不碰 LLM / bridge；agentBridge 指死端口，防初始化路径意外连到本机 bridge
const LLM_SETTINGS = {
  providers: [],
  activeProviderId: '',
  agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '/tmp/vela-bridge-workspaces', permissionMode: 'default', model: '' },
};
const SEED = [
  {
    id: 'conv:r17-a', title: '迁移甲', engine: 'llm', createdAt: 100, updatedAt: 300,
    items: [
      { id: 'msg:r17-a-q', type: 'question', content: '甲的问题', createdAt: 100, parentItemId: '' },
      { id: 'msg:r17-a-a', type: 'answer', content: '甲的回答', createdAt: 150, parentItemId: 'msg:r17-a-q', model: '', error: '', stopped: false },
    ],
  },
  {
    id: 'conv:r17-b', title: '迁移乙', engine: 'llm', createdAt: 200, updatedAt: 200,
    items: [{ id: 'msg:r17-b-q', type: 'question', content: '乙的问题', createdAt: 200, parentItemId: '' }],
  },
  {
    id: 'conv:r17-c', title: '迁移丙', engine: 'llm', createdAt: 300, updatedAt: 100, items: [],
  },
];

// 收集整页未捕获异常
const watchExceptions = (tab, sink) => {
  tab.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') sink.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
  });
};

// 场景①：全新装
async function freshInstall() {
  const browser = await launch({ port: PORT });
  const exceptions = [];
  try {
    const sw = await browser.sw();
    await seedStorage(sw, { llmSettings: LLM_SETTINGS });
    sw.close();
    const tab = await browser.openTab(CHAT_URL(browser.extId), { wait: 100 });
    watchExceptions(tab, exceptions);
    await waitFor(() => tab.evaluate(`!!document.querySelector('.om-conv-item')`), { timeout: 8000 });
    const s1 = await tab.evaluate(`(async () => {
      ${NORM_FN}
      const raw = await chrome.storage.local.get(['conversations', 'conversations.index']);
      const idx = raw['conversations.index'] || [];
      const recs = idx.length ? await chrome.storage.local.get(idx) : {};
      return { old: raw.conversations === undefined ? 'absent' : 'present', idx, recs };
    })()`);
    check('① 全新装：不写旧整表键', s1.old === 'absent', s1.old);
    check('① 全新装：index 落了一条会话', Array.isArray(s1.idx) && s1.idx.length === 1, JSON.stringify(s1.idx));
    const id0 = s1.idx[0] || '';
    const rec0 = s1.recs[id0] || {};
    // 键集合钉死：newConversation 出 5 个字段，chat-ui 建会话时再补会话级 engine（旧整表元素同款），共 6 个
    const recKeys = Object.keys(rec0).sort().join(',');
    check('① 全新装：记录键 = 会话 id，结构与旧版整表里的元素一致', id0.startsWith('conv:')
      && rec0.title === '新对话' && Array.isArray(rec0.items)
      && recKeys === 'createdAt,engine,id,items,title,updatedAt', JSON.stringify({ id0, keys: Object.keys(rec0) }));

    // 点「新对话」再建一个：index 与记录都落分键
    await tab.evaluate(`document.getElementById('om-new').click()`);
    await sleep(400);
    const s2 = await tab.evaluate(`(async () => {
      const raw = await chrome.storage.local.get(['conversations', 'conversations.index']);
      const idx = raw['conversations.index'] || [];
      const recs = idx.length ? await chrome.storage.local.get(idx) : {};
      return { old: raw.conversations === undefined ? 'absent' : 'present', idx, titles: idx.map((i) => (recs[i] || {}).title || '?') };
    })()`);
    check('① 新建第二个：index 两条、无旧键', s2.old === 'absent' && s2.idx.length === 2, JSON.stringify(s2));
    check('① 新建第二个：每条 id 都有自己的分键记录', s2.titles.every((t) => t === '新对话'), JSON.stringify(s2.titles));

    // 整页重载：走分键读路径，会话都在
    await tab.evaluate(`location.reload()`);
    await sleep(1200);
    await waitFor(() => tab.evaluate(`document.querySelectorAll('.om-conv-item').length`) === 2, { timeout: 8000 });
    check('① 重载后会话都还在（分键读路径）', true, '2 条');
    check('① 无未捕获异常', exceptions.length === 0, exceptions.join(' | ').slice(0, 200));
  } catch (e) {
    check('① 执行异常', false, e.stack || e.message);
  } finally {
    await browser.close();
  }
}

// 场景②：带旧数据升级
async function upgradeWithOldData() {
  const browser = await launch({ port: PORT });
  const exceptions = [];
  try {
    const sw = await browser.sw();
    await seedStorage(sw, { llmSettings: LLM_SETTINGS, conversations: SEED });
    sw.close();
    const tab = await browser.openTab(CHAT_URL(browser.extId), { wait: 100 });
    watchExceptions(tab, exceptions);
    await waitFor(() => tab.evaluate(`document.querySelectorAll('.om-conv-item').length`) === 3, { timeout: 10000 });
    const s = await tab.evaluate(`(async () => {
      ${NORM_FN}
      const raw = await chrome.storage.local.get(['conversations', 'conversations.index']);
      const idx = raw['conversations.index'] || [];
      const recs = idx.length ? await chrome.storage.local.get(idx) : {};
      const seed = ${JSON.stringify(SEED)};
      return {
        old: raw.conversations === undefined ? 'absent' : 'present',
        idx,
        idxMatch: JSON.stringify(idx) === JSON.stringify(seed.map((c) => c.id)),
        contentMatch: seed.every((c) => recs[c.id] !== undefined && norm(recs[c.id]) === norm(c)),
        titles: [...document.querySelectorAll('.om-conv-item')].map((el) => el.textContent),
      };
    })()`);
    check('② 升级：旧整表键消失', s.old === 'absent', s.old);
    check('② 升级：index 顺序与旧表一致（侧栏顺序保持）', s.idxMatch, `${JSON.stringify(s.idx)}`);
    check('② 升级：三条记录逐字迁移（排序键名后全等）', s.contentMatch, '3 条');
    check('② 升级：侧栏标题照常渲染', SEED.every((c) => s.titles.some((t) => t.includes(c.title))), JSON.stringify(s.titles));
    // 迁移稳定：再 load 一次不再写
    const before = await tab.evaluate(`chrome.storage.local.getBytesInUse(null)`);
    await tab.evaluate(`location.reload()`);
    await sleep(1200);
    await waitFor(() => tab.evaluate(`document.querySelectorAll('.om-conv-item').length`) === 3, { timeout: 8000 });
    const after = await tab.evaluate(`chrome.storage.local.getBytesInUse(null)`);
    check('② 重载稳定（迁移完不再改动存储）', Math.abs(after - before) <= 16, `before=${before} after=${after}`);
    check('② 无未捕获异常', exceptions.length === 0, exceptions.join(' | ').slice(0, 200));
  } catch (e) {
    check('② 执行异常', false, e.stack || e.message);
  } finally {
    await browser.close();
  }
}

// 场景③：坏状态自愈
async function selfHeal() {
  const browser = await launch({ port: PORT });
  const exceptions = [];
  try {
    const sw = await browser.sw();
    await seedStorage(sw, {
      llmSettings: LLM_SETTINGS,
      'conversations.index': ['conv:ghost', 'conv:real'],
      'conv:real': { id: 'conv:real', title: '真实会话', engine: 'llm', createdAt: 1, updatedAt: 2, items: [] },
    });
    sw.close();
    const tab = await browser.openTab(CHAT_URL(browser.extId), { wait: 100 });
    watchExceptions(tab, exceptions);
    await waitFor(() => tab.evaluate(`!!document.querySelector('.om-conv-item')`), { timeout: 8000 });
    const s = await tab.evaluate(`(async () => {
      const raw = await chrome.storage.local.get(['conversations', 'conversations.index']);
      return {
        idx: raw['conversations.index'] || [],
        old: raw.conversations === undefined ? 'absent' : 'present',
        items: document.querySelectorAll('.om-conv-item').length,
        realVisible: [...document.querySelectorAll('.om-conv-item')].some((el) => el.textContent.includes('真实会话')),
      };
    })()`);
    check('③ 自愈：幽灵 id 从 index 剔除并落盘', JSON.stringify(s.idx) === JSON.stringify(['conv:real']), JSON.stringify(s.idx));
    check('③ 自愈：真实会话照常显示', s.items === 1 && s.realVisible, `items=${s.items}`);
    // 再重载一次：修复结果稳定
    await tab.evaluate(`location.reload()`);
    await sleep(1200);
    const s2 = await tab.evaluate(`chrome.storage.local.get('conversations.index').then((o) => o['conversations.index'])`);
    check('③ 修复结果稳定', JSON.stringify(s2) === JSON.stringify(['conv:real']), JSON.stringify(s2));
    check('③ 无未捕获异常', exceptions.length === 0, exceptions.join(' | ').slice(0, 200));
  } catch (e) {
    check('③ 执行异常', false, e.stack || e.message);
  } finally {
    await browser.close();
  }
}

await freshInstall();
await upgradeWithOldData();
await selfHeal();
process.exit(summary());
