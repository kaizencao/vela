// 回滚（0.8.0）自测：node rollback.test.js
//   workspace 层：快照 / 还原三态（新增删除 / 修改恢复 / 删除恢复）、内容没变不计数、
//   空工作区也建快照（新建可回滚）、超 50MB 放弃（旧快照原样保留）、
//   非 conv 形状 / 非法 turnKey 拒绝、无快照报 no-snapshot、workspace.remove 连带清 .snap
//   server 层（fake adapter 走完整链路）：session.prompt 响应带 rollbackable、
//   session.rollback 成功（响应计数 + workspace_restored 事件 + 文件真还原）、
//   busy 报 turn-busy、回滚后快照清掉（再回滚 no-snapshot）、无工作区报 no-snapshot
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createHub } from './turn.js';
import { startServer } from './server.js';
import { ADAPTERS } from './agents/registry.js';
import { VELA_EXTENSION_ID } from './known-extensions.js';
import { snapshotWorkspaceRoot, restoreWorkspaceFromSnapshot, removeWorkspaceRoot, resolveWorkspaceRoot } from './workspace.js';

const assert = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const throws = (fn, code) => {
  try { fn(); return false; } catch (e) { return !code || e.code === code; }
};

const CONV = 'conv:11111111-2222-3333-4444-555555555555';
const base = mkdtempSync(join(tmpdir(), 'vela-rollback-'));

// ---- workspace 层：三态还原 ----
{
  const cwdBase = join(base, 'b1');
  const root = resolveWorkspaceRoot({ cwdBase, workspaceId: CONV });
  writeFileSync(join(root, 'a.txt'), 'A');
  writeFileSync(join(root, 'm.txt'), 'M0');
  mkdirSync(join(root, 'd'));
  writeFileSync(join(root, 'd', 'x.txt'), 'X0');
  const snap = snapshotWorkspaceRoot({ cwdBase, workspaceId: CONV, turnKey: '1000000000001' });
  assert('轮前快照成功', snap.skipped === false && snap.bytes > 0, JSON.stringify(snap));
  // 三态：a.txt 不动 / m.txt 删除 / d/x.txt 修改 / new.txt 新增
  rmSync(join(root, 'm.txt'));
  writeFileSync(join(root, 'd', 'x.txt'), 'X1');
  writeFileSync(join(root, 'new.txt'), 'NEW');
  const r = restoreWorkspaceFromSnapshot({ cwdBase, workspaceId: CONV });
  assert('还原计数：新增删 1、恢复 2（内容没变的 a.txt 不计）', r.added === 1 && r.restored === 2, JSON.stringify(r));
  assert('修改的文件恢复为快照内容', readFileSync(join(root, 'd', 'x.txt'), 'utf8') === 'X0');
  assert('删除的文件恢复', existsSync(join(root, 'm.txt')) && readFileSync(join(root, 'm.txt'), 'utf8') === 'M0');
  assert('本轮新增的文件被删除', !existsSync(join(root, 'new.txt')));
  assert('未动过的文件原样保留', readFileSync(join(root, 'a.txt'), 'utf8') === 'A');
  assert('还原后快照目录清掉', !existsSync(`${root}.snap`));
}

// ---- workspace 层：空工作区快照 ----
{
  const cwdBase = join(base, 'b2');
  const snap = snapshotWorkspaceRoot({ cwdBase, workspaceId: CONV, turnKey: '1000000000002' });
  assert('空工作区也建快照（本轮新建可回滚）', snap.skipped === false && snap.bytes === 0, JSON.stringify(snap));
  const root = resolveWorkspaceRoot({ cwdBase, workspaceId: CONV }); // agent 本轮「新建」
  writeFileSync(join(root, 'made.txt'), '1');
  mkdirSync(join(root, 'sub'));
  writeFileSync(join(root, 'sub', 'in.txt'), '2');
  const r = restoreWorkspaceFromSnapshot({ cwdBase, workspaceId: CONV });
  assert('空快照回滚：新建文件与目录全删', r.added === 2 && r.restored === 0 && !existsSync(join(root, 'made.txt')) && !existsSync(join(root, 'sub')), JSON.stringify(r));
}

