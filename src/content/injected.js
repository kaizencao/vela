// 自包含页面提取函数：经 chrome.scripting.executeScript({func}) 序列化进页面执行。
// 约束：每个导出函数必须完全自包含——不引用外部作用域、不做 import。

// 网页正文提取（总结用）：挑文本密度最高的候选容器，读 innerText。
// 返回 { title, url, text }；空页面返回 { text: '' }。
export function extractArticle() {
  const SKIP = 'script,style,noscript,template,iframe,svg,canvas,nav,footer,aside,form,button';
  // r37：DOM 读不到可见内容的线索——可见的 iframe / canvas 个数、正文里链接文字的占比
  //（目录 / 导航式页面链接文字占绝对多数，正文其实是空的）。要在隐藏 SKIP 节点之前数：
  // 隐藏只是为了让正文提取干净，线索要的恰恰是这些节点的存在
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  let iframeCount = 0;
  let canvasCount = 0;
  for (const el of document.querySelectorAll('iframe')) { if (visible(el)) iframeCount++; }
  for (const el of document.querySelectorAll('canvas')) { if (visible(el)) canvasCount++; }
  const clones = document.querySelectorAll(SKIP);
  const hidden = [];
  // 记下原内联 display 再隐藏：还原时写回原值，不能一律清空——
  // 页面自己用内联 display:none 藏起来的菜单/弹层会被意外显示出来
  for (const n of clones) { hidden.push([n, n.style.display]); n.style.display = 'none'; }
  let title = document.title || '';
  let best = null;
  let bestScore = 0;
  const candidates = document.querySelectorAll(
    'article, main, [role="main"], #content, .content, .post, .article, .markdown-body',
  );
  for (const c of candidates) {
    const text = c.innerText || '';
    const score = text.length * (c.matches('article, main, [role="main"]') ? 1.2 : 1);
    if (text.length > 200 && score > bestScore) { best = c; bestScore = score; }
  }
  const container = best || document.body;
  const text = (container.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
  // 链接文字占比：container 里的 <a> 文字总量 / 正文总量（上限 1）。读页侧用它判目录式页面
  let linkChars = 0;
  for (const a of container.querySelectorAll('a')) linkChars += (a.innerText || '').trim().length;
  const linkRatio = text.length > 0 ? Math.min(1, linkChars / text.length) : 0;
  for (const [n, display] of hidden) n.style.display = display;
  return {
    title,
    url: location.href,
    text,
    usedContainer: best ? 'main' : 'body',
    stats: { iframes: iframeCount, canvases: canvasCount, linkRatio },
  };
}

// 单帧正文读取（r38 跨帧正文抽取用）：经 executeScript({allFrames:true}) 注入全部框架，
// 每帧返回自己的地址与正文。受限 scheme（about:/data:/blob:/javascript:）不读——这类框架
// 要么是空白占位、要么内容与主帧同源重复，读回来也会被合并层过滤。innerText 不含表单值
//（密码框等的值不是文本节点），敏感输入零泄漏红线照旧。
export function extractFrameText() {
  const u = location.href;
  if (/^(about|data|blob|javascript):/i.test(u)) return { url: u, text: '' };
  const t = String(document.body?.innerText || document.documentElement?.innerText || '')
    .replace(/\n{3,}/g, '\n\n').trim();
  return { url: u, text: t };
}

// 读页质量统计探针（r39，SW 的 page.read full 路径用）：与 extractArticle 的 stats 探针
// 同口径——可见 iframe 数 / 可见 canvas 数 / 链接文本占比。SW 与主帧、子帧并行注入本函数，
// 独立预算（src/agent/page-quality.js PAGE_STATS_BUDGET_MS）；任何失败由调用方静默降级
//（不回 stats 字段，绝不影响正文结果）。linkRatio 分母是主帧正文同一来源的全文
//（body/documentElement innerText），分子是全部 <a> 的 innerText 长度和（隐藏链接
// innerText 为空自然不计），上限 1。自包含约束同 extractFrameText
export function extractPageStats() {
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  let iframes = 0;
  let canvases = 0;
  for (const el of document.querySelectorAll('iframe')) { if (visible(el)) iframes++; }
  for (const el of document.querySelectorAll('canvas')) { if (visible(el)) canvases++; }
  const fullText = String(document.body?.innerText || document.documentElement?.innerText || '');
  let linkChars = 0;
  for (const a of document.querySelectorAll('a')) linkChars += (a.innerText || '').trim().length;
  const linkRatio = fullText.length > 0 ? Math.min(1, linkChars / fullText.length) : 0;
  return { iframes, canvases, linkRatio };
}

// 当前选区文本（LLM 任务模式 get_selection 工具用）。输入框内的选区 getSelection 拿不到，单独读。
// 敏感输入框（密码 / 验证码 / 卡号这一类）里的选区不给原文：值换成「（已隐藏）」并标注（PS-3）
export function getSelectionText() {
  // 下面两个函数是 src/perm/sensitive-input.js 与 src/perm/sensitive-view.js 的源码原样嵌入
  //（规则只留一份：那边改了，单测会比较五个出口嵌入的文字，不一致就红）。除此之外完全自包含
  function isSensitiveInput(attrs) {
    const ZH_WORDS = ['密码', '验证码', '动态码', '校验码', '短信码', '卡号', '银行卡', '信用卡', '安全码', '有效期'];
    // 英文词，按词组匹配（verification code 是两个词连在一起才算）
    const EN_WORDS = [
      ['password'],
      ['passcode'],
      ['otp'],
      ['verification', 'code'],
      ['security', 'code'],
      ['cvv'],
      ['cvc'],
      ['card', 'number'],
      ['expiry'],
    ];
    const AUTOCOMPLETE_WORDS = [
      'current-password',
      'new-password',
      'cc-number',
      'cc-exp',
      'cc-exp-month',
      'cc-exp-year',
      'cc-csc',
      'one-time-code',
    ];

    if (!attrs || typeof attrs !== 'object') return false;
    const text = (v) => (v == null ? '' : String(v));

    // 1. 类型是密码
    if (text(attrs.type).trim().toLowerCase() === 'password') return true;

    // 2. 自动填充提示。它按空格分成几段，最后一段才是字段类型，所以整段相等才算
    const hints = text(attrs.autocomplete).toLowerCase().split(/\s+/);
    if (hints.some((h) => AUTOCOMPLETE_WORDS.includes(h))) return true;

    // 3. 字段名、id、提示文字、标签
    const fields = [attrs.name, attrs.id, attrs.placeholder, attrs.ariaLabel, attrs.label].map(text);
    if (fields.some((f) => ZH_WORDS.some((w) => f.includes(w)))) return true;
    // 把一段文字切成英文词：小写；驼峰边界（cardNumber）、字母与数字的边界（password1）切开；其余符号都当分隔符
    const tokenize = (s) =>
      s
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-zA-Z])(\d)/g, '$1 $2')
        .replace(/(\d)([a-zA-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
    // 每个字段单独切词来比：词组要在同一个字段里连着出现（name="card" 配上 placeholder="Number of items" 的不算）
    const hasWords = (tokens, words) => tokens.some((_, i) => words.every((w, j) => tokens[i + j] === w));
    if (fields.some((f) => EN_WORDS.some((words) => hasWords(tokenize(f), words)))) return true;

    // 4. 值的形态
    const digits = text(attrs.value).replace(/[\s-]/g, '');
    if (/^\d{13,19}$/.test(digits)) return true; // 像卡号
    if (/^\d{4,8}$/.test(digits)) {
      const type = text(attrs.type).trim().toLowerCase();
      // 「只收数字」：type 是 number、inputmode 是 numeric，或者 pattern 只描述数字（[0-9]*、\d{6}、[0-9]{4,8}）。
      // 只写 type="tel" 不算——电话号码输入框也是它
      const pattern = text(attrs.pattern).trim().replace(/^\^|\$$/g, '');
      const digitsOnly =
        type === 'number' ||
        text(attrs.inputmode).trim().toLowerCase() === 'numeric' ||
        /^(?:\[0-9\]|\\d)(?:\{\d+(?:,\d*)?\}|[*+?])?$/.test(pattern);
      const limit = /^\d+$/.test(text(attrs.maxlength).trim()) ? Number(text(attrs.maxlength).trim()) : NaN;
      if (digitsOnly && limit >= 1 && limit <= 8) return true; // 像验证码
    }
    return false;
  }

  function sensitiveFieldView(el, labelText) {
    const text = (v) => (v == null ? '' : String(v));
    const clean = (v) => text(v).replace(/\s+/g, ' ').trim();
    const attr = (x, n) => (x && typeof x.getAttribute === 'function' ? x.getAttribute(n) : null);
    // 无障碍标签：aria-labelledby 指到的文字（查 document；普通对象 / Node 下没有 document 就跳过），
    // 或者 aria-label
    const accName = (x) => {
      const by = attr(x, 'aria-labelledby');
      if (by && typeof document !== 'undefined' && document.getElementById) {
        const t = clean(by.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent || '' : ''; }).join(' '));
        if (t) return t;
      }
      return clean(attr(x, 'aria-label'));
    };
    if (!el || typeof el !== 'object') return null;
    const type = text(el.type).toLowerCase();
    const attrs = {
      type,
      autocomplete: attr(el, 'autocomplete'),
      name: attr(el, 'name'),
      id: attr(el, 'id'),
      placeholder: attr(el, 'placeholder'),
      ariaLabel: accName(el),
      label: labelText != null ? String(labelText) : (el.labels ? [...el.labels].map((l) => text(l && l.textContent)).join(' ') : ''),
      maxlength: typeof el.maxLength === 'number' ? el.maxLength : -1,
      // 密码框的值不参与形态判断（类型已经认出它），也不带回页面外
      value: type === 'password' ? '' : text(el.value),
      inputmode: attr(el, 'inputmode'),
      pattern: attr(el, 'pattern'),
    };
    if (!isSensitiveInput(attrs)) return null;
    return { value: '（已隐藏）', note: '这是敏感输入框' };
  }

  const a = document.activeElement;
  if (a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && /^(text|search|url|email)$/i.test(a.type)))) {
    const t = a.value.slice(a.selectionStart ?? 0, a.selectionEnd ?? 0);
    if (t.trim()) {
      const view = sensitiveFieldView(a);
      if (view) return { title: document.title, url: location.href, text: view.value, note: view.note };
      return { title: document.title, url: location.href, text: t };
    }
  }
  return { title: document.title, url: location.href, text: String(window.getSelection() || '') };
}

// 连续阅读：收集本页链接清单与 <link rel=next> 声明，交 src/read/series.js 的打分挑「下一页」。
// 归一化逻辑与 series.js normalizeUrl 同款（经典脚本禁 import，就地内联）：去 hash、只收 http(s)、相对地址按本页解析
export function collectAnchors() {
  const norm = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    try {
      const u = new URL(s, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      u.hash = '';
      return u.href;
    } catch { return ''; }
  };
  const linkNext = norm(document.querySelector('link[rel="next" i]')?.getAttribute('href') || '');
  const anchors = [];
  for (const a of document.querySelectorAll('a[href]')) {
    if (anchors.length >= 800) break;
    const href = norm(a.getAttribute('href') || '');
    if (!href) continue;
    anchors.push({
      href,
      text: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      rel: (a.getAttribute('rel') || '').toLowerCase().split(/\s+/).filter(Boolean),
      inNav: !!a.closest('nav,footer,[role="navigation"],[class*="pag"],[class*="next"]'),
      order: anchors.length,
    });
  }
  return { linkNext, anchors };
}

// ---------- LLM 任务模式：页内元素快照 / 点击 / 等待 / 配方采集 ----------
// 同为自包含函数，经 executeScript({func, args}) 注入目标标签页执行（ISOLATED world）。
// 元素引用落在页内 data-om-ref 属性上：扩展侧零状态，页面重渲染后旧 ref 查不到，
// 由调用方识别并提示模型重新快照。ref 值固定 omx-<n> 前缀，方便清理与防串。

