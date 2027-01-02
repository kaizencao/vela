// agent 读页自动降级链（r35）扩展侧单元测试（node:test，不开浏览器）：
//   src/agent/protocol.js     helloCaps 带 pageShotV1（与 PAGE_READ_CAP 同文件同法上报）
//   双份一致                  PAGE_SHOT_CAP / PAGE_SHOT_OP / 阈值常量 桥/扩展拼写与值一致
//   接线结构钉                client.js page.shot 分支（SW 截图 + 扩展页压缩）/ SW om:shot-active-page
//                            处理端（tabId 定位、活动核对、queuedCapture、不压缩）/ 压缩函数复用
//                            screenshot-qa.js 纯函数不改其文件（红线：只许 import 复用）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { helloCaps, PAGE_READ_CAP, PAGE_SHOT_CAP, EXT_PROTOCOL_VERSION } from '../src/agent/protocol.js';
import {
  PAGE_READ_CAP as BRIDGE_READ_CAP, PAGE_SHOT_CAP as BRIDGE_SHOT_CAP,
  PAGE_SHOT_OP as BRIDGE_SHOT_OP, PAGE_SHOT_TRIGGER_MIN as BRIDGE_TRIGGER_MIN,
} from '../bridge/agents/page-tool.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${root}${p}`, 'utf8');

test('helloCaps：pageShotV1 加法协商（pageReadV1 不动，新增字段）', () => {
  // r40：pageActV1 再加一项，pageShotV1 原样；r41：pageTypeV1 再加一项；r43 C：refContractV1 再加一项
  assert.deepEqual(helloCaps(), { pageReadV1: true, pageShotV1: true, pageActV1: true, pageTypeV1: true, refContractV1: true });
  assert.equal(PAGE_READ_CAP, 'pageReadV1');
  assert.equal(PAGE_SHOT_CAP, 'pageShotV1');
  assert.equal(PAGE_SHOT_CAP, BRIDGE_SHOT_CAP, '扩展与桥的 shot cap 拼写一致');
  assert.equal(PAGE_READ_CAP, BRIDGE_READ_CAP);
  // 协议版本语义不变（v=2 双侧不动，caps 是加法字段）
  assert.equal(EXT_PROTOCOL_VERSION, 2);
});

test('桥侧常量钉值：op 名 / 阈值（本文件钉桥侧唯一真源，扩展侧无重复常量）', () => {
  assert.equal(BRIDGE_SHOT_OP, 'page.shot');
  assert.equal(BRIDGE_TRIGGER_MIN, 200);
});

test('接线结构钉：client.js page.shot 分支（SW 截图 + 本页压缩）', () => {
  const client = read('src/agent/client.js');
  // 反向请求分支：page.shot 先行，page.read 既有分支原样
  assert.ok(client.includes("if (m.op === 'page.shot')"));
  assert.ok(client.includes("m.op !== 'page.read'"));
  assert.ok(client.includes("type: 'om:shot-active-page'"));
  // 压缩复用 r30 阶梯纯函数（只 import 复用，不复制实现）
  assert.ok(client.includes("import { compressShot, fileToBase64Data } from '../ui/screenshot-qa.js'"));
  assert.ok(client.includes('compressShot('));
  assert.ok(client.includes('fileToBase64Data('));
  // 回执裸 base64（无 data: 前缀），bytes 透传
  assert.ok(client.includes("return { data, bytes: file.size }"));
  // SW 错误码透传（tab-gone / tab-inactive 原样上抛给应答帧）
  assert.ok(client.includes("code: resp.error?.code || 'ext-error'"));
});

test('接线结构钉：SW om:shot-active-page 处理端（定位 / 活动核对 / 限频队列 / 不压缩）', () => {
  const sw = read('src/background/service-worker.js');
  assert.ok(sw.includes("msg?.type === 'om:shot-active-page'"));
  assert.ok(sw.includes('shotActivePageForAgent'));
  assert.ok(sw.includes("e.code = 'tab-gone'"));
  assert.ok(sw.includes("e.code = 'tab-inactive'"));
  assert.ok(sw.includes('tab.active !== true || !tab.windowId'));
  assert.ok(sw.includes('queuedCapture(tab.windowId)'));
  // 压缩不得搬进 SW（SW 无 Image/canvas）：SW 源码不出现压缩函数与 canvas
  assert.ok(!sw.includes('compressShot'));
  assert.ok(!sw.includes('getContext'));
});

