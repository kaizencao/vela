// 设置页「权限与网站」面板：网站规则的查看与管理（第四轮）。
// 只经 src/perm/site-rules.js 存取规则，本文件不碰 chrome.storage；DOM 一律 textContent / value 赋值。
// 挂载失败不影响设置页其余部分（options.js 用 .catch 兜住 mountSiteRulesPanel 的失败）。
//
// 纯函数（parseSiteInput / formatLastUsed / visibleRules）单独导出，Node 单测直接调——
// 「现在」由参数传入，断言不随系统时钟漂移。
import { siteKey } from '../perm/decide.js';
import {
  SITE_RULES_LIMIT,
  loadSiteRules,
  setSiteRule,
  removeSiteRule,
  clearSiteRules,
  onSiteRulesChanged,
} from '../perm/site-rules.js';

const IO_ERROR = '网站规则读写失败，请刷新页面重试。';
const INVALID_ERROR = '请输入网址或主机名，例如 docs.example.com';
const FULL_ERROR = `网站规则已满（${SITE_RULES_LIMIT} 条），先删掉几条再添加。`;
const HL_MS = 2000; // 新加 / 定位的那一行高亮约 2 秒

/**
 * 添加框的输入 → 网站名：接受完整网址或主机名，按 siteKey 归一（去 www.、去端口、小写）。
 * 认不出的（javascript:、路径、空串）返回 ''，调用方据此提示。
 * @param {string} text
 * @returns {string}
 */
export function parseSiteInput(text) {
  return siteKey(String(text ?? '').trim());
}

// 本地时区的「天序数」：跨月 / 跨年 / 夏令时都不差一天
const dayNo = (t) => Math.floor((t - new Date(t).getTimezoneOffset() * 60 * 1000) / 86400000);

/**
 * 「最近使用」一列的显示文字。now 由调用方传（单测固定时钟）。
 * @param {number|undefined} ts 存储里的 lastUsedAt；没有 / 不是数字是「从来没有」
 * @param {number} now 当前时刻
 * @returns {string} 今天 HH:mm / 昨天 HH:mm / N 天前（7 天以内）/ YYYY-MM-DD（更早）/ —
 */
