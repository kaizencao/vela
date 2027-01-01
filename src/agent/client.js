// agent bridge WS 客户端：每页一个单例。请求/响应按 id 配对，事件帧回调分发。
// 断线指数退避重连（1s 起、10s 封顶）；重连成功后由调用方按需 events.replay 补帧。
// 运行上下文：聊天卡 / 侧边栏 / 独立聊天页（扩展页面连 ws://127.0.0.1 不受 MV3 CSP 限制）。

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 10000;
const REQUEST_TIMEOUT_MS = 30000;
const CONNECT_TIMEOUT_MS = 10000;

import { loadSettings, saveSettings } from '../llm/store.js';
import { isCtxInvalid } from '../util/ctx-guard.js';
import { EXT_PROTOCOL_VERSION, protocolMismatch, helloCaps } from './protocol.js';
import { PERM_RECOVERY_OP, PERM_RECOVERY_UNSUPPORTED, navErrorPayload } from '../llm/nav-contracts.js';
import { compressShot, fileToBase64Data } from '../ui/screenshot-qa.js';

let singleton = null;

export function getAgentClient({ onEvent, onStatus }) {
  if (!singleton) singleton = createClient();
  if (onEvent) singleton.eventListeners.add(onEvent);
  if (onStatus) singleton.statusListeners.add(onStatus);
  return singleton;
}

export function dropAgentClient({ onEvent, onStatus }) {
  if (!singleton) return;
  if (onEvent) singleton.eventListeners.delete(onEvent);
  if (onStatus) singleton.statusListeners.delete(onStatus);
}

