// 会话存储：分键存储（TRD §3.6 / §4.7）。旧实现是单键整表（`conversations` 一个键存全部会话，
// 每次 save 整表重写），现在一个会话一个键：
//   conv:<id>            单个会话的完整记录（会话 id 本身就是 conv:<uuid>，直接当记录键用；
//                        记录结构与旧整表里的元素完全一致，字段一个不增不删）
//   conversations.index  会话 id 数组，顺序 = 侧栏顺序
//   conversations        旧整表键：只在本轮升级的迁移期存在，逐条搬空后删除
// 对外函数（loadConversations / saveConversations / updateConversation / deleteConversation
// / restoreFromBackup）：前四个名字、参数、返回语义与旧单键版完全一致，调用方（chat-ui）无感；
// restoreFromBackup 是第二十轮（TRD §3.7）新增的备份恢复入口。
//
// saveConversations 差量写：存储层自己比较上次存过的内容（模块级缓存 saved，每个 JS 上下文一份），
// 只写新建的、删掉的、内容变了的会话，不再整表重写；语义与旧整表 last-writer-wins 等价——
// 传入的 list 就是真值，不在 list 里的 id = 删除，内容相同 = 跳过。内容比较用 JSON 串逐字节比。
// 多视图并发的「占用」治理是下一轮的事，本轮的并发语义与今天相同（整表 last-writer-wins）。

import { mergeConversations } from './backup.js';

const INDEX_KEY = 'conversations.index';
const OLD_KEY = 'conversations';
const MIGRATION_LOCK = 'vela-migration'; // 迁移 + 恢复「只能一个界面做」的全局 Web Lock
const GET_BATCH = 500;                   // load 分批取记录：chrome.storage.local.get 收数组，一批 ≤500 键，不全表读

// 上次存过 / 读过的内容（id → JSON 串），差量写的比较基准。load / save / update / delete 都维护它。
const saved = new Map();

export const recordKey = (id) => {
  const s = String(id);
  // 会话 id 本身带 conv: 前缀，直接当记录键；异常形状的 id 补前缀，防撞 conversations.index 等别的键
  return s.startsWith('conv:') ? s : `conv:${s}`;
};

// index 只认非空字符串 id 并去重（保留首现位置）；损坏形状当空表算，由自愈 / 迁移补齐
function sanitizeIndex(v) {
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  const out = [];
  for (const x of v) {
    if (typeof x !== 'string' || !x || seen.has(x)) continue;
    seen.add(x);
    out.push(x);
  }
  return out;
}

// Web Locks 是并发优化不是正确性依赖（正确性靠迁移逐条读回核对兜底）：环境里没有
// navigator.locks（个别假测试环境）就降级为不持锁直接做，功能不炸。
async function withLock(name, fn) {
  if (typeof navigator === 'undefined' || !navigator.locks || !navigator.locks.request) return fn();
  return navigator.locks.request(name, fn);
}

async function getIndex() {
  const o = await chrome.storage.local.get(INDEX_KEY);
  return sanitizeIndex(o[INDEX_KEY]);
}

// 按批取记录（≤500 键一次），返回 id → 记录。按 index 的 id 精确取键，不 get(null) 全读。
async function getRecordsByIds(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += GET_BATCH) {
    const slice = ids.slice(i, i + GET_BATCH);
    const o = await chrome.storage.local.get(slice.map(recordKey));
    for (const id of slice) {
      if (o[recordKey(id)] !== undefined) out.set(id, o[recordKey(id)]);
    }
  }
  return out;
}