// ---- workspace 层：超 50MB 放弃，旧快照保留 ----
{
  const cwdBase = join(base, 'b3');
  const root = resolveWorkspaceRoot({ cwdBase, workspaceId: CONV });
  writeFileSync(join(root, 'small.txt'), 'S');
  snapshotWorkspaceRoot({ cwdBase, workspaceId: CONV, turnKey: '1000000000003' });
  writeFileSync(join(root, 'big.bin'), Buffer.alloc(51 * 1024 * 1024, 1)); // 51MB > 50MB 上限
  const snap2 = snapshotWorkspaceRoot({ cwdBase, workspaceId: CONV, turnKey: '1000000000004' });
  assert('超 50MB 放弃快照（该轮不可回滚）', snap2.skipped === true && snap2.reason === 'too-large', JSON.stringify(snap2));
  rmSync(join(root, 'big.bin'));
  const r = restoreWorkspaceFromSnapshot({ cwdBase, workspaceId: CONV });
  assert('放弃轮沿用旧快照还原（旧快照未被清掉）', r.added === 0 && r.restored === 0 && existsSync(join(root, 'small.txt')), JSON.stringify(r));
}

// ---- workspace 层：形状校验与错误码 ----
{
  assert('快照拒绝非 conv 形状 workspaceId', throws(() => snapshotWorkspaceRoot({ cwdBase: base, workspaceId: 'etc/passwd', turnKey: '1000000000005' }), 'bad-workspace'));
  assert('还原拒绝非 conv 形状 workspaceId', throws(() => restoreWorkspaceFromSnapshot({ cwdBase: base, workspaceId: '../x' }), 'bad-workspace'));
  assert('快照拒绝非法 turnKey', throws(() => snapshotWorkspaceRoot({ cwdBase: base, workspaceId: CONV, turnKey: '../../x' }), 'bad-params'));
  assert('无快照还原报 no-snapshot', throws(() => restoreWorkspaceFromSnapshot({ cwdBase: join(base, 'b4'), workspaceId: CONV }), 'no-snapshot'));
}

// ---- workspace 层：removeWorkspaceRoot 连带清快照 ----
{
  const cwdBase = join(base, 'b5');
  const root = resolveWorkspaceRoot({ cwdBase, workspaceId: CONV });
  writeFileSync(join(root, 'f.txt'), 'f');
  snapshotWorkspaceRoot({ cwdBase, workspaceId: CONV, turnKey: '1000000000006' });
  assert('快照目录已建（与工作区同级）', existsSync(root) && existsSync(`${root}.snap`));
  const removed = removeWorkspaceRoot({ cwdBase, workspaceId: CONV });
  assert('workspace.remove 连带清快照', removed.removed === true && !existsSync(root) && !existsSync(`${root}.snap`), JSON.stringify(removed));
  assert('remove 幂等', removeWorkspaceRoot({ cwdBase, workspaceId: CONV }).removed === false);
}

// ---- server 层：fake adapter 走完整 prompt → snapshot → rollback 链路 ----
const TOKEN = 't-' + 'x'.repeat(40);
const KNOWN_ORIGIN = `chrome-extension://${VELA_EXTENSION_ID}`;
let holdTurn = false;
let releaseTurn = () => {};
ADAPTERS.push({
  id: 'vela-fake',
  name: 'Fake',
  async probe() { return { id: this.id, name: this.name, version: 'test', authed: true, loginCommand: [] }; },
  async startTurn(_session, _text, { emit }) {
    emit({ kind: 'message_chunk', text: 'ok' });
    if (holdTurn) await new Promise((r) => { releaseTurn = r; });
    emit({ kind: 'turn_end', stopReason: 'end' });
  },
});

const hub = createHub();
const { httpServer } = await startServer({ port: 0, token: TOKEN, hub, bridgeVersion: 'test' });
const PORT = httpServer.address().port;
const URL = `ws://127.0.0.1:${PORT}`;