function createClient() {
  const client = {
    eventListeners: new Set(),
    statusListeners: new Set(),
    status: 'disconnected', // disconnected | connecting | ready | error
    _ws: null,
    _seq: 0,
    _pending: new Map(), // id -> {resolve, reject, timer}
    _retry: 0,
    _retryTimer: 0,
    _closedByUs: false,
    _url: '',
    _token: '',
    _wantConnected: false,
    _bridgeCaps: null, // hello 响应里的桥 caps（r43 K4：桥链 refContractV1 是否生效据此判定；旧桥无 caps = null）

    _setStatus(s) {
      if (client.status === s) return;
      client.status = s;
      for (const fn of [...client.statusListeners]) safeCall(fn, s);
    },

    // 连接（已连接则复用）。hello 通过后才算 ready；失败 reject 且不再自动重连。
    // 单飞：connecting 期间的后续调用复用同一就绪 promise，避免重复握手。
    ensureReady() {
      client._wantConnected = true;
      if (client.status === 'ready') return Promise.resolve();
      if (client._readyPromise) return client._readyPromise;
      const p = client._readyPromise = new Promise((resolve, reject) => {
        client._readyResolve = resolve;
        client._readyReject = reject;
      });
      if (client.status !== 'connecting') client._open();
      return p;
    },

    async _open() {
      // 守卫：已 ready / 已在连接就直接返回——重连定时器迟到触发时不能
      // 替换活连接（会把 ready 翻回 connecting，撞上请求帧发不出去）
      if (client.status === 'ready' || client.status === 'connecting') return;
      let s;
      try {
        s = await loadSettings();
      } catch (e) {
        // 扩展被重新加载 / 更新后旧页面的 chrome.* 全部失效：别再重连，否则定时器每次重试都抛一条未捕获异常
        if (isCtxInvalid(e)) {
          client._wantConnected = false;
          clearTimeout(client._retryTimer);
          client._failReady('扩展已更新，请刷新页面');
          return;
        }
        throw e;
      }
      if (client.status === 'ready' || client.status === 'connecting') return; // await 期间别人已开工
      client._url = s.agentBridge.url;
      client._token = s.agentBridge.token;
      client._closedByUs = false; // 开新连接，之前的主动关闭不再适用
      clearTimeout(client._retryTimer);
      client._setStatus('connecting');
      try {
        const ws = new WebSocket(client._url);
        client._ws = ws;
        // 连接超时兜底：端口被防火墙静默丢包时 onclose 可能很久不来
        const connectTimer = setTimeout(() => { try { ws.close(); } catch { /* 已关 */ } }, CONNECT_TIMEOUT_MS);
        ws.onopen = () => {
          clearTimeout(connectTimer);
          client._request('hello', { token: client._token, v: EXT_PROTOCOL_VERSION, caps: helloCaps() })
            .then((res) => {
              // 协议版本检查（PS-6）：bridge 返回的 v 与扩展协议比对，缺失按 1（老 bridge）。
              // 不匹配明确报错并断开——不静默降级，让用户知道该更新哪一头。
              const mismatch = protocolMismatch(EXT_PROTOCOL_VERSION, res?.v);
              if (mismatch) {
                ws.close();
                client._failReady(mismatch);
                return;
              }
              // 自动配对：token 缺失时 bridge 在 hello 响应里下发当前 token，落盘复用
              //（带错 token 的连接 bridge 直接拒，走不到这里）
              if (res?.token && res.token !== client._token) {
                client._token = res.token;
                loadSettings()
                  .then((cur) => saveSettings({ ...cur, agentBridge: { ...cur.agentBridge, token: res.token } }))
                  .catch(() => { /* 配对结果写不进 storage 不影响本次连接 */ });
              }
              client._retry = 0;
              // r43 K4：记下桥 caps（四象限协商面）。旧桥无 caps 字段 = null → 桥链走 legacy 路径
              client._bridgeCaps = res?.caps && typeof res.caps === 'object' ? res.caps : null;
              client._setStatus('ready');
              client._readyResolve?.();
            })
            .catch((err) => {
              ws.close();
              client._failReady(err.message);
            });
        };
        ws.onmessage = (ev) => client._onMessage(ev.data);
        ws.onclose = () => {
          clearTimeout(connectTimer);
          client._ws = null;
          client._rejectAll('连接已断开');
          if (client._closedByUs) return;
          const wasReady = client.status === 'ready';
          client._setStatus(wasReady ? 'disconnected' : 'error');
          // 本次 ensureReady 明确失败：不 settle 会让调用方永久挂起（重连由 _scheduleReconnect 接管）
          const reject = client._readyReject;
          client._readyPromise = null;
          client._readyReject = null;
          client._readyResolve = null;
          reject?.(new Error(wasReady ? 'bridge 连接已断开，正在自动重连' : 'bridge 连接失败：请确认 bridge 已启动'));
          client._scheduleReconnect();
        };
        ws.onerror = () => { /* onclose 跟进，这里不重复处理 */ };
      } catch (err) {
        client._failReady(err.message);
      }
    },

    _failReady(message) {
      client._setStatus('error');
      const reject = client._readyReject;
      client._readyPromise = null;
      client._readyReject = null;
      client._readyResolve = null;
      reject?.(new Error(message));
    },

    _scheduleReconnect() {
      if (!client._wantConnected) return;
      const delay = Math.min(RECONNECT_BASE_MS * 2 ** client._retry, RECONNECT_MAX_MS);
      client._retry += 1;
      client._retryTimer = setTimeout(() => client._open(), delay);
    },

    _onMessage(raw) {
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
      if (m.type === 'event') {
        for (const fn of [...client.eventListeners]) safeCall(fn, m);
        return;
      }
      if (m.type === 'request') {
        // 桥→扩展反向请求（r33 读页）：旧扩展没有这个分支，帧落到下面 _pending 查不到
        // 直接忽略——桥侧超时兜底。这里应答后桥侧按 id 结算配对表。
        client._handleRequest(m).catch(() => {});
        return;
      }
      const pending = m.id ? client._pending.get(m.id) : null;
      if (!pending) return;
      clearTimeout(pending.timer);
      client._pending.delete(m.id);
      if (m.ok) pending.resolve(m.result);
      else {
        // D6 错误协议（桥→扩展入口）：旧 code/message 语义不动，K6 字段加法挂上——消费方
        // 据 e.deterministic === true 判结构化确定（废除按 code 存在性判断的依据）
        const err = Object.assign(new Error(m.error?.message || 'bridge 错误'), { code: m.error?.code });
        if (m.error?.deterministic === true) {
          err.reason = m.error.reason;
          err.deterministic = true;
          err.dispatchState = m.error.dispatchState;
          if (m.error.navCode) err.navCode = m.error.navCode;
        }
        pending.reject(err);
      }
    },

    // 桥→扩展反向请求的应答：page.read（读页）转发给 SW（executeScript 读活动标签页在
    // 后台做，页面上下文不参与）；page.shot（r35 读页自动兜底截图）同样先到 SW 截活动
    // 窗口可见区（原始 PNG dataUrl），压缩在本扩展页上下文做——SW 无 Image/canvas，
    // 复用 r30 阶梯（screenshot-qa.js 纯函数：≤1280 宽 / JPEG 0.85→0.7→0.5 / ≤2MB），
    // 回 {data(裸 base64), bytes}。不认识的 op 回明确错误；应答帧发不出去时静默放弃
    //（桥侧 12 秒超时兜底 reject，工具层转成给模型的明确报错）。
    // r43 K4 连接绑定：请求创建时捕获连接引用，回写前核对未换连接（断开重连换新连接后，
    // 旧请求的迟到回执不再写上新连接——四态交叉表「连接绑定」行）
    async _handleRequest(m) {
      const wsAtStart = client._ws;
      let ok = true;
      let result = {};
      let error = null;
      try {
        if (m.op === 'na.delivery.commit') {
          // r43 C 包：桥链提交反向 op（claude.js 在 SDK tool_result 到达后发）→ 转发 SW
          // na.delivery.commit（tool_use_id → staging 关联提交 / 失败丢弃）
          const resp = await chrome.runtime.sendMessage({ type: 'na.delivery.commit', params: m.params ?? {} });
          if (!resp || typeof resp !== 'object') throw new Error('后台没有回应交付提交（service worker 可能刚被回收）');
          if (resp.ok === false) {
            ok = false;
            error = { code: resp.code || 'ext-error', message: '交付提交被拒绝' };
          } else {
            result = resp;
          }
        } else if (m.op === 'page.shot') {
          result = await shotForAgent(m.params ?? {});
        } else if (m.op === 'page.snapshot' || m.op === 'page.click') {
          // r40 页面操作原语（agent 的 page_snapshot_interactive / page_click）：转发给 SW
          //（页内核注入在后台做，页面上下文不参与——与 page.read 同一路由形态）。受限页 /
          // 标签页切走等错误码（restricted-page / tab-gone / tab-inactive …）原样上抛给应答帧
          const resp = await chrome.runtime.sendMessage({
            type: m.op === 'page.snapshot' ? 'om:page-snapshot' : 'om:page-click',
            params: m.params ?? {},
          });
          if (!resp || typeof resp !== 'object') throw new Error('后台没有回应页面操作（service worker 可能刚被回收）');
          if (resp.ok === false) {
            ok = false;
            error = resp.error || { code: 'ext-error', message: '页面操作失败' };
          } else {
            result = resp.result ?? {};
          }
        } else if (m.op === 'page.type') {
          // r41 页面输入原语（agent 的 page_type）：同一路由形态转发给 SW（页内核注入在
          // 后台做，页面上下文不参与）。受限页 / 标签页切走等错误码原样上抛给应答帧
          const resp = await chrome.runtime.sendMessage({ type: 'om:page-type', params: m.params ?? {} });
          if (!resp || typeof resp !== 'object') throw new Error('后台没有回应页面操作（service worker 可能刚被回收）');
          if (resp.ok === false) {
            ok = false;
            error = resp.error || { code: 'ext-error', message: '页面操作失败' };
          } else {
            result = resp.result ?? {};
          }
        } else if (m.op !== 'page.read') throw new Error(`扩展不支持的操作: ${m.op}`);
        else {
          const resp = await chrome.runtime.sendMessage({ type: 'om:read-active-page', params: m.params ?? {} });
          // SW 刚被回收 / 消息没送达：sendMessage reject 落 catch；回执不成形同样按错误收
          if (!resp || typeof resp !== 'object') throw new Error('后台没有回应页面读取（service worker 可能刚被回收）');
          if (resp.ok === false) {
            ok = false;
            error = resp.error || { code: 'ext-error', message: '页面读取失败' };
          } else {
            result = resp.result ?? {};
          }
        }
      } catch (e) {
        ok = false;
        // D6 错误协议入口（扩展内）：SW 结构化错误保留 K6 字段加法上抛（navErrorPayload——
        // 旧 code/message 形状不动）；本地错误（无 deterministic）保持旧形状
        error = navErrorPayload(e);
      }
      // 连接绑定（K4）：回写前核对未换连接——请求期间断开重连（_ws 换新对象）→ 本回执丢弃，
      // 不写上新连接（未决请求由恢复 op / 桥侧超时兜底）
      const ws = client._ws;
      if (!ws || ws.readyState !== WebSocket.OPEN || ws !== wsAtStart) return;
      try {
        ws.send(JSON.stringify(ok ? { id: m.id, ok: true, result } : { id: m.id, ok: false, error }));
      } catch { /* 连接正在断开：桥侧超时兜底 */ }
    },

    _rejectAll(message) {
      for (const [, p] of client._pending) {
        clearTimeout(p.timer);
        p.reject(new Error(message));
      }
      client._pending.clear();
    },

    _request(op, params, timeoutMs = REQUEST_TIMEOUT_MS) {
      const ws = client._ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('bridge 未连接'));
      const id = `r${++client._seq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          client._pending.delete(id);
          reject(new Error(`bridge 响应超时：${op}`));
        }, timeoutMs);
        client._pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, op, params }));
      });
    },

    listAgents() { return client._request('agents.list', {}); },
    listModels(agentId) { return client._request('models.list', { agentId }); },
    newSession(params) { return client._request('session.new', params); },
    resumeSession(params) { return client._request('session.resume', params); },
    prompt(sessionId, text) { return client._request('session.prompt', { sessionId, text }); },
    cancel(sessionId) { return client._request('session.cancel', { sessionId }); },
    // 回滚本轮改动：按 bridge 侧最近的工作区快照还原。旧 bridge 无此 op，回 bad-op 由调用方降级
    rollback(sessionId) { return client._request('session.rollback', { sessionId }); },
    respondPermission(sessionId, requestId, outcome) {
      return client._request('permission.respond', { sessionId, requestId, outcome });
    },
    replay(sessionId, fromSeq) { return client._request('events.replay', { sessionId, fromSeq }); },
    // 桥 caps（r43 K4）：hello 响应里的 caps 对象；旧桥 = null → 桥链 refContractV1 不生效
    bridgeCaps() { return client._bridgeCaps; },
    // 审批恢复（r43 B 包 K5 契约）：断线重连后带「最后见过的 seq」问桥侧审批的权威状态
    //（还挂着 / 已收场带结果）。请求字段钉 PERM_RECOVERY_REQUEST_FIELDS（op 由 _request 加）；
    // 旧桥无此 op 回 bad-op → 翻译成 PERM_RECOVERY_UNSUPPORTED 保守信号，调用方据此
    // 跳过对账（不补卡不禁用），兼容四象限的「旧桥 + 新扩展不裸执行」。
    async permRecovery(sessionId, turnId, sinceSeq) {
      try {
        return await client._request(PERM_RECOVERY_OP, { sessionId, turnId: turnId ?? null, sinceSeq });
      } catch (e) {
        if (e?.code === 'bad-op') return PERM_RECOVERY_UNSUPPORTED;
        throw e;
      }
    },
    // root（可选）：KB 条目路径，bridge 据此把请求路径约束在授权目录内（AI 改不了 root）
    fsCheck(path, root) { return client._request('fs.check', { path, ...(root ? { root } : {}) }); },
    // opts.hidden：保留点号目录；opts.stat：条目附带 size / mtimeMs（LLM 文件工具用）
    fsList(path, opts = {}, root) { return client._request('fs.list', { path, ...opts, ...(root ? { root } : {}) }); },
    fsRead(path, maxBytes, root) { return client._request('fs.read', { path, ...(maxBytes ? { maxBytes } : {}), ...(root ? { root } : {}) }); },
    // 一次性写入小文件（会话导出）：{path} 或 {cwdBase, workspaceId, relPath}
    fsWrite(params) { return client._request('fs.write', params); },
    removeWorkspace(params) { return client._request('workspace.remove', params); },
    // 停止 bridge：发出后服务端回 ok 即断连，调用方预期 onStatus 变 disconnected，
    // 不要把随后的断连当错误处理
    shutdownBridge() { return client._request('bridge.shutdown', {}); },
    uploadBegin(params) { return client._request('upload.begin', params); },
    uploadChunk(uploadId, b64) { return client._request('upload.chunk', { uploadId, b64 }); },
    uploadEnd(uploadId) { return client._request('upload.end', { uploadId }); },
    uploadCancel(uploadId) { return client._request('upload.cancel', { uploadId }).catch(() => {}); },

    // 分块上传一个 File/Blob 到会话工作区：768 KiB 原始块 → ~1 MiB base64 帧，
    // 逐块确认（ws maxPayload 100 MiB 内从容）。失败时尽力取消清理半成品后上抛。
    // 返回 { path: 绝对路径, name: 实际落盘名（重名时 bridge 会加后缀） }。
    // overwrite=true：原名覆盖（知识库目录增量同步），默认重名加后缀
    async uploadFile({ cwdBase, workspaceId, relPath, file, onProgress, overwrite = false }) {
      await client.ensureReady();
      const { uploadId, path, name } = await client.uploadBegin({ cwdBase, workspaceId, relPath, ...(overwrite ? { overwrite: true } : {}) });
      try {
        const CHUNK = 768 * 1024;
        const total = file.size;
        for (let off = 0; off < total; off += CHUNK) {
          const buf = new Uint8Array(await file.slice(off, off + CHUNK).arrayBuffer());
          await client.uploadChunk(uploadId, u8ToBase64(buf));
          onProgress?.(Math.min(off + CHUNK, total), total);
        }
        if (!total) await client.uploadChunk(uploadId, ''); // 空文件也过一遍，保证落盘
        const r = await client.uploadEnd(uploadId);
        return { path: r.path, name: r.name ?? name };
      } catch (e) {
        await client.uploadCancel(uploadId);
        throw e;
      }
    },

    close() {
      client._wantConnected = false;
      clearTimeout(client._retryTimer);
      client._closedByUs = true;
      client._ws?.close();
      client._ws = null;
      client._rejectAll('客户端关闭');
      client._setStatus('disconnected');
    },
  };
  return client;
}

function safeCall(fn, arg) {
  try { fn(arg); } catch (e) { console.error('[Vela] agent 回调出错:', e); }
}

// Uint8Array → base64：按 0x8000 字节分片再 btoa，避免 fromCharCode.apply 爆栈
function u8ToBase64(u8) {
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// r35 读页自动兜底截图：SW 按确认时的 tabId 核活动态后经 queuedCapture 截该窗口
// 可见区（原始 PNG dataUrl），这里在本扩展页上下文压缩成 JPEG（≤1280 宽 / ≤2MB，
// r30 阶梯纯函数）。返回 {data(裸 base64 无 data: 前缀), bytes}；tab-gone / tab-inactive
// 等 SW 错误原样上抛（带 code），由应答帧统一按 ok:false 回给桥，工具层转降级文本
async function shotForAgent(params) {
  const resp = await chrome.runtime.sendMessage({ type: 'om:shot-active-page', params });
  if (!resp || typeof resp !== 'object') throw new Error('后台没有回应页面截图（service worker 可能刚被回收）');
  if (resp.ok === false) {
    throw Object.assign(new Error(resp.error?.message || '页面截图失败'), { code: resp.error?.code || 'ext-error' });
  }
  const file = await compressShot(String(resp.result?.dataUrl || ''), 'agent-page-shot.jpg');
  if (!file) throw new Error('截图压缩失败（页面画面太大或扩展页画布不可用）');
  const data = await fileToBase64Data(file.file);
  if (!data) throw new Error('截图编码失败');
  return { data, bytes: file.size };
}
