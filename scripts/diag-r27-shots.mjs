// 二十七轮走查截图（人工诊断用，不进任何测试车道）：计划预览卡 / 时间线 / 回滚按钮与
// 确认条 / 还原后系统提示行，亮暗两档各拍关键张，存 %TEMP%\vela-r27-shots\。
// 同时是旧桥兼容的真测（§5 要求 mock unknown-op）：老桥 prompt 响应不带 rollbackable
// → 按钮不渲染；session.rollback 回 bad-op / no-snapshot → toast 说明 + 按钮降级隐藏；
// turn-busy → toast 但按钮保留，恢复后可再点。
//
// 全程 mock bridge（独立动态端口，绝不碰 39217 母桥），不产生真实调用；事件流手工喂
// 归一化词汇（plan / tool_call 带 ts / tool_call_update / turn_end）。
//
// 拍的七张（文件名统一 diag-r27- 前缀）：
//   diag-r27-1-plan-light.png        计划预览卡亮色（混合状态行：完成 / 进行中 accent / 待办）
//   diag-r27-2-plan-dark.png         计划预览卡暗色
//   diag-r27-3-timeline-open.png     步骤区「时间线」折叠块展开（时刻 + 图标 + 标题 + 耗时）
//   diag-r27-4-rollback-row.png      「回滚本轮改动」次要按钮
//   diag-r27-5-rollback-confirm.png  行内确认条（说明文案 + 确认回滚 / 取消）
//   diag-r27-6-restored-note.png     回滚成功后的系统提示行（带还原计数）
//   diag-r27-7-oldbridge-toast.png   旧桥 bad-op 的降级 toast（版本太旧文案）
//
// 用法：node scripts/diag-r27-shots.mjs
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { launch, sleep, waitFor } from './lib/cdp.mjs';

const SHOTS = process.env.VELA_R27_SHOTS || join(tmpdir(), 'vela-r27-shots');
mkdirSync(SHOTS, { recursive: true });
console.log('截图目录：' + SHOTS);

const require = createRequire(import.meta.url);
const { WebSocketServer } = require(join(dirname(dirname(fileURLToPath(import.meta.url))), 'bridge', 'node_modules', 'ws'));

// ---------- mock bridge：动态端口，事件流手工喂 ----------
let seqBySession = new Map(); // sessionId -> 已发 seq
let sessionN = 0;
let rollbackableFlag = true; // 本轮 prompt 响应带不带 rollbackable（旧桥 = false）
let rollbackOutcome = 'ok'; // session.rollback 的收场：ok / bad-op / no-snapshot / turn-busy
let promptCount = 0;
const PLAN = [
  { content: '梳理页面结构，定位文案与交互问题', status: 'completed' },
  { content: '修改头部导航样式', status: 'in_progress', activeForm: '正在修改头部导航样式' },
  { content: '补充滚动加载的边界处理', status: 'pending' },
  { content: '回归验证亮暗两档渲染', status: 'pending' },
];
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (ws, sessionId, event) => {
  const seq = (seqBySession.get(sessionId) || 0) + 1;
  seqBySession.set(sessionId, seq);
  ws.send(JSON.stringify({ type: 'event', sessionId, seq, event }));
};
const feedTurn = async (ws, sessionId) => {
  emit(ws, sessionId, { kind: 'session_info', agentSessionId: `ag-mock-${++promptCount}` });
  await sleepMs(200);
  emit(ws, sessionId, { kind: 'thought_chunk', text: '用户要一个可预览的计划：先列计划，再按步骤执行。' });
  await sleepMs(150);
  emit(ws, sessionId, { kind: 'tool_call', id: 'w1', title: 'TodoWrite', ts: Date.now() });
  emit(ws, sessionId, { kind: 'plan', entries: PLAN });
  await sleepMs(300);
  emit(ws, sessionId, { kind: 'tool_call_update', id: 'w1', status: 'completed', result: '4 项计划已记录', durationMs: 350 });
  await sleepMs(200);
  emit(ws, sessionId, { kind: 'tool_call', id: 'b1', title: 'Bash: npm run build', ts: Date.now() });
  emit(ws, sessionId, { kind: 'message_chunk', text: '计划已列好，先跑一次构建验证环境。' });
  await sleepMs(400);
  emit(ws, sessionId, { kind: 'tool_call_update', id: 'b1', status: 'completed', result: 'built in 3.2s', durationMs: 1200 });
  await sleepMs(200);
  emit(ws, sessionId, { kind: 'message_chunk', text: '构建通过。计划里剩两步，等确认后继续。' });
  emit(ws, sessionId, { kind: 'turn_end', stopReason: 'end' });
};
const wss = new WebSocketServer({ port: 0 });
await new Promise((r) => wss.on('listening', r));
const BRIDGE_PORT = wss.address().port;
console.log(`mock bridge 端口 ${BRIDGE_PORT}`);
wss.on('connection', (ws) => {
  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    const reply = (result) => ws.send(JSON.stringify({ id: m.id, ok: true, result }));
    const refuse = (code, message) => ws.send(JSON.stringify({ id: m.id, ok: false, error: { code, message } }));
    switch (m.op) {
      case 'hello':
        reply({ v: 2, token: 'mock-token' });
        break;
      case 'agents.list':
        reply({ agents: [{ id: 'claude-code', name: 'Claude Code', authed: true, version: 'mock', defaultModel: '', loginCommand: ['claude', 'login'] }] });
        break;
      case 'models.list':
        reply({ models: [] });
        break;
      case 'session.new':
      case 'session.resume': // 客户端二轮走 resume（conv.agentSessionId 来自 session_info）——真实桥有此 op，mock 不给会拿到 undefined sessionId、回滚锚点挂不上
        reply({ sessionId: `s-mock-${++sessionN}`, cwd: 'C:\\tmp', workspacePath: '' });
        break;
      case 'session.prompt': {
        const sid = String(m.params?.sessionId || '');
        reply(rollbackableFlag ? { accepted: true, rollbackable: true } : { accepted: true });
        await feedTurn(ws, sid);
        break;
      }
      case 'session.rollback':
        if (rollbackOutcome === 'bad-op') refuse('bad-op', '未知操作: session.rollback');
        else if (rollbackOutcome === 'no-snapshot') refuse('no-snapshot', '没有可回滚的快照');
        else if (rollbackOutcome === 'turn-busy') refuse('turn-busy', '上一轮还没结束，等它收场再回滚');
        else reply({ ok: true, added: 2, restored: 1 });
        break;
      default:
        reply({});
    }
  });
});