// 把一批 id 从旧整表里拿掉：迁移卡住时的删除 / 差量删除兜底，防「删了的会话被旧表归并复活」。
// best-effort：只在旧表还在且确实含有目标时动手；拿迁移锁重读再写，避免与并行迁移互相覆盖；
// 失败不打扰调用方（旧表还在时下次加载的迁移 / 归并路径照常处理）。
async function purgeFromOldTable(ids) {
  try {
    const idSet = new Set(ids);
    const list = (await chrome.storage.local.get(OLD_KEY))[OLD_KEY];
    if (!Array.isArray(list) || !list.length) return;
    if (!list.some((c) => c && typeof c === 'object' && idSet.has(c.id))) return;
    await withLock(MIGRATION_LOCK, async () => {
      const again = (await chrome.storage.local.get(OLD_KEY))[OLD_KEY];
      if (!Array.isArray(again)) return;
      const next = again.filter((c) => !(c && typeof c === 'object' && idSet.has(c.id)));
      if (next.length === again.length) return;
      if (next.length) await chrome.storage.local.set({ [OLD_KEY]: next });
      else await chrome.storage.local.remove(OLD_KEY);
    });
  } catch { /* 兜底失败无妨 */ }
}

// 迁移（§4.7）：旧整表键有数据才迁移。持全局锁（迁移 + 恢复「只能一个界面做」），锁下重读旧表
// （别的界面可能已搬完）。逐条：写 conv:<id>（index 缺则与记录同一次 set）→ 读回核对内容逐字节
// 一致 → 才从旧表拿掉这一条（重写旧表少这一条）。不许整表复制——chrome.storage.local 配额 10MB
// （manifest 没有 unlimitedStorage），大会话放不下两份，逐条搬任何时刻只多一条的空间。
// 两处都有（上次中断留下的）：留 updatedAt 新的那个，然后照常从旧表拿掉。
// 单条写入失败（配额 / 损坏）：核对不过或 set 抛错 → 停在那条、旧表不动、本函数正常返回
// （不抛给调用方），下次加载从头检查会续搬。
async function ensureMigration() {
  try {
    const first = (await chrome.storage.local.get(OLD_KEY))[OLD_KEY];
    if (!Array.isArray(first)) return; // 无旧表；损坏形状不识别就不动它
    if (!first.length) { await chrome.storage.local.remove(OLD_KEY); return; } // 上次搬空后残留的空键
    await withLock(MIGRATION_LOCK, async () => {
      const oldList = (await chrome.storage.local.get(OLD_KEY))[OLD_KEY];
      if (!Array.isArray(oldList)) return;
      if (!oldList.length) { await chrome.storage.local.remove(OLD_KEY); return; } // 锁下重读：别的界面可能已搬完
      const index = await getIndex();
      const known = new Set(index);
      let remaining = oldList;
      while (remaining.length) {
        const conv = remaining[0];
        if (!conv || typeof conv !== 'object' || typeof conv.id !== 'string' || !conv.id) {
          // 损坏条目迁移不了：照常从旧表拿掉，不拦后面的
          remaining = remaining.slice(1);
          if (remaining.length) await chrome.storage.local.set({ [OLD_KEY]: remaining });
          else await chrome.storage.local.remove(OLD_KEY);
          continue;
        }
        const key = recordKey(conv.id);
        // 两处都有：留 updatedAt 新的（缺 updatedAt 当 0）
        let keep = conv;
        const ex = (await chrome.storage.local.get(key))[key];
        if (ex && typeof ex === 'object' && (Number(ex.updatedAt) || 0) >= (Number(conv.updatedAt) || 0)) keep = ex;
        const needIndex = !known.has(conv.id);
        try {
          if (needIndex) {
            known.add(conv.id);
            index.push(conv.id);
            await chrome.storage.local.set({ [key]: keep, [INDEX_KEY]: index }); // 记录 + 顺序索引同一次 set
          } else {
            await chrome.storage.local.set({ [key]: keep });
          }
          // 读回核对：逐字节一致才动旧表
          const back = (await chrome.storage.local.get(key))[key];
          if (JSON.stringify(back) !== JSON.stringify(keep)) throw new Error('migrate-verify-failed');
        } catch {
          return; // 停在那条：旧表不动，已搬的不回滚，下次加载从头检查续搬
        }
        // 从旧表拿掉这一条（重写旧表少这一条；空了就删键）
        remaining = remaining.slice(1);
        if (remaining.length) await chrome.storage.local.set({ [OLD_KEY]: remaining });
        else await chrome.storage.local.remove(OLD_KEY);
      }
    });
  } catch { /* 迁移任何异常都不打断加载：旧表还在时归并路径照常让用户看到会话 */ }
}

