// 会话与事件中枢：seq 分配、环形缓冲、审批挂起、busy 守卫。
// 零 chrome/WS 依赖，Node 直跑可测（文件尾自测入口）。
// 生命周期：客户端断开不杀 turn（子进程由适配器/AbortController 管理），
// 重连后 events.replay(fromSeq) 补帧。

import { randomUUID } from 'node:crypto';

const BUFFER_LIMIT = 500;
export const PERMISSION_TIMEOUT_MS = 30 * 60 * 1000;
// 内网红线审批的时限：必须赶在 SDK 钩子超时（300 秒，见 agents/claude.js）之前落地——
// 桥这边先按拒绝收场并发 permission_settled，前端才能把超时状态画出来，而不是等 CLI 按钩子超时兜底。
export const REDLINE_TIMEOUT_MS = 180 * 1000;
// 超时自动拒绝的文案：落 permission_settled.message（前端原样上屏），钩子侧也用它（规则只写一份）
export const REDLINE_TIMEOUT_TEXT = '用户未在时限内决定，已按拒绝处理';

export function createHub() {
  const sessions = new Map();

  function create({ agentId, cwd = '', contextDirs = [], permissionMode = 'default', model = '', workspaceId = '', cwdBase = '', workspacePath = '' }) {
    const session = {
      id: `s:${randomUUID()}`,
      agentId,
      cwd,
      contextDirs: [...contextDirs],
      permissionMode,
      model,
      workspaceId, // 回滚定位：快照 / 还原按它找工作区（conv:UUID）
      cwdBase, // 工作区根的上级（空 = 默认 baseDir）
      workspacePath, // 解析后的工作区绝对路径
      agentSessionId: '', // 首个 turn 后由适配器回填（session_info 事件）
      busy: false,
      abort: null, // 当前 turn 的 AbortController
      permSeq: 0,
      pending: new Map(), // requestId -> resolve('allow'|'deny')
      seq: 0,
      buffer: [], // 最近 BUFFER_LIMIT 条 {seq, event}
    };
    sessions.set(session.id, session);
    return session;
  }

  function get(id) {
    return sessions.get(id) ?? null;
  }

  // 唯一出口：适配器与 server 层都经此发事件。分配 seq、进环形缓冲、广播。
  function emit(session, event) {
    session.seq += 1;
    const frame = { type: 'event', sessionId: session.id, seq: session.seq, event };
    session.buffer.push({ seq: frame.seq, event });
    if (session.buffer.length > BUFFER_LIMIT) session.buffer.shift();
    broadcast(frame);
    return frame.seq;
  }

  function replay(session, fromSeq) {
    return session.buffer.filter((e) => e.seq > fromSeq);
  }

  function broadcast() {} // server 启动时注入，见 attachBroadcast

  function attachBroadcast(fn) {
    broadcast = fn;
  }

  // 审批：生成 requestId、挂起等客户端 respond；超时按 deny 落地。
  // 红线审批（redLine: true，agents/claude.js 的 PreToolUse 钩子发起）有三点不同：
  //   时限 180 秒（REDLINE_TIMEOUT_MS），到点自动拒绝并 resolve('timeout')；
  //   事件带 redLine / matched / reason 可选字段（旧前端不认识就照普通卡画，向后兼容）；
  //   桥侧主动收场（超时 / 本轮中止）时补发 permission_settled——超时把卡定格成已拒绝状态，
  //   中止把等待中的卡撤下；用户 respond 的收场不发 settled（点卡的前端自己已撤，别处没画）。
  // 非红线审批行为与从前逐字节相同：30 分钟时限、超时按 deny、无 settled 事件、无中止监听。
  function requestPermission(session, { title, detail, redLine = false, matched = [], reason = '' } = {}, opts = {}) {
    return new Promise((resolve) => {
      session.permSeq += 1;
      const requestId = `p${session.permSeq}`;
      const timeoutMs = opts.timeoutMs ?? (redLine ? REDLINE_TIMEOUT_MS : PERMISSION_TIMEOUT_MS);
      let onAbort = null;
      // 唯一收场口：pending 里没有即已收过（超时 / 中止 / respond 只有一个先到）。红线收场先发
      // settled 再 resolve——事件先进环形缓冲与广播，钩子侧（也在本进程）随后才拿到结果
      const settle = (outcome, settledEvent) => {
        if (!session.pending.has(requestId)) return;
        session.pending.delete(requestId);
        clearTimeout(timer);
        if (onAbort) session.abort?.signal?.removeEventListener('abort', onAbort);
        if (settledEvent) emit(session, settledEvent);
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        settle(redLine ? 'timeout' : 'deny', redLine
          ? { kind: 'permission_settled', requestId, outcome: 'deny', reason: 'timeout', message: REDLINE_TIMEOUT_TEXT }
          : null);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      session.pending.set(requestId, (outcome) => {
        settle(outcome === 'allow' ? 'allow' : 'deny', null);
      });
      if (redLine && session.abort?.signal) {
        // 本轮停止 / session.cancel：等待中的红线卡撤下、钩子按拒绝落地。只给红线上监听——
        // 普通审批的收场语义不变（30 分钟内慢慢等）
        onAbort = () => settle('aborted', { kind: 'permission_settled', requestId, outcome: 'deny', reason: 'aborted' });
        session.abort.signal.addEventListener('abort', onAbort, { once: true });
      }
      emit(session, redLine
        ? { kind: 'permission_request', requestId, title, detail, redLine: true, matched: [...matched], reason }
        : { kind: 'permission_request', requestId, title, detail });
    });
  }

  // 收掉挂起的审批：只负责找到条目并通知，条目的删除 / 计时器清理由挂起时登记的收场闭包
  // （settle）统一做——超时、中止、respond 三个收场口都走它，先到先收、后到无效
  function respondPermission(session, requestId, outcome) {
    const settle = session.pending.get(requestId);
    if (!settle) return false;
    settle(outcome);
    return true;
  }

  return { sessions, create, get, emit, replay, attachBroadcast, requestPermission, respondPermission };
}
