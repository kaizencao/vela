// 二十六轮暗色 360px 走查截图（人工诊断用，不进任何测试车道）：本轮旧紫收编后的次要面
// （options / chat 空态与审批卡 / 浮窗任务态 / sel-panel / media 面板）按 360×740 窄视口
// 各拍一张，暗色为主、options 与 sel-panel 加拍亮色对照，存 %TEMP%\vela-r26-shots\。
// 全程 mock LLM，不产生真实调用；bridge 地址指到没人听的端口，不碰用户的真实 bridge
// （与 diag-r25-shots.mjs 同一套防误连纪律）。
//
// 拍的九张（场景编号对齐 r26 规格矩阵，文件名统一 diag-r26- 前缀）：
//   diag-r26-1-options-light/-dark.png   设置页亮 / 暗（收编守卫钉住的 options 三件）
//   diag-r26-3-chat-empty-dark.png       chat 空会话暗色（建议 chips + label 对比度修补观感）
//   diag-r26-4-chat-perm-card-dark.png   chat 审批卡暗色
//   diag-r26-5-pill-awaiting-dark.png    浮窗胶囊等审批暗色（task-await 微展开 + 琥珀角标）
//   diag-r26-6-ball-running-dark.png     浮窗球任务在跑暗色（绿点呼吸 + 球呼吸）
//   diag-r26-7-sel-panel-light/-dark.png 划词面板亮 / 暗（A 档 tokens 化第一页）
//   diag-r26-8-media-dark.png            网页媒体面板暗色（A 档暗色成立性取证）
//
// 用法：node scripts/diag-r26-shots.mjs
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const PAGES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pages');
const SHOTS = process.env.VELA_R26_SHOTS || join(tmpdir(), 'vela-r26-shots');
mkdirSync(SHOTS, { recursive: true });
console.log('截图目录：' + SHOTS);

const W = 360, H = 740; // 窄视口走查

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
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-r26-shots-'));
const ARGS = ['--no-proxy-server', '--host-resolver-rules=MAP vela.test 127.0.0.1'];
const browser = await launch({ port: 9398, url: 'about:blank', profileDir: PROFILE, args: ARGS });
const WATCHDOG_MS = 8 * 60 * 1000;
const watchdog = setTimeout(() => {
  console.error('看门狗：8 分钟没跑完，强制收场');
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

const setScheme = (s, scheme) => s.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
// 360×740 窄视口走查：每个要截图的 target 各自设（OOPIF 卡片是独立会话）
const setMetrics = (s) => s.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
async function shot(s, name) {
  await s.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }).catch(() => {});
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  // 横向溢出诊断（人工走查辅助，不作断言）：scrollWidth 超出视口即提示
  const over = await s.evaluate(`document.documentElement.scrollWidth - document.documentElement.clientWidth`).catch(() => '?');
  console.log(`已存 ${name}${typeof over === 'number' && over > 0 ? `  ⚠ 横向溢出 ${over}px` : ''}`);
}
async function shotDark(s, name, { activateId = '', extra = [] } = {}) {
  if (activateId) { await fetch(`${browser.base}/json/activate/${activateId}`).catch(() => {}); await sleep(300); }
  for (const t of [s, ...extra]) { await setScheme(t, 'dark'); await setMetrics(t); }
  await sleep(400);
  await shot(s, name);
  for (const t of [s, ...extra]) await setScheme(t, 'light');
  await sleep(150);
}
async function shotBoth(s, base, { activateId = '', extra = [] } = {}) {
  if (activateId) { await fetch(`${browser.base}/json/activate/${activateId}`).catch(() => {}); await sleep(300); }
  for (const t of [s, ...extra]) { await setScheme(t, 'light'); await setMetrics(t); }
  await sleep(400);
  await shot(s, `${base}-light.png`);
  for (const t of [s, ...extra]) await setScheme(t, 'dark');
  await sleep(400);
  await shot(s, `${base}-dark.png`);
  for (const t of [s, ...extra]) await setScheme(t, 'light');
  await sleep(150);
}

