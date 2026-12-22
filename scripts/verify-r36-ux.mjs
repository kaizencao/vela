// e2e：第三十六轮实测体验修复（全程 mock LLM，不产生真实调用）。
// 覆盖（本轮验收硬线）：
//   1. 空会话建议 chips 点击即发送：点第一枚 chip → 用户消息立现、流式开始、chip 区消失、
//      输入框清空、mock LLM 收到 chip 文案（亮 / 暗两色截图各 1 张：点击后的消息流）
//   2. 整页长图拒绝自动补截当前屏：too-tall / nested-scroll / h-scroll 三路 toast 新文案
//      + 截图 chip 出现（too-tall 存 toast 与 chip 同框截图）
//   3. 自动补截失败（测试缝 __omFpTestSetCapture 注入采集失败 = 受限页等效场景）：
//      toast 换回「请改截当前屏」口径并注明无法自动截图，无 chip、界面不崩
// 用法：node scripts/verify-r36-ux.mjs
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, sleep, waitFor, connect, createChecker, seedStorage } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';
import { convSeedObj } from './lib/conv-store.mjs';

const { check, summary } = createChecker();
const SHOTS = process.env.VELA_R36_SHOTS || join(tmpdir(), 'vela-r36-shots');
mkdirSync(SHOTS, { recursive: true });
const shot = async (sess, name) => {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await sess.send('Page.captureScreenshot', { format: 'png' });
      if (!r?.data) throw new Error('无数据');
      const p = join(SHOTS, name);
      writeFileSync(p, Buffer.from(r.data, 'base64'));
      console.log(`截图：${p}`);
      return p;
    } catch { await sleep(500); }
  }
  return '';
};

// ---- fixture 页（与 verify-fullpage-qa 同款几何：only 形状，无内容断言）----
const page = ({ height = 900, title = 'FP' }) => `<!doctype html><html><head><meta charset="utf-8"><title>${title} 长图测试</title><style>body{margin:0}</style></head><body>
<div style="height:${height}px;overflow:hidden"><h1>${title} 长图测试页</h1></div>
</body></html>`;
const boxPage = ({ sub = false, title = 'FP' }) => `<!doctype html><html><head><meta charset="utf-8"><title>${title} 长图测试</title><style>
body{margin:0}
#box{height:50vh;overflow-y:auto;border:1px solid #999;background:#fff;position:relative}
</style></head>
<body data-om-fp-virtual="box">
<div id="box">${sub ? '<div id="sub" style="width:400px;height:400px;overflow-y:auto;border:1px solid #b66"><div style="height:2400px">嵌套滚动区（≥4% 视口面积 → 该页应被拒）</div></div>' : ''}<div id="vspacer" style="position:relative;height:1200px"></div></div>
</body></html>`;
const hscrollPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>FP HScroll 长图测试</title><style>body{margin:0}</style></head><body><div style="width:2600px;height:1200px;background:#ddd">横向超宽内容（scrollW &gt; docW+2 → h-scroll 拒绝）</div></body></html>`;

const web = createServer((q, r) => {
  const path = (q.url || '/').split('?')[0];
  const serve = (html) => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(html); };
  if (path === '/toolong') serve(page({ height: 20600, title: 'R36 TooLong' }));
  else if (path === '/nested') serve(boxPage({ sub: true, title: 'R36 Nested' }));
  else if (path === '/hscroll') serve(hscrollPage());
  else serve(page({ title: 'R36 Base' }));
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${web.address().port}`;
const mock = await startMockLlm({ respond: () => ({ delayMs: 1200, text: 'mock 回答：收到（r36）。' }) });

