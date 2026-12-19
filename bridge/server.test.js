// server 协议收紧自测（PS-6）：node bridge/server.test.js
// 进程内起 server（临时端口）+ ws 客户端，逐项钉死：
//   来源白名单（未知扩展 ID 拒、token 一律不给）
//   token 纪律（无 token 自动配对、带对 token 走快路径、错 token 拒）
//   协议版本（显式 0/3 拒、缺失按 1 收、新扩展对旧 bridge 的「请更新」文案在 src/agent/protocol.js）
//   事件按会话投递（没订阅收不到、subscribe/replay 即订阅）
//   审批档白名单（三个合法取值过、未知拒）
//   fs root 约束（.. / 符号链接 / 新文件越界拒、root 缺省行为不变、isSymlink 标记）
//   workspace.remove 只收 conv:UUID 形状
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createHub } from './turn.js';
import { startServer } from './server.js';
import { VELA_EXTENSION_ID, extensionIdFromKey, knownExtensionIds } from './known-extensions.js';

const assert = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOKEN = 't-' + 'x'.repeat(40);
const KNOWN_ORIGIN = `chrome-extension://${VELA_EXTENSION_ID}`;

const hub = createHub();
const { httpServer, wss } = await startServer({ port: 0, token: TOKEN, hub, bridgeVersion: 'test' });
const PORT = httpServer.address().port;
const URL = `ws://127.0.0.1:${PORT}`;

// ---- 客户端小工具 ----
const rawSend = (ws, obj) => ws.send(JSON.stringify(obj));

// 发一帧请求，等 id 配对的响应帧
function rawReq(ws, op, params, id = 'r' + Math.random().toString(36).slice(2)) {
  return new Promise((resolve, reject) => {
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
    rawSend(ws, { id, op, params });
  });
}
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

// 打开一条连接（不握手）。closeCode 提前挂好，连接被服务端关掉时拿到 close code
function connect(origin) {
  const ws = new WebSocket(URL, origin ? { origin } : {});
  const closeCode = new Promise((r) => ws.on('close', (code) => r(code)));
  return { ws, closeCode };
}
function collectEvents(ws) {
  const events = [];
  ws.on('message', (raw) => {
    try {
      const m = JSON.parse(String(raw));
      if (m.type === 'event') events.push(m);
    } catch { /* 非 JSON 帧 */ }
  });
  return events;
}
// 打开并握手完成（authed）的连接
async function openAuthed({ token = TOKEN, v = 2, origin = KNOWN_ORIGIN } = {}) {
  const { ws, closeCode } = connect(origin);
  await once(ws, 'open');
  const params = { token };
  if (v !== undefined) params.v = v;
  const res = await rawReq(ws, 'hello', params);
  return { ws, res, closeCode };
}

// ---- 1. 来源白名单 ----
{
  const { closeCode } = connect(`chrome-extension://${'a'.repeat(32)}`); // 形状合法但不是已知 ID
  const code = await closeCode;
  assert('未知扩展 ID 的 origin 握手前被拒（4003，token 不给）', code === 4003, `code=${code}`);
}
{
  const { closeCode } = connect('https://evil.example');
  assert('非扩展 origin 被拒', (await closeCode) === 4003);
}
{
  const { closeCode } = connect(''); // 无 origin（非浏览器直连）
  assert('无 origin 被拒', (await closeCode) === 4003);
}
{
  const { ws } = connect(`chrome-extension://${VELA_EXTENSION_ID.toUpperCase()}`);
  await once(ws, 'open');
  const res = await rawReq(ws, 'hello', { token: TOKEN, v: 2 });
  assert('已知 ID（大小写归一）可握手', res.ok === true && res.result?.v === 2, JSON.stringify(res.result ?? res.error));
  ws.close();
}

