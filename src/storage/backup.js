// 备份 / 恢复的纯函数层（第二十轮，TRD §3.7）。备份文件形状（TRD 固定）：
//   { format:'vela-conversations', version:1, exportedAt:<毫秒>, appVersion, count, conversations:[] }
// 只含会话记录原样（结构不增不删字段）；API Key 与 bridge token 存在另一个键（llmSettings）里，
// 结构上就进不来，生成时再做一遍递归剔除当第二道保险——字段名像密钥的一律剔除。
// 本文件零依赖、不碰 chrome / DOM，Node 单测可直接 import；恢复的存储层执行在
// conversations.js 的 restoreFromBackup（持 'vela-migration' 全局锁），本文件只出纯函数。

export const BACKUP_FORMAT = 'vela-conversations';
export const BACKUP_VERSION = 1;

// 解析失败的固定文案（面板状态行直接显示；单测逐字钉住）
export const INVALID_BACKUP_TEXT = '不是有效的 Vela 备份文件';

// 字段名像密钥的键：递归剔除。匹配字段名，不看值——凡长得像密钥的字段一律不进备份
export const SECRET_KEY_RE = /api[-_]?key|token|secret|password|passwd|credential|auth/i;

// 恢复完成的固定文案（TRD：逐字「已导入 {n} 个会话，跳过 {m} 个」；
// n = 插入 + 更新，m = 跳过，含本机不更旧与坏条目）。纯函数便于单测钉值。
export function restoreDoneText(n, m) {
  return `已导入 ${n} 个会话，跳过 ${m} 个`;
}

// 递归遍历（对象 / 数组逐层），剔除字段名命中 SECRET_KEY_RE 的键。会话记录本就是
// 序列化过的纯 JSON 数据，clone 后丢原型无影响。
function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) continue; // 像密钥的字段名：整键剔除（值也不进备份）
      out[k] = redactSecrets(v);
    }
    return out;
  }
  return value;
}

/**
 * 生成备份对象。conversations 传 loadConversations() 的全量记录；appVersion 由调用方
 * 从扩展 manifest 取当前版本（不写死），now 传毫秒时间戳（参数化便于单测）。
 * @param {Array<object>} conversations
 * @param {{ appVersion: string, now: number }} opts
 */
export function buildBackup(conversations, { appVersion, now } = {}) {
  const list = Array.isArray(conversations) ? conversations : [];
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: Number(now) || 0,
    appVersion: String(appVersion ?? ''),
    count: list.length,
    conversations: redactSecrets(list),
  };
}

/**
 * 备份文件名：vela-backup-YYYY-MM-DD-HH-mm.json（本地时间补零，如 vela-backup-2026-12-20-06-45.json）。
 * @param {Date|number} date Date 实例或毫秒时间戳
 */
export function backupFileName(date) {
  const d = date instanceof Date ? date : new Date(date);
  const p2 = (n) => String(n).padStart(2, '0');
  return `vela-backup-${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}-${p2(d.getHours())}-${p2(d.getMinutes())}.json`;
}

/**
 * 解析备份文本。format / version / conversations 任一不符即抛 INVALID_BACKUP_TEXT；
 * 条目缺非空字符串 id 的视为坏条目：不进结果、只计数（恢复面板把 badCount 并进「跳过」）。
 * @param {string} text
 * @returns {{ conversations: Array<object>, badCount: number, exportedAt: number, appVersion: string, count: number }}
 */
export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(String(text));
  } catch {
    throw new Error(INVALID_BACKUP_TEXT); // 连 JSON 都不是：同一句友好文案
  }
  if (
    !data || typeof data !== 'object' || Array.isArray(data)
    || data.format !== BACKUP_FORMAT || data.version !== BACKUP_VERSION
    || !Array.isArray(data.conversations)
  ) {
    throw new Error(INVALID_BACKUP_TEXT);
  }
  const conversations = [];
  let badCount = 0;
  for (const c of data.conversations) {
    if (c && typeof c === 'object' && typeof c.id === 'string' && c.id) conversations.push(c);
    else badCount++;
  }
  return {
    conversations,
    badCount,
    exportedAt: Number(data.exportedAt) || 0,
    appVersion: typeof data.appVersion === 'string' ? data.appVersion : '',
    count: Number(data.count) || 0,
  };
}

/**
 * 按新旧合并（纯函数，只合并不删除——本机有、备份没有的一律不动）：
 *   备份有、本机无 → inserted；两边都有 → updatedAt 新者胜（缺 updatedAt 按 0，与迁移
 *   conversations.js:119 同口径；相等算本机新）；其余跳过。
 * 坏条目（缺非空字符串 id）跳过并计数；备份内重复 id 只留 updatedAt 新的一份（另一份计跳过）。
 * @param {Array<object>} current 本机现记录
 * @param {Array<object>} incoming 备份里的记录
 * @returns {{ inserted: Array<object>, updated: Array<object>, skipped: number }}
 */
export function mergeConversations(current, incoming) {
  const cur = Array.isArray(current) ? current : [];
  const inc = Array.isArray(incoming) ? incoming : [];
  const curById = new Map();
  for (const c of cur) {
    if (c && typeof c === 'object' && typeof c.id === 'string' && c.id) curById.set(c.id, c);
  }
  let skipped = 0;
  const incById = new Map();
  for (const c of inc) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !c.id) { skipped++; continue; } // 坏条目
    const prev = incById.get(c.id);
    if (!prev) { incById.set(c.id, c); continue; }
    skipped++; // 重复 id：两份只留一份，总有一份不导入
    if ((Number(c.updatedAt) || 0) > (Number(prev.updatedAt) || 0)) incById.set(c.id, c);
  }
  const inserted = [];
  const updated = [];
  for (const [id, rec] of incById) {
    const curRec = curById.get(id);
    if (!curRec) { inserted.push(rec); continue; }
    if ((Number(rec.updatedAt) || 0) > (Number(curRec.updatedAt) || 0)) updated.push(rec);
    else skipped++; // 本机不更旧（相等算本机新）：跳过
  }
  return { inserted, updated, skipped };
}
