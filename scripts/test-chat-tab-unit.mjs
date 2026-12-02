// 工具栏图标入口单元测试（node:test，零依赖，chrome 打桩后直接加载真实的 service-worker.js）：
// - action.onClicked 路由：普通网页 → 向本页浮窗发开关卡消息，不新开标签页；浮窗上下文失效 →
//   补注后重发；不可注入页面（新标签页 / chrome://）→ 回落独立聊天页；窗口里已有聊天页 →
//   切回去；当前就在聊天页上 → 聊天页自己应答，不另开；PDF → 总结任务
// - chat-tab.js：记账 / 报到、已有聊天页切过去并停到最近活跃会话、记录失效（关闭 / 去了别的
//   网站 / 拖去别的窗口）后新开、加载中 / 被丢弃 / 刚新开的标签页不重复开
// 真实浏览器里点不了工具栏图标（CDP 无此能力），这段路由的回归靠本文件兜底；
// 真实消息链路由 scripts/verify-chat-entry.mjs 覆盖
// 用法：node scripts/test-chat-tab-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

// chrome 打桩。后台没有 tabs 权限：标签页对象上只有 id / windowId / status / discarded / active
// 可见（url 看不到），桩里同样不依赖 url——凡是靠地址找聊天页的实现在这里就跑不通
const W = {
  on: {},                   // 事件名 → 监听器
  tabs: new Map(),          // 标签页 id → tab 对象
  receivers: new Map(),     // 标签页 id → (msg) => 应答；没有条目 = 页面里无人监听
  injectable: new Set(),    // 可注入浮窗的标签页 id
  sent: [], injected: [], created: [], createdTabs: [], updated: [],
  session: {}, local: [],
  seq: 0,
};
const nextId = () => ++W.seq + 100;
const addTab = (o = {}) => {
  const t = { id: nextId(), windowId: 1, status: 'complete', active: true, ...o };
  W.tabs.set(t.id, t);
  return t;
};
const resetCalls = () => { W.sent = []; W.injected = []; W.created = []; W.createdTabs = []; W.updated = []; };
const resetAll = () => { resetCalls(); W.tabs.clear(); W.receivers.clear(); W.injectable.clear(); W.session = {}; W.local = {}; };
const ev = (name) => ({ addListener: (fn) => { (W.on[name] ??= []).push(fn); } });
globalThis.chrome = {
  runtime: {
    getURL: (p) => `chrome-extension://unit/${p}`,
    onInstalled: ev('installed'),
    onMessage: ev('message'),
    lastError: null,
  },
  action: { onClicked: ev('action') },
  commands: { onCommand: ev('command') },
  contextMenus: { onClicked: ev('menu'), removeAll: async () => {}, create: () => {} },
  sidePanel: { setPanelBehavior: async () => {} },
  tabs: {
    onUpdated: { addListener() {}, removeListener() {} },
    query: async () => [],
    get: (id) => {
      const t = W.tabs.get(id);
      return t ? Promise.resolve({ ...t }) : Promise.reject(new Error(`No tab with id: ${id}.`));
    },
    // 页面里有监听者 → 它的应答（没调 sendResponse 即 undefined）；没有 → 与真实浏览器一致拒绝
    sendMessage: (id, msg) => {
      W.sent.push({ id, msg });
      const r = W.receivers.get(id);
      return r ? Promise.resolve(r(msg)) : Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
    },
    update: async (id, props) => {
      const t = W.tabs.get(id);
      if (!t) throw new Error(`No tab with id: ${id}.`);
      Object.assign(t, props);
      W.updated.push({ id, ...props });
      return { ...t };
    },
    create: async (props) => {
      const t = { id: nextId(), windowId: props.windowId ?? 1, status: 'loading', active: true };
      W.tabs.set(t.id, t);
      W.created.push(props);
      W.createdTabs.push(t);
      return t;
    },
  },
  scripting: {
    // 补注成功后浮窗开始监听（不调 sendResponse）；不可注入的页面拒绝
    executeScript: ({ target }) => {
      W.injected.push(target.tabId);
      if (!W.injectable.has(target.tabId)) return Promise.reject(new Error('Cannot access contents of the page.'));
      W.receivers.set(target.tabId, () => undefined);
      return Promise.resolve([]);
    },
  },
  storage: {
    session: {
      get: async (k) => ({ [k]: W.session[k] }),
      set: async (o) => { Object.assign(W.session, structuredClone(o)); },
    },
    local: {
      get: async (k) => ({ [k]: W.local[k] }),
      set: async (o) => { Object.assign(W.local, o); },
    },
  },
};

await import('../src/background/service-worker.js');
const { openOrFocusChatTab, rememberChatTab, CHAT_PAGE_URL } = await import('../src/background/chat-tab.js');

