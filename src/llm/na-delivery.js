// r43 C 包（K4）：na.* 交付登记消息的权威处理核心——service-worker 的消息处理器本体。
// 抽成纯模块（零浏览器依赖）是为了离线 QA 能驱动与 SW 完全同一份语义（verify-sw-lifecycle /
// verify-ref-contract 驱真实账本与真实处理核，不再对 SW 源做纯结构钉）；SW 侧只保留
// chrome.runtime.onMessage 接线与 swGen 生成（gen 由调用方传入）。
// K4 冻结面：五消息名 / 请求字段 / 返回值形状 / 幂等（未知 commit 关联 committed:0、重复
// invalidate 0）/ 失败码（stale-generation / dup-stage / no-staging）——详见 TRD §3.2 四消息表。
import { NA_DELIVERY_MESSAGES } from './nav-contracts.js';

export function createNaDeliveryHub({ ledger, gen, stageByToolUse } = {}) {
  if (!ledger || typeof ledger.resolveDeliveredRef !== 'function') throw new Error('createNaDeliveryHub：需要一份 createDeliveryLedger 账本');
  const swGen = String(gen ?? '');
  const byToolUse = stageByToolUse instanceof Map ? stageByToolUse : new Map();
  // na.* 消息的 swGen 核对：请求带 swGen 且与本实例不符 → 'stale-generation'（不执行不回显内容）。
  // 不带 swGen（旧调用方 / 单测直驱）按当前实例核对
  const naGenOk = (req) => !(req && req.swGen != null && String(req.swGen) !== swGen);

  // na.* 消息入口：返回响应对象（调用方原样 sendResponse）；不认识的 msg.type 返回 null（调用方继续走别的分支）。
  // msg 形状 { type, params }；hello 不带 params
  const handle = (msg) => {
    if (msg?.type === NA_DELIVERY_MESSAGES.hello) {
      // 就绪握手：请求-响应对确认当前代次——UI 消费前必经，禁止凭 storage 旧戳判断就绪
      return { ok: true, swGen, ready: true };
    }
    if (msg?.type === NA_DELIVERY_MESSAGES.stage) {
      const p = msg?.params || {};
      if (!naGenOk(p)) return { ok: false, code: 'stale-generation' };
      const staged = ledger.stageSnapshot(String(p.taskId ?? ''), p.batchId, p.snapshotId, p.identity, p.entries);
      return staged.ok === false
        ? { ok: false, code: String(staged.code || 'dup-stage') }
        : { ok: true, swGen, stagingId: staged.stagingId };
    }
    if (msg?.type === NA_DELIVERY_MESSAGES.commit) {
      const p = msg?.params || {};
      if (!naGenOk(p)) return { ok: false, code: 'stale-generation' };
      if (p.toolUseId != null) {
        // 桥链提交（反向 op 转发）：tool_use_id → staging 关联。B07②：显式核对任务与成功回执——
        // 只有 p.ok === true 且请求 taskId 与 staging 关联一致才提交；ok 缺失 / ok=false / 任务不符
        // 一律丢弃 staging（证据不足一律拒绝授权），关联记录消费（重复提交按未知关联幂等收口）
        const rec = byToolUse.get(String(p.toolUseId));
        if (!rec) return { ok: true, swGen, committed: 0 }; // 未知关联（已超限淘汰/重复提交）按幂等收口
        byToolUse.delete(String(p.toolUseId));
        if (String(p.taskId ?? '') !== String(rec.taskId ?? '')) {
          // 任务不符：提交方对「这是哪个任务的交付」与快照时不一致——关联不可信，staging 丢弃
          return { ok: true, swGen, committed: 0, discarded: ledger.discardStaging(rec.taskId, rec.batchId).discarded };
        }
        return p.ok !== true
          ? { ok: true, swGen, committed: 0, discarded: ledger.discardStaging(rec.taskId, rec.batchId).discarded }
          : { ...ledger.commitDelivery(rec.taskId, rec.batchId, rec.entryIds, null), swGen };
      }
      const r = ledger.commitDelivery(String(p.taskId ?? ''), p.batchId, p.deliveredEntryIds, p.generation);
      return r.ok === false
        ? { ok: false, code: String(r.code || 'no-staging') }
        : { ok: true, swGen, committed: r.committed, rejected: r.rejected };
    }
    if (msg?.type === NA_DELIVERY_MESSAGES.invalidate) {
      const p = msg?.params || {};
      // 幂等：重复 invalidate 同 scope 返回 0（账已清）
      return naGenOk(p)
        ? { ok: true, swGen, invalidated: ledger.invalidateDelivery(String(p.taskId ?? ''), p.scope, p.generation).invalidated }
        : { ok: false, code: 'stale-generation' };
    }
    if (msg?.type === NA_DELIVERY_MESSAGES.verify) {
      // 执行前权威判定：externalRef 不在 SW 交付集或代次不符 → 拒绝（不回显条目内容）
      const p = msg?.params || {};
      if (!naGenOk(p)) return { ok: false, code: 'stale-generation', reason: 'sw-generation' };
      const r = ledger.resolveDeliveredRef(String(p.taskId ?? ''), p.externalRef, p.expectedIdentity);
      return r.ok === false
        ? { ok: false, code: String(r.code), reason: String(r.reason), message: String(r.message || '') }
        : { ok: true, swGen, entry: { entryId: r.entryId, externalRef: r.externalRef, tabId: r.tabId, docGen: r.docGen, documentId: r.documentId, snapGen: r.snapGen, innerN: r.innerN, token: r.token } };
    }
    return null;
  };

  // 桥链 do 前权威判定（naVerifyForBridge）：params.na（refContractV1 生效）在位时，模型引用的
  // 外部整数必须能在 SW 交付集里解析，且 tabId 复核通过——解析失败结构化抛错（不注入）。
  // 解析成功回完整解析记录（token = 真实页内 omx-<innerN>，页内 token 不暴露给模型，注入用它；
  // externalRef = 任务内外部整数，do 回执带回桥侧换算文本）。桥侧 ref 经 omxRefOf 归一成
  // 'omx-<外部整数>' 形状（模型引用 '#12' → 'omx-12'）——前缀剥掉再当外部整数解析
  const verifyForBridge = (params) => {
    const na = params && params.na;
    const taskId = na && na.taskId != null ? String(na.taskId) : '';
    const ref = String(params?.ref ?? '').replace(/^#?(omx-)?/, '').trim();
    const external = /^\d+$/.test(ref) ? Number(ref) : NaN;
    const expected = { tabId: Number(params?.tabId) };
    // 桥链 do params 的 na 镜像快照回执的 na（含 swGen）——代次核对读 na.swGen（params 顶层
    // 只有 ref / tabId / na；na.* 消息的 params 顶层 swGen 是另一条入口，hub.handle 已核）。
    // B07③：swGen 必带必符——缺失 / 空串 / 不符都拒绝。SW 重建后外部编号重新从 1 分配，
    // 缺 swGen 就证明不了请求出自本代快照链，旧审批不得解析到新代次重新分配的编号（fail-closed）。
    // R2-06③：toolUseId 同口径必带——缺了就证明不了这次 do 出自哪个 tool_use 的交付链，
    // 身份证据不足按 cap-missing 拒绝（与 B06 缺身份要素同一码，注入前 fail-closed）
    if (na && (na.toolUseId == null || String(na.toolUseId) === '')) {
      const e = new Error('缺少身份关联（toolUseId 缺失），为防无证据执行已拒绝');
      e.code = 'cap-missing';
      throw e;
    }
    if (na && (na.swGen == null || String(na.swGen) === '' || String(na.swGen) !== swGen)) {
      const e = new Error('SW 已换代，请重新 page_snapshot_interactive');
      e.code = 'stale-generation';
      e.reason = 'sw-generation';
      throw e;
    }
    const r = ledger.resolveDeliveredRef(taskId, Number.isInteger(external) ? external : -1, expected);
    if (r.ok === false) { // 成功记录无 ok 字段（resolveDeliveredRef 约定：失败才带 ok:false）
      const e = new Error(r.message || '编号未交付');
      e.code = r.code; // 'not-delivered' | 'stale-generation'
      e.reason = r.reason; // 'ref-unknown' | 'tab-changed' | 'doc-changed' | 'elem-replaced'
      throw e;
    }
    return r; // 解析记录（token 真实页内 token；externalRef 任务内外部整数）
  };

  return { handle, verifyForBridge, swGen, ledger };
}
