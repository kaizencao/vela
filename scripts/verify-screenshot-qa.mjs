// e2e：截图提问（第三十轮，全程 mock LLM，不产生真实调用）。
// 覆盖：
//   1. happy path（真实链路）：卡在 http 页 → 点「截图提问」→ SW om:capture-visible-tab
//      真截当前可视区 → 压缩 → composer 出现 screenshot-<HHmmss>.jpg 附件 chip
//   2. 覆盖替换：再点一次仍只有一张截图 chip（新顶旧，其他附件不受影响）
//   3. × 移除
//   3b. 图片附件 chip 缩略图（r34 任务 B）：image/* 带 blob: 缩略图、非图片不变；
//       点缩略图开放大预览（lightbox），Esc / 点背板关闭
//   4. 发送：mock LLM 收到的 user 消息 content 是 [text 块 + image_url 块]（data:image/jpeg;
//      base64），气泡附件行带 screenshot-*.jpg；追问一轮不带图（base64 不落轨迹）；
//      落盘消息只存 {name,size}，无 base64
//   5. 降级：活动标签页切到 chrome://version → 点按钮 → toast「当前页面不支持截图」，无新 chip
//   6. 恢复：切回网页 → 截图再次可用（降级态不粘连）
//   7. 独立聊天页同链路：活动标签页是网页时，聊天页按钮同样截到（三宿主共用一个按钮）
//   8. 单屏截图不含 Vela UI（r36 任务三）：采集时卡与悬浮球整帧隐藏、截完原值恢复；
//      产物 jpeg 全帧采样只有页面底色（纯色 fixture 页）
// 用法：node scripts/verify-screenshot-qa.mjs
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, sleep, waitFor, connect, createChecker, seedStorage } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';
import { readConvsExpr, convSeedObj } from './lib/conv-store.mjs';

