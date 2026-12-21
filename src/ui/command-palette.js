// ⌘K 命令面板（第二十八轮）：Ctrl+K / Cmd+K 一次呼出，输入即过滤，回车执行。
// 匹配 / 排序 / 循环取档 / 分节是纯函数，本模块零 import、零顶层 DOM 依赖，Node 可直接
// import 单测；DOM 控制器 createCommandPalette 由 chat-ui.js 接线（动作注册表与既有
// handler 都在那边，这里不新建业务逻辑）。
// 红线：面板是覆盖层——呼出 / 过滤 / 关闭不重画消息区（流式期间重画会清审批卡，r6 教训）；
// 执行动作一律先关面板再 run()。权限档选到「自动放行」也一样：面板先关，既有 change
// 处理器自己弹确认框，不绕过确认。
// 图标经 deps.icon(名字) 工厂注入（chat-ui 传 shell.js 的 I(ICONS[name])），面板自身不碰
// shell / chrome API。

// 会话条目上限（无输入列最近 10 条，同 renderConvList 口径的上限）
export const RECENT_LIMIT = 10;

// 会话最后活跃时间：最后一条消息时间，回退会话创建时间（与 chat-ui 的 lastActive 同口径）
export function lastActiveOf(conv) {
  return conv?.items?.[conv.items.length - 1]?.createdAt ?? conv?.createdAt ?? 0;
}

// 统一匹配口径（同 renderConvList 的 title.toLowerCase().includes）：空查询全过
export function matchesQuery(label, q) {
  const needle = String(q ?? '').trim().toLowerCase();
  if (!needle) return true;
  return String(label ?? '').toLowerCase().includes(needle);
}

// 动作过滤：label 子串匹配，保持注册表顺序
export function pickActions(actions, q) {
  return (actions ?? []).filter((a) => matchesQuery(a?.label, q));
}

// 会话过滤：title 子串匹配 + 最后活跃时间从新到旧 + 上限（同 renderConvList 排序口径）
export function pickConvs(convs, q, { limit = RECENT_LIMIT } = {}) {
  return (convs ?? [])
    .filter((c) => matchesQuery(c?.title, q))
    .sort((a, b) => lastActiveOf(b) - lastActiveOf(a))
    .slice(0, limit);
}

// 下拉循环下一档：当前值不在列表里（含空）落到第一档，结果稳定
export function nextOptionValue(values, current) {
  const i = values.indexOf(current);
  return values[(i + 1) % values.length];
}

// 分节结果：动作为一节、会话为一节（动作在前）。无输入时会话节叫「最近会话」并套
// RECENT_LIMIT；有输入叫「会话」。当前会话 badge「当前」（仍可执行：重进无副作用）。
// 动作项原样带 run（注册表闭包）；会话项带 convId，run 由控制器接线。
export function buildSections({ actions = [], convs = [], q = '', convLimit = RECENT_LIMIT, currentId = '' } = {}) {
  const query = String(q ?? '');
  const acts = pickActions(actions, query).map((a) => ({ ...a, type: 'action', badge: '动作' }));
  const current = currentId ?? '';
  const cvs = pickConvs(convs, query, { limit: convLimit }).map((c) => ({
    label: c.title ?? '',
    type: 'conv',
    convId: c.id,
    badge: c.id === current ? '当前' : '会话',
    current: c.id === current,
  }));
  const sections = [];
  if (acts.length) sections.push({ title: '动作', items: acts });
  if (cvs.length) sections.push({ title: query.trim() ? '会话' : '最近会话', items: cvs });
  return { sections, flat: [...acts, ...cvs] };
}