// 点工具栏图标。后台拿到的 tab 对象：普通网页带 url（host 权限），新标签页 / 扩展自己的页面没有
const clickIcon = async (tab) => {
  const visible = /^https?:/i.test(tab.url || '');
  await W.on.action[0]({ id: tab.id, windowId: tab.windowId, ...(visible ? { url: tab.url, title: tab.title } : {}) });
};
// 加载完的聊天页：om:toggle-card / om:chat-show-latest 都应答（chat-ui.js）
const chatReceiver = (msg) => (msg.type === 'om:toggle-card' || msg.type === 'om:chat-show-latest' ? { ok: true } : undefined);
const fresh = (ts) => Math.abs(Date.now() - ts) < 5000;

// ---- action.onClicked 路由 ----

test('普通网页：只向本页浮窗发开关卡消息，不新开标签页、不补注', async () => {
  resetAll();
  const page = addTab({ url: 'https://a.example/' });
  W.injectable.add(page.id);
  W.receivers.set(page.id, () => undefined);
  await clickIcon(page);
  assert.deepEqual(W.sent, [{ id: page.id, msg: { type: 'om:toggle-card' } }]);
  assert.equal(W.injected.length, 0);
  assert.equal(W.created.length, 0);
});

test('浮窗上下文失效（扩展重载后没刷新的旧页面）：补注后重发，不新开标签页', async () => {
  resetAll();
  const page = addTab({ url: 'https://a.example/' });
  W.injectable.add(page.id);
  await clickIcon(page);
  assert.deepEqual(W.injected, [page.id]);
  assert.deepEqual(W.sent.map((s) => s.msg.type), ['om:toggle-card', 'om:toggle-card']);
  assert.equal(W.created.length, 0);
});

test('不可注入页面（新标签页 / chrome://）：回落新开独立聊天页，落在同一窗口并记账', async () => {
  resetAll();
  const ntp = addTab({ url: 'chrome://newtab/' });
  await clickIcon(ntp);
  assert.equal(W.sent.length, 1);
  assert.deepEqual(W.injected, [ntp.id]);
  assert.deepEqual(W.created, [{ url: CHAT_PAGE_URL, windowId: ntp.windowId }]);
  const rec = W.session[`omChatTab:${ntp.windowId}`];
  assert.equal(rec.id, W.createdTabs[0].id);
  assert.ok(fresh(rec.ts));
  // 没留下别的任务：回落路径只开页，不写 pendingTask
  assert.deepEqual(Object.keys(W.session).filter((k) => k !== `omChatTab:${ntp.windowId}`), []);
});

test('图标连点两下：第二下落在还没加载完的聊天页上 → 切回去，不开第二个', async () => {
  const chat = W.createdTabs[0];
  W.tabs.get(chat.id).active = false; // 另开一个新标签页再点
  resetCalls();
  const ntp2 = addTab({ url: 'chrome://newtab/' });
  await clickIcon(ntp2);
  assert.equal(W.created.length, 0);
  assert.deepEqual(W.updated, [{ id: chat.id, active: true }]);
});

test('窗口里已有加载完的聊天页：再点图标切回它（请它停到最近活跃会话），不再新开', async () => {
  const chat = { id: W.session['omChatTab:1'].id, windowId: 1 };
  W.tabs.get(chat.id).status = 'complete';
  W.tabs.get(chat.id).active = false;
  W.receivers.set(chat.id, chatReceiver);
  W.session[`omChatTab:${chat.windowId}`] = { id: chat.id, ts: Date.now() - 60000 }; // 早就开了，不是「刚新开」
  resetCalls();
  const ntp3 = addTab({ url: 'chrome://newtab/' });
  await clickIcon(ntp3);
  assert.equal(W.created.length, 0);
  assert.deepEqual(W.sent.filter((s) => s.id === chat.id).map((s) => s.msg), [{ type: 'om:chat-show-latest', tabId: chat.id }]);
  assert.deepEqual(W.updated, [{ id: chat.id, active: true }]);
});

test('当前就在聊天页上点图标：聊天页自己应答，不新开、不补注、不落回落路径', async () => {
  resetAll();
  const chat = addTab({ url: 'chrome-extension://unit/src/chatpage/chat.html' });
  W.injectable.add(chat.id); // 即便可注入也不该走到补注
  W.receivers.set(chat.id, chatReceiver);
  await clickIcon(chat);
  assert.deepEqual(W.sent, [{ id: chat.id, msg: { type: 'om:toggle-card' } }]);
  assert.equal(W.injected.length, 0);
  assert.equal(W.created.length, 0);
  assert.equal(W.updated.length, 0);
  assert.deepEqual(W.session, {});
});