const { check, summary } = createChecker();
const SHOTS = process.env.VELA_R30_SHOTS || join(tmpdir(), 'vela-r30-shots');
mkdirSync(SHOTS, { recursive: true });
// 截图一律从宿主页 target 拍：卡 iframe（OOPIF）自己的 target 拍不出合成画面，
// 宿主页整视口截图天然带卡与 toast。captureScreenshot 偶发 30 秒不响应（合成器空闲竞态，
// 既有 e2e 同款基础设施 flake）：失败重试两次
const shot = async (sess, name) => {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await sess.send('Page.captureScreenshot', { format: 'png' });
      if (!r?.data) throw new Error('无数据');
      const p = join(SHOTS, name);
      writeFileSync(p, Buffer.from(r.data, 'base64'));
      console.log(`截图：${p}`);
      return p;
    } catch (e) {
      last = e;
      await sleep(500);
    }
  }
  throw new Error(`截图失败：${name} — ${last?.message || last}`);
};

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Shot Page</title></head><body>
<h1>截图提问测试页</h1>
<p id="p-a">SHOT-TARGET 这一段正文用来当截图的内容，页面上有足够多的文字让画面非纯色。</p>
<p id="p-b">第二段正文：接口返回 200，但列表为空，请结合截图排查。</p>
</body></html>`;
// r36 任务三：纯底色 fixture 页（零文字）——单屏截图产物按「全帧只有页面底色」判定
const SOLID_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Solid Page</title></head>
<body style="margin:0;background:rgb(244,244,244);min-height:1600px"></body></html>`;
const web = createServer((q, r) => {
  r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  r.end((q.url || '/').startsWith('/solid') ? SOLID_PAGE : PAGE);
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${web.address().port}`;
const QUESTION = 'SHOT-Q 这张截图里的报错说明什么？';
const FOLLOWUP = 'SHOT-F2 上一条里你说的排查步骤再展开讲讲';
const mock = await startMockLlm({
  respond: () => ({ text: 'mock 回答：结合截图看，这段报错是超时引起的。' }),
});

const browser = await launch({ port: 9430 });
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
  // 注意：composer 里还有「网页上下文」chip（renderCtxRow 同用 om-attach-chip/om-attach-row），
  // 计数一律按名字过滤 screenshot-*，不把上下文 chip 算进来
  const store = async () => await browser.sw().then(async (s) => { const r = await s.evaluate(readConvsExpr()); s.close(); return r; });
  const composerChips = (sess) => sess.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].filter((s) => s.textContent.startsWith('screenshot-')).length`);
  const composerChipName = (sess) => sess.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).find((t) => t.startsWith('screenshot-')) || ''`);
  const bubbleChips = (sess) => sess.evaluate(`[...document.querySelectorAll('.om-msg .om-attach-chip .om-chip-name')].filter((s) => s.textContent.startsWith('screenshot-')).length`);
  const firstBubbleChip = (sess) => sess.evaluate(`[...document.querySelectorAll('.om-msg .om-attach-chip .om-chip-name')].map((s) => s.textContent).find((t) => t.startsWith('screenshot-')) || ''`);
  const toastNow = (sess) => sess.evaluate(`(() => { const t = document.getElementById('om-toast'); return { text: t?.textContent || '', shown: !!t?.classList.contains('om-toast--show') }; })()`);
  const shotBtn = (sess) => sess.evaluate(`!!document.getElementById('om-shot-btn')`);
  const waitShotChip = async (sess, timeout = 10000) => {
    const ok = await waitFor(async () => /^screenshot-\d{6}\.jpg$/.test(await composerChipName(sess)), { timeout, interval: 150 });
    if (!ok) throw new Error(`截图 chip 未出现（等待 ${timeout}ms 超时）`);
    return composerChipName(sess);
  };
  const removeChip = async (sess) => {
    await sess.evaluate(`(() => { const chips = [...document.querySelectorAll('.om-input-card .om-attach-chip')]; const c = chips.find((x) => (x.querySelector('.om-chip-name')?.textContent || '').startsWith('screenshot-')); c?.querySelector('button')?.click(); return 1; })()`);
    await waitFor(async () => (await composerChips(sess)) === 0, { timeout: 4000, interval: 150 });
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

  // ---- 1. happy path：点「截图提问」→ SW 真截 → 压缩 → chip 出现 ----
  const tab = await browser.openTab(`${BASE}/`, { wait: 2200 });
  await tab.send('Page.bringToFront');
  const card = await openCard(`${BASE}/`);
  await sleep(500);
  check('composer 带「截图提问」按钮（三宿主共用骨架）', await shotBtn(card));
  const nReq0 = mock.requests.length;
  await card.evaluate(`document.getElementById('om-shot-btn').click()`);
  const chip1 = await waitShotChip(card);
  check('点按钮后 composer 出现截图 chip（SW captureVisibleTab 真截）', /^screenshot-\d{6}\.jpg$/.test(chip1), `chip="${chip1}"`);
  check('只有一张截图 chip', (await composerChips(card)) === 1, String(await composerChips(card)));
  check('没有误发请求（只挂 chip 不发送）', mock.requests.length === nReq0, String(mock.requests.length));
  await shot(tab, 'r30-shot-chip.png'); // 截图①：卡带截图 chip

  // ---- 2. 覆盖替换：再点一次仍只有一张（新截图顶掉旧截图） ----
  await sleep(1100); // 隔开秒级文件名，确保新名字可辨
  await card.evaluate(`document.getElementById('om-shot-btn').click()`);
  const chip2 = await waitShotChip(card);
  check('再点一次：仍只有一张截图 chip（覆盖替换）', (await composerChips(card)) === 1, String(await composerChips(card)));
  check('覆盖后 chip 名匹配截图命名', /^screenshot-\d{6}\.jpg$/.test(chip2), `chip="${chip2}"`);

  // ---- 3. × 移除 ----
  await removeChip(card);
  check('点 × 移除：chip 消失', (await composerChips(card)) === 0);

  // ---- 3b. 图片附件 chip 缩略图 + 放大预览（三十四轮任务 B）----
  // notes.txt（非图片）不出现缩略图；pic.png（image/*）出现 blob: 缩略图（约 36px 高）；
  // 点缩略图开 lightbox，Esc / 点背板都能关；结束时移除两个 chip 不挡第 4 段发送
  await card.evaluate(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['hello notes'], 'notes.txt', { type: 'text/plain' }));
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), (c) => c.charCodeAt(0));
    dt.items.add(new File([bytes], 'pic.png', { type: 'image/png' }));
    document.querySelector('.om-input-card').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
    return 1;
  })()`);
  await waitFor(async () => (await card.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).join(',')`)) === 'notes.txt,pic.png', { timeout: 5000, interval: 150 });
  const thumbInfo = JSON.parse(await card.evaluate(`(() => {
    const chips = [...document.querySelectorAll('.om-input-card .om-attach-chip')];
    const byName = (n) => chips.find((x) => (x.querySelector('.om-chip-name')?.textContent || '') === n);
    const t = byName('notes.txt')?.querySelector('.om-chip-thumb') || null;
    const img = byName('pic.png')?.querySelector('.om-chip-thumb') || null;
    return JSON.stringify({ notesThumb: !!t, picThumb: !!img, picSrc: img ? img.src.slice(0, 5) : '', picH: img ? Math.round(img.getBoundingClientRect().height) : 0 });
  })()`));
  check('非图片 chip（notes.txt）：无缩略图（纯文件图标形态不变）', thumbInfo.notesThumb === false, JSON.stringify(thumbInfo));
  check('图片 chip（pic.png）：带本地 objectURL 缩略图（约 36px 高）', thumbInfo.picThumb === true && thumbInfo.picSrc === 'blob:' && thumbInfo.picH >= 20 && thumbInfo.picH <= 48, JSON.stringify(thumbInfo));
  const lightboxNow = () => card.evaluate(`(() => { const b = document.querySelector('.om-img-lightbox'); const i = b?.querySelector('img') || null; return JSON.stringify({ open: !!b, src: i ? i.src.slice(0, 5) : '', alt: i?.alt || '' }); })()`);
  await card.evaluate(`(() => { const chips = [...document.querySelectorAll('.om-input-card .om-attach-chip')]; const c = chips.find((x) => (x.querySelector('.om-chip-name')?.textContent || '') === 'pic.png'); c.querySelector('.om-chip-thumb').click(); return 1; })()`);
  await waitFor(async () => (await lightboxNow()).open === true, { timeout: 4000, interval: 100 });
  const lb1 = JSON.parse(await lightboxNow());
  check('点缩略图：放大预览打开，图源同一个本地 objectURL、alt 带文件名', lb1.open && lb1.src === 'blob:' && lb1.alt === 'pic.png', JSON.stringify(lb1));
  const escInfo = await card.evaluate(`(() => { const had = !!document.querySelector('.om-img-lightbox'); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); const now = !!document.querySelector('.om-img-lightbox'); return JSON.stringify({ had, now }); })()`);
  check('Esc：放大预览关闭', JSON.parse(escInfo).had === true && JSON.parse(escInfo).now === false, escInfo);
  await card.evaluate(`(() => { const chips = [...document.querySelectorAll('.om-input-card .om-attach-chip')]; const c = chips.find((x) => (x.querySelector('.om-chip-name')?.textContent || '') === 'pic.png'); c.querySelector('.om-chip-thumb').click(); return 1; })()`);
  await waitFor(async () => (await lightboxNow()).open === true, { timeout: 4000, interval: 100 });
  const bdInfo = await card.evaluate(`(() => { const b = document.querySelector('.om-img-lightbox'); const had = !!b; if (b) b.click(); const now = !!document.querySelector('.om-img-lightbox'); return JSON.stringify({ had, now }); })()`);
  check('点背板：放大预览关闭', JSON.parse(bdInfo).had === true && JSON.parse(bdInfo).now === false, bdInfo);
  await shot(tab, 'r34-attach-thumb.png'); // 截图：chip 缩略图形态（notes.txt 图标 vs pic.png 缩略图）
  // 逐个移除两个 chip（一次一个：del 闭包按序号删，连点旧节点会错位），恢复 composer 干净
  await card.evaluate(`(() => { const chips = [...document.querySelectorAll('.om-input-card .om-attach-chip')]; const c = chips.find((x) => (x.querySelector('.om-chip-name')?.textContent || '') === 'pic.png'); c.querySelector('button')?.click(); return 1; })()`);
  await waitFor(async () => !(await card.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).includes('pic.png')`)), { timeout: 4000, interval: 150 });
  await card.evaluate(`(() => { const chips = [...document.querySelectorAll('.om-input-card .om-attach-chip')]; const c = chips.find((x) => (x.querySelector('.om-chip-name')?.textContent || '') === 'notes.txt'); c.querySelector('button')?.click(); return 1; })()`);
  await waitFor(async () => !(await card.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).includes('notes.txt')`)), { timeout: 4000, interval: 150 });
  check('3b 收尾：两个测试 chip 都已移除', !(await card.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).some((n) => n === 'pic.png' || n === 'notes.txt')`)));

  // ---- 4. 发送：mock 收到 text + image_url 两 part；气泡附件行；落盘无 base64 ----
  await card.evaluate(`document.getElementById('om-shot-btn').click()`);
  await waitShotChip(card);
  await card.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(QUESTION)}; return 1; })()`);
  await tab.send('Page.bringToFront');
  const nReq = mock.requests.length;
  await card.evaluate(`document.getElementById('om-send').click()`);
  const req = await waitFor(() => mock.requests.length > nReq && mock.requests.at(-1), { timeout: 15000 });
  const rawUser = (req.raw?.messages || []).filter((m) => m.role === 'user').at(-1);
  const content = rawUser?.content;
  check('wire：user 消息 content 是块数组（text + image_url）', Array.isArray(content) && content.some((b) => b.type === 'text') && content.some((b) => b.type === 'image_url'), JSON.stringify(Array.isArray(content) ? content.map((b) => b.type) : typeof content));
  check('wire：text 块带用户输入', Array.isArray(content) && content.find((b) => b.type === 'text')?.text === QUESTION, JSON.stringify(content?.find?.((b) => b.type === 'text')?.text || '').slice(0, 80));
  const imgPart = Array.isArray(content) ? content.find((b) => b.type === 'image_url') : null;
  const imgUrl = imgPart?.image_url?.url || '';
  check('wire：image_url 是 jpeg base64 dataURL 且非空', /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1000,}$/.test(imgUrl), `head=${imgUrl.slice(0, 40)} len=${imgUrl.length}`);
  // 先等流式态「亮起」再等它熄灭：直接等熄灭会在发送的异步链路还没把类挂上时提前通过
  await waitFor(async () => card.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 8000, interval: 100 }).catch(() => null);
  await waitFor(async () => !(await card.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`)), { timeout: 20000 });
  const leftChips = await card.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip')].map((c) => (c.querySelector('.om-chip-name')?.textContent || '') + ' @ ' + (c.parentElement?.previousElementSibling?.className || c.parentElement?.className))`);
  check('发送后 composer chip 清空', (await composerChips(card)) === 0, JSON.stringify(leftChips));
  await waitFor(async () => (await bubbleChips(card)) >= 1, { timeout: 8000, interval: 200 });
  check('气泡附件行带 screenshot-*.jpg', /^screenshot-\d{6}\.jpg$/.test(await firstBubbleChip(card)), `bubble="${await firstBubbleChip(card)}"`);
  const convs = await store();
  const asked = convs.flatMap((c) => c.items).find((i) => i.type === 'question' && i.content?.includes(QUESTION));
  const att = asked?.meta?.attachments?.[0];
  check('落盘问题带 {name,size} 附件（气泡回显）', /^screenshot-\d{6}\.jpg$/.test(att?.name || '') && att?.size > 0, JSON.stringify(att));
  check('落盘不含 base64（图片字节不进存储）', !(JSON.stringify(asked || {}).includes('base64')) && !(JSON.stringify(convs).includes('image/jpeg;base64')), '');
  const answered = convs.flatMap((c) => c.items).find((i) => i.type === 'answer' && (i.content || '').includes('mock 回答'));
  check('回答正常落盘', !!answered);
  await sleep(400);
  await shot(tab, 'r30-sent-image-bubble.png'); // 截图②：气泡带附件 chip + 回答

  // ---- 4b. 追问：第二轮请求不带图（base64 只进当轮） ----
  await card.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(FOLLOWUP)}; return 1; })()`);
  const nReq2 = mock.requests.length;
  await card.evaluate(`document.getElementById('om-send').click()`);
  const req2 = await waitFor(() => mock.requests.length > nReq2 && mock.requests.at(-1), { timeout: 15000 });
  const rawUser2 = (req2.raw?.messages || []).filter((m) => m.role === 'user').at(-1);
  check('追问：第二轮 user 消息是纯文本（无 image_url）', typeof rawUser2?.content === 'string' && rawUser2.content.includes(FOLLOWUP), JSON.stringify(rawUser2?.content).slice(0, 120));
  await waitFor(async () => card.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 8000, interval: 100 }).catch(() => null);
  await waitFor(async () => !(await card.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`)), { timeout: 20000 });

  // ---- 5. 降级：活动标签页是 chrome://version → toast「当前页面不支持截图」 ----
  const crTab = await browser.openTab('chrome://version/', { wait: 2500 });
  await browser.activate(crTab.targetId);
  await sleep(800);
  const chipsBefore = await composerChips(card);
  await card.evaluate(`document.getElementById('om-shot-btn').click()`);
  await waitFor(async () => { const t = await toastNow(card); return t.shown && /当前页面不支持截图/.test(t.text); }, { timeout: 8000, interval: 100 });
  const t5 = await toastNow(card);
  check('受限页：toast「当前页面不支持截图」且无新 chip', /当前页面不支持截图/.test(t5.text) && (await composerChips(card)) === chipsBefore, JSON.stringify(t5));
  // toast 只停 3 秒：观察到提示后立刻把宿主页带到前台抢拍（抢不到画面也不影响判定）
  await tab.send('Page.bringToFront');
  await sleep(120);
  await shot(tab, 'r30-degraded-toast.png'); // 截图③：降级 toast（尽力抢拍）

  // ---- 6. 恢复：切回网页再点 → 截图再次可用 ----
  await sleep(3200); // 等上一轮 toast 自然退场，避免误配
  await tab.send('Page.bringToFront');
  await sleep(400);
  await card.evaluate(`document.getElementById('om-shot-btn').click()`);
  const chip3 = await waitShotChip(card);
  check('切回网页：截图恢复可用（降级态不粘连）', /^screenshot-\d{6}\.jpg$/.test(chip3) && (await composerChips(card)) === 1, `chip="${chip3}"`);
  await removeChip(card);
  card.close();

  // ---- 7. 独立聊天页同链路：活动标签页是网页 → 聊天页按钮同样截到 ----
  const chatTab = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 2500 });
  await waitFor(() => chatTab.evaluate(`!!document.getElementById('om-engine')`), { timeout: 10000 });
  await browser.activate(tab.targetId);
  await sleep(600);
  await chatTab.evaluate(`document.getElementById('om-shot-btn').click()`);
  const chip4 = await waitShotChip(chatTab);
  check('独立聊天页：同一按钮经 SW 截活动网页 → chip', /^screenshot-\d{6}\.jpg$/.test(chip4), `chip="${chip4}"`);
  await shot(chatTab, 'r30-chatpage-chip.png'); // 截图④：聊天页带截图 chip

  // ---- 8. 单屏截图不含 Vela UI（r36 任务三）：采集时卡与悬浮球整帧隐藏、截完恢复 ----
  const tab8 = await browser.openTab(`${BASE}/solid`, { wait: 1800 });
  await tab8.send('Page.bringToFront');
  await sleep(300);
  const card8 = await openCard(`${BASE}/solid`);
  await sleep(400);
  // 前提：卡与悬浮球此刻都可见——后面的「不在图中」才是隐藏的功劳
  const visExpr = `(() => { const g = (id) => { const el = document.getElementById(id); if (!el) return 'gone'; if (el.style.display === 'none') return 'hidden'; const r = el.getBoundingClientRect(); return r.width >= 4 && r.height >= 4 ? 'visible' : 'tiny'; }; return JSON.stringify({ card: g('om-card-host'), ball: g('om-widget-host') }); })()`;
  const before8 = JSON.parse(await tab8.evaluate(visExpr));
  check('单屏藏 UI：采集前卡与悬浮球都可见（前提成立）', before8.card === 'visible' && before8.ball === 'visible', JSON.stringify(before8));
  await card8.evaluate(`document.getElementById('om-shot-btn').click()`);
  const chip8 = await waitShotChip(card8, 15000);
  check('单屏藏 UI：截图 chip 照常出现（藏隐不挡管线）', /^screenshot-\d{6}\.jpg$/.test(chip8), `chip="${chip8}"`);
  // 截完必恢复：display 回非 none、几何尺寸回原值
  const after8 = JSON.parse(await tab8.evaluate(visExpr));
  check('单屏藏 UI：截完恢复（卡与悬浮球重新可见）', after8.card === 'visible' && after8.ball === 'visible', JSON.stringify(after8));
  // 发送 → mock 收到的 image_url 在宿主页解码采样：全帧应只有页面底色
  await card8.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = 'SOLID-Q 这张截图是什么颜色？'; return 1; })()`);
  const nReq8 = mock.requests.length;
  await card8.evaluate(`document.getElementById('om-send').click()`);
  const req8 = await waitFor(() => mock.requests.length > nReq8 && mock.requests.at(-1), { timeout: 15000 });
  const raw8 = (req8.raw?.messages || []).filter((m) => m.role === 'user').at(-1);
  const content8 = raw8?.content;
  const imgUrl8 = Array.isArray(content8) ? (content8.find((b) => b.type === 'image_url')?.image_url?.url || '') : '';
  check('单屏藏 UI：wire 带 jpeg 图（复用 r30 压缩管线）', /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1000,}$/.test(imgUrl8), `head=${imgUrl8.slice(0, 40)}`);
  // 解码采样在宿主页做（data: 图不污染 canvas）：7×7 网格扫全帧 + 卡 / 球 host 矩形中心点
  const rects8 = JSON.parse(await tab8.evaluate(`(() => { const g = (id) => { const el = document.getElementById(id); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }; return JSON.stringify({ card: g('om-card-host'), ball: g('om-widget-host'), iw: innerWidth, ih: innerHeight }); })()`));
  const wantPts = 49 + (rects8.card && rects8.card.w > 4 ? 1 : 0) + (rects8.ball && rects8.ball.w > 4 ? 1 : 0);
  const sample8 = JSON.parse(await tab8.evaluate(`(async () => {
    const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('解码失败')); im.src = ${JSON.stringify(imgUrl8)}; });
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d'); x.drawImage(img, 0, 0);
    const k = c.width / ${JSON.stringify(rects8.iw)};
    const pts = [];
    for (let iy = 0; iy < 7; iy++) for (let ix = 0; ix < 7; ix++) pts.push([(0.04 + ix * 0.153) * c.width, (0.04 + iy * 0.153) * c.height]);
    for (const key of ['card', 'ball']) { const r = ${JSON.stringify(rects8)}[key]; if (r && r.w > 4) pts.push([(r.x + r.w / 2) * k, (r.y + r.h / 2) * k]); }
    const out = pts.map(([px, py]) => { const d = x.getImageData(Math.round(px), Math.round(py), 1, 1).data; return [d[0], d[1], d[2]]; });
    return JSON.stringify({ w: c.width, h: c.height, out });
  })()`));
  let off8 = 0;
  for (const [r, g, b] of sample8.out) if (Math.abs(r - 244) > 14 || Math.abs(g - 244) > 14 || Math.abs(b - 244) > 14) off8 += 1;
  check('单屏藏 UI：全部采样点均为页面底色（面板 / 悬浮球不在图中）', sample8.out.length === wantPts && off8 === 0, `off=${off8}/${sample8.out.length}（期望 ${wantPts}）dims=${sample8.w}x${sample8.h}`);
  const capP = join(SHOTS, 'r36-solid-capture.jpg');
  writeFileSync(capP, Buffer.from(imgUrl8.slice('data:image/jpeg;base64,'.length), 'base64'));
  console.log(`截图：${capP}（单屏截图产物本身，应无 Vela UI）`);
  await shot(tab8, 'r36-solid-scene.png'); // 截图：r36 任务三场景（宿主页视角，卡展开在场）
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await browser.close();
  await mock.close();
  web.close();
}
process.exit(summary());