// ---- 2. token 纪律 ----
{
  const { ws, res } = await openAuthed({ token: '' }); // 已知 ID + 无 token → 自动配对
  assert('已知 ID + 无 token：自动配对下发 token', res.ok === true && res.result?.token === TOKEN && res.result.v === 2, JSON.stringify(res.result));
  const agents = await req(ws, 'agents.list', {});
  assert('配对后的连接可发请求', Array.isArray(agents.agents));
  ws.close();
}
{
  const { ws, res } = await openAuthed({ token: TOKEN }); // 已知 ID + 对 token → 不回显
  assert('已知 ID + 对 token：快路径且不回显 token', res.ok === true && res.result?.token === undefined, JSON.stringify(res.result));
  ws.close();
}
{
  const { ws, closeCode } = connect(KNOWN_ORIGIN); // 已知 ID + 错 token → 拒（不再无条件回显）
  await once(ws, 'open');
  const frame = await rawReq(ws, 'hello', { token: 'wrong-' + 'y'.repeat(40), v: 2 });
  assert(
    '已知 ID + 错 token：拒绝且不给 token',
    frame.ok === false && frame.error?.code === 'auth-failed' && frame.result?.token === undefined && (await closeCode) === 4001,
    JSON.stringify(frame),
  );
}
{
  // 未知 ID 即便带对 token 也拿不到：连接在握手前已关，hello 永远得不到响应
  const { ws, closeCode } = connect(`chrome-extension://${'b'.repeat(32)}`);
  ws.on('open', () => rawSend(ws, { id: 'h', op: 'hello', params: { token: TOKEN, v: 2 } }));
  assert('未知 ID 带对 token 也拿不到任何响应', (await closeCode) === 4003);
}

// ---- 3. 协议版本 ----
for (const [label, v, ok] of [['显式 1（老扩展）', 1, true], ['显式 2（新扩展）', 2, true], ['缺失按 1', undefined, true], ['显式 0 拒', 0, false], ['显式 3 拒', 3, false], ['非数字拒', 'x', false]]) {
  const { ws } = connect(KNOWN_ORIGIN);
  await once(ws, 'open');
  const res = await rawReq(ws, 'hello', v === undefined ? { token: TOKEN } : { token: TOKEN, v });
  const pass = ok ? res.ok === true && res.result?.v === 2 : res.ok === false && res.error?.code === 'protocol-version';
  assert(`hello 版本：${label}`, pass, JSON.stringify(res.result ?? res.error));
  ws.close();
}
{
  // 握手前发别的 op 仍然拒（版本收紧不改变 auth 顺序）
  const { ws, closeCode } = connect(KNOWN_ORIGIN);
  ws.on('open', () => rawSend(ws, { id: 'h', op: 'agents.list', params: {} }));
  assert('握手前非 hello op 被拒（4001）', (await closeCode) === 4001);
}

// ---- 4. 事件按会话投递 ----
{
  const { ws: wsA } = await openAuthed({});
  const { ws: wsB } = await openAuthed({});
  const evA = collectEvents(wsA);
  const evB = collectEvents(wsB);
  const { sessionId } = await req(wsA, 'session.new', { agentId: 'claude-code', cwd: '' });
  hub.emit(hub.get(sessionId), { kind: 'usage', costUSD: 1 });
  await sleep(80);
  assert('拥有会话的连接收到事件', evA.some((f) => f.sessionId === sessionId && f.event.kind === 'usage'));
  assert('没订阅的连接收不到事件', evB.length === 0, `B 收到 ${evB.length} 条`);
  await req(wsB, 'events.subscribe', { sessionId });
  hub.emit(hub.get(sessionId), { kind: 'usage', costUSD: 2 });
  await sleep(80);
  assert('subscribe 后开始收到该会话事件', evB.some((f) => f.event.costUSD === 2));
  assert('events.subscribe 未知会话被拒', (await reqErr(wsB, 'events.subscribe', { sessionId: 's:none' })).code === 'no-session');
  wsA.close(); wsB.close();
}
{
  // replay 即订阅：新连接补帧后继续收实时事件（重连补帧路径）
  const { ws: wsOwner } = await openAuthed({});
  const { sessionId } = await req(wsOwner, 'session.new', { agentId: 'claude-code', cwd: '' });
  hub.emit(hub.get(sessionId), { kind: 'usage', costUSD: 10 });
  const { ws: wsRe } = await openAuthed({});
  const evRe = collectEvents(wsRe);
  const replayed = await req(wsRe, 'events.replay', { sessionId, fromSeq: 0 });
  assert('replay 补回历史帧', replayed.events.length >= 1 && replayed.events.every((e) => e.seq > 0));
  hub.emit(hub.get(sessionId), { kind: 'usage', costUSD: 11 });
  await sleep(80);
  assert('replay 之后该连接继续收到实时事件（replay 即订阅）', evRe.some((f) => f.event.costUSD === 11), `收到 ${evRe.length} 条实时帧`);
  wsOwner.close(); wsRe.close();
}

