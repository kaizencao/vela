// LLM 任务模式的审批卡片（聊天卡 / 侧边栏 / 独立聊天页共用，chat-ui.js 负责挂到步骤区）。
//
// 红线卡：AI 要做的操作踩了红线——在敏感页面上点击、点击目标写着危险操作、要打开的地址是本机 /
// 内网。任何权限档位都停下来问，卡上只有「允许一次」和「拒绝」，没有「本对话不再询问」。
// 文字全部由权限闸门给好（src/perm/runtime.js 的 card），这里只管摆出来；一律 textContent 赋值，防注入。

import { ICONS, I } from './shell.js';

// 纯文本详情（点击类工具的目标元素描述）：逐行 div 渲染（textContent 赋值，防注入），
// 不做 diff 着色——页面元素文本什么字符都可能带，「+ 关注」会被误染成新增行
export function plainDetailEl(text) {
  const pre = document.createElement('pre');
  pre.className = 'om-diff';
  for (const line of String(text).split('\n')) {
    const row = document.createElement('div');
    row.textContent = line || ' ';
    pre.appendChild(row);
  }
  return pre;
}

/**
 * 红线卡。
 * @param {{ title: string, site?: string, reason: string }} card 标题、网站一行、原因一行
 * @param {{ signal?: AbortSignal }} [o] 停止本轮（signal 触发）按拒绝收场
 * @returns {{ el: HTMLElement, result: Promise<boolean>, setTarget(text: string) }}
 *   result 用户点「允许一次」落定 true，「拒绝」或停止落定 false；落定后卡片自己从页面上移除。
 *   setTarget 填「目标」一栏——目标元素可能要异步读页面，读到后再填
 */
export function redlineCardEl(card, { signal } = {}) {
  const el = document.createElement('div');
  el.className = 'om-perm om-llm-perm om-perm-redline'; // 带 om-llm-perm：步骤区里认审批卡的选择器照常认得
  el.setAttribute('role', 'alert');

  const head = document.createElement('div');
  head.className = 'om-perm-redline-head';
  const warn = document.createElement('span');
  warn.className = 'om-perm-warn';
  warn.setAttribute('aria-hidden', 'true');
  // 二十五轮：字符「⚠」换 Lucide triangle-alert（视觉统一 + warn 令牌着色）；aria-hidden 保持
  warn.appendChild(I(ICONS['triangle-alert'], 16));
  const title = document.createElement('div');
  title.className = 'om-perm-title';
  title.textContent = `请求执行：${card.title}`;
  head.append(warn, title);

  const site = document.createElement('div');
  site.className = 'om-perm-site';
  site.textContent = card.site || '';
  site.hidden = !card.site;

  const target = document.createElement('div');
  target.className = 'om-perm-target';
  target.hidden = true;

  const reason = document.createElement('div');
  reason.className = 'om-perm-reason';
  reason.textContent = card.reason;

  const actions = document.createElement('div');
  actions.className = 'om-perm-actions';
  const allow = document.createElement('button');
  allow.className = 'om-perm-allow';
  allow.textContent = '允许一次';
  const deny = document.createElement('button');
  deny.className = 'om-perm-deny';
  deny.textContent = '拒绝';
  actions.append(allow, deny);
  el.append(head, site, target, reason, actions);

  let settle = null;
  const result = new Promise((resolve) => { settle = resolve; });
  const done = (ok) => {
    signal?.removeEventListener('abort', onAbort);
    allow.disabled = true;
    deny.disabled = true;
    el.remove();
    settle(ok);
  };
  const onAbort = () => done(false);
  allow.addEventListener('click', () => done(true));
  deny.addEventListener('click', () => done(false));
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();

  // 「目标」一栏：第一行是「目标：<元素>」。审批详情里目标元素那一行（目标元素：… / 首个点击目标：… /
  // 第 N 项的点击目标：… / 「下一页」控件：…）提到最前、去掉它自己的标签，其余各行（链接指向、
  // 等待信号、匹配数量 …）原样跟在后面。命中在第几项、哪个控件上由审批详情决定——它把那一行放在
  // 其余预览行的前面
  const TARGET_LINE = /^(目标元素|首个点击目标|第 \d+ 项的点击目标|「下一页」控件)：/;
  const setTarget = (text) => {
    const lines = String(text || '').split('\n').filter((l) => l.trim());
    if (!lines.length) return;
    const at = lines.findIndex((l) => TARGET_LINE.test(l));
    // 目标那一行不在最前（批量点击采集的卡：配方要点排在预览前面）才挪；紧跟它的「链接指向：」
    // 一行跟着一起挪——红线是因为这个地址弹的，地址要紧挨着目标
    if (at > 0) lines.unshift(...lines.splice(at, /^链接指向：/.test(lines[at + 1] || '') ? 2 : 1));
    const first = lines[0].replace(TARGET_LINE, '');
    target.replaceChildren();
    [first, ...lines.slice(1)].forEach((line, i) => {
      const row = document.createElement('div');
      row.className = 'om-perm-target-line';
      if (i === 0) {
        const cap = document.createElement('span');
        cap.className = 'om-perm-cap';
        cap.textContent = '目标：';
        row.append(cap, document.createTextNode(line));
      } else {
        row.textContent = line;
      }
      target.appendChild(row);
    });
    target.hidden = false;
  };

  return { el, result, setTarget };
}
