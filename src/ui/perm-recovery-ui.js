// 审批响应锁与恢复对账的纯逻辑（r43 B 包）——chat-ui 接线用，Node 零 DOM 可测。
// 职责边界（TRD §3.3 UI 侧 / PRD 验收 7d,f）：审批卡状态的权威处理逻辑是 render.js 的
// applyEvent（单槽保留，不改）；这里只决定「响应可不可发」「恢复响应里哪些事件要补」，
// 最终状态一律经真实 applyEvent 落地（禁止替身 UI 状态）。

import { PERM_RECOVERY_RESPONSE_FIELDS } from '../llm/nav-contracts.js';

// 响应锁状态表：requestId → 'open'（可点）| 'sent'（已发送、结果未知，锁定）
// | 'locked'（恢复核验中）。最多发送一次：只有 open 可发；发送后结果未知保持 sent，
// 不回退 open（桥侧 settled 事件收场时整卡撤下、条目释放）。
// verifying()：恢复核验进行中的全局开关——核验期间所有卡一律 locked（S12）。
export function createPermRespondTable({ verifying = () => false } = {}) {
  const map = new Map();
  return {
    stateOf(requestId) {
      return verifying() ? 'locked' : (map.get(requestId) ?? 'open');
    },
    // 原始 sent 查询（r43 S04-01）：不经 verifying 遮蔽——核验期 stateOf 把一切读成
    // 'locked'，「sent 只能由权威结算或轮次结束释放」的守卫会失明；恢复对账/收尾判断
    // 「本地已 sent」必须走这条
    sentRaw(requestId) {
      return map.get(requestId) === 'sent';
    },
    actionable(requestId) {
      return this.stateOf(requestId) === 'open';
    },
    // 占锁并发送：非 open 拒绝（false = 这次点击不发）；open → 标 sent → true
    markSent(requestId) {
      if (this.stateOf(requestId) !== 'open') return false;
      map.set(requestId, 'sent');
      return true;
    },
    lock(requestId) { map.set(requestId, 'locked'); },
    release(requestId) { map.delete(requestId); },
    clear() { map.clear(); },
  };
}

// 占锁判定 + 旧卡归属守卫的组合步（chat-ui respond 用）。captured = 建卡时捕获的身份
// {sessionId, requestId, at}，at 钉住建卡那轮的 agentTurn 对象（每轮新建，引用即轮身份）；
// liveTurn = 此刻的 agentTurn。三重身份逐一核对（B09）：会话（sessionId）→ 轮次（at 引用
// 相等——同会话换代的新轮也拒）→ 请求（captured.requestId 必须正是当前单槽挂着的卡——
// 槽空 = 卡已收场，没有可应答的请求）。任一不符一律 false：旧 DOM 回调不能操作新轮 /
// 已收场 / 别的请求（验收 7f）。核对全过才占锁（markSent）。
export function canSendResponse(table, captured, liveTurn) {
  if (!captured || !liveTurn) return false;
  if (captured.sessionId !== liveTurn.sessionId) return false;
  if (captured.at !== liveTurn) return false;
  const cur = liveTurn.state?.permission;
  if (!cur || cur.requestId !== captured.requestId) return false;
  return table.markSent(captured.requestId);
}

// perm.recovery 响应形状核对（K5 契约）：PERM_RECOVERY_RESPONSE_FIELDS 齐、requests 是数组
// 才信；不像 {seq, requests} 的响应（畸形 / 半旧实现）整体丢弃，保守不补任何卡。
export function isValidRecoveryResponse(r) {
  return !!r && typeof r === 'object'
    && PERM_RECOVERY_RESPONSE_FIELDS.every((k) => k in r)
    && Array.isArray(r.requests);
}

// 单调序号核对（权威状态快照口径，与事件去重的 `<=` 有意不同）：响应带的 seq 落后于
// 本地已应用的 lastSeq → 过期帧，丢弃；相等 = replay 推进 lastSeq 之后桥侧没有新事件
// ——正常重连的常态（R2-07①：旧 `<=` 把无新事件的有效恢复判成过期，挂起审批被永久锁住）
export function recoveryResponseIsStale(r, lastSeq) {
  return Number.isFinite(r?.seq) && Number.isFinite(lastSeq) && r.seq < lastSeq;
}

// 恢复补事件决策（纯函数）：桥侧仍 open、本地没有同 id 卡、K5 item 字段形状可信的
// 才补 permission_request 事件；已收场的（settled）一律跳过不复活可操作旧卡（验收 7d——
// 已收场状态走补帧 / settled 链路，卡定格或撤下）。K5 item 字段没有 detail（恢复登记不含
// 明细），恢复卡只还原标题与时限——「有卡可答」优先于完整装饰，红线装饰随补帧链补齐。
export function recoveryApplyEvents(requests, currentRequestId) {
  if (!Array.isArray(requests)) return [];
  const out = [];
  for (const req of requests) {
    if (!req || typeof req !== 'object') continue;
    if (typeof req.requestId !== 'string' || req.requestId === '') continue;
    if (req.state !== 'open') continue;
    if (currentRequestId === req.requestId) continue; // 卡已在画（单槽）
    const ev = { kind: 'permission_request', requestId: req.requestId, title: String(req.title || '') };
    if (Number.isFinite(req.issuedTs)) ev.issuedTs = req.issuedTs;
    if (Number.isFinite(req.expiresTs)) ev.expiresTs = req.expiresTs;
    out.push(ev);
  }
  return out;
}
