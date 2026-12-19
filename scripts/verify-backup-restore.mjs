// e2e：备份全部会话 / 从备份恢复（第二十轮，TRD §3.7）。参照 verify-capacity.mjs（设置页面板）
// 与 verify-download-md.mjs（下载捕获）。独立临时 profile，不需要 bridge；全程不发消息、
// 不连任何 LLM（会话直接种进 chrome.storage.local，零真实调用、零 mock 服务）。
// 主线：
//   ① 种 3 条会话（乙带 decoy 密钥字段：apiKey / bridgeToken / authToken / userPassword / 嵌套 secret）
//      → 设置页点「备份全部会话」→ 捕获下载：downloads 记录完成、落盘副本与记录一致、
//      header 逐字段（format/version/exportedAt/appVersion/count=3）、递归扫描无密钥键、记录内容在
//      【待确认】产品侧建议文件名 vela-backup-年-月-日-时分.json 在 CDP 下载捕获下不可观测：
//      Browser.setDownloadBehavior 拦截连 downloadWillBegin.suggestedFilename 都换成 GUID
//      （verify-llm-chat「downloads 记录里也是 GUID」同款坑），e2e 只验证真实下载通道走通与
//      内容正确；文件名格式由单测双钉（backupFileName 逐值钉 + data-panel 接线钉 filename 参数），
//      真实浏览器保存对话框里的建议文件名待人工确认
//   ② 改动存储：甲本机改新（恢复应跳过）、乙本机改旧（恢复应更新回备份版）、丙整个删掉（恢复应插回）
//   ③ 从该备份文件恢复（DOM.setFileInputFiles 走真实 file input）→ 状态行「已导入 2 个会话，跳过 1 个」逐字
//   ④ 存储核对：丙回来了（= 备份版）、乙 = 备份版（decoy 字段随备份版消失）、甲原封不动、
//      index 收敛不重复；容量列表经既有 onChanged 自动刷新
//   ⑤ 非法文件恢复：状态行友好报错逐字（不是有效的 Vela 备份文件）、存储没动、页面不炸
//   ⑥ 全程零未捕获异常
// 用法：node scripts/verify-backup-restore.mjs
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';

const { check, summary } = createChecker();
const SHOTS = process.env.VELA_BK_SHOTS || join(tmpdir(), 'vela-backup-shots');
mkdirSync(SHOTS, { recursive: true });
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-backup-'));

// ---------- 预期文案（与 data-panel.js / backup.js 的常量逐字对应；改了测试就红） ----------
const DONE_TEXT = '已导入 2 个会话，跳过 1 个';
const INVALID_TEXT = '恢复失败：不是有效的 Vela 备份文件';
const BACKUP_STATUS_PREFIX = '已生成备份文件（3 个会话）';

// ---------- 种子：3 条会话（乙带 decoy 密钥字段，备份文件里必须被剔除） ----------
const CONVS = {
  'conv:bk-a': { id: 'conv:bk-a', title: '备份测试甲', createdAt: 1000, updatedAt: 5000, items: [{ id: 'msg:a1', type: 'question', content: '甲的问题', createdAt: 1100, parentItemId: '' }] },
  'conv:bk-b': {
    id: 'conv:bk-b', title: '备份测试乙', createdAt: 2000, updatedAt: 7000,
    items: [
      { id: 'msg:b1', type: 'question', content: '乙的问题', createdAt: 2100, parentItemId: '' },
      {
        id: 'msg:b2', type: 'answer', content: '乙的回答', model: 'mock-model', createdAt: 2200, stopped: false, error: '',
        meta: {
          agent: { agentId: 'claude-code', agentSessionId: 'sess-1', steps: [], thought: '', decoy: { apiKey: 'SK-DECOY-VALUE-1', bridgeToken: 'BRIDGE-TOKEN-DECOY-2', secret: 'SECRET-DECOY-3' } },
          authToken: 'AUTH-DECOY-4', userPassword: 'PW-DECOY-5',
          plainNote: '普通字段要保留',
        },
      },
    ],
  },
  'conv:bk-c': { id: 'conv:bk-c', title: '备份测试丙', createdAt: 3000, updatedAt: 9000, items: [{ id: 'msg:c1', type: 'question', content: '丙的问题', createdAt: 3100, parentItemId: '' }] },
};
const SEED = {
  'conversations.index': ['conv:bk-a', 'conv:bk-b', 'conv:bk-c'],
  ...CONVS,
};

// 备份文件内递归扫描像密钥的字段名（与 src/storage/backup.js 的 SECRET_KEY_RE 同一口径）
const SECRET_KEY_RE = /api[-_]?key|token|secret|password|passwd|credential|auth/i;
function findSecretKeys(v, path, out) {
  if (Array.isArray(v)) { v.forEach((x, i) => findSecretKeys(x, `${path}[${i}]`, out)); return; }
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      const p = `${path}.${k}`;
      if (SECRET_KEY_RE.test(k)) out.push(p);
      findSecretKeys(x, p, out);
    }
  }
}

