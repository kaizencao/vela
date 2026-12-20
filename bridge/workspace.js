// 工作区路径解析与上传管道：所有落盘都约束在 baseDir/<workspaceId> 之下。
// 与 session 生命周期解耦——知识库上传可能发生在会话建立之前（还没发过消息）。

import { existsSync, mkdirSync, createWriteStream, unlinkSync, rmSync, readdirSync, statSync, cpSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_WORKSPACE_BASE = join(homedir(), '.vela-bridge', 'workspaces');

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// ~ / ~/ / ~\ 开头展开为用户主目录（fs.check 与 cwdBase 共用）
export function expandTilde(p) {
  return String(p || '').trim().replace(/^~(?=[/\\]|$)/, homedir());
}

// workspaceId 只放行安全字符（conv:<uuid>），杜绝路径段注入；id 里的 ':' 在
// Windows 上是非法文件名字符（ADS 语法），映射为 '-' 作目录段名
function workspaceRootPath({ cwdBase, workspaceId }) {
  if (!workspaceId) throw err('bad-params', '缺少 workspaceId');
  if (!/^[A-Za-z0-9:_-]{1,128}$/.test(workspaceId)) throw err('bad-workspace', 'workspaceId 含非法字符');
  return join(expandTilde(cwdBase) || DEFAULT_WORKSPACE_BASE, workspaceId.replace(/:/g, '-'));
}

// 工作区根 = expandTilde(cwdBase || 默认)/workspaceId，建目录后返回绝对路径
export function resolveWorkspaceRoot({ cwdBase, workspaceId }) {
  const root = workspaceRootPath({ cwdBase, workspaceId });
  mkdirSync(root, { recursive: true });
  return root;
}

// 删除会话工作区（删除会话时调用）。幂等：目录不存在返回 removed:false。
// 删除是破坏性操作，workspaceId 只接受会话 ID 形状（conv: + UUID，即扩展 conversations.js
// 的客户端生成格式）——不是任意安全字符的目录段名，误传别的东西宁可拒绝。
const CONV_ID_SHAPE = /^conv:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function removeWorkspaceRoot({ cwdBase, workspaceId }) {
  if (!CONV_ID_SHAPE.test(String(workspaceId || ''))) {
    throw err('bad-workspace', 'workspaceId 必须是会话 ID 形状（conv:UUID）');
  }
  const root = workspaceRootPath({ cwdBase, workspaceId });
  rmSync(`${root}.snap`, { recursive: true, force: true }); // 快照与工作区一起清理（幂等，不存在则忽略）
  if (!existsSync(root)) return { removed: false };
  rmSync(root, { recursive: true, force: true });
  return { removed: true };
}

// ---- 轮级快照与回滚 ----
// 每 turn 开始前把工作区整棵快照到同级 <root>.snap/<turnKey>/（turnKey 毫秒时间戳），
// 同一工作区只保留最近一个快照（新的落地前先清旧的）。文件总量超上限放弃快照
// （该轮不可回滚）；工作区尚不存在也建空快照——agent 本轮新建的文件照样能整目录删掉。
// 快照随工作区被 removeWorkspaceRoot 清理；回滚成功后快照即清（一次性动作）。

const SNAPSHOT_TOTAL_CAP = 50 * 1024 * 1024;
const TURN_KEY_SHAPE = /^\d{12,16}$/; // 毫秒时间戳形状：防目录段注入

// 段级路径安全：路径段全部来自 readdir（天然不含分隔符），这里仍逐段校验后再 join，
// 与 sanitizeRelPath 同族——还原路径上不允许 ..、分隔符、绝对路径、空字节混进来
function joinInside(base, segments) {
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || /[\\/]/.test(seg) || seg.includes('\0')) {
      throw err('bad-path', `快照路径段非法: ${String(seg).slice(0, 60)}`);
    }
  }
  return join(base, ...segments);
}

function treeBytes(dir) {
  let total = 0;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += treeBytes(p);
    else if (e.isFile()) { try { total += statSync(p).size; } catch { /* 并发消失不计 */ } }
  }
  return total;
}

