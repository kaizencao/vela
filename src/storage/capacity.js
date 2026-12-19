// 存储容量与「未保存」标记（第十九轮，TRD §4.6 / GB-1 写满时不丢内容）。
// 四件事：
//   1. 文案与常量：横幅 / 按钮文字是 TRD 固定原文（单测逐字钉住）；重试间隔 30s、
//      防抖 200ms、提示阈值 0.8、session 键前缀 omUnsaved:、配额兜底 10MB。
//   2. getStorageUsage()：已用字节 / 配额 / 占比。getBytesInUse(null) 优先，缺 API 时
//      get(null) 自算（键名 + 值 JSON 字节数）；QUOTA_BYTES 缺失按 chrome.storage.local
//      默认配额算。读失败按 0 算（提示自然不出现），绝不炸。
//   3. createUnsavedMarks()：会话「未保存」标记（内存 Map + chrome.storage.session 镜像，
//      键 omUnsaved:<对话 id>、值 { at }）。session 配额与 local 互不相干，local 写满不
//      影响镜像；session 读写失败只留内存标记，尽力而为。跨视图经 session 互见（事件
//      即时 + refresh 初读），页面重载后标记仍在（浏览器会话内）；浏览器重启即清。
//   4. listConversationSizes()：设置页清理列表的数据——全部会话记录按记录字节降序。
// 零依赖、不碰 DOM / chrome.storage 之外的浏览器全局，Node 单测可直接 import。

// ---- TRD 固定原文（验收钉死，改一个字测试就红）----
export const UNSAVED_BANNER_TEXT = '未保存：存储已满，先导出或删除旧会话';
export const UNSAVED_EXPORT_LABEL = '导出这个对话';
export const UNSAVED_SETTINGS_LABEL = '去设置清理';
export const SAVED_TOAST = '已保存';
// 自己的提示（非 TRD 原文）：横幅「去设置清理」点了但页面没开出来时兜底
export const UNSAVED_SETTINGS_FAIL_TOAST = '没能打开设置页';

// ---- 行为常量 ----
export const RETRY_INTERVAL_MS = 30_000; // 存在未保存会话期间每 30 秒兜底重试一拍
export const RETRY_DEBOUNCE_MS = 200; // storage.onChanged 触发的重试防抖
export const CAPACITY_WARN_RATIO = 0.8; // 用量占比提示阈值（80%）
export const UNSAVED_PREFIX = 'omUnsaved:'; // chrome.storage.session 键前缀
export const FALLBACK_QUOTA_BYTES = 10 * 1024 * 1024; // QUOTA_BYTES 读不到按 local 默认配额算

// 80% 提示文案（要求含「存储」与百分比数字；pct 为整数 0-100）
export const capacityHintText = (pct) => `存储已用 ${pct}%，快满了，建议导出或删除旧会话`;
// 写满（有未保存会话）时容量提示强制换成这句
export const CAPACITY_FULL_HINT_TEXT = '存储已写满：有内容还没存上，导出或删除旧会话后会自动重试';

// ---- session 键助手 ----
export function unsavedKey(convId) {
  return UNSAVED_PREFIX + convId;
}
export function isUnsavedKey(key) {
  return typeof key === 'string' && key.startsWith(UNSAVED_PREFIX);
}
export function convIdOfUnsavedKey(key) {
  return isUnsavedKey(key) ? key.slice(UNSAVED_PREFIX.length) : '';
}

// 阈值判定（含边界：正好 0.8 算满）。UI 两处（聊天页提示 / 设置页进度条）共用一份口径。
export function isCapacityWarn(ratio) {
  return Number(ratio) >= CAPACITY_WARN_RATIO;
}

// ---- 用量读取 ----
export async function getStorageUsage() {
  let local = null;
  try { local = globalThis.chrome?.storage?.local || null; } catch { /* 上下文失效 */ }
  const quota = local && Number(local.QUOTA_BYTES) > 0 ? Number(local.QUOTA_BYTES) : FALLBACK_QUOTA_BYTES;
  let used = 0;
  try {
    if (local && typeof local.getBytesInUse === 'function') {
      used = Number(await local.getBytesInUse(null)) || 0;
    } else if (local && typeof local.get === 'function') {
      const all = await local.get(null);
      for (const [k, v] of Object.entries(all || {})) used += k.length + JSON.stringify(v ?? null).length;
    }
  } catch { used = 0; } // 读不到按 0：提示不出现，绝不炸
  return { used, quota, ratio: quota > 0 ? used / quota : 0 };
}