// 可交互元素快照：编号 + 打 data-om-ref。只列可见元素，本扩展自己的浮层跳过
// 第 2 参 verifies（r42 B11①）：扩展侧从 nav.pendingFor 带进来的待验证探针
// [{ actionId?, key, kind: 'submit'|'overlay', baseline }]——在页内就地对照后置条件，结果随回执带回：
// [{ actionId, key, ok, evidence? }]（r43 D2：快照验证按 actionId 回填；key 兜底旧口径）
//   submit  结构变化 + 内容增长 + 无错误页线索 = 提交生效（修复轮 2 B03；旧基线无 sig ≈ 旧行为）
//   overlay 遮罩清零 + 目标落点成立 + 目标中心点不被遮罩盖住 = 点击生效（修复轮 2 B04；
//           旧基线无 target ≈ 只看计数）
// 未知 kind 不产结果（扩展侧按「验证未过」保守收口）；verifies 未带 = 行为与旧版一致
export function snapInteractive(maxItems, verifies) {
  // 短 CSS 路径（id 优先截断，否则同标签兄弟 nth-of-type，最多 5 层）——给模型当结构线索
  // 用，不保证全局唯一。函数定义在体内：executeScript 只序列化函数本体，模块内辅助函数
  // 不会跟着进页面（自包含红线）
  const omPathOf = (el) => {
    const parts = [];
    let n = el;
    for (let d = 0; n && n.nodeType === 1 && d < 5; d++, n = n.parentElement) {
      if (n.id && /^[A-Za-z][\w-]*$/.test(n.id)) { parts.unshift('#' + n.id); break; }
      let s = n.tagName.toLowerCase();
      const p = n.parentElement;
      if (p) {
        const same = [...p.children].filter((c) => c.tagName === n.tagName);
        if (same.length > 1) s += `:nth-of-type(${same.indexOf(n) + 1})`;
      }
      parts.unshift(s);
    }
    return parts.join(' > ');
  };
  const cap = Math.min(Math.max(Number(maxItems) || 80, 10), 300);
  // 下面两个函数是 src/perm/sensitive-input.js 与 src/perm/sensitive-view.js 的源码原样嵌入
  //（规则只留一份：那边改了，单测会比较五个出口嵌入的文字，不一致就红）。除此之外完全自包含
  function isSensitiveInput(attrs) {
    const ZH_WORDS = ['密码', '验证码', '动态码', '校验码', '短信码', '卡号', '银行卡', '信用卡', '安全码', '有效期'];
    // 英文词，按词组匹配（verification code 是两个词连在一起才算）
    const EN_WORDS = [
      ['password'],
      ['passcode'],
      ['otp'],
      ['verification', 'code'],
      ['security', 'code'],
      ['cvv'],
      ['cvc'],
      ['card', 'number'],
      ['expiry'],
    ];
    const AUTOCOMPLETE_WORDS = [
      'current-password',
      'new-password',
      'cc-number',
      'cc-exp',
      'cc-exp-month',
      'cc-exp-year',
      'cc-csc',
      'one-time-code',
    ];

    if (!attrs || typeof attrs !== 'object') return false;
    const text = (v) => (v == null ? '' : String(v));

    // 1. 类型是密码
    if (text(attrs.type).trim().toLowerCase() === 'password') return true;

    // 2. 自动填充提示。它按空格分成几段，最后一段才是字段类型，所以整段相等才算
    const hints = text(attrs.autocomplete).toLowerCase().split(/\s+/);
    if (hints.some((h) => AUTOCOMPLETE_WORDS.includes(h))) return true;

    // 3. 字段名、id、提示文字、标签
    const fields = [attrs.name, attrs.id, attrs.placeholder, attrs.ariaLabel, attrs.label].map(text);
    if (fields.some((f) => ZH_WORDS.some((w) => f.includes(w)))) return true;
    // 把一段文字切成英文词：小写；驼峰边界（cardNumber）、字母与数字的边界（password1）切开；其余符号都当分隔符
    const tokenize = (s) =>
      s
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-zA-Z])(\d)/g, '$1 $2')
        .replace(/(\d)([a-zA-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
    // 每个字段单独切词来比：词组要在同一个字段里连着出现（name="card" 配上 placeholder="Number of items" 的不算）
    const hasWords = (tokens, words) => tokens.some((_, i) => words.every((w, j) => tokens[i + j] === w));
    if (fields.some((f) => EN_WORDS.some((words) => hasWords(tokenize(f), words)))) return true;

    // 4. 值的形态
    const digits = text(attrs.value).replace(/[\s-]/g, '');
    if (/^\d{13,19}$/.test(digits)) return true; // 像卡号
    if (/^\d{4,8}$/.test(digits)) {
      const type = text(attrs.type).trim().toLowerCase();
      // 「只收数字」：type 是 number、inputmode 是 numeric，或者 pattern 只描述数字（[0-9]*、\d{6}、[0-9]{4,8}）。
      // 只写 type="tel" 不算——电话号码输入框也是它
      const pattern = text(attrs.pattern).trim().replace(/^\^|\$$/g, '');
      const digitsOnly =
        type === 'number' ||
        text(attrs.inputmode).trim().toLowerCase() === 'numeric' ||
        /^(?:\[0-9\]|\\d)(?:\{\d+(?:,\d*)?\}|[*+?])?$/.test(pattern);
      const limit = /^\d+$/.test(text(attrs.maxlength).trim()) ? Number(text(attrs.maxlength).trim()) : NaN;
      if (digitsOnly && limit >= 1 && limit <= 8) return true; // 像验证码
    }
    return false;
  }

  function sensitiveFieldView(el, labelText) {
    const text = (v) => (v == null ? '' : String(v));
    const clean = (v) => text(v).replace(/\s+/g, ' ').trim();
    const attr = (x, n) => (x && typeof x.getAttribute === 'function' ? x.getAttribute(n) : null);
    // 无障碍标签：aria-labelledby 指到的文字（查 document；普通对象 / Node 下没有 document 就跳过），
    // 或者 aria-label
    const accName = (x) => {
      const by = attr(x, 'aria-labelledby');
      if (by && typeof document !== 'undefined' && document.getElementById) {
        const t = clean(by.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent || '' : ''; }).join(' '));
        if (t) return t;
      }
      return clean(attr(x, 'aria-label'));
    };
    if (!el || typeof el !== 'object') return null;
    const type = text(el.type).toLowerCase();
    const attrs = {
      type,
      autocomplete: attr(el, 'autocomplete'),
      name: attr(el, 'name'),
      id: attr(el, 'id'),
      placeholder: attr(el, 'placeholder'),
      ariaLabel: accName(el),
      label: labelText != null ? String(labelText) : (el.labels ? [...el.labels].map((l) => text(l && l.textContent)).join(' ') : ''),
      maxlength: typeof el.maxLength === 'number' ? el.maxLength : -1,
      // 密码框的值不参与形态判断（类型已经认出它），也不带回页面外
      value: type === 'password' ? '' : text(el.value),
      inputmode: attr(el, 'inputmode'),
      pattern: attr(el, 'pattern'),
    };
    if (!isSensitiveInput(attrs)) return null;
    return { value: '（已隐藏）', note: '这是敏感输入框' };
  }

  for (const old of document.querySelectorAll('[data-om-ref^="omx-"]')) old.removeAttribute('data-om-ref');
  const SEL = 'a[href],button,input,select,textarea,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[onclick],[tabindex]:not([tabindex="-1"])';
  const items = [];
  const tokens = {};
  // 隔离世界身份（r42 type_text）：每个编了号的元素挂一对 (token, ref)。隔离世界按文档存活，
  // 这个 WeakMap 在后续注入（pageFacts 探针 / typeByRef 写前复核）里读得到——对象同一 + 成对
  // 校验（防互换属性）就是「还是那个元素」的机器证据
  const S = (globalThis.__omState ||= { elems: new WeakMap() });
  let total = 0;
  for (const el of document.querySelectorAll(SEL)) {
    if (el.closest('[id^="om-"]')) continue; // 本扩展浮窗 / 悬停弹层等自有宿主
    try { if (el.checkVisibility && !el.checkVisibility()) continue; } catch { /* 判不了按可见算 */ }
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    total++;
    if (items.length >= cap) continue;
    const n = items.length + 1;
    el.setAttribute('data-om-ref', `omx-${n}`);
    const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    S.elems.set(el, { token, ref: `omx-${n}` });
    tokens[`omx-${n}`] = token;
    const aria = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || '';
    // 敏感输入框（密码 / 验证码 / 卡号这一类）的值不给原文：换成「（已隐藏）」，元素照常列出并标注
    const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    const view = isField ? sensitiveFieldView(el) : null;
    items.push({
      n,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40),
      aria: String(aria).replace(/\s+/g, ' ').trim().slice(0, 40),
      value: view ? view.value : (isField ? String(el.value || '').slice(0, 40) : ''),
      ...(view ? { note: view.note } : {}),
      path: omPathOf(el),
    });
  }
  // 验证结算（r42 B11①）：遮罩计数逻辑与 overlayProbe 同款内联（自包含红线：不引用外部作用域）。
  // 修复轮 2 口径：
  //   submit  结构变化 + 内容增长 + 无错误页线索 三条同时成立才算提交生效（B03）——
  //           任一数字变了会把「提交失败清了个节点」也当生效；错误页线索（可见的
  //           alert/error 元素）直接否决。旧基线没带 sig 时结构项恒真 ≈ 旧行为
  //   overlay 遮罩清零 + 点击目标落点成立 + 目标中心点不被遮罩盖住 三条同时成立（B04）——
  //           只看计数会把「关了一个又开了个新弹层」也当通过。目标落点成立 = 目标可见，
  //           或目标已随弹层移除（× 关闭钮模式），或目标整条祖先链（到 body 为止）都不可见
  //           （藏在弹层后面的合法态）；旧基线没带 target 时退回只看计数 ≈ 旧行为
  let verifyOut;
  if (Array.isArray(verifies) && verifies.length) {
    const MASK_SEL = '[class*="modal" i],[class*="overlay" i],[class*="dialog" i],[class*="popup" i],[class*="mask" i],[role="dialog"],[role="alertdialog"]';
    const maskCount = () => {
      let n = 0;
      for (const el of document.querySelectorAll(MASK_SEL)) {
        try { if (el.checkVisibility && !el.checkVisibility()) continue; } catch { /* 判不了按可见算 */ }
        const r = el.getBoundingClientRect();
        if (r.width >= 8 && r.height >= 8) n++;
      }
      return n;
    };
    const visibleEl = (x) => {
      try { if (x.checkVisibility && !x.checkVisibility()) return false; } catch { /* 判不了按可见算 */ }
      const r = x.getBoundingClientRect();
      return r.width >= 8 && r.height >= 8;
    };
    const bodySig = () => [...((document.body && document.body.children) || [])]
      .map((c) => `${String(c.tagName || '').toLowerCase()}#${c.id || ''}.${String(c.className && c.className.baseVal !== undefined ? c.className.baseVal : c.className) || ''};`)
      .join('');
    const nowChars = String((document.body && document.body.innerText) || '').length;
    const nowNodes = document.querySelectorAll('*').length;
    const nowMask = maskCount();
    verifyOut = [];
    for (const v of verifies) {
      if (!v || typeof v !== 'object') continue;
      // r43 D2：身份按 actionId（实例账本）；旧口径仅 key 也收（扩展侧按键匹配兜底）
      if (typeof v.actionId !== 'string' && typeof v.key !== 'string') continue;
      const vid = typeof v.actionId === 'string' ? v.actionId : null;
      const b = v.baseline && typeof v.baseline === 'object' ? v.baseline : {};
      if (v.kind === 'submit' && typeof b.chars === 'number') {
        const struct = nowNodes !== b.nodes || bodySig() !== b.sig;
        const grew = nowChars > b.chars; // 严格增长：内容没多出来不算「提交生效」
        const errClue = (() => {
          for (const x of document.querySelectorAll('[role="alert"],[class*="error" i],[class*="alert" i]')) {
            if (visibleEl(x)) return true;
          }
          return false;
        })();
        verifyOut.push({ ...(vid ? { actionId: vid } : {}), key: v.key, ok: struct && grew && !errClue });
      } else if (v.kind === 'overlay' && typeof b.maskCount === 'number') {
        const t = b.target && typeof b.target === 'object' && b.target.sel ? document.querySelector(b.target.sel) : null;
        let targetOk;
        if (!b.target || typeof b.target.sel !== 'string') targetOk = true; // 旧基线没带目标
        else if (!t) targetOk = true; // 目标已随弹层一起移除（× 关闭钮模式）
        else if (visibleEl(t)) targetOk = true;
        else {
          // 目标不可见：整条祖先链（到 body 为止）都不可见才算「藏在弹层后面」的合法态
          let hiddenWith = true;
          for (let a = t.parentElement; a && a !== document.body; a = a.parentElement) {
            if (visibleEl(a)) { hiddenWith = false; break; }
          }
          targetOk = hiddenWith;
        }
        const hitMask = (() => {
          if (!b.target || typeof b.target.x !== 'number' || typeof b.target.y !== 'number') return false;
          let p = null;
          try { p = document.elementFromPoint(b.target.x, b.target.y); } catch { p = null; }
          if (!p || typeof p.closest !== 'function') return false;
          try { return !!p.closest(MASK_SEL); } catch { return false; }
        })();
        verifyOut.push({ ...(vid ? { actionId: vid } : {}), key: v.key, ok: nowMask === 0 && targetOk && !hitMask });
      }
    }
  }
  return {
    title: document.title || '',
    url: location.href.split('#')[0],
    total,
    truncated: total > cap,
    items,
    tokens,
    ...(verifyOut ? { verifies: verifyOut } : {}),
  };
}