const section = async (num, name, fn) => {
  console.log(`\n== ${num}. ${name}`);
  try { await fn(); } catch (e) {
    check(`${num}. ${name}：执行异常`, false, (e && e.stack) || String(e));
  }
};

const shot = async (s, name) => {
  await s.send('Page.bringToFront').catch(() => {});
  await sleep(150);
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  console.log(`SHOT ${name}`);
};

// ---------- 浏览器：独立 profile，固定调试端口 9481 ----------
const browser = await launch({ port: 9481, url: 'about:blank', profileDir: PROFILE });
const WATCHDOG_MS = Number(process.env.VELA_BK_WATCHDOG_MS || 10 * 60 * 1000);
const watchdog = setTimeout(() => {
  console.error(`\n看门狗：${Math.round(WATCHDOG_MS / 60000)} 分钟没跑完，强制收场（多半是某个 CDP 调用挂死在半路，比如 saveAs 对话框没被 CDP 下载行为压住）`);
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

const OPTIONS_URL = () => `chrome-extension://${browser.extId}/src/options/options.html`;
let opts = null;
let downloadDir = '';
const exceptions = [];
try {
  // ---------- 种子（开任何扩展页面之前）：会话直接进存储，无 LLM、无 bridge ----------
  const sw0 = await browser.sw();
  await seedStorage(sw0, SEED);
  sw0.close();

  downloadDir = mkdtempSync(join(tmpdir(), 'vela-bk-dl-'));
  opts = await browser.openTab(OPTIONS_URL(), { wait: 2000 });
  opts.on((m) => { if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'unknown'); });
  await opts.send('Page.bringToFront').catch(() => {});
  const E = (expr) => opts.evaluate(expr);

  // 面板挂载（动态 import，异步）：两按钮出现
  const panelReady = await waitFor(() => E(`!!document.getElementById('om-data-backup') && !!document.getElementById('om-data-restore') && !!document.getElementById('om-data-file')`), { timeout: 10000, interval: 150 });
  check('「数据与备份」面板挂载：两按钮 + 隐藏文件输入就位', !!panelReady);
  check('备份按钮不灰（无会话也允许备份 → 平时不 disabled）', !(await E(`document.getElementById('om-data-backup').disabled`)));

  // ---------- 1. 备份全部会话 → 捕获下载 ----------
  let backupPath = '';
  let backup = null;
  await section('1', '点「备份全部会话」→ 捕获下载：header 逐字段、递归无密钥键、记录内容在', async () => {
    await opts.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: false });
    await E(`document.getElementById('om-data-backup').click()`);
    const sw = await browser.sw();
    const dl = await waitFor(async () => {
      const st = JSON.parse(await sw.evaluate(`chrome.downloads.search({}).then((l) => JSON.stringify(l.map((d) => ({ state: d.state, mime: d.mime, filename: d.filename })))).catch(() => '[]')`));
      return st.find((d) => d.state === 'complete' && /json/i.test(d.mime || '')) || null;
    }, { timeout: 20000, interval: 200 });
    sw.close();
    check('downloads 记录完成且为 JSON 类型（走 chrome.downloads 浏览器下载通道）', !!dl, JSON.stringify(dl));
    console.log('NOTE 【待确认】建议文件名 vela-backup-年-月-日-时分.json 在 CDP 下载捕获下不可观测'
      + '（连 downloadWillBegin.suggestedFilename 都被换成 GUID）：文件名格式由单测双钉'
      + '（backupFileName 逐值钉 + data-panel 接线钉 filename 参数），真实保存对话框待人工确认');
    const fileName = await waitFor(() => {
      const names = readdirSync(downloadDir).filter((n) => !n.endsWith('.crdownload'));
      return names.length === 1 ? names[0] : null;
    }, { timeout: 8000, interval: 200 });
    // CDP 下载捕获会把落盘副本改名 GUID（已知基建坑，verify-llm-chat 有记录）：落盘名不断言，
    // 只要求与 downloads 记录一致（保证读到的就是这次下载的那份）
    check('落盘副本与 downloads 记录一致', !!dl && !!fileName && dl.filename.endsWith(fileName), { dl: dl?.filename, fileName });
    if (fileName) backupPath = join(downloadDir, fileName);
    backup = backupPath ? JSON.parse(readFileSync(backupPath, 'utf8')) : null;
    check('header 逐字段：format / version / count=3 / appVersion=manifest 版本',
      backup?.format === 'vela-conversations' && backup?.version === 1 && backup?.count === 3
      && backup?.appVersion === JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')).version,
      backup ? { format: backup.format, version: backup.version, count: backup.count, appVersion: backup.appVersion } : '没读到备份文件');
    check('exportedAt 是毫秒时间戳且接近现在', Math.abs(Number(backup?.exportedAt) - Date.now()) < 5 * 60_000, backup?.exportedAt);
    check('conversations 三条 id 齐', JSON.stringify((backup?.conversations || []).map((c) => c.id).sort())
      === JSON.stringify(['conv:bk-a', 'conv:bk-b', 'conv:bk-c']), (backup?.conversations || []).map((c) => c.id));
    const offenders = [];
    findSecretKeys(backup, '', offenders);
    check('备份文件递归扫描零密钥键（decoy 的 apiKey / bridgeToken / authToken / userPassword / secret 全剔除）',
      offenders.length === 0, offenders.join(', ') || '干净');
    const bkB = (backup?.conversations || []).find((c) => c.id === 'conv:bk-b');
    check('记录内容在：甲的提问、乙的普通字段（plainNote）保留',
      (backup?.conversations || []).some((c) => c.items?.[0]?.content === '甲的问题') && bkB?.items?.[1]?.meta?.plainNote === '普通字段要保留',
      bkB ? JSON.stringify(bkB.items?.[1]?.meta || {}).slice(0, 200) : '缺 conv:bk-b');
    check('备份不含任何设置键内容（llmSettings / agentBridge 不在结构里）',
      !!backup && !('llmSettings' in backup) && !('agentBridge' in backup), backup ? Object.keys(backup) : '没读到');
    const statusText = await waitFor(async () => {
      const t = await E(`document.getElementById('om-data-status').textContent`);
      return t.startsWith(BACKUP_STATUS_PREFIX) ? t : null;
    }, { timeout: 5000, interval: 150 });
    check('备份状态行提示已生成（含会话数）', !!statusText, statusText || (await E(`document.getElementById('om-data-status').textContent`)));
    await shot(opts, 'backup-downloaded.png');
  });

  // ---------- 2. 改动存储：甲改新 / 乙改旧 / 丙删掉 ----------
  await section('2', '改动存储：甲本机改新（跳过）、乙本机改旧（更新回备份版）、丙整个删掉（插回）', async () => {
    const r = await E(`(async () => {
      const a = (await chrome.storage.local.get('conv:bk-a'))['conv:bk-a'];
      a.updatedAt = 9999; a.title = '甲被本机改新了';
      await chrome.storage.local.set({ 'conv:bk-a': a });
      const b = (await chrome.storage.local.get('conv:bk-b'))['conv:bk-b'];
      b.updatedAt = 1000; b.title = '乙被本机改旧了';
      await chrome.storage.local.set({ 'conv:bk-b': b });
      await chrome.storage.local.remove('conv:bk-c');
      const idx = (await chrome.storage.local.get('conversations.index'))['conversations.index'];
      await chrome.storage.local.set({ 'conversations.index': idx.filter((x) => x !== 'conv:bk-c') });
      const idx2 = (await chrome.storage.local.get('conversations.index'))['conversations.index'];
      return JSON.stringify({ idx2, hasC: !!(await chrome.storage.local.get('conv:bk-c'))['conv:bk-c'] });
    })()`);
    const st = JSON.parse(r);
    check('改动落位：index 少丙、记录丙已删', JSON.stringify(st.idx2) === JSON.stringify(['conv:bk-a', 'conv:bk-b']) && st.hasC === false, st);
  });

  // ---------- 3. 从备份文件恢复 → 状态行计数逐字 ----------
  await section('3', `从备份文件恢复（真实 file input）→ 状态行「${DONE_TEXT}」逐字`, async () => {
    await opts.send('DOM.enable');
    const doc = await opts.send('DOM.getDocument', { depth: 1 });
    const node = await opts.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#om-data-file' });
    check('file input 节点找到', !!node.nodeId, JSON.stringify(node));
    await opts.send('DOM.setFileInputFiles', { files: [backupPath], nodeId: node.nodeId });
    // 原生 change 可能触发也可能不触发（CDP 版本差异）：显式补一发；面板侧先清 value，
    // 重复触发的 change（原生 + 程序注入）因 files 已空自然不再处理，恢复恰好跑一次
    await E(`document.getElementById('om-data-file').dispatchEvent(new Event('change', { bubbles: true }))`);
    const doneText = await waitFor(async () => {
      const t = await E(`document.getElementById('om-data-status').textContent`);
      return /已导入 \d+ 个会话，跳过 \d+ 个/.test(t) ? t : null;
    }, { timeout: 10000, interval: 150 });
    check('状态行计数文案逐字「已导入 2 个会话，跳过 1 个」', doneText === DONE_TEXT, doneText || (await E(`document.getElementById('om-data-status').textContent`)));
    await shot(opts, 'restore-done.png');
  });

  // ---------- 4. 存储核对：插回 / 更新 / 跳过 / index 收敛 / 容量列表自动刷新 ----------
  await section('4', '存储核对：丙回来（= 备份版）、乙 = 备份版、甲原封不动、index 收敛、容量列表自动刷新', async () => {
    const store = JSON.parse(await E(`chrome.storage.local.get(null).then((o) => JSON.stringify(o))`));
    check('甲：本机改新的原封不动（跳过的不写）',
      store['conv:bk-a']?.title === '甲被本机改新了' && store['conv:bk-a']?.updatedAt === 9999, store['conv:bk-a']);
    const bBak = (backup?.conversations || []).find((c) => c.id === 'conv:bk-b');
    const cBak = (backup?.conversations || []).find((c) => c.id === 'conv:bk-c');
    check('乙：被改旧的更新回备份版（内容逐字节 = 备份里的记录，decoy 字段随备份版消失）',
      !!bBak && JSON.stringify(store['conv:bk-b']) === JSON.stringify(bBak),
      { local: store['conv:bk-b']?.title, ts: store['conv:bk-b']?.updatedAt });
    check('丙：删掉的插回来了（= 备份版）', !!cBak && JSON.stringify(store['conv:bk-c']) === JSON.stringify(cBak), store['conv:bk-c']?.title || '缺');
    check('index 收敛：恰好三条、原顺序 + 丙追加到末尾、无重复',
      JSON.stringify(store['conversations.index']) === JSON.stringify(['conv:bk-a', 'conv:bk-b', 'conv:bk-c']), store['conversations.index']);
    const capRefreshed = await waitFor(async () => {
      const t = await E(`document.getElementById('om-cap-list').textContent`);
      // 甲本机改新被跳过（列表显示本机标题）、乙更新回备份标题、丙插回——三个状态都在列表里
      return t.includes('甲被本机改新了') && t.includes('备份测试乙') && t.includes('备份测试丙') ? t : null;
    }, { timeout: 6000, interval: 200 });
    check('存储占用列表经既有 storage.onChanged 自动刷新（跳过的显本机标题 / 更新的显备份标题 / 插回的都在）',
      !!capRefreshed, capRefreshed || (await E(`document.getElementById('om-cap-list').textContent`)));
  });

  // ---------- 5. 非法文件恢复：友好报错 + 存储没动 + 页面不炸 ----------
  await section('5', '非法文件恢复：状态行友好报错逐字、存储没动、页面不炸', async () => {
    const storeBefore = await E(`chrome.storage.local.get(null).then((o) => JSON.stringify(o))`);
    const badDir = mkdtempSync(join(tmpdir(), 'vela-bk-bad-'));
    const badPath = join(badDir, 'broken.json');
    writeFileSync(badPath, '{"format":"别的格式","version":1,"conversations":[]}');
    const doc = await opts.send('DOM.getDocument', { depth: 1 });
    const node = await opts.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#om-data-file' });
    await opts.send('DOM.setFileInputFiles', { files: [badPath], nodeId: node.nodeId });
    await E(`document.getElementById('om-data-file').dispatchEvent(new Event('change', { bubbles: true }))`);
    const errText = await waitFor(async () => {
      const t = await E(`document.getElementById('om-data-status').textContent`);
      return t.includes('不是有效的 Vela 备份文件') ? t : null;
    }, { timeout: 8000, interval: 150 });
    check('状态行友好报错逐字（恢复失败：不是有效的 Vela 备份文件）', errText === INVALID_TEXT, errText || (await E(`document.getElementById('om-data-status').textContent`)));
    const storeAfter = await E(`chrome.storage.local.get(null).then((o) => JSON.stringify(o))`);
    check('存储没动（非法文件不写任何键）', storeAfter === storeBefore, storeAfter === storeBefore ? '' : '存储变了');
    check('页面还活着（恢复失败不炸整页）', (await E(`1 + 1`)) === 2);
    try { rmSync(badDir, { recursive: true, force: true }); } catch { /* 临时目录留给系统清理 */ }
  });

  // ---------- 6. 无未捕获异常 ----------
  check('全程零未捕获异常', exceptions.length === 0, exceptions);
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  try { opts?.close(); } catch { /* 已关 */ }
  try { browser?.close(); } catch { /* 已关 */ }
  await sleep(400);
  for (const dir of [PROFILE, downloadDir]) {
    if (!dir) continue;
    for (let i = 0; i < 8; i++) {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }); break; }
      catch { if (i === 7) console.log(`注意：临时目录没能删掉（留给了系统清理）：${dir}`); else await sleep(600); }
    }
  }
}
console.log(`截图目录：${SHOTS}`);
process.exit(summary());