export function uuid() {
  return crypto.randomUUID();
}

export function newConversation(title) {
  return {
    id: `conv:${uuid()}`,
    title: title || '新对话',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    items: [],
  };
}

export function newUserItem(conversationId, content, parentItemId = '') {
  return {
    id: `msg:${uuid()}`,
    conversationId,
    type: 'question',
    parentItemId,
    content,
    createdAt: Date.now(),
  };
}

export function newAssistantItem(conversationId, parentItemId, model) {
  return {
    id: `msg:${uuid()}`,
    conversationId,
    type: 'answer',
    parentItemId,
    content: '',
    model: model || '',
    createdAt: Date.now(),
    stopped: false,
    error: '',
  };
}

// 每次加载先跑迁移检查（§4.7），再走读路径：读 index → 按批取 conv:<id> 键 →
// 旧表还在（迁移没走完）时按 id 归并（两处都有留 updatedAt 新的；旧表在迁移完成前始终是可读真源）→
// 自愈：index 里有、记录缺失的 id 自动剔除（删除两步被打断的修复），记录在、index 缺的补进尾部。
export async function loadConversations() {
  await ensureMigration();
  const o = await chrome.storage.local.get([INDEX_KEY, OLD_KEY]);
  const rawIndex = o[INDEX_KEY];
  let index = sanitizeIndex(rawIndex);
  let indexDirty = Array.isArray(rawIndex) ? JSON.stringify(rawIndex) !== JSON.stringify(index) : rawIndex !== undefined;
  const recs = await getRecordsByIds(index);
  // index 键在、清完却空、又不是本来就该空的空数组 → 内容损坏：防御性全量扫一遍，把
  // 「记录在、index 缺」的孤儿记录补进尾部。get(null) 只走这一条修复路，常规读路径仍按 index 精确取键。
  if (rawIndex !== undefined && rawIndex !== null && index.length === 0 && !(Array.isArray(rawIndex) && rawIndex.length === 0)) {
    const all = await chrome.storage.local.get(null);
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith('conv:') && v && typeof v === 'object' && typeof v.id === 'string' && v.id && !index.includes(v.id)) {
        index.push(v.id);
        recs.set(v.id, v);
        indexDirty = true;
      }
    }
  }
  let persistIndex = indexDirty ? [...index] : null; // 归并把旧表 id 补进尾部只是本次显示用，不落盘（旧表仍是真源）
  const oldList = Array.isArray(o[OLD_KEY]) ? o[OLD_KEY] : [];
  for (const conv of oldList) {
    if (!conv || typeof conv !== 'object' || typeof conv.id !== 'string' || !conv.id) continue;
    const cur = recs.get(conv.id);
    if (!cur || typeof cur !== 'object' || (Number(conv.updatedAt) || 0) > (Number(cur.updatedAt) || 0)) recs.set(conv.id, conv);
    if (!index.includes(conv.id)) index.push(conv.id); // 记录在（旧表里）、index 缺的补进尾部
  }
  const healed = index.filter((id) => recs.has(id)); // index 里有、记录缺失（旧表也没有）的剔除
  if (healed.length !== index.length) {
    index = healed;
    persistIndex = [...index];
  }
  if (persistIndex) {
    try { await chrome.storage.local.set({ [INDEX_KEY]: persistIndex }); } catch { /* 自愈写失败下次再修 */ }
  }
  for (const [id, rec] of recs) saved.set(id, JSON.stringify(rec));
  return index.map((id) => recs.get(id));
}

