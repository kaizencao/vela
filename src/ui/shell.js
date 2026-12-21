// DOM 骨架：createElement 组装 侧边栏 + 主区 + composer + toast。
// 取代旧版 body.innerHTML 一把梭；id（om-topbar/om-messages/om-composer/om-input/om-send…）
// 与流式渲染类名（om-msg/om-body/om-error）保持不变，E2E 与 smoke-test 兼容。

import { LOGO_SVG } from './brand.js';
import { BYPASS_BANNER_TEXT, BYPASS_CONFIRM_TITLE } from '../perm/perm-mode.js';
import { OCCUPANCY_BANNER_TEXT } from '../storage/occupancy.js';
import {
  UNSAVED_BANNER_TEXT, UNSAVED_EXPORT_LABEL, UNSAVED_SETTINGS_LABEL,
  CAPACITY_FULL_HINT_TEXT, capacityHintText,
} from '../storage/capacity.js';

// 二十五轮起导出给 perm-card.js 等子模块复用（此前仅模块内使用）
export const I = (inner, size = 20) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = inner;
  return svg;
};

// 线性图标：路径数据取自 Lucide（lucide-static v0.468.0，ISC license，https://lucide.dev），
// 24 视口 / stroke-width 2 / 圆头圆角与 I() 的默认属性一致，inner path 原样放进来。
// 键名沿用旧名（trash/regen/gear/doc/close/book/edit/bash/send…），值换成对应 Lucide 图标：
// trash-2 / rotate-ccw / settings / file-text / x / book-open / pencil / terminal / send-horizontal。
// 尺寸纪律：按钮图标 20、行内小图标 16（logo 22 是品牌例外）。
export const ICONS = {
  menu: '<path d="M4 12h16"/><path d="M4 6h16"/><path d="M4 18h16"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
  regen: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
  gear: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
  send: '<path d="M3.714 3.048a.498.498 0 0 0-.683.627l2.843 7.627a2 2 0 0 1 0 1.396l-2.842 7.627a.498.498 0 0 0 .682.627l18-8.5a.5.5 0 0 0 0-.904z"/><path d="M6 12h16"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  doc: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  // 船帆 logo：路径定义在 brand.js（扩展图标生成器同源）
  logo: LOGO_SVG,
  paperclip: '<path d="M13.234 20.252 21 12.3"/><path d="m16 6-8.414 8.586a2 2 0 0 0 0 2.828 2 2 0 0 0 2.828 0l8.414-8.586a4 4 0 0 0 0-5.656 4 4 0 0 0-5.656 0l-8.415 8.585a6 6 0 1 0 8.486 8.486"/>',
  book: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  edit: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  // 唯一填充例外：lucide square 的几何（rx=2）配实心圆角方块，停止按钮在细线图标里更醒目
  stop: '<rect width="18" height="18" x="3" y="3" rx="2" fill="currentColor" stroke="none"/>',
  bash: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  arrowDown: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
  arrowUp: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  // 二十五轮增补：triangle-alert（红线卡警示，lucide triangle-alert）与 message（会话列表 LLM 会话，lucide message-square）
  'triangle-alert': '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 20h16a2 2 0 0 0 1.73-2Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  // 二十九轮增补：quote（「引用选中文字」入口按钮，lucide quote）
  quote: '<path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/><path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/>',
  // 三十轮增补：camera（「截图提问」入口按钮，lucide camera）
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  // 三十一轮增补：gallery-vertical-end（「整页长图」入口按钮，lucide gallery-vertical-end）
  galleryVerticalEnd: '<path d="M3 4h18"/><path d="M3 8h18"/><rect x="3" y="12" width="18" height="8" rx="1"/>',
};

function el(tag, cls, children = []) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  for (const c of children) if (c) node.appendChild(c);
  return node;
}

function iconBtn(id, icon, title) {
  const b = el('button', 'om-icon-btn');
  b.id = id;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.appendChild(I(ICONS[icon]));
  return b;
}

