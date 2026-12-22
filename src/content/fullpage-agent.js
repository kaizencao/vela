// 三十一轮「整页滚动截图长图」页面侧驱动（fpDriver）。
// 经 chrome.scripting.executeScript({ target:{tabId, documentIds:[docId]}, func: fpDriver,
// args:[op, arg], world:'ISOLATED' }) 逐 op 注入——只序列化函数本体，所以本文件导出的
// fpDriver 必须**自包含**：一切辅助逻辑内联进函数体，不许引用模块级常量或 import。
// 状态挂在 window.__omFp（ISOLATED world 与页面 JS 隔离，与浮窗等内容脚本同域互不干扰）。
// 判定规则（预算 / 滚动面 / 吸附条）不在 driver 里做：driver 只量测，决定权在
// fullpage-core.js（offscreen 侧 import 单一来源），保证「规则只留一份」。

// op 一览：
//   prepare          量测滚动面与几何、采内滚动容器 / 吸附条事实，关平滑滚动 / snap，
//                    装 Esc / 滚轮 / 触摸 / 导航键取消监听，记初始滚动位；已有活动状态回 busy
//   base {idx}       （r34）定滚动基：从 prepare 采到的内滚容器候选里按 idx 取元素，
//                    关容器自身的平滑滚动 / snap，记初始滚动位，按容器坐标基量测几何
//                    （视口 = 容器可视区）并复量吸附条；元素已不在文档回 bad-surface
//   step {target}    滚到目标行（已在位则跳过，兼作复量），稳定判定（2 rAF + 两次采样
//                    ≤1px + DOM 静默 ≥150ms + 视口内无待载图 ×2 轮）后回报实际几何
//   capturePre       隐藏 Vela UI（记录原值）、2 rAF 后复量吸附条与身份（href / 滚动位 /
//                    视口高 / DPR；内滚模式带容器可视盒 rect）——SW 拿它当采集前基线
//   capturePost      复读身份（含 rect）并还原 Vela UI——SW 比对基线判切页 / 用户滚动 / 缩放
//   restore          逆序还原内联样式（只还原仍是我们的值）、回滚滚动位、摘监听、清状态