// ---------- 浏览器 ----------
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-r27-shots-'));
const browser = await launch({ port: 9402, url: 'about:blank', profileDir: PROFILE });
const watchdog = setTimeout(() => {
  console.error('看门狗：8 分钟没跑完，强制收场');
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, 8 * 60 * 1000);
watchdog.unref?.();

const setScheme = (s, scheme) => s.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
const setMetrics = (s) => s.send('Emulation.setDeviceMetricsOverride', { width: 980, height: 820, deviceScaleFactor: 1, mobile: false });
async function shot(s, name) {
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  console.log('已存 ' + name);
}
async function scrollLast(s, selector) {
  await s.evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].at(-1); el?.scrollIntoView({ block: 'center', behavior: 'instant' }); return !!el; })()`);
  await sleep(250);
}

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed = 1;
};

try {
  // 种子在开扩展页之前落：无供应商（引擎落 agent）+ mock bridge 地址
  const sw0 = await browser.sw();
  await sw0.evaluate(`(async () => {
    await chrome.storage.local.set({
      llmSettings: {
        providers: [],
        activeProviderId: '',
        agentBridge: { url: 'ws://127.0.0.1:${BRIDGE_PORT}', token: 'mock-token', defaultAgentId: 'claude-code', baseDir: '', permissionMode: 'default', model: '' },
      },
      conversations: [],
    });
    return 'ok';
  })()`);
  sw0.close();

  const chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1500 });
  await waitFor(() => chat.evaluate(`!!document.getElementById('om-engine')`), { timeout: 12000 });
  await setMetrics(chat);
  await chat.evaluate(`(() => { const s = document.getElementById('om-engine'); s.value = 'agent'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
  await sleep(400);

  // agent 轮发送按钮不加 om-streaming（保持「发送」，停止走独立 #om-stop）——
  // 只看 class 会把「轮还在跑」当空闲：空闲 = send 无 class 且停止钮已隐藏
  const idle = () => chat.evaluate(`!document.getElementById('om-send').classList.contains('om-streaming') && (document.getElementById('om-stop')?.hidden ?? true)`);
  const send = async (text) => {
    await waitFor(async () => idle(), { timeout: 10000 });
    await chat.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; document.getElementById('om-send').click(); return 1; })()`);
  };
  const newConv = async () => {
    await waitFor(async () => idle(), { timeout: 10000 });
    await chat.evaluate(`document.getElementById('om-new').click()`);
    await sleep(600);
  };
  const toastText = () => chat.evaluate(`document.getElementById('om-toast')?.textContent || ''`);
  const toastShown = () => chat.evaluate(`document.getElementById('om-toast')?.classList.contains('om-toast--show') || false`);
  const waitToast = async (frag) => {
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if ((await toastShown()) && (await toastText()).includes(frag)) return true;
    }
    return false;
  };
  const rollbackRowCount = () => chat.evaluate(`document.querySelectorAll('.om-rollback-row').length`);
  // 打开行内确认条并点「确认回滚」。轮收尾后 200ms 防抖的存储同步会再 renderMessages 一次，
  // 点行按钮与找「确认回滚」之间可能撞上重渲染（确认条被抹掉 / 点到已摘除的旧节点）——
  // 循环重试：确认条不在就再点行按钮（选择器带 .om-rollback-row + 行按钮文案，避开确认钮同名类），在就点确认
  const clickConfirm = async () => {
    for (let i = 0; i < 24; i++) {
      const ok = await chat.evaluate(`(() => {
        const confirm = [...document.querySelectorAll('.om-rollback-btn')].find((x) => x.textContent === '确认回滚');
        if (confirm) { confirm.click(); return true; }
        const rowBtn = [...document.querySelectorAll('.om-rollback-row .om-rollback-btn')].find((x) => x.textContent === '回滚本轮改动');
        if (rowBtn) rowBtn.click();
        return false;
      })()`);
      if (ok) return true;
      await sleep(150);
    }
    return false;
  };

  // ---- 轮 1：计划卡 + 时间线 + 回滚链路（rollbackable） ----
  await send('帮我梳理这个页面的问题并修一下');
  await waitFor(() => chat.evaluate(`!!document.querySelector('.om-plan-card')`), { timeout: 15000, interval: 150 });
  // 回滚行只由轮收尾的最终 renderMessages 画出来：等它 = 等最终渲染落定，避免断言撞上流式中间态
  await waitFor(async () => (await rollbackRowCount()) === 1, { timeout: 20000, interval: 150 });
  await waitFor(async () => idle(), { timeout: 10000, interval: 150 });
  const planRows = await chat.evaluate(`document.querySelectorAll('.om-plan-card .om-plan-row').length`);
  check('计划卡渲染 4 行计划', planRows === 4, `rows=${planRows}`);
  const planText = await chat.evaluate(`document.querySelector('.om-plan-card')?.textContent || ''`);
  check('计划卡含进行中条目与计数', planText.includes('正在修改头部导航样式') && planText.includes('计划 · 1/4'), planText.slice(0, 80));
  const timelineRows = await chat.evaluate(`document.querySelectorAll('.om-timeline .om-timeline-row').length`);
  check('时间线折叠块渲染且默认收起', (await chat.evaluate(`[...document.querySelectorAll('.om-timeline')].at(-1)?.open === false`)) && timelineRows === 2, `rows=${timelineRows}`);

  // 1 / 2. 计划卡亮暗
  await scrollLast(chat, '.om-plan-card');
  await shot(chat, 'diag-r27-1-plan-light.png');
  await setScheme(chat, 'dark');
  await sleep(400);
  await shot(chat, 'diag-r27-2-plan-dark.png');
  await setScheme(chat, 'light');
  await sleep(200);

  // 3. 时间线展开（时刻 / 图标 / 标题 / 耗时）
  await chat.evaluate(`(() => { const d = [...document.querySelectorAll('.om-timeline')].at(-1); d.open = true; d.scrollIntoView({ block: 'center', behavior: 'instant' }); return 1; })()`);
  await sleep(250);
  const tlText = await chat.evaluate(`[...document.querySelectorAll('.om-timeline')].at(-1)?.textContent || ''`);
  check('时间线行含时刻（HH:MM:SS）', /\d{1,2}:\d{2}:\d{2}/.test(tlText), tlText.slice(0, 120));
  await shot(chat, 'diag-r27-3-timeline-open.png');

  // 4 / 5. 回滚按钮 → 行内确认条
  check('回滚按钮渲染在最新可回滚轮上', (await rollbackRowCount()) === 1);
  await scrollLast(chat, '.om-rollback-row');
  await shot(chat, 'diag-r27-4-rollback-row.png');
  await chat.evaluate(`(() => { document.querySelector('.om-rollback-btn').click(); return 1; })()`);
  await sleep(250);
  const confirmText = await chat.evaluate(`document.querySelector('.om-rollback-tip')?.textContent || ''`);
  check('确认条写明不可回滚的边界', confirmText.includes('项目目录与网页操作的改动不可回滚'), confirmText.slice(0, 60));
  await shot(chat, 'diag-r27-5-rollback-confirm.png');

  // 6. 确认回滚 → 系统提示行带计数
  rollbackOutcome = 'ok';
  await chat.evaluate(`(() => { const b = [...document.querySelectorAll('.om-rollback-btn')].find((x) => x.textContent === '确认回滚'); b.click(); return 1; })()`);
  await waitFor(() => chat.evaluate(`!!document.querySelector('.om-rollback-note')`), { timeout: 10000 });
  const noteText = await chat.evaluate(`document.querySelector('.om-rollback-note')?.textContent || ''`);
  check('提示行带还原计数', noteText.includes('删除新增 2 项、还原 1 项'), noteText.slice(0, 60));
  check('回滚成功后按钮消失', (await rollbackRowCount()) === 0);
  await scrollLast(chat, '.om-rollback-note');
  await shot(chat, 'diag-r27-6-restored-note.png');

  // ---- 旧桥兼容真测 ----
  // a) 旧桥 prompt 响应不带 rollbackable：按钮不渲染
  await newConv();
  rollbackableFlag = false;
  await send('旧桥上发一轮（无 rollbackable）');
  await waitFor(async () => idle(), { timeout: 20000, interval: 150 });
  await sleep(900); // 等轮收尾的最终 renderMessages 落定再断言
  check('旧桥（响应无 rollbackable）不渲染回滚按钮', (await rollbackRowCount()) === 0);

  // b) 新桥 + rollback 回 bad-op：toast 版本太旧（拍 toast）+ 按钮降级隐藏
  await newConv();
  rollbackableFlag = true;
  rollbackOutcome = 'bad-op';
  await send('bad-op 收场的一轮');
  const gotRow = await waitFor(async () => (await rollbackRowCount()) === 1, { timeout: 20000, interval: 150 });
  if (!(await clickConfirm())) check('旧桥 bad-op：回滚确认条没点成（前置失败）', false);
  check('旧桥 bad-op → toast 版本太旧', await waitToast('版本太旧'), (await toastText()).slice(0, 40));
  await shot(chat, 'diag-r27-7-oldbridge-toast.png'); // toast 三秒内：先拍再断言隐藏
  await waitFor(async () => (await rollbackRowCount()) === 0, { timeout: 6000 });
  check('bad-op 后按钮降级隐藏', (await rollbackRowCount()) === 0);

  // b2) 同会话第二轮（resume 路径）：锚点照常挂、按钮照常画——第二轮走 session.resume，
  // bridge 会话 id 换新，锚点必须记新 id（mock 已补 session.resume op）
  await send('同会话第二轮（resume）');
  await waitFor(async () => (await rollbackRowCount()) === 1, { timeout: 20000, interval: 150 });
  check('resume 轮（同会话第二轮）同样渲染回滚按钮', (await rollbackRowCount()) === 1);

  // c) no-snapshot：同样降级隐藏
  await newConv();
  rollbackOutcome = 'no-snapshot';
  await send('no-snapshot 收场的一轮');
  await waitFor(async () => (await rollbackRowCount()) === 1, { timeout: 20000, interval: 150 });
  await clickConfirm();
  check('no-snapshot → toast 提示', await waitToast('没有可回滚的快照'), (await toastText()).slice(0, 40));
  await waitFor(async () => (await rollbackRowCount()) === 0, { timeout: 6000 });
  check('no-snapshot 后按钮降级隐藏', (await rollbackRowCount()) === 0);

  // d) turn-busy：toast 但按钮保留；恢复（mock 直接切 ok）后重新点行按钮可成功
  await newConv();
  rollbackOutcome = 'turn-busy';
  await send('busy 收场的一轮');
  await waitFor(async () => (await rollbackRowCount()) === 1, { timeout: 20000, interval: 150 });
  await clickConfirm();
  check('turn-busy → toast 提示', await waitToast('上一轮还没结束'), (await toastText()).slice(0, 40));
  await waitFor(async () => (await rollbackRowCount()) === 1, { timeout: 6000 }); // 失败后 renderMessages：按钮以普通形态回来
  rollbackOutcome = 'ok';
  await clickConfirm();
  await waitFor(() => chat.evaluate(`!!document.querySelector('.om-rollback-note')`), { timeout: 10000 });
  check('busy 恢复后再点回滚成功', (await rollbackRowCount()) === 0);

  console.log('\n全部截图完成：' + SHOTS);
} catch (e) {
  console.error('FAIL 异常', e.message);
  failed = 1;
} finally {
  clearTimeout(watchdog);
  try { await browser.close(); } catch { /* 已关 */ }
  await new Promise((r) => {
    for (const c of wss.clients) c.terminate();
    wss.close(r);
    setTimeout(r, 1500);
  });
  try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); } catch { /* 句柄未释放时忽略 */ }
  process.exit(failed);
}