// 弹层基线探针（r42 B11①）：click_element 点之前数一遍可见的遮罩类元素（modal / overlay /
// dialog / popup / mask 命名的类 + dialog 无障碍角色），计数 > 0 = 页面上开着弹层。扩展侧
// 据此登记 expectOverlay：点击后 snapshot_interactive 复查才算「点击真的关了弹层」。
// 修复轮 2 B04：带 ref 时基线一并记下点击目标的短 CSS 路径与视口中心点（5 层 omPathOf
// 同款内联——自包含红线），验证时「目标可见 / 随弹层移除 / 藏在弹层后面」与「中心点不被
// 遮罩盖住」一并复核，不再只看遮罩计数。只数不用——不改页面任何状态
export function overlayProbe(ref) {
  let n = 0;
  for (const el of document.querySelectorAll('[class*="modal" i],[class*="overlay" i],[class*="dialog" i],[class*="popup" i],[class*="mask" i],[role="dialog"],[role="alertdialog"]')) {
    try { if (el.checkVisibility && !el.checkVisibility()) continue; } catch { /* 判不了按可见算 */ }
    const r = el.getBoundingClientRect();
    if (r.width >= 8 && r.height >= 8) n++;
  }
  const out = { maskCount: n };
  const hits = /^omx-\d+$/.test(String(ref || '')) ? document.querySelectorAll(`[data-om-ref="${String(ref)}"]`) : [];
  if (hits.length === 1) {
    const t = hits[0];
    const parts = [];
    let m = t;
    for (let d = 0; m && m.nodeType === 1 && d < 5; d++, m = m.parentElement) {
      if (m.id && /^[A-Za-z][\w-]*$/.test(m.id)) { parts.unshift('#' + m.id); break; }
      let s = m.tagName.toLowerCase();
      const p = m.parentElement;
      if (p) {
        const same = [...p.children].filter((c) => c.tagName === m.tagName);
        if (same.length > 1) s += `:nth-of-type(${same.indexOf(m) + 1})`;
      }
      parts.unshift(s);
    }
    const rect = t.getBoundingClientRect();
    const cx = Math.min(Math.max(rect.left + rect.width / 2, 0), Math.max((window.innerWidth || 0) - 1, 0));
    const cy = Math.min(Math.max(rect.top + rect.height / 2, 0), Math.max((window.innerHeight || 0) - 1, 0));
    out.target = { sel: parts.join(' > '), x: Math.round(cx), y: Math.round(cy) };
  }
  return out;
}

// R2-03 S03：提交词命中位置探针——候选内容证据的真实采集端。判定一个词（提交词）在活
// DOM 里是否【只】出现在导航链接（<a> 文本）里：hit=活内容里找得到（链接文本或正文）；
// navOnly=找得到且正文（链接祖先之外的文本节点）与 document.title 都不再包含它。正文 /
// 标题命中若全部来自导航链接（页面菜单恰好列着提交词），不算「提交结果页」的证据。
// S03 内核改按文本节点 + 祖先元素判定命中位置——修复前「把每条链接文本从 body.textContent
// 里删掉」会连同正文里的同文词一并删掉（导航链接 Vela + 正文 Article about Vela 误判
// navOnly:true）。script/style/template/noscript 里的文本不采（与正文采集一致的可见范围：
// 不可见代码里的同文词不是页面内容）。自包含：executeScript func 注入（只序列化函数本体，
// 不引外部辅助）
export function navLinkProbe(word) {
  try {
    // r43 R5-04：浏览器空白折叠——跨内联节点的文本在渲染时折叠连续空白（"Vela <b> Pro</b>"
    // 渲染成 "Vela Pro"），聚合串原样拼接会多出空格判不中；聚合与词统一折叠后比对
    const fold = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ');
    const w = fold(word).trim();
    if (!w) return { hit: false, navOnly: false };
    let navHit = false;
    let bodyHit = false;
    // 隐藏容器判定（script/style/template/noscript）——主循环与链接聚合共用同一可见范围
    const hiddenFrom = (from) => {
      for (let e = from; e && e.nodeType === 1; e = e.parentElement) {
        const tag = e.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') return true;
      }
      return false;
    };
    // r43 R5-04：渲染层面的隐藏判定（hidden 属性 / display:none / visibility:hidden）——
    // 与正文采集（innerText 读面）统一的可见文本规则：不在渲染树里的文本不是页面内容。
    // 链接聚合读到隐藏后代会把可见词拼错（<a>Ve<span display:none>x</span>la</a> 聚合成
    // Vexla，可见的 Vela 判不出命中位置——评审 R5-04）；正文侧读到它会造成隐藏内容的假
    // 命中。判定链：hidden 属性 → checkVisibility（Chromium，祖先 display:none 一并算）→
    // getComputedStyle 降级（只看元素自身；Node 测试环境无此全局自动跳过）。判不了的按可见算。
    // visCache：同一元素的判定只做一次（祖先链逐节点都要问）
    const visCache = new Map();
    const isHiddenEl = (el) => {
      if (visCache.has(el)) return visCache.get(el);
      let v = false;
      try { if (el.hidden === true) v = true; } catch { /* 判不了按可见 */ }
      if (!v) {
        try {
          if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkVisibilityCSS: true })) v = true;
        } catch { /* 判不了按可见 */ }
      }
      if (!v) {
        try {
          const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) v = true;
        } catch { /* 判不了按可见 */ }
      }
      visCache.set(el, v);
      return v;
    };
    const walker = document.createTreeWalker(document.body || document.documentElement, 4); // 4 = SHOW_TEXT
    const linkAgg = new Map(); // 最近 <a> 祖先 → 聚合串（r43 R5-04：随主遍历逐可见节点累加）
    // r43 R5-05：正文分支与链接分支一致的跨内联节点匹配——无链接祖先的文本节点按最近
    // 块级祖先分桶累加（相邻文本节点块级祖先不同则不拼接，跨块边界不误拼）。逐节点匹配
    // 在词被 inline 标签拆分（Article about Ve+<em>la</em>）时两头都不完整，链接命中会
    // 整体否决真实正文证据（评审 R5-05：navOnly:true → insufficient → returned，8870202
    // 的 verified-success 行为回归）。块级标签清单与正文采集（htmlToText 的 BLOCK）同口径
    const BODY_BLOCK_TAGS = ['P', 'DIV', 'SECTION', 'ARTICLE', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
      'PRE', 'BLOCKQUOTE', 'DD', 'DT', 'TABLE', 'UL', 'OL', 'HEADER', 'FOOTER', 'MAIN'];
    const bodyAgg = new Map(); // 最近块级祖先（null = 直挂 body 的裸文本哨兵桶）→ 聚合串
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      let linkEl = null;
      let blk = null;
      let hidden = false;
      for (let e = n.parentElement; e && e.nodeType === 1; e = e.parentElement) {
        const tag = e.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || tag === 'NOSCRIPT') { hidden = true; break; }
        if (!linkEl && tag === 'A') linkEl = e;
        if (!blk && BODY_BLOCK_TAGS.indexOf(tag) !== -1) blk = e;
        if (isHiddenEl(e)) { hidden = true; break; }
      }
      if (hidden) continue;
      if (linkEl) {
        // r43 R4-07：按链接祖先聚合可见文本——词跨内联节点拆分（<a>Ve<b>la</b></a>）时逐
        // 节点匹配两头都不完整（无单节点完整命中），而 extractArticle 的聚合读面（innerText）
        // 拼得出完整词，纯链接命中会被误当正文成功证据。整词只活在链接里就算导航命中。
        // r43 R5-04：聚合随主遍历逐可见节点累加（隐藏后代节点在祖先链检查处已跳过，天然
        // 不进串），不再对 linkEl 单独开 walker——隐藏 span 夹在拆分文本之间的评审复现页
        // （Ve<span display:none>x</span>la）不再拼出 Vexla；位置归属（最近 <a> 祖先）不变
        linkAgg.set(linkEl, (linkAgg.get(linkEl) || '') + String(n.nodeValue || '').toLowerCase());
      } else if (String(n.nodeValue || '').trim()) {
        // r43 R5-05：正文节点按最近块级祖先累加（保留命中所属位置：正文命中记正文、
        // 链接命中记链接，两桶互不混）；纯空白节点不进桶（无行盒的折叠空白不构成内容）
        const key = blk;
        bodyAgg.set(key, (bodyAgg.get(key) || '') + String(n.nodeValue || '').toLowerCase());
      }
    }
    // r43 R4-07：聚合是逐节点匹配的超集，单节点完整命中的旧形状不受影响；
    // r43 R5-04：聚合串与词统一过空白折叠再比对
    for (const agg of linkAgg.values()) {
      if (fold(agg).includes(w)) { navHit = true; break; }
    }
    // r43 R5-05：正文聚合判定——同块内 inline 拆分（含词侧空白折叠）拼得完整词即正文命中
    for (const agg of bodyAgg.values()) {
      if (fold(agg).includes(w)) { bodyHit = true; break; }
    }
    const hit = navHit || bodyHit;
    const title = String(document.title || '').toLowerCase();
    return { hit, navOnly: hit && !bodyHit && !title.includes(w) };
  } catch { return { hit: false, navOnly: false }; }
}

// R3-02：读取凭据探针——同一次注入带回【本帧自己的地址】与【注入命中的文档 id】
//（documentId 由注入框架附在返回行上，函数本体只回 URL）。读取凭据 = url + documentId
// 成对：权限判定针对 cred.url 所代表的文档，之后的一切读取以 cred.documentId 定点注入
//（身份失配注入框架直接报错 = 结构性强迫零读取）。自包含：executeScript func 注入
//（只序列化函数本体，不引外部辅助）
export function credProbe() {
  return { url: location.href };
}