// ---- 5. 审批档白名单 ----
{
  const { ws } = await openAuthed({});
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
    const { sessionId } = await req(ws, 'session.new', { agentId: 'claude-code', cwd: '', permissionMode: mode });
    assert(`审批档 ${mode} 接受`, hub.get(sessionId)?.permissionMode === mode);
  }
  const { sessionId } = await req(ws, 'session.new', { agentId: 'claude-code', cwd: '' });
  assert('未传审批档按 default', hub.get(sessionId)?.permissionMode === 'default');
  const e1 = await reqErr(ws, 'session.new', { agentId: 'claude-code', cwd: '', permissionMode: 'yolo' });
  assert('未知审批档被拒（session.new）', e1.code === 'bad-params', e1.message);
  const e2 = await reqErr(ws, 'session.resume', { agentId: 'claude-code', agentSessionId: 'as-x', cwd: '', permissionMode: 'danger' });
  assert('未知审批档被拒（session.resume）', e2.code === 'bad-params', e2.message);
  ws.close();
}

// ---- 6. fs root 约束 ----
{
  const base = mkdtempSync(join(tmpdir(), 'om-root-'));
  const rootDir = join(base, 'authorized');
  const outsideDir = join(base, 'outside');
  mkdirSync(join(rootDir, 'sub'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(rootDir, 'a.txt'), 'AAA');
  writeFileSync(join(rootDir, 'sub', 'inner.txt'), 'INNER');
  writeFileSync(join(outsideDir, 'secret.txt'), 'SECRET');
  // Windows 无管理员/开发者模式时建不了文件符号链接：跳过而不是误报。
  // junction（目录联接）不需要特权，Windows/Linux 都能建，出界路径同样经 realpath 暴露
  let symlinksOk = true;
  try {
    symlinkSync(join(outsideDir, 'secret.txt'), join(rootDir, 'link-out'), 'file');
    symlinkSync('a.txt', join(rootDir, 'link-in'), 'file');
  } catch {
    symlinksOk = false;
    console.log('SKIP 文件符号链接用例 — 本机建不了 file symlink');
  }
  let junctionOk = true;
  try {
    symlinkSync(outsideDir, join(rootDir, 'junc-out'), 'junction');
  } catch {
    junctionOk = false;
    console.log('SKIP junction 用例 — 本机建不了 junction');
  }
  try {
    const { ws } = await openAuthed({});
    const p = (...s) => join(rootDir, ...s);
    // 界内读写列
    const ck = await req(ws, 'fs.check', { path: p('a.txt'), root: rootDir });
    assert('fs.check root 界内文件', ck.exists === true && ck.size === 3 && ck.isSymlink === false, JSON.stringify(ck));
    const rd = await req(ws, 'fs.read', { path: p('a.txt'), root: rootDir });
    assert('fs.read root 界内文件', Buffer.from(rd.b64, 'base64').toString() === 'AAA');
    const ls = await req(ws, 'fs.list', { path: rootDir, root: rootDir, hidden: true });
    assert('fs.list root 目录本身', ls.entries.some((e) => e.name === 'a.txt'), JSON.stringify(ls.entries.map((e) => e.name)));
    // 越界：直接路径 / .. 归一后越界 / 不存在的新文件
    assert('fs.check 越界拒', (await reqErr(ws, 'fs.check', { path: join(outsideDir, 'secret.txt'), root: rootDir })).code === 'outside-root');
    assert('fs.check .. 归一越界拒', (await reqErr(ws, 'fs.check', { path: join(rootDir, '..', 'outside', 'secret.txt'), root: rootDir })).code === 'outside-root');
    assert('fs.check 越界不存在也拒（存在性预言机封堵）', (await reqErr(ws, 'fs.check', { path: join(outsideDir, 'no-such-probe.txt'), root: rootDir })).code === 'outside-root');
    const missIn = await req(ws, 'fs.check', { path: p('nope.txt'), root: rootDir });
    assert('fs.check root 界内不存在仍 exists:false', missIn.exists === false && missIn.isSymlink === false, JSON.stringify(missIn));
    assert('fs.read 越界拒', (await reqErr(ws, 'fs.read', { path: join(outsideDir, 'secret.txt'), root: rootDir })).code === 'outside-root');
    assert('fs.list 越界拒', (await reqErr(ws, 'fs.list', { path: outsideDir, root: rootDir })).code === 'outside-root');
    const wIn = await req(ws, 'fs.write', { path: p('missing', 'deeper', 'new.txt'), root: rootDir, content: 'made' });
    assert('fs.write 界内新文件（最深已存在祖先判界）', wIn.bytes === 4 && readFileSync(p('missing', 'deeper', 'new.txt'), 'utf8') === 'made', wIn.path);
    assert('fs.write 越界拒（祖先在界外）', (await reqErr(ws, 'fs.write', { path: join(outsideDir, 'new.txt'), root: rootDir, content: 'x' })).code === 'outside-root');
    assert('fs.write .. 归一越界拒', (await reqErr(ws, 'fs.write', { path: join(rootDir, '..', 'outside', 'evil.txt'), root: rootDir, content: 'x' })).code === 'outside-root');
    assert('root 本身不存在时全部拒（fail-closed）', (await reqErr(ws, 'fs.check', { path: p('a.txt'), root: join(base, 'no-such-root') })).code === 'outside-root');
    // 符号链接 / junction：出界一律拒（realpath 解析），界内放行并标 isSymlink
    if (symlinksOk) {
      assert('符号链接出界拒（realpath 解析）', (await reqErr(ws, 'fs.check', { path: p('link-out'), root: rootDir })).code === 'outside-root');
      assert('符号链接出界拒（fs.read）', (await reqErr(ws, 'fs.read', { path: p('link-out'), root: rootDir })).code === 'outside-root');
      const ckIn = await req(ws, 'fs.check', { path: p('link-in'), root: rootDir });
      assert('符号链接界内放行并标 isSymlink', ckIn.exists === true && ckIn.isSymlink === true, JSON.stringify(ckIn));
      const ckOut = await req(ws, 'fs.check', { path: p('link-out') });
      assert('fs.check 无 root 也返回 isSymlink 标记', ckOut.exists === true && ckOut.isSymlink === true);
      const lsRoot = await req(ws, 'fs.list', { path: rootDir, hidden: true });
      const lo = lsRoot.entries.find((e) => e.name === 'link-out');
      assert('fs.list 条目带 isSymlink 标记', lo?.isSymlink === true, JSON.stringify(lo));
    }
    if (junctionOk) {
      assert('junction 出界拒', (await reqErr(ws, 'fs.check', { path: p('junc-out', 'secret.txt'), root: rootDir })).code === 'outside-root');
      const juncLs = await req(ws, 'fs.list', { path: rootDir, hidden: true });
      assert('fs.list 标记 junction 条目', juncLs.entries.find((e) => e.name === 'junc-out')?.isSymlink === true);
    }
    // root 缺省行为不变
    const free = await req(ws, 'fs.check', { path: join(outsideDir, 'secret.txt') });
    assert('root 缺省：任意路径照旧可查', free.exists === true && free.size === 6);
    const wFree = await req(ws, 'fs.write', { path: join(base, 'free.txt'), content: 'no-root' });
    assert('root 缺省：fs.write 照旧', wFree.bytes === 7 && existsSync(join(base, 'free.txt')));
    // 未知路径行为不变（不存在 → exists:false，而不是误报）
    const miss = await req(ws, 'fs.check', { path: p('nope.txt') });
    assert('root 缺省：不存在路径返回 exists:false', miss.exists === false && miss.isSymlink === false);
    ws.close();
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// ---- 7. workspace.remove 形状 ----
{
  const { ws } = await openAuthed({});
  const goodId = 'conv:8f14e45f-ceea-467f-a8d5-4b6c3a1e2d90';
  assert('workspace.remove conv:UUID 形状接受（幂等 removed:false）', (await req(ws, 'workspace.remove', { workspaceId: goodId })).removed === false);
  assert('workspace.remove 大写 UUID 接受', (await req(ws, 'workspace.remove', { workspaceId: goodId.toUpperCase() })).removed === false);
  for (const [label, id] of [['非 UUID 的 conv: 前缀', 'conv:smoke_ws-1'], ['裸 UUID（无 conv:）', '8f14e45f-ceea-467f-a8d5-4b6c3a1e2d90'], ['路径段注入', '../evil'], ['旧字符集任意串', 'abc_123'], ['缺 id', '']]) {
    const e = await reqErr(ws, 'workspace.remove', { workspaceId: id });
    assert(`workspace.remove 拒绝：${label}`, e.code === 'bad-workspace', e.message);
  }
  // 真删一遍：fs.write 三元组建目录 → remove → 目录消失
  const tmpBase = mkdtempSync(join(tmpdir(), 'om-rm-'));
  try {
    const realId = 'conv:3b24131e-9b46-4f61-9e2e-7c19d4a50b21';
    await req(ws, 'fs.write', { cwdBase: tmpBase, workspaceId: realId, relPath: 'knowledge/a.txt', content: 'x' });
    const dir = join(tmpBase, 'conv-3b24131e-9b46-4f61-9e2e-7c19d4a50b21');
    assert('工作区目录已建', existsSync(dir));
    assert('workspace.remove 删除真实工作区', (await req(ws, 'workspace.remove', { cwdBase: tmpBase, workspaceId: realId })).removed === true && !existsSync(dir));
  } finally {
    rmSync(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  ws.close();
}

// ---- 8. 已知 ID 一致性（manifest key ↔ 写死的常量）----
{
  const manifestPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert('manifest 有固定 key 字段（ID 全机器一致的前提）', typeof manifest.key === 'string' && manifest.key.length > 100);
  const computed = extensionIdFromKey(manifest.key);
  assert('manifest key 算出的 ID == bridge 写死的 ID', computed === VELA_EXTENSION_ID, `computed=${computed} const=${VELA_EXTENSION_ID}`);
  assert('ID 形状：32 字符 a-p', /^[a-p]{32}$/.test(VELA_EXTENSION_ID), VELA_EXTENSION_ID);
  const saved = process.env.VELA_EXTRA_EXTENSION_IDS;
  try {
    process.env.VELA_EXTRA_EXTENSION_IDS = `cccccccccccccccccccccccccccccccc, junk, ${VELA_EXTENSION_ID.toUpperCase()}`;
    const ids = knownExtensionIds();
    assert('环境变量可追加已知 ID（去重、坏项忽略）', ids.length === 2 && ids[0] === VELA_EXTENSION_ID && ids[1] === 'cccccccccccccccccccccccccccccccc', JSON.stringify(ids));
  } finally {
    if (saved === undefined) delete process.env.VELA_EXTRA_EXTENSION_IDS;
    else process.env.VELA_EXTRA_EXTENSION_IDS = saved;
  }
}

// ---- 9. 扩展端协议检查（src/agent/protocol.js）：新扩展对旧 bridge 的「请更新」文案 ----
{
  const { protocolMismatch } = await import('../src/agent/protocol.js');
  const old = protocolMismatch(2, 1);
  assert('扩展2 ↔ bridge1：明确「请更新」文案', old.includes('bridge 版本不匹配，请更新') && old.includes('扩展协议 2') && old.includes('bridge 协议 1'), old);
  const missing = protocolMismatch(2, undefined);
  assert('bridge 缺失版本按 1 → 同样「请更新」', missing.includes('请更新') && missing.includes('bridge 协议 1'), missing);
  assert('扩展2 ↔ bridge2：匹配', protocolMismatch(2, 2) === '');
  const newer = protocolMismatch(2, 3);
  assert('bridge 过新：报错且指明更新扩展', newer.length > 0 && newer.includes('更新扩展') && !newer.includes('请更新（'), newer);
}

// 收尾：关掉所有连接与服务句柄，让进程自然退出
for (const client of wss.clients) client.close();
wss.close();
httpServer.close();
httpServer.closeAllConnections?.();
await sleep(50);
console.log('server.test 完成');
