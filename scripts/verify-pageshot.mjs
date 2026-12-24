// e2e：agent 读页自动降级链（r35 链路 / r39 判据）——扩展侧全真（client.js page.shot 分支 /
// SW 截图 / 扩展页压缩），桥用 mock（与真桥同一套帧）。触发判定本身在桥侧，由
// bridge/pageshot.test.js + scripts/test-page-quality-unit.mjs 钉死；本脚本钉扩展侧执行链
// 与三态表现（mock 桥按规格同款质量规则判定，r39 起 stats 在场走质量判断）：
//   hello caps 带 pageShotV1（真实扩展端上报）
//   正常页（正文 ≥1200、无链接堆积 / iframe / canvas）：零 page.shot 帧，读页流程与 r33 一致
//   阈值页（正文 <200 且带 canvas，mock 桥按规格同款规则判定）：恰一帧 page.shot（tabId 钉住），
//     扩展回执 result.data 是裸 base64 JPEG（无 data: 前缀、SOI 头、≤2MB、宽 ≤1280）
//   旧桥人格（忽略 caps / stats、不发 page.shot）：零 page.shot 帧，工具结果纯文本注明
//   page.shot 直探：tab 切走 → ok:false code:tab-inactive；tabId 不存在 → ok:false code:tab-gone
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { findChrome, killTree } from './lib/chrome.mjs';

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CHROME = findChrome();
const DEBUG_PORT = 9352;
const BRIDGE_PORT = 39422;
const SHOTS = join(tmpdir(), 'vela-r35-shots');
mkdirSync(SHOTS, { recursive: true });

const require = createRequire(import.meta.url);
const { WebSocketServer } = require(join(EXT_ROOT, 'bridge', 'node_modules', 'ws'));

// ---- 测试页：短正文页（触发阈值）与正常文章页（零触发）----
const SHORT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>画布占位页</title></head>
<body><h1>短正文页</h1><p id="anchor">占位</p><canvas id="c" width="200" height="80"></canvas>
<script>document.getElementById('c').getContext('2d').fillText('canvas-only', 10, 40);</script>
</body></html>`;
const LONG_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>正常文章页</title></head>
<body><h1>正常文章页</h1><p id="anchor">${'正常文章页正文一段。'.repeat(140)}</p></body></html>`;
const httpd = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(String(req.url || '').includes('short') ? SHORT_HTML : LONG_HTML);
});
const pagePort = await new Promise((r) => httpd.listen(0, '127.0.0.1', () => r(httpd.address().port)));
const SHORT_URL = `http://vela.test:${pagePort}/short.html`;
const LONG_URL = `http://vela.test:${pagePort}/long.html`;

