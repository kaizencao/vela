// 独立聊天页标签页的复用（工具栏图标 / Ctrl+M 的回落路径）。
// 页内聊天卡开不了的页面（新标签页、chrome:// 等）上点图标，回落到独立聊天页。此前每次
// 点击都 tabs.create 一个新标签页——越点越多，而且每个都停在各自的会话上，与浮窗胶囊开出的
// 页内聊天卡看着像两个互不相干的聊天框。现在：窗口里已有聊天页就切过去（并让它停到最近
// 活跃会话），没有才新开。
// 「已开的聊天页」没法用 tabs.query 按地址找：扩展没申请 tabs 权限（免掉「读取浏览记录」
// 授权提示），后台看不到任何标签页的地址——连自己的页面都不行。改为记账：本模块新开聊天页时
// 记下标签页 id，聊天页加载完也会经 service-worker 报到（rememberChatTab），存
// storage.session（SW 重启不丢，浏览器重启随会话清空）。
// 右键菜单「打开独立聊天页」/ Ctrl+Shift+M 不走这里：那是明确的「再开一页」。

export const CHAT_PAGE_URL = chrome.runtime.getURL('src/chatpage/chat.html');
const TAB_KEY = 'omChatTab'; // storage.session：`omChatTab:<windowId>` → { id, ts }
// 记录刚写下、页面还没应答：多半是新开 / 刷新后脚本还没跑到挂监听那一步，当作还在加载。
// 过了这么久仍不应答 = 这个标签页已经去了别的网站
const FRESH_MS = 10000;

const keyOf = (windowId) => `${TAB_KEY}:${windowId}`;

// 记下 windowId 窗口的聊天页标签页。新开时由本模块调用；页面加载完由 service-worker 转来
// sender.tab 调用——右键菜单 / 快捷键 / PDF 任务开的聊天页本模块不知道
export async function rememberChatTab(tab) {
  if (tab?.id == null || tab.windowId == null) return;
  try {
    await chrome.storage.session.set({ [keyOf(tab.windowId)]: { id: tab.id, ts: Date.now() } });
  } catch { /* 写不进：回落路径按没有已开的聊天页处理 */ }
}

// 记下的聊天页标签页还在、还在这个窗口里 → { tab, rec }；否则 null
async function recordedChatTab(windowId) {
  let rec = null;
  try { rec = (await chrome.storage.session.get(keyOf(windowId)))[keyOf(windowId)]; } catch { /* 读不到 */ }
  if (!rec || rec.id == null) return null;
  let tab = null;
  try { tab = await chrome.tabs.get(rec.id); } catch { /* 已关闭 */ }
  if (!tab || tab.windowId !== windowId) return null;
  return { tab, rec };
}

// 请该标签页里的聊天页切到最近活跃会话（chat-ui.js 的 om:chat-show-latest）。
// 应答 ok 才说明那里确实是一个加载完的聊天页
async function pingChatPage(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'om:chat-show-latest', tabId });
    return res?.ok === true;
  } catch { return false; }
}

// 返回 'focus'（切到已有聊天页）| 'create'（新开）
export async function openOrFocusChatTab(windowId) {
  if (windowId != null && (await reuseChatTab(windowId))) return 'focus';
  const created = await chrome.tabs.create({ url: CHAT_PAGE_URL, ...(windowId != null ? { windowId } : {}) });
  await rememberChatTab({ id: created.id, windowId: windowId ?? created.windowId });
  return 'create';
}

// 把 windowId 窗口里记下的聊天页切到前台；它已经不在了 / 不是聊天页了 → false
async function reuseChatTab(windowId) {
  const hit = await recordedChatTab(windowId);
  if (!hit) return false;
  const { tab, rec } = hit;
  // 仍应是聊天页的依据（满足其一）：
  //   被浏览器丢弃的标签页：切过去自动重载，重载完自己报到并停在最近活跃会话；
  //   正在加载；
  //   页面应答 om:chat-show-latest；
  //   记录刚写下不久（新开 / 刷新后脚本还没跑到挂监听那一步——图标连点两下时第二下落在这里）。
  // 都不满足 = 用户已经在这个标签页里去了别的网站
  const alive = tab.discarded || tab.status === 'loading' || (await pingChatPage(tab.id))
    || Date.now() - (rec.ts || 0) < FRESH_MS;
  if (!alive) return false;
  try { await chrome.tabs.update(tab.id, { active: true }); } catch { return false; /* 这一下之间标签页被关了 */ }
  return true;
}
