// hub 纯逻辑自测：node bridge/turn.test.js
import { createHub } from './turn.js';

const assert = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
};

const frames = [];
const hub = createHub();
hub.attachBroadcast((f) => frames.push(f));

const s = hub.create({ agentId: 'claude-code', cwd: 'C:/tmp', contextDirs: ['C:/lib'] });
assert('会话 id 前缀', s.id.startsWith('s:'));
assert('默认权限模式', s.permissionMode === 'default');

hub.emit(s, { kind: 'message_chunk', text: '你好' });
hub.emit(s, { kind: 'turn_end', stopReason: 'end' });
assert('seq 递增', s.seq === 2 && frames.length === 2);
assert('广播帧带 sessionId', frames[0].sessionId === s.id && frames[0].seq === 1);
assert('环形缓冲一致', hub.replay(s, 0).length === 2 && hub.replay(s, 1).length === 1);

// 审批：挂起 → respond → 落地
let outcome;
const p = hub.requestPermission(s, { title: 'Bash', detail: 'npm test' }).then((o) => { outcome = o; });
assert('审批事件已发', frames.at(-1).event.kind === 'permission_request' && typeof frames.at(-1).event.requestId === 'string');
const requestId = frames.at(-1).event.requestId;
assert('重复 respond 返回 false', hub.respondPermission(s, requestId, 'deny') === true && hub.respondPermission(s, requestId, 'allow') === false);
await p;
assert('deny 落地', outcome === 'deny');

const p2 = hub.requestPermission(s, { title: 'Write', detail: 'a.txt' });
const requestId2 = frames.at(-1).event.requestId;
hub.respondPermission(s, requestId2, 'allow');
assert('allow 落地', (await p2) === 'allow');

// ---------- r43 B 包：grant/grantTicket + turn 上下文 + 队列 + 撤销联动 ----------