// 按 ref 真实点击：完整鼠标事件序列（pointer/mouse down-up-click，中心点坐标，事件冒泡穿透
// shadow 边界），比 el.click() 兼容 React 合成事件与 mousedown/mouseup 分步监听的站点。
// 合成事件 isTrusted=false，行为检测严格的站点可能不响应——已知边界。
// suppressNav=true 时拦下同页 <a> 的默认跳转：在 document 捕获层抢先 preventDefault
//（锚点的默认动作只要事件被 preventDefault 就不发生，页面的点击监听 / 委托路由照常跑），
// 调用方拿到 href 后就地读内容，原页面保持不动。只拦会整页跳转的 http(s) 链接（排除
// target=_blank 与 download）；页面 JS 处理器里的跳转（location.href=）拦不住，由调用方
// 的 tabs API 地址比对兜底告知
// r43 B04：第 3~5 参为契约注入载荷（五参拆分，TRD：identityStrict / sensitiveHardReject 独立布尔）。
// expect 非 null 且 identityStrict=true = 契约硬化路径（LLM click_element / 桥 page_click 的 do）：
// 副作用发生前按固定次序复核——①ref 全量唯一命中（多个同 ref 重打编号撞车都算过期）②对象身份
// （isConnected + 隔离世界 __omState.elems 的 (token, ref) 成对校验，复制属性替换节点拿不到原对象
// 的在册记录）③sensitiveHardReject=true 时敏感输入框硬拒（不派发不点击，回执 error:'sensitive'；
// =false 保留遮罩回执语义：点击照常、回执脱敏）④focus 触发可能的友重渲染 ⑤复核二段（重新唯一
// 命中 + 对象同一 + 成对一致——过不了在挂同页拦截与派发之前收口，拒绝路径不泄漏 once 监听）。
// 身份拒绝回执独立 code：ref-stale / identity-changed / sensitive，都在任何鼠标事件派发之前返回。
// 两参旧调用（无 expect）保持既有行为逐字节不变：只按 DOM 属性查找，缺属性给过期报错
export function clickByRef(ref, suppressNav, expect, identityStrict, sensitiveHardReject) {
  const hardened = expect != null && typeof expect === 'object' && identityStrict === true;
  let el = null;
  let S = null;
  let rec = null;
  if (hardened) {
    // ①ref 查询：全量唯一命中——多个同 ref（重打编号撞车）与没有都按过期拒
    const hits = document.querySelectorAll(`[data-om-ref="${ref}"]`);
    if (hits.length !== 1) return { ok: false, error: 'ref-stale' };
    el = hits[0];
    if (!el || !el.isConnected) return { ok: false, error: 'ref-stale' };
    // ②身份：对象同一（WeakMap 按元素对象记，换新对象就没有记录）+ token/ref 成对一致
    S = (globalThis.__omState ||= { elems: new WeakMap() });
    rec = S.elems.get(el);
    if (!rec || rec.token !== expect.token || rec.ref !== expect.ref) return { ok: false, error: 'identity-changed' };
    // ③敏感硬拒（sensitiveHardReject 独立布尔）：密码 / 验证码 / 卡号框即便身份一致也不点
    if (sensitiveHardReject === true
      && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
      const hitView = sensitiveFieldView(el);
      if (hitView) return { ok: false, error: 'sensitive', ...(hitView.note ? { note: hitView.note } : {}) };
    }
    // ④focus 提前：触发页面可能的友重渲染，复核二段在同页拦截挂载与派发之前收口
    try { if (typeof el.focus === 'function') el.focus(); } catch { /* 不可聚焦元素 */ }
    // ⑤复核二段：focus 重渲染后重新唯一命中 + 对象同一 + 成对一致
    const hits2 = document.querySelectorAll(`[data-om-ref="${ref}"]`);
    if (hits2.length !== 1 || hits2[0] !== el || !el.isConnected) return { ok: false, error: 'ref-stale' };
    const rec2 = S.elems.get(el);
    if (!rec2 || rec2.token !== rec.token || rec2.ref !== rec.ref) return { ok: false, error: 'identity-changed' };
  } else {
    el = document.querySelector(`[data-om-ref="${ref}"]`);
    if (!el) return { ok: false, error: 'ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive' };
  }
  // 下面两个函数是 src/perm/sensitive-input.js 与 src/perm/sensitive-view.js 的源码原样嵌入
  //（规则只留一份：那边改了，单测会比较五个出口嵌入的文字，不一致就红）。除此之外完全自包含

  function isSensitiveInput(attrs) {
    const ZH_WORDS = ['密码', '验证码', '动态码', '校验码', '短信码', '卡号', '银行卡', '信用卡', '安全码', '有效期'];
    // 英文词，按词组匹配（verification code 是两个词连在一起才算）
    const EN_WORDS = [
      ['password'],
      ['passcode'],
      ['otp'],
      ['verification', 'code'],
      ['security', 'code'],
      ['cvv'],
      ['cvc'],
      ['card', 'number'],
      ['expiry'],
    ];
    const AUTOCOMPLETE_WORDS = [
      'current-password',
      'new-password',
      'cc-number',
      'cc-exp',
      'cc-exp-month',
      'cc-exp-year',
      'cc-csc',
      'one-time-code',
    ];

    if (!attrs || typeof attrs !== 'object') return false;
    const text = (v) => (v == null ? '' : String(v));

    // 1. 类型是密码
    if (text(attrs.type).trim().toLowerCase() === 'password') return true;

    // 2. 自动填充提示。它按空格分成几段，最后一段才是字段类型，所以整段相等才算
    const hints = text(attrs.autocomplete).toLowerCase().split(/\s+/);
    if (hints.some((h) => AUTOCOMPLETE_WORDS.includes(h))) return true;

    // 3. 字段名、id、提示文字、标签
    const fields = [attrs.name, attrs.id, attrs.placeholder, attrs.ariaLabel, attrs.label].map(text);
    if (fields.some((f) => ZH_WORDS.some((w) => f.includes(w)))) return true;
    // 把一段文字切成英文词：小写；驼峰边界（cardNumber）、字母与数字的边界（password1）切开；其余符号都当分隔符
    const tokenize = (s) =>
      s
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-zA-Z])(\d)/g, '$1 $2')
        .replace(/(\d)([a-zA-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
    // 每个字段单独切词来比：词组要在同一个字段里连着出现（name="card" 配上 placeholder="Number of items" 的不算）
    const hasWords = (tokens, words) => tokens.some((_, i) => words.every((w, j) => tokens[i + j] === w));
    if (fields.some((f) => EN_WORDS.some((words) => hasWords(tokenize(f), words)))) return true;

    // 4. 值的形态
    const digits = text(attrs.value).replace(/[\s-]/g, '');
    if (/^\d{13,19}$/.test(digits)) return true; // 像卡号
    if (/^\d{4,8}$/.test(digits)) {
      const type = text(attrs.type).trim().toLowerCase();
      // 「只收数字」：type 是 number、inputmode 是 numeric，或者 pattern 只描述数字（[0-9]*、\d{6}、[0-9]{4,8}）。
      // 只写 type="tel" 不算——电话号码输入框也是它
      const pattern = text(attrs.pattern).trim().replace(/^\^|\$$/g, '');
      const digitsOnly =
        type === 'number' ||
        text(attrs.inputmode).trim().toLowerCase() === 'numeric' ||
        /^(?:\[0-9\]|\\d)(?:\{\d+(?:,\d*)?\}|[*+?])?$/.test(pattern);
      const limit = /^\d+$/.test(text(attrs.maxlength).trim()) ? Number(text(attrs.maxlength).trim()) : NaN;
      if (digitsOnly && limit >= 1 && limit <= 8) return true; // 像验证码
    }
    return false;
  }

  function sensitiveFieldView(el, labelText) {
    const text = (v) => (v == null ? '' : String(v));
    const clean = (v) => text(v).replace(/\s+/g, ' ').trim();
    const attr = (x, n) => (x && typeof x.getAttribute === 'function' ? x.getAttribute(n) : null);
    // 无障碍标签：aria-labelledby 指到的文字（查 document；普通对象 / Node 下没有 document 就跳过），
    // 或者 aria-label
    const accName = (x) => {
      const by = attr(x, 'aria-labelledby');
      if (by && typeof document !== 'undefined' && document.getElementById) {
        const t = clean(by.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent || '' : ''; }).join(' '));
        if (t) return t;
      }
      return clean(attr(x, 'aria-label'));
    };
    if (!el || typeof el !== 'object') return null;
    const type = text(el.type).toLowerCase();
    const attrs = {
      type,
      autocomplete: attr(el, 'autocomplete'),
      name: attr(el, 'name'),
      id: attr(el, 'id'),
      placeholder: attr(el, 'placeholder'),
      ariaLabel: accName(el),
      label: labelText != null ? String(labelText) : (el.labels ? [...el.labels].map((l) => text(l && l.textContent)).join(' ') : ''),
      maxlength: typeof el.maxLength === 'number' ? el.maxLength : -1,
      // 密码框的值不参与形态判断（类型已经认出它），也不带回页面外
      value: type === 'password' ? '' : text(el.value),
      inputmode: attr(el, 'inputmode'),
      pattern: attr(el, 'pattern'),
    };
    if (!isSensitiveInput(attrs)) return null;
    return { value: '（已隐藏）', note: '这是敏感输入框' };
  }
  let heldNav = null; // 拦下的链接绝对地址；null = 没拦（非同页链接 / 未启用拦截）
  let onDocClick = null;
  if (suppressNav && el.tagName === 'A' && el.getAttribute('href')) {
    let href = '';
    try { href = new URL(el.getAttribute('href'), location.href).href; } catch { /* 坏地址不拦 */ }
    const target = (el.getAttribute('target') || '').toLowerCase();
    if (/^https?:/i.test(href) && !el.hasAttribute('download')
      && (target === '' || target === '_self' || target === '_top' || target === '_parent')) {
      heldNav = href;
      onDocClick = (e) => { try { if (e.target === el || el.contains(e.target)) e.preventDefault(); } catch { /* 文档销毁中 */ } };
      document.addEventListener('click', onDocClick, { capture: true, once: true });
    }
  }
  try { el.scrollIntoView({ block: 'center' }); } catch { /* 已在视口外兜底直接点 */ }
  const r = el.getBoundingClientRect();
  const opts = {
    bubbles: true, cancelable: true, composed: true, view: window,
    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0,
  };
  try { if (typeof el.focus === 'function') el.focus(); } catch { /* 不可聚焦元素 */ }
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    const Ev = t.startsWith('pointer') && window.PointerEvent ? window.PointerEvent : MouseEvent;
    el.dispatchEvent(new Ev(t, opts));
  }
  if (onDocClick) document.removeEventListener('click', onDocClick, { capture: true });
  // 敏感输入框（密码 / 验证码 / 卡号这一类）作为点击目标：返回文本不带原值（PS-3）
  const view = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? sensitiveFieldView(el) : null;
  return {
    ok: true,
    clicked: view ? view.value : (el.innerText || el.value || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 60),
    ...(view ? { note: view.note } : {}),
    url: location.href.split('#')[0],
    heldNav,
  };
}