export async function fpDriver(op, arg) {
  const S = () => window.__omFp;

  // ---- 内部工具（全部内联，见文件头说明）----

  const touchTimer = () => {
    const s = S();
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    // 12 秒无 op 视为编排方已死：自愈还原，防页面停在半途（摘改样式 / 挂监听）
    s.timer = setTimeout(() => {
      try { restoreAll(true); } catch { /* 尽力 */ }
    }, 12000);
  };

  const markCancelled = (why) => {
    const s = S();
    if (s && !s.cancelled) s.cancelled = why;
  };

  // Vela 自己的浮层（隐藏后截屏才不带球 / 胶囊 / 卡片）；与 widget.js 的宿主 id 清单一致
  const VELA_HIDE_IDS = [
    'om-widget-host', 'om-card-host', 'om-tx-runner-host', 'om-media-hover',
    'om-media-pop', 'om-sel-host', 'om-sel-panel-host', 'om-sel-cbtn-host',
    'om-sel-hlbtn-host', 'om-mm-collect-toast',
  ];

  const isVelaUi = (el) => {
    for (let n = el; n; n = n.parentElement) {
      const id = n.id ? String(n.id) : '';
      if (id.startsWith('om-')) return true;
    }
    return false;
  };

  const hideVelaUi = () => {
    const s = S();
    s.hidden = [];
    for (const id of VELA_HIDE_IDS) {
      const el = document.getElementById(id);
      if (!el) continue;
      s.hidden.push({ id, prev: el.style.display || '' });
      el.style.display = 'none';
    }
  };

  const showVelaUi = () => {
    const s = S();
    if (!s || !s.hidden) return;
    // 逆序还原；只还原仍是我们的值（页面中途改过就不碰）。记录两种：{id,prev}（Vela
    // 浮层）与 {q,prev}（r36 任务四按标记隐藏的吸附元素，恢复时按选择器找回）
    for (let i = s.hidden.length - 1; i >= 0; i--) {
      const rec = s.hidden[i];
      const el = rec.id ? document.getElementById(rec.id)
        : (rec.q ? document.querySelector(rec.q) : null);
      if (el && el.style.display === 'none') el.style.display = rec.prev;
    }
    s.hidden = null;
  };

  // r36 任务四：ambiguous 改隐藏口径——按判定层带回的标记清单整帧隐藏吸附元素。
  // 与 hideVelaUi 共用同一条 s.hidden（capturePost 的 showVelaUi 一并还原、恢复原值）
  const hideStickies = (tags) => {
    if (!Array.isArray(tags) || !tags.length) return;
    const s = S();
    if (!s) return;
    if (!s.hidden) s.hidden = [];
    const want = new Set(tags.map((t) => String(t)));
    for (const el of document.querySelectorAll('[data-om-fp-sticky]')) {
      const v = el.getAttribute('data-om-fp-sticky') || '';
      if (!want.has(v) || el.style.display === 'none') continue;
      s.hidden.push({ q: '[data-om-fp-sticky="' + v + '"]', prev: el.style.display || '' });
      el.style.display = 'none';
    }
  };

  const rafs = (n) => new Promise((res) => {
    let left = Math.max(1, n | 0);
    const tick = () => { if (--left <= 0) res(); else requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });

  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  // 采样当前滚动位（r34：定了容器基就按容器量——视口 = 容器可视区）
  const sampleTop = () => {
    const s = S();
    const b = s && s.base;
    const se = document.scrollingElement || document.documentElement;
    return {
      top: b ? b.scrollTop : se.scrollTop,
      v: b ? b.clientHeight : window.innerHeight,
      href: location.href,
      dpr: window.devicePixelRatio,
    };
  };

  // 容器可视盒（padding box）：rect 含边框，可视内容区要从左上角各让一条边框，
  // 宽高用 clientWidth / clientHeight（不含滚动条）。CSS px，窗口视口坐标
  const contentBox = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const bl = parseFloat(cs.borderLeftWidth) || 0;
    const bt = parseFloat(cs.borderTopWidth) || 0;
    return { x: r.left + bl, y: r.top + bt, w: el.clientWidth, h: el.clientHeight };
  };

  // 量测吸附元素（fixed / sticky 且当前在视口内、可见、非 Vela UI、无已收的祖先）。
  // box 缺省 = 窗口视口；内滚模式传容器可视盒（吸附条按容器边缘判顶 / 底）。
  // 返回 [{mode:'top'|'bottom'|'other', w, h}]；判定交给 core（classifySticky）
  const measureStickies = (box) => {
    const b = box || { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
    const bx0 = b.x;
    const by0 = b.y;
    const bx1 = b.x + b.w;
    const by1 = b.y + b.h;
    const taken = [];
    const out = [];
    const all = document.querySelectorAll('body *');
    const cap = Math.min(all.length, 6000);
    for (let i = 0; i < cap; i++) {
      const el = all[i];
      const r = el.getBoundingClientRect();
      if (r.bottom < by0 - 4 || r.top > by1 + 4 || r.right < bx0 - 4 || r.left > bx1 + 4) continue; // 不在视口
      if (r.width < 4 || r.height < 4) continue;
      const cs = getComputedStyle(el);
      const pos = cs.position;
      if (pos !== 'fixed' && pos !== 'sticky') continue;
      const op = parseFloat(cs.opacity || '1');
      if (cs.visibility === 'hidden' || cs.display === 'none' || (Number.isFinite(op) && op < 0.05)) continue;
      if (isVelaUi(el)) continue;
      let nested = false;
      for (const t of taken) { if (t.contains(el)) { nested = true; break; } }
      if (nested) continue;
      taken.push(el);
      const mode = r.top <= by0 + 2 ? 'top' : (r.bottom >= by1 - 2 ? 'bottom' : 'other');
      // r36 任务四：给吸附元素打标记（量测序号），判定层判不动时按标记整帧隐藏。
      // 每次量测重打（覆盖旧值）；收尾 restoreAll 摘除
      const tag = String(out.length);
      try { el.setAttribute('data-om-fp-sticky', tag); } catch { /* 尽力 */ }
      out.push({ mode, w: Math.round(r.width), h: Math.round(r.height), tag });
    }
    return out;
  };

  // 量测内滚动容器候选。两类都要（判定交给 core 的 pickSurface）：
  //   大候选 —— 占视口面积 ≥35% 的容器（含可编辑 / Vela UI 的，标 skip 让判定层绕开）；
  //   小滚区 —— 实际可滚且面积 ≥4% 视口的容器（主容器嵌套检测的事实来源）。
  // 返回 { list, els }：list 是可序列化条目（带 idx 候选序号与 pa 最近已收祖先序号），
  // els 是平行数组存元素本体（**不序列化**，留驱动侧给 base op 定滚动基）。
  // 先按包围盒面积粗筛再查 computed style，控住开销；pa 用文档序祖先栈维护（O(n)）
  const measureInners = () => {
    const iw = window.innerWidth;
    const ih = window.innerHeight;
    const doc = document.documentElement;
    const minArea = iw * ih * 0.35;
    const nestArea = iw * ih * 0.04;
    const list = [];
    const els = [];
    const stack = []; // 已收录元素栈（文档序），栈顶 = 最近已收录祖先
    const nodes = document.querySelectorAll('div,section,main,article,nav,aside,ul,ol,table,form,fieldset,figure,dialog');
    const cap = Math.min(nodes.length, 4000);
    for (let i = 0; i < cap; i++) {
      const el = nodes[i];
      if (el === doc || el === document.body) continue;
      while (stack.length && !stack[stack.length - 1].el.contains(el)) stack.pop();
      const pa = stack.length ? stack[stack.length - 1].idx : -1;
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) continue;
      const area = r.width * r.height;
      let rec = null;
      if (el.isContentEditable) {
        if (area >= minArea) rec = { oy: 'auto', sh: 0, ch: 0, w: Math.round(r.width), h: Math.round(r.height), editable: true };
      } else if (isVelaUi(el)) {
        if (area >= minArea) rec = { oy: 'auto', sh: 0, ch: 0, w: Math.round(r.width), h: Math.round(r.height), vela: true };
      } else {
        const cs = getComputedStyle(el);
        const oy = cs.overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
          const sh = el.scrollHeight;
          const ch = el.clientHeight;
          const scrollable = sh - ch > 2;
          if (area >= minArea || (scrollable && area >= nestArea)) {
            rec = { oy, sh, ch, w: Math.round(r.width), h: Math.round(r.height) };
          }
        }
      }
      if (rec) {
        rec.idx = list.length;
        rec.pa = pa;
        stack.push({ el, idx: rec.idx });
        list.push(rec);
        els.push(el);
      }
    }
    return { list, els };
  };

  // 稳定判定：连续 2 rAF、两次滚动位采样差 ≤1px、DOM 静默 ≥150ms、视口内无待载图；
  // 预算 2 秒，稳定后复量一次（第二轮）防抖。返回实际滚动位与最新几何
  const waitSettle = async () => {
    const s = S();
    let mo = null;
    let lastMut = performance.now();
    try {
      mo = new MutationObserver(() => { lastMut = performance.now(); });
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    } catch { /* 观察失败按静默算 */ }
    try {
      const deadline = performance.now() + 2000;
      let prevTop = null;
      // 两轮：先等第一轮稳定，复量后若滚动位又变了再等一轮
      for (let round = 0; round < 2; round++) {
        for (;;) {
          await rafs(2);
          const t1 = sampleTop();
          await rafs(2);
          const t2 = sampleTop();
          const imgsPending = (() => {
            try {
              const b = s.base ? contentBox(s.base) : null;
              const vx = b ? b.x : 0;
              const vy = b ? b.y : 0;
              const vw = b ? b.w : window.innerWidth;
              const vh = b ? b.h : window.innerHeight;
              for (const img of document.images) {
                if (!img.complete) {
                  const r = img.getBoundingClientRect();
                  if (r.bottom > vy && r.top < vy + vh && r.right > vx && r.left < vx + vw) return true;
                }
              }
            } catch { /* 尽力 */ }
            return false;
          })();
          const still = prevTop == null || Math.abs(t1.top - prevTop) <= 1;
          prevTop = t1.top;
          const quiet = performance.now() - lastMut >= 150;
          if (still && Math.abs(t1.top - t2.top) <= 1 && quiet && !imgsPending) break;
          if (performance.now() > deadline) break; // 预算到点：按当前实测走（ capturePre 还会复核）
          await sleep(60);
        }
        await rafs(2);
        const again = sampleTop();
        if (Math.abs(again.top - prevTop) <= 1) break; // 复量一致：真稳了
        prevTop = again.top;
      }
    } finally {
      try { mo && mo.disconnect(); } catch { /* 尽力 */ }
    }
    return sampleTop();
  };

  const restoreAll = (expired) => {
    const s = S();
    if (!s) return;
    if (s.timer) { clearTimeout(s.timer); s.timer = null; }
    // 内联样式逆序还原，只还原仍是我们的值
    for (let i = (s.styles || []).length - 1; i >= 0; i--) {
      const rec = s.styles[i];
      if (rec.el && rec.prop && rec.el.style && rec.el.style.getPropertyValue(rec.prop) === rec.val) {
        if (rec.prev) rec.el.style.setProperty(rec.prop, rec.prev);
        else rec.el.style.removeProperty(rec.prop);
      }
    }
    s.styles = [];
    // 还原后 style 属性成了空壳（style=""）就整个摘掉——还原要还原到「没动过」的样子
    for (const el of [document.documentElement, document.body]) {
      if (el && el.getAttribute && el.getAttribute('style') === '') el.removeAttribute('style');
    }
    // 取消监听
    for (const rec of (s.listeners || [])) { try { rec.t.removeEventListener(rec.type, rec.fn, true); } catch { /* 尽力 */ } }
    s.listeners = [];
    // 滚动位还原（best-effort；内滚模式回到容器自己的初始滚动位）
    try {
      if (s.base && typeof s.scroll0 === 'number') s.base.scrollTop = s.scroll0;
      else {
        const se = document.scrollingElement || document.documentElement;
        if (typeof s.scroll0 === 'number') se.scrollTop = s.scroll0;
      }
    } catch { /* 尽力 */ }
    // r36 任务四：吸附标记是任务期属性，收尾一并摘掉（成功 / 取消 / 超时都走这里）。
    // 只摘驱动打的纯数字标记——body 上的 data-om-fp-sticky="顶高,底高" 是采集桩的配置
    // 约定（verify-fullpage-qa 的桩按它画条），不是标记，不能动
    try {
      for (const el of document.querySelectorAll('[data-om-fp-sticky]')) {
        if (el !== document.body && /^\d+$/.test(el.getAttribute('data-om-fp-sticky') || '')) el.removeAttribute('data-om-fp-sticky');
      }
    } catch { /* 尽力 */ }
    s.expired = !!expired;
  };

  // 内联样式钉住（记原值，restore 时还原）。prepare 关文档级平滑滚动 / snap，
  // base op 关容器自身的（r34）——两处共用
  const pinStyle = (s, el, prop, val) => {
    if (!el) return;
    s.styles.push({ el, prop, val, prev: el.style.getPropertyValue(prop) || '' });
    el.style.setProperty(prop, val);
  };

  // ---- op 分发 ----

  if (op === 'prepare') {
    const old = S();
    // 已过期 / 已取消的残状态允许新任务接管（旧编排方已经死了或马上要 restore）
    if (old && !old.expired && !old.cancelled) return { ok: false, code: 'busy' };
    if (old && old.timer) { try { clearTimeout(old.timer); } catch { /* 尽力 */ } }
    const se = document.scrollingElement || document.documentElement;
    const doc = document.documentElement;
    const token = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const s = {
      token, scroll0: se.scrollTop, styles: [], listeners: [], hidden: null,
      cancelled: null, expired: false, timer: null, base: null, innerEls: null,
    };
    window.__omFp = s;
    // 关平滑滚动 / snap（记原值，restore 时还原）
    pinStyle(s, document.documentElement, 'scroll-behavior', 'auto');
    pinStyle(s, document.documentElement, 'scroll-snap-type', 'none');
    pinStyle(s, document.body, 'scroll-snap-type', 'none');
    pinStyle(s, document.documentElement, 'overscroll-behavior', 'none');
    // 取消监听（capture 层；Esc 是显式取消，滚动类是「用户接管」）
    const onKey = (e) => {
      if (e.key === 'Escape') markCancelled('esc');
      else if (['PageUp', 'PageDown', 'Home', 'End', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) markCancelled('user');
    };
    const onWheel = () => markCancelled('user');
    const onTouch = () => markCancelled('user');
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    window.addEventListener('touchstart', onTouch, { capture: true, passive: true });
    s.listeners = [
      { t: window, type: 'keydown', fn: onKey },
      { t: window, type: 'wheel', fn: onWheel },
      { t: window, type: 'touchstart', fn: onTouch },
    ];
    // 页面销毁前尽力还原（fire-and-forget）
    window.addEventListener('pagehide', () => { try { restoreAll(false); } catch { /* 尽力 */ } }, { once: true });
    touchTimer();
    const geom = {
      W: doc.clientWidth, // 文档 CSS 宽（不含滚动条）——算输出宽 / 行比例 k 用
      winW: window.innerWidth, // 视口 CSS 宽（含滚动条）——位图宽/CSS 宽 = sx 校准用
      scrollW: doc.scrollWidth,
      H: Math.max(se.scrollHeight, doc.scrollHeight),
      V: window.innerHeight,
      innerW: doc.clientWidth,
      innerH: window.innerHeight,
      dpr: window.devicePixelRatio,
      href: location.href,
      token,
      scroll0: s.scroll0,
    };
    // 事实采集失败按 ambiguous 收口（判定在 core）
    let inners = [];
    let stickies = [];
    try {
      const mi = measureInners();
      inners = mi.list;
      s.innerEls = mi.els; // 元素本体留在驱动侧，base op 按 idx 取
    } catch { inners = null; }
    try { stickies = measureStickies(); } catch { stickies = null; }
    if (inners == null || stickies == null) return { ok: false, code: 'ambiguous' };
    return { ok: true, geom, inners, stickies };
  }

  // r34：定滚动基。SW 判定为主容器后调；驱动按 prepare 采到的候选 idx 取元素，
  // 之后的 step / 采样 / 量测全部以容器为坐标基。失败回 bad-surface（SW 按 ambiguous 收口）
  if (op === 'base') {
    touchTimer();
    const s = S();
    const idx = Number(arg && arg.idx);
    const el = Number.isFinite(idx) ? (s.innerEls || [])[idx] : null;
    if (!el || !el.isConnected) return { ok: false, code: 'bad-surface' };
    s.base = el;
    s.scroll0 = el.scrollTop;
    // 关容器自身的平滑滚动 / snap / 橡皮筋（记原值，restore 时还原）
    pinStyle(s, el, 'scroll-behavior', 'auto');
    pinStyle(s, el, 'scroll-snap-type', 'none');
    pinStyle(s, el, 'overscroll-behavior', 'none');
    const box = contentBox(el);
    const geom = {
      mode: 'inner',
      rect: box, // 容器可视盒（CSS px，窗口视口坐标）——离屏按它裁位图
      W: el.clientWidth, // 容器 CSS 宽（不含滚动条）——算输出宽 / 行比例 k 用
      winW: window.innerWidth, // 视口 CSS 宽（含滚动条）——位图宽/CSS 宽 = sx 校准用
      scrollW: el.scrollWidth,
      H: el.scrollHeight, // 每帧 step 会重读（虚拟渲染内容长高）
      V: el.clientHeight,
      innerW: el.clientWidth,
      innerH: window.innerHeight,
      dpr: window.devicePixelRatio,
      href: location.href,
      token: s.token,
      scroll0: s.scroll0,
    };
    let stickies = [];
    try { stickies = measureStickies(box); } catch { stickies = null; }
    if (stickies == null) return { ok: false, code: 'ambiguous' };
    return { ok: true, geom, stickies };
  }

  // restore 不吃 cancelled / expired 闸门——它就是取消与超时的页面还原本身，
  // 用户在页面里滚了滚轮 / 按了键触发的本地取消（不经 SW），编排方的收尾 restore
  // 若也被拒，滚动位和内联样式就卡到 12 秒 touchTimer 过期才自愈
  if (op === 'restore') {
    touchTimer();
    restoreAll(false);
    delete window.__omFp;
    return { ok: true };
  }

  const s = S();
  if (!s) return { ok: false, code: 'gone' }; // 状态没了（SW 重启后清理 / 页面刷新）
  if (s.expired) return { ok: false, code: 'expired' };
  if (s.cancelled) return { ok: false, code: 'cancelled', why: s.cancelled };

  if (op === 'step') {
    touchTimer();
    const se = document.scrollingElement || document.documentElement;
    const target = Number(arg && arg.target);
    if (!Number.isFinite(target) || target < 0) return { ok: false, code: 'bad-target' };
    const base = s.base || se;
    if (Math.abs(base.scrollTop - target) > 0.5) {
      try { base.scrollTop = target; } catch { return { ok: false, code: 'unstable' }; }
    }
    const t = await waitSettle();
    if (s.cancelled) return { ok: false, code: 'cancelled', why: s.cancelled };
    const doc = document.documentElement;
    return {
      ok: true,
      a: t.top,
      // H 每帧现读：虚拟渲染的容器 scrollHeight 随渲染行数长高
      H: s.base ? s.base.scrollHeight : Math.max(se.scrollHeight, doc.scrollHeight),
      V: t.v,
      W: s.base ? s.base.clientWidth : doc.clientWidth,
      winW: window.innerWidth,
      dpr: t.dpr,
      href: t.href,
      token: s.token,
    };
  }

  if (op === 'capturePre') {
    touchTimer();
    hideVelaUi();
    hideStickies(arg && arg.hide); // r36 任务四：隐藏清单由 SW 判定层转传（arg.hide）
    await rafs(2);
    const t = sampleTop();
    const box = s.base ? contentBox(s.base) : null;
    const stickies = measureStickies(box);
    const doc = document.documentElement;
    if (s.cancelled) { showVelaUi(); return { ok: false, code: 'cancelled', why: s.cancelled }; }
    return {
      ok: true,
      stickies,
      rect: box || null, // 内滚模式：容器可视盒（离屏按它裁位图；root 模式为 null）
      href: t.href,
      a: t.top,
      layoutV: t.v,
      W: s.base ? s.base.clientWidth : doc.clientWidth,
      winW: window.innerWidth,
      dpr: t.dpr,
      token: s.token,
    };
  }

  if (op === 'capturePost') {
    touchTimer();
    const t = sampleTop();
    const box = s.base ? contentBox(s.base) : null;
    const doc = document.documentElement;
    showVelaUi();
    return {
      ok: true,
      rect: box || null, // 与 capturePre 的 rect 比对：容器在采集期间挪位 / 缩放 → resized
      href: t.href,
      a: t.top,
      layoutV: t.v,
      W: s.base ? s.base.clientWidth : doc.clientWidth,
      dpr: t.dpr,
      token: s.token,
    };
  }

  return { ok: false, code: 'bad-op' };
}