export function formatLastUsed(ts, now) {
  if (!Number.isFinite(ts) || ts <= 0 || !Number.isFinite(now)) return '—';
  const hm = (t) => {
    const d = new Date(t);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const ymd = (t) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const days = dayNo(now) - dayNo(ts);
  if (days === 0) return `今天 ${hm(ts)}`;
  if (days === 1) return `昨天 ${hm(ts)}`;
  if (days >= 2 && days <= 7) return `${days} 天前`; // 「7 天以内」含第 7 天
  return ymd(ts);
}

/**
 * 显示用的规则清单：先按搜索词过滤（包含匹配、不分大小写），再按 updatedAt 从新到旧排。
 * @param {Object<string, { mode: string, updatedAt: number, lastUsedAt?: number }>} rules
 * @param {string} query 搜索词，空串不过滤
 * @returns {Array<{ site: string, mode: string, updatedAt: number, lastUsedAt?: number }>}
 */
export function visibleRules(rules, query) {
  const q = String(query ?? '').trim().toLowerCase();
  const all = Object.entries(rules || {}).map(([site, rule]) => ({ site, ...(rule || {}) }));
  const hit = q ? all.filter((r) => r.site.toLowerCase().includes(q)) : all;
  hit.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return hit;
}

/**
 * 把面板挂进容器（设置页 #om-site-card）。先建骨架再读首份数据，读完处理 #site= 定位。
 * @param {HTMLElement} root
 */
export async function mountSiteRulesPanel(root) {
  if (!root || typeof root.appendChild !== 'function') throw new Error('site-rules-panel：缺少挂载点');

  // ---- 骨架 ----
  const table = document.createElement('table');
  table.className = 'om-site-table';
  const thead = document.createElement('thead');
  const headTr = document.createElement('tr');
  for (const label of ['网址', '规则', '最近使用', '删除']) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = label;
    headTr.appendChild(th);
  }
  thead.appendChild(headTr);
  const tbody = document.createElement('tbody');
  table.append(thead, tbody);

  const toolbar = document.createElement('div');
  toolbar.className = 'om-site-toolbar';
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'om-site-search';
  search.placeholder = '搜索网址……';
  search.setAttribute('aria-label', '搜索网址');
  const countEl = document.createElement('span');
  countEl.className = 'om-site-count';
  const addInput = document.createElement('input');
  addInput.type = 'text';
  addInput.className = 'om-site-add';
  addInput.placeholder = '添加网站：网址或主机名';
  addInput.setAttribute('aria-label', '添加网站');
  const addMode = document.createElement('select');
  addMode.className = 'om-site-add-mode';
  addMode.setAttribute('aria-label', '新网站的规则');
  for (const [v, label] of [['allow', '总是允许'], ['block', '禁止']]) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = label;
    addMode.appendChild(opt);
  }
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'om-site-add-btn';
  addBtn.textContent = '添加网站';
  toolbar.append(search, countEl, addInput, addMode, addBtn);

  const errorEl = document.createElement('p');
  errorEl.className = 'om-site-error';
  errorEl.hidden = true;

  const defaultLine = document.createElement('p');
  defaultLine.className = 'hint';
  defaultLine.textContent = '默认：只读操作直接做；有副作用的操作每次询问；付款、登录、删除类操作永远询问。';

  const clearRow = document.createElement('div');
  clearRow.className = 'om-site-clear-row';
  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'om-site-clear secondary';
  clearBtn.textContent = '清空全部规则';
  const confirmRow = document.createElement('span');
  confirmRow.className = 'om-site-confirm';
  confirmRow.hidden = true;
  const confirmText = document.createElement('span');
  confirmText.className = 'om-site-confirm-text';
  confirmText.textContent = '确定清空全部网站规则？清空以后每个网站都回到每次询问。';
  const confirmYes = document.createElement('button');
  confirmYes.type = 'button';
  confirmYes.className = 'om-site-clear-yes danger';
  confirmYes.textContent = '确认清空';
  const confirmNo = document.createElement('button');
  confirmNo.type = 'button';
  confirmNo.className = 'om-site-clear-no secondary';
  confirmNo.textContent = '取消';
  confirmRow.append(confirmText, confirmYes, confirmNo);
  clearRow.append(clearBtn, confirmRow);

  const hint1 = document.createElement('p');
  hint1.className = 'hint';
  hint1.textContent = '网站规则改动后立即生效，不需要点「保存全部」。网站按主机名算：docs.example.com 和 www.docs.example.com 是同一个网站，shop.example.com 是另一个。';
  const hint2 = document.createElement('p');
  hint2.className = 'hint';
  hint2.textContent = '网站规则现在只管「LLM 任务」引擎；用 Agent 引擎（Claude Code、Codex）聊天时还不按网站规则拦。';

  root.append(table, toolbar, errorEl, defaultLine, clearRow, hint1, hint2);

  // ---- 状态 ----
  let rules = {};
  let loaded = false;
  let query = '';
  let hlTimer = 0;
  let lastSnapshot = ''; // 上次画出来的数据快照：没变就不重画（保住进行中的 2 秒高亮，免双重回声重画）

  const showError = (msg) => {
    errorEl.textContent = msg;
    errorEl.hidden = false;
  };
  const clearError = () => {
    errorEl.hidden = true;
    errorEl.textContent = '';
  };

  function draw() {
    const snap = JSON.stringify({ rules, query });
    if (snap === lastSnapshot) return;
    lastSnapshot = snap;
    const total = Object.keys(rules).length;
    countEl.textContent = `已用 ${total} / ${SITE_RULES_LIMIT}`;
    const list = visibleRules(rules, query);
    tbody.textContent = '';
    if (!total || !list.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 4;
      td.className = 'om-site-empty';
      td.textContent = !total ? '还没有网站规则。' : '没有匹配的网站。';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    for (const r of list) tbody.appendChild(rowEl(r));
  }

  function rowEl(r) {
    const tr = document.createElement('tr');
    tr.dataset.site = r.site;
    const cSite = document.createElement('td');
    cSite.textContent = r.site;
    const cMode = document.createElement('td');
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', `修改 ${r.site} 的规则`);
    for (const [v, label] of [['allow', '总是允许'], ['', '每次询问'], ['block', '禁止']]) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = label;
      sel.appendChild(opt);
    }
    sel.value = r.mode === 'block' ? 'block' : 'allow';
    sel.addEventListener('change', () => onModeChange(r.site, sel));
    cMode.appendChild(sel);
    const cUsed = document.createElement('td');
    cUsed.textContent = formatLastUsed(r.lastUsedAt, Date.now());
    cUsed.className = 'om-site-used';
    const cDel = document.createElement('td');
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'om-site-del';
    del.title = '删除这条规则';
    del.setAttribute('aria-label', '删除这条规则');
    del.textContent = '✕';
    del.addEventListener('click', () => onDelete(r.site));
    cDel.appendChild(del);
    tr.append(cSite, cMode, cUsed, cDel);
    return tr;
  }

  async function reload() {
    rules = await loadSiteRules();
    loaded = true;
    draw();
  }

  // 重读 + 重画；失败只提示，不动现有画面（下一条操作还会再试）
  async function reloadQuiet() {
    try {
      await reload();
    } catch {
      showError(IO_ERROR);
    }
  }

  function highlight(site) {
    const row = [...tbody.querySelectorAll('tr')].find((tr) => tr.dataset.site === site);
    if (!row) return;
    row.classList.add('om-site-hl');
    clearTimeout(hlTimer);
    hlTimer = setTimeout(() => row.classList.remove('om-site-hl'), HL_MS);
  }

  async function addSite() {
    clearError();
    const site = parseSiteInput(addInput.value);
    if (!site) {
      showError(INVALID_ERROR);
      return;
    }
    let res;
    try {
      res = await setSiteRule(site, addMode.value === 'block' ? 'block' : 'allow');
    } catch {
      showError(IO_ERROR);
      return;
    }
    if (!res || res.ok !== true) {
      showError(res && res.error === 'full' ? FULL_ERROR : INVALID_ERROR);
      return;
    }
    addInput.value = '';
    await reloadQuiet();
    highlight(site);
  }

  async function onModeChange(site, sel) {
    clearError();
    try {
      if (sel.value === '') await removeSiteRule(site);
      else {
        const res = await setSiteRule(site, sel.value);
        if (!res || res.ok !== true) throw new Error('save failed');
      }
    } catch {
      // 没改成：把下拉拨回存着的值（数据没变，重画会被快照跳过，只能就地拨）
      sel.value = rules[site] && rules[site].mode === 'block' ? 'block' : 'allow';
      showError(IO_ERROR);
      return;
    }
    await reloadQuiet();
  }

  async function onDelete(site) {
    clearError();
    try {
      const res = await removeSiteRule(site);
      if (!res || res.ok !== true) throw new Error('remove failed');
    } catch {
      showError(IO_ERROR);
      return;
    }
    await reloadQuiet();
  }

  async function clearAll() {
    clearError();
    try {
      const res = await clearSiteRules();
      if (!res || res.ok !== true) throw new Error('clear failed');
    } catch {
      showError(IO_ERROR);
      return;
    }
    confirmRow.hidden = true;
    clearBtn.disabled = false;
    await reloadQuiet();
  }

  // #site=<网站> 定位：有规则滚到那一行并高亮；没有滚到添加行、把网站填进输入框并聚焦。
  // 空 / 认不出的不做任何事。设置页现在没有别的 hash 用途，直接认这个格式
  function handleHash() {
    if (!loaded) return;
    const raw = String(location.hash || '');
    let h = raw;
    try { h = decodeURIComponent(raw); } catch { /* 编码不完整就按原文匹配 */ }
    const m = /^#site=(.+)$/i.exec(h);
    if (!m) return;
    const site = parseSiteInput(m[1]);
    if (!site) return;
    if (rules[site]) {
      const row = [...tbody.querySelectorAll('tr')].find((tr) => tr.dataset.site === site);
      if (row) {
        row.scrollIntoView({ block: 'center' });
        highlight(site);
      }
    } else {
      toolbar.scrollIntoView({ block: 'center' });
      addInput.value = site;
      addInput.focus();
    }
  }

  // ---- 事件 ----
  search.addEventListener('input', () => {
    query = search.value;
    draw();
  });
  addBtn.addEventListener('click', () => addSite());
  addInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addSite();
    }
  });
  clearBtn.addEventListener('click', () => {
    clearError();
    confirmRow.hidden = false;
    clearBtn.disabled = true;
  });
  confirmNo.addEventListener('click', () => {
    confirmRow.hidden = true;
    clearBtn.disabled = false;
  });
  confirmYes.addEventListener('click', () => clearAll());
  window.addEventListener('hashchange', handleHash);
  // 别的界面改了规则（聊天窗里点「撤销 / 解除禁止」）：重读。自己改的回声经快照比对不重画
  onSiteRulesChanged(() => {
    reloadQuiet();
  });

  // ---- 首读 + 定位 ----
  try {
    await reload();
  } catch {
    showError(IO_ERROR);
    return;
  }
  handleHash();
}