const browser = await launch({ port: 9483 });
try {
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p', name: 'Mock', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'k', models: ['m'] }],
      activeProviderId: 'p',
      agentBridge: { url: 'ws://127.0.0.1:39299' },
      chat: { defaultEngine: 'llm' },
    },
    ...convSeedObj([]),
  });
  sw0.close();

  // ---- 工具 ----
  const toastNow = (sess) => sess.evaluate(`(() => { const t = document.getElementById('om-toast'); return { text: t?.textContent || '', shown: !!t?.classList.contains('om-toast--show') }; })()`);
  const waitToast = async (sess, re, timeout = 12000) => {
    const ok = await waitFor(async () => { const t = await toastNow(sess); return t.shown && re.test(t.text); }, { timeout, interval: 120 });
    if (!ok) throw new Error(`toast 未出现：${re} — ${JSON.stringify(await toastNow(sess))}`);
  };
  const shotChips = (sess) => sess.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).filter((t) => t.startsWith('screenshot-')).length`);
  const firstShotChip = async (sess) => await sess.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).find((t) => t.startsWith('screenshot-')) || ''`);
  const waitChip = async (sess, timeout = 30000) => {
    const name = await waitFor(async () => await firstShotChip(sess), { timeout, interval: 200 });
    if (!/^screenshot-\d{6}\.jpg$/.test(name || '')) throw new Error(`截图 chip 未出现（${timeout}ms）toast=${JSON.stringify(await toastNow(sess))}`);
    return name;
  };
  // 页内聊天卡：SW 给宿主页发 om:open-card（与 verify-fullpage-qa 同款）
  const openCard = async (urlPrefix) => {
    const before = new Set((await browser.targets()).map((x) => x.id));
    const sw = await browser.sw();
    await sw.evaluate(`chrome.tabs.query({}).then((ts) => { const t = ts.find((x) => (x.url || '').startsWith(${JSON.stringify(urlPrefix)})); return chrome.tabs.sendMessage(t.id, { type: 'om:open-card' }); }).then(() => 'ok')`);
    sw.close();
    const cardT = (ts) => ts.filter((x) => x.type === 'iframe' && x.url.includes('/src/sidepanel/sidepanel.html'));
    let t = await waitFor(async () => cardT(await browser.targets()).find((x) => !before.has(x.id)), { timeout: 4000 }).catch(() => null);
    if (!t) {
      t = await waitFor(async () => cardT(await browser.targets()).find((x) => { try { return decodeURIComponent(x.url).includes(urlPrefix); } catch { return false; } }), { timeout: 12000 });
    }
    const s = await connect(t.webSocketDebuggerUrl);
    await s.send('Runtime.enable');
    await s.send('Page.enable');
    await waitFor(() => s.evaluate(`!!document.getElementById('om-engine')`));
    return s;
  };
  const setScheme = (s, scheme) => s.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
  const lastQuestion = (s) => s.evaluate(`(() => { const q = [...document.querySelectorAll('.om-msg-question .om-body')].at(-1); return q ? q.textContent : ''; })()`);
  const idle = (s) => s.evaluate(`!document.getElementById('om-send').classList.contains('om-streaming')`);

  // ============ A. 建议 chips 点击即发送（独立聊天页，llm 引擎 + mock LLM）============
  const chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  await waitFor(() => chat.evaluate(`!!document.getElementById('om-engine')`), { timeout: 10000 });
  check('空会话渲染建议 chips（3 枚）', await chat.evaluate(`document.querySelectorAll('.om-suggest-chip').length`) === 3, String(await chat.evaluate(`document.querySelectorAll('.om-suggest-chip').length`)));
  const chipText = await chat.evaluate(`(() => { const c = [...document.querySelectorAll('.om-suggest-chip')][0]; const t = c.textContent; c.click(); return t; })()`);
  const nReq0 = mock.requests.length;
  // 硬断言 1：用户消息立现（内容 = chip 文案）
  const qOk = await waitFor(async () => (await lastQuestion(chat)) === chipText, { timeout: 8000, interval: 100 });
  check('点第一枚 chip：用户消息立现且内容即 chip 文案', !!qOk && (await lastQuestion(chat)) === chipText, JSON.stringify(await lastQuestion(chat)));
  // 硬断言 2：流式开始（mock 延迟 1.2s 应答，流式标记稳定可见）
  const streamingOn = await waitFor(() => chat.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 6000, interval: 80 });
  check('点 chip 后流式开始（发送钮进入流式态）', !!streamingOn);
  // 硬断言 3：chip 区随消息列表非空消失
  const suggestGone = await waitFor(async () => !(await chat.evaluate(`!!document.querySelector('.om-suggest')`)), { timeout: 6000, interval: 100 });
  check('点 chip 后建议区消失（消息列表非空）', !!suggestGone);
  check('点 chip 后输入框清空（发送链路收尾）', (await chat.evaluate(`document.getElementById('om-input').value`)) === '', JSON.stringify(await chat.evaluate(`document.getElementById('om-input').value`)));
  const req0 = await waitFor(() => (mock.requests.length > nReq0 ? mock.requests.at(-1) : null), { timeout: 8000 });
  const userMsg = (req0?.messages || []).filter((m) => m.role === 'user').at(-1);
  check('mock LLM 收到 chip 文案的 user 消息（真发出去了）', userMsg?.text === chipText, JSON.stringify(userMsg?.text || ''));
  await waitFor(() => idle(chat), { timeout: 20000, interval: 150 });
  await shot(chat, 'r36-chips-flow-light.png');

  // 暗色再来一轮（新会话 → 暗色 → 点 chip → 等收尾 → 截图）
  await chat.evaluate(`document.getElementById('om-new').click()`);
  await waitFor(async () => (await chat.evaluate(`document.querySelectorAll('.om-suggest-chip').length`)) === 3, { timeout: 8000, interval: 150 });
  await setScheme(chat, 'dark');
  await sleep(350);
  const chipText2 = await chat.evaluate(`(() => { const c = [...document.querySelectorAll('.om-suggest-chip')][1]; const t = c.textContent; c.click(); return t; })()`);
  await waitFor(async () => (await lastQuestion(chat)) === chipText2, { timeout: 8000, interval: 100 });
  check('暗色下点第二枚 chip：同样即发', (await lastQuestion(chat)) === chipText2, JSON.stringify(await lastQuestion(chat)));
  await waitFor(() => idle(chat), { timeout: 20000, interval: 150 });
  await shot(chat, 'r36-chips-flow-dark.png');
  await setScheme(chat, 'light');
  await sleep(200);

  // ============ B. 长图拒绝自动补截当前屏：too-tall（页内卡，存 toast + chip 同框截图）============
  const tabToo = await browser.openTab(`${BASE}/toolong`, { wait: 2000 });
  await tabToo.send('Page.bringToFront');
  await sleep(400);
  const cardToo = await openCard(`${BASE}/toolong`);
  const nReqB = mock.requests.length;
  await cardToo.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(cardToo, /页面过长，未生成长图，已自动改截当前屏/);
  const chipB = await waitChip(cardToo, 20000);
  check('too-tall：toast 新文案 + 自动补截 chip 出现', /^screenshot-\d{6}\.jpg$/.test(chipB), chipB);
  await sleep(800); // 补截分支彻底走完再数请求（若误发消息这里会涨）
  check('too-tall：不自动发消息（mock LLM 零新请求）', mock.requests.length === nReqB, String(mock.requests.length));
  await shot(tabToo, 'r36-too-tall-toast-chip.png'); // toast（3 秒窗）与 chip 同框
  cardToo.close();

  // ============ B2. nested-scroll / h-scroll 两路同样降级 ============
  const tabNested = await browser.openTab(`${BASE}/nested`, { wait: 2000 });
  await tabNested.send('Page.bringToFront');
  await sleep(400);
  const cardNested = await openCard(`${BASE}/nested`);
  await cardNested.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(cardNested, /页面里有多层滚动区域，暂不支持整页长图，已自动改截当前屏/);
  const chipN = await waitChip(cardNested, 20000);
  check('nested-scroll：toast 新文案 + 自动补截 chip 出现', /^screenshot-\d{6}\.jpg$/.test(chipN), chipN);
  cardNested.close();

  const tabHs = await browser.openTab(`${BASE}/hscroll`, { wait: 2000 });
  await tabHs.send('Page.bringToFront');
  await sleep(400);
  const cardHs = await openCard(`${BASE}/hscroll`);
  await cardHs.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(cardHs, /页面横向超宽，暂不支持整页长图，已自动改截当前屏/);
  const chipH = await waitChip(cardHs, 20000);
  check('h-scroll：toast 新文案 + 自动补截 chip 出现', /^screenshot-\d{6}\.jpg$/.test(chipH), chipH);
  cardHs.close();

  // ============ C. 自动补截失败（受限页等效：测试缝注入采集失败）============
  // __omFpTestSetCapture 换成必抛桩：om:capture-visible-tab 与长图采集共用 queuedCapture，
  // 采集必败 → 回执 {ok:false} → 降级走「补截失败」分支
  const swC = await browser.sw();
  await swC.evaluate(`self.__omFpTestSetCapture(() => { throw new Error('e2e: capture blocked'); }); 'ok'`);
  swC.close();
  await browser.activate(tabToo.targetId);
  await sleep(500);
  const cardFail = await openCard(`${BASE}/toolong`);
  const chipBefore = await firstShotChip(cardFail); // B 节留在输入区的旧 chip（重连的是同一张卡）
  await cardFail.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(cardFail, /页面过长，未生成长图，当前页面不支持自动截图，请改截当前屏/, 15000);
  await sleep(400); // 等补截分支彻底走完（若吞错重试，这里会再弹别的 toast）
  check('补截失败：toast 换回「请改截当前屏」口径并注明无法自动截图', /当前页面不支持自动截图，请改截当前屏/.test((await toastNow(cardFail)).text), JSON.stringify(await toastNow(cardFail)));
  check('补截失败：没有新挂截图 chip（失败不挂半成品，旧 chip 原样）', (await shotChips(cardFail)) === 1 && (await firstShotChip(cardFail)) === chipBefore, `before=${chipBefore} now=${await firstShotChip(cardFail)}`);
  check('补截失败：界面不崩（composer / 输入框仍在）', !!(await cardFail.evaluate(`document.getElementById('om-input')`)));
  // 还原真实采集实现，避免影响同浏览器后续使用（收尾前顺手）
  const swR = await browser.sw();
  await swR.evaluate(`self.__omFpTestSetCapture((w, o, cb) => chrome.tabs.captureVisibleTab(w, o, cb)); 'ok'`);
  swR.close();
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await browser.close();
  await mock.close();
  web.close();
}
process.exit(summary());
