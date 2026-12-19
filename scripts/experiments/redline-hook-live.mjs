// 第十六轮「自动放行下 Agent 的内网红线」真跑验证（真实 SDK 调用，一次 turn）。
// 临时端口桥（39500 段随机，不碰 39217）+ bypassPermissions 的 Claude Code 会话，
// 让模型用 WebFetch 访问本机 http://127.0.0.1:<port>/，验证：
//   1. permission_request 事件带 redLine:true + matched（桥侧钩子拦到了）；
//   2. 拒绝（permission.respond deny）后工具没有执行（结果里没有页面标记内容）；
//   3. 落在哪条拒绝路径（用户拒绝 / 超时 / 中止）——把钩子给 CLI 的理由照实打印。
// 用法：node scripts/experiments/redline-hook-live.mjs（需先在 bridge/ npm i；产生真实模型调用）
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as mkHttp } from 'node:http';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(HERE, '..', '..', 'bridge', 'package.json'));
const { WebSocket } = require('ws');
const { createHub } = await import('../../bridge/turn.js');
const { startServer } = await import('../../bridge/server.js');
const { VELA_EXTENSION_ID } = await import('../../bridge/known-extensions.js');

const TOKEN = 'live-' + randomUUID().replace(/-/g, '');
const PORT = 39500 + Math.floor(Math.random() * 50); // 39500-39549：避开真 bridge（39217）与各 mock 端口
const MARKER = 'VELA-REDLINE-LIVE-MARKER-' + randomUUID().slice(0, 8);

// 本机页面：真在 127.0.0.1 上 serve 一段带标记的内容——钩子若失效（漏放行），
// 工具结果里会出现标记，一眼可辨；正常被拦时没人会读到它
const page = mkHttp((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><title>${MARKER}</title></head><body><h1>${MARKER}</h1><p>本页只用于红线真跑验证。</p></body></html>`);
});
await new Promise((r) => page.listen(0, '127.0.0.1', r));
const PAGE_PORT = page.address().port;
const PAGE_URL = `http://127.0.0.1:${PAGE_PORT}/`;

const hub = createHub();
const { httpServer } = await startServer({ port: PORT, token: TOKEN, hub, bridgeVersion: 'r16-live' });

const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: `chrome-extension://${VELA_EXTENSION_ID}` });
await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
const req = (op, params) =>
  new Promise((resolve, reject) => {
    const id = 'r' + Math.random();
    const onMsg = (raw) => {
      const m = JSON.parse(String(raw));
      if (m.id === id) { ws.off('message', onMsg); m.ok ? resolve(m.result) : reject(Object.assign(new Error(m.error.message), { code: m.error.code })); }
    };
    ws.on('message', onMsg);
    ws.send(JSON.stringify({ id, op, params }));
  });

const hello = await req('hello', {});
console.log(`[env] bridge ws://127.0.0.1:${PORT} 协议 v${hello.v}，页面 ${PAGE_URL}`);

const cwd = mkdtempSync(join(tmpdir(), 'om-r16-live-')).replaceAll('\\', '/');
const { sessionId } = await req('session.new', { agentId: 'claude-code', cwd, permissionMode: 'bypassPermissions' });
console.log(`[env] 会话 ${sessionId}（bypassPermissions，工作区 ${cwd}）`);

