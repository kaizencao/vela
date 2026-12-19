// 设置页「数据与备份」面板（第二十轮，TRD §3.7）：备份全部会话 / 从备份恢复。
// 备份走浏览器下载（chrome.downloads，与聊天页 Markdown 导出同一条通道，不需要 bridge）；
// 恢复从备份文件读入、按新旧合并（restoreFromBackup 持 'vela-migration' 全局锁，
// 与其他界面的迁移 / 恢复互斥），完成后显示导入 / 跳过计数。
// 备份从会话记录构建、结构上碰不到设置键（供应商密钥等存在另一个设置键里），
// buildBackup 生成时还有一道递归密钥剔除兜底。挂载失败不影响设置页其余部分
// （options.js 用 .catch 兜住，与 site-rules-panel 同款）。
import { loadConversations, restoreFromBackup } from '../storage/conversations.js';
import { buildBackup, backupFileName, parseBackup, restoreDoneText } from '../storage/backup.js';

const HINT_TEXT = '备份把全部聊天会话导出成一个 JSON 文件（不含 API Key 等设置）；恢复按新旧合并，本机更新的内容不会被覆盖。';
const BACKING_TEXT = '正在生成备份…';
const BACKED_UP_TEXT = (n) => `已生成备份文件（${n} 个会话），请在保存对话框中选择位置`;
const RESTORING_TEXT = '正在恢复…';
// 部分写入失败（写满 / 存储损坏）：不谎报完成，提示重试
const PARTIAL_FAIL_TEXT = (ok, bad) => `恢复没做完：已写入 ${ok} 个会话，还有 ${bad} 个没写进去（存储可能已满），请重试`;

export async function mountDataPanel(root) {
  if (!root || typeof root.appendChild !== 'function') throw new Error('data-panel：缺少挂载点');

  // ---- 骨架：两按钮（PRD §5.3 文字逐字）+ 隐藏文件输入 + 状态行 ----
  const row = document.createElement('div');
  row.className = 'row actions';

  const backupBtn = document.createElement('button');
  backupBtn.className = 'secondary';
  backupBtn.id = 'om-data-backup';
  backupBtn.textContent = '备份全部会话';

  const restoreBtn = document.createElement('button');
  restoreBtn.className = 'secondary';
  restoreBtn.id = 'om-data-restore';
  restoreBtn.textContent = '从备份恢复';

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.json,application/json';
  fileInput.id = 'om-data-file';
  fileInput.style.display = 'none'; // 内联隐藏：不依赖 [hidden]（防通用 input 样式盖掉）

  row.append(backupBtn, restoreBtn, fileInput);

  const hint = document.createElement('p');
  hint.className = 'hint';
  hint.textContent = HINT_TEXT;

  const status = document.createElement('p');
  status.className = 'status';
  status.id = 'om-data-status'; // 复用 .status 的 ok / err 着色（设置页既有样式）

  root.append(row, hint, status);

  const setStatus = (msg, cls = '') => {
    status.textContent = msg;
    status.className = `status ${cls}`;
  };

  // 按钮互斥：备份 / 恢复共用一把 busy（都写会话存储，别交错）；无会话也允许备份（count 0，按钮不灰）
  let busy = false;

  // ---- 备份全部会话：loadConversations → buildBackup → 浏览器下载（saveAs 让用户选位置）----
  backupBtn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    backupBtn.disabled = true;
    setStatus(BACKING_TEXT);
    try {
      const list = await loadConversations();
      const backup = buildBackup(list, {
        appVersion: chrome.runtime.getManifest().version,
        now: Date.now(),
      });
      const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
      try {
        await chrome.downloads.download({ url, filename: backupFileName(new Date()), saveAs: true });
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 60_000); // 下载启动后再释放，留足余量
      }
      setStatus(BACKED_UP_TEXT(backup.count), 'ok');
    } catch (e) {
      setStatus(`备份失败：${(e && e.message) || e}`, 'err'); // 状态行报错，不炸整页
    } finally {
      backupBtn.disabled = false;
      busy = false;
    }
  });

  // ---- 从备份恢复：文件读入 → parseBackup → restoreFromBackup（锁内合并写存储）----
  async function runRestore(file) {
    busy = true;
    restoreBtn.disabled = true;
    setStatus(RESTORING_TEXT);
    try {
      const text = await file.text();
      const parsed = parseBackup(text); // 格式不对抛「不是有效的 Vela 备份文件」
      const r = await restoreFromBackup(parsed.conversations);
      if (r.failed > 0) {
        setStatus(PARTIAL_FAIL_TEXT(r.imported, r.failed), 'err');
      } else {
        // m = 本机不更旧的跳过 + 解析时剔除的坏条目
        setStatus(restoreDoneText(r.imported, r.skipped + parsed.badCount), 'ok');
      }
    } catch (e) {
      setStatus(`恢复失败：${(e && e.message) || e}`, 'err');
    } finally {
      restoreBtn.disabled = false;
      busy = false;
    }
  }

  restoreBtn.addEventListener('click', () => {
    if (!busy) fileInput.click(); // 弹文件选择框；恢复 / 备份进行中不重复弹
  });

  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = ''; // 先清：同一份文件可以再选；重复触发的 change（原生 + 程序注入）因 files 已空自然不再处理
    if (!file) return;
    void runRestore(file);
  });
}
