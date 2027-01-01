// WS 服务：鉴权（hello token）、来源白名单（只认 Vela 扩展 ID）、请求/响应 id 配对、
// op 分发、事件按会话投递。
// 帧格式：
//   客户端→bridge  {id, op, params}
//   bridge→客户端  {id, ok, result} / {id, ok:false, error:{code,message}} / {type:'event', sessionId, seq, event}

import { createServer as createHttpServer } from 'node:http';
import { stat, lstat, readdir, mkdir, writeFile, readFile, realpath } from 'node:fs/promises';
import { resolve, dirname, join, relative, isAbsolute } from 'node:path';
import { WebSocketServer } from 'ws';
import { getAdapter, listAgents } from './agents/registry.js';
import { expandTilde, resolveWorkspaceRoot, removeWorkspaceRoot, sanitizeRelPath, createUploadManager, snapshotWorkspaceRoot, restoreWorkspaceFromSnapshot } from './workspace.js';
import { knownExtensionIds } from './known-extensions.js';
import { parseCaps, PAGE_READ_TIMEOUT_MS } from './agents/page-tool.js';
import { REF_CONTRACT_CAP, navErrorPayload, createHoldStore } from './agents/contracts.js';

// 协议版本：握手时扩展带 v（缺失按 1 = 老扩展），显式 <1 或 >2 拒。
// 2 = PS-6 收紧后的协议（来源白名单 / token 纪律 / 事件按会话投递 / fs root 约束）；
// 协议 1 与 2 的请求语义兼容，1 只存在于老扩展客户端。
const PROTOCOL_VERSION = 2;

// 审批档白名单：扩展端实际在用的三个取值（effectivePermMode 的输出域）。
// session.new / session.resume 传入未知取值一律拒绝——bridge 不猜。
const PERM_MODES = ['default', 'acceptEdits', 'bypassPermissions'];

// 盘符列表：并行探测 + 单盘 250ms 超时 + 60s 缓存。
// 断连的网络映射盘/空读卡器单次 stat 可阻塞数秒，串行探测会把盘根目录列表整个拖住
//（盘根是浏览器高频路径，每次 fs.list 都要探测）；超时的盘先不列出，路径跳转仍可直达。
const DRIVE_PROBE_MS = 250;
const DRIVE_CACHE_MS = 60_000;
let driveCache = { at: 0, drives: [] };

async function probeDrives() {
  if (Date.now() - driveCache.at < DRIVE_CACHE_MS) return driveCache.drives;
  const exists = await Promise.all(
    Array.from({ length: 26 }, (_, i) => {
      const drive = `${String.fromCharCode(65 + i)}:\\`;
      return Promise.race([
        stat(drive).then(() => true, () => false),
        new Promise((r) => setTimeout(() => r(false), DRIVE_PROBE_MS)),
      ]);
    }),
  );
  const drives = exists.reduce((acc, ok, i) => {
    if (ok) acc.push({ name: `${String.fromCharCode(65 + i)}:`, path: `${String.fromCharCode(65 + i)}:\\`, isDirectory: true });
    return acc;
  }, []);
  driveCache = { at: Date.now(), drives };
  return drives;
}

