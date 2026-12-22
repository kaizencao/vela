// e2e：整页长图（三十一轮，全程 mock LLM，不产生真实调用）。
// 主链路用 CDP 注入 SW 的采集桩（__omFpTestSetCapture：按真实 scrollY 合成「编号色带 +
// 黑色分隔条」的视口位图，重叠区逐像素一致），像素断言走离屏文档的 __omFpTest 钩子
//（成品画布逐点采样，与「色带理想函数 F(文档行)」比对）；另有一条真实 captureVisibleTab 冒烟。
// 覆盖（验收硬线）：
//   1. 三宿主发起（页内卡 / 独立聊天页 / 无 sender.tab 的 windowId 路径=sidepanel 同路径）；
//      静态长页产物像素连续（色带顺序 1→2→3、接缝行号连续）；吸附条裁剪拼接
//   2. 20,000 行预算：超长样例拒绝产图（too-tall toast + r36 起自动补截当前屏 chip，不裁尾不拆张）
//   3. Esc / 用户滚动 / 切页 / 失焦 全部取消且页面完全还原（滚动位、内联样式、Vela UI）；
//      取消后重试幂等
//   4. 失败保留旧草稿与旧附件（DataTransfer 挂 notes.txt，拒绝后仍在）
//   5. 未点发送 mock LLM 零请求；发送仅当轮带图（image_url part）；追问纯文本；落盘无 base64
//   6. chrome://version 受限页拒绝 toast 正确且无新 chip
//   7. 下载任务与采集任务共存（offscreen 双租约：长图任务在跑时下载照常落盘）
//   + 内滚动容器主面（r34）：/inner 静态容器成功出图像素断言、/vinner 虚拟行渲染（容器内
//     吸顶条 + Esc 取消容器还原 + 幂等重试）、/vgrow 到底复量续拍生长到全高、/nested
//     嵌套多滚拒绝、/hscroll 横向超宽拒绝（细分码文案）/ PDF 预检 / chat-front / busy / 进行中再点=取消
// 用法：node scripts/verify-fullpage-qa.mjs
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch, sleep, waitFor, connect, createChecker, seedStorage } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';
import { readConvsExpr, convSeedObj } from './lib/conv-store.mjs';

const { check, summary } = createChecker();
const SHOTS = process.env.VELA_R31_SHOTS || join(tmpdir(), 'vela-r31-shots');
mkdirSync(SHOTS, { recursive: true });
const shot = async (sess, name) => {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await sess.send('Page.captureScreenshot', { format: 'png' });
      if (!r?.data) throw new Error('无数据');
      const p = join(SHOTS, name);
      writeFileSync(p, Buffer.from(r.data, 'base64'));
      console.log(`截图：${p}`);
      return p;
    } catch { await sleep(500); }
  }
  return '';
};

// ---- fixture 页 ----
// 色带由采集桩按文档行画（页面本体只是几何：正确的高度 / 可选吸附条 / 可选内滚动容器）。
// 文字藏在 overflow:hidden 定高容器里：几何不变（scrollHeight 精确等于 height），
// 但「下载为 Markdown」共存场景能从页面提取到非空正文
const page = ({ height = 900, sticky = '', title = 'FP' }) => `<!doctype html><html><head><meta charset="utf-8"><title>${title} 长图测试</title><style>body{margin:0}</style></head><body${sticky ? ` data-om-fp-sticky="${sticky}"` : ''}>
${sticky ? `<div style="position:sticky;top:0;height:${Number(sticky.split(',')[0])}px;background:#111;color:#fff;font:20px sans-serif">吸顶条</div>` : ''}
<div style="height:${height}px;overflow:hidden"><h1>${title} 长图测试页</h1><p>FP-MD 这段正文供下载为 Markdown 的共存场景提取，色带由采集桩按文档行合成，与页面内容无关。</p></div>
</body></html>`;

// 容器页工厂（r34：主滚动面是内滚容器 #box，data-om-fp-virtual 告诉采集桩按容器裁剪）。
//   stickyH  容器内吸顶条高度 px（data-om-fp-sticky 让桩把条画在容器顶）
//   mode     tall=静态超高 3600px ｜ rows=虚拟行渲染（滚动重写 DOM，spacer 4800）
//            ｜ grow=spacer 近底生长 2400→4800 ｜ nested=拒绝样（box 内嵌 ≥4% 可滚区）
//   rail     视口下部 180×250 小滚动栏（面积 <4% 视口：不参与判定、不挡采集——r31 口径）
const ROWS_SCRIPT = `(() => {
  const box = document.getElementById('box'), sp = document.getElementById('vspacer');
  const ROWH = 40, TOTAL = 120;
  sp.style.height = (TOTAL * ROWH) + 'px';
  const render = () => {
    const v0 = box.scrollTop - sp.offsetTop, v1 = v0 + box.clientHeight;
    const i0 = Math.max(0, Math.floor(v0 / ROWH) - 2);
    const i1 = Math.min(TOTAL - 1, Math.ceil(v1 / ROWH) + 2);
    const frag = document.createDocumentFragment();
    for (let i = i0; i <= i1; i++) {
      const d = document.createElement('div');
      d.className = 'vrow';
      d.style.top = (i * ROWH) + 'px';
      d.style.height = ROWH + 'px';
      d.textContent = '虚拟行 ' + i;
      frag.appendChild(d);
    }
    sp.textContent = '';
    sp.appendChild(frag);
  };
  box.addEventListener('scroll', render);
  render();
})();`;
const GROW_SCRIPT = `(() => {
  const box = document.getElementById('box'), sp = document.getElementById('vspacer');
  sp.style.height = '2400px';
  box.addEventListener('scroll', () => {
    const h = parseInt(sp.style.height, 10) || 0;
    if (h < 4800 && box.scrollTop + box.clientHeight >= box.scrollHeight - 600) {
      sp.style.height = Math.min(4800, h + 1200) + 'px';
    }
  });
})();`;
const boxPage = ({ stickyH = 0, mode = 'tall', rail = false, sub = false, title = 'FP' }) => {
  const spacerH = mode === 'tall' ? 3600 : (mode === 'rows' ? 4800 : (mode === 'grow' ? 2400 : 1200));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title} 长图测试</title><style>