// r41 页面输入原语：按快照序号向文本输入框写入文字（agent 的 page_type / SW 的 om:page-type
// 共用这个页内核）。只认 INPUT / TEXTAREA——其余元素（含 select / button / contenteditable）
// 明确中文报错，绝不误写。写入用原型上的原生 value setter（React 受控组件只认它，直接
// el.value= 会被 React 状态回滚），随后派发 input / change 事件让页面框架感知；submit=true
// 再派发 Enter 的 keydown/keyup（搜索框 / 表单最常见效果是当前页跳走——SW 侧 600ms 宽限 +
// tabs API 检测导航并注明）。返回不含写入内容原文（只回字符数——回执走 SW→桥→模型，
// 写了什么不出扩展页这条链；敏感框另带遮罩标注）。clearFirst=false 保留原值追加。
// 下面两个函数是 src/perm/sensitive-input.js 与 src/perm/sensitive-view.js 的源码原样嵌入
//（规则只留一份：那边改了，单测会比较五个出口嵌入的文字，不一致就红）。除此之外完全自包含
// r42 type_text：expect（{ token, ref } 写前复核载荷）非空且 identityStrict === true = 硬化
// 路径——写前复核按固定次序走：①ref 全量唯一命中（多个 / 没有都算过期）②身份（isConnected +
// 隔离世界 __omState.elems 的 (token, ref) 成对校验，防互换属性）④focus ⑤复核二段（focus 重
// 渲染后重新按 ref 查询：对象同一 + 成对一致 + 完整敏感复核——inputType∈{password,email,tel}
// 与 isSensitiveInput 全规则重算）⑥写入（失败 = write-failed）。身份失败一律
// { ok:false, error:分类码 }，零写入零回显；回执只回字符数（URL 不回执）。
// r43 R2-05 仿 clickByRef 拆分两开关：sensitiveHardReject 独立布尔——true（LLM type_text）维持
// 敏感硬拒（{ok:false,error:'sensitive'}，真输入前收口）；false（桥 page_type，方案 A：
// 掩码+审批+零回显）审批后照写入，敏感信号转脱敏注记随回执带回（note:'这是敏感输入框'，
// 桥侧据此把全部地址出口只留 origin）。expect 为空（旧四参调用）保持既有行为逐字节不变：
// write 失败仍回 ok:true、敏感复核不触发。
// r43 R3-04：敏感信号单调累积——meta（focus 前）、复核二段（focus 后）、当前值、预计写入值、
// 实际回读值各阶段任一命中即置位，后续阶段只能置位不能清除（页面在快照后把普通框换成密码框、
// focus 处理器又翻回去的动态类型变化，focus 前的命中不再丢失）。回执层的 uncertain（写入
// 注入没有按时返回）本就按敏感收口（桥侧结果格式化 r.uncertain 直接入集），内核无此阶段
export function typeByRef(ref, text, clearFirst, submit, expect, identityStrict, sensitiveHardReject) {
  const hardened = expect != null && typeof expect === 'object' && identityStrict === true;
  let el = null;
  let S = null;
  let rec = null;
  // r43 R2-05：脱敏注记——任一敏感阶段命中时置位（sensitiveHardReject=false 不拒写），随硬化
  // 回执带回。单调：置位后不被任何后续阶段清除
  let sensNote = '';
  // R3-04：复核二段的 attrs 提到函数级——实际回读值复判复用同一份属性面（只换 type / value）
  let attrs2 = null;
  if (hardened) {
    // ①ref 查询：全量唯一命中——多个同 ref（重打编号撞车）与没有都按过期拒
    const hits = document.querySelectorAll(`[data-om-ref="${ref}"]`);
    if (hits.length !== 1) return { ok: false, error: 'ref-stale' };
    el = hits[0];
    if (!el || !el.isConnected) return { ok: false, error: 'ref-stale' };
    // ②身份：对象同一（WeakMap 按元素对象记，换新对象就没有记录）+ token/ref 成对一致
    S = (globalThis.__omState ||= { elems: new WeakMap() });
    rec = S.elems.get(el);
    if (!rec || rec.token !== expect.token || rec.ref !== expect.ref) return { ok: false, error: 'identity-changed' };
  } else {
    el = document.querySelector(`[data-om-ref="${ref}"]`);
    if (!el) return { ok: false, error: 'ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive' };
  }
  if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') {
    return { ok: false, error: '该元素不是文本输入框（page_type 只支持 input 与 textarea）' };
  }
  if (el.tagName === 'INPUT') {
    // input 子类型白名单（r41 复审第 3 条）：checkbox / radio / submit / file / range 这类
    // 不是文本框，原生 setter 写值 + input/change 事件会真改它们的状态——一律按不是文本框拒写
    const writable = ['text', 'password', 'email', 'search', 'tel', 'url', 'number', 'date', 'month', 'week', 'time', 'datetime-local'];
    if (!writable.includes(String(el.type || '').toLowerCase())) {
      return { ok: false, error: '该元素不是文本输入框（page_type 只支持 input 与 textarea）' };
    }
  }
  // 下面两个函数是 src/perm/sensitive-input.js 与 src/perm/sensitive-view.js 的源码原样嵌入
  //（规则只留一份：那边改了，单测会比较五个出口嵌入的文字，不一致就红）。除此之外完全自包含

  function isSensitiveInput(attrs) {
    const ZH_WORDS = ['密码', '验证码', '动态码', '校验码', '短信码', '卡号', '银行卡', '信用卡', '安全码', '有效期'];
    // 英文词，按词组匹配（verification code 是两个词连在一起才算）
    const EN_WORDS = [
      ['password'],
      ['passcode'],
      ['otp'],
      ['verification', 'code'],
      ['security', 'code'],
      ['cvv'],
      ['cvc'],
      ['card', 'number'],
      ['expiry'],
    ];
    const AUTOCOMPLETE_WORDS = [
      'current-password',
      'new-password',
      'cc-number',
      'cc-exp',
      'cc-exp-month',
      'cc-exp-year',
      'cc-csc',
      'one-time-code',
    ];

    if (!attrs || typeof attrs !== 'object') return false;
    const text = (v) => (v == null ? '' : String(v));

    // 1. 类型是密码
    if (text(attrs.type).trim().toLowerCase() === 'password') return true;

    // 2. 自动填充提示。它按空格分成几段，最后一段才是字段类型，所以整段相等才算
    const hints = text(attrs.autocomplete).toLowerCase().split(/\s+/);
    if (hints.some((h) => AUTOCOMPLETE_WORDS.includes(h))) return true;

    // 3. 字段名、id、提示文字、标签
    const fields = [attrs.name, attrs.id, attrs.placeholder, attrs.ariaLabel, attrs.label].map(text);
    if (fields.some((f) => ZH_WORDS.some((w) => f.includes(w)))) return true;
    // 把一段文字切成英文词：小写；驼峰边界（cardNumber）、字母与数字的边界（password1）切开；其余符号都当分隔符
    const tokenize = (s) =>
      s
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-zA-Z])(\d)/g, '$1 $2')
        .replace(/(\d)([a-zA-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
    // 每个字段单独切词来比：词组要在同一个字段里连着出现（name="card" 配上 placeholder="Number of items" 的不算）
    const hasWords = (tokens, words) => tokens.some((_, i) => words.every((w, j) => tokens[i + j] === w));
    if (fields.some((f) => EN_WORDS.some((words) => hasWords(tokenize(f), words)))) return true;

    // 4. 值的形态
    const digits = text(attrs.value).replace(/[\s-]/g, '');
    if (/^\d{13,19}$/.test(digits)) return true; // 像卡号
    if (/^\d{4,8}$/.test(digits)) {
      const type = text(attrs.type).trim().toLowerCase();
      // 「只收数字」：type 是 number、inputmode 是 numeric，或者 pattern 只描述数字（[0-9]*、\d{6}、[0-9]{4,8}）。
      // 只写 type="tel" 不算——电话号码输入框也是它
      const pattern = text(attrs.pattern).trim().replace(/^\^|\$$/g, '');
      const digitsOnly =
        type === 'number' ||
        text(attrs.inputmode).trim().toLowerCase() === 'numeric' ||
        /^(?:\[0-9\]|\\d)(?:\{\d+(?:,\d*)?\}|[*+?])?$/.test(pattern);
      const limit = /^\d+$/.test(text(attrs.maxlength).trim()) ? Number(text(attrs.maxlength).trim()) : NaN;
      if (digitsOnly && limit >= 1 && limit <= 8) return true; // 像验证码
    }
    return false;
  }

  function sensitiveFieldView(el, labelText) {
    const text = (v) => (v == null ? '' : String(v));
    const clean = (v) => text(v).replace(/\s+/g, ' ').trim();
    const attr = (x, n) => (x && typeof x.getAttribute === 'function' ? x.getAttribute(n) : null);
    // 无障碍标签：aria-labelledby 指到的文字（查 document；普通对象 / Node 下没有 document 就跳过），
    // 或者 aria-label
    const accName = (x) => {
      const by = attr(x, 'aria-labelledby');
      if (by && typeof document !== 'undefined' && document.getElementById) {
        const t = clean(by.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent || '' : ''; }).join(' '));
        if (t) return t;
      }
      return clean(attr(x, 'aria-label'));
    };
    if (!el || typeof el !== 'object') return null;
    const type = text(el.type).toLowerCase();
    const attrs = {
      type,
      autocomplete: attr(el, 'autocomplete'),
      name: attr(el, 'name'),
      id: attr(el, 'id'),
      placeholder: attr(el, 'placeholder'),
      ariaLabel: accName(el),
      label: labelText != null ? String(labelText) : (el.labels ? [...el.labels].map((l) => text(l && l.textContent)).join(' ') : ''),
      maxlength: typeof el.maxLength === 'number' ? el.maxLength : -1,
      // 密码框的值不参与形态判断（类型已经认出它），也不带回页面外
      value: type === 'password' ? '' : text(el.value),
      inputmode: attr(el, 'inputmode'),
      pattern: attr(el, 'pattern'),
    };
    if (!isSensitiveInput(attrs)) return null;
    return { value: '（已隐藏）', note: '这是敏感输入框' };
  }
  const view = sensitiveFieldView(el);
  // r43 R4-04：meta（focus 前）判敏与预检 / focus 后复核统一成同一把尺子（全规则 + 裸
  // password/email/tel 类型，同 pageFacts 预检与复核二段）——只按 view（isSensitiveInput
  // 全规则）判时，快照后、执行前被换成 email / tel 的框漏判（裸 email/tel 不在全规则里，
  // focus 处理器再翻回 text 后复核二段的显式类型检查同样落空）→ 桥侧 submit 跳转地址
  // 原样回显写入值、LLM 侧不硬拒。命中照旧单调累积：硬拒在 focus 与写入之前收口（硬化
  // 路径按开关分流，R3-04 口径），桥路径记注记不拒写。非硬化旧路径行为不变
  const metaType = String(el.type || '').toLowerCase();
  const metaHit = view || metaType === 'password' || metaType === 'email' || metaType === 'tel';
  if (metaHit && hardened) {
    if (sensitiveHardReject === true) return { ok: false, error: 'sensitive' }; // 回执形状与复核二段硬拒一致（R2-05 钉死）
    sensNote = (view && view.note) || '这是敏感输入框';
  }
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  // ④focus（既有行为）：触发可能的友重渲染，复核二段在它之后
  try { if (typeof el.focus === 'function') el.focus(); } catch { /* 不可聚焦元素 */ }
  if (hardened) {
    // ⑤复核二段：focus 重渲染后重新按 ref 查询——唯一命中 + isConnected + 对象同一 + 成对一致，
    // 再加完整敏感复核（inputType 重读 + isSensitiveInput 全规则重算，label 文字一并算）。
    // 值只进判定不出页面：分类是布尔，回执零回显
    const hits2 = document.querySelectorAll(`[data-om-ref="${ref}"]`);
    if (hits2.length !== 1 || hits2[0] !== el || !el.isConnected) return { ok: false, error: 'ref-stale' };
    const rec2 = S.elems.get(el);
    if (!rec2 || rec2.token !== rec.token || rec2.ref !== rec.ref) return { ok: false, error: 'identity-changed' };
    const type2 = String(el.type || '').toLowerCase();
    // 可写类型复核（B02②）：focus 重渲染可能把元素换成不可写的 input 子类型（text→hidden
    // 一类），白名单只在入口查过一次——这里按重读的 type 再查一遍，不符按 identity-changed 拒
    if (el.tagName === 'INPUT' && !['text', 'password', 'email', 'search', 'tel', 'url', 'number', 'date', 'month', 'week', 'time', 'datetime-local'].includes(type2)) {
      return { ok: false, error: 'identity-changed' };
    }
    // 无障碍名（B01）：labelled-by 指到的 id 解析不出文字时回退 aria-label——与
    // sensitiveFieldView 的 accName 口径一致，不存在「带着 labelledby 属性但解析为空
    // 就当无标签」的缝隙
    const byId = el.getAttribute('aria-labelledby');
    const aria2 = (() => {
      if (!byId) return el.getAttribute('aria-label') || '';
      const t = byId.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent || '' : ''; }).join(' ').trim();
      return t || (el.getAttribute('aria-label') || '');
    })();
    // 判敏取「本次写入后的最终值」（B01）：只看现有值时，写之前为空的验证码框首写六位
    // 数字会漏判；密码框掩码口径不变（仍按空算）。与下方写入用的是同一个表达式
    const nextValue = (clearFirst === false ? String(el.value || '') : '') + String(text == null ? '' : text);
    attrs2 = {
      type: type2,
      autocomplete: el.getAttribute('autocomplete'),
      name: el.getAttribute('name'),
      id: el.getAttribute('id'),
      placeholder: el.getAttribute('placeholder'),
      ariaLabel: aria2,
      label: [...(el.labels || [])].map((l) => l.textContent || '').join(' '),
      maxlength: typeof el.maxLength === 'number' ? el.maxLength : -1,
      value: type2 === 'password' ? '' : nextValue,
      inputmode: el.getAttribute('inputmode'),
      pattern: el.getAttribute('pattern'),
    };
    // r43 R2-05：敏感复核的处置按 sensitiveHardReject 分流——true（LLM type_text）维持硬拒
    //（{ok:false,error:'sensitive'}，真输入前收口）；false（桥 page_type，方案 A）不拒写，
    // 敏感信号转脱敏注记（sensNote）随回执带回。判定口径本身不变：全规则 + password/email/tel
    if (isSensitiveInput(attrs2) || type2 === 'password' || type2 === 'email' || type2 === 'tel') {
      if (sensitiveHardReject === true) return { ok: false, error: 'sensitive' };
      sensNote = '这是敏感输入框';
    }
    // 现值同样查敏（修复轮 2 B01）：预置值本身像验证码 / 卡号的框，最终值表达式在
    // clear_first 缺省清空时把预置值洗掉会漏判——现值与最终值任一命中即按敏感处置（保守侧）。
    // 值只进判定不出页面：回执零回显，处置与上方敏感分流一致
    if (type2 !== 'password') {
      const curValue = String(el.value || '');
      if (curValue) {
        const attrsNow = { ...attrs2, value: curValue };
        if (isSensitiveInput(attrsNow)) {
          if (sensitiveHardReject === true) return { ok: false, error: 'sensitive' };
          sensNote = '这是敏感输入框';
        }
      }
    }
  }
  const next = (clearFirst === false ? String(el.value || '') : '') + String(text == null ? '' : text);
  let wrote = true;
  try { if (setter) setter.call(el, next); else el.value = next; } catch { wrote = false; /* 写不进照常回执 */ }
  // 写后回读实值（修复轮 2 B06）：number / date / time 的原生 setter 对非法输入静默清空不抛，
  // 只以 setter 异常判成功会把「写了但页面没收」当 ok 回执还派发提交事件。回读按空 / 非空比对
  //（不比精确值：原生归一化差异不算失败）；不符按写失败收口，不派发任何事件。仅 hardened 路径
  if (hardened && (next ? String(el.value || '') === '' : String(el.value || '') !== '')) wrote = false;
  // R3-04：实际回读值入集——写进去的最终内容（页面 setter 可能归一化变形，与预计写入值不同）
  // 再过一遍判敏，命中按同一开关分流：硬拒路径到此不再派发任何事件（值已落框、页面未被告知，
  // 与 write-failed 同一姿势）；桥路径注记照带、写入照常收场。没写进去时回读的是旧值，旧值
  // 已在复核二段的现值检查里查过，不重复
  if (hardened && wrote) {
    const backValue = String(el.value || '');
    const backType = String(el.type || '').toLowerCase();
    if (backValue && backType !== 'password' && attrs2 && isSensitiveInput({ ...attrs2, type: backType, value: backValue })) {
      if (sensitiveHardReject === true) return { ok: false, error: 'sensitive' };
      sensNote = '这是敏感输入框';
    }
  }
  if (hardened && !wrote) {
    // B02③：写入已失败还派发 input/change/Enter，会把半失败状态当提交推给页面——
    // hardened 路径立即按 write-failed 返回，不再派发任何事件；旧路径行为不变（照常回执）
    return { ok: false, error: 'write-failed' };
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  // 提交前基线（B11③）：在 Enter 派发之前读——同步更新页面的「提交后状态」不能当基线，
  // 否则后置条件对照（页面统计是否变化）永远判「没变化」。旧路径不采基线
  const baseline = hardened
    ? {
      title: document.title || '',
      chars: String((document.body && document.body.innerText) || '').length,
      nodes: document.querySelectorAll('*').length,
      // 结构签名（修复轮 2 B03）：body 直接子元素 tag#id.class; 序列——提交后置条件从
      // 「任一数字变了」收紧为「结构变化 + 内容增长 + 无错误页线索」三条件
      sig: [...((document.body && document.body.children) || [])]
        .map((c) => `${String(c.tagName || '').toLowerCase()}#${c.id || ''}.${String(c.className && c.className.baseVal !== undefined ? c.className.baseVal : c.className) || ''};`)
        .join(''),
    }
    : null;
  if (submit) {
    const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opts));
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
  }
  if (hardened) {
    // ⑥expect 路径回执：只回字符数 + 提交标记 + 提交前基线（标题 / 全文字符数 / 节点数，
    // 后置条件对照用，机器消费不出扩展；URL 不回执——路径段也可能含搜索文本）。
    // R2-05：桥路径敏感命中带脱敏注记（桥侧据此全地址只留 origin、目标行加敏感标注）
    return {
      ok: true,
      typedLen: String(text == null ? '' : text).length,
      ...(submit ? { submit: true } : {}),
      ...(sensNote ? { note: sensNote } : {}),
      baseline,
    };
  }
  return {
    ok: true,
    typedLen: String(text == null ? '' : text).length,
    ...(view ? { note: view.note } : {}),
    url: location.href.split('#')[0],
    submit: submit || undefined,
  };
}

