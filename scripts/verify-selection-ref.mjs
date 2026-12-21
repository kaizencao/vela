// e2e：引用选中文字提问（第二十九轮，全程 mock LLM，不产生真实调用）。
// 覆盖：
//   1. 页面卡宿主真实链路：宿主页 Range 造选中 → 卡里点「引用选中」→ widget.js om:card-sel
//      真实回传 → chip 出现（40 字截断口径与纯函数一致）
//   2. 新读取覆盖旧 chip（始终只有一个）
//   3. × 移除
//   4. 空选中：轻提示「先在网页上选中文字」，不产生空 chip（截图）
//   5. 发送拼接：消息文本 = 【引用选中内容】块 + 用户输入（前缀断言），发送后 chip 清空（截图×2）
//   6. 流式期间守卫：回答流式中点按钮 → 提示等待，不新增 chip
//   7. 侧栏/独立页 SW 链路（真实 tab）：活动标签页是网页时 executeScript 读到真选中 → chip；
//      活动标签页是聊天页自己（扩展页）时按空选中提示
// 用法：node scripts/verify-selection-ref.mjs
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, sleep, waitFor, connect, createChecker, seedStorage } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';
import { readConvsExpr, convSeedObj } from './lib/conv-store.mjs';
import { clipChipText } from '../src/ui/selection-ref.js';

const { check, summary } = createChecker();
const SHOTS = process.env.VELA_R29_SHOTS || join(tmpdir(), 'vela-r29-shots');
mkdirSync(SHOTS, { recursive: true });
// 截图一律从宿主页 target 拍：卡 iframe（OOPIF）自己的 target 拍不出合成画面，
// 宿主页整视口截图天然带卡与 toast
const shot = async (sess, name) => {
  const r = await sess.send('Page.captureScreenshot', { format: 'png' });
  if (!r?.data) throw new Error(`截图失败（无数据）：${name}`);
  const p = join(SHOTS, name);
  writeFileSync(p, Buffer.from(r.data, 'base64'));
  console.log(`截图：${p}`);
  return p;
};

const SEL_A = 'SEL-A-MARK 这段日志为什么报错';
const SEL_B = 'SEL-B-MARK 换一段再看';
const SEL_LONG = 'LONGPARA-' + 'x'.repeat(55); // 65 字：chip 应截到 39 字 + …
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Quote Page</title></head><body>
<h1>引用测试页</h1>
<p id="p-a">${SEL_A}</p>
<p id="p-b">${SEL_B}</p>
<p id="p-long">${SEL_LONG}</p>
</body></html>`;
const web = createServer((q, r) => {
  r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  r.end(PAGE);
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${web.address().port}`;
const GUARD_MARK = 'GUARD-QUESTION-MARK';
const mock = await startMockLlm({
  respond: (n) => {
    const lastUser = (n.messages || []).filter((m) => m.role === 'user').at(-1)?.text || '';
    if (lastUser.includes(GUARD_MARK)) return { text: '流式守卫'.repeat(60), chunkDelayMs: 130 }; // 慢速流：留出守卫窗口
    return { text: 'mock 回答' };
  },
});