body{margin:0}
#box{height:50vh;overflow-y:auto;border:1px solid #999;background:#fff;position:relative}
.vhsticky{position:sticky;top:0;height:${stickyH}px;background:#222;color:#fff;font:16px sans-serif}
.vrow{position:absolute;left:0;right:0;font:14px/40px sans-serif;color:#333;white-space:nowrap}
#rail{position:fixed;left:0;top:calc(50vh + 40px);width:180px;height:250px;overflow-y:auto;border:1px solid #bbb;background:#fafafa}
</style></head>
<body data-om-fp-virtual="box"${stickyH ? ` data-om-fp-sticky="${stickyH},0"` : ''}>
<div id="box">${stickyH ? '<div class="vhsticky">容器内吸顶条</div>' : ''}${sub ? '<div id="sub" style="width:400px;height:400px;overflow-y:auto;border:1px solid #b66"><div style="height:2400px">嵌套滚动区（≥4% 视口面积 → 该页应被拒）</div></div>' : ''}<div id="vspacer" style="position:relative;height:${spacerH}px"></div></div>
<p style="margin:8px">容器外的普通文档流文字（不该进长图）。</p>
${rail ? '<div id="rail"><div style="height:2000px">小滚动栏（面积 &lt;4% 视口，不参与判定）</div></div>' : ''}
${mode === 'rows' ? `<script>${ROWS_SCRIPT}</script>` : ''}${mode === 'grow' ? `<script>${GROW_SCRIPT}</script>` : ''}
</body></html>`;
};
const hscrollPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>FP HScroll 长图测试</title><style>body{margin:0}</style></head><body><div style="width:2600px;height:1200px;background:repeating-linear-gradient(90deg,#eee 0 100px,#ddd 100px 200px)">横向超宽内容（scrollW &gt; docW+2 → h-scroll 拒绝）</div></body></html>`;
// r36 任务四：全高 fixed 侧栏（复刻 Flink 文档站 nav#TableOfContents 256×视口高）。
// 目录内容不超高（不滚），滚动面保持 root；侧栏橙色 rgb(255,216,168) 是像素断言的判别色
const stickySidePage = () => `<!doctype html><html><head><meta charset="utf-8"><title>FP StickySide 长图测试</title><style>
body{margin:0;background:#ffffff}
#side{position:fixed;left:0;top:0;width:256px;height:100vh;background:rgb(255,216,168);z-index:9}
#TableOfContents{position:fixed;left:0;top:0;width:256px;height:100vh;overflow:auto}
.doc{margin-left:256px;height:2400px;font:14px/22px sans-serif;color:#333;padding:8px;box-sizing:border-box}
</style></head><body>
<div id="side"><nav id="TableOfContents"><div style="padding:8px;font:13px sans-serif;color:#444">目录（全高固定侧栏，复刻 Flink 文档站）<ul><li>概述</li><li>连接参数</li><li>DDL 语法</li><li>DML 语法</li><li>函数</li><li>附录</li></ul></div></nav></div>
<div class="doc">FP-StickySide 内容区：侧栏整帧隐藏后这里应贯穿整幅长图。</div>
</body></html>`;

const web = createServer((q, r) => {
  const path = (q.url || '/').split('?')[0];
  const serve = (html) => { r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); r.end(html); };
  if (path === '/long') serve(page({ height: 2600, title: 'FP Long' }));
  else if (path === '/sticky') serve(page({ height: 2600, sticky: '64,0', title: 'FP Sticky' }));
  else if (path === '/inner') serve(boxPage({ mode: 'tall', title: 'FP Inner' }));
  else if (path === '/vinner') serve(boxPage({ stickyH: 48, mode: 'rows', rail: true, title: 'FP VInner' }));
  else if (path === '/vgrow') serve(boxPage({ stickyH: 48, mode: 'grow', title: 'FP VGrow' }));
  else if (path === '/nested') serve(boxPage({ mode: 'nested', sub: true, title: 'FP Nested' }));
  else if (path === '/hscroll') serve(hscrollPage());
  else if (path === '/toolong') serve(page({ height: 20600, title: 'FP TooLong' }));
  else if (path === '/short') serve(page({ height: 1300, title: 'FP Short' }));
  else if (path === '/sidefixed') serve(stickySidePage());
  else if (path === '/doc.pdf') serve(page({ height: 600, title: 'FP Pdf' })); // URL 以 .pdf 结尾即触发预检
  else serve(page({ title: 'FP Base' }));
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${web.address().port}`;
const QUESTION = 'FPQ 这张长图整体是什么布局？请概括。';
const FOLLOWUP = 'FPF2 上一条的布局再展开讲讲';
const mock = await startMockLlm({ respond: () => ({ text: 'mock 回答：长图收到，按色带概括如下。' }) });

// ---- 采集桩：按真实 scrollY 合成视口位图（编号色带 + 分隔条 + 可选吸附条覆盖）----
// r34：data-om-fp-virtual 指定的容器页走容器分支——位图先白铺整窗，再裁到容器可视盒
//（与离屏 cropToRect 同一套 rect 算法：rect + border → clientWidth/Height），色带按容器
// scrollTop 定位、吸顶条画在容器顶，与驱动的容器坐标基一致
function fpStubCapture(windowId, opts, cb) {
  (async () => {
    const [t] = await chrome.tabs.query({ active: true, windowId });
    if (!t || t.id == null) { cb(''); return; }
    const results = await chrome.scripting.executeScript({
      target: { tabId: t.id },
      world: 'MAIN',
      func: () => {
        const V = window.innerHeight, winW = window.innerWidth, dpr = window.devicePixelRatio || 1;
        const bw = Math.max(1, Math.round(winW * dpr)), bh = Math.max(1, Math.round(V * dpr));
        const c = document.createElement('canvas'); c.width = bw; c.height = bh;
        const ctx = c.getContext('2d');
        const sxb = bw / winW;
        const PAL = [[228, 64, 58], [24, 160, 88], [56, 90, 214], [214, 150, 24], [150, 60, 200], [20, 170, 180]];
        const BH = 600, SEP = 2;
        const cfg = document.body.getAttribute('data-om-fp-sticky') || '';
        const boxEl = document.body.getAttribute('data-om-fp-virtual') ? document.getElementById(document.body.getAttribute('data-om-fp-virtual')) : null;
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, bw, bh);
        if (boxEl) {
          const r = boxEl.getBoundingClientRect();
          const cs = getComputedStyle(boxEl);
          const bx = Math.round((r.left + (parseFloat(cs.borderLeftWidth) || 0)) * sxb);
          const by = Math.round((r.top + (parseFloat(cs.borderTopWidth) || 0)) * sxb);
          const bw2 = Math.max(1, Math.round(boxEl.clientWidth * sxb));
          const bh2 = Math.max(1, Math.round(boxEl.clientHeight * sxb));
          const sTop = boxEl.scrollTop;
          ctx.save();
          ctx.beginPath();
          ctx.rect(bx, by, bw2, bh2);
          ctx.clip();
          const first = Math.max(0, Math.floor(sTop / BH) - 1), last = Math.floor((sTop + boxEl.clientHeight) / BH) + 1;
          for (let b = first; b <= last; b++) {
            const col = PAL[b % PAL.length];
            const Y0 = Math.max(by, by + Math.round((b * BH - sTop) * sxb)), Y1 = Math.min(by + bh2, by + Math.round(((b + 1) * BH - sTop) * sxb));
            if (Y1 > Y0) { ctx.fillStyle = 'rgb(' + col.join(',') + ')'; ctx.fillRect(bx, Y0, bw2, Y1 - Y0); }
            if (b > 0) {
              const S0 = Math.max(by, by + Math.round((b * BH - sTop) * sxb)), S1 = Math.min(by + bh2, by + Math.round((b * BH + SEP - sTop) * sxb));
              if (S1 > S0) { ctx.fillStyle = '#000000'; ctx.fillRect(bx, S0, bw2, S1 - S0); }
            }
          }
          if (cfg) {
            const ht = Math.round(Number(cfg.split(',')[0] || 0) * sxb);
            const hb = Math.round(Number(cfg.split(',')[1] || 0) * sxb);
            if (ht > 0) { ctx.fillStyle = '#111111'; ctx.fillRect(bx, by, bw2, ht); }
            if (hb > 0) { ctx.fillStyle = '#333333'; ctx.fillRect(bx, by + bh2 - hb, bw2, hb); }
          }
          ctx.restore();
          return c.toDataURL('image/png');
        }
        const sy = window.scrollY;
        const first = Math.max(0, Math.floor(sy / BH) - 1), last = Math.floor((sy + V) / BH) + 1;
        for (let b = first; b <= last; b++) {
          const col = PAL[b % PAL.length];
          const Y0 = Math.max(0, Math.round((b * BH - sy) * sxb)), Y1 = Math.min(bh, Math.round(((b + 1) * BH - sy) * sxb));
          if (Y1 > Y0) { ctx.fillStyle = 'rgb(' + col.join(',') + ')'; ctx.fillRect(0, Y0, bw, Y1 - Y0); }
          if (b > 0) {
            const S0 = Math.max(0, Math.round((b * BH - sy) * sxb)), S1 = Math.min(bh, Math.round((b * BH + SEP - sy) * sxb));
            if (S1 > S0) { ctx.fillStyle = '#000000'; ctx.fillRect(0, S0, bw, S1 - S0); }
          }
        }
        if (cfg) {
          const ht = Math.round(Number(cfg.split(',')[0] || 0) * dpr);
          const hb = Math.round(Number(cfg.split(',')[1] || 0) * dpr);
          if (ht > 0) { ctx.fillStyle = '#111111'; ctx.fillRect(0, 0, bw, ht); }
          if (hb > 0) { ctx.fillStyle = '#333333'; ctx.fillRect(0, bh - hb, bw, hb); }
        }
        return c.toDataURL('image/png');
      },
    });
    cb(results && results[0] && typeof results[0].result === 'string' ? results[0].result : '');
  })().catch(() => cb(''));
}
// SW 可能空闲重启（模块作用域的桩随之没了）：每个桩化场景前都重装一次
const installStub = async () => {
  const s = await browser.sw();
  await s.evaluate(`self.__omFpTestSetCapture(${fpStubCapture.toString()}); 'ok'`);
  s.close();
};

// ---- 理想函数与像素断言 ----
const PAL = [[228, 64, 58], [24, 160, 88], [56, 90, 214], [214, 150, 24], [150, 60, 200], [20, 170, 180]];
const BH = 600;
const expectedAt = (docRow) => {
  const b = Math.floor(docRow / BH);
  const off = docRow - b * BH;
  if (b > 0 && off < 2.5) return [0, 0, 0];
  return PAL[((b % PAL.length) + PAL.length) % PAL.length];
};
const fpTestExpr = (ysJson) => `(() => { const h = (self.__omFpTest && self.__omFpTest()); if (!h) return 'null'; const d = h.dims(); const ys = ${ysJson}; const pts = []; for (const y of ys) for (const fx of [0.1, 0.5, 0.9]) { const x = Math.max(0, Math.min(d.w - 1, Math.round(d.w * fx))); pts.push([x, y, h.px(x, y)]); } return JSON.stringify({ dims: d, pts }); })()`;
const assertPixels = (label, data, { W, H, dpr = 1, skipTop = 0 }) => {
  const { dims, pts } = data;
  const k = dims.w / W;
  check(`${label}：输出宽 = 文档宽×dpr 缩放（≤1280）`, Math.abs(dims.w - Math.min(1280, Math.round(W * dpr))) <= 2, `dims=${JSON.stringify(dims)} W=${W} dpr=${dpr}`);
  const hExpect = Math.round(k * H);
  check(`${label}：输出高 == D(H)（覆盖全文不裁尾，行比例无漂移）`, Math.abs(dims.h - hExpect) <= 3, `h=${dims.h} expect=${hExpect}`);
  const bad = [];
  let sampled = 0;
  for (const [x, y, rgb] of pts) {
    if (y < skipTop) continue;
    const docRow = (y + 0.5) / k;
    const frac = docRow - Math.floor(docRow / BH) * BH;
    if (frac < 10 || frac > BH - 12) continue; // 避开分隔条与绘制取整边
    sampled += 1;
    const exp = expectedAt(docRow);
    if (Math.abs(rgb[0] - exp[0]) > 10 || Math.abs(rgb[1] - exp[1]) > 10 || Math.abs(rgb[2] - exp[2]) > 10) {
      bad.push(`(${x},${y}) got=${rgb.join(',')} want=${exp.join(',')} docRow=${docRow.toFixed(0)}`);
      if (bad.length > 6) break;
    }
  }
  check(`${label}：色带像素连续（编号帧色块顺序正确、接缝行号连续）`, bad.length === 0 && sampled > 40, `${sampled} 点 ${bad.join(' | ')}`);
};

const browser = await launch({ port: 9440 });
try {
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p', name: 'Mock', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'k', models: ['m'] }],
      activeProviderId: 'p',
      agentBridge: { url: 'ws://127.0.0.1:39299' },
      chat: { defaultEngine: 'llm' },
    },
    ...convSeedObj([]),
  });
  sw0.close();

  // ---- 工具 ----
  const chipNames = (sess) => sess.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent)`);
  const shotChips = (sess) => sess.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).filter((t) => t.startsWith('screenshot-')).length`);
  const firstShotChip = async (sess) => await sess.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).find((t) => t.startsWith('screenshot-')) || ''`);
  const toastNow = (sess) => sess.evaluate(`(() => { const t = document.getElementById('om-toast'); return { text: t?.textContent || '', shown: !!t?.classList.contains('om-toast--show') }; })()`);
  const waitToast = async (sess, re, timeout = 12000) => {
    const ok = await waitFor(async () => { const t = await toastNow(sess); return t.shown && re.test(t.text); }, { timeout, interval: 120 });
    if (!ok) throw new Error(`toast 未出现：${re} — ${JSON.stringify(await toastNow(sess))}`);
  };
  const waitChip = async (sess, timeout = 30000, notName = '') => {
    // notName：等一个「与它不同的新 chip 名」（覆盖替换场景旧 chip 还在，不能被它提前满足）
    const name = await waitFor(async () => {
      const n = await firstShotChip(sess);
      return n && n !== notName ? n : '';
    }, { timeout, interval: 200 });
    if (!/^screenshot-\d{6}\.jpg$/.test(name || '')) {
      const jobsSnap = await (async () => { try { const s = await browser.sw(); const r = await s.evaluate(`JSON.stringify(self.__omFpJobs ? self.__omFpJobs() : null)`); s.close(); return r; } catch { return 'sw-err'; } })();
      throw new Error(`截图 chip 未出现（${timeout}ms）：${JSON.stringify(await chipNames(sess))} toast=${JSON.stringify(await toastNow(sess))} jobs=${jobsSnap}`);
    }
    return name;
  };
  const removeShotChip = async (sess) => {
    await sess.evaluate(`(() => { const chips = [...document.querySelectorAll('.om-input-card .om-attach-chip')]; const c = chips.find((x) => (x.querySelector('.om-chip-name')?.textContent || '').startsWith('screenshot-')); c?.querySelector('button')?.click(); return 1; })()`);
    await waitFor(async () => (await shotChips(sess)) === 0, { timeout: 4000, interval: 150 });
  };
  const scrollY = (sess) => sess.evaluate(`window.scrollY`);
  const waitScrolled = async (sess) => { const ok = await waitFor(async () => Number(await scrollY(sess)) > 50, { timeout: 8000, interval: 80 }); if (!ok) throw new Error('任务没有滚动起来（可能根本没开跑）'); };
  const pageState = (sess) => sess.evaluate(`JSON.stringify({ htmlStyle: document.documentElement.getAttribute('style'), bodyStyle: document.body.getAttribute('style'), ballDisplay: getComputedStyle(document.getElementById('om-widget-host') || document.body).display })`);
  // 收起态卡只隐藏不销毁：优先等新 target，4 秒没有再按宿主页参数匹配已有 target
  const openCard = async (urlPrefix) => {
    const before = new Set((await browser.targets()).map((x) => x.id));
    const sw = await browser.sw();
    await sw.evaluate(`chrome.tabs.query({}).then((ts) => { const t = ts.find((x) => (x.url || '').startsWith(${JSON.stringify(urlPrefix)})); return chrome.tabs.sendMessage(t.id, { type: 'om:open-card' }); }).then(() => 'ok')`);
    sw.close();
    const cardT = (ts) => ts.filter((x) => x.type === 'iframe' && x.url.includes('/src/sidepanel/sidepanel.html'));
    let t = await waitFor(async () => cardT(await browser.targets()).find((x) => !before.has(x.id)), { timeout: 4000 }).catch(() => null);
    if (!t) {
      t = await waitFor(async () => cardT(await browser.targets()).find((x) => { try { return decodeURIComponent(x.url).includes(urlPrefix); } catch { return false; } }), { timeout: 12000 });
    }
    const s = await connect(t.webSocketDebuggerUrl);
    await s.send('Runtime.enable');
    await s.send('Page.enable');
    await waitFor(() => s.evaluate(`!!document.getElementById('om-engine')`));
    return s;
  };
  const offSession = async () => {
    const t = (await browser.targets()).find((x) => x.type !== 'service_worker' && x.url.includes('src/page/offscreen.html'));
    if (!t) return null;
    const s = await connect(t.webSocketDebuggerUrl);
    await s.send('Runtime.enable');
    return s;
  };
  // 挂离屏错误日志转发（loop fail 的 console.error 诊断线）；离屏文档被租约关闭后旧会话失效，重挂即可
  const attachOffLog = async () => {
    const s = await waitFor(async () => offSession(), { timeout: 8000, interval: 300 }).catch(() => null);
    if (!s) return null;
    s.on((m) => {
      if (m.method === 'Runtime.consoleAPICalled') {
        const line = (m.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (line.includes('[om-fp]')) console.log('[diag-off]', line.slice(0, 400));
      }
      if (m.method === 'Runtime.exceptionThrown') console.log('[diag-off-EXC]', JSON.stringify(m.params.exceptionDetails).slice(0, 300));
    });
    return s;
  };
  const geomOf = (sess) => sess.evaluate(`JSON.stringify({ W: document.documentElement.clientWidth, H: document.documentElement.scrollHeight })`);
  // 容器页（r34）：滚动基是 #box——几何与滚动位都从容器上读
  const geomOfBox = (sess) => sess.evaluate(`(() => { const b = document.getElementById('box'); return JSON.stringify({ W: b.clientWidth, H: b.scrollHeight, V: b.clientHeight }); })()`);
  const boxScrollTop = (sess) => sess.evaluate(`document.getElementById('box') ? document.getElementById('box').scrollTop : -1`);
  const waitBoxScrolled = async (sess) => {
    const ok = await waitFor(async () => Number(await boxScrollTop(sess)) > 50, { timeout: 8000, interval: 80 });
    if (!ok) throw new Error('容器任务没有滚动起来（可能根本没开跑）');
  };

  // ============ A. 真实链路冒烟（不装桩）：/short 两屏，真 captureVisibleTab ============
  const tabShort = await browser.openTab(`${BASE}/short`, { wait: 2000 });
  await tabShort.send('Page.bringToFront');
  await sleep(400);
  const cardA = await openCard(`${BASE}/short`);
  check('composer 带「整页长图」按钮', await cardA.evaluate(`!!document.getElementById('om-fp-btn')`));
  await cardA.evaluate(`document.getElementById('om-fp-btn').click()`);
  const chipA = await waitChip(cardA, 40000);
  check('真实链路冒烟：逐屏滚动截图 → chip（真 captureVisibleTab）', /^screenshot-\d{6}\.jpg$/.test(chipA), chipA);
  await sleep(1100); // 隔开秒级文件名
  await cardA.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitChip(cardA, 40000, chipA); // 等名字变化 = 第二次任务真完成（旧 chip 在场不能算数）
  check('再点一次：仍只有一张截图 chip（覆盖替换，r30 附件管线复用）', (await shotChips(cardA)) === 1, String(await shotChips(cardA)));
  await removeShotChip(cardA);
  check('点 × 移除：chip 消失', (await shotChips(cardA)) === 0);
  cardA.close();

  // ============ A2. r36 任务四：全高 fixed 侧栏改隐藏（真实链路，不装桩）============
  // Flink 文档站复现：256×视口高 fixed 侧栏 → 旧口径 h>200 判 ambiguous 拒绝；新口径
  // classifySticky 给隐藏清单 → capturePre 整帧隐藏 → 长图成功且侧栏不在图中。注意
  // r36 任务二生效后失败也会自动补截单屏出 chip——成功与否必须看 toast 口径与图像高度
  const tabSide = await browser.openTab(`${BASE}/sidefixed`, { wait: 2000 });
  await tabSide.send('Page.bringToFront');
  await sleep(400);
  const cardSide = await openCard(`${BASE}/sidefixed`);
  await cardSide.evaluate(`document.getElementById('om-fp-btn').click()`);
  // 全程旁听 toast：不应出现「无法确定完整正文区域」（ambiguous 口径消失），应见成功口径
  let sawAmbig = false;
  let sawOkToast = false;
  const chipS = await waitFor(async () => {
    const t = await toastNow(cardSide);
    if (/无法确定完整正文区域/.test(t.text)) sawAmbig = true;
    if (/整页长图已加入输入框/.test(t.text)) sawOkToast = true;
    const n = await shotChips(cardSide);
    return n > 0 ? await firstShotChip(cardSide) : '';
  }, { timeout: 45000, interval: 150 }).catch(() => '');
  check('A2 长图成功出图：chip 到位且为多帧高度（真实 captureVisibleTab）', /^screenshot-\d{6}\.jpg$/.test(chipS), `chip="${chipS}" toast=${JSON.stringify(await toastNow(cardSide))}`);
  check('A2 不弹「无法确定完整正文区域」（ambiguous 口径消失）', !sawAmbig, `sawAmbig=${sawAmbig} toast=${JSON.stringify(await toastNow(cardSide))}`);
  check('A2 成功口径 toast（整页长图已加入输入框）', sawOkToast, JSON.stringify(await toastNow(cardSide)));
  // 离屏文档取最终画布（永久钩子 __omFpTest，桩不桩都在）：左带 256px 内采样
  await (await browser.sw()).evaluate(`(async () => { const c = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }); if (!c.length) await chrome.offscreen.createDocument({ url: 'src/page/offscreen.html', reasons: ['BLOBS'], justification: 'e2e 采样' }); return 'ok'; })()`);
  const offsS = await waitFor(async () => offSession(), { timeout: 8000, interval: 300 });
  const sideExpr = (ysJson) => `(() => { const h = (self.__omFpTest && self.__omFpTest()); if (!h) return 'null'; const d = h.dims(); const ys = ${ysJson}; const pts = []; for (const y of ys) for (const fx of [0.02, 0.1, 0.18]) { const x = Math.max(0, Math.min(d.w - 1, Math.round(d.w * fx))); pts.push([x, y, h.px(x, y)]); } return JSON.stringify({ dims: d, pts }); })()`;
  const dS = JSON.parse(await offsS.evaluate(sideExpr('[]')));
  check('A2 出图是多帧长图：高度 >1500（单屏补截到不了）', dS.dims && dS.dims.h > 1500, JSON.stringify(dS.dims));
  const ysS = []; for (let y = 4; y < dS.dims.h; y += 47) ysS.push(y);
  const sS = JSON.parse(await offsS.evaluate(sideExpr(JSON.stringify(ysS))));
  const hitSide = sS.pts.filter(([, , rgb]) => Math.abs(rgb[0] - 255) <= 14 && Math.abs(rgb[1] - 216) <= 14 && Math.abs(rgb[2] - 168) <= 14).length;
  check('A2 侧栏不在长图中：左带全部采样零命中侧栏橙', sS.pts.length > 40 && hitSide === 0, `命中 ${hitSide}/${sS.pts.length} ${JSON.stringify(sS.pts.slice(0, 6))}`);
  const whiteS = sS.pts.filter(([, , rgb]) => rgb[0] >= 235 && rgb[1] >= 235 && rgb[2] >= 235).length;
  check('A2 隐藏后左带即正文底色：≥80% 采样接近白', whiteS / sS.pts.length >= 0.8, `${whiteS}/${sS.pts.length}`);
  await offsS.close();
  await shot(tabSide, 'r36-sidefixed-chip.png'); // 截图：r36 任务四场景（侧栏页 + 长图 chip）
  // 采完恢复：标记摘干净、侧栏重新可见
  const cleanedS = await waitFor(async () => (await tabSide.evaluate(`document.querySelectorAll('[data-om-fp-sticky]').length`)) === 0, { timeout: 6000, interval: 200 }).catch(() => null);
  const sideState = await tabSide.evaluate(`JSON.stringify({ side: getComputedStyle(document.getElementById('side')).display, toc: getComputedStyle(document.getElementById('TableOfContents')).display, tags: document.querySelectorAll('[data-om-fp-sticky]').length })`);
  const st8 = JSON.parse(sideState);
  check('A2 采完恢复：吸附标记清干净、侧栏重新可见', cleanedS && st8.side !== 'none' && st8.toc !== 'none' && st8.tags === 0, sideState);
  await removeShotChip(cardSide);
  cardSide.close();

  // ============ B. 主链路（桩 + 像素断言，页内卡发起）============
  // 提前建离屏文档并转发它的错误日志（loop fail 诊断线）
  await (await browser.sw()).evaluate(`(async () => { const c = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }); if (!c.length) await chrome.offscreen.createDocument({ url: 'src/page/offscreen.html', reasons: ['BLOBS'], justification: 'e2e 诊断' }); return 'ok'; })()`);
  await attachOffLog();
  const tabLong = await browser.openTab(`${BASE}/long`, { wait: 2000 });
  await tabLong.send('Page.bringToFront');
  await sleep(400);
  const cardLong = await openCard(`${BASE}/long`);
  await installStub();
  const nReq0 = mock.requests.length;
  await cardLong.evaluate(`document.getElementById('om-fp-btn').click()`);
  const sawProgress = await waitFor(async () => { const t = await toastNow(cardLong); return /整页长图 \d+\/\d+/.test(t.text) || /正在截取整页长图/.test(t.text); }, { timeout: 6000, interval: 60 }).catch(() => null);
  check('进行中有进度提示（正在截取… / 整页长图 n/N）', !!sawProgress);
  await waitChip(cardLong);
  check('未点发送：mock LLM 零请求（只挂 chip 不发送）', mock.requests.length === nReq0, String(mock.requests.length));
  const geomB = JSON.parse(await geomOf(tabLong));
  let offs = await offSession();
  const d1 = JSON.parse(await offs.evaluate(fpTestExpr('[]')));
  const ys = []; for (let y = 4; y < d1.dims.h; y += 53) ys.push(y);
  const s1 = JSON.parse(await offs.evaluate(fpTestExpr(JSON.stringify(ys))));
  assertPixels('长图主链路', s1, { W: geomB.W, H: geomB.H, dpr: Number(await tabLong.evaluate(`window.devicePixelRatio`) || 1) });
  await offs.close();
  await shot(tabLong, 'r31-fp-chip.png');
  await removeShotChip(cardLong);

  // ============ M. busy：任务进行中，另一个宿主发起 → busy 提示，原任务不受影响 ============
  // 聊天页先开（激活切换发生在无任务时）；任务跑起来后 /long 必须保持活动标签
  //（后台标签 rAF 停摆，驱动 waitSettle 会挂到看门狗），聊天页按钮经 CDP 后台点击、不切激活
  const chatUrl = `chrome-extension://${browser.extId}/src/chatpage/chat.html`;
  const chat = await browser.openTab(chatUrl, { wait: 2500 });
  await waitFor(() => chat.evaluate(`!!document.getElementById('om-engine')`), { timeout: 10000 });
  await tabLong.send('Page.bringToFront');
  await sleep(400);
  await cardLong.evaluate(`document.getElementById('om-fp-btn').click()`);
  await sleep(500); // 任务已注册
  await chat.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(chat, /已有整页截图在进行中/);
  await waitChip(cardLong, 30000);
  check('busy：进行中的原任务不受影响，照常出 chip', (await shotChips(cardLong)) === 1, String(await shotChips(cardLong)));
  await removeShotChip(cardLong);

  // ============ C. Esc 取消 + 页面完全还原 + 幂等重试 ============
  await tabLong.send('Page.bringToFront');
  await sleep(300);
  await installStub();
  await attachOffLog();
  await cardLong.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitScrolled(tabLong);
  await cardLong.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitToast(cardLong, /已取消整页截图/);
  await waitFor(async () => Number(await scrollY(tabLong)) === 0, { timeout: 8000, interval: 100 });
  const stC = JSON.parse(await pageState(tabLong));
  check('Esc 取消：页面完全还原（滚动位 0、内联样式清空、浮窗恢复）', stC.htmlStyle === null && stC.bodyStyle === null && stC.ballDisplay !== 'none', JSON.stringify(stC));
  check('Esc 取消：无新 chip', (await shotChips(cardLong)) === 0);
  await cardLong.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitChip(cardLong);
  check('取消后重试：再次成功（幂等可重试）', (await shotChips(cardLong)) === 1);
  await removeShotChip(cardLong);

  // ============ D. 用户滚动（wheel）取消 ============
  await installStub();
  await cardLong.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitScrolled(tabLong);
  await tabLong.evaluate(`window.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 }))`);
  await waitToast(cardLong, /已取消整页截图/);
  await waitFor(async () => Number(await scrollY(tabLong)) === 0, { timeout: 8000, interval: 100 });
  check('用户滚动取消：页面还原（滚动位 0）', Number(await scrollY(tabLong)) === 0);
  check('用户滚动取消：无新 chip', (await shotChips(cardLong)) === 0);

  // ============ E. 切页取消 ============
  const tcr = await browser.openTab('chrome://version/', { wait: 2500 });
  await installStub();
  await tabLong.send('Page.bringToFront');
  await sleep(400);
  await cardLong.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitScrolled(tabLong);
  await browser.activate(tcr.targetId);
  await sleep(300);
  await waitToast(cardLong, /页面已切换，整页截图已停止/, 15000);
  await waitFor(async () => Number(await scrollY(tabLong)) === 0, { timeout: 8000, interval: 100 });
  check('切页取消：页面还原（滚动位 0）', Number(await scrollY(tabLong)) === 0);
  await tabLong.send('Page.bringToFront');
  await sleep(400);

  // ============ F. 失焦取消（新浏览器窗口抢焦点）============
  await installStub();
  await cardLong.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitScrolled(tabLong);
  const ver = await (await fetch(`${browser.base}/json/version`)).json();
  const bws = await connect(ver.webSocketDebuggerUrl);
  const newWin = await bws.send('Target.createTarget', { url: `${BASE}/short`, newWindow: true });
  await sleep(600);
  await fetch(`${browser.base}/json/activate/${newWin.targetId}`).catch(() => {});
  let fws = null;
  try {
    const t = (await browser.targets()).find((x) => x.id === newWin.targetId);
    if (t) { fws = await connect(t.webSocketDebuggerUrl); await fws.send('Page.enable'); await fws.send('Page.bringToFront'); }
  } catch { /* 尽力抢焦点 */ }
  await waitToast(cardLong, /页面已切换，整页截图已停止|整页截图已中断/, 15000);
  if (newWin.targetId) { await bws.send('Target.closeTarget', { targetId: newWin.targetId }).catch(() => {}); }
  bws.close(); if (fws) fws.close();
  await waitFor(async () => Number(await scrollY(tabLong)) === 0, { timeout: 8000, interval: 100 });
  await tabLong.send('Page.bringToFront');
  await sleep(400);
  check('失焦取消：页面还原（滚动位 0）', Number(await scrollY(tabLong)) === 0);

  // ============ G. 超长拒绝（20,000 行预算）+ 失败保留旧附件 ============
  const tabToolong = await browser.openTab(`${BASE}/toolong`, { wait: 2200 });
  await tabToolong.send('Page.bringToFront');
  await sleep(400);
  const cardT = await openCard(`${BASE}/toolong`);
  await cardT.evaluate(`(() => { const dt = new DataTransfer(); dt.items.add(new File(['hello notes'], 'notes.txt', { type: 'text/plain' })); document.querySelector('.om-input-card').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true })); return 1; })()`);
  await waitFor(async () => await cardT.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).some((s) => s === 'notes.txt')`), { timeout: 4000 });
  await cardT.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(cardT, /页面过长，未生成长图，已自动改截当前屏/);
  await waitChip(cardT, 20000); // r36 起拒绝即自动补截当前屏（chip 出现 = 降级生效）
  const notesThere = async () => await cardT.evaluate(`[...document.querySelectorAll('.om-input-card .om-attach-chip .om-chip-name')].map((s) => s.textContent).some((s) => s === 'notes.txt')`);
  check('超长拒绝：非截图附件保留（失败不碰旧草稿）', await notesThere(), JSON.stringify(await chipNames(cardT)));
  check('超长拒绝：自动补截只挂一张当前屏 chip（不拆张）', (await shotChips(cardT)) === 1, String(await shotChips(cardT)));
  check('超长拒绝：准备阶段即拒，页面未被滚动', Number(await scrollY(tabToolong)) === 0);
  cardT.close();

  // ============ H. 内滚动容器主面（r34 起支持）：静态内滚页成功出图 + 像素断言 ============
  const tabInner = await browser.openTab(`${BASE}/inner`, { wait: 2000 });
  await tabInner.send('Page.bringToFront');
  await sleep(400);
  const cardInner = await openCard(`${BASE}/inner`);
  await installStub();
  await cardInner.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitChip(cardInner, 60000);
  const geomI = JSON.parse(await geomOfBox(tabInner));
  offs = await offSession();
  const dI = JSON.parse(await offs.evaluate(fpTestExpr('[]')));
  const ysI = []; for (let y = 4; y < dI.dims.h; y += 53) ysI.push(y);
  const sI = JSON.parse(await offs.evaluate(fpTestExpr(JSON.stringify(ysI))));
  assertPixels('内滚容器长图', sI, { W: geomI.W, H: geomI.H, dpr: Number(await tabInner.evaluate(`window.devicePixelRatio`) || 1) });
  await offs.close();
  check('内滚容器：滚动基在容器（宿主窗口没被滚动）', Number(await scrollY(tabInner)) === 0);
  await removeShotChip(cardInner);
  cardInner.close();

  // ============ H2. 嵌套多滚容器拒绝（主容器内再嵌 ≥4% 视口面积的可滚区）============
  const tabNested = await browser.openTab(`${BASE}/nested`, { wait: 2000 });
  await tabNested.send('Page.bringToFront');
  await sleep(400);
  const cardNested = await openCard(`${BASE}/nested`);
  await cardNested.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(cardNested, /页面里有多层滚动区域，暂不支持整页长图，已自动改截当前屏/);
  await waitChip(cardNested, 20000); // r36 起拒绝即自动补截当前屏（chip 出现 = 降级生效）
  check('嵌套滚动拒绝：自动补截挂 1 张当前屏 chip、页面未被滚动', (await shotChips(cardNested)) === 1 && Number(await scrollY(tabNested)) === 0
    && Number(await boxScrollTop(tabNested)) === 0, String(await shotChips(cardNested)));
  cardNested.close();

  // ============ H3. 横向溢出拒绝（scrollW > docW+2 → h-scroll 细分码）============
  const tabHs = await browser.openTab(`${BASE}/hscroll`, { wait: 2000 });
  await tabHs.send('Page.bringToFront');
  await sleep(400);
  const cardHs = await openCard(`${BASE}/hscroll`);
  await cardHs.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(cardHs, /页面横向超宽，暂不支持整页长图，已自动改截当前屏/);
  await waitChip(cardHs, 20000); // r36 起拒绝即自动补截当前屏（chip 出现 = 降级生效）
  check('横向超宽拒绝：自动补截挂 1 张当前屏 chip、页面未被滚动', (await shotChips(cardHs)) === 1 && Number(await scrollY(tabHs)) === 0, String(await shotChips(cardHs)));
  cardHs.close();

  // ============ H4. 虚拟渲染容器（/vinner）：容器内吸顶条 + Esc 取消还原 + 幂等重试像素断言 ============
  const tabV = await browser.openTab(`${BASE}/vinner`, { wait: 2000 });
  await tabV.send('Page.bringToFront');
  await sleep(400);
  const cardV = await openCard(`${BASE}/vinner`);
  await installStub();
  await cardV.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitBoxScrolled(tabV);
  await cardV.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitToast(cardV, /已取消整页截图/);
  await waitFor(async () => Number(await boxScrollTop(tabV)) === 0, { timeout: 8000, interval: 100 });
  const boxStyleV = await tabV.evaluate(`document.getElementById('box').getAttribute('style') || ''`);
  check('容器 Esc 取消：容器滚动位回 0、容器内联样式还原（无残留 pin）',
    Number(await boxScrollTop(tabV)) === 0 && !boxStyleV.includes('scroll-behavior') && !boxStyleV.includes('overscroll-behavior') && !boxStyleV.includes('scroll-snap'),
    boxStyleV);
  check('容器 Esc 取消：无 chip', (await shotChips(cardV)) === 0);
  // 幂等重试：同页再来一次，出图 + 全量像素断言（虚拟行滚动重写 DOM 不碍拼接）
  await cardV.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitChip(cardV, 60000);
  const geomV = JSON.parse(await geomOfBox(tabV));
  offs = await offSession();
  const dV = JSON.parse(await offs.evaluate(fpTestExpr('[]')));
  const ysV = []; for (let y = 4; y < dV.dims.h; y += 53) ysV.push(y);
  const sV = JSON.parse(await offs.evaluate(fpTestExpr(JSON.stringify(ysV))));
  assertPixels('虚拟渲染容器长图', sV, { W: geomV.W, H: geomV.H, dpr: Number(await tabV.evaluate(`window.devicePixelRatio`) || 1), skipTop: 50 });
  const headV = sV.pts.find(([x, y]) => y === 4);
  check('容器内吸顶条：首帧保留在容器顶（一次，深色条）', !!headV && Math.abs(headV[2][0] - 17) <= 10 && Math.abs(headV[2][1] - 17) <= 10 && Math.abs(headV[2][2] - 17) <= 10, JSON.stringify(headV));
  await offs.close();
  check('虚拟渲染容器：滚动基在容器（宿主窗口没被滚动）', Number(await scrollY(tabV)) === 0);
  await shot(tabV, 'r34-fp-vinner.png');
  await removeShotChip(cardV);
  cardV.close();

  // ============ H5. 内容生长容器（/vgrow）：spacer 2400→4800，到底复量续拍到全高 ============
  // 走 section N 的离屏直连端口法（sidepanel 同路径）：fp:done 自带 frames 字段，能数到底复量续拍的帧数
  const tabG = await browser.openTab(`${BASE}/vgrow`, { wait: 2000 });
  await tabG.send('Page.bringToFront');
  await sleep(500);
  await installStub();
  const widG = await browser.sw().then(async (s) => { const r = await s.evaluate(`new Promise((res) => chrome.windows.getLastFocused((w) => res(w && w.id)))`); s.close(); return r; });
  offs = await offSession();
  const doneG = JSON.parse(await offs.evaluate(`(async () => { const port = chrome.runtime.connect({ name: 'om-fp' }); const done = new Promise((res) => port.onMessage.addListener((m) => { if (m && m.type === 'fp:done') res(m); })); port.postMessage({ type: 'fp:start', jobId: 'fp-e2e-grow1', windowId: ${JSON.stringify(widG)} }); const m = await done; return JSON.stringify({ ok: m.ok, code: m.code, w: m.w, h: m.h, frames: m.frames }); })()`));
  check('内容生长：fp:done ok', doneG.ok === true, JSON.stringify(doneG));
  check('内容生长：到底复量续拍，帧数 ≥4（2400 起步长到 4800 至少多拍两段）', doneG.frames >= 4, JSON.stringify(doneG));
  const geomG = JSON.parse(await geomOfBox(tabG));
  check('内容生长：容器 spacer 已长到全高（48 + 4800）', geomG.H === 48 + 4800, JSON.stringify(geomG));
  const dG = JSON.parse(await offs.evaluate(fpTestExpr('[]')));
  check('内容生长：成品高 ≈ D(生长后全高)，不裁尾', Math.abs(dG.dims.h - Math.round((dG.dims.w / geomG.W) * geomG.H)) <= 6, `h=${dG.dims.h} geom=${JSON.stringify(geomG)} done=${JSON.stringify(doneG)}`);
  await offs.close();
  check('内容生长：滚动基在容器（宿主窗口没被滚动）', Number(await scrollY(tabG)) === 0);

  // ============ I. 吸附条页面：裁剪拼接像素断言 ============
  const tabSticky = await browser.openTab(`${BASE}/sticky`, { wait: 2000 });
  await tabSticky.send('Page.bringToFront');
  await sleep(400);
  const cardS = await openCard(`${BASE}/sticky`);
  await installStub();
  await cardS.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitChip(cardS);
  const geomS = JSON.parse(await geomOf(tabSticky));
  offs = await offSession();
  const d2 = JSON.parse(await offs.evaluate(fpTestExpr('[]')));
  const ys2 = []; for (let y = 4; y < d2.dims.h; y += 53) ys2.push(y);
  const s2 = JSON.parse(await offs.evaluate(fpTestExpr(JSON.stringify(ys2))));
  assertPixels('吸附条长图', s2, { W: geomS.W, H: geomS.H, skipTop: 70, dpr: Number(await tabSticky.evaluate(`window.devicePixelRatio`) || 1) });
  const headPx = d2.dims ? s2.pts.find(([x, y]) => y === 4) : null;
  check('吸附条：首帧保留在顶部自然位置（一次，深色条）', !!headPx && Math.abs(headPx[2][0] - 17) <= 10 && Math.abs(headPx[2][1] - 17) <= 10 && Math.abs(headPx[2][2] - 17) <= 10, JSON.stringify(headPx));
  await offs.close();
  await removeShotChip(cardS);
  cardS.close();

  // ============ J. chrome://version 受限页（独立聊天页发起）============
  await browser.activate(tcr.targetId);
  await sleep(800);
  await chat.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(chat, /当前页面不支持整页截图，请切换到普通网页/);
  check('受限页：无新 chip', (await shotChips(chat)) === 0);

  // ============ K. PDF 预检 ============
  const tabPdf = await browser.openTab(`${BASE}/doc.pdf`, { wait: 1800 });
  await browser.activate(tabPdf.targetId);
  await sleep(600);
  await chat.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(chat, /PDF 查看器暂不支持整页截图，可尝试截取当前屏/);
  check('PDF 预检：无新 chip', (await shotChips(chat)) === 0);

  // ============ L. chat-front：活动标签就是聊天页自己 ============
  await browser.activate(chat.targetId);
  await sleep(600);
  await chat.evaluate(`document.getElementById('om-fp-btn').click()`);
  await waitToast(chat, /请切回目标网页，从侧栏或页内卡启动整页截图/);

  // ============ N. 无 sender.tab 端口（sidepanel 同路径）：windowId → 活动标签 ============
  await tabLong.send('Page.bringToFront');
  await sleep(500);
  await installStub();
  offs = await offSession();
  // offscreen 文档只有 chrome.runtime，没有 chrome.windows——windowId 从 SW 侧取
  const widN = await browser.sw().then(async (s) => { const r = await s.evaluate(`new Promise((res) => chrome.windows.getLastFocused((w) => res(w && w.id)))`); s.close(); return r; });
  const doneN = JSON.parse(await offs.evaluate(`(async () => { const port = chrome.runtime.connect({ name: 'om-fp' }); const done = new Promise((res) => port.onMessage.addListener((m) => { if (m && m.type === 'fp:done') res(m); })); port.postMessage({ type: 'fp:start', jobId: 'fp-e2e-sp1', windowId: ${JSON.stringify(widN)} }); const m = await done; return JSON.stringify({ ok: m.ok, code: m.code, w: m.w, h: m.h, frames: m.frames }); })()`));
  check('sidepanel 同路径（无 sender.tab + windowId）：fp:done ok', doneN.ok === true, JSON.stringify(doneN));
  const geomN = JSON.parse(await geomOf(tabLong));
  // 成品是输出像素（min(1280, round(W×dpr)) 宽、D(H) 高），不是 CSS 尺寸——按同一算式折算
  const dprN = Number(await tabLong.evaluate(`window.devicePixelRatio`) || 1);
  const expWN = Math.min(1280, Math.round(geomN.W * dprN));
  const expHN = Math.round((expWN / geomN.W) * geomN.H);
  check('sidepanel 同路径：成品尺寸与 /long 一致、≥3 帧', Math.abs(doneN.w - expWN) <= 2 && Math.abs(doneN.h - expHN) <= 6 && doneN.frames >= 3, `done=${JSON.stringify(doneN)} geom=${JSON.stringify(geomN)} exp=${expWN}x${expHN}`);
  await offs.close();

  // ============ O. 独立聊天页发起 + 发送线缆断言（仅当轮带图）============
  await browser.activate(tabLong.targetId);
  await sleep(500);
  await chat.evaluate(`document.getElementById('om-fp-btn').click()`);
  const chipO = await waitChip(chat, 40000);
  check('独立聊天页发起：整页长图 chip 出现', /^screenshot-\d{6}\.jpg$/.test(chipO), chipO);
  await chat.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(QUESTION)}; return 1; })()`);
  const nReq = mock.requests.length;
  await chat.evaluate(`document.getElementById('om-send').click()`);
  const req = await waitFor(() => mock.requests.length > nReq && mock.requests.at(-1), { timeout: 15000 });
  const rawUser = (req.raw?.messages || []).filter((m) => m.role === 'user').at(-1);
  const content = rawUser?.content;
  check('wire：user 消息 content 是块数组（text + image_url）', Array.isArray(content) && content.some((b) => b.type === 'text') && content.some((b) => b.type === 'image_url'), JSON.stringify(Array.isArray(content) ? content.map((b) => b.type) : typeof content));
  check('wire：text 块带用户输入', Array.isArray(content) && content.find((b) => b.type === 'text')?.text === QUESTION, JSON.stringify(content?.find?.((b) => b.type === 'text')?.text || '').slice(0, 80));
  const imgPart = Array.isArray(content) ? content.find((b) => b.type === 'image_url') : null;
  const imgUrl = imgPart?.image_url?.url || '';
  check('wire：image_url 是 jpeg base64 dataURL 且非空', /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{1000,}$/.test(imgUrl), `head=${imgUrl.slice(0, 40)} len=${imgUrl.length}`);
  await waitFor(async () => chat.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 8000, interval: 100 }).catch(() => null);
  await waitFor(async () => !(await chat.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`)), { timeout: 20000 });

  // ============ O2. 追问：第二轮纯文本（base64 只进当轮）============
  await chat.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(FOLLOWUP)}; return 1; })()`);
  const nReq2 = mock.requests.length;
  await chat.evaluate(`document.getElementById('om-send').click()`);
  const req2 = await waitFor(() => mock.requests.length > nReq2 && mock.requests.at(-1), { timeout: 15000 });
  const rawUser2 = (req2.raw?.messages || []).filter((m) => m.role === 'user').at(-1);
  check('追问：第二轮 user 消息是纯文本（无 image_url）', typeof rawUser2?.content === 'string' && rawUser2.content.includes(FOLLOWUP), JSON.stringify(rawUser2?.content).slice(0, 120));
  await waitFor(async () => chat.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 8000, interval: 100 }).catch(() => null);
  await waitFor(async () => !(await chat.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`)), { timeout: 20000 });

  // ============ O3. 落盘无 base64 ============
  const convs = await browser.sw().then(async (s) => { const r = await s.evaluate(readConvsExpr()); s.close(); return r; });
  const asked = convs.flatMap((c) => c.items).find((i) => i.type === 'question' && i.content?.includes(QUESTION));
  const att = asked?.meta?.attachments?.[0];
  check('落盘问题带 {name,size} 附件（气泡回显）', /^screenshot-\d{6}\.jpg$/.test(att?.name || '') && att?.size > 0, JSON.stringify(att));
  check('落盘不含 base64（图片字节不进存储）', !JSON.stringify(convs).includes('image/jpeg;base64'), '');
  const answered = convs.flatMap((c) => c.items).find((i) => i.type === 'answer' && (i.content || '').includes('mock 回答'));
  check('回答正常落盘', !!answered);

  // ============ P. 下载与采集共存（offscreen 双租约）============
  // 长图任务在跑时，走真实下载链路（与浮窗钮同一条 om:widget-action 消息）落一份 .md；
  // 两者互不挤掉：下载完成 + 长图照常出 chip
  await installStub();
  await tabLong.send('Page.bringToFront');
  await sleep(400);
  const dlDir = join(SHOTS, 'dl');
  rmSync(dlDir, { recursive: true, force: true });
  mkdirSync(dlDir, { recursive: true });
  await tabLong.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir, eventsEnabled: false });
  await cardLong.evaluate(`document.getElementById('om-fp-btn').click()`);
  await sleep(700); // 任务与离屏租约已挂上
  const dlRes = await cardLong.evaluate(`chrome.runtime.sendMessage({ type: 'om:widget-action', kind: 'download-md', from: 'widget' }).then((r) => JSON.stringify(r)).catch((e) => 'ERR:' + (e?.message || e))`);
  check('共存：下载链路返回 ok（与采集共用离屏文档）', /"ok":true/.test(dlRes), String(dlRes).slice(0, 200));
  await waitFor(() => { try { return readdirSync(dlDir).some((f) => f.endsWith('.md')); } catch { return false; } }, { timeout: 8000, interval: 150 });
  const mdFile = readdirSync(dlDir).find((f) => f.endsWith('.md'));
  check('共存：.md 真落盘且内容非空', !!mdFile && readFileSync(join(dlDir, mdFile), 'utf8').length > 0, mdFile || '无文件');
  await waitChip(cardLong, 30000);
  check('共存：长图任务照常完成出 chip', (await shotChips(cardLong)) === 1, String(await shotChips(cardLong)));
  await removeShotChip(cardLong);
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await browser.close();
  await mock.close();
  web.close();
}
process.exit(summary());
