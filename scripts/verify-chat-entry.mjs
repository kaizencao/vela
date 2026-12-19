// e2e：聊天入口一致性（浮窗胶囊 / 工具栏图标 → 页内聊天卡 / 独立聊天页 → 同一段对话），全程 mock LLM。
// 用户报障：点悬浮框弹出的聊天框和点插件图标弹出的聊天框好像不是同一个。
// 覆盖：
//   1. 普通网页：图标发的 om:toggle-card 开关的就是胶囊开的那张卡（同一个 iframe、同一个会话），
//      不开独立聊天页
//   2. 不可注入页面（新标签页）：图标消息无人接收、浮窗补注被拒 → 回落独立聊天页，且开出来
//      停在最近活跃会话（接着网页里卡上的那段对话）
//   3. 回落页复用：窗口里已有聊天页 → 切回去并停到最近活跃会话，不再每点一次开一个标签页；
//      聊天页加载完经后台记账（storage.session）
//   4. 图标落在聊天页自己身上：聊天页应答 om:toggle-card（不另开、不注入浮窗）
//   5. 聊天页里新开的对话（无页绑定）→ 网页里开卡续用它并绑页：两个入口是同一段对话；
//      绑了别的页的对话不会被另一页续用；原网页卡上的对话不受影响
// 工具栏图标 CDP 点不了（Ctrl+M 走浏览器原生按键链路，CDP 注入触达不到）：这里发的是
// action.onClicked 处理器发出的同一条消息，回落一步调的是同一个 openOrFocusChatTab（处理器里的
// 函数在 SW 的 Runtime.evaluate 里 import 不到，改从同窗口的扩展页上下文调）；处理器路由本身见
// scripts/test-chat-tab-unit.mjs
// 用法：node scripts/verify-chat-entry.mjs
import { createServer } from 'node:http';
import { launch, sleep, waitFor, connect, createChecker, seedStorage } from './lib/cdp.mjs';
import { readConvsExpr, convSeedObj } from './lib/conv-store.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const { check, summary } = createChecker();
const FILL = '内容填充'.repeat(30);
const page = (title, marker) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><article><h1>${title}</h1><p>${marker} ${FILL}</p></article></body></html>`;
const PAGES = { '/a': ['Page A', 'PAGE-A-MARKER'], '/b': ['Page B', 'PAGE-B-MARKER'], '/d': ['Page D', 'PAGE-D-MARKER'] };
const web = createServer((q, r) => {
  const p = PAGES[q.url.split('?')[0]] || ['Page X', 'PAGE-X-MARKER'];
  r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  r.end(page(...p));
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${web.address().port}`;
const mock = await startMockLlm({ respond: () => ({ text: 'mock 回答' }) });