// 起一个「正在跑的轮」：turnSeq 快照进不可变上下文，session.turnCtx 指向它（runTurn 的接线形状）
function beginTurn(hub, session, { signal } = {}) {
  session.turnSeq += 1;
  const turnCtx = { sessionId: session.id, turnId: session.turnSeq, signal: signal ?? new AbortController().signal };
  session.turnCtx = turnCtx;
  return turnCtx;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// WithGrant：allow 建票据 → consumeGrant 同步核销，恰好一次
{
  const s3 = hub.create({ agentId: 'claude-code' });
  const tc = beginTurn(hub, s3);
  const gp = hub.requestPermissionWithGrant(tc, { title: 'page_click', detail: '#3' }, { actionRef: 'omx-3', tabId: 7 });
  hub.respondPermission(s3, framesAt(s3).requestId, 'allow');
  const g = await gp;
  assert('WithGrant allow 返回票据', g.ok === true && typeof g.grantTicket === 'string');
  const grant = s3.grants.get(g.grantTicket);
  assert('票据字段齐全', !!grant && grant.requestId === framesAt(s3).requestId && grant.turnId === tc.turnId
    && grant.actionRef === 'omx-3' && grant.tabId === 7 && grant.consumed === false && grant.expiresTs > Date.now());
  assert('同步核销首次 true', hub.consumeGrant(tc, g.grantTicket, { actionRef: 'omx-3', tabId: 7 }) === true);
  assert('重复核销 false（最多消费一次）', hub.consumeGrant(tc, g.grantTicket, { actionRef: 'omx-3', tabId: 7 }) === false);
  // actionRef / tabId 不符各拒；不带 expected 只核身份与时效
  const tc4 = beginTurn(hub, s3);
  const gp2 = hub.requestPermissionWithGrant(tc4, { title: 'page_click', detail: '#4' }, { actionRef: 'omx-4', tabId: 7 });
  hub.respondPermission(s3, framesAt(s3).requestId, 'allow');
  const g2 = await gp2;
  assert('expected 不符拒', hub.consumeGrant(tc4, g2.grantTicket, { actionRef: 'omx-9', tabId: 7 }) === false
    && hub.consumeGrant(tc4, g2.grantTicket, { actionRef: 'omx-4', tabId: 99 }) === false
    && hub.consumeGrant(tc4, g2.grantTicket) === true);
}

// WithGrant：deny / 注册前检查不建票据
{
  const s4 = hub.create({ agentId: 'claude-code' });
  const tc = beginTurn(hub, s4);
  const denied = hub.requestPermissionWithGrant(tc, { title: 'page_click', detail: 'x' }, { actionRef: 'omx-1' });
  hub.respondPermission(s4, framesAt(s4).requestId, 'deny');
  const r = await denied;
  assert('WithGrant deny 无票据', r.ok === false && r.outcome === 'deny' && s4.grants.size === 0);
  const before = framesFor(s4).length;
  const ac = new AbortController();
  const tc2 = beginTurn(hub, s4, { signal: ac.signal });
  ac.abort();
  const aborted = await hub.requestPermissionWithGrant(tc2, { title: 'page_click', detail: 'x' }, { actionRef: 'omx-1' });
  assert('中止后注册直接拒（不挂卡不入队）', aborted.ok === false && aborted.outcome === 'aborted'
    && framesFor(s4).length === before, 'turn 已中止的请求不产生 permission_request');
  const tcDead = beginTurn(hub, s4);
  s4.turnCtx = null; // runTurn.finally 清 turnCtx = 轮已结束
  const dead = await hub.requestPermissionWithGrant(tcDead, { title: 'page_click', detail: 'x' }, { actionRef: 'omx-1' });
  assert('轮结束后注册直接拒（上下文核对）', dead.ok === false && dead.outcome === 'aborted'
    && framesFor(s4).length === before);
}

// 每 turn 队列：活审批期间后到请求入队（不弹第二张卡）；票据路径要票据核销后才出队；
// 字符串路径 allow 直接释放队列位（无孤儿票据阻塞）
{
  const s5 = hub.create({ agentId: 'claude-code' });
  const tc = beginTurn(hub, s5);
  const first = hub.requestPermissionWithGrant(tc, { title: 'page_click', detail: '第一张' }, { actionRef: 'omx-1' });
  const second = hub.requestPermissionWithGrant(tc, { title: 'page_click', detail: '第二张' }, { actionRef: 'omx-2' });
  const firstReqId = framesAt(s5).requestId;
  await sleep(10);
  assert('活审批期间第二张入队不发卡', framesAt(s5).requestId === firstReqId, '只有第一张 permission_request');
  hub.respondPermission(s5, firstReqId, 'allow');
  const g = await first;
  await sleep(10);
  assert('票据未消费时第二张仍排队', framesAt(s5).requestId === firstReqId);
  assert('核销后第二张立即出队发卡', hub.consumeGrant(tc, g.grantTicket, { actionRef: 'omx-1' }) === true
    && framesAt(s5).requestId !== null && framesAt(s5).requestId !== firstReqId);
  hub.respondPermission(s5, framesAt(s5).requestId, 'allow');
  const g2 = await second;
  assert('第二张照常拿到票据', g2.ok === true && typeof g2.grantTicket === 'string');

  // 字符串路径：allow 无票据，队列位立即释放
  const s6 = hub.create({ agentId: 'claude-code' });
  const tc6 = beginTurn(hub, s6);
  const str1 = hub.requestPermission(s6, { title: 'Bash', detail: '一' }, { sessionCtx: tc6 });
  const str2 = hub.requestPermission(s6, { title: 'Bash', detail: '二' }, { sessionCtx: tc6 });
  const id1 = framesAt(s6).requestId;
  await sleep(10);
  assert('字符串路径同样排队', framesAt(s6).requestId === id1);
  hub.respondPermission(s6, id1, 'allow');
  await sleep(10);
  assert('字符串 allow 后下一请求立即出队（无孤儿票据）', s6.grants.size === 0
    && framesAt(s6).requestId !== null && framesAt(s6).requestId !== id1);
  hub.respondPermission(s6, framesAt(s6).requestId, 'deny');
  assert('字符串收场照旧', (await str1) === 'allow' && (await str2) === 'deny');
}

// 撤销联动：abortAllPermissions 作废票据；挂起卡（普通 + 红线）与排队请求随中止撤销
{
  const s7 = hub.create({ agentId: 'claude-code' });
  const ac = new AbortController();
  const tc = beginTurn(hub, s7, { signal: ac.signal });
  const red = hub.requestPermission(s7, { title: 'WebFetch', detail: 'x', redLine: true, matched: ['10.0.0.5'], reason: 'r' }, { sessionCtx: tc });
  const redId = framesAt(s7).requestId;
  const granted = hub.requestPermissionWithGrant(tc, { title: 'page_click', detail: 'z' }, { actionRef: 'omx-1' }); // 排队
  hub.respondPermission(s7, redId, 'allow'); // 字符串 allow：队列位立即释放 → granted 出队发卡
  await red;
  hub.respondPermission(s7, framesAt(s7).requestId, 'allow'); // granted 的卡 → 建票据
  const g = await granted;
  hub.abortAllPermissions(tc); // cancel → abort.abort → server 挂的监听走到这里；finally 再调一次幂等
  hub.abortAllPermissions(tc);
  assert('取消后迟到允许核销 0 次', hub.consumeGrant(tc, g.grantTicket, { actionRef: 'omx-1' }) === false);
  assert('票据已作废删除', !s7.grants.has(g.grantTicket));
  const settled7 = framesFor(s7).filter((f) => f.event.kind === 'permission_settled');
  assert('已 respond 收场的卡无 settled（用户自己点的）', settled7.length === 0);
  // 再来一轮：挂一张红线卡 + 一张排队普通卡，直接中止
  const s8 = hub.create({ agentId: 'claude-code' });
  const ac8 = new AbortController();
  const tc8 = beginTurn(hub, s8, { signal: ac8.signal });
  const pending = hub.requestPermission(s8, { title: 'WebFetch', detail: 'x', redLine: true, matched: ['10.0.0.5'], reason: 'r' }, { sessionCtx: tc8 });
  const normal8 = hub.requestPermission(s8, { title: 'Bash', detail: 'y' }, { sessionCtx: tc8 }); // 排队
  const pendingId = framesAt(s8).requestId;
  ac8.abort(); // server.runTurn 里 abort.signal 的监听即调 abortAllPermissions；测试直接调同一入口
  hub.abortAllPermissions(tc8);
  assert('挂起红线卡中止落地', (await pending) === 'aborted');
  assert('排队普通卡随中止撤销（不再等 respond）', (await normal8) === 'aborted');
  const settled8 = framesFor(s8).filter((f) => f.event.kind === 'permission_settled');
  assert('挂起红线卡中止补发 settled', settled8.length === 1
    && settled8[0].event.reason === 'aborted' && settled8[0].event.outcome === 'deny'
    && settled8[0].event.requestId === pendingId);
  assert('respond 已收场的条目不再响应', hub.respondPermission(s8, pendingId, 'allow') === false);
}

// 队列原子封闭：abortQueued 撤销未 emit 的排队请求，封闭后不再激活下一张卡
{
  const s9 = hub.create({ agentId: 'claude-code' });
  const tc = beginTurn(hub, s9);
  const active = hub.requestPermission(s9, { title: 'Bash', detail: '占用中' }, { sessionCtx: tc });
  const queued = hub.requestPermission(s9, { title: 'Bash', detail: '排队中' }, { sessionCtx: tc });
  const activeId = framesAt(s9).requestId;
  hub.abortQueued(tc);
  assert('排队请求静默撤销（未 emit 无 settled）', (await queued) === 'aborted');
  hub.respondPermission(s9, activeId, 'deny');
  assert('占用中的卡收场后队列已封闭、无新卡', (await active) === 'deny' && framesAt(s9).requestId === activeId);
}

// 超时：普通审批超时也补 settled（B04 失效依据）；票据超时窗口取 min（不延长原审批有效期）
{
  const s10 = hub.create({ agentId: 'claude-code' });
  const tc = beginTurn(hub, s10);
  const p = hub.requestPermission(s10, { title: 'Write', detail: 'x' }, { sessionCtx: tc, timeoutMs: 40 });
  const id = framesAt(s10).requestId;
  const keepAlive = sleep(120); // 引用计时器保住事件循环：审批计时器是 unref 的，裸脚本没有它就整圈退出
  const r = await p;
  await keepAlive;
  const settled = framesFor(s10).find((f) => f.event.kind === 'permission_settled')?.event;
  assert('普通审批超时按 deny 落地', r === 'deny');
  assert('普通审批超时补发 settled（可验证失效依据）', !!settled && settled.requestId === id
    && settled.reason === 'timeout' && settled.outcome === 'deny');
  // grant 有效期 = min(now+GRANT_TTL_MS, entry.expiresTs)：审批快超时时票据不延长
  const s11 = hub.create({ agentId: 'claude-code' });
  const tc11 = beginTurn(hub, s11);
  const gp = hub.requestPermissionWithGrant(tc11, { title: 'page_click', detail: 'x' }, { actionRef: 'omx-1', timeoutMs: 50 });
  hub.respondPermission(s11, framesAt(s11).requestId, 'allow');
  const gg = await gp;
  await sleep(60);
  assert('到期后尝试消费被同步 Date.now 拒绝', hub.consumeGrant(tc11, gg.grantTicket, { actionRef: 'omx-1' }) === false);
  // R2-09：grant 路径超时返回明确 'timeout'——页面执行审批超时不再冒充用户主动拒绝
  //（page-act / page-type 的 APPROVAL_OUTCOME_EXITS 按 outcome 差异化，此前真实生产者只出 deny）
  const s11b = hub.create({ agentId: 'claude-code' });
  const tc11b = beginTurn(hub, s11b);
  const keepAlive9 = sleep(120);
  const gt = await hub.requestPermissionWithGrant(tc11b, { title: 'page_click', detail: 'x' }, { actionRef: 'omx-1', timeoutMs: 40 });
  await keepAlive9;
  assert('grant 审批超时返回明确 timeout（R2-09，旧值 deny 冒充用户拒绝）', gt.ok === false && gt.outcome === 'timeout');
}

// 恢复登记：perm.recovery 的状态源（R3-06：完整有效审批集合——open 与 settled 都不再按 seq 过滤）
{
  const s12 = hub.create({ agentId: 'claude-code' });
  const tc = beginTurn(hub, s12);
  const a = hub.requestPermission(s12, { title: 'Bash', detail: '一' }, { sessionCtx: tc });
  hub.requestPermission(s12, { title: 'page_click', detail: '二' }, { sessionCtx: tc, timeoutMs: 40 }); // 排队
  const aId = framesAt(s12).requestId;
  hub.respondPermission(s12, aId, 'allow');
  await a;
  const bId = framesAt(s12).requestId; // 出队后的第二张
  hub.respondPermission(s12, bId, 'deny');
  const all = hub.recoveryRequests(s12, tc.turnId, 0);
  assert('恢复：两条登记齐全', all.length === 2 && all.every((r) => r.state === 'settled'));
  assert('恢复：结果各自可辨', (all.find((r) => r.requestId === aId) || {}).settledOutcome === 'allow'
    && (all.find((r) => r.requestId === bId) || {}).settledOutcome === 'deny'
    && (all.find((r) => r.requestId === bId) || {}).kind === 'normal');
  assert('恢复：item 字段形状钉死', JSON.stringify(Object.keys(all[0])) === JSON.stringify(
    ['requestId', 'kind', 'title', 'issuedTs', 'expiresTs', 'state', 'settledOutcome']));
  const since = hub.recoveryRequests(s12, tc.turnId, 1);
  // R3-06：respond 收场不发事件帧，settled 按发卡 emitSeq 过滤会把已结算审批从权威快照
  // 里滤没（UI 把「对账 ok」当「桥侧确认还开着」，重新开放已结算的失效旧卡）——快照改为
  // 完整有效审批集合（open 全量 + settled 全量），口径与 sinceSeq 无关
  assert('恢复：完整有效审批集合与 sinceSeq 无关（R3-06）', since.length === 2 && since.every((r) => r.state === 'settled'));
}

// ---------- S01：撤销标记生命周期收编——正常收尾兜底不再追加；处理完顺手回收只留当前轮 ----------
// 评审证据：server.runTurn.finally 每轮调 abortAllPermissions 幂等兜底，曾无条件往
// revokedTurns 追加且无清理路径，长会话标记集合随累计轮数线性膨胀（O(轮数)）。
// 消费面事实：标记的四个读点（drainQueue / activate / registerApproval / consumeGrant）
// 都在 ctxLive 门之后，session.turnCtx 已置 null / 换人的旧轮标记永远读不到。
{
  const s13 = hub.create({ agentId: 'claude-code' });
  // 长会话泄漏形状：三轮全部正常收尾（finally：turnCtx 置 null → abortAllPermissions 幂等兜底）
  for (let i = 0; i < 3; i++) {
    const tc = beginTurn(hub, s13);
    s13.turnCtx = null; // runTurn.finally 清 turnCtx = 轮已正常结束
    hub.abortAllPermissions(tc);
  }
  assert('S01 正常收尾兜底不追加标记（不再随累计轮数膨胀）', s13.revokedTurns.size === 0,
    `size=${s13.revokedTurns.size}`);
}
{
  // hook / cancel 独立中止形状：轮还活着（signal 未 aborted、turnCtx 引用相等）时整轮撤销
  const s14 = hub.create({ agentId: 'claude-code' });
  const tc = beginTurn(hub, s14);
  hub.abortAllPermissions(tc);
  assert('S01 撤销活轮标记在场（hook 中止后同轮不可逆语义不变）',
    s14.revokedTurns.size === 1 && s14.revokedTurns.has(tc.turnId));
  const late = hub.requestPermission(s14, { title: 'Bash', detail: '迟到' }, { sessionCtx: tc });
  assert('R2-08 保持：同轮迟到注册按中止收场（不挂卡不入队零事件）',
    (await late) === 'aborted' && framesAt(s14).requestId === null);
  // 下一轮新上下文不受旧标记影响；turn2 被撤销时旧轮标记被回收，只留当前轮
  const tc2 = beginTurn(hub, s14);
  const p2 = hub.requestPermission(s14, { title: 'Bash', detail: '新一轮' }, { sessionCtx: tc2 });
  hub.respondPermission(s14, framesAt(s14).requestId, 'allow');
  assert('下一轮新上下文不受旧标记影响', (await p2) === 'allow');
  hub.abortAllPermissions(tc2);
  assert('S01 回收后只留当前轮标记', s14.revokedTurns.size === 1 && s14.revokedTurns.has(tc2.turnId),
    `size=${s14.revokedTurns.size}`);
  // turn2 正常收尾（finally：turnCtx 置 null → 幂等兜底）：不追加，标记回收干净
  s14.turnCtx = null;
  hub.abortAllPermissions(tc2);
  assert('S01 轮收尾兜底后标记回收干净', s14.revokedTurns.size === 0, `size=${s14.revokedTurns.size}`);
}

// 发事件帧的辅助：取该会话最后一帧的 event（无帧返回 requestId:null 的空壳）
function framesAt(session) {
  for (let i = frames.length - 1; i >= 0; i--) {
    if (frames[i].sessionId === session.id) return frames[i].event;
  }
  return { requestId: null };
}
function framesFor(session) {
  return frames.filter((f) => f.sessionId === session.id);
}