// 差量写：只写新建 / 内容变化的记录；删掉的单独 remove；没有任何变化的列表一次写都不发生。
// 第十九轮（TRD §4.6 / GB-1 写满时不丢内容）改成逐条写、失败隔离：
//   - 单条失败（写满 / 存储损坏）不拦后面的条目——旧实现整批一次 set，写满时全批失败，
//     「这一轮后面所有会话的保存」跟着作废；
//   - 基线（saved）只在对应记录真正落盘成功后前进——旧实现 await 前就 saved.set，失败后
//     基线假装已存，后续差量把这些记录当「没变化」跳过，静默永久丢失；
//   - 失败的 id 以 { savedIds, failedIds } 结构化返回，上层据此标「未保存」并自动重试；
//     不读返回值的调用方语义不变（仍不抛错）。
// 新会话（id 不在存储 index 里）的记录与顺序索引同一次 set 原子落盘（防「记录在、index 缺」
// 的孤儿——孤儿只在加载自愈里被捡回；同 updateConversation 的兜底路径）；已有记录单独写。
// 整体只可能从开头的 getIndex 抛错（storage.get 都失败了，存储层整个不可用），其余一律收进
// failedIds / 静默重试。
export async function saveConversations(list) {
  const arr = Array.isArray(list) ? list : [];
  const valid = arr.filter((c) => c && typeof c === 'object' && typeof c.id === 'string' && c.id);
  const listIds = new Set(valid.map((c) => c.id));
  const storedIndex = await getIndex();
  // 不在 list 里的 id = 删除：以存储里的 index（别的视图可能增删过）和本上下文上次写过的为准
  const removeIds = [...new Set([...storedIndex, ...saved.keys()])].filter((id) => !listIds.has(id));
  const newIndex = valid.map((c) => c.id);
  const indexChanged = JSON.stringify(newIndex) !== JSON.stringify(storedIndex);
  const savedIds = [];
  const failedIds = [];
  let indexWritten = false; // 新会话的原子 set 里带上了最终 index，落定即不必再单独写
  for (const c of valid) {
    const json = JSON.stringify(c);
    if (saved.get(c.id) === json) continue; // 内容相同 = 跳过
    const key = recordKey(c.id);
    try {
      if (storedIndex.includes(c.id) || saved.has(c.id)) {
        await chrome.storage.local.set({ [key]: c });
      } else {
        // 新会话：记录 + 顺序索引同一次 set（原子）
        await chrome.storage.local.set({ [key]: c, [INDEX_KEY]: newIndex });
        indexWritten = true;
      }
      saved.set(c.id, json); // 基线只在真正落盘成功后前进
      savedIds.push(c.id);
    } catch {
      failedIds.push(c.id); // 写满 / 损坏：本条失败，后面的条目照常试（可能更小写得进）
    }
  }
  // 只是换序 / 删（没有新键搭车落 index）时单独写一次 index；失败也不拦删除（释放空间的
  // 操作照做，失败的下一次差量写再补）
  if (indexChanged && !indexWritten) {
    try { await chrome.storage.local.set({ [INDEX_KEY]: newIndex }); } catch { /* 下次保存再试 */ }
  }
  if (removeIds.length) {
    // 先落记录 + index（真值），再删多余的记录键：中途被打断最多留下「index 已删、记录还在」——
    // 加载自愈会补进尾部，数据不丢；反过来先删会丢刚写入的内容。基线先清：remove 万一失败，
    // 下次差量会把「不在 list 里」的判定再走一遍（removeIds 以存储 index 为准），重试删除
    for (const id of removeIds) saved.delete(id);
    try { await chrome.storage.local.remove(removeIds.map(recordKey)); } catch { /* 下次保存再试 */ }
    try { await purgeFromOldTable(removeIds); } catch { /* 旧表清理尽力而为 */ } // 旧表还在（迁移卡住）时顺带拿掉，防归并复活
  }
  return { savedIds, failedIds };
}

// 单键原子追加一帧（§3.6）：只读写 conv:<id> 一个键，读写期间 navigator.locks.request
// （锁名含会话 id）挡并发。照旧写 updatedAt = Date.now()；顺手保证该 id 在 index 里
// （不在就与记录同一次 set 追加）——新建会话经 saveConversations 走，这条是 update 兜底的防御路径。
export async function updateConversation(convId, fn) {
  if (typeof convId !== 'string' || !convId || typeof fn !== 'function') return null;
  const key = recordKey(convId);
  return withLock(`vela-conv:${convId}`, async () => {
    const o = await chrome.storage.local.get([key, INDEX_KEY]);
    const conv = o[key];
    if (!conv || typeof conv !== 'object') return null; // 照旧：找不到的 id 返回 null
    fn(conv);
    conv.updatedAt = Date.now();
    const index = sanitizeIndex(o[INDEX_KEY]);
    if (index.includes(convId)) {
      await chrome.storage.local.set({ [key]: conv });
    } else {
      index.push(convId);
      await chrome.storage.local.set({ [key]: conv, [INDEX_KEY]: index }); // 记录 + index 同一次 set
    }
    saved.set(convId, JSON.stringify(conv));
    return conv;
  });
}