// 面板会话操作（panel 变体，与 r25 卡片内同款）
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
  });
  sw0.close();

  // ---- 1 / 2. 设置页亮暗（360px 窄视口走查） ----
  const opt = await browser.openTab(`chrome-extension://${browser.extId}/src/options/options.html`, { wait: 1200 });
  await waitFor(() => opt.evaluate(`!!document.getElementById('om-llm-section')`), { timeout: 10000 });
  await opt.evaluate(`document.querySelector('#om-llm-card')?.scrollIntoView({ block: 'start', behavior: 'instant' })`);
  await sleep(250);
  await shotBoth(opt, 'diag-r26-1-options', { activateId: opt.targetId });

  // ---- 面板标签（场景 3 / 4 用）：360px 是 panel 变体的原生宽度 ----
  const chat = await browser.openTab(`chrome-extension://${browser.extId}/src/sidepanel/sidepanel.html`, { wait: 1500 });
  const U = ui(chat);
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`));
  await U.newConv();
  await U.setEngine('llm');
  await sleep(500);
  await chat.evaluate(`document.querySelector('.om-suggest')?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(250);

  // ---- 3. chat 空会话暗色（建议 chips + label 修补后观感） ----
  await shotDark(chat, 'diag-r26-3-chat-empty-dark.png', { activateId: chat.targetId });
  const chips = await chat.evaluate(`document.querySelectorAll('.om-suggest-chip').length`);
  console.log('建议 chips 数量 = ' + chips);

  // ---- 4. chat 审批卡暗色 ----
  // 宿主页标签（启动时的 about:blank）：先去样例页，点击工具的目标反查读它
  const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url === 'about:blank');
  const src = await connect(t0.webSocketDebuggerUrl);
  src.targetId = t0.id;
  srcTab = src; // 供 mock 的 retag 用
  await src.send('Page.enable');
  await src.send('Page.navigate', { url: `${PUB}/goods/detail` });
  await waitFor(() => src.evaluate(`location.href === ${JSON.stringify(PUB + '/goods/detail')} && !!document.getElementById('pay')`), { timeout: 10000 });
  await sleep(600);
  // 手工钉 ref（点击工具按 ref 点；与 diag-r25 同款）
  await src.evaluate(`(() => { document.getElementById('cart').setAttribute('data-om-ref', 'omx-1'); document.getElementById('pay').setAttribute('data-om-ref', 'omx-2'); return 1; })()`);
  omTags.set('cart', 'omx-1'); // 记进 retag 台账：快照重排后由 retag 重钉（ref 必须 ∈ 快照认领过的号段）
  omTags.set('pay', 'omx-2');

  await U.setEngine('llm-tools');
  await U.start('#点编号|1');
  await waitFor(async () => /加入购物车/.test(String(await chat.evaluate(`document.querySelector('.om-perm.om-llm-perm .om-perm-detail')?.textContent || ''`))), { timeout: 20000, interval: 150 });
  await chat.evaluate(`[...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1)?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(300);
  await shotDark(chat, 'diag-r26-4-chat-perm-card-dark.png', { activateId: chat.targetId });
  // 拒绝收场，别让这轮挂着
  await chat.evaluate(`(() => { const b = [...[...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1).querySelectorAll('button')].find((x) => x.textContent === '拒绝'); b?.click(); return 1; })()`);
  await waitFor(async () => U.idle(), { timeout: 15000 });

  // ---- 6 / 5. 浮窗任务态（宿主页上的浮窗）：先拍在跑的球，再拍等审批的胶囊 ----
  // 经 SW 发 om:open-card 打开绑本页的聊天卡（与 diag-r25 同款管线）
  const swDo = async (expr) => { const s = await browser.sw(); const r = await s.evaluate(expr); s.close(); return r; };
  await swDo(`chrome.tabs.query({}).then((ts) => { const t = ts.find((x) => (x.url || '').startsWith(${JSON.stringify(PUB)})); return chrome.tabs.sendMessage(t.id, { type: 'om:open-card' }); }).then(() => 'ok')`);
  await sleep(1500);
  const cardT = await waitFor(async () => (await browser.targets())
    .find((x) => x.type === 'iframe' && (x.url || '').includes('/src/sidepanel/sidepanel.html')), { timeout: 12000 });
  const card = await connect(cardT.webSocketDebuggerUrl);
  await waitFor(() => card.evaluate(`!!document.getElementById('om-engine')`), { timeout: 12000 });
  await card.evaluate(`(() => { const s = document.getElementById('om-engine'); s.value = 'llm-tools'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
  await sleep(400);
  // 在跑：慢回答发出后球呼吸 + 绿点（场景 6）
  await card.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = '#慢答'; document.getElementById('om-send').click(); return 1; })()`);
  await sleep(1300);
  const runState = await src.evaluate(`(() => { const b = document.getElementById('om-widget-host')?.shadowRoot?.querySelector('.om-ball'); return b ? b.className : 'no-ball'; })()`);
  console.log('running 球类名 = ' + runState);
  await shotDark(src, 'diag-r26-6-ball-running-dark.png', { activateId: src.targetId, extra: [card] });
  // 等审批：红线卡（pay 按钮）→ 琥珀脉冲；点球展开动作列拍胶囊微展开（场景 5）
  await waitFor(async () => await card.evaluate(`!document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 30000, interval: 200 });
  await card.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = '#点编号|2'; document.getElementById('om-send').click(); return 1; })()`);
  await waitFor(async () => await card.evaluate(`!!document.querySelector('.om-perm.om-perm-redline')`), { timeout: 20000, interval: 150 });
  await sleep(600);
  const awaitState = await src.evaluate(`(() => { const r = document.getElementById('om-widget-host')?.shadowRoot; const b = r?.querySelector('.om-ball'); const bd = r?.querySelector('.om-ball .om-task-badge'); return JSON.stringify({ ball: b?.className || '', badge: bd?.className || '' }); })()`);
  console.log('awaiting 球/角标 = ' + awaitState);
  await src.evaluate(`(() => { const r = document.getElementById('om-widget-host').shadowRoot; r.querySelector('.om-ball').click(); return 1; })()`);
  await sleep(700);
  await shotDark(src, 'diag-r26-5-pill-awaiting-dark.png', { activateId: src.targetId, extra: [card] });
  // 拒绝收场
  await card.evaluate(`(() => { const b = [...[...document.querySelectorAll('.om-perm.om-perm-redline')].at(-1).querySelectorAll('button')].find((x) => x.textContent === '拒绝'); b?.click(); return 1; })()`);
  await waitFor(async () => card.evaluate(`!document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 15000 });

  // ---- 7. 划词面板亮 / 暗（A 档 tokens 化第一页） ----
  const sel = await browser.openTab(`chrome-extension://${browser.extId}/src/page/sel-panel.html`, { wait: 1200 });
  await sel.evaluate(`(() => { const b = document.querySelector('.om-body'); if (b) b.innerHTML = '<p>这是划词面板的示例回答文本，用来走查 360px 窄视口下的排版与配色。</p><p>第二段含 <code>行内代码</code> 与 <a href="#">链接样式</a>。</p>'; return 1; })()`);
  await sleep(250);
  await shotBoth(sel, 'diag-r26-7-sel-panel', { activateId: sel.targetId });

  // ---- 8. 网页媒体面板暗色（A 档暗色成立性取证） ----
  const media = await browser.openTab(`chrome-extension://${browser.extId}/src/media/panel.html`, { wait: 1200 });
  await sleep(400);
  await shotDark(media, 'diag-r26-8-media-dark.png', { activateId: media.targetId });

  console.log('\n全部截图完成：' + SHOTS);
} finally {
  clearTimeout(watchdog);
  try { await browser.close(); } catch { /* 已关 */ }
  try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); } catch { /* 句柄未释放时忽略 */ }
  await new Promise((r) => web.close(r));
  try { mock.close(); } catch { /* mock 收场 */ }
}