export function startServer({ port, token, hub, bridgeVersion, onShutdown }) {
  const httpServer = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ bridge: 'vela', version: bridgeVersion }));
  });

  const wss = new WebSocketServer({ server: httpServer });

  // 上传管道与 session 解耦（知识库上传可发生在建会话之前）；闲置上传定期清理
  const uploads = createUploadManager();
  setInterval(() => uploads.sweep(), 60_000).unref();

  // r43 E（D7）：executionHold 存储——桥进程内存单例，跨扩展 SW 生命周期（SW 换代 /
  // 重连不清记录；「新 actionId / 新快照 / 重连 / 换代不自动解除」）。任务域 = 会话 id
  const holdStore = createHoldStore();

  wss.on('connection', (ws, req) => {
    // 来源白名单：origin 必须是 chrome-extension://<已知 ID>（manifest 固定 key 决定的
    // Vela 扩展 ID；fork 可经 VELA_EXTRA_EXTENSION_IDS 追加）。未知 ID 握手前即拒，
    // token 一律不给——网页伪造不了 chrome-extension:// 来源，本地进程另说（它本就
    // 能读 token.json，token 防的是网页）。
    const origin = String(req.headers.origin || '');
    const originId = origin.startsWith('chrome-extension://') ? origin.slice('chrome-extension://'.length).toLowerCase() : '';
    if (!originId || !knownExtensionIds().includes(originId)) {
      ws.close(4003, 'origin not allowed');
      return;
    }
    let authed = false;
    // 事件按会话投递：owned = 本连接创建的会话；subs = 显式订阅（events.subscribe /
    // events.replay）。两个集合都不在的连接收不到任何事件帧。
    ws.ownedSessions = new Set();
    ws.subSessions = new Set();

    // 桥→扩展反向请求（r33 读页）：id 配对表 + 自增序号。旧扩展不上报 caps、也不发
    // 无 op 的应答帧——配对表只增不减直到超时清理，对旧客户端零影响。
    ws.extSeq = 0;
    ws.extPending = new Map();
    ws.on('close', () => {
      for (const p of ws.extPending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('与扩展的连接已断开'));
      }
      ws.extPending.clear();
    });

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!authed) {
        if (msg.op !== 'hello') {
          ws.close(4001, 'auth failed');
          return;
        }
        // 协议版本：缺失按 1（老扩展继续可用是硬要求）；显式 <1 或 >2 拒（先回错误
        // 帧再断，扩展端 hello 的 reject 能拿到明确文案，而不是干巴巴的断连）。
        const v = msg.params?.v === undefined ? 1 : Number(msg.params.v);
        if (!Number.isFinite(v) || v < 1 || v > 2) {
          send(ws, { id: msg.id, ok: false, error: { code: 'protocol-version', message: `协议版本不支持：${msg.params?.v}（本 bridge 协议 ${PROTOCOL_VERSION}，请更新扩展）` } });
          ws.close(4004, 'protocol version not supported');
          return;
        }
        // token 纪律：只发给认得的 ID。带 token 且不匹配 → 拒（不再无条件回显）；
        // 无 token → 自动配对，下发当前 token（客户端存下，下次带对 token 走快路径）。
        const matched = msg.params?.token === token;
        if (!matched && msg.params?.token) {
          send(ws, { id: msg.id, ok: false, error: { code: 'auth-failed', message: 'token 不匹配，请重新配对' } });
          ws.close(4001, 'auth failed');
          return;
        }
        authed = true;
        // caps 加法协商（r33）：hello 参数里的扩展能力标记，旧扩展不带 → 全按不支持算。
        // 只存不解（解析语义在 parseCaps 单测里钉），工具层据此决定挂不挂读页能力。
        ws.extCaps = msg.params?.caps;
        // r43 K4：桥自己的能力也随 hello 响应下发（caps 加法协商另一方向）——旧扩展不认识
        // 这个字段整个忽略（不崩）；新扩展据此判定桥链 refContractV1 是否生效（四象限，
        // TRD §3.2 四态交叉表）
        send(ws, { id: msg.id, ok: true, result: { v: PROTOCOL_VERSION, bridgeVersion, caps: { [REF_CONTRACT_CAP]: true }, ...(matched ? {} : { token }) } });
        return;
      }
      // 桥→扩展反向请求的应答帧（无 op、id 是 extPending 里的 q<n>）：落在配对表就结算，
      // 没落在（超时后迟到的应答）静默丢弃。旧扩展永远不发无 op 的帧，不走这里。
      if (!msg.op) {
        const pending = msg.id != null ? ws.extPending.get(String(msg.id)) : null;
        if (pending) {
          ws.extPending.delete(String(msg.id));
          clearTimeout(pending.timer);
          if (msg.ok) pending.resolve(msg.result ?? {});
          else {
            const e = new Error(msg.error?.message || '扩展处理页面读取失败');
            e.code = msg.error?.code || 'ext-error';
            // D6 错误协议入口（桥→SDK）：K6 字段加法挂上 Error——page-act / page-type 的
            // catch 据 e.deterministic === true 判「扩展结构化明确回执」（废除 e?.code
            // 存在性判断）；旧扩展不带这些字段，行为与旧接线一致
            if (msg.error?.deterministic === true) {
              e.reason = msg.error.reason;
              e.deterministic = true;
              e.dispatchState = msg.error.dispatchState;
              if (msg.error.navCode) e.navCode = msg.error.navCode;
            }
            pending.reject(e);
          }
        }
        return;
      }
      try {
        const result = await dispatch(msg.op, msg.params ?? {}, ws);
        send(ws, { id: msg.id, ok: true, result: result ?? {} });
      } catch (err) {
        send(ws, {
          id: msg.id,
          ok: false,
          // D6（扩展→桥方向的错误回执）：桥侧本地错误（超时 / 断开）无 K6 字段——payload
          // 与旧形状一致（code 兜底 'internal'），扩展侧消费方按 dispatch-unknown 收口
          error: navErrorPayload(err, 'internal'),
        });
      }
    });
  });

  function send(ws, obj) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  }

  // 桥→扩展反向请求（r33 读页 page.read）：id 用 q<n> 前缀（区别于扩展→桥的客户端自增 id），
  // 超时兜底 reject（扩展页可能已关 / 连接断开）。超时错误文案给模型看的——要能转述。
  // r40 加法可选参数 failText（page.click 用：点没点上不确定的措辞，见 page-act.js）；
  // 缺省 null 保持既有两条文案逐字节不变（读页 / 截图的既有单测钉住原文）
  function requestExt(ws, op, params = {}, timeoutMs = PAGE_READ_TIMEOUT_MS, failText = null) {
    if (!ws || ws.readyState !== ws.OPEN) return Promise.reject(new Error(failText || '与扩展的连接已断开，无法读取页面'));
    const id = `q${++ws.extSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.extPending.delete(id);
        reject(new Error(failText || `扩展没有在 ${Math.round(timeoutMs / 1000)} 秒内回应页面读取（页面可能关闭或无响应），请向用户说明后改用会话里已有的信息回答`));
      }, timeoutMs);
      ws.extPending.set(id, { resolve, reject, timer });
      send(ws, { type: 'request', id, op, params });
    });
  }

  // 事件按会话投递：只发给拥有该会话的连接（创建它的）和显式订阅了该会话的连接
  //（events.subscribe / events.replay 都算订阅）。不再全量广播。
  hub.attachBroadcast((frame) => {
    const data = JSON.stringify(frame);
    const sid = frame.sessionId;
    for (const client of wss.clients) {
      if (client.readyState !== client.OPEN) continue;
      if (client.ownedSessions?.has(sid) || client.subSessions?.has(sid)) client.send(data);
    }
  });

  async function dispatch(op, params, ws) {
    switch (op) {
      case 'ping':
        return {};
      case 'agents.list':
        return { agents: await listAgents() };
      case 'models.list': {
        // 模型下拉的动态选项来源：适配器向自己背后的 LLM 网关拉 /v1/models。
        // 适配器未实现（如某些 CLI agent）或网关不支持时返回空列表，前端回退预设
        const adapter = getAdapter(params.agentId);
        if (!adapter) throw err('unknown-agent', `未知 agent: ${params.agentId}`);
        const models = typeof adapter.listModels === 'function' ? await adapter.listModels() : [];
        return { models };
      }
      case 'session.new': {
        if (!getAdapter(params.agentId)) throw err('unknown-agent', `未知 agent: ${params.agentId}`);
        const dirs = await resolveSessionDirs(params);
        const session = hub.create({
          agentId: params.agentId,
          ...dirs,
          permissionMode: checkPermMode(params.permissionMode),
          model: typeof params.model === 'string' ? params.model.trim().slice(0, 100) : '',
        });
        ws.ownedSessions.add(session.id);
        return { sessionId: session.id, cwd: session.cwd, workspacePath: dirs.workspacePath };
      }
      case 'session.resume': {
        if (!params.agentSessionId) throw err('bad-params', '缺少 agentSessionId');
        if (!getAdapter(params.agentId)) throw err('unknown-agent', `未知 agent: ${params.agentId}`);
        const dirs = await resolveSessionDirs(params);
        const session = hub.create({
          agentId: params.agentId,
          ...dirs,
          permissionMode: checkPermMode(params.permissionMode),
          model: typeof params.model === 'string' ? params.model.trim().slice(0, 100) : '',
        });
        session.agentSessionId = params.agentSessionId;
        ws.ownedSessions.add(session.id);
        return { sessionId: session.id, cwd: session.cwd, workspacePath: dirs.workspacePath };
      }
      case 'session.prompt':
        return runTurn(params, ws);
      case 'session.rollback': {
        // 回滚本轮改动：按该会话最近的工作区快照还原（新增删除、修改/删除恢复）。
        // busy 拒绝（turn-busy）；没有工作区 / 没有快照按 no-snapshot——前端按钮降级隐藏。
        const session = hub.get(params.sessionId);
        if (!session) throw err('no-session', '会话不存在');
        if (session.busy) throw err('turn-busy', '上一轮还没结束，等它收场再回滚');
        if (!session.workspaceId || !session.cwdBase) throw err('no-snapshot', '该会话没有可回滚的工作区');
        const r = restoreWorkspaceFromSnapshot({ cwdBase: session.cwdBase, workspaceId: session.workspaceId });
        // 事件照发（订阅方即时可见）；请求/响应里的计数才是前端落系统提示行的权威值
        hub.emit(session, { kind: 'workspace_restored', restored: { added: r.added, restored: r.restored } });
        return { ok: true, added: r.added, restored: r.restored };
      }
      case 'session.cancel': {
        const session = hub.get(params.sessionId);
        if (!session) throw err('no-session', '会话不存在');
        session.abort?.abort();
        return { ok: true };
      }
      case 'permission.respond': {
        const session = hub.get(params.sessionId);
        if (!session) throw err('no-session', '会话不存在');
        if (!hub.respondPermission(session, params.requestId, params.outcome)) {
          throw err('no-request', '审批请求不存在或已落地');
        }
        return { ok: true };
      }
      case 'perm.recovery': {
        // r43 B 包审批恢复（K5 契约）：断线重连 / 视图重载后，前端带「最后见过的 seq」来问
        // 错过的审批现在的权威状态（还挂着 / 已收场带结果）。响应形状钉
        // PERM_RECOVERY_RESPONSE_FIELDS {seq, requests}；旧前端不调这个 op，零影响。
        const session = hub.get(params.sessionId);
        if (!session) throw err('no-session', '会话不存在');
        const requests = hub.recoveryRequests(
          session,
          params.turnId == null ? null : Number(params.turnId),
          Number(params.sinceSeq) || 0,
        );
        return { seq: session.seq, requests };
      }
      case 'events.replay': {
        const session = hub.get(params.sessionId);
        if (!session) throw err('no-session', '会话不存在');
        // replay 即订阅：重连后补帧的连接从这一刻起继续收该会话的实时事件
        ws.subSessions.add(session.id);
        return { events: hub.replay(session, params.fromSeq || 0) };
      }
      case 'events.subscribe': {
        const session = hub.get(params.sessionId);
        if (!session) throw err('no-session', '会话不存在');
        ws.subSessions.add(session.id);
        return { ok: true };
      }
      case 'upload.begin':
        return uploads.begin(params);
      case 'upload.chunk':
        return uploads.chunk(params.uploadId, params.b64);
      case 'upload.end':
        return uploads.end(params.uploadId);
      case 'upload.cancel':
        return uploads.cancel(params.uploadId);
      case 'fs.check': {
        const target = expandTilde(String(params.path || ''));
        if (!target) throw err('bad-params', '缺少 path');
        const abs = resolve(target);
        // root 判界先于一切路径触碰、有 root 就无条件执行：目标不存在（含断链）
        // 也必须判，否则界外「已存在的报 outside-root、不存在的报 exists:false」
        // 可区分，构成存在性预言机；与 fs.list/fs.read/fs.write 的先判界保持一致。
        if (params.root) await assertWithinRoot(params.root, abs);
        // lstat 不跟链接：symlink 标记（含断链）；stat 取目标属性
        let lst = null;
        try { lst = await lstat(abs); } catch { /* 不存在 */ }
        let st = null;
        if (lst) { try { st = await stat(abs); } catch { /* 断链 symlink */ } }
        return {
          exists: !!st,
          isDirectory: st ? st.isDirectory() : false,
          ...(st ? { size: st.size, mtimeMs: st.mtimeMs } : {}),
          isSymlink: lst ? lst.isSymbolicLink() : false,
        };
      }
      case 'fs.list': {
        // 知识库面板的本机目录浏览器：bridge 有 fs 权限，扩展页没有——
        // 浏览真实路径勾选，零拷贝引用。目录优先、字母序，超 1000 条截断
        const target = expandTilde(String(params.path || ''));
        if (!target) throw err('bad-params', '缺少 path');
        const abs = resolve(target);
        if (params.root) await assertWithinRoot(params.root, abs);
        // 盘符探测与目录枚举并行，互不等待
        const drivesPromise = /^[A-Za-z]:[\\/]?$/.test(abs) ? probeDrives() : null;
        let dirents;
        try {
          dirents = await readdir(abs, { withFileTypes: true });
        } catch (e) {
          throw err('bad-path', `无法读取目录：${e.message}`);
        }
        // symlink 归类（stat 目标）并行做，避免目录里 junction/链接多时逐个串行
        const entries = (await Promise.all(
          dirents
            .filter((d) => params.hidden || (!d.name.startsWith('.') && !d.name.startsWith('$'))) // 隐藏/系统噪音（hidden=true 时保留，LLM 文件工具要读 .vela/skills）
            .map(async (d) => {
              let isDirectory = d.isDirectory();
              let st = null;
              if (d.isSymbolicLink() || params.stat) {
                try { st = await stat(join(abs, d.name)); isDirectory = st.isDirectory(); } catch { return null; }
              }
              return {
                name: d.name, path: join(abs, d.name), isDirectory,
                isSymlink: d.isSymbolicLink(),
                ...(params.stat && st && !isDirectory ? { size: st.size, mtimeMs: st.mtimeMs } : {}),
              };
            }),
        )).filter(Boolean);
        // Windows 盘根之上没有父目录，上级按钮到顶即困在当前盘：
        // 在盘根把所有存在的盘符列为可进入目录项，供跨盘浏览
        const drives = drivesPromise ? await drivesPromise : [];
        entries.sort((a, b) => (Number(b.isDirectory) - Number(a.isDirectory)) || a.name.localeCompare(b.name));
        // 盘符钉在最前：localeCompare 把 ':' 当可忽略标点，混排会被中文/字母目录埋掉
        entries.unshift(...drives);
        // 默认 1000 条（目录浏览器 UI 用）；LLM 文件工具传 limit 放宽到 5 万——Java 源码包目录动辄上千个文件，
        // 截断会让搜索 / 列目录静默漏掉后面的文件
        const limit = params.limit ? Math.min(50000, Math.max(1, Number(params.limit) || 1000)) : 1000;
        const truncated = entries.length > limit;
        if (truncated) entries.length = limit;
        return { path: abs, parent: dirname(abs), entries, truncated };
      }
      case 'fs.read': {
        // LLM 任务模式读知识库里的本机路径（经 bridge，不走浏览器文件选择框）。
        // 与 fs.list / fs.write 同一信任模型：只绑 127.0.0.1 + 仅扩展 Origin；上限 maxBytes（默认 30MiB，封顶 64MiB）
        const target = expandTilde(String(params.path || ''));
        if (!target) throw err('bad-params', '缺少 path');
        const cap = Math.min(64 * 1024 * 1024, Math.max(1, Number(params.maxBytes) || 30 * 1024 * 1024));
        const abs = resolve(target);
        if (params.root) await assertWithinRoot(params.root, abs);
        let st;
        try { st = await stat(abs); } catch (e) { throw err('bad-path', `无法读取：${e.message}`); }
        if (!st.isFile()) throw err('bad-path', '不是文件');
        if (st.size > cap) throw err('too-large', `文件 ${st.size} 字节，超过上限 ${cap}`);
        const buf = await readFile(abs);
        return { path: abs, size: buf.length, mtimeMs: st.mtimeMs, b64: buf.toString('base64') };
      }
      case 'fs.write': {
        // 一次性小文件写入（会话导出）：path 为绝对/~ 路径，或走与 upload 一致的
        // 工作区三元组 cwdBase+workspaceId+relPath。父目录自动创建，覆盖同名文件
        const content = typeof params.content === 'string' ? params.content : '';
        const bytes = Buffer.byteLength(content, 'utf8');
        if (bytes > 10 * 1024 * 1024) throw err('too-large', '内容超过 10 MiB 上限');
        let target;
        if (params.path) {
          target = resolve(expandTilde(String(params.path)));
        } else if (params.workspaceId && params.relPath) {
          const root = resolveWorkspaceRoot({ cwdBase: params.cwdBase, workspaceId: params.workspaceId });
          target = resolve(root, sanitizeRelPath(params.relPath));
        } else {
          throw err('bad-params', '缺少 path 或 workspaceId/relPath');
        }
        if (params.root) await assertWithinRoot(params.root, target);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, 'utf8');
        return { path: target, bytes };
      }
      case 'workspace.remove':
        // 删除会话时清掉 baseDir/<workspaceId> 工作区（幂等）
        return removeWorkspaceRoot(params);
      case 'bridge.shutdown': {
        // 设置页「停止」按钮。先回 ok 再停，保证响应帧发出去了；
        // onShutdown 不传时默认只关服务句柄（内嵌测试用，不退进程）
        setTimeout(() => {
          if (onShutdown) onShutdown();
          else {
            for (const client of wss.clients) client.close();
            wss.close();
            httpServer.close();
          }
        }, 100);
        return { ok: true };
      }
      default:
        throw err('bad-op', `未知操作: ${op}`);
    }
  }

  // 审批档白名单：未传按 default；传了未知取值拒绝（session.new / session.resume 共用）
  function checkPermMode(v) {
    if (v === undefined || v === null || v === '') return 'default';
    if (!PERM_MODES.includes(v)) throw err('bad-params', `未知 permissionMode: ${v}（只接受 ${PERM_MODES.join(' / ')}）`);
    return v;
  }

  // fs.* 的 root 约束（PS-6）：root 来自扩展的 KB 条目配置（用户认可的读取范围），
  // AI 只能改请求路径——root 正是防 AI 改路径的。请求路径 realpath 后必须落在
  // root 的 realpath 之内，否则报 outside-root；符号链接 realpath 解析后出界同样拒。
  // 目标可能尚不存在（fs.write 新文件）：对最深已存在祖先做 realpath 判界——
  // 已存在段都在界内时，尚未创建的尾段不可能经符号链接出界。
  async function assertWithinRoot(rootParam, targetAbs) {
    let rootReal;
    try {
      rootReal = await realpath(expandTilde(String(rootParam)));
    } catch {
      throw err('outside-root', '授权目录不存在或无法解析');
    }
    let probe = targetAbs;
    let targetReal = '';
    for (;;) {
      try {
        targetReal = await realpath(probe);
        break;
      } catch (e) {
        // 不存在/路径中段不是目录：向上找最深已存在祖先；其余错误按出界收口（fail-closed）
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw err('outside-root', `无法定位请求路径：${e.message}`);
        const parent = dirname(probe);
        if (parent === probe) break; // 已到盘根仍不存在
        probe = parent;
      }
    }
    if (!targetReal) throw err('outside-root', '请求路径不存在且无法定位');
    const rel = relative(rootReal, targetReal);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return; // 界内（含 root 本身）
    throw err('outside-root', '请求路径不在授权目录内');
  }

  // 会话目录：workspaceId 优先（bridge 侧解析 baseDir/<workspaceId> 并 mkdir，
  // 路径分隔符 / ~ 展开都在本机做），旧参数 cwd 保留兼容；contextDirs 逐条 ~ 展开。
  // projectDir（会话绑定的项目目录）存在时覆盖 cwd；工作区照常创建（上传/知识库
  // 仍落工作区），并追加进 contextDirs，agent 免审批读取上传件。
  async function resolveSessionDirs(params) {
    const workspacePath = params.workspaceId
      ? resolveWorkspaceRoot({ cwdBase: params.cwdBase, workspaceId: params.workspaceId })
      : '';
    let cwd = workspacePath || (params.cwd || '');
    const contextDirs = (Array.isArray(params.contextDirs) ? params.contextDirs : [])
      .map((d) => expandTilde(String(d || '')))
      .filter(Boolean);
    if (params.projectDir) {
      const p = resolve(expandTilde(String(params.projectDir)));
      let st;
      try {
        st = await stat(p);
      } catch {
        throw err('bad-path', `项目目录不存在: ${p}`);
      }
      if (!st.isDirectory()) throw err('bad-path', `项目目录不是目录: ${p}`);
      cwd = p;
      if (workspacePath && !contextDirs.includes(workspacePath)) contextDirs.push(workspacePath);
    }
    return { cwd, contextDirs, workspacePath, workspaceId: String(params.workspaceId || ''), cwdBase: String(params.cwdBase || '') };
  }

  // prompt 即开 turn：busy 守卫 → 轮前快照（回滚用，失败不拦发送）→ abort 接线 →
  // 适配器跑完自动落 busy=false。适配器保证发 turn_end，busy 复位不依赖调用方。
  // 响应带 rollbackable: true（有可回滚快照）——旧前端忽略该字段；前端据此画「回滚本轮改动」。
  // r43 B 包（D5①）：启动时捕获不可变 turn 上下文 {sessionId, turnId, signal}（turnId=session.turnSeq
  // 快照），经 adapter→handler 全链传递；审批全走这轮的上下文（注册前核存活性、按轮排队、
  // 取消 / turn_end 联动撤销）。
  async function runTurn({ sessionId, text }, ws) {
    const session = hub.get(sessionId);
    if (!session) throw err('no-session', '会话不存在');
    if (session.busy) throw err('busy', '上一轮还没结束');
    const adapter = getAdapter(session.agentId);
    if (!adapter) throw err('unknown-agent', `未知 agent: ${session.agentId}`);
    if (!text || !String(text).trim()) throw err('bad-params', '消息为空');

    // 轮前快照：会话带工作区（conv 形状 id）才做；快照任何失败只降级为「本轮不可回滚」，
    // 不拦消息发送。同步 fs 操作，无 await 间隙，busy 守卫不受影响。
    let rollbackable = false;
    if (session.workspaceId && session.cwdBase) {
      try {
        const snap = snapshotWorkspaceRoot({ cwdBase: session.cwdBase, workspaceId: session.workspaceId, turnKey: String(Date.now()) });
        rollbackable = !snap.skipped;
      } catch { /* 快照失败：本轮不可回滚，照常发消息 */ }
    }

    const abort = new AbortController();
    session.abort = abort;
    session.busy = true;
    session.turnSeq += 1;
    const turnCtx = { sessionId: session.id, turnId: session.turnSeq, signal: abort.signal };
    session.turnCtx = turnCtx;
    // cancel（session.cancel → abort.abort）接审批撤销的同一入口；finally 再兜底一次（幂等）
    abort.signal.addEventListener('abort', () => hub.abortAllPermissions(turnCtx), { once: true });
    adapter
      .startTurn(session, String(text), {
        emit: (event) => hub.emit(session, event),
        signal: abort.signal,
        sessionCtx: turnCtx,
        onPermission: (req, extra = {}) => hub.requestPermission(session, req, { sessionCtx: turnCtx, abortSignal: extra.abortSignal }),
        // r43 执行授权通道：仅 page-act / page-type 页面执行 handler 使用（字符串消费者不受影响）
        onPermissionWithGrant: (req, ids = {}) => hub.requestPermissionWithGrant(turnCtx, req, ids),
        consumeGrant: (ticket, expected) => hub.consumeGrant(turnCtx, ticket, expected),
        isCtxLive: () => hub.ctxLive(turnCtx),
        // r33 读页：桥→扩展反向请求通道（用带来本轮 prompt 的这条连接——它刚说过话，
        // 一定活着）+ hello caps 协商结果（parseCaps 归一，旧扩展无 caps → {pageRead:false}
        // → 工具不挂载，模型自然不会调；挂了但 caps 缺失的极端路径由工具层自报不可用兜底）。
        // r40 起转发加法可选参数（timeoutMs / failText，page.click 的不确定措辞用）
        requestExt: (op, params, timeoutMs, failText) => requestExt(ws, op, params, timeoutMs, failText),
        caps: parseCaps(ws.extCaps),
        // r43 E（D7）：executionHold 持有方——桥进程内存实例（跨 SW 生命周期；扩展 SW 换代
        // 不清记录），任务域 = 会话 id（跨轮稳定）。page-act / page-type handler 消费：
        // 审批前查（命中卡面明示）、用户允许后 release（解除路径②）、do 前 arm、按回执 settle
        holds: { store: holdStore, taskId: session.id, source: 'bridge' },
      })
      .finally(() => {
        session.busy = false;
        session.abort = null;
        session.turnCtx = null;
        hub.abortAllPermissions(turnCtx); // turn_end / finally 幂等兜底：撤残留审批、作废票据、封闭队列
      });
    return { accepted: true, ...(rollbackable ? { rollbackable: true } : {}) };
  }

  return new Promise((resolve, reject) => {
    httpServer.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        const e = new Error(`端口 ${port} 已被占用（bridge 可能已在运行）；换端口用 --port`);
        e.code = 'port-in-use';
        reject(e);
      } else reject(err);
    });
    httpServer.listen(port, '127.0.0.1', () => resolve({ httpServer, wss }));
  });
}

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}