// 分两步：先删记录键、再改 index；中间被打断由加载自愈兜住（index 指向缺失记录 → 剔除）。
// 旧整表还在（迁移卡住）时顺带把该 id 从旧表拿掉，防下次加载归并把它复活。
export async function deleteConversation(convId) {
  const key = recordKey(convId);
  await chrome.storage.local.remove(key);
  const index = await getIndex();
  if (index.includes(convId)) {
    await chrome.storage.local.set({ [INDEX_KEY]: index.filter((id) => id !== convId) });
  }
  saved.delete(convId);
  await purgeFromOldTable([convId]);
}

export function makeTitle(text) {
  const s = (text || '').replace(/\s+/g, ' ').trim();
  return s.length > 24 ? s.slice(0, 24) + '…' : s || '新对话';
}

// 恢复导入（第二十轮，TRD §3.7）：把备份里的会话按新旧合并进本机存储，只合并不删除。
// 持迁移全局锁（MIGRATION_LOCK，与 ensureMigration / purgeFromOldTable 同一把：迁移 + 恢复
// 「只能一个界面做」），锁下重读 index + 全部现记录再合并——别的界面可能已恢复 / 迁移完，
// 后进锁者以锁内此刻的存储为准，不覆盖先者的结果。两个界面同时恢复时安全。
// 顺序红线：必须先 ensureMigration() 把旧表搬空、再进锁——同一把锁同上下文二次请求会排队
// 死等（Web Locks 不可重入），锁内不得再调 ensureMigration() / loadConversations()。
// 写入（与 saveConversations 同一套口径）：插入 = 记录 + index 追加到末尾同一次 set（逐条原子，
// 任何一条落定后存储都自洽，中途失败不留「index 指向缺失记录」的悬空）；更新 = 单键 set。
// 单条失败（写满 / 存储损坏）不拦后面的条目，failed 计数返回，已导入的不回滚。
// 基线（saved）只在真正落盘成功后前进：恢复后同一上下文的差量写不会把恢复内容重写一遍。
export async function restoreFromBackup(incoming) {
  const arr = Array.isArray(incoming) ? incoming : [];
  await ensureMigration(); // 先搬空旧表（旧表还在时它是可读真源，不能在它旁边另起一份）
  return withLock(MIGRATION_LOCK, async () => {
    const index = await getIndex();
    const recs = await getRecordsByIds(index);
    // index 里的 id 一律算「本机已有」（记录缺失 / 损坏成非对象的用 { id } 占位，updatedAt 按 0）：
    // 备份更新的走单键更新把记录修好，备份更旧的跳过——绝不对已在 index 里的 id 走插入（会重复挂 index）
    const current = index.map((id) => {
      const r = recs.get(id);
      return r && typeof r === 'object' ? r : { id };
    });
    const { inserted, updated, skipped } = mergeConversations(current, arr);
    let imported = 0;
    let failed = 0;
    const nextIndex = [...index];
    for (const rec of inserted) {
      nextIndex.push(rec.id);
      try {
        await chrome.storage.local.set({ [recordKey(rec.id)]: rec, [INDEX_KEY]: [...nextIndex] });
        saved.set(rec.id, JSON.stringify(rec)); // 基线只在真正落盘成功后前进
        imported++;
      } catch {
        nextIndex.pop(); // 这条没写进去：index 回退，下次恢复再试
        failed++;
      }
    }
    for (const rec of updated) {
      try {
        await chrome.storage.local.set({ [recordKey(rec.id)]: rec });
        saved.set(rec.id, JSON.stringify(rec));
        imported++;
      } catch {
        failed++;
      }
    }
    return { imported, skipped, failed };
  });
}
