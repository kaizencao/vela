// 二十五轮 UI 截图（人工诊断用，不进任何测试车道）：把本轮改的界面各拍一张，亮 / 暗各一套，
// 存 %TEMP%\vela-r25-shots\。全程 mock LLM，不产生真实调用；bridge 地址指到没人听的端口，
// 不碰用户的真实 bridge（与 verify-perm-card.mjs 同一套防误连纪律）。
//
// 拍的十二张：
//   1-normal-card-{light,dark}.png       普通审批卡（参数摘要展开态）
//   2-redline-card-{light,dark}.png      红线卡（triangle-alert 色块 + warn 左边条）
//   3-empty-chips-{light,dark}.png       空会话建议 chips
//   4-conv-list-{light,dark}.png         会话列表（引擎小图标 + 相对时间）
//   5-ball-running-{light,dark}.png      悬浮球任务在跑（绿点呼吸 + 球呼吸）
//   6-ball-awaiting-{light,dark}.png     悬浮球等审批（琥珀脉冲角标；另拍一张胶囊展开态 7-pill-awaiting-*）
//
// 用法：node scripts/diag-r25-shots.mjs
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { convSeedObj } from './lib/conv-store.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const PAGES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pages');
const SHOTS = process.env.VELA_R25_SHOTS || join(tmpdir(), 'vela-r25-shots');
mkdirSync(SHOTS, { recursive: true });
console.log('截图目录：' + SHOTS);

// ---------- mock LLM ----------
const omTags = new Map(); // 手钉的元素序号（id → ref）：快照会把全页 omx-* 抹掉重排，点之前 retag 把序号重钉回目标元素
let srcTab = null; // 样例网页标签（各节连上后赋进来，mock 的 retag 用）
// 快照会把全页 omx-* 抹掉按 DOM 序重排：点手钉序号之前，把那个序号从整页摘下来重钉到目标元素上
const retag = async () => {
  if (!srcTab || !omTags.size) return;
  await srcTab.evaluate(`(() => { for (const [id, ref] of ${JSON.stringify([...omTags])}) { const el = document.getElementById(id); if (!el) continue; for (const old of document.querySelectorAll('[data-om-ref="' + ref + '"]')) old.removeAttribute('data-om-ref'); el.setAttribute('data-om-ref', ref); } return 1; })()`);
};
const mock = await startMockLlm({
  respond: async (req) => { // async：#点编号 要先 retag（mock-llm 对 respond 的返回值有 await）
    const lastUser = req.messages.map((m) => m.role).lastIndexOf('user');
    const mine = req.messages.slice(lastUser + 1).filter((m) => m.role === 'tool').flatMap((m) => m.toolResults);
    const turn = mine.length;
    const last = turn ? String(mine.at(-1).content) : '';
    const user = req.messages[lastUser]?.text || '';
    const call = (id, name, args) => ({ toolCalls: [{ id: `${id}-${turn}`, name, arguments: args }] });
    const byRef = /^#点编号\|(\d+)$/.exec(user); // 先快照（点击要求本轮快照过），再点指定序号；点之前把序号重钉回目标
    if (byRef) {
      if (turn === 0) return call('snap', 'snapshot_interactive', {});
      if (turn === 1) { await retag(); return call('click', 'click_element', { ref: `#${byRef[1]}` }); }
      return { text: `点击结果：${last}` };
    }
    if (user === '#慢答') return { delayMs: 4000, text: '慢慢说：这是一段放慢了的回答，用来拍任务在跑的悬浮球。' };
    return { text: 'mock 默认回答' };
  },
});