const browser = await launch({ port: 9471 });
try {
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p', name: 'Mock', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'k', models: ['m'] }],
      activeProviderId: 'p',
      chat: { defaultEngine: 'llm' },
    },
    ...convSeedObj([]), // r17 起会话分键存储：空表 = 无 conv:<id> 记录 + 空 index
  });
  sw0.close();

  // ---- 工具 ----
  const store = async () => await browser.sw().then(async (s) => { const r = await s.evaluate(readConvsExpr()); s.close(); return r; });
  const swDo = async (expr) => { const s = await browser.sw(); const r = await s.evaluate(expr); s.close(); return r; };
  const tabIdOf = (url) => swDo(`chrome.tabs.query({}).then((ts) => ts.find((x) => x.url === ${JSON.stringify(url)})?.id ?? 0)`);
  const activeConvOf = (view) => view.evaluate(`document.querySelector('.om-conv-item.om-active')?.dataset.convId || ''`);
  const chipOf = (view) => view.evaluate(`document.querySelector('.om-chip-name')?.textContent || ''`);
  const textOf = (view) => view.evaluate(`document.body.textContent`);
  const sendMsg = async (view, text) => {
    const answers = async () => (await store()).flatMap((c) => c.items).filter((i) => i.type === 'answer' && i.content).length;
    const n = await answers();
    await view.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; document.getElementById('om-send').click(); return 1; })()`);
    await waitFor(async () => (await answers()) >= n + 1 && view.evaluate(`!document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 10000 });
  };
  const chatTargets = async () => (await browser.targets()).filter((x) => x.type === 'page' && x.url.includes('/src/chatpage/chat.html'));
  const cardTargets = async () => (await browser.targets()).filter((x) => x.type === 'iframe' && x.url.includes('/src/sidepanel/sidepanel.html'));
  const attach = async (t) => {
    const s = await connect(t.webSocketDebuggerUrl);
    await s.send('Runtime.enable');
    await waitFor(() => s.evaluate(`!!document.getElementById('om-engine')`));
    s.targetId = t.id;
    return s;
  };
  // 真实鼠标点浮窗胶囊开卡（JS .click() 不受 display:none 影响，必须先 hover 球展开）
  const W = `document.getElementById('om-widget-host')?.shadowRoot`;
  const clickPill = async (tab) => {
    const before = new Set((await browser.targets()).map((x) => x.id));
    await waitFor(() => tab.evaluate(`!!${W}?.querySelector('.om-ball')`), { timeout: 15000 });
    const center = async (sel) => JSON.parse(await tab.evaluate(`(() => {
      const r = ${W}.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`));
    const ball = await center('.om-ball');
    await tab.mouse('mouseMoved', ball.x, ball.y);
    await waitFor(() => tab.evaluate(`!!${W}.querySelector('.stack.open')`), { timeout: 5000 });
    await sleep(300); // 展开动画落定
    const pill = await center('.pill');
    await tab.click(pill.x, pill.y);
    const t = await waitFor(async () => (await cardTargets()).find((x) => !before.has(x.id)), { timeout: 8000 });
    return attach(t);
  };

  // 「点图标」替身：发 action.onClicked 处理器发出的同一条消息；送不到（页面不可注入）时调同一个
  // openOrFocusChatTab。从同窗口的一个扩展页（设置页，留在后台）里执行
  const opt = await browser.openTab(`chrome-extension://${browser.extId}/src/options/options.html`, { wait: 1500 });
  const WINDOW = await opt.evaluate(`chrome.tabs.getCurrent().then((t) => t.windowId)`);
  const iconOn = (tabId) => opt.evaluate(`(async () => {
    const msg = { type: 'om:toggle-card' };
    try { await chrome.tabs.sendMessage(${tabId}, msg); return 'card'; } catch { /* 本页浮窗不可用 */ }
    try {
      await chrome.scripting.executeScript({ target: { tabId: ${tabId} }, files: ['src/content/widget.js'] });
      await chrome.tabs.sendMessage(${tabId}, msg);
      return 'card';
    } catch { /* 页面不可注入 */ }
    return (await import(chrome.runtime.getURL('src/background/chat-tab.js'))).openOrFocusChatTab(${WINDOW});
  })()`);

  // ---- 1. 普通网页：图标开关的就是胶囊开的那张卡 ----
  const tabA = await browser.openTab(`${BASE}/a`, { wait: 2200 });
  await tabA.send('Page.bringToFront');
  const cardA = await clickPill(tabA);
  await sleep(1200); // 等 reconcile 挂上下文
  let convs = await store();
  const convA = convs[0];
  check('胶囊开卡：新建绑 A 页的会话', convs.length === 1 && convA.pageKey === `${BASE}/a` && (await activeConvOf(cardA)) === convA.id, convs.map((c) => [c.title, c.pageKey]));
  await sendMsg(cardA, '网页卡里的提问');
  const tabAId = await tabIdOf(`${BASE}/a`);
  const hostDisplay = () => tabA.evaluate(`document.getElementById('om-card-host')?.style.display || ''`);

  check('图标（om:toggle-card）：收起胶囊开的那张卡（隐藏不销毁）', (await iconOn(tabAId)) === 'card' && (await hostDisplay()) === 'none');
  await sleep(300);
  check('图标再点：原地展开同一张卡（没有新 iframe）、还是 A 页的会话，没有开独立聊天页',
    (await iconOn(tabAId)) === 'card' && (await hostDisplay()) !== 'none' && (await cardTargets()).length === 1
    && (await cardTargets())[0].id === cardA.targetId && (await activeConvOf(cardA)) === convA.id && (await chatTargets()).length === 0,
    `${(await cardTargets()).length} 张卡 / ${(await chatTargets()).length} 个聊天页`);

  // ---- 2. 不可注入页面（新标签页）：回落独立聊天页 ----
  const ntp = await browser.openTab('chrome://newtab/', { wait: 1200 });
  await browser.activate(ntp.targetId);
  const ntpId = await swDo(`chrome.tabs.query({ active: true, windowId: ${WINDOW} }).then((ts) => ts[0]?.id ?? 0)`);
  check('当前活动标签页就是新标签页', ntpId > 0 && ntpId !== tabAId, `ntpId=${ntpId}`);
  const sendRes = await swDo(`chrome.tabs.sendMessage(${ntpId}, { type: 'om:toggle-card' }).then(() => 'resolved', (e) => 'rejected: ' + e.message)`);
  const injectRes = await swDo(`chrome.scripting.executeScript({ target: { tabId: ${ntpId} }, files: ['src/content/widget.js'] }).then(() => 'resolved', (e) => 'rejected: ' + e.message)`);
  check('新标签页：图标消息无人接收、浮窗补注被拒（回落路径存在的原因）', /rejected/.test(sendRes) && /rejected/.test(injectRes), `${sendRes} | ${injectRes}`);
  const r1 = await iconOn(ntpId);
  const chatT = await waitFor(async () => (await chatTargets())[0], { timeout: 8000 });
  const chat = await attach(chatT);
  const chatTabId = await chat.evaluate(`chrome.tabs.getCurrent().then((t) => t.id)`);
  check('图标落在开不了卡的页面：回落新开独立聊天页并切过去', r1 === 'create' && !!chatT && (await chat.evaluate(`chrome.tabs.getCurrent().then((t) => t.active)`)) === true, `r=${r1}`);
  check('回落页停在最近活跃会话：接着网页卡里那段对话（A 页会话）', (await activeConvOf(chat)) === convA.id, await activeConvOf(chat));
  const recOf = async () => JSON.parse(await swDo(`chrome.storage.session.get(null).then((o) => JSON.stringify(o['omChatTab:${WINDOW}'] || null))`));
  const rec = await waitFor(recOf, { timeout: 6000 });
  check('聊天页加载完经后台记账（storage.session 记下本窗口的聊天页标签页）', rec?.id === chatTabId, JSON.stringify(rec));
  await waitFor(() => swDo(`chrome.tabs.sendMessage(${chatTabId}, { type: 'om:chat-show-latest' }).then((r) => r?.ok === true, () => false)`), { timeout: 6000 });
  check('聊天页应答 om:chat-show-latest（后台据此认出它是加载完的聊天页）', true);

  // ---- 5a. 聊天页里新开一段对话（没有绑任何页）----
  await chat.evaluate(`document.getElementById('om-new').click()`);
  await sleep(400);
  await sendMsg(chat, '聊天页里的提问');
  convs = await store();
  const activeU = await activeConvOf(chat);
  const convU = convs.find((c) => c.id === activeU);
  check('聊天页里新开的对话：有消息、没有绑定任何页', !!convU && convU.id !== convA.id && convU.items.length === 2 && !convU.pageKey && !convU.pageCtx, convs.map((c) => [c.title, c.pageKey, c.items.length]));

  // ---- 4. 图标落在聊天页自己身上 ----
  await chat.evaluate(`document.querySelector('.om-conv-item[data-conv-id="${convA.id}"]').click()`);
  check('（前置）聊天页先切到旧的 A 页会话', (await activeConvOf(chat)) === convA.id);
  const rSelf = await iconOn(chatTabId);
  await sleep(300);
  check('图标落在聊天页自己身上：聊天页应答、停到最近活跃会话，不另开、不注入浮窗',
    rSelf === 'card' && (await activeConvOf(chat)) === convU.id && (await chatTargets()).length === 1
    && !(await chat.evaluate(`!!document.getElementById('om-widget-host')`)),
    `r=${rSelf} 聊天页=${(await chatTargets()).length}`);

  // ---- 3. 回落页复用 ----
  await browser.activate(ntp.targetId);
  await sleep(500);
  await chat.evaluate(`document.querySelector('.om-conv-item[data-conv-id="${convA.id}"]').click()`);
  const bg = await chat.evaluate(`chrome.tabs.getCurrent().then((t) => t.active)`);
  check('（前置）聊天页在后台、停在旧的 A 页会话', bg === false && (await activeConvOf(chat)) === convA.id, `active=${bg}`);
  const r2 = await iconOn(ntpId);
  await sleep(400);
  check('再点图标：切回已有的聊天页并停到最近活跃会话，不再新开标签页',
    r2 === 'focus' && (await chat.evaluate(`chrome.tabs.getCurrent().then((t) => t.active)`)) === true
    && (await activeConvOf(chat)) === convU.id && (await chatTargets()).length === 1 && (await recOf())?.id === chatTabId,
    `r=${r2} 聊天页=${(await chatTargets()).length}`);

  // ---- 5b. 网页里开卡：续用聊天页里的这段对话并绑页 ----
  const tabB = await browser.openTab(`${BASE}/b`, { wait: 2200 });
  await tabB.send('Page.bringToFront');
  const nConv = (await store()).length;
  const cardB = await clickPill(tabB);
  await sleep(1500);
  convs = await store();
  const gotU = convs.find((c) => c.id === convU.id);
  check('网页里点胶囊开卡：续用最近在聊天页里聊的那段对话（不另起空会话）',
    (await activeConvOf(cardB)) === convU.id && convs.length === nConv && /聊天页里的提问/.test(await textOf(cardB)),
    convs.map((c) => [c.title, c.pageKey, c.items.length]));
  check('续用的对话绑到本页并挂上网页上下文', gotU.pageKey === `${BASE}/b` && gotU.pageCtx?.url === `${BASE}/b` && /Page B/.test(await chipOf(cardB)), [gotU.pageKey, gotU.pageCtx?.url, await chipOf(cardB)]);
  const nReq = mock.requests.length;
  await sendMsg(cardB, '回到网页里接着问');
  const reqB = mock.requests[nReq];
  check('在卡里接着聊：带上本页正文上下文 + 这段对话之前的消息',
    !!reqB && reqB.messages.some((m) => m.role === 'system' && (m.text || '').includes('PAGE-B-MARKER'))
    && reqB.messages.some((m) => m.role === 'user' && (m.text || '').includes('聊天页里的提问')),
    `system=${(reqB?.messages.find((m) => m.role === 'system')?.text || '').slice(0, 60)}`);
  // 聊天页在后台：靠 storage.onChanged 同步（200ms 防抖），等它渲染出来
  const synced = await waitFor(async () => /回到网页里接着问/.test(await textOf(chat)), { timeout: 6000 }).catch(() => false);
  check('同一段对话在独立聊天页里也接着看得到（后台同步）', synced === true);
  convs = await store();
  check('A 页卡上的对话不受影响（仍是 A 页会话、原消息数）', (await activeConvOf(cardA)) === convA.id && convs.find((c) => c.id === convA.id).items.length === 2 && convs.find((c) => c.id === convA.id).pageKey === `${BASE}/a`);

  // ---- 5c. 绑了别的页的对话不会被另一页续用 ----
  const tabD = await browser.openTab(`${BASE}/d`, { wait: 2200 });
  await tabD.send('Page.bringToFront');
  const cardD = await clickPill(tabD);
  await sleep(1200);
  convs = await store();
  const activeD = await activeConvOf(cardD);
  check('另一页开卡：最近活跃的对话已绑 B 页 → 新建绑本页的会话，不把 B 页的对话带过来',
    activeD && activeD !== convU.id && convs.find((c) => c.id === activeD)?.pageKey === `${BASE}/d` && convs.find((c) => c.id === convU.id)?.pageKey === `${BASE}/b`,
    convs.map((c) => [c.title, c.pageKey, c.items.length]));

  // ---- 回到 A 页：图标开的仍是 A 页自己那张卡 ----
  await browser.activate(tabA.targetId);
  await sleep(400);
  const rA = await iconOn(tabAId);
  await sleep(300);
  check('A 页：图标重新展开原卡，仍是 A 页的会话', rA === 'card' && (await hostDisplay()) !== 'none' && (await activeConvOf(cardA)) === convA.id, `r=${rA} display=${await hostDisplay()}`);
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await browser.close();
  await mock.close();
  web.close();
}
process.exit(summary());