// 轮前快照。返回 {skipped:false, bytes} 已快照 / {skipped:true, reason, bytes} 放弃（该轮不可回滚）
export function snapshotWorkspaceRoot({ cwdBase, workspaceId, turnKey }) {
  if (!CONV_ID_SHAPE.test(String(workspaceId || ''))) {
    throw err('bad-workspace', 'workspaceId 必须是会话 ID 形状（conv:UUID）');
  }
  if (!TURN_KEY_SHAPE.test(String(turnKey || ''))) throw err('bad-params', 'turnKey 必须是毫秒时间戳');
  const root = workspaceRootPath({ cwdBase, workspaceId });
  const snapRoot = `${root}.snap`;
  const dest = join(snapRoot, String(turnKey));
  if (!existsSync(root)) {
    rmSync(snapRoot, { recursive: true, force: true }); // 同一工作区只留最近一个
    mkdirSync(dest, { recursive: true });
    return { skipped: false, bytes: 0 }; // 空工作区：空快照，回滚时新增全删
  }
  const bytes = treeBytes(root);
  if (bytes > SNAPSHOT_TOTAL_CAP) return { skipped: true, reason: 'too-large', bytes }; // 旧快照原样保留
  rmSync(snapRoot, { recursive: true, force: true }); // 快照落定前不碰旧的：too-large 已在上面返回
  mkdirSync(dest, { recursive: true });
  cpSync(root, dest, { recursive: true });
  return { skipped: false, bytes };
}

// 最近一个快照目录；没有返回 null（形状不符的目录名一律无视）
function latestSnapshotDir(snapRoot) {
  let names = [];
  try {
    names = readdirSync(snapRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && TURN_KEY_SHAPE.test(e.name))
      .map((e) => e.name);
  } catch { return null; }
  if (!names.length) return null;
  names.sort((a, b) => Number(a) - Number(b));
  return join(snapRoot, names[names.length - 1]);
}

// 递归删除「快照里没有」的条目：本轮新增的文件与目录整棵清掉，逐个计数
function pruneAdded(workDir, snapDir, onAdded) {
  let entries = [];
  try { entries = readdirSync(workDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const wp = joinInside(workDir, [e.name]);
    const sp = joinInside(snapDir, [e.name]);
    let snapIsDir = null;
    try { snapIsDir = statSync(sp).isDirectory(); } catch { snapIsDir = null; }
    if (snapIsDir == null || e.isDirectory() !== snapIsDir) {
      rmSync(wp, { recursive: true, force: true });
      onAdded();
      continue;
    }
    if (e.isDirectory()) pruneAdded(wp, sp, onAdded);
  }
}

// 内容与大小都一样就不算「还原」（也不重写，mtime 不动）：restored 计数只收真的恢复的文件
function sameFile(a, b) {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (!sb.isFile() || sa.size !== sb.size) return false;
    return readFileSync(a).equals(readFileSync(b));
  } catch { return false; }
}

// 快照整树放回工作区：修改的覆盖、删除的恢复，逐文件计数（内容没变的跳过不计数）
function copyBack(snapDir, workDir, onRestored) {
  let entries = [];
  try { entries = readdirSync(snapDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory() && !e.isFile()) continue; // 符号链接等特殊条目不回放
    const sp = joinInside(snapDir, [e.name]);
    const wp = joinInside(workDir, [e.name]);
    if (e.isDirectory()) {
      mkdirSync(wp, { recursive: true });
      copyBack(sp, wp, onRestored);
    } else {
      if (sameFile(sp, wp)) continue;
      mkdirSync(dirname(wp), { recursive: true });
      cpSync(sp, wp); // 默认 force：已存在的修改文件原样覆盖
      onRestored();
    }
  }
}

// 回滚：按最近快照还原工作区（本轮新增删除、修改/删除恢复），完成后清掉快照目录。
// 返回 {added, restored}；没有快照抛 no-snapshot。
export function restoreWorkspaceFromSnapshot({ cwdBase, workspaceId }) {
  if (!CONV_ID_SHAPE.test(String(workspaceId || ''))) {
    throw err('bad-workspace', 'workspaceId 必须是会话 ID 形状（conv:UUID）');
  }
  const root = workspaceRootPath({ cwdBase, workspaceId });
  const src = latestSnapshotDir(`${root}.snap`);
  if (!src) throw err('no-snapshot', '没有可回滚的快照');
  let added = 0;
  let restored = 0;
  pruneAdded(root, src, () => { added += 1; });
  copyBack(src, root, () => { restored += 1; });
  rmSync(`${root}.snap`, { recursive: true, force: true });
  return { added, restored };
}