test('接线结构钉：单屏截图藏 Vela UI（r36 任务三）——两条裸调路径包藏隐、清单与长图同源', () => {
  const sw = read('src/background/service-worker.js');
  // om:capture-visible-tab 与 shotActivePageForAgent 都经 withVelaUiHidden（try/finally 必恢复）
  assert.ok(sw.includes('withVelaUiHidden(sender?.tab?.id, () => queuedCapture(sender?.tab?.windowId))'));
  assert.ok(sw.includes('withVelaUiHidden(tab.id, () => queuedCapture(tab.windowId))'));
  assert.ok(sw.includes('finally'));
  // 藏隐 / 恢复在 SW 内用 scripting.executeScript（SW 不能 import 内容模块）
  assert.ok(sw.includes('const hideVelaUiInTab'));
  assert.ok(sw.includes('const restoreVelaUiInTab'));
  assert.ok(sw.includes('chrome.scripting.executeScript'));
  // 清单与 fullpage-agent.js 的 VELA_HIDE_IDS 逐项一致（语义同源，改清单两处同步）
  const pull = (src) => {
    const m = src.match(/const VELA_HIDE_IDS = \[([^\]]*)\]/);
    assert.ok(m, 'VELA_HIDE_IDS 清单存在');
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  };
  const swIds = pull(sw);
  const agentIds = pull(read('src/content/fullpage-agent.js'));
  assert.ok(swIds.length >= 5, `清单非空（${swIds.length} 项）`);
  assert.deepEqual(swIds, agentIds);
});

test('压缩函数来源不被改动：screenshot-qa.js 保持 r30/r34 钉过的纯函数实现', () => {
  // 红线：只许 import 复用，不许改其纯函数行为——这里钉阶梯参数与函数体关键串仍在
  const qa = read('src/ui/screenshot-qa.js');
  assert.ok(qa.includes('export const SHOT_MAX_WIDTH = 1280'));
  assert.ok(qa.includes('export const JPEG_QUALITY = 0.85'));
  assert.ok(qa.includes('export const SHOT_MAX_BYTES = 2 * 1024 * 1024'));
  assert.ok(qa.includes('export const QUALITY_LADDER = [JPEG_QUALITY, 0.7, 0.5]'));
  assert.ok(qa.includes('ctx.drawImage(img, 0, 0, dims.width, dims.height)'));
  assert.ok(qa.includes("canvas.toDataURL('image/jpeg', q)"));
});

test('桥侧 handler 关键串（触发判定 / 降级文案 / image block 拼装）', () => {
  const pageTool = read('bridge/agents/page-tool.js');
  assert.ok(pageTool.includes("requestExt(PAGE_SHOT_OP, { tabId })"));
  // r39：兜底判据分流——stats 在场走 pageNeedsShot，缺失走 r35 现状 <200 判断（原判据串收窄成降级路径）
  assert.ok(pageTool.includes('t.text.trim().length < PAGE_SHOT_TRIGGER_MIN'));
  assert.ok(pageTool.includes('pageNeedsShot(page.stats, wasTruncated)'));
  assert.ok(pageTool.includes('page?.truncated === true || t.truncated'));
  assert.ok(pageTool.includes("{ type: 'image', data: shot.data, mimeType: 'image/jpeg' }"));
  assert.ok(pageTool.includes('扩展版本较旧，无法自动截图'));
  assert.ok(pageTool.includes('已自动截屏辅助识别'));
  // 工具描述披露兜底（模型可预期图文混合结果）；r39 起按质量判断措辞（源码换行拆串，钉后半句整行）
  assert.ok(pageTool.includes('mostly links such as a table of '));
  assert.ok(pageTool.includes('contents / navigation page, or visible content locked inside embedded frames or canvas'));
});

// ---- r37 capture_viewport：SW 采集队列的代次复核（新增条目，上面既有钉全部保留）----