export function buildShell({ variant = 'panel' }) {
  document.body.className = `om-app om-app--${variant}`;
  document.body.innerHTML = '';

  // ---- 侧边栏 ----
  const logo = el('a', 'om-logo', [
    I(ICONS.logo, 22),
    el('span', '', [document.createTextNode('Vela')]),
  ]);
  logo.href = '#';

  const newBtn = el('button', 'om-new-chat', [I(ICONS.plus, 20), el('span', '', [document.createTextNode('新对话')])]);
  newBtn.id = 'om-new';

  const filter = el('input', 'om-conv-filter');
  filter.id = 'om-conv-filter';
  filter.placeholder = '搜索对话';
  filter.type = 'search';

  const convList = el('nav', 'om-conv-list');
  convList.id = 'om-conv-list';

  const settingsBtn = el('button', 'om-side-settings', [I(ICONS.gear, 20), el('span', '', [document.createTextNode('设置')])]);
  settingsBtn.id = 'om-settings';

  const sidebar = el('aside', 'om-sidebar', [
    el('div', 'om-side-head', [logo, newBtn]),
    el('div', 'om-side-search', [I(ICONS.search, 16), filter]),
    convList,
    el('div', 'om-side-foot', [settingsBtn]),
  ]);
  sidebar.id = 'om-sidebar';

  const scrim = el('div', 'om-scrim');
  scrim.id = 'om-scrim';

  // ---- 主区 ----
  // 引擎（会话级）：Agent / LLM 问答 / LLM 任务；切换时空会话原地换，有消息则新建对话
  const engine = el('select', 'om-engine-select');
  engine.id = 'om-engine';
  engine.title = '聊天引擎：Agent 走本机 bridge；LLM 直连设置页的供应商（任务模式可调用浏览器工具）';
  engine.innerHTML = '<option value="agent">Agent</option>'
    + '<option value="llm">LLM 问答</option>'
    + '<option value="llm-tools">LLM 任务</option>';

  const model = el('select', 'om-model-select');
  model.id = 'om-model';
  model.title = '选择模型';

  const agentSelect = el('select', 'om-agent-select');
  agentSelect.id = 'om-agent';
  agentSelect.title = '选择 agent';
  agentSelect.style.display = 'none';

  const menuBtn = iconBtn('om-menu', 'menu', '会话列表');
  // 页面动作入口在页面浮窗与右键菜单；顶栏只留模型/agent 选择、设置、会话操作（默认 Agent，不放引擎切换）
  const topSettingsBtn = iconBtn('om-topbar-settings', 'gear', '设置供应商与翻译选项');
  const exportBtn = iconBtn('om-export', 'download', '导出会话为 Markdown');
  const regenBtn = iconBtn('om-regen', 'regen', '重新生成最后回复');
  const delBtn = iconBtn('om-del', 'trash', '删除当前对话');

  const topbar = el('header', 'om-topbar', [
    menuBtn,
    engine,
    model,
    agentSelect,
    el('div', 'om-top-spacer'),
    topSettingsBtn,
    exportBtn,
    regenBtn,
    delBtn,
  ]);
  topbar.id = 'om-topbar';

  const messages = el('div', 'om-messages');
  messages.id = 'om-messages';
  const column = el('div', 'om-msg-column');
  messages.appendChild(column);

  const input = el('textarea', 'om-input');
  input.id = 'om-input';
  input.rows = 1;
  input.placeholder = '输入消息';

  // 附件（回形针）与知识库（书）入口在 composer 左侧；待发附件 chips 在输入框上方
  const attachBtn = iconBtn('om-attach', 'paperclip', '附件（文件/图片/音视频）');
  const kbBtn = iconBtn('om-kb', 'book', '知识库（本对话）');
  // 引用选中文字（二十九轮）：点击时一次性读当前页选区（不监听 selectionchange），
  // 读到就挂成输入框上方的引用 chip，随下一条消息以引用块发送
  const selRefBtn = iconBtn('om-selref', 'quote', '引用选中文字提问');
  // 截图提问（三十轮）：截当前可视区 → 压缩 → 挂成附件 chip，随下一条消息发送
  const shotBtn = iconBtn('om-shot-btn', 'camera', '截图提问');
  const fpBtn = iconBtn('om-fp-btn', 'galleryVerticalEnd', '整页长图');
  const attachRow = el('div', 'om-attach-row');

  const send = el('button', 'om-send', [I(ICONS.send, 16), el('span', 'om-send-text', [document.createTextNode('发送')])]);
  send.id = 'om-send';

  // agent 轮运行中显示：停止当前轮。发送按钮保持「发送」——消息进队列，结束后自动发出
  const stopBtn = el('button', 'om-stop', [I(ICONS.stop, 16), el('span', '', [document.createTextNode('停止')])]);
  stopBtn.id = 'om-stop';
  stopBtn.title = '停止当前 agent 轮';
  stopBtn.hidden = true;

  // 会话级权限模式 + agent 模型：放输入框下方工具行（agent 会话才显示），切完下一轮生效
  const permSelect = el('select', 'om-perm-select');
  permSelect.id = 'om-perm';
  permSelect.title = '权限模式：agent 工具调用的审批策略，下一轮生效';
  permSelect.style.display = 'none';
  permSelect.innerHTML = '<option value="default">每步审批</option>'
    + '<option value="acceptEdits">自动接受编辑</option>'
    + '<option value="bypassPermissions">自动放行</option>';

  const agentModel = el('select', 'om-perm-select');
  agentModel.id = 'om-agent-model-sel';
  agentModel.title = 'agent 模型：默认模型用设置页配置，会话级覆盖下一轮生效';
  agentModel.style.display = 'none';

  // ---- 容量提示（第十九轮，TRD §4.6）：输入框上方一条可关闭的提示。用量 ≥80% 时出现
  // （× 只关本次页面会话，不落盘）；写满（有未保存会话）时强制显示并换成写满文案。
  // 默认文案按整数百分比即时生成（要含「存储」与百分比数字） ----
  const capacityHint = el('div', 'om-cap-hint', [
    el('span', 'om-cap-hint-text', [document.createTextNode(capacityHintText(80))]),
    (() => {
      const b = el('button', 'om-cap-hint-close', [I(ICONS.close, 16)]);
      b.type = 'button';
      b.title = '本次不再提示';
      return b;
    })(),
  ]);
  capacityHint.id = 'om-cap-hint';
  capacityHint.hidden = true;

  const composer = el('footer', 'om-composer', [
    capacityHint,
    el('div', 'om-input-card', [
      attachRow,
      input,
      el('div', 'om-composer-bar', [
        attachBtn,
        selRefBtn,
        shotBtn,
        fpBtn,
        kbBtn,
        permSelect,
        agentModel,
        el('span', 'om-composer-hint', [document.createTextNode('Enter 发送 · Shift+Enter 换行')]),
        stopBtn,
        send,
      ]),
    ]),
  ]);
  composer.id = 'om-composer';

  // ---- 自动放行常驻标记（第六轮）：顶栏与消息区之间一行，点按切回原档位 ----
  const bypassBanner = el('button', 'om-bypass-banner', [document.createTextNode(BYPASS_BANNER_TEXT)]);
  bypassBanner.id = 'om-bypass-banner';
  bypassBanner.type = 'button';
  bypassBanner.hidden = true;

  // ---- 自动放行确认框：整层遮罩 + 居中卡片。说明文字由 chat-ui 按引擎经
  // textContent 逐句填进 .om-bypass-lines（不拼 HTML）；「开启」实心警示色，「取消」普通 ----
  const bypassTitle = el('h2', 'om-bypass-title', [document.createTextNode(BYPASS_CONFIRM_TITLE)]);
  bypassTitle.id = 'om-bypass-title';
  const bypassLines = el('div', 'om-bypass-lines');
  const bypassCancel = el('button', 'om-bypass-cancel', [document.createTextNode('取消')]);
  bypassCancel.id = 'om-bypass-cancel';
  bypassCancel.type = 'button';
  const bypassOk = el('button', 'om-bypass-ok', [document.createTextNode('开启')]);
  bypassOk.id = 'om-bypass-ok';
  bypassOk.type = 'button';
  const bypassBox = el('div', 'om-bypass-box', [
    bypassTitle,
    bypassLines,
    el('div', 'om-bypass-actions', [bypassCancel, bypassOk]),
  ]);
  bypassBox.setAttribute('role', 'dialog');
  bypassBox.setAttribute('aria-modal', 'true');
  bypassBox.setAttribute('aria-labelledby', 'om-bypass-title');
  const bypassConfirm = el('div', 'om-bypass-mask', [bypassBox]);
  bypassConfirm.id = 'om-bypass-confirm';
  bypassConfirm.hidden = true;

  // ---- 多窗口占用提示条（第十八轮）：顶栏与消息区之间一行，非按钮不可关闭——
  // 占用解除才消失。纯提示（无动作），点击不响应；文案是 TRD 固定原文 ----
  const occupancyBanner = el('div', 'om-occupancy-banner', [document.createTextNode(OCCUPANCY_BANNER_TEXT)]);
  occupancyBanner.id = 'om-occupancy-banner';
  occupancyBanner.hidden = true;

  // ---- 未保存警示条（第十九轮，TRD §4.6 / GB-1 写满时不丢内容）：顶栏与消息区之间一行，
  // 当前对话没存上才显示（随会话切换跟人走；保存成功即隐）。警示色（橙，与占用提示的
  // 中性色区分——这是要用户行动的提示）。文案与两个按钮是 TRD 固定原文：
  // 导出走 exportBtn 同一处理（写满也能导出——导出不写本地存储）；
  // 「去设置清理」打开设置页（chat-ui 接线，openOptionsPage 失败 toast 兜底） ----
  const unsavedExport = el('button', 'om-unsaved-btn', [document.createTextNode(UNSAVED_EXPORT_LABEL)]);
  unsavedExport.type = 'button';
  unsavedExport.id = 'om-unsaved-export';
  const unsavedSettings = el('button', 'om-unsaved-btn', [document.createTextNode(UNSAVED_SETTINGS_LABEL)]);
  unsavedSettings.type = 'button';
  unsavedSettings.id = 'om-unsaved-settings';
  const unsavedBanner = el('div', 'om-unsaved-banner', [
    el('span', 'om-unsaved-text', [document.createTextNode(UNSAVED_BANNER_TEXT)]),
    unsavedExport,
    unsavedSettings,
  ]);
  unsavedBanner.id = 'om-unsaved-banner';
  unsavedBanner.hidden = true;

  // 跳到最新：流式期间用户上滚翻历史时浮现，点按回到底部并恢复自动跟随
  const jump = el('button', 'om-jump', [I(ICONS.arrowDown, 16), el('span', '', [document.createTextNode('最新')])]);
  jump.id = 'om-jump';
  jump.title = '跳到最新消息';
  jump.hidden = true;

  const main = el('main', 'om-main', [topbar, bypassBanner, occupancyBanner, unsavedBanner, messages, composer, jump]);

  const toast = el('div', 'om-toast');
  toast.id = 'om-toast';

  document.body.append(sidebar, scrim, main, bypassConfirm, toast);

  return {
    sidebar, scrim, convList, filter,
    topbar, menuBtn, topSettingsBtn,
    messages, column,
    composer, input, send, stop: stopBtn, jump,
    attachBtn, selRefBtn, shotBtn, fpBtn, kbBtn, attachRow,
    model, engine, agentSelect, permSelect, agentModel,
    bypassBanner, bypassConfirm, bypassTitle, bypassLines, bypassCancel, bypassOk,
    occupancyBanner,
    unsavedBanner, unsavedExport, unsavedSettings, capacityHint,
    newBtn, settingsBtn, delBtn, regenBtn, exportBtn,
    toast,
  };
}

// 轻量 toast：3 秒自动消失，错误常显
export function showToast(toastEl, message, kind = 'info', sticky = false) {
  toastEl.textContent = message;
  toastEl.className = `om-toast om-toast--${kind} om-toast--show`;
  clearTimeout(showToast._t);
  if (!sticky) showToast._t = setTimeout(() => toastEl.classList.remove('om-toast--show'), 3000);
}