test('PDF 页：开总结任务标签页，不发开关卡消息', async () => {
  resetAll();
  const pdf = addTab({ url: 'https://a.example/doc.pdf' });
  await clickIcon(pdf);
  assert.equal(W.sent.length, 0);
  assert.equal(W.created.length, 1);
  assert.match(W.created[0].url, /chat\.html#pdf=/);
  const job = Object.entries(W.session).find(([k]) => k.startsWith('omPdfJob:'));
  assert.equal(job[1].action, 'summary');
  assert.equal(job[1].url, 'https://a.example/doc.pdf');
});

// ---- chat-tab.js ----

test('聊天页报到：按窗口记下标签页 id（右键菜单 / 快捷键 / PDF 任务开的聊天页本模块不知道）', async () => {
  resetAll();
  const onMessage = W.on.message[0];
  onMessage({ type: 'om:chat-page-open' }, { tab: { id: 77, windowId: 3 } }, () => {});
  await new Promise((r) => setTimeout(r, 0)); // 后台不等待记账落盘
  const rec = W.session['omChatTab:3'];
  assert.equal(rec.id, 77);
  assert.ok(fresh(rec.ts));
  // 原生侧边栏等不在标签页里的顶层实例同样会发这条消息：没有 sender.tab，不记
  onMessage({ type: 'om:chat-page-open' }, {}, () => {});
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(Object.keys(W.session), ['omChatTab:3']);
});

test('已有聊天页：先请它停到最近活跃会话，再激活；不新开', async () => {
  resetAll();
  await rememberChatTab({ id: 5, windowId: 1 });
  addTab({ id: 5, windowId: 1, active: false });
  W.receivers.set(5, chatReceiver);
  assert.equal(await openOrFocusChatTab(1), 'focus');
  assert.deepEqual(W.sent, [{ id: 5, msg: { type: 'om:chat-show-latest', tabId: 5 } }]);
  assert.deepEqual(W.updated, [{ id: 5, active: true }]);
  assert.equal(W.created.length, 0);
});

test('窗口里没有聊天页 → 新开并记账；不指定窗口也照开', async () => {
  resetAll();
  assert.equal(await openOrFocusChatTab(2), 'create');
  assert.deepEqual(W.created, [{ url: CHAT_PAGE_URL, windowId: 2 }]);
  assert.equal(W.session['omChatTab:2'].id, W.createdTabs[0].id);
  resetCalls();
  assert.equal(await openOrFocusChatTab(undefined), 'create');
  assert.deepEqual(W.created, [{ url: CHAT_PAGE_URL }]);
  assert.ok(W.createdTabs[0].id != null);
});

test('记下的聊天页已被关闭 → 新开', async () => {
  resetAll();
  W.session['omChatTab:1'] = { id: 9, ts: Date.now() };
  assert.equal(await openOrFocusChatTab(1), 'create');
  assert.equal(W.sent.length, 0);
  assert.equal(W.session['omChatTab:1'].id, W.createdTabs[0].id);
});

test('记下的聊天页已被用户带去别的网站（不应答、记录已旧）→ 新开，记录换成新标签页', async () => {
  resetAll();
  W.session['omChatTab:1'] = { id: 9, ts: Date.now() - 60000 };
  addTab({ id: 9, windowId: 1 });
  W.receivers.set(9, () => undefined); // 普通网页的浮窗：忽略这条消息
  assert.equal(await openOrFocusChatTab(1), 'create');
  assert.equal(W.updated.length, 0);
  assert.equal(W.session['omChatTab:1'].id, W.createdTabs[0].id);
});

test('刚新开 / 刚刷新的聊天页：文档加载完但脚本还没应答 → 当作加载中切回去，不重复开', async () => {
  resetAll();
  assert.equal(await openOrFocusChatTab(1), 'create');
  const chat = W.createdTabs[0];
  W.tabs.get(chat.id).active = false;
  resetCalls();
  assert.equal(await openOrFocusChatTab(1), 'focus');
  assert.equal(W.created.length, 0);
  assert.equal(W.sent.length, 0); // status 还是 loading：不必问
  W.tabs.get(chat.id).status = 'complete';
  W.tabs.get(chat.id).active = false;
  resetCalls();
  assert.equal(await openOrFocusChatTab(1), 'focus');
  assert.equal(W.created.length, 0);
  assert.deepEqual(W.sent.map((s) => s.msg.type), ['om:chat-show-latest']); // 问过了，没应答，但记录是新的
});

test('被浏览器丢弃的聊天页标签页：直接激活（切过去自动重载），不发消息', async () => {
  resetAll();
  W.session['omChatTab:1'] = { id: 5, ts: Date.now() - 3600000 };
  addTab({ id: 5, windowId: 1, active: false, discarded: true, status: 'unloaded' });
  assert.equal(await openOrFocusChatTab(1), 'focus');
  assert.equal(W.sent.length, 0);
  assert.deepEqual(W.updated, [{ id: 5, active: true }]);
});

test('各窗口各记各的；聊天页被拖去别的窗口后，原窗口的记录作废', async () => {
  resetAll();
  W.session['omChatTab:1'] = { id: 5, ts: Date.now() };
  addTab({ id: 5, windowId: 2, active: false }); // 现在在窗口 2
  assert.equal(await openOrFocusChatTab(1), 'create');
  assert.deepEqual(W.created, [{ url: CHAT_PAGE_URL, windowId: 1 }]);
  assert.equal(W.sent.length, 0);
  assert.equal(W.updated.length, 0);
});