const rawReq = (ws, op, params, id = 'r' + Math.random().toString(36).slice(2)) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`响应超时：${op}`)), 5000);
  const onMsg = (raw) => {
    let m;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.id !== id) return;
    ws.off('message', onMsg);
    clearTimeout(timer);
    resolve(m);
  };
  ws.on('message', onMsg);
  ws.send(JSON.stringify({ id, op, params }));
});
const req = async (ws, op, params) => {
  const m = await rawReq(ws, op, params);
  if (!m.ok) throw Object.assign(new Error(m.error?.message || 'bridge 错误'), { code: m.error?.code });
  return m.result;
};
const reqErr = async (ws, op, params) => {
  const m = await rawReq(ws, op, params);
  if (m.ok) throw new Error(`预期被拒，却成功了：${op}`);
  return m.error;
};
const collectEvents = (ws) => {
  const events = [];
  ws.on('message', (raw) => {
    try {
      const m = JSON.parse(String(raw));
      if (m.type === 'event') events.push(m);
    } catch { /* 非 JSON 帧 */ }
  });
  return events;
};

try {
  const ws = new WebSocket(URL, { origin: KNOWN_ORIGIN });
  await once(ws, 'open');
  await rawReq(ws, 'hello', { token: TOKEN, v: 2 });
  const events = collectEvents(ws);

  const cwdBase = join(base, 'srv');
  const root = resolveWorkspaceRoot({ cwdBase, workspaceId: CONV });
  writeFileSync(join(root, 'one.txt'), '1');
  const s = await req(ws, 'session.new', { agentId: 'vela-fake', cwdBase, workspaceId: CONV });

  // turn 1：快照成功 → prompt 响应带 rollbackable
  const p1 = await req(ws, 'session.prompt', { sessionId: s.sessionId, text: 'hi1' });
  assert('prompt 响应带 rollbackable: true（快照成功）', p1.accepted === true && p1.rollbackable === true, JSON.stringify(p1));
  await sleep(150); // fake turn 收场，busy 复位
  const p2 = await req(ws, 'session.prompt', { sessionId: s.sessionId, text: 'hi2' });
  assert('第二 turn 同样可回滚（快照随轮覆盖）', p2.rollbackable === true);
  await sleep(150);

  // busy：挂起中的 turn 上回滚报 turn-busy
  holdTurn = true;
  await req(ws, 'session.prompt', { sessionId: s.sessionId, text: 'hi3' });
  await sleep(80);
  const eBusy = await reqErr(ws, 'session.rollback', { sessionId: s.sessionId });
  assert('busy 回滚报 turn-busy', eBusy.code === 'turn-busy', JSON.stringify(eBusy));
  releaseTurn();
  holdTurn = false;
  await sleep(150);

  // 回滚成功：本轮新增的文件删除、计数与事件齐全
  writeFileSync(join(root, 'added.txt'), 'A');
  const rb = await req(ws, 'session.rollback', { sessionId: s.sessionId });
  assert('session.rollback 成功带计数', rb.ok === true && rb.added === 1 && rb.restored === 0, JSON.stringify(rb));
  assert('回滚后新增文件真删除', !existsSync(join(root, 'added.txt')));
  assert('未动文件保留', readFileSync(join(root, 'one.txt'), 'utf8') === '1');
  assert('workspace_restored 事件照发（计数一致）', events.some((m) => m.event?.kind === 'workspace_restored' && m.event.restored?.added === 1 && m.event.restored?.restored === 0));
  const eAgain = await reqErr(ws, 'session.rollback', { sessionId: s.sessionId });
  assert('回滚后快照清掉：再回滚报 no-snapshot', eAgain.code === 'no-snapshot', JSON.stringify(eAgain));

  // 会话不存在 / 无工作区会话
  const eNoSession = await reqErr(ws, 'session.rollback', { sessionId: 's:nope' });
  assert('会话不存在报 no-session', eNoSession.code === 'no-session', JSON.stringify(eNoSession));
  const s2 = await req(ws, 'session.new', { agentId: 'vela-fake', cwd: join(base, 'nows') });
  const eNoWs = await reqErr(ws, 'session.rollback', { sessionId: s2.sessionId });
  assert('无工作区会话报 no-snapshot', eNoWs.code === 'no-snapshot', JSON.stringify(eNoWs));

  ws.close();
} finally {
  ADAPTERS.splice(ADAPTERS.findIndex((a) => a.id === 'vela-fake'), 1);
  httpServer.close();
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log('rollback.test.js 完成');