// relPath 清洗：只接受 '/' 分隔的相对路径；拒绝绝对路径、盘符、'..' 段、反斜杠与空字节。
// 段内 Windows 保留字符替换为 '_'，段尾点/空格剥掉（落盘兼容）。
export function sanitizeRelPath(relPath) {
  const raw = String(relPath || '').trim();
  if (!raw) throw err('bad-path', '缺少 relPath');
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('\0')) {
    throw err('bad-path', 'relPath 必须是 / 分隔的相对路径');
  }
  if (/^[A-Za-z]:/.test(raw)) throw err('bad-path', 'relPath 不允许盘符');
  const parts = raw.split('/').map((s) => s.trim()).filter((s) => s && s !== '.');
  if (!parts.length) throw err('bad-path', 'relPath 为空');
  for (const p of parts) {
    if (p === '..') throw err('bad-path', 'relPath 不允许 ..');
  }
  return parts
    .map((p) => p.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') || '_')
    .join('/');
}

// 上传状态机：begin 开流（wx 独占，重名自动加 “ -2” 后缀；overwrite=true 时原名覆盖，
// 供知识库目录增量同步刷新已变更文件）→ chunk 写块 → end 落定。
// 超时闲置的上传由 sweep 清理，半成品尽力删除。
export function createUploadManager({ maxFileBytes = 200 * 1024 * 1024, idleMs = 10 * 60 * 1000 } = {}) {
  const active = new Map(); // uploadId -> { absPath, name, stream, bytes, lastActive }

  function begin({ cwdBase, workspaceId, relPath, overwrite = false }) {
    const root = resolveWorkspaceRoot({ cwdBase, workspaceId });
    const clean = sanitizeRelPath(relPath);
    const dir = dirname(join(root, clean));
    mkdirSync(dir, { recursive: true });
    // 重名不覆盖：wx 独占创建，冲突按 “stem -N.ext” 从 -2 递增（≤100 次）
    let name = basename(clean);
    let absPath = join(dir, name);
    const ext = extname(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    for (let i = 2; !overwrite && existsSync(absPath); i++) {
      if (i > 100) throw err('file-exists', '同名文件过多');
      name = ext ? `${stem} -${i}${ext}` : `${stem} -${i}`;
      absPath = join(dir, name);
    }
    const uploadId = 'u' + randomUUID().replace(/-/g, '').slice(0, 12);
    const stream = createWriteStream(absPath, { flags: overwrite ? 'w' : 'wx' });
    const up = { absPath, name, stream, bytes: 0, lastActive: Date.now() };
    active.set(uploadId, up);
    // 流出错（磁盘满等）：移出表，后续 op 报 no-upload，等待中的 drain 以 close 兜底
    stream.on('error', () => {
      active.delete(uploadId);
      stream.destroy();
    });
    return { uploadId, path: absPath, name };
  }

  async function chunk(uploadId, b64) {
    const up = active.get(uploadId);
    if (!up) throw err('no-upload', '上传不存在或已结束');
    up.lastActive = Date.now();
    if (typeof b64 !== 'string') throw err('bad-params', '缺少 base64 数据');
    const buf = Buffer.from(b64, 'base64');
    if (up.bytes + buf.length > maxFileBytes) {
      await cancel(uploadId);
      throw err('too-large', `文件超过上限 ${maxFileBytes} 字节`);
    }
    up.bytes += buf.length;
    if (!up.stream.write(buf)) {
      // 背压：等 drain；流被销毁时 close 兜底，避免悬挂
      await new Promise((resolve) => {
        up.stream.once('drain', resolve);
        up.stream.once('close', resolve);
      });
    }
    return { bytes: up.bytes };
  }

  async function end(uploadId) {
    const up = active.get(uploadId);
    if (!up) throw err('no-upload', '上传不存在或已结束');
    active.delete(uploadId);
    await new Promise((resolve, reject) => {
      up.stream.once('error', reject);
      up.stream.end(() => {
        up.stream.off('error', reject);
        resolve();
      });
    });
    return { path: up.absPath, name: up.name, bytes: up.bytes };
  }

  // 幂等取消：销毁流 + 尽力删半成品（Windows 句柄延迟释放时删除可能失败，忽略）
  async function cancel(uploadId) {
    const up = active.get(uploadId);
    if (!up) return {};
    active.delete(uploadId);
    await new Promise((resolve) => {
      up.stream.once('close', resolve);
      up.stream.destroy();
    });
    try { unlinkSync(up.absPath); } catch { /* 已删或句柄未释放 */ }
    return {};
  }

  function sweep() {
    const now = Date.now();
    for (const [id, up] of active) {
      if (now - up.lastActive > idleMs) cancel(id).catch(() => {});
    }
  }

  return { begin, chunk, end, cancel, sweep };
}