// 权限闸门用的页内事实（LLM 任务引擎执行点击前问一次）。只读不点、不改页面。
// 两样东西一次注入一起带回，不多跑一趟往返：
//   signals  本文档里看得见的敏感输入框（密码 / 验证码 / 单字符小方格 / 银行卡号）
//   target   要点到的目标（按 ref 的单个元素，或者配方会点到的元素）和它的文字
// 每个框架各跑一遍（卡号输入框常在跨域框架里），由 src/llm/browser-tools.js 合并：
// 页面信号各框架并起来；页面地址和点击目标只取顶层框架的（快照序号和配方只在顶层文档里）。
// spec = { signals?: true, ref?: string, recipe?: { items, scope, click, next, limit }, one?: { items, scope, click, index } | { next }, probe?: { ref, writeText?, clearFirst? } }
// 返回 { top, url, signals, target, probe? }——probe 是 r42 type_text 的写前探针（仅带它的调用才有）
//   signals  没要是 null；要了是 { password, otpInputs, oneCharInputs, cardNumber }
//   target   没要是 undefined；按 ref 是 { kind:'element', ok, … }；配方是 { kind:'recipe', … }；
//            one 是配方里某一个点击目标的 { kind:'element', ok, … }（批量点击采集执行中途的复查用）
//            ok:false / error 表示在这个框架里没找到
//   目标（按 ref / one / 配方的首个与「下一页」）都带着 link：它自己或者外层链接的地址，点了会怎样
// 下面的 isSensitiveInput 是 src/perm/sensitive-input.js 的源码原样嵌进来的（规则只留一份：
// 那边改了，单测会比较两边文字，不一致就红）。除此之外同样完全自包含，不要引用外部作用域
export function pageFacts(spec) {
  // 不是网页的框架不算网页内容：页内聊天卡（扩展自己的页面）就嵌在宿主页里，所有框架都会注入到它，
  // 它里面的输入框与「这个网页是不是登录页」无关。about:blank / about:srcdoc 的框架继承嵌入它的
  // 网页的源，是网页的一部分，照常看
  if (!/^(https?|file|about):$/.test(location.protocol)) return { top: false, url: '', signals: null, target: undefined };
  const want = spec && typeof spec === 'object' ? spec : {};
  const out = { top: window.top === window, url: location.href, signals: null, target: undefined };

  function isSensitiveInput(attrs) {
    const ZH_WORDS = ['密码', '验证码', '动态码', '校验码', '短信码', '卡号', '银行卡', '信用卡', '安全码', '有效期'];
    // 英文词，按词组匹配（verification code 是两个词连在一起才算）
    const EN_WORDS = [
      ['password'],
      ['passcode'],
      ['otp'],
      ['verification', 'code'],
      ['security', 'code'],
      ['cvv'],
      ['cvc'],
      ['card', 'number'],
      ['expiry'],
    ];
    const AUTOCOMPLETE_WORDS = [
      'current-password',
      'new-password',
      'cc-number',
      'cc-exp',
      'cc-exp-month',
      'cc-exp-year',
      'cc-csc',
      'one-time-code',
    ];

    if (!attrs || typeof attrs !== 'object') return false;
    const text = (v) => (v == null ? '' : String(v));

    // 1. 类型是密码
    if (text(attrs.type).trim().toLowerCase() === 'password') return true;

    // 2. 自动填充提示。它按空格分成几段，最后一段才是字段类型，所以整段相等才算
    const hints = text(attrs.autocomplete).toLowerCase().split(/\s+/);
    if (hints.some((h) => AUTOCOMPLETE_WORDS.includes(h))) return true;

    // 3. 字段名、id、提示文字、标签
    const fields = [attrs.name, attrs.id, attrs.placeholder, attrs.ariaLabel, attrs.label].map(text);
    if (fields.some((f) => ZH_WORDS.some((w) => f.includes(w)))) return true;
    // 把一段文字切成英文词：小写；驼峰边界（cardNumber）、字母与数字的边界（password1）切开；其余符号都当分隔符
    const tokenize = (s) =>
      s
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-zA-Z])(\d)/g, '$1 $2')
        .replace(/(\d)([a-zA-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
    // 每个字段单独切词来比：词组要在同一个字段里连着出现（name="card" 配上 placeholder="Number of items" 的不算）
    const hasWords = (tokens, words) => tokens.some((_, i) => words.every((w, j) => tokens[i + j] === w));
    if (fields.some((f) => EN_WORDS.some((words) => hasWords(tokenize(f), words)))) return true;

    // 4. 值的形态
    const digits = text(attrs.value).replace(/[\s-]/g, '');
    if (/^\d{13,19}$/.test(digits)) return true; // 像卡号
    if (/^\d{4,8}$/.test(digits)) {
      const type = text(attrs.type).trim().toLowerCase();
      // 「只收数字」：type 是 number、inputmode 是 numeric，或者 pattern 只描述数字（[0-9]*、\d{6}、[0-9]{4,8}）。
      // 只写 type="tel" 不算——电话号码输入框也是它
      const pattern = text(attrs.pattern).trim().replace(/^\^|\$$/g, '');
      const digitsOnly =
        type === 'number' ||
        text(attrs.inputmode).trim().toLowerCase() === 'numeric' ||
        /^(?:\[0-9\]|\\d)(?:\{\d+(?:,\d*)?\}|[*+?])?$/.test(pattern);
      const limit = /^\d+$/.test(text(attrs.maxlength).trim()) ? Number(text(attrs.maxlength).trim()) : NaN;
      if (digitsOnly && limit >= 1 && limit <= 8) return true; // 像验证码
    }
    return false;
  }

  // 下面这个函数是 src/perm/sensitive-view.js 的源码原样嵌入（取值出口的遮罩视图用；
  // 识别规则 isSensitiveInput 已嵌在上方）。除此之外完全自包含
  function sensitiveFieldView(el, labelText) {
    const text = (v) => (v == null ? '' : String(v));
    const clean = (v) => text(v).replace(/\s+/g, ' ').trim();
    const attr = (x, n) => (x && typeof x.getAttribute === 'function' ? x.getAttribute(n) : null);
    // 无障碍标签：aria-labelledby 指到的文字（查 document；普通对象 / Node 下没有 document 就跳过），
    // 或者 aria-label
    const accName = (x) => {
      const by = attr(x, 'aria-labelledby');
      if (by && typeof document !== 'undefined' && document.getElementById) {
        const t = clean(by.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent || '' : ''; }).join(' '));
        if (t) return t;
      }
      return clean(attr(x, 'aria-label'));
    };
    if (!el || typeof el !== 'object') return null;
    const type = text(el.type).toLowerCase();
    const attrs = {
      type,
      autocomplete: attr(el, 'autocomplete'),
      name: attr(el, 'name'),
      id: attr(el, 'id'),
      placeholder: attr(el, 'placeholder'),
      ariaLabel: accName(el),
      label: labelText != null ? String(labelText) : (el.labels ? [...el.labels].map((l) => text(l && l.textContent)).join(' ') : ''),
      maxlength: typeof el.maxLength === 'number' ? el.maxLength : -1,
      // 密码框的值不参与形态判断（类型已经认出它），也不带回页面外
      value: type === 'password' ? '' : text(el.value),
      inputmode: attr(el, 'inputmode'),
      pattern: attr(el, 'pattern'),
    };
    if (!isSensitiveInput(attrs)) return null;
    return { value: '（已隐藏）', note: '这是敏感输入框' };
  }

  const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  // 无障碍标签：aria-labelledby 指到的文字，或者 aria-label
  const accName = (el) => {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = clean(by.split(/\s+/).map((id) => (document.getElementById(id) || {}).textContent || '').join(' '));
      if (t) return t;
    }
    return clean(el.getAttribute('aria-label'));
  };
  // 英文按整词比：驼峰边界（cardNumber）、字母与数字的边界切开，其余符号都当分隔符
  const words = (s) => clean(s).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([a-zA-Z])(\d)/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

  // 粗筛：isSensitiveInput 会判「敏感」的输入框，这里一定判「可能是」（反过来不保证，所以真判还得请它出手）。
  // isSensitiveInput 每次要把五个字段各切几十遍词，三千个输入框的页面上一次要几十毫秒；
  // 而绝大多数输入框既不沾这些词、值也不像卡号，粗筛就筛掉了
  function mayBeSensitiveInput(attrs) {
    const MAYBE = /password|passcode|otp|cvv|cvc|expiry|verification|security|card|cc-number|cc-exp|cc-csc|one-time-code|密码|验证码|动态码|校验码|短信码|卡号|银行卡|信用卡|安全码|有效期/;
    if (!attrs || typeof attrs !== 'object') return false;
    const text = (v) => (v == null ? '' : String(v));
    const said = [attrs.type, attrs.autocomplete, attrs.name, attrs.id, attrs.placeholder, attrs.ariaLabel, attrs.label].map((v) => text(v).toLowerCase()).join(' ');
    if (MAYBE.test(said)) return true;
    return /^\d{4,19}$/.test(text(attrs.value).replace(/[\s-]/g, ''));
  }

  if (want.signals) {
    try {
      // 看得见：有布局盒（自己或祖先 display:none 就没有）、包围盒不是零、visibility 是可见的
      //（它是继承的：祖先 hidden、自己没改写，算出来就是 hidden）
      const shown = (el) => {
        if (!el.getClientRects().length) return false;
        const box = el.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) return false;
        return getComputedStyle(el).visibility === 'visible';
      };
      // isSensitiveInput 的入参：元素的属性。密码框的值不带出页面——这里只用来判断形态，密码已经由类型认出来了
      const inputAttrs = (el, labelText) => {
        const type = String(el.type || '').toLowerCase();
        return {
          type,
          autocomplete: el.getAttribute('autocomplete'),
          name: el.getAttribute('name'),
          id: el.getAttribute('id'),
          placeholder: el.getAttribute('placeholder'),
          ariaLabel: accName(el),
          label: labelText,
          maxlength: el.maxLength,
          value: type === 'password' ? '' : el.value,
          inputmode: el.getAttribute('inputmode'),
          pattern: el.getAttribute('pattern'),
        };
      };
      const labelTextOf = (el) => clean([...(el.labels || [])].map((l) => l.textContent || '').join(' '));
      // 关联标签的文字里带可疑词的控件，先一次扫出来。不逐个输入框去读 el.labels：它头一次读，
      // 每个输入框都要把全页的标签过一遍，三千个输入框的页面上要半秒；反着来（每个标签查一次
      // 它管哪个控件）只要几毫秒。同一个控件的几个标签按文档顺序拼起来再比，拼出来的和
      // isSensitiveInput 看到的 label 是同一段
      const susControls = new Set();
      const saidOf = new Map(); // 控件 → 它的标签文字
      for (const label of document.querySelectorAll('label')) {
        const control = label.control;
        if (control) saidOf.set(control, `${saidOf.get(control) || ''} ${label.textContent || ''}`);
      }
      for (const [control, text] of saidOf) if (mayBeSensitiveInput({ label: text })) susControls.add(control);

      const sig = { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false };
      for (const el of document.querySelectorAll('input')) {
        const type = String(el.type || '').toLowerCase();
        if (/^(hidden|checkbox|radio|button|submit|reset|file|range|color|image)$/.test(type)) continue;
        // 单字符小方格（验证码那种）不经 isSensitiveInput 过滤：它们常常什么提示属性都不写
        const single = el.maxLength === 1;
        // 粗筛：不看关联标签，先按属性和值比一遍；标签文字带可疑词的控件在名单里。
        // 过不了的直接跳过——读布局（尺寸、计算样式）要强制排一次版，真判又要切几十遍词
        if (!single && !susControls.has(el) && !mayBeSensitiveInput(inputAttrs(el, ''))) continue;
        if (!shown(el)) continue;
        if (single) sig.oneCharInputs++;
        const labelText = labelTextOf(el);
        const attrs = inputAttrs(el, labelText);
        if (!isSensitiveInput(attrs)) continue;
        const auto = String(attrs.autocomplete || '').toLowerCase().split(/\s+/);
        if (type === 'password') { sig.password = true; continue; }
        if (auto.includes('one-time-code')) { sig.otpInputs++; continue; }
        // 卡号只认真卡号：自动填充 cc-number；字段名 / id / 提示 / 标签里写着 卡号、银行卡、信用卡、
        // card number；填着的值像卡号。有效期、安全码这类字段单独不算
        const hints = [attrs.name, attrs.id, attrs.placeholder, attrs.ariaLabel, labelText];
        const namedCard = hints.some((v) => /卡号|银行卡|信用卡/.test(String(v || '')))
          || hints.some((v) => words(v).some((w, i, all) => w === 'card' && all[i + 1] === 'number'));
        const typedCard = /^\d{13,19}$/.test(String(el.value || '').replace(/[\s-]/g, ''));
        if (auto.includes('cc-number') || namedCard || typedCard) sig.cardNumber = true;
      }
      out.signals = sig;
    } catch {
      out.signals = null; // 统计不出来按「拿不到信号」处理，不假装页面上没有密码框
    }
  }

  // 目标带着的链接地址：目标自己是 <a href> / <area href>，或者它外层最近的那个 <a>（点了会跟着链接走）。
  // 只收 http / https 的绝对地址——javascript:、mailto: 之类不是要去的页面。同时分清点了会怎样：
  //   kind   same-tab 同页跳走 / new-tab 开新标签页 / download 下载文件
  //   inner  目标只是链接里的元素，点击跟着外层链接走
  //   held   click_element 默认的 fetch 模式会把它拦下就地读取（条件与 clickByRef 的拦截条件同款：
  //          自己是 <a>、不带 download、target 是空 / _self / _top / _parent）
  //   dlIgnored  链接带 download 标记但地址与当前文档不同源——浏览器只在同源地址上下载（HTML 规定），
  //          跨源的标记不生效，点了按普通链接走：target 同页的当前页跳走，target=_blank 的开新标签页
  //   sameTab  target 是不是同页（空 / _self / _top / _parent）；dlIgnored 时据此说点了会怎样
  const linkOf = (el) => {
    const own = (el.tagName === 'A' || el.tagName === 'AREA') && !!el.getAttribute('href');
    const a = own ? el : (el.tagName !== 'A' && el.closest('a[href]')) || null;
    if (!a) return '';
    let href = '';
    try { href = new URL(a.getAttribute('href'), location.href).href; } catch { /* 坏地址不算 */ }
    if (!/^https?:/i.test(href)) return '';
    const target = String(a.getAttribute('target') || '').toLowerCase();
    const sameTab = target === '' || target === '_self' || target === '_top' || target === '_parent';
    const download = a.hasAttribute('download');
    const kind = download ? 'download' : sameTab ? 'same-tab' : 'new-tab';
    let sameOrigin = false;
    try { sameOrigin = new URL(href).origin === location.origin; } catch { /* 比不出来按不同源算 */ }
    return { href, kind, inner: a !== el, held: own && el.tagName === 'A' && kind === 'same-tab', dlIgnored: download && !sameOrigin, sameTab };
  };

  // 目标的文字线索：元素文字、无障碍标签、提示（tooltip / placeholder）、表单值、图片 alt。
  // 每条单独判、不拼接：危险词只看开头 120 个字符，拼在一起会把后面的线索挤出去。
  // 密码框的值不带出页面
  const describe = (el) => {
    if (!el || el.nodeType !== 1) return null;
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? String(el.type || '').toLowerCase() : '';
    const isField = tag === 'input' || tag === 'textarea' || tag === 'select';
    const text = clean(el.innerText);
    const ariaLabel = accName(el);
    const title = clean(el.getAttribute('title'));
    const placeholder = clean(el.getAttribute('placeholder'));
    let value = isField && type !== 'password' ? String(el.value || '') : '';
    // 敏感输入框的值不给原文（PS-3）：值换成「（已隐藏）」，行内标注「这是敏感输入框」
    let note = '';
    if (tag === 'input' || tag === 'textarea') {
      const view = sensitiveFieldView(el);
      if (view) { value = view.value; note = view.note; }
    }
    const cues = [text, ariaLabel, title, placeholder, value];
    if (tag === 'input') cues.push(el.getAttribute('alt'));
    else for (const img of el.querySelectorAll('img[alt]')) cues.push(img.getAttribute('alt'));
    const uniq = [];
    for (const c of cues) {
      const s = clean(c).slice(0, 120);
      if (s && !uniq.includes(s)) uniq.push(s);
    }
    const link = linkOf(el);
    return {
      tag,
      role: el.getAttribute('role') || '',
      text: text.slice(0, 60),
      aria: (ariaLabel || title || placeholder).slice(0, 60),
      value: value.slice(0, 60),
      ...(note ? { note } : {}),
      href: link && !link.inner ? link.href : '', // 目标自己是链接时的地址（审批卡显示用）；要判断一律看 link
      link,
      disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled'),
      cues: uniq,
    };
  };
  // 配方会点到的目标：首个点击目标、「下一页」控件、第 2 项起每个会被点到的目标（留文字线索和链接地址）。
  // 报错文字与审批卡原来的预览一致。与 listRecipeItems 同款不做可见性过滤——
  // 预览和实际执行看到的是同一批元素，数字才对得上
  const recipeFacts = (r) => {
    const fail = (error) => ({ kind: 'recipe', error });
    const scopeSel = String(r.scope || '');
    const itemsSel = String(r.items || '');
    const clickSel = String(r.click || '');
    const nextSel = String(r.next || '');
    const valid = (sel) => { try { document.querySelector(sel); return true; } catch { return false; } };
    let root = document;
    if (scopeSel) {
      try { root = document.querySelector(scopeSel); } catch { root = null; }
      if (!root) return fail(`容器选择器没匹配到元素：${scopeSel}`);
    }
    if (!valid(itemsSel)) return fail(`选择器语法错误：${itemsSel}`);
    const els = [...root.querySelectorAll(itemsSel)];
    if (clickSel && !valid(clickSel)) return fail(`选择器语法错误：${clickSel}`);
    if (nextSel && !valid(nextSel)) return fail(`选择器语法错误：${nextSel}`);
    const pick = (item) => (clickSel && item ? item.querySelector(clickSel) : item);
    const nx = nextSel ? document.querySelector(nextSel) : null;
    // 只描述配方上限之内的项（上限之后这一轮不会点）。others 与列表项的下标一一对应（第 i 项是
    // others[i - 1]）：那一项没有点击目标时是 null，不跳过——执行中途的复查按位置找审批时的那一个
    const limit = Math.min(Math.max(Number(r.limit) || 200, 1), 200);
    const others = [];
    for (let i = 1; i < els.length && i < limit; i++) {
      const d = describe(pick(els[i]));
      others.push(d ? { tag: d.tag, cues: d.cues, link: d.link, note: d.note } : null);
    }
    return {
      kind: 'recipe',
      count: els.length,
      first: describe(pick(els[0])),
      next: nx ? describe(nx) : null,
      nextDisabled: !!(nx && (nx.disabled || nx.getAttribute('aria-disabled') === 'true' || nx.classList.contains('disabled'))),
      others,
    };
  };

  // 复查配方里的某一个点击目标（批量点击采集执行中途、点它之前现读一次）：第 index 个列表项的点击目标，
  // 或者「下一页」控件。查找方式与 clickRecipeItem / clickRecipeNext 同款，带回的形状同按 ref 的目标
  const oneFacts = (one) => {
    let el = null;
    if (typeof one.next === 'string') el = document.querySelector(one.next);
    else {
      let root = document;
      const scopeSel = String(one.scope || '');
      if (scopeSel) {
        try { root = document.querySelector(scopeSel); } catch { root = null; }
      }
      const item = root ? root.querySelectorAll(String(one.items || ''))[Number(one.index) || 0] : null;
      if (item) el = String(one.click || '') ? item.querySelector(String(one.click)) : item;
    }
    return el ? { kind: 'element', ok: true, ...describe(el) } : { kind: 'element', ok: false };
  };

  // r42 type_text 探针：按 ref 找目标输入框，带回机器复核载荷——tag / inputType / 是否敏感
  //（布尔，值零回显）/ 隔离世界身份 token / 审批卡元素描述。ref 与身份对不上按分类码报
  //（ref-stale / identity-changed / probe-failed），扩展侧换算成对应固定文案。
  // writeText / clearFirst（B01）：探针按「本次写入后的最终值」判敏——只看现有值时，写之前
  // 为空的验证码框首写六位数字会漏判；修复轮 2 起现值也一并判（最终值在 clear_first 缺省时
  // 会把预置值洗掉——预置值本身像敏感值的框不能漏）；密码框掩码口径不变（仍按空算）。
  // 与 typeByRef 写入用的是同一套表达式。无障碍名：labelled-by 解析不出文字时回退 aria-label
  //——与 sensitiveFieldView 口径一致，不存在「带着 labelledby 属性但解析为空就当无标签」的缝隙
  // describe 的 value 不进 desc——审批卡只看标签与文字线索，不看值
  if (want.probe && typeof want.probe === 'object') {
    const pref = String(want.probe.ref || '');
    try {
      const hits = /^omx-\d+$/.test(pref) ? document.querySelectorAll(`[data-om-ref="${pref}"]`) : [];
      if (hits.length !== 1) out.probe = { ok: false, error: 'ref-stale' };
      else if (!hits[0].isConnected) out.probe = { ok: false, error: 'ref-stale' };
      else {
        const pel = hits[0];
        const S = (globalThis.__omState ||= { elems: new WeakMap() });
        const prec = S.elems.get(pel);
        if (!prec || prec.ref !== pref || !prec.token) out.probe = { ok: false, error: 'identity-changed' };
        else {
          const ptag = pel.tagName.toLowerCase();
          const ptype = ptag === 'input' ? String(pel.type || '').toLowerCase() : '';
          const labelText = clean([...(pel.labels || [])].map((l) => l.textContent || '').join(' '));
          const byId = pel.getAttribute('aria-labelledby');
          const ariaL = (() => {
            if (!byId) return clean(pel.getAttribute('aria-label'));
            const t = clean(byId.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent || '' : ''; }).join(' '));
            return t || clean(pel.getAttribute('aria-label'));
          })();
          const pWrite = typeof want.probe.writeText === 'string' ? want.probe.writeText : '';
          const pClear = want.probe.clearFirst !== false;
          const pValue = (pClear ? '' : String(pel.value || '')) + pWrite;
          const attrs = {
            type: ptype,
            autocomplete: pel.getAttribute('autocomplete'),
            name: pel.getAttribute('name'),
            id: pel.getAttribute('id'),
            placeholder: pel.getAttribute('placeholder'),
            ariaLabel: ariaL,
            label: labelText,
            maxlength: typeof pel.maxLength === 'number' ? pel.maxLength : -1,
            value: ptype === 'password' ? '' : pValue,
            inputmode: pel.getAttribute('inputmode'),
            pattern: pel.getAttribute('pattern'),
          };
          const sensitive = isSensitiveInput(attrs) === true || ptype === 'password' || ptype === 'email' || ptype === 'tel'
            // 现值同样查敏（修复轮 2 B01）：预置值本身像验证码 / 卡号的框，最终值表达式在
            // clear_first 缺省清空时把预置值洗掉会漏判——现值与最终值任一命中即报敏感（保守侧，
            // 值只进判定不出页面）
            || (ptype !== 'password' && !!String(pel.value || '') && isSensitiveInput({ ...attrs, value: String(pel.value || '') }) === true);
          const d = describe(pel);
          out.probe = {
            ok: true,
            ref: pref,
            tag: ptag,
            inputType: ptype,
            sensitiveHit: sensitive,
            elemToken: prec.token,
            desc: d ? `<${d.tag}${d.aria ? `「${d.aria}」` : ''}>` : `<${ptag}>`,
          };
        }
      }
    } catch {
      out.probe = { ok: false, error: 'probe-failed' };
    }
  }

  try {
    if (typeof want.ref === 'string') {
      const ref = want.ref.trim();
      if (!/^omx-\d+$/.test(ref)) out.target = { kind: 'element', ok: false };
      else {
        const el = document.querySelector(`[data-om-ref="${ref}"]`);
        out.target = el ? { kind: 'element', ok: true, ...describe(el) } : { kind: 'element', ok: false };
      }
    } else if (want.one && typeof want.one === 'object') {
      out.target = oneFacts(want.one);
    } else if (want.recipe && typeof want.recipe === 'object') {
      out.target = recipeFacts(want.recipe);
    }
  } catch {
    out.target = null; // 读不了目标：按「没找到」处理，闸门只按页面判
  }
  return out;
}