const browser = await launch({ port: 9397 });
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
  const store = async () => await browser.sw().then(async (s) => { const r = await s.evaluate(readConvsExpr()); s.close(); return r; });
  const selectPara = (tab, id) => tab.evaluate(`(() => { const p = document.getElementById('${id}'); const rg = document.createRange(); rg.selectNodeContents(p); const s = getSelection(); s.removeAllRanges(); s.addRange(rg); return getSelection().toString(); })()`);
  const clearSelection = (tab) => tab.evaluate(`getSelection().removeAllRanges(); 1`);
  const selrefChips = (sess) => sess.evaluate(`document.querySelectorAll('.om-selref-chip').length`);
  const chipText = (sess) => sess.evaluate(`document.querySelector('.om-selref-chip .om-chip-name')?.textContent || ''`);
  const toastNow = (sess) => sess.evaluate(`(() => { const t = document.getElementById('om-toast'); return { text: t?.textContent || '', shown: !!t?.classList.contains('om-toast--show') }; })()`);
  const waitChip = async (sess, re, timeout = 8000) => {
    await waitFor(async () => re.test(await chipText(sess)), { timeout, interval: 150 });
    return chipText(sess);
  };

  // 收起态卡只隐藏不销毁：优先等新 target，4 秒没有再按宿主页参数匹配已有 target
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

  // ---- 1. 页面卡宿主真实链路：选中 → 点按钮 → chip 出现 ----
  const tab = await browser.openTab(`${BASE}/`, { wait: 2200 });
  await tab.send('Page.bringToFront');
  const card = await openCard(`${BASE}/`);
  await sleep(500);

  const gotLong = await selectPara(tab, 'p-long');
  await card.evaluate(`document.getElementById('om-selref').click()`);
  const chip1 = await waitChip(card, /LONGPARA-/);
  check('页面卡链路：选中后点按钮 chip 出现（widget om:card-sel 真实回传）', chip1 === clipChipText(gotLong), `chip="${chip1}"`);
  check('chip 截断口径与纯函数一致（65 字 → 39 字 + …）', chip1.length === 40 && chip1.endsWith('…'), `len=${chip1.length}`);
  check('同时只有一个引用 chip', (await selrefChips(card)) === 1, String(await selrefChips(card)));

  // ---- 2. 新读取覆盖旧 chip ----
  const gotB = await selectPara(tab, 'p-b');
  await card.evaluate(`document.getElementById('om-selref').click()`);
  const chip2 = await waitChip(card, new RegExp(SEL_B.slice(0, 8)));
  check('新读取覆盖旧 chip：内容换成本次选中', chip2 === clipChipText(gotB), `chip="${chip2}"`);
  check('覆盖后仍只有一个 chip', (await selrefChips(card)) === 1);

  // ---- 3. × 移除 ----
  await card.evaluate(`document.querySelector('.om-selref-chip button').click()`);
  await waitFor(async () => (await selrefChips(card)) === 0, { timeout: 4000, interval: 150 });
  check('点 × 移除：chip 消失', (await selrefChips(card)) === 0);

  // ---- 4. 空选中：轻提示，不产生空 chip ----
  await clearSelection(tab);
  await card.evaluate(`document.getElementById('om-selref').click()`);
  await waitFor(async () => (await toastNow(card)).shown && /先在网页上选中文字/.test((await toastNow(card)).text), { timeout: 4000, interval: 150 });
  const t4 = await toastNow(card);
  check('空选中：toast 提示且不产生 chip', /先在网页上选中文字/.test(t4.text) && t4.shown && (await selrefChips(card)) === 0, JSON.stringify(t4));
  await shot(tab, 'r29-empty-toast.png'); // 截图③：空选中 toast（3 秒内拍）

  // ---- 5. 发送拼接：引用块前缀 + 发送后 chip 清空 ----
  const gotA = await selectPara(tab, 'p-a');
  await card.evaluate(`document.getElementById('om-selref').click()`);
  await waitChip(card, /SEL-A-MARK/);
  const QUESTION = '这段为什么报错';
  await card.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(QUESTION)}; return 1; })()`);
  await tab.send('Page.bringToFront');
  await shot(tab, 'r29-card-quote-chip.png'); // 截图①：卡带引用 chip 提问
  const nReq = mock.requests.length;
  await card.evaluate(`document.getElementById('om-send').click()`);
  const req = await waitFor(() => mock.requests.length > nReq && mock.requests.at(-1), { timeout: 12000 });
  const userText = (req.messages || []).filter((m) => m.role === 'user').at(-1)?.text || '';
  check('发送拼接：消息文本前缀是【引用选中内容】块', userText.startsWith('【引用选中内容】\n'), userText.slice(0, 60));
  check('发送拼接：引用块内容与选中一致、空行分隔、用户输入在后', userText === `【引用选中内容】\n${gotA}\n\n${QUESTION}`, JSON.stringify(userText));
  await waitFor(async () => !(await card.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`)), { timeout: 15000 });
  check('发送后引用 chip 清空', (await selrefChips(card)) === 0);
  const convs = await store();
  const asked = convs.flatMap((c) => c.items).find((i) => i.type === 'question' && i.content?.includes(QUESTION));
  check('落盘消息同样带引用块前缀（历史自然可见）', asked?.content === `【引用选中内容】\n${gotA}\n\n${QUESTION}`, asked?.content?.slice(0, 60));
  await sleep(400);
  await shot(tab, 'r29-sent-quote-prefix.png'); // 截图②：发送后消息含引用块前缀

  // ---- 6. 流式期间守卫：回答流式中点按钮不新增 ----
  await selectPara(tab, 'p-a');
  await card.evaluate(`document.getElementById('om-input').value = ${JSON.stringify(GUARD_MARK)}`);
  const nReq2 = mock.requests.length;
  await card.evaluate(`document.getElementById('om-send').click()`);
  await waitFor(async () => mock.requests.length > nReq2, { timeout: 12000 });
  await waitFor(async () => card.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 12000 });
  await card.evaluate(`document.getElementById('om-selref').click()`);
  await waitFor(async () => (await toastNow(card)).shown && /请等待当前回复完成/.test((await toastNow(card)).text), { timeout: 4000, interval: 150 });
  const t6 = await toastNow(card);
  check('流式期间点按钮：提示等待且不新增 chip', /请等待当前回复完成/.test(t6.text) && (await selrefChips(card)) === 0, JSON.stringify(t6));
  await waitFor(async () => !(await card.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`)), { timeout: 20000 });
  card.close();

  // ---- 7. 侧栏/独立页 SW 链路（真实 tab）：活动标签页是网页 → executeScript 读到真选中 ----
  const chatTab = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 2500 });
  await waitFor(() => chatTab.evaluate(`!!document.getElementById('om-engine')`), { timeout: 10000 });
  // 网页标签页放选中并置为活动标签页；聊天页在后台被 CDP 触发点击——
  // 链路全真：聊天页 sendMessage → SW tabs.query（活动=网页标签页）→ executeScript 读真选中 → 回传成 chip
  const gotA2 = await selectPara(tab, 'p-a');
  await browser.activate(tab.targetId);
  await sleep(600);
  await chatTab.evaluate(`document.getElementById('om-selref').click()`);
  const chipSW = await waitChip(chatTab, /SEL-A-MARK/);
  check('独立聊天页 SW 链路：活动网页的选中经 executeScript 读到并成 chip', chipSW === clipChipText(gotA2), `chip="${chipSW}"`);

  // ---- 8. 活动标签页是聊天页自己（扩展页）→ 按空选中提示 ----
  await browser.activate(chatTab.targetId);
  await sleep(600);
  await chatTab.evaluate(`document.getElementById('om-selref').click()`);
  await waitFor(async () => (await toastNow(chatTab)).shown && /先在网页上选中文字/.test((await toastNow(chatTab)).text), { timeout: 4000, interval: 150 });
  const t8 = await toastNow(chatTab);
  check('活动页是扩展页（受限页）：按空选中提示', /先在网页上选中文字/.test(t8.text), JSON.stringify(t8));
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await browser.close();
  await mock.close();
  web.close();
}
process.exit(summary());