// ---- mock bridge：两种人格。new=按规格同款阈值规则发 page.shot；old=旧桥（不发）----
const rec = { hellos: [], responds: [], extRequests: [], extReplies: [], shotFrames: [], prompts: 0 };
let persona = 'new'; // 'new' | 'old'
let onRespond = null;
let extSeq = 0;
const extPending = new Map();
const wss = new WebSocketServer({ port: BRIDGE_PORT });
wss.on('connection', (ws) => {
  const emit = (event) => ws.send(JSON.stringify({ type: 'event', sessionId: 'ms1', seq: ++extSeq, event }));
  const askExt = (op, params) => new Promise((resolve, reject) => {
    const id = `q${++extSeq}`;
    extPending.set(id, { resolve, reject });
    rec.extRequests.push({ id, op, params });
    if (op === 'page.shot') rec.shotFrames.push({ id, params });
    ws.send(JSON.stringify({ type: 'request', id, op, params }));
    setTimeout(() => { if (extPending.has(id)) { extPending.delete(id); reject(new Error(`扩展没有回应 ${op}`)); } }, 15000);
  });
  ws.on('message', async (raw) => {
    const m = JSON.parse(raw.toString());
    const reply = (result) => ws.send(JSON.stringify({ id: m.id, ok: true, result }));
    if (!m.op && m.id && extPending.has(m.id)) {
      const p = extPending.get(m.id);
      extPending.delete(m.id);
      rec.extReplies.push({ id: m.id, ok: m.ok, result: m.result, error: m.error });
      if (m.ok) p.resolve(m.result ?? {});
      else p.reject(Object.assign(new Error(m.error?.message || '扩展错误'), { code: m.error?.code }));
      return;
    }
    switch (m.op) {
      case 'hello':
        rec.hellos.push(m.params ?? {});
        reply({ v: 2, token: 'mock-token' });
        break;
      case 'agents.list':
        reply({ agents: [{ id: 'claude-code', name: 'Claude Code', authed: true, version: 'mock', defaultModel: 'claude-def' }] });
        break;
      case 'session.new':
        reply({ sessionId: 'ms1' });
        break;
      case 'session.resume':
        reply({ sessionId: 'ms1', cwd: '', workspacePath: '' });
        break;
      case 'session.prompt':
        rec.prompts += 1;
        reply({ accepted: true });
        runTurn(emit, askExt);
        break;
      case 'permission.respond':
        rec.responds.push(m.params ?? {});
        reply({ ok: true });
        if (onRespond) { const f = onRespond; onRespond = null; f(m.params?.outcome); }
        break;
      case 'session.cancel':
        reply({ ok: true });
        break;
      default:
        reply({});
    }
  });
});

// 一轮读页 turn：meta → 确认 → full →（new 人格且正文过少且未截断）page.shot 兜底。
// 阈值规则与 bridge/agents/page-tool.js 同款（trim 后 <200 且 truncated=false）
async function runTurn(emit, askExt) {
  try {
    emit({ kind: 'session_info', agentSessionId: 'mock-as-1' });
    emit({ kind: 'tool_call', id: 'tu1', title: 'read_current_page', ts: Date.now(), parentId: '' });
    const meta = await askExt('page.read', { mode: 'meta' });
    const outcome = await new Promise((resolve) => {
      emit({ kind: 'permission_request', requestId: 'p1', title: 'read_current_page', detail: String(meta?.url || '') });
      onRespond = resolve;
      setTimeout(() => resolve('timeout'), 30000);
    });
    if (outcome !== 'allow') {
      emit({ kind: 'tool_call_update', id: 'tu1', status: 'failed', result: '用户在 Vela 中拒绝了读取当前页面。' });
      emit({ kind: 'turn_end', stopReason: 'end' });
      return;
    }
    const full = await askExt('page.read', { mode: 'full', tabId: meta?.tabId });
    const text = String(full?.text || '');
    // 兜底规则与 bridge/agents/page-tool.js pageNeedsShot 同款（r39 质量判断）：
    // 截断永不触发；stats 在场按质量算（<200 底线 / <1200 弱正文 / 目录式链接页
    // linkRatio>0.65 且 <3000 / iframe·canvas 线索）；stats 缺失（旧扩展 / 探针失败）
    // 退回 r35 现状「trim 后 <200 且未截断」判断
    const stats = full?.stats && typeof full.stats === 'object' ? full.stats : null;
    const truncated = full?.truncated === true;
    const qualityShort = stats != null && (() => {
      const chars = Math.max(0, stats.chars | 0);
      if (chars < 200) return true;
      return chars < 1200 || (stats.linkRatio > 0.65 && chars < 3000)
        || Math.max(0, stats.iframes | 0) > 0 || Math.max(0, stats.canvases | 0) > 0;
    })();
    const short = truncated ? false : (stats != null ? qualityShort : text.trim().length < 200);
    let note = '';
    let shotOk = false;
    let shotBytes = 0;
    if (short && persona === 'new') {
      try {
        const shot = await askExt('page.shot', { tabId: meta?.tabId });
        shotOk = true;
        shotBytes = Number(shot?.bytes || 0);
        note = '\n\n（页面正文过少，已自动截屏辅助识别：下面是页面当前可见区截图，请结合图片内容回答。）';
      } catch (e) {
        note = `\n\n（页面正文过少，本想自动截屏辅助识别，但没能截到：${e?.message || e}。）`;
      }
    } else if (short && persona === 'old') {
      note = '\n\n（页面正文过少，本可自动截屏辅助识别——扩展版本较旧，无法自动截图。）';
    }
    const head = `页面地址：${full?.url}\n页面标题：${full?.title}\n\n${text.slice(0, 120)}`;
    const uiResult = shotOk ? `${head}${note}\n[图片 ${shotBytes} 字节]` : `${head}${note}`;
    emit({ kind: 'tool_call_update', id: 'tu1', status: 'completed', result: uiResult });
    emit({ kind: 'message_chunk', text: shotOk
      ? `已读取页面「${full?.title}」，正文过少（${text.trim().length} 字符），已自动截屏（JPEG ${shotBytes} 字节）辅助回答。`
      : `已读取页面「${full?.title}」：${text.slice(0, 60)}${short ? '（正文过少，未自动截图）' : ''}` });
    emit({ kind: 'turn_end', stopReason: 'end' });
  } catch (e) {
    emit({ kind: 'message_chunk', text: `读页失败：${e.message}` });
    emit({ kind: 'turn_end', stopReason: 'error', error: e.message });
  }
}