// 等待信号：文本子串 / 选择器出现（或 gone=true 时消失）。无信号参数时条件恒真——
// 第一次轮询（约 120ms）就返回，调用方要纯延时应自己在预算上体现，这里不空烧。
// 250ms 轮询在页面里跑，超时返回 { ok:false, timeout:true } 不抛错
export function waitSignal(text, selector, ms, gone) {
  const budget = Math.min(Math.max(Number(ms) || 8000, 200), 30000);
  const t0 = Date.now();
  const has = () => {
    try {
      if (selector) return gone ? !document.querySelector(selector) : !!document.querySelector(selector);
      if (text) {
        const hit = (document.body?.innerText || '').includes(text);
        return gone ? !hit : hit;
      }
    } catch { /* 选择器语法错误按永不满足处理 */ }
    return true;
  };
  return new Promise((resolve) => {
    const tick = () => {
      if (has()) { resolve({ ok: true, ms: Date.now() - t0 }); return; }
      if (Date.now() - t0 >= budget) { resolve({ ok: false, timeout: true, ms: budget }); return; }
      setTimeout(tick, 250);
    };
    setTimeout(tick, 120);
  });
}

// 翻页就绪等待：有信号参数（waitText / waitSelector）时语义与 waitSignal 相同（等信号出现）；
// 无信号参数时等「首个列表项文本非空且与翻页前不同」——整页跳转翻页没有信号可等，拿内容
// 变化当就绪信号，就绪即返回，不再盲等整个预算。超时 { ok:false, timeout:true } 不抛错。
// 供 extract_click_collect 翻页用（配合扩展侧 waitFlipReady 的注入重试：注入撞上跳转的
// 文档销毁窗口会挂到预算上限，那边静默重试，这里只管落在真页面上以后按条件提前返回）。
export function waitRecipeReady(itemsSel, scopeSel, beforeText, waitText, waitSelector, ms) {
  const budget = Math.min(Math.max(Number(ms) || 1200, 200), 30000);
  const t0 = Date.now();
  const firstItemText = () => {
    try {
      let root = document;
      if (scopeSel) {
        root = document.querySelector(scopeSel);
        if (!root) return '';
      }
      const el = root.querySelectorAll(itemsSel)[0];
      return el ? (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
    } catch { return ''; }
  };
  return new Promise((resolve) => {
    const tick = () => {
      if (waitText || waitSelector) {
        try {
          const hit = waitSelector
            ? !!document.querySelector(waitSelector)
            : !!(document.body?.innerText || '').includes(waitText);
          if (hit) { resolve({ ok: true, how: 'signal', ms: Date.now() - t0 }); return; }
        } catch { /* 选择器语法错误按永不满足处理 */ }
      } else {
        const t = firstItemText();
        if (t && t !== beforeText) { resolve({ ok: true, how: 'item', ms: Date.now() - t0 }); return; }
      }
      if (Date.now() - t0 >= budget) { resolve({ ok: false, timeout: true, ms: Date.now() - t0 }); return; }
      setTimeout(tick, Math.max(50, Math.min(250, budget - (Date.now() - t0))));
    };
    setTimeout(tick, 120);
  });
}

// 配方采集：列出列表项（翻页与逐项迭代都每轮重查——SPA 重渲染后旧引用会失效）。
// 不做可见性过滤：过滤会让这里的下标与逐项点击的下标错位，可见性检查放在快照层
export function listRecipeItems(itemsSel, scopeSel, sampleLimit) {
  let root = document;
  if (scopeSel) {
    root = document.querySelector(scopeSel);
    if (!root) return { error: `容器选择器没匹配到元素：${scopeSel}` };
  }
  let els;
  try { els = [...root.querySelectorAll(itemsSel)]; } catch { return { error: `选择器语法错误：${itemsSel}` }; }
  return {
    count: els.length,
    samples: els.slice(0, Math.min(Number(sampleLimit) || 3, 10)).map((el, i) => ({
      i: i + 1,
      text: (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 40),
    })),
  };
}

// 按下标点击列表项（clickSel 相对项内；省略 = 点项本身）
export function clickRecipeItem(itemsSel, scopeSel, clickSel, index) {
  let root = document;
  if (scopeSel) {
    root = document.querySelector(scopeSel);
    if (!root) return { ok: false, error: `容器没找到：${scopeSel}` };
  }
  const el = root.querySelectorAll(itemsSel)[index];
  if (!el) return { ok: false, error: `第 ${index + 1} 项没找到（列表可能已变短）` };
  const target = clickSel ? el.querySelector(clickSel) : el;
  if (clickSel && !target) return { ok: false, error: `项内点击目标没找到：${clickSel}` };
  try { target.scrollIntoView({ block: 'center' }); } catch { /* 同 clickByRef */ }
  const r = target.getBoundingClientRect();
  const opts = {
    bubbles: true, cancelable: true, composed: true, view: window,
    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0,
  };
  try { if (typeof target.focus === 'function') target.focus(); } catch { /* 不可聚焦 */ }
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    const Ev = t.startsWith('pointer') && window.PointerEvent ? window.PointerEvent : MouseEvent;
    target.dispatchEvent(new Ev(t, opts));
  }
  return { ok: true };
}