// ---- 「未保存」标记 ----
// onChange(id, present)：本视图自己的 mark / clear、别的视图经 session 事件、refresh 初读
// 都会触发；本视图自己写 session 引起的回声事件被内存比对幂等吸收，不会重复触发。
export function createUnsavedMarks({ onChange } = {}) {
  const map = new Map(); // convId → { at }
  const session = () => { try { return globalThis.chrome?.storage?.session || null; } catch { return null; } };
  const parseAt = (v) => {
    const at = Number(v && typeof v === 'object' ? v.at : NaN);
    return Number.isFinite(at) ? { at } : null;
  };

  // 跨视图：别的界面标记 / 清除经 session 事件即时进内存（形状不对的垃圾值不动内存——
  // 本扩展只会写 { at } 形状，垃圾值不认）
  try {
    session()?.onChanged?.addListener((changes) => {
      for (const [k, ch] of Object.entries(changes || {})) {
        if (!isUnsavedKey(k)) continue;
        const id = convIdOfUnsavedKey(k);
        if (ch.newValue === undefined) {
          if (!map.has(id)) continue;
          map.delete(id);
          onChange?.(id, false);
        } else {
          const rec = parseAt(ch.newValue);
          if (!rec || map.has(id)) continue;
          map.set(id, rec);
          onChange?.(id, true);
        }
      }
    });
  } catch { /* 事件源不可用：只剩本视图内存标记 */ }

  // 初读：重载后 / 新开视图把 session 里还在的标记装进内存
  async function refresh() {
    const sess = session();
    if (!sess?.get) return;
    try {
      const all = await sess.get(null);
      for (const [k, v] of Object.entries(all || {})) {
        if (!isUnsavedKey(k)) continue;
        const rec = parseAt(v);
        if (rec) map.set(convIdOfUnsavedKey(k), rec);
      }
    } catch { /* session 不可用：内存标记照旧 */ }
  }

  function mark(convId) {
    const id = String(convId || '');
    if (!id || map.has(id)) return;
    map.set(id, { at: Date.now() }); // 重复标记幂等：已有条目不覆盖首次时间
    try {
      session()?.set({ [unsavedKey(id)]: map.get(id) })?.catch(() => { /* session 写失败：只留内存标记 */ });
    } catch { /* 上下文失效 */ }
    onChange?.(id, true);
  }

  function clear(convId) {
    const id = String(convId || '');
    if (!id || !map.has(id)) return;
    map.delete(id);
    try {
      session()?.remove(unsavedKey(id))?.catch(() => { /* 尽力而为 */ });
    } catch { /* 上下文失效 */ }
    onChange?.(id, false);
  }

  const has = (convId) => map.has(String(convId || ''));
  const ids = () => [...map.keys()];
  return { mark, clear, has, ids, refresh };
}

// ---- 设置页清理列表的数据 ----
// 全部会话记录按记录字节降序。垃圾键 / 顺序索引 / 旧表不算会话记录；标题缺省「（无标题）」。
// 记录键就是会话 id 本身（第十七轮起 conv:<id>，recordKey 对带前缀 id 原样返回），删除时
// 直接把 id 交给 deleteConversation 即可。读失败返回空列表，绝不炸。
export async function listConversationSizes() {
  let local = null;
  try { local = globalThis.chrome?.storage?.local || null; } catch { /* 上下文失效 */ }
  if (!local?.get) return [];
  try {
    const all = await local.get(null);
    const rows = [];
    for (const [k, v] of Object.entries(all || {})) {
      if (!k.startsWith('conv:') || !v || typeof v !== 'object') continue;
      rows.push({
        id: k,
        title: typeof v.title === 'string' && v.title ? v.title : '（无标题）',
        bytes: JSON.stringify(v).length,
      });
    }
    rows.sort((a, b) => b.bytes - a.bytes);
    return rows;
  } catch {
    return [];
  }
}
