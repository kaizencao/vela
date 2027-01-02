// 会话与事件中枢：seq 分配、环形缓冲、审批挂起（turn 作用域队列 + 执行授权票据）、busy 守卫。
// 零 chrome/WS 依赖，Node 直跑可测（bridge/turn.test.js）。
// 生命周期：客户端断开不杀 turn（子进程由适配器/AbortController 管理），
// 重连后 events.replay(fromSeq) 补帧。
//
// r43 B 包（审批执行授权，TRD §3.3）：pending 从「requestId→收场闭包」改成对象形状；
// 新增四件事——
//   ① 每 turn 审批队列：同一轮已有活审批（挂起中的卡或未消费的票据）时后到请求入队，
//      前一请求收场（票据已消费 / 作废 / 字符串路径直接释放）才出队发卡；队列截止时间
//      从注册入队起算（每请求自带 expiresTs）。取消 / turn_end → 原子封闭（先标 closed
//      再逐条收场，封闭后不再激活下一张卡）。
//   ② grant/grantTicket：requestPermissionWithGrant 路径 allow 才建票据（字符串消费者
//      的 allow 不建，队列位立即释放）；consumeGrant 同步核销（无 await 间隙）。
//   ③ cancel（session.cancel）与 hook 独立中止接入同一撤销路径：撤该轮全部挂起审批
//      （普通 + 红线，各补 permission_settled 作失效依据）+ 作废票据 + 封闭队列；
//      turn_end / finally 幂等兜底。
//   ④ permLog：发过的审批逐条留档（state / settledOutcome），server 的 perm.recovery
//      op 据此给前端权威状态（断线重连 / 视图重载后核验旧卡）。
//   ⑤ R2-08：撤销不可逆——abortAllPermissions 在 session.revokedTurns 落 turnId 标记，
//      注册 / 出队 / 激活 / 核销统一检查：该轮之后迟到的请求一律按中止收场，不重建
//      开放队列、票据不可核销（hook 中止不改原 turn 的 signal，ctxLive 挡不住迟到 meta）。
// 契约常量（GRANT_TTL_MS 等）在 agents/contracts.js（K5，镜像测试钉两端一致）。

import { randomUUID } from 'node:crypto';
import { GRANT_TTL_MS } from './agents/contracts.js';

const BUFFER_LIMIT = 500;
export const PERMISSION_TIMEOUT_MS = 30 * 60 * 1000;
// 内网红线审批的时限：必须赶在 SDK 钩子超时（300 秒，见 agents/claude.js）之前落地——
// 桥这边先按拒绝收场并发 permission_settled，前端才能把超时状态画出来，而不是等 CLI 按钩子超时兜底。
export const REDLINE_TIMEOUT_MS = 180 * 1000;
// 超时自动拒绝的文案：落 permission_settled.message（前端原样上屏），钩子侧也用它（规则只写一份）
export const REDLINE_TIMEOUT_TEXT = '用户未在时限内决定，已按拒绝处理';