const profile = mkdtempSync(join(tmpdir(), 'vela-ps-'));
const chrome = spawn(CHROME, [
  `--user-data-dir=${profile}`, `--load-extension=${EXT_ROOT}`, `--disable-extensions-except=${EXT_ROOT}`,
  `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-sync',
  '--host-resolver-rules=MAP vela.test 127.0.0.1', '--no-proxy-server',
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
  'about:blank',
], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WS 连接失败')); });
  let msgId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (process.env.VELA_R35_DEBUG && m.method === 'Runtime.exceptionThrown') {
      console.log('[debug-exception]', (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || '').slice(0, 400));
    }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  return { send, close: () => ws.close() };
}
const evalIn = async (sess, expr) => {
  const r = await sess.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r?.exceptionDetails) throw new Error('求值异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 300));
  return r?.result?.value;
};

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed = 1;
};

// JPEG 宽度解析：扫 SOF0-3 标记取精度后的宽（大端）
function jpegWidth(buf) {
  for (let i = 2; i < buf.length - 9;) {
    if (buf[i] !== 0xff) { i += 1; continue; }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xc3) {
      return buf.readUInt16BE(i + 7);
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    i += 2 + len;
  }
  return null;
}

try {
  let extId = '';
  for (let i = 0; i < 40 && !extId; i++) {
    await sleep(500);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      const sw = targets.find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background/service-worker.js'));
      if (sw) extId = new URL(sw.url).host;
    } catch { /* retry */ }
  }
  if (!extId) throw new Error('SW 未注册');

  // 种子：无供应商 → 新会话落 agent 引擎；mock bridge 地址
  const optTarget = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome-extension://${extId}/src/options/options.html`, { method: 'PUT' })).json();
  await sleep(800);
  const optSess = await connect(optTarget.webSocketDebuggerUrl);
  await optSess.send('Runtime.enable');
  const seed = await evalIn(optSess, `(async () => {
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
  if (seed !== 'ok') throw new Error('种子未落 storage: ' + seed);
  optSess.close();
  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/close/${optTarget.id}`);
  await sleep(300);

  // 开聊天页（后台）→ 再开长文测试页（成为活动标签）
  const chatTarget = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome-extension://${extId}/src/chatpage/chat.html`, { method: 'PUT' })).json();
  await sleep(700);
  const chat = await connect(chatTarget.webSocketDebuggerUrl);
  await chat.send('Runtime.enable');
  await chat.send('Page.enable');
  await evalIn(chat, `window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16); 'ok'`);
  await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${LONG_URL}`, { method: 'PUT' })).json();
  await sleep(1000);

  const domText = () => evalIn(chat, `document.getElementById('om-messages').textContent`);
  const permCards = () => evalIn(chat, `[...document.querySelectorAll('.om-perm')].map((c) => ({ title: c.querySelector('.om-perm-title')?.textContent || '', detail: c.querySelector('.om-perm-detail')?.textContent || '' }))`);
  async function waitFor(pred, label, tries = 50) {
    for (let i = 0; i < tries; i++) {
      await sleep(300);
      const v = await pred();
      if (v && (!Array.isArray(v) || v.length)) return v;
    }
    if (process.env.VELA_R35_DEBUG) {
      console.log('[debug]', label, JSON.stringify({ prompts: rec.prompts, reqs: rec.extRequests.length, replies: rec.extReplies.length, responds: rec.responds.length, shots: rec.shotFrames.length }));
      console.log('[debug] dom:', String(await domText()).slice(0, 300));
    }
    throw new Error('等待超时：' + label);
  }
  const sendMsg = (text) => evalIn(chat, `(() => {
    const input = document.getElementById('om-input');
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('om-send').click();
    return 'sent';
  })()`);
  const allowCard = async (label, expectedUrl) => {
    const cards = await waitFor(permCards, label);
    check(`${label}（title=read_current_page，detail=目标页地址）`, cards.length === 1 && cards[0].title === '请求执行：read_current_page' && cards[0].detail === expectedUrl, JSON.stringify(cards));
    await evalIn(chat, `document.querySelector('.om-perm-allow').click()`);
  };

  // agent 下拉就绪（WS 已连上 mock bridge）
  let ready = '';
  for (let i = 0; i < 30 && !ready; i++) {
    await sleep(300);
    ready = await evalIn(chat, `(() => { const sel = document.getElementById('om-agent'); return sel && sel.options.length >= 1 ? 'ok' : ''; })()`);
  }
  if (!ready) throw new Error('agent 下拉未就绪');

  // ---- hello caps（真实扩展端上报两个能力标记）----
  check('真实扩展端 hello 上报 caps.pageShotV1=true（pageReadV1 同在）',
    rec.hellos.some((h) => h?.caps?.pageShotV1 === true && h?.caps?.pageReadV1 === true), JSON.stringify(rec.hellos[0]));

  // ---- 场景 1：正常页（正文 ≥1200、无链接堆积 / iframe / canvas）零触发，与 r33 流程一致 ----
  const markShots0 = rec.shotFrames.length;
  await sendMsg('总结一下当前页');
  await allowCard('场景 1 审批卡出现', LONG_URL);
  const reply1 = await waitFor(async () => {
    const t = await domText();
    return (t.match(/已读取页面/g) || []).length >= 1 ? t : '';
  }, '场景 1 结果上屏');
  check('场景 1：正常页读到长正文', reply1.includes('正常文章页正文一段'), reply1.slice(0, 120));
  check('场景 1：零 page.shot 帧（正常页零触发）', rec.shotFrames.length === markShots0, `shots=${rec.shotFrames.length - markShots0}`);
  check('场景 1：回复不带截图说明', !reply1.includes('已自动截屏'));

  // ---- 场景 2：阈值页（正文 <200）恰一帧 page.shot，回执是合规 JPEG ----
  persona = 'new';
  await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${SHORT_URL}`, { method: 'PUT' })).json();
  await sleep(1000);
  const markShots1 = rec.shotFrames.length;
  const markReplies1 = rec.extReplies.length;
  await sendMsg('这页画的是什么');
  await allowCard('场景 2 审批卡出现', SHORT_URL);
  const reply2 = await waitFor(async () => {
    const t = await domText();
    return (t.match(/已读取页面/g) || []).length >= 2 ? t : '';
  }, '场景 2 结果上屏');
  // 真实 tabId 取自 meta 回执（SW 报的 chrome.tabs id，不是 CDP target id）
  const shortTabId = rec.extReplies.slice(markReplies1).find((r) => r.ok && r.result?.tabId != null)?.result?.tabId;
  check('场景 2：恰发一帧 page.shot（tabId 钉住确认时的页）',
    rec.shotFrames.length - markShots1 === 1 && rec.shotFrames[markShots1]?.params?.tabId === shortTabId,
    JSON.stringify({ frames: rec.shotFrames.slice(markShots1), shortTabId }));
  const shotReply = rec.extReplies.filter((r) => r.ok && r.result?.data != null).pop();
  const data = String(shotReply?.result?.data || '');
  check('场景 2：回执 data 是裸 base64（无 data: 前缀）', data.length > 0 && !data.startsWith('data:'), data.slice(0, 24));
  const buf = Buffer.from(data, 'base64');
  check('场景 2：解码是 JPEG（SOI 头 FFD8FF）', buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff, `bytes=${buf.length}`);
  check('场景 2：≤2MB', buf.length <= 2 * 1024 * 1024, `bytes=${buf.length}`);
  const w = jpegWidth(buf);
  check('场景 2：宽 ≤1280', w != null && w <= 1280, `width=${w}`);
  check('场景 2：回执带 bytes 且与解码一致', Number(shotReply?.result?.bytes) === buf.length, `${shotReply?.result?.bytes} vs ${buf.length}`);
  check('场景 2：回复带截图说明与图片大小', reply2.includes('已自动截屏') && reply2.includes(`JPEG ${buf.length} 字节`), reply2.slice(-120));

  // ---- 场景 3：page.shot 直探——切走 → tab-inactive；不存在的 tabId → tab-gone ----
  {
    // 再开一页成为活动标签，短正文页被切走
    await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${LONG_URL}`, { method: 'PUT' })).json();
    await sleep(1000);
    const extWs = [...wss.clients].pop();
    const reqShot = (params) => new Promise((resolve, reject) => {
      const id = `q${++extSeq}`;
      extPending.set(id, { resolve, reject });
      extWs.send(JSON.stringify({ type: 'request', id, op: 'page.shot', params }));
      setTimeout(() => { if (extPending.has(id)) { extPending.delete(id); reject(new Error('扩展没有回应 page.shot')); } }, 15000);
    });
    const errInactive = await reqShot({ tabId: shortTabId }).then((r) => null, (e) => e);
    check('直探：目标页切走 → ok:false code:tab-inactive', errInactive?.code === 'tab-inactive', JSON.stringify({ code: errInactive?.code, message: errInactive?.message }));
    const errGone = await reqShot({ tabId: 987654321 }).then((r) => null, (e) => e);
    check('直探：tabId 不存在 → ok:false code:tab-gone', errGone?.code === 'tab-gone', JSON.stringify({ code: errGone?.code, message: errGone?.message }));
  }

  // ---- 场景 4：旧桥人格（忽略 caps、不发 page.shot）——阈值页纯文本注明 ----
  persona = 'old';
  // 再开一个短正文页成为活动标签：旧桥人格下读到过少正文也不发 page.shot
  await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${SHORT_URL}`, { method: 'PUT' })).json();
  await sleep(1000);
  const markShots2 = rec.shotFrames.length;
  await sendMsg('再问一次这页');
  await allowCard('场景 4 审批卡出现', SHORT_URL);
  const reply4 = await waitFor(async () => {
    const t = await domText();
    return (t.match(/已读取页面/g) || []).length >= 3 ? t : '';
  }, '场景 4 结果上屏');
  check('场景 4：旧桥人格零 page.shot 帧', rec.shotFrames.length === markShots2, `shots=${rec.shotFrames.length - markShots2}`);
  check('场景 4：工具结果纯文本注明扩展较旧', reply4.includes('扩展版本较旧，无法自动截图'), reply4.slice(-120));
  check('场景 4：读页照常（非错误收场）', reply4.includes('已读取页面'));

  console.log('截图目录：' + SHOTS);
} catch (e) {
  console.log('FAIL e2e 中途异常 — ' + e.message);
  failed = 1;
} finally {
  killTree(chrome.pid);
  httpd.close();
  wss.close();
  setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ } process.exit(failed); }, 500);
}
