// e2e：上下拖动换位 + 位置记忆。悬停 180ms 就展开动作列，收起球态几乎按不到，
// 所以拖动有两个入口，都要覆盖：
//   收起态按住悬浮球拖：位移生效且锚点写入 chrome.storage.local om-widget-pos；
//   拖动不展开动作列，松手的合成 click 被吞（球不弹开）；拖出上界被 clamp；
//   刷新页面后记忆位置恢复。
// 展开态按住胶囊本体拖：位置生效、合成 click 不误开聊天卡、列外松手照常收起；
//   点胶囊仍正常开关聊天卡（拖动机制不能破坏点击语义）。
// 可停范围随形态变（用户报障：拖到底后展开的动作列下半截掉出视口，胶囊——展开态唯一
//   的拖动手柄——够不着，拖不回来）：球停在视口上下边时展开，整列挪回视口内；从底部
//   能把胶囊拖回来；贴边时再往外拖被夹住且不改记忆位置；横向滚动条页按可视高度算。
// 用法：node scripts/verify-ball-drag.mjs
import { createServer } from 'node:http';
import { launch, waitFor, createChecker, sleep } from './lib/cdp.mjs';

const { check, summary } = createChecker();

const web = createServer((q, r) => {
  r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  // wide.html：内容比视口宽，出横向滚动条（fixed 定位的可停范围要按不含滚动条的可视高度算）
  r.end(q.url.startsWith('/wide.html')
    ? '<!doctype html><html><head><meta charset="utf-8"><title>横向滚动条夹具</title></head><body><div style="width:3000px;height:40px">宽内容</div></body></html>'
    : '<!doctype html><html><head><meta charset="utf-8"><title>拖球夹具</title></head><body><p>正文段落。</p></body></html>');
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${web.address().port}`;

const b = await launch({ port: 9463 });
try {
  const tab = await b.openTab(`${BASE}/drag.html`, { wait: 2000 });
  await tab.send('Page.bringToFront');
  const E = (expr) => tab.evaluate(expr);
  const W = `document.getElementById('om-widget-host')?.shadowRoot`;
  await waitFor(() => E(`!!${W}?.querySelector('.om-ball')`), { timeout: 15000 });

  const ballCenter = () => E(`(() => {
    const el = ${W}.querySelector('.om-ball');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  })()`).then((s) => (s ? JSON.parse(s) : null));
  const dragBall = async (toY) => {
    const p = await ballCenter();
    await tab.mouse('mouseMoved', p.x, p.y);
    await tab.mouse('mousePressed', p.x, p.y);
    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      await tab.mouse('mouseMoved', p.x, p.y + ((toY - p.y) * i) / steps);
      await sleep(30);
    }
    await tab.mouse('mouseReleased', p.x, toY);
    await sleep(250);
  };

  const vh = await E(`window.innerHeight`);
  const y0 = (await ballCenter()).y;
  check('球初始在默认 38% 锚点附近', Math.abs(y0 - vh * 0.38) < 30, `y=${y0} vh=${vh}`);

  // 上拖 120px：位移生效 + 写入 storage + 不展开 + 松手 click 被吞
  await dragBall(y0 - 120);
  const y1 = (await ballCenter()).y;
  check('拖动生效（上移约 120px）', Math.abs(y1 - (y0 - 120)) < 8, `y=${y1}`);
  // storage 写入不在此处直读：chrome.storage 只在内容脚本 ISOLATED world 存在，
  // 页面 world 求值读不到。「刷新后记忆位置恢复」断言即写入成功的间接证明
  await sleep(400);
  check('拖动不展开动作列（含松手合成 click 被吞）', !await E(`!!${W}.querySelector('.stack.open')`));

  // 正常点击仍展开
  const p1 = await ballCenter();
  await tab.click(p1.x, p1.y);
  await sleep(300);
  check('正常点击展开动作列', !!await E(`!!${W}.querySelector('.stack.open')`));
  await tab.mouse('mouseMoved', p1.x - 200, p1.y); // 移开收起，还原球态
  await sleep(500);

  // ---- 展开态（胶囊）拖动：悬停展开后按住胶囊本体往下拖 ----
  const pillCenter = () => E(`(() => {
    const el = ${W}.querySelector('.pill');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  })()`).then((s) => (s ? JSON.parse(s) : null));
  const hostCenterY = () => E(`(() => {
    const r = document.getElementById('om-widget-host').getBoundingClientRect();
    return r.top + r.height / 2;
  })()`);
  const dragPill = async (toY, releaseAway) => {
    const p = await pillCenter();
    await tab.mouse('mouseMoved', p.x, p.y);
    await tab.mouse('mousePressed', p.x, p.y);
    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      await tab.mouse('mouseMoved', p.x, p.y + ((toY - p.y) * i) / steps);
      await sleep(30);
    }
    // releaseAway：松手前向左拖出列外（host 跟着指针走，竖直拖松手点总在列内）
    const rx = releaseAway ? p.x - 180 : p.x;
    await tab.mouse('mouseMoved', rx, toY);
    await tab.mouse('mouseReleased', rx, toY);
    await sleep(250);
  };
  const hoverOpen = async () => {
    const p = await ballCenter();
    await tab.mouse('mouseMoved', p.x, p.y);
    await waitFor(() => E(`!!${W}.querySelector('.stack.open')`), { timeout: 5000 });
    await sleep(250); // 展开动画与让位偏移落定
  };

  await hoverOpen();
  const py0 = (await pillCenter()).y;
  const hy0 = await hostCenterY();
  check('悬停后胶囊在动作列内可见', Number.isFinite(py0), `pillY=${py0}`);
  await dragPill(py0 + 100); // 竖直下拖：host 跟着走，松手点仍在列内
  const hy1 = await hostCenterY();
  check('展开态按住胶囊拖动生效（下移约 100px）', Math.abs(hy1 - (hy0 + 100)) < 8, `hy=${hy1}`);
  check('胶囊拖动不误开聊天卡（合成 click 被吞）', !await E(`document.getElementById('om-card-host')`));
  check('列上松手动作列保持展开', !!await E(`!!${W}.querySelector('.stack.open')`));
  // 再拖一次，松手前向左拖出列外：300ms 收起定时器落定后动作列收起
  const py1 = (await pillCenter()).y;
  await dragPill(py1 + 60, true);
  const hy2 = await hostCenterY();
  check('向左拖出列外位置照常生效', Math.abs(hy2 - (hy1 + 60)) < 8, `hy=${hy2}`);
  await sleep(400);
  check('列外松手后动作列照常收起', !await E(`!!${W}.querySelector('.stack.open')`));

  // 点胶囊仍正常开关聊天卡（拖动机制不破坏点击语义）
  await hoverOpen();
  const pc = await pillCenter();
  await tab.click(pc.x, pc.y);
  await sleep(800);
  check('点胶囊正常打开聊天卡', !!await E(`document.getElementById('om-card-host')`));
  const pc2 = await pillCenter();
  await tab.click(pc2.x, pc2.y);
  await sleep(500);
  // 收起 = 隐藏不销毁（任务照跑）：宿主还在，display 置 none；再点原样复活
  check('再点胶囊聊天卡收起（隐藏不销毁）', await E(`document.getElementById('om-card-host')?.style.display === 'none'`));
  await hoverOpen();
  const pc3 = await pillCenter();
  await tab.click(pc3.x, pc3.y);
  await sleep(800);
  check('再点胶囊聊天卡复活（原 iframe 展示）', await E(`document.getElementById('om-card-host')?.style.display === ''`));
  // 还原现场：把卡再收起（隐藏态），后续拖动 / clamp 步骤回到无卡几何
  await hoverOpen();
  const pc4 = await pillCenter();
  await tab.click(pc4.x, pc4.y);
  await sleep(500);
  check('现场还原：卡回到隐藏态', await E(`document.getElementById('om-card-host')?.style.display === 'none'`));
  await tab.mouse('mouseMoved', pc2.x - 200, pc2.y); // 移开收起，还原球态
  await sleep(500);

  // 拖出上界：clamp 到 ≥60（显示缩放下 getBoundingClientRect 的中心带小数，实测 59.99，按容差判）
  await dragBall(5);
  const y2 = (await ballCenter()).y;
  check('拖出上界被 clamp（锚点 ≈ 60）', y2 >= 59 && y2 < 70, `y=${y2}`);

  // 刷新后记忆位置恢复
  await tab.send('Page.reload', {});
  await waitFor(() => E(`!!${W}?.querySelector('.om-ball')`), { timeout: 15000 });
  await sleep(300); // storage.get 异步应用
  const y3 = (await ballCenter()).y;
  check('刷新后记忆位置恢复', Math.abs(y3 - y2) < 8, `y=${y3}`);

  // ---- 可停范围随形态变：展开的动作列（约 300px 高）必须整列落在视口内 ----
  const viewH = () => E(`document.documentElement.clientHeight`);
  const rectOf = (sel) => E(`(() => {
    const r = ${W}.querySelector('${sel}').getBoundingClientRect();
    return JSON.stringify({ top: r.top, bottom: r.bottom });
  })()`).then((s) => JSON.parse(s));
  const stackRect = () => rectOf('.stack');
  const pillRect = () => rectOf('.pill');
  const cardShown = () => E(`(() => { const c = document.getElementById('om-card-host'); return !!c && c.style.display !== 'none'; })()`);
  const isOpen = () => E(`!!${W}.querySelector('.stack.open')`);
  const VH = await viewH();
  const inView = (r) => r.top >= 10 - 1 && r.bottom <= VH - 10 + 1;

  await dragBall(VH - 1); // 往下拖到底：球心 clamp 到视口高 − 60
  const yb = (await ballCenter()).y;
  check('拖出下界被 clamp（球心 = 视口高 − 60）', Math.abs(yb - (VH - 60)) < 1.5, `y=${yb} VH=${VH}`);
  await hoverOpen();
  await sleep(400); // 越过 300ms 收起定时器：整列上移后指针必须还压在列上，否则列会闪收
  check('整列上移后指针仍在列内（列不闪收）', await isOpen());
  const sr0 = await stackRect();
  const pr0 = await pillRect();
  check('球停在底部时展开：整列落在视口内（上下各留 10px）', inView(sr0), JSON.stringify(sr0));
  check('胶囊完整可见（展开态唯一的拖动手柄，不再掉出视口）', inView(pr0), JSON.stringify(pr0));
  // 夹具有效性：修复前整列以球心（视口高 − 60）为中心，列底要溢出视口 90px 左右（胶囊整颗在视口外）
  const overflowOld = yb + (sr0.bottom - sr0.top) / 2 - VH;
  check('对照：按修复前落位整列会溢出视口底部', overflowOld > 60, `旧落位溢出=${Math.round(overflowOld)}px`);

  // 从底部按住胶囊往上拖 150px：整列跟着上移，收起后球停在拖放处（= 拖放后整列的中心）
  const pb = await pillCenter();
  await dragPill(pb.y - 150);
  const sr1 = await stackRect();
  check('从底部按住胶囊往上拖：整列跟着上移约 150px', Math.abs((sr0.top - sr1.top) - 150) < 8, `${sr0.top}→${sr1.top}`);
  await tab.mouse('mouseMoved', pb.x - 220, pb.y - 150); // 移开收起
  await sleep(500);
  const ya = (await ballCenter()).y;
  const yaWant = (sr1.top + sr1.bottom) / 2;
  check('收起后球停在拖放处（整列拖到哪，球就在哪）', Math.abs(ya - yaWant) < 8 && ya < VH - 200, `y=${ya} want=${yaWant}`);

  // 贴底时再往外拖：被夹住不动，松手后记忆位置不变（「拖不动」的那一下不让球换位）
  await dragBall(VH - 1);
  await hoverOpen();
  const hyb0 = await hostCenterY();
  const pb2 = await pillCenter();
  await dragPill(VH - 1); // 再往下拖约 30px，超出可停范围
  const hyb1 = await hostCenterY();
  check('贴底再往下拖：整列被夹在底界不动', Math.abs(hyb1 - hyb0) < 1.5, `${hyb0}→${hyb1}`);
  await sleep(500); // 松手点在列外：300ms 后收起
  const yc = (await ballCenter()).y;
  check('没拖动的那一下不改记忆位置（球仍在底部）', !await isOpen() && Math.abs(yc - (VH - 60)) < 1.5, `y=${yc}`);

  // 卡常开态（修复前卡死的场景：列常驻 + 胶囊在视口外，既拖不回也关不掉卡）
  await hoverOpen();
  const pc5 = await pillCenter();
  await tab.click(pc5.x, pc5.y);
  await sleep(800);
  const sr2 = await stackRect();
  const pr2 = await pillRect();
  check('底部位置点胶囊能开卡，且列常驻时整列 / 胶囊仍在视口内', await cardShown() && await isOpen() && inView(sr2) && inView(pr2), JSON.stringify([sr2, pr2]));
  const pc6 = await pillCenter();
  await tab.click(pc6.x, pc6.y);
  await sleep(500);
  check('列常驻时再点胶囊能收卡（够得着关得掉）', !await cardShown());
  await tab.mouse('mouseMoved', pc6.x - 220, pc6.y); // 移开收起，还原球态
  await sleep(500);

  // 顶部同理
  await dragBall(5);
  await hoverOpen();
  const srt = await stackRect();
  check('球停在顶部时展开：整列落在视口内', inView(srt), JSON.stringify(srt));
  await tab.mouse('mouseMoved', (await pillCenter()).x - 220, VH / 2);
  await sleep(500);

  // 横向滚动条页：fixed 定位的可停范围不含滚动条，列底要贴滚动条上沿而不是窗口下沿
  await tab.send('Page.navigate', { url: `${BASE}/wide.html` });
  await waitFor(() => E(`!!${W}?.querySelector('.om-ball')`), { timeout: 15000 });
  await sleep(500); // storage.get 异步应用
  const VH2 = await viewH();
  const IH2 = await E(`window.innerHeight`);
  check('夹具有横向滚动条（可视高度 < innerHeight）', IH2 - VH2 >= 8, `clientHeight=${VH2} innerHeight=${IH2}`);
  await dragBall(VH2 - 1);
  await hoverOpen();
  const srw = await stackRect();
  check('横向滚动条页：列底贴可视范围底（滚动条上沿，不被滚动条盖住）', srw.top >= 9 && srw.bottom <= VH2 - 10 + 1, JSON.stringify([srw, VH2, IH2]));
  await tab.mouse('mouseMoved', (await pillCenter()).x - 220, VH2 / 2);
  await sleep(500);
  const yw = (await ballCenter()).y;
  await tab.send('Page.reload', {});
  await waitFor(() => E(`!!${W}?.querySelector('.om-ball')`), { timeout: 15000 });
  await sleep(400); // storage.get 异步应用
  const yw2 = (await ballCenter()).y;
  check('滚动条页的底部位置写入记忆，刷新后恢复', Math.abs(yw - (VH2 - 60)) < 1.5 && Math.abs(yw2 - yw) < 8, `y=${yw}→${yw2}`);

  await tab.close();
} finally {
  await b.close();
  web.close();
}
process.exit(summary());