// 恢复登记上限：perm.recovery 只看「最近发过的审批」，防长会话 Map 无限涨
const PERM_LOG_LIMIT = 200;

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
      turnSeq: 0, // 轮序号：runTurn 启动时自增，不可变 turn 上下文的 turnId 取这里的快照
      turnCtx: null, // 当前轮的不可变上下文 {sessionId, turnId, signal}（runTurn 挂，finally 清）
      permSeq: 0,
      grantSeq: 0,
      pending: new Map(), // requestId -> 审批条目（对象形状，见 registerApproval）
      grants: new Map(), // grantId -> 执行授权票据（allow 才建；消费 / 作废 / 过期即失效）
      turnQueues: new Map(), // turnId -> { closed, items: [审批条目] }
      revokedTurns: new Set(), // R2-08：已整轮撤销的 turnId（不可逆；按 turnId 记，下一轮不受影响）
      permLog: new Map(), // requestId -> 发过的审批登记（perm.recovery 的状态源，上限 PERM_LOG_LIMIT）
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

  // ---------- turn 上下文存活性（D5①） ----------

  // 引用相等 = 还是发起审批的那一轮（session.turnCtx 在 runTurn 启动时挂、finally 清；
  // 下一轮启动会把引用换成新的）；signal 未 aborted 排除本轮取消。turnId 匹配由引用相等蕴含。
  function ctxLive(sessionCtx) {
    const session = sessionCtx ? sessions.get(sessionCtx.sessionId) : null;
    return !!session && session.turnCtx === sessionCtx && !sessionCtx.signal?.aborted;
  }

  // ---------- 审批条目：登记 → （排队）→ 激活 → 收场 ----------

  // 活审批判定（TRD 3）：该轮有挂起中的卡，或有未消费且未过期的票据。顺手清掉已过期的
  // 票据（惰性清理：票据过期没有定时器，靠这里的扫描与 consumeGrant 的现查兜底）。
  function hasLiveApproval(session, turnId) {
    const now = Date.now();
    for (const g of session.grants.values()) {
      if (g.turnId !== turnId) continue;
      if (g.consumed || now >= g.expiresTs) session.grants.delete(g.grantId);
      else return true;
    }
    for (const e of session.pending.values()) {
      if (e.turnId === turnId) return true;
    }
    return false;
  }

  // 出队推进：活审批位空了就把队首还没收场的条目激活发卡。封闭的队列不再激活（D5⑥）。
  function drainQueue(session, turnId) {
    if (turnId == null) return;
    if (session.revokedTurns.has(turnId)) return; // R2-08：撤销轮不再出队激活（防御性兜底）
    const q = session.turnQueues.get(turnId);
    if (!q || q.closed) return;
    while (q.items.length > 0 && !hasLiveApproval(session, turnId)) {
      const next = q.items.shift();
      if (next.state !== 'queued') continue; // 排队期间已到期 / 被撤销的条目直接跳过
      if (next.sessionCtx && !ctxLive(next.sessionCtx)) { settleEntry(next, 'aborted', null); continue; }
      activate(session, next);
    }
    if (q.items.length === 0) session.turnQueues.delete(turnId);
  }

  // 激活：分配 requestId、挂 pending、发 permission_request（带 issuedTs/expiresTs）、留恢复登记
  function activate(session, entry) {
    // R2-08：撤销轮的激活一律按中止收场（queued → open 之间被撤销，或注册后转交前的兜底）
    if (entry.session && entry.session.revokedTurns.has(entry.turnId)) {
      settleEntry(entry, 'aborted', null);
      return;
    }
    session.permSeq += 1;
    entry.requestId = `p${session.permSeq}`;
    entry.state = 'open';
    session.pending.set(entry.requestId, entry);
    entry.emitSeq = emit(session, permissionRequestEvent(entry));
    session.permLog.set(entry.requestId, {
      requestId: entry.requestId,
      kind: entry.kind,
      title: entry.title,
      issuedTs: entry.issuedTs,
      expiresTs: entry.expiresTs,
      state: 'open',
      settledOutcome: null,
      turnId: entry.turnId,
      emitSeq: entry.emitSeq,
    });
    while (session.permLog.size > PERM_LOG_LIMIT) {
      session.permLog.delete(session.permLog.keys().next().value);
    }
  }

  function permissionRequestEvent(entry) {
    const ev = { kind: 'permission_request', requestId: entry.requestId, title: entry.title, detail: entry.detail };
    if (entry.redLine) {
      ev.redLine = true;
      ev.matched = [...entry.matched];
      ev.reason = entry.reason;
    }
    ev.issuedTs = entry.issuedTs;
    ev.expiresTs = entry.expiresTs;
    return ev;
  }

  // 收场事件（桥侧主动收场才发：超时把卡定格成已拒绝状态、中止把等待中的卡撤下；
  // 用户 respond 的收场不发——点卡的前端自己已撤，别处没画）
  function settledEventFor(entry, reason) {
    const ev = { kind: 'permission_settled', requestId: entry.requestId, outcome: 'deny', reason };
    if (reason === 'timeout') ev.message = REDLINE_TIMEOUT_TEXT;
    return ev;
  }

  // 唯一收场口：state==='settled' 即已收过（超时 / 中止 / respond / 封闭只有一个先到）。
  // queued 条目没发过卡（无 settled 事件、无票据、无登记）；open 条目先发事件再 resolve
  // ——事件先进环形缓冲与广播，钩子侧（也在本进程）随后才拿到结果。
  function settleEntry(entry, outcome, settledEvent) {
    if (entry.state === 'settled') return;
    const wasOpen = entry.state === 'open';
    entry.state = 'settled';
    clearTimeout(entry.timer);
    if (entry.onAbort && entry.abortSignal) entry.abortSignal.removeEventListener('abort', entry.onAbort);
    if (wasOpen) {
      const session = entry.session;
      session.pending.delete(entry.requestId);
      const rec = session.permLog.get(entry.requestId);
      if (rec) { rec.state = 'settled'; rec.settledOutcome = outcome; }
      // 执行授权票据（TRD 2）：仅 grant 路径 allow 建；字符串消费者的 allow 不建，队列位立即释放。
      // expiresTs 取 min：票据失效不延长原审批有效期
      if (entry.needsGrant && outcome === 'allow') {
        session.grantSeq += 1;
        const grantId = `g${session.grantSeq}`;
        session.grants.set(grantId, {
          grantId,
          requestId: entry.requestId,
          turnId: entry.turnId,
          actionRef: entry.actionRef,
          tabId: entry.tabId,
          expiresTs: Math.min(Date.now() + GRANT_TTL_MS, entry.expiresTs),
          consumed: false,
        });
        if (settledEvent) emit(session, settledEvent);
        entry.resolve({ ok: true, grantTicket: grantId });
      } else {
        if (settledEvent) emit(session, settledEvent);
        entry.resolve(entry.needsGrant ? { ok: false, outcome } : outcome);
      }
      drainQueue(session, entry.turnId);
    } else {
      // 排队中就收场（到期 / 撤销 / 队列封闭）：从队列摘除自己，静默落地
      const q = entry.session.turnQueues.get(entry.turnId);
      if (q) {
        const i = q.items.indexOf(entry);
        if (i >= 0) q.items.splice(i, 1);
      }
      entry.resolve(entry.needsGrant ? { ok: false, outcome } : outcome);
    }
  }

  // 审批：生成条目、必要时入队、激活后挂起等客户端 respond。字符串路径（requestPermission）
  // 返回 'allow'|'deny'|'timeout'|'aborted'，行为与 r43 之前兼容（无 sessionCtx 时不排队、
  // 不做上下文核对——只有测试这么用，生产接线恒带 sessionCtx）。
  // opts：{ sessionCtx, timeoutMs, abortSignal }——sessionCtx=不可变 turn 上下文（注册前核存活性、
  // 入队按轮分组、取消联动按轮撤销）；abortSignal=hook 独立中止信号（D5③，接入同一撤销路径）。
  function requestPermission(session, { title = '', detail = '', redLine = false, matched = [], reason = '' } = {}, opts = {}) {
    return registerApproval(session, {
      title, detail, redLine, matched: [...matched], reason,
    }, opts, { needsGrant: false });
  }

  // 执行授权路径（TRD grantTicket 通道）：仅 page-act / page-type 两个页面执行 handler 使用。
  // sessionCtx=发起审批那轮的不可变上下文；actionRef/tabId=handler 发起审批前确定的预期身份。
  // resolve { ok:true, grantTicket }（allow 且票据已建）或 { ok:false, outcome }（拒绝 / 超时 / 中止 /
  // 上下文已死——不挂 pending 不入队）。
  function requestPermissionWithGrant(sessionCtx, { title = '', detail = '', redLine = false, matched = [], reason = '' } = {}, { actionRef = '', tabId = null, timeoutMs: optTimeout, abortSignal } = {}) {
    const session = sessionCtx ? sessions.get(sessionCtx.sessionId) : null;
    return registerApproval(session, {
      title, detail, redLine, matched: [...matched], reason,
    }, { sessionCtx, timeoutMs: optTimeout, abortSignal, actionRef, tabId }, { needsGrant: true });
  }

  function registerApproval(session, req, opts, { needsGrant }) {
    return new Promise((resolve) => {
      const sessionCtx = opts.sessionCtx ?? null;
      const turnId = sessionCtx ? sessionCtx.turnId : null;
      // 注册前检查（TRD 6）：轮已中止或已结束（含 T1 的 meta 迟到遇 T2）→ 直接按中止收场，
      // 不挂 pending 不入队不弹卡
      if (sessionCtx && (sessionCtx.signal?.aborted || !ctxLive(sessionCtx))) {
        resolve(needsGrant ? { ok: false, outcome: 'aborted' } : 'aborted');
        return;
      }
      if (!session) {
        resolve(needsGrant ? { ok: false, outcome: 'aborted' } : 'aborted');
        return;
      }
      // R2-08：该轮已整轮撤销（不可逆标记）→ 迟到请求一律按中止收场——不挂 pending、
      // 不入队、不弹卡、零事件（hook 中止后同轮迟到的 meta 不会再重建开放队列）
      if (sessionCtx && session.revokedTurns.has(turnId)) {
        resolve(needsGrant ? { ok: false, outcome: 'aborted' } : 'aborted');
        return;
      }
      const timeoutMs = opts.timeoutMs ?? (req.redLine ? REDLINE_TIMEOUT_MS : PERMISSION_TIMEOUT_MS);
      const entry = {
        requestId: '', // 激活时分配
        settle: (outcome, settledEvent) => settleEntry(entry, outcome, settledEvent),
        resolve,
        session,
        sessionCtx,
        turnId,
        title: req.title,
        detail: req.detail,
        redLine: req.redLine,
        matched: req.matched,
        reason: req.reason,
        kind: needsGrant ? 'grant' : (req.redLine ? 'redline' : 'normal'),
        needsGrant,
        actionRef: opts.actionRef ?? '',
        tabId: opts.tabId ?? null,
        onAbort: null, // hook 独立中止监听（收场时摘除）
        abortSignal: opts.abortSignal ?? null,
        issuedTs: Date.now(), // 队列截止从注册入队起算（TRD 3：每请求自带 expiresTs）
        expiresTs: 0,
        state: 'queued', // queued → open → settled
        emitSeq: 0,
        timer: null,
      };
      entry.expiresTs = entry.issuedTs + timeoutMs;
      entry.timer = setTimeout(() => {
        // 普通审批超时也补 settled（B04：可验证的失效依据；红线一直如此）。queued 条目没发过卡
        // ——settledEvent 由 settleEntry 按状态忽略。
        // R2-09：grant 路径（页面执行审批）超时返回明确 'timeout'——K6 approval-timeout，
        // 不再冒充「用户主动拒绝」（APPROVAL_OUTCOME_EXITS 的映射在 contracts.js，此前真实
        // 生产者只出 deny，差异化出口永远走不到）；字符串路径普通审批维持 'deny'（旧字符串
        // 消费者的 deny 语义适配层就是这个条件）
        settleEntry(entry, req.redLine || needsGrant ? 'timeout' : 'deny', settledEventFor(entry, 'timeout'));
      }, timeoutMs);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();
      if (entry.abortSignal) {
        if (entry.abortSignal.aborted) {
          settleEntry(entry, 'aborted', null); // 自己还没挂表，先收自己
          if (entry.sessionCtx) abortAllPermissions(entry.sessionCtx); // B10：hook 已中止同样进整轮撤销
          return;
        }
        // B10（TRD §3.3 D5③）：hook 独立中止进整轮撤销路径——撤该轮全部挂起审批 + 作废
        // 票据 + 封闭队列，不再只收自己（评审复现：hook abort 后同轮 grant 照旧核销成功）。
        // 本 entry 由 abortAllPermissions 遍历 pending / 队列时一并按中止收场（同款 settled 事件）
        entry.onAbort = () => {
          if (entry.sessionCtx) abortAllPermissions(entry.sessionCtx);
          else settleEntry(entry, 'aborted', settledEventFor(entry, 'aborted')); // 无 ctx 旧行为兼容面：单收
        };
        entry.abortSignal.addEventListener('abort', entry.onAbort, { once: true });
      }
      if (sessionCtx) {
        let q = session.turnQueues.get(turnId);
        if (!q) { q = { closed: false, items: [] }; session.turnQueues.set(turnId, q); }
        if (q.closed) { settleEntry(entry, 'aborted', null); return; }
        if (hasLiveApproval(session, turnId)) {
          q.items.push(entry); // 该轮已有活审批：入队，等收场后 drainQueue 出队发卡
          return;
        }
      }
      activate(session, entry);
    });
  }

  // 收掉挂起的审批（permission.respond op 的落点）：只负责找到条目并调它的收场口——
  // 删除 / 计时器清理 / 票据建立 / 出队都由 settleEntry 统一做，先到先收、后到无效
  function respondPermission(session, requestId, outcome) {
    const entry = session.pending.get(requestId);
    if (!entry) return false;
    entry.settle(outcome === 'allow' ? 'allow' : 'deny', null);
    return true;
  }

  // 执行授权票据核销（TRD 4，统一签名）：同步检查、无 await 间隙——票据存在 && 未消费 &&
  // 未过期（同步 Date.now，堵住「到期前批准、到期后消费」的 1ms 竞态）&& sessionCtx 存活
  //（turnId 匹配 + signal 未 aborted）&& actionRef/tabId 与预期一致。全过才标 consumed 并
  // 释放队列位（票据已消费 → 下一请求立即出队）。
  function consumeGrant(sessionCtx, grantTicket, expected = {}) {
    const session = sessionCtx ? sessions.get(sessionCtx.sessionId) : null;
    const g = session ? session.grants.get(String(grantTicket || '')) : null;
    if (!g || g.consumed) return false;
    // B10：过期删除释放了队列位（票据占位），必须立即推进队列——否则第二张卡卡在
    // 队列里（pending 0、永不出队，评审复现）。身份不符 / ctx 已死的路径不删票据
    //（队列位有意保留），不走这里
    if (Date.now() >= g.expiresTs) {
      session.grants.delete(g.grantId);
      drainQueue(session, sessionCtx.turnId);
      return false;
    }
    if (!ctxLive(sessionCtx) || g.turnId !== sessionCtx.turnId) return false;
    // R2-08：撤销轮（不可逆标记）的核销一律拒绝——不依赖票据表状态（三处统一检查之核销）
    if (session.revokedTurns.has(sessionCtx.turnId)) return false;
    if (expected.actionRef !== undefined && g.actionRef !== expected.actionRef) return false;
    if (expected.tabId !== undefined && (g.tabId ?? null) !== (expected.tabId ?? null)) return false;
    g.consumed = true;
    drainQueue(session, sessionCtx.turnId);
    return true;
  }

  // 原子封闭队列（TRD 3）：先标 closed（此后 drain / 注册都不再激活新卡）再逐条收场。
  // 排队中的请求没发过卡，静默按中止落地即可。
  function abortQueued(sessionCtx) {
    const session = sessionCtx ? sessions.get(sessionCtx.sessionId) : null;
    if (!session) return;
    const q = session.turnQueues.get(sessionCtx.turnId);
    if (!q) return;
    q.closed = true;
    const items = q.items.splice(0);
    session.turnQueues.delete(sessionCtx.turnId);
    for (const item of items) settleEntry(item, 'aborted', null);
  }

  // cancel（session.cancel）与 hook 独立中止接入的同一撤销路径（TRD 5）+ turn_end / finally
  // 幂等兜底：撤该轮全部挂起审批（普通 + 红线，各补 permission_settled 作失效依据）+
  // 作废票据 + 封闭队列。重复调用安全（收场口幂等）。
  function abortAllPermissions(sessionCtx) {
    const session = sessionCtx ? sessions.get(sessionCtx.sessionId) : null;
    if (!session) return;
    // R2-08：落不可逆撤销标记——abortQueued 删队列不留痕、ctxLive 在轮未结束时仍真，
    // 没有标记时迟到的 meta 会重建开放队列、grant 可再核销（评审复现）。标记按 turnId 记
    // （turnSeq 每轮自增，唯一），下一轮新上下文不受影响。
    // S01：标记只对「本轮还活着」的撤销有意义——四个读点都在 ctxLive 门后，
    // session.turnCtx 已置 null / 换人的调用（runTurn finally 幂等兜底）永远读不到；
    // finally 每轮无条件追加曾让标记只增不减，长会话随累计轮数线性膨胀。turnCtx
    // 引用相等才落：cancel / hook 独立中止时轮还活着照落，同轮不可逆语义不变；
    // 正常收尾的幂等兜底不再追加。
    if (session.turnCtx === sessionCtx) {
      session.revokedTurns.add(sessionCtx.turnId);
    }
    abortQueued(sessionCtx);
    for (const entry of [...session.pending.values()]) {
      if (entry.turnId === sessionCtx.turnId) {
        entry.settle('aborted', settledEventFor(entry, 'aborted'));
      }
    }
    for (const g of [...session.grants.values()]) {
      if (g.turnId === sessionCtx.turnId) session.grants.delete(g.grantId);
    }
    // S01：处理完顺手回收——标记的唯一消费窗口是「该轮仍是当前轮」（ctxLive 门后），
    // 轮收尾（turnCtx 置 null）或换人后旧标记不可达，只保留当前轮的标记即可
    //（评审建议方向「在旧 turnCtx 已失去活性后回收对应标记」）。
    const liveTurnId = session.turnCtx ? session.turnCtx.turnId : null;
    for (const id of [...session.revokedTurns]) {
      if (id !== liveTurnId) session.revokedTurns.delete(id);
    }
  }

  // perm.recovery 的状态源（K5）：给出发过的审批的权威状态（open=卡还挂着 / settled=已收场
  // 带结果）。形状钉 PERM_RECOVERY_REQUEST_ITEM_FIELDS。
  // B09 口径：open 的审批不受 sinceSeq 过滤——UI 侧先 replay 推进 lastSeq 再来查询，
  // sinceSeq 可能已越过发卡帧（审批帧甚至已被环形缓冲挤出），按 seq 滤会把仍挂着、
  // 需要补回的当前有效审批漏掉。
  // R3-06：settled 同样不再按 seq 过滤——快照是「完整有效审批集合」（open 全量 + settled
  // 全量，口径与 sinceSeq 无关）。用户 respond 的收场 settledEvent=null 不发事件帧，replay
  // 永远只有发卡帧；按发卡 emitSeq 滤 settled 会把「已结算」从快照里滤没，UI 把「对账 ok」
  // 当「桥侧确认当前卡还开着」释放卡锁，重新开放已结算的失效旧卡（验收 7d）。对账逐条
  // 幂等：release 已释放的锁是 no-op，settled 不补卡。sinceSeq 参数保留（op 契约形状不变），
  // 不再参与过滤。
  function recoveryRequests(session, turnId, sinceSeq) {
    const items = [];
    for (const rec of session.permLog.values()) {
      if (turnId != null && rec.turnId !== turnId) continue;
      items.push({
        requestId: rec.requestId,
        kind: rec.kind,
        title: rec.title,
        issuedTs: rec.issuedTs,
        expiresTs: rec.expiresTs,
        state: rec.state,
        settledOutcome: rec.settledOutcome,
      });
    }
    // B09 兜底：open 登记被 PERM_LOG_LIMIT 挤出登记簿时卡还挂在 pending 里——
    // 还挂着的就是当前有效审批，从 pending 补回（登记簿丢了不影响它有效）
    for (const entry of session.pending.values()) {
      if (session.permLog.has(entry.requestId)) continue;
      if (turnId != null && entry.turnId !== turnId) continue;
      items.push({
        requestId: entry.requestId,
        kind: entry.kind,
        title: entry.title,
        issuedTs: entry.issuedTs,
        expiresTs: entry.expiresTs,
        state: entry.state,
        settledOutcome: null, // pending 里的条目必然还开着（收场即出表）
      });
    }
    return items;
  }

  return {
    sessions, create, get, emit, replay, attachBroadcast,
    requestPermission, requestPermissionWithGrant, respondPermission,
    consumeGrant, ctxLive, abortQueued, abortAllPermissions, recoveryRequests,
  };
}