// 按配方读一行字段：rel='item' 相对列表项（详情展开在项内），rel='page' 相对整页或
// fieldsScope 容器（详情渲染在页面别处）。读不到的字段记 null 不中断
export function extractRecipeFields(itemsSel, scopeSel, fields, fieldsScopeSel, rel, index) {
  let scopeRoot = document;
  if (scopeSel) {
    scopeRoot = document.querySelector(scopeSel);
    if (!scopeRoot) return { error: `容器没找到：${scopeSel}` };
  }
  const item = scopeRoot.querySelectorAll(itemsSel)[index];
  if (!item) return { error: `第 ${index + 1} 项没找到` };
  let base = rel === 'item' ? item : (fieldsScopeSel ? document.querySelector(fieldsScopeSel) : document);
  if (rel !== 'item' && fieldsScopeSel && !base) return { error: `详情容器没找到：${fieldsScopeSel}` };
  const row = {};
  for (const f of fields) {
    let v = null;
    try {
      const t = base.querySelector(f.selector);
      if (t) {
        const raw = f.attr ? t.getAttribute(f.attr) : (t.innerText || t.textContent || '');
        v = String(raw).replace(/\s+/g, ' ').trim().slice(0, 300) || null;
      }
    } catch { v = null; }
    row[f.name] = v;
  }
  return row;
}

// 点「下一页」；不存在 / 禁用返回 gone，调用方按末页处理
export function clickRecipeNext(clickSel) {
  const el = document.querySelector(clickSel);
  if (!el) return { ok: false, gone: true };
  if (el.disabled || el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled')) {
    return { ok: false, gone: true, reason: 'disabled' };
  }
  try { el.scrollIntoView({ block: 'center' }); } catch { /* 同上 */ }
  const r = el.getBoundingClientRect();
  const opts = {
    bubbles: true, cancelable: true, composed: true, view: window,
    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0,
  };
  for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    const Ev = t.startsWith('pointer') && window.PointerEvent ? window.PointerEvent : MouseEvent;
    el.dispatchEvent(new Ev(t, opts));
  }
  return { ok: true };
}

// ---------- 整页转 Markdown（下载网页为 .md 用） ----------
// 原样遍历 document.body，不做正文抽取：只剔除脚本 / 样式 / 表单控件 / iframe / 隐藏子树
// （display:none、visibility:hidden、aria-hidden——轮播图与弹窗的不可见副本随之消失）。
// 隐藏判断依赖渲染样式，getComputedStyle 只在活文档上有值，因此只读遍历原树、不克隆。
// 返回 { title, url, md }。全自包含（executeScript 只序列化函数本体）。
export function pageToMarkdown() {
  // 整段丢弃的标签：无 Markdown 对应物的非内容元素
  const SKIP = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'IFRAME', 'CANVAS', 'VIDEO', 'AUDIO',
    'OBJECT', 'EMBED', 'LINK', 'META', 'INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'DATALIST',
    'SOURCE', 'TRACK', 'MAP', 'AREA', 'MATH',
  ]);
  // 块级标签：前后由调用方补空行；其余标签当透明容器拼接内联内容
  const BLOCK = new Set([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'TABLE', 'PRE', 'BLOCKQUOTE',
    'HR', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'FIGURE',
    'FIGCAPTION', 'DL', 'DT', 'DD', 'DETAILS', 'SUMMARY', 'ADDRESS', 'FIELDSET', 'FORM', 'TR',
  ]);

  const isHidden = (el) => {
    if (el.hidden) return true;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return true;
    const cs = getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  };
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return String(u || ''); } };

  // 行内文本轻转义：只处理会改变 Markdown 语义的记号，保可读性、不穷举全部可转义字符
  const escText = (raw, atLineStart, inCell) => {
    let s = String(raw).replace(/[ \t\r\n\f]+/g, ' ');
    if (!s.trim()) return '';
    s = s.replace(/\\/g, '\\\\').replace(/!(?=\[)/g, '\\!').replace(/([`*_\[\]])/g, '\\$1').replace(/</g, '\\<');
    if (inCell) s = s.replace(/\|/g, '\\|');
    if (atLineStart) {
      s = s.replace(/^([-+#>])(?=\s)/, '\\$1');
      s = s.replace(/^(\d+)(\.)(?=\s)/, '$1\\$2');
    }
    return s;
  };

  // 行内片段渲染：a/strong/em/code/img/br 有着落，其余行内标签透传子节点
  const inlineOf = (node, inCell = false) => {
    if (node.nodeType === 3) return escText(node.textContent, false, inCell);
    if (node.nodeType !== 1) return '';
    const tag = node.tagName;
    if (SKIP.has(tag) || isHidden(node)) return '';
    const inner = () => node.childNodes.length ? [...node.childNodes].map((n) => inlineOf(n, inCell)).join('') : '';
    if (tag === 'BR') return '\n';
    if (tag === 'A') {
      const href = node.getAttribute('href');
      if (!href || /^(javascript|mailto|tel):/i.test(href)) return inner(); // 空链 / 脚本链只留文字
      const label = inner().trim() || abs(href);
      return `[${label}](${abs(href)})`;
    }
    if (tag === 'IMG') {
      const src = node.getAttribute('src') || '';
      const alt = String(node.getAttribute('alt') || '');
      if (!src || /^data:/i.test(src)) return alt; // data: 图不动进 Markdown（体积失控），留 alt 文字
      return `![${escText(alt, false, inCell)}](${abs(src)})`;
    }
    if (tag === 'STRONG' || tag === 'B') return `**${inner().trim()}**`;
    if (tag === 'EM' || tag === 'I') return `*${inner().trim()}*`;
    if (tag === 'DEL' || tag === 'S') return `~~${inner().trim()}~~`;
    if (tag === 'MARK') return `**${inner().trim()}**`;
    if (tag === 'CODE') {
      const c = node.textContent.replace(/\s+/g, ' ');
      // 含反引号按 CommonMark 用空格 + 双反引号包边；转义不适用于行内码（内容原样保留）
      return /`/.test(c) ? '` ' + c.replace(/`+$/, '') + ' `' : '`' + c + '`';
    }
    return inner();
  };

  // GFM 管道表：第一行当表头（col/rowspan 不展开，各自成格）
  const tableOf = (el) => {
    const cell = (td) => [...td.childNodes].map((n) => inlineOf(n, true)).join('').replace(/\n/g, ' ').replace(/ {2,}/g, ' ').trim() || ' ';
    const rows = [...el.rows].map((tr) => [...tr.cells].map(cell));
    if (!rows.length) return '';
    const head = rows[0];
    const line = (cells) => `| ${cells.join(' | ')} |`;
    return [line(head), `| ${head.map(() => '---').join(' | ')} |`, ...rows.slice(1).map(line)].join('\n');
  };

  // 列表：marker 打在 li 首段行首，后续行与嵌套列表按 marker 宽度缩进
  const listOf = (el, depth) => {
    const ordered = el.tagName === 'OL';
    const lines = [];
    let i = 1;
    for (const li of el.children) {
      if (li.tagName !== 'LI' || isHidden(li)) continue;
      const marker = ordered ? `${i++}. ` : '- ';
      const pad = ' '.repeat(marker.length);
      const childLists = [...li.children].filter((c) => c.tagName === 'UL' || c.tagName === 'OL');
      const inline = [...li.childNodes].filter((n) => !(n.nodeType === 1 && (n.tagName === 'UL' || n.tagName === 'OL')))
        .map((n) => inlineOf(n)).join('').replace(/\s+/g, ' ').trim();
      const bodyLines = (inline ? inline.split('\n') : []);
      bodyLines.forEach((l, k) => lines.push(`${k === 0 ? marker : pad}${l}`));
      if (!bodyLines.length) lines.push(marker.trimEnd());
      for (const sub of childLists) {
        const subMd = listOf(sub, depth + 1);
        // 嵌套列表整体按父 marker 宽度缩进（首个 marker 行已带序号语义）
        lines.push(...subMd.split('\n').map((l) => pad + l));
      }
    }
    return lines.join('\n');
  };

  // 块级渲染：按标签分发；DIV 等容器递归切块（连续内联内容合成段落）
  const renderBlock = (el) => {
    const tag = el.tagName;
    if (SKIP.has(tag) || isHidden(el)) return '';
    if (/^H[1-6]$/.test(tag)) {
      const t = [...el.childNodes].map((n) => inlineOf(n)).join('').replace(/\s+/g, ' ').trim();
      return t ? `${'#'.repeat(+tag[1])} ${t}` : '';
    }
    if (tag === 'P') {
      const kids = [...el.childNodes];
      let t = '';
      kids.forEach((n, k) => {
        // 段首文本按行首转义（「- x」「# x」「1. x」开头的普通段落不被当 Markdown 记号）
        if (k === 0 && n.nodeType === 3) t += escText(n.textContent, true, false);
        else t += inlineOf(n);
      });
      t = t.replace(/ {2,}/g, ' ').trim();
      return t || '';
    }
    if (tag === 'PRE') {
      const raw = (el.querySelector('code')?.textContent ?? el.textContent).replace(/\r/g, '').replace(/\n+$/, '');
      if (!raw.trim()) return '';
      const runs = raw.match(/`+/g);
      const ticks = '`'.repeat(Math.max(3, (runs ? Math.max(...runs.map((r) => r.length)) : 0) + 1));
      return `${ticks}\n${raw}\n${ticks}`;
    }
    if (tag === 'UL' || tag === 'OL') return listOf(el, 0);
    if (tag === 'TABLE') return tableOf(el);
    if (tag === 'HR') return '---';
    if (tag === 'BLOCKQUOTE') {
      const inner = blocksOf(el).join('\n\n');
      return inner ? inner.split('\n').map((l) => `> ${l}`).join('\n') : '';
    }
    if (tag === 'DL') {
      const out = [];
      for (const n of el.children) {
        if (n.tagName === 'DT') out.push(`**${[...n.childNodes].map((c) => inlineOf(c)).join('').trim()}**`);
        if (n.tagName === 'DD') out.push([...n.childNodes].map((c) => inlineOf(c)).join('').trim());
      }
      return out.filter(Boolean).join('\n\n');
    }
    if (tag === 'DETAILS') {
      const sum = el.querySelector(':scope > summary');
      const head = sum ? [...sum.childNodes].map((n) => inlineOf(n)).join('').replace(/\s+/g, ' ').trim() : '';
      const rest = blocksOf(el).filter((c) => !(sum && c === head)).join('\n\n');
      return [head ? `**${head}**` : '', rest].filter(Boolean).join('\n\n');
    }
    // FIGURE / DIV / SECTION 等容器：递归切块后原样拼接
    return blocksOf(el).join('\n\n');
  };

  // 把 parent 的子节点切成块序列：连续的内联内容累积成一个段落
  function blocksOf(parent) {
    const chunks = [];
    let buf = '';
    const flush = () => {
      const t = buf.replace(/ {2,}/g, ' ').replace(/\n{2,}/g, '\n').trim();
      if (t) chunks.push(t);
      buf = '';
    };
    for (const n of parent.childNodes) {
      if (n.nodeType === 3) { buf += escText(n.textContent, !buf.trim(), false); continue; }
      if (n.nodeType !== 1) continue;
      if (BLOCK.has(n.tagName) || n.tagName === 'TABLE') {
        flush();
        const rendered = renderBlock(n);
        if (rendered) chunks.push(rendered);
      } else {
        buf += inlineOf(n);
      }
    }
    flush();
    return chunks;
  }

  const body = document.body;
  if (!body) return { title: document.title || '', url: location.href, md: '' };
  const title = String(document.title || '').trim();
  const chunks = blocksOf(body);
  const md = [`# ${title || '（无标题）'}`, `> 来源：${location.href}`, ...chunks].filter(Boolean).join('\n\n');
  return { title, url: location.href, md };
}