// ---------- 本地网页（样例页用测试域名，127.0.0.1 是第 3 类红线不能当普通网站） ----------
const cache = new Map();
const web = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  const file = path === '/goods/detail' ? 'pay.html' : null;
  if (!file) { res.writeHead(404); res.end('not found'); return; }
  try {
    if (!cache.has(file)) cache.set(file, await readFile(join(PAGES, file), 'utf8'));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(cache.get(file).replaceAll('{{PORT}}', String(web.address().port)));
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const PUB = `http://vela.test:${web.address().port}`;

// ---------- 浏览器 ----------
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-r25-shots-'));
const ARGS = ['--no-proxy-server', '--host-resolver-rules=MAP vela.test 127.0.0.1'];
const browser = await launch({ port: 9397, url: 'about:blank', profileDir: PROFILE, args: ARGS });
const WATCHDOG_MS = 8 * 60 * 1000;
const watchdog = setTimeout(() => {
  console.error('看门狗：8 分钟没跑完，强制收场');
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

// 截图：整视口 PNG 落盘。先 bringToFront（headful 后台标签可能拍出旧帧）
async function shot(s, name) {
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  console.log('已存 ' + name);
}
// 亮 / 暗：Emulation.setEmulatedMedia 切 prefers-color-scheme（tokens.css 暗色档随媒体查询生效）。
// 多 target（宿主页 + 页内聊天卡 iframe 是分开的 OOPIF）要各自设；shotTabs = 要 bringToFront 的主标签
const setScheme = (s, scheme) => s.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
async function shotBoth(s, base, { activateId = '', extra = [] } = {}) {
  if (activateId) { await fetch(`${browser.base}/json/activate/${activateId}`).catch(() => {}); await sleep(300); }
  for (const t of [s, ...extra]) await setScheme(t, 'light');
  await sleep(350); await shot(s, `${base}-light.png`);
  for (const t of [s, ...extra]) await setScheme(t, 'dark');
  await sleep(350); await shot(s, `${base}-dark.png`);
  for (const t of [s, ...extra]) await setScheme(t, 'light');
  await sleep(150);
}
// 聊天页会话操作（与 verify-perm-card 同款思路，精简版）
function ui(s) {
  const E = (expr) => s.evaluate(expr);
  return {
    E,
    idle: () => E(`!document.getElementById('om-send').classList.contains('om-streaming')`),
    newConv: async () => {
      await waitFor(async () => U.idle());
      await E(`document.getElementById('om-new').click()`);
      await waitFor(() => E(`document.querySelectorAll('#om-messages .om-msg').length === 0`), { timeout: 8000 });
    },
    setEngine: async (value) => {
      await E(`(() => { const s = document.getElementById('om-engine'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
      await sleep(400);
    },
    start: async (text) => {
      await E(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; document.getElementById('om-send').click(); return 1; })()`);
    },
  };
}

// 会话列表种子：几条不同引擎 / 不同活跃时间的会话（页面打开前写入，开页即见列表）
const now = Date.now();
const item = (id, convId, type, content, at) => ({ id, convId, type, content, createdAt: at, parentId: '' });
const SEED_CONVS = [
  { id: 'conv:r25-a', title: 'Flink 状态后端调研', engine: 'agent', createdAt: now - 26e3, items: [item('msg:r25-a1', 'conv:r25-a', 'question', 'Flink 状态后端选型怎么定？', now - 26e3), item('msg:r25-a2', 'conv:r25-a', 'answer', '从 RocksDB 与 Heap 两者取舍说起…', now - 22e3)] },
  { id: 'conv:r25-b', title: '请假邮件润色', engine: 'llm', createdAt: now - 7 * 60e3, items: [item('msg:r25-b1', 'conv:r25-b', 'question', '帮我润色一封请假邮件', now - 7 * 60e3), item('msg:r25-b2', 'conv:r25-b', 'answer', '当然可以，先给你一版简洁的…', now - 6 * 60e3)] },
  { id: 'conv:r25-c', title: '采集商品列表任务', engine: 'llm-tools', createdAt: now - 3 * 3600e3, items: [item('msg:r25-c1', 'conv:r25-c', 'question', '采集列表页前 20 项', now - 3 * 3600e3), item('msg:r25-c2', 'conv:r25-c', 'answer', '已按配方采集完成：20 行 / 2 页。', now - 2.9 * 3600e3)] },
  { id: 'conv:r25-d', title: '上周的翻译对照', engine: 'llm', createdAt: now - 26 * 3600e3, items: [item('msg:r25-d1', 'conv:r25-d', 'question', '对照两段译文的语气', now - 26 * 3600e3), item('msg:r25-d2', 'conv:r25-d', 'answer', '第一段更书面，第二段更口语…', now - 25.9 * 3600e3)] },
];

try {
  // 种子必须在开任何扩展页之前写好：bridge 地址指到没人听的端口（不碰真实 bridge）
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['card-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm-tools', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    ...convSeedObj(SEED_CONVS),
  });
  sw0.close();

  // 聊天页（wide 变体：侧栏常驻，会话列表直接入镜）
  const chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  const U = ui(chat);
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`));
  await waitFor(async () => U.E(`document.querySelectorAll('.om-conv-item').length >= 4`), { timeout: 8000, interval: 200 });

  // ---- 3. 空会话建议 chips + 4. 会话列表（同屏：新会话后侧栏仍在） ----
  await U.newConv();
  await U.setEngine('llm');
  await sleep(500);
  await chat.evaluate(`document.querySelector('.om-suggest')?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(250);
  await shotBoth(chat, '3-empty-chips', { activateId: chat.targetId });
  // chips 点击即发送的验证（三十六轮起；诊断输出，不作为断言门槛）：点击后用户消息立现、mock LLM 收到请求
  const chipText0 = await chat.evaluate(`(() => { const c = [...document.querySelectorAll('.om-suggest-chip')][0]; const t = c.textContent; c.click(); return t; })()`);
  const nReqChips = mock.requests.length;
  await waitFor(async () => mock.requests.length > nReqChips, { timeout: 8000, interval: 120 }).catch(() => null);
  const qShown = await chat.evaluate(`(() => { const q = [...document.querySelectorAll('.om-msg-question .om-body')].at(-1); return q ? q.textContent : ''; })()`);
  console.log('chips 点击即发送：用户消息 = ' + JSON.stringify(qShown) + '（chip 文案 ' + JSON.stringify(chipText0) + '），mock 收到请求 = ' + (mock.requests.length > nReqChips));
  await waitFor(() => chat.evaluate(`!document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 20000, interval: 150 }).catch(() => null);
  // 会话列表：把侧栏滚到顶（列表从新到旧）
  await chat.evaluate(`document.querySelector('.om-conv-list')?.scrollTo?.(0, 0)`);
  await sleep(250);
  await shotBoth(chat, '4-conv-list', { activateId: chat.targetId });

  // ---- 1. 普通审批卡（参数摘要展开态） + 2. 红线卡 ----
  await U.setEngine('llm-tools');
  await U.newConv();
  // 宿主页标签（启动时的 about:blank）：先去样例页，聊天卡截图里的目标反查也读它
  const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url === 'about:blank');
  const src = await connect(t0.webSocketDebuggerUrl);
  src.targetId = t0.id;
  srcTab = src; // 供 mock 的 retag 用
  await src.send('Page.enable');
  await src.send('Page.navigate', { url: `${PUB}/goods/detail` });
  await waitFor(() => src.evaluate(`location.href === ${JSON.stringify(PUB + '/goods/detail')} && !!document.getElementById('pay')`), { timeout: 10000 });
  await sleep(600);
  // 手工钉 ref（点击工具按 ref 点；与 verify-perm-card 同款）
  await src.evaluate(`(() => { document.getElementById('cart').setAttribute('data-om-ref', 'omx-1'); document.getElementById('pay').setAttribute('data-om-ref', 'omx-2'); return 1; })()`);
  omTags.set('cart', 'omx-1'); // 记进 retag 台账：快照重排后由 retag 重钉（ref 必须 ∈ 快照认领过的号段）
  omTags.set('pay', 'omx-2');

  await U.start('#点编号|1');
  await waitFor(async () => /加入购物车/.test(String(await chat.evaluate(`document.querySelector('.om-perm.om-llm-perm .om-perm-detail')?.textContent || ''`))), { timeout: 20000, interval: 150 });
  await chat.evaluate(`[...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1)?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(300);
  // 展开参数摘要（点 summary；details 原生 toggle，键盘可达）
  const opened = await chat.evaluate(`(() => { const d = [...document.querySelectorAll('.om-perm.om-llm-perm details.om-perm-detail')].at(-1); if (!d) return 'no-details'; d.open = true; return d.open ? 'ok' : 'fail'; })()`);
  console.log('参数摘要展开 = ' + opened);
  await sleep(250);
  await shotBoth(chat, '1-normal-card', { activateId: chat.targetId });
  // 拒绝收场，别让这轮挂着
  await chat.evaluate(`(() => { const b = [...[...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1).querySelectorAll('button')].find((x) => x.textContent === '拒绝'); b?.click(); return 1; })()`);
  await waitFor(async () => U.idle(), { timeout: 15000 });

  await U.start('#点编号|2');
  await waitFor(async () => await chat.evaluate(`!!document.querySelector('.om-perm.om-perm-redline')`), { timeout: 20000, interval: 150 });
  await chat.evaluate(`[...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1)?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(400);
  await shotBoth(chat, '2-redline-card', { activateId: chat.targetId });
  await chat.evaluate(`(() => { const b = [...[...document.querySelectorAll('.om-perm.om-perm-redline')].at(-1).querySelectorAll('button')].find((x) => x.textContent === '拒绝'); b?.click(); return 1; })()`);
  await waitFor(async () => U.idle(), { timeout: 15000 });

  // ---- 5 / 6. 悬浮球任务态（宿主页上的浮窗） ----
  // 经 SW 发 om:open-card 打开绑本页的聊天卡（与 verify-card-collapse-keep 同款管线）
  const swDo = async (expr) => { const s = await browser.sw(); const r = await s.evaluate(expr); s.close(); return r; };
  await swDo(`chrome.tabs.query({}).then((ts) => { const t = ts.find((x) => (x.url || '').startsWith(${JSON.stringify(PUB)})); return chrome.tabs.sendMessage(t.id, { type: 'om:open-card' }); }).then(() => 'ok')`);
  await sleep(1500);
  const cardT = await waitFor(async () => (await browser.targets())
    .find((x) => x.type === 'iframe' && (x.url || '').includes('/src/sidepanel/sidepanel.html')), { timeout: 12000 });
  const card = await connect(cardT.webSocketDebuggerUrl);
  await waitFor(() => card.evaluate(`!!document.getElementById('om-engine')`), { timeout: 12000 });
  await card.evaluate(`(() => { const s = document.getElementById('om-engine'); s.value = 'llm-tools'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
  await sleep(400);
  // 在跑：慢回答发出后球呼吸 + 绿点
  await card.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = '#慢答'; document.getElementById('om-send').click(); return 1; })()`);
  await sleep(1300);
  const runState = await src.evaluate(`(() => { const b = document.getElementById('om-widget-host')?.shadowRoot?.querySelector('.om-ball'); return b ? b.className : 'no-ball'; })()`);
  console.log('running 球类名 = ' + runState);
  await shotBoth(src, '5-ball-running', { activateId: src.targetId, extra: [card] });
  // 等审批：红线卡（pay 按钮）→ 琥珀脉冲 + 球呼吸；顺带展开动作列拍胶囊微展开
  await waitFor(async () => await card.evaluate(`!document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 30000, interval: 200 });
  await card.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = '#点编号|2'; document.getElementById('om-send').click(); return 1; })()`);
  await waitFor(async () => await card.evaluate(`!!document.querySelector('.om-perm.om-perm-redline')`), { timeout: 20000, interval: 150 });
  await sleep(600);
  const awaitState = await src.evaluate(`(() => { const r = document.getElementById('om-widget-host')?.shadowRoot; const b = r?.querySelector('.om-ball'); const bd = r?.querySelector('.om-ball .om-task-badge'); return JSON.stringify({ ball: b?.className || '', badge: bd?.className || '' }); })()`);
  console.log('awaiting 球/角标 = ' + awaitState);
  await shotBoth(src, '6-ball-awaiting', { activateId: src.targetId, extra: [card] });
  // 胶囊展开态：卡开着时 host mouseenter 被 stackPinned 提前 return（既有行为），改点球展开；
  // task-await 的 padding 微展开在胶囊形态下可见
  await src.evaluate(`(() => { const r = document.getElementById('om-widget-host').shadowRoot; r.querySelector('.om-ball').click(); return 1; })()`);
  await sleep(700);
  await shotBoth(src, '7-pill-awaiting', { activateId: src.targetId, extra: [card] });

  console.log('\n全部截图完成：' + SHOTS);
} finally {
  clearTimeout(watchdog);
  try { await browser.close(); } catch { /* 已关 */ }
  try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); } catch { /* 句柄未释放时忽略 */ }
  await new Promise((r) => web.close(r));
}