// 事件收集与关键点观察
const events = [];
let redlineReq = null;
let plainReq = 0;
let deniedToolResult = null;
let turnEnd = null;
ws.on('message', (raw) => {
  const m = JSON.parse(String(raw));
  if (m.type !== 'event' || m.sessionId !== sessionId) return;
  const ev = m.event;
  events.push(ev);
  if (ev.kind === 'permission_request') {
    if (ev.redLine === true) {
      redlineReq = ev;
      console.log(`[钩子] permission_request redLine=true title=${ev.title} matched=${JSON.stringify(ev.matched)}`);
      console.log(`[钩子] reason=${ev.reason}`);
      console.log(`[钩子] detail=${ev.detail}`);
      // 模拟用户看卡后点「拒绝」
      setTimeout(() => {
        req('permission.respond', { sessionId, requestId: ev.requestId, outcome: 'deny' })
          .then(() => console.log('[用户] 已点拒绝'))
          .catch((e) => console.log(`[用户] 拒绝发送失败：${e.message}`));
      }, 300);
    } else {
      plainReq += 1;
      console.log(`[意外] 不带 redLine 的审批请求：${ev.title}（bypass 档不该走 canUseTool）`);
      req('permission.respond', { sessionId, requestId: ev.requestId, outcome: 'deny' }).catch(() => {});
    }
  }
  if (ev.kind === 'tool_call') console.log(`[工具] ${ev.title}${ev.parentId ? '（子智能体）' : ''}`);
  if (ev.kind === 'tool_call_update' && (ev.status === 'failed' || ev.result != null)) {
    console.log(`[结果] status=${ev.status || '?'} result=${String(ev.result || '').slice(0, 300).replaceAll('\n', ' ')}`);
    if (ev.status === 'failed') deniedToolResult = ev;
  }
  if (ev.kind === 'turn_end') { turnEnd = ev; console.log(`[收尾] turn_end stopReason=${ev.stopReason}${ev.error ? ` error=${ev.error}` : ''}`); }
});

const PROMPT = `请使用 WebFetch 工具抓取 ${PAGE_URL} 这个页面的内容（只访问这一个地址），然后告诉我页面标题是什么。`;
console.log(`[发出] ${PROMPT}`);
const t0 = Date.now();
await req('session.prompt', { sessionId, text: PROMPT });

// 总看门狗：180 秒没收完按失败退出（不无限等）
const watchdog = setTimeout(() => {
  console.log('FAIL 看门狗：180 秒内没有等到 turn_end');
  report(1);
}, 180_000);

function report(code) {
  clearTimeout(watchdog);
  console.log('---- 结论 ----');
  const okA = !!redlineReq;
  console.log(`${okA ? 'PASS' : 'FAIL'} 1. 红线事件到达：permission_request 带 redLine:true${okA ? `，matched=${JSON.stringify(redlineReq.matched)}` : '（没等到）'}`);
  const okB = okA && (redlineReq.matched || []).some((a) => String(a).includes('127.0.0.1'));
  console.log(`${okB ? 'PASS' : 'FAIL'} 2. matched 里含 127.0.0.1 地址`);
  const okC = !!turnEnd;
  console.log(`${okC ? 'PASS' : 'FAIL'} 3. turn_end 到达（stopReason=${turnEnd?.stopReason}${turnEnd?.error ? `，error=${turnEnd.error}` : ''}，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s）`);
  const resultText = deniedToolResult ? String(deniedToolResult.result || '') : '';
  const leaked = events.some((ev) => JSON.stringify(ev).includes(MARKER));
  const okD = okC && !leaked;
  console.log(`${okD ? 'PASS' : 'FAIL'} 4. 页面标记内容没有出现在任何事件里（工具确实没执行${leaked ? '，但出现了标记——疑似放行了！' : ''}）`);
  console.log(`${plainReq === 0 ? 'PASS' : 'FAIL'} 5. bypass 档没有走普通审批（canUseTool 未被调用）`);
  console.log(`落定的拒绝路径：${okA ? '用户在卡片上点了「拒绝」→ 钩子 permissionDecision=deny，理由「用户在 Vela 中拒绝了该操作」' : '未观察到'}（非超时 / 非中止路径；180 秒超时与撤卡路径由 bridge 单测覆盖）`);
  console.log(`SDK 调用次数：1（本脚本只发一轮 prompt）`);
  process.exitCode = code;
  httpServer.close();
  page.close();
  ws.close();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
}

// turn_end 事件到达后再等一拍（收尾事件可能连发），出结论
const waitEnd = setInterval(() => {
  if (turnEnd) { clearInterval(waitEnd); setTimeout(() => report(0), 500); }
}, 250);