test('r37 结构钉：om:capture-visible-tab 参数分支（代次复核 + 「切走又切回」漂移监听），不带参数的裸调路径原样', () => {
  const sw = read('src/background/service-worker.js');
  // 参数分支只在 params 带齐 {tabId, windowId} 时走（capture_viewport 专用）
  assert.ok(sw.includes('if (Number.isInteger(cp.tabId) && Number.isInteger(cp.windowId)) {'));
  assert.ok(sw.includes('withVelaUiHidden(cp.tabId, () => queuedCapture(cp.windowId, { expectTabId: cp.tabId }))'));
  // 「切走又切回」兜底：等待期间窗口内任何别的标签激活 / 焦点去了别的窗口都记漂移——
  // 截图照常完成，但漂移了的按零外发回（{ ok:false, stale:true }，无 dataUrl 字段）
  assert.ok(sw.includes('const markTab = (info) => { if (info && info.windowId === cp.windowId && info.tabId !== cp.tabId) drifted = true; };'));
  assert.ok(sw.includes('const markWin = (wid) => { if (wid !== chrome.windows.WINDOW_ID_NONE && wid !== cp.windowId) drifted = true; };'));
  assert.ok(sw.includes('.then((dataUrl) => sendResponse(drifted ? { ok: false, stale: true } : { ok: true, dataUrl }))'));
  assert.ok(sw.includes(".catch((e) => sendResponse({ ok: false, stale: e?.code === 'capture-stale' }))"));
  assert.ok(sw.includes('chrome.tabs.onActivated.addListener(markTab)'));
  assert.ok(sw.includes('chrome.windows.onFocusChanged.addListener(markWin)'));
  // fullpage.js：复核在出队后、采集返回后、限频重试前后共四处；作废不重试
  const fp = read('src/background/fullpage.js');
  assert.ok(fp.includes("throw Object.assign(new Error('活动标签已切换，截图作废'), { code: 'capture-stale' })"));
  assert.ok(fp.includes('await guard(); // 出队后、采集前'));
  assert.ok(fp.includes('await guard(); // 返回前：校验和抓取没有原子保证'));
  assert.ok(fp.includes('await guard(); // 限频重试同样两头核对'));
  assert.ok(fp.includes("if (e?.code === 'capture-stale') throw e; // 作废不重试：限频退避也救不回错误的画面"));
});

test('r37 行为钉：queuedCapture 的 expectTabId 复核——出队 / 返回 / 限频重试三处拦下，切走即作废；不带 expect 的既有调用零变化', { timeout: 8000 }, async () => {
  let activeId = 11;
  let release = null; // 在途采集的手动放行（造「采集期间切走」窗口）
  let calls = 0;
  let quotaFirst = false;
  globalThis.chrome = {
    runtime: { id: 'r37-unit', lastError: null },
    tabs: {
      query: async () => [{ id: activeId }],
      captureVisibleTab: (wid, opts, cb) => {
        calls++;
        if (quotaFirst && calls === 1) {
          // 第一次采集命中限频配额：走 1 秒退避（期间测试把活动标签切走）
          chrome.runtime.lastError = { message: 'MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota hit' };
          cb(undefined);
          chrome.runtime.lastError = null;
          return;
        }
        release = () => { release = null; cb('data:image/png;base64,QUJD'); };
      },
    },
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fp = await import('../src/background/fullpage.js');
  // (1) 出队后核对：活动标签已切走 → 不碰 captureVisibleTab，作废
  activeId = 99;
  await assert.rejects(fp.queuedCapture(1, { tabId: 11 }), (e) => e?.code === 'capture-stale');
  assert.equal(calls, 0, '出队核对拦下后根本不真截');
  // (2) 采集在途切走：出队核对已过，返回前复核拦下
  activeId = 11;
  const p2 = fp.queuedCapture(1, { tabId: 11 });
  await sleep(10);
  assert.equal(calls, 1, '采集已发起');
  activeId = 99;
  release();
  await assert.rejects(p2, (e) => e?.code === 'capture-stale');
  assert.equal(release, null);
  // (3) 限频重试窗口内切走（不回来）：退避后的复核拦下，不再第二次真截
  quotaFirst = true;
  calls = 0;
  activeId = 11;
  const p3 = fp.queuedCapture(1, { tabId: 11 });
  await sleep(10);
  assert.equal(calls, 1, '第一次采集配额失败进入退避');
  activeId = 99;
  await assert.rejects(p3, (e) => e?.code === 'capture-stale');
  assert.equal(calls, 1, '作废不重试：配额退避后的复核拦下，不再真截');
  quotaFirst = false;
  // (4) 不带 expect：既有调用（fp.* 长图 / 高亮像素 / 单屏按钮 / agent 读页）活动标签是谁都照常返回
  activeId = 77;
  const ok = fp.queuedCapture(1);
  await sleep(10);
  release();
  assert.equal(await ok, 'data:image/png;base64,QUJD', '不带 expect 的调用不受复核影响');
});