// DOM 控制器。deps 全是注入的函数，本函数在 Node 里调用也不会碰 DOM（DOM 到首次 open 才建）：
//   getActions(): 注册表 [{label, icon?, run}]（chat-ui 维护，全路由既有 handler）
//   getConvs():   内存会话列表（chat-ui 的 conversations）
//   currentId():  当前会话 id
//   isBlocked():  true 时 Ctrl+K 不呼出（bypass 确认层开着，互斥）
//   switchConv(id): 既有切换会话语义（chat-ui 接线，流式占用守卫在那边）
//   icon(name):   图标元素工厂（shell.js 的 I(ICONS[name], 16)）
//   onFocusComposer(): 关闭后焦点回 composer
export function createCommandPalette({
  getActions,
  getConvs,
  currentId,
  isBlocked,
  switchConv,
  icon,
  onFocusComposer,
} = {}) {
  let mask = null;
  let input = null;
  let listEl = null;
  let built = false;
  let items = []; // 扁平结果（会话项已接上 run），键盘高亮的索引落在这上面
  let sel = 0;

  function ensureBuilt() {
    if (built) return;
    built = true;

    mask = document.createElement('div');
    mask.className = 'om-cmdk-mask';
    mask.hidden = true;

    const panel = document.createElement('div');
    panel.className = 'om-cmdk-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', '命令面板');

    input = document.createElement('input');
    input.className = 'om-cmdk-input';
    input.type = 'text';
    input.placeholder = '搜索命令或对话';
    input.setAttribute('aria-label', '搜索命令或对话');

    listEl = document.createElement('div');
    listEl.className = 'om-cmdk-list';
    listEl.setAttribute('role', 'listbox');
    listEl.setAttribute('aria-label', '命令与对话');

    const hint = document.createElement('div');
    hint.className = 'om-cmdk-hint';
    hint.textContent = '↑↓ 选择 · Enter 执行 · Esc 关闭';

    panel.append(input, listEl, hint);
    mask.appendChild(panel);
    // 点遮罩空白 = 关闭（与自动放行确认框同一 mousedown 判 target 模式）
    mask.addEventListener('mousedown', (e) => {
      if (e.target === mask) close();
    });

    // 面板输入框：键不出面板（stopPropagation），Esc / Ctrl+K / 方向键 / Enter 自己消费
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        close();
        return; // 面板开着再按同键 = 关（toggle）
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        move(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        move(-1);
      } else if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        exec();
      }
    });
    input.addEventListener('input', () => render());

    // 焦点不在面板输入框时的兜底（Esc 分层：面板开着吞掉 Esc，关闭后不拦，
    // bypass 确认层的既有 Esc 处理照常工作——两层互斥不会同时开）。
    // 注意这里不接 Ctrl+K：呼出 toggle 的唯一出口是 chat-ui 的 document 级钩子——
    // 同一个 keydown 事件里两处都 toggle 会一开一关互相抵消（输入框内的 Ctrl+K 由
    // 上面的 input 监听 stopPropagation 后自己处理，不经过这条）
    document.addEventListener('keydown', (e) => {
      if (mask.hidden) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        move(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        move(-1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        exec();
      }
    });

    document.body.appendChild(mask);
  }

  // 重算结果并重画列表（只动面板自己的 DOM，不碰消息区）。过滤后高亮回到第一项
  function render() {
    const { sections, flat } = buildSections({
      actions: getActions?.() ?? [],
      convs: getConvs?.() ?? [],
      q: input.value,
      currentId: currentId?.() ?? '',
    });
    items = flat.map((it) => (it.type === 'conv' ? { ...it, run: () => switchConv?.(it.convId) } : it));
    sel = 0;
    listEl.innerHTML = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'om-cmdk-empty';
      empty.textContent = '没有匹配的命令或对话';
      listEl.appendChild(empty);
      return;
    }
    for (const sec of sections) {
      const head = document.createElement('div');
      head.className = 'om-cmdk-sec';
      head.textContent = sec.title;
      listEl.appendChild(head);
      for (const it of sec.items) listEl.appendChild(itemEl(it));
    }
    paint();
  }

  function itemEl(it) {
    const el = document.createElement('div');
    el.className = 'om-cmdk-item';
    el.setAttribute('role', 'option');
    el.setAttribute('aria-selected', 'false');
    if (it.icon) {
      const box = document.createElement('span');
      box.className = 'om-cmdk-item-icon';
      const svg = icon?.(it.icon);
      if (svg) box.appendChild(svg);
      box.setAttribute('aria-hidden', 'true');
      el.appendChild(box);
    }
    const label = document.createElement('span');
    label.className = 'om-cmdk-item-label';
    label.textContent = it.label ?? '';
    label.title = it.label ?? '';
    const badge = document.createElement('span');
    badge.className = 'om-cmdk-item-badge';
    badge.textContent = it.badge ?? '';
    el.append(label, badge);
    el.addEventListener('click', () => runItem(it));
    return el;
  }

  // 高亮只随键盘走（悬停只给 CSS 底色），点击任意项等效执行
  function paint() {
    const nodes = listEl.querySelectorAll('.om-cmdk-item');
    nodes.forEach((n, i) => {
      const on = i === sel;
      n.classList.toggle('om-selected', on);
      n.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) n.scrollIntoView({ block: 'nearest' });
    });
  }

  function move(d) {
    if (!items.length) return;
    sel = (sel + d + items.length) % items.length; // 循环移动
    paint();
  }

  function runItem(it) {
    close(); // 先关面板再执行（焦点回 composer，动作自己再决定抢不抢焦点）
    it.run?.();
  }

  function exec() {
    const it = items[sel];
    if (it) runItem(it);
  }

  function open() {
    if (isBlocked?.()) return; // 互斥兜底：bypass 确认层开着不呼出
    ensureBuilt();
    input.value = '';
    render();
    mask.hidden = false;
    input.focus();
  }

  function close() {
    if (!mask || mask.hidden) return;
    mask.hidden = true;
    input.value = '';
    onFocusComposer?.();
  }

  function toggle() {
    if (!mask || mask.hidden) open();
    else close();
  }

  return { open, close, toggle, isOpen: () => !!mask && !mask.hidden };
}
