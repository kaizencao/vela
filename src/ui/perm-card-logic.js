// 普通审批卡（LLM 任务引擎）第五轮新增的纯逻辑：该不该画网站相关三样、
// 「在本网站总是允许」的三种提示、步骤行备注、设置页定位片段。
// 不碰 DOM、不碰 chrome.*，浏览器和 Node 单测（scripts/test-perm-card-unit.mjs）都直接 import。

// 这张卡该不该画「网站 <网站>」一行和「在本网站总是允许」「管理网站规则」：
// 闸门结论带了网站（有副作用的操作按网站算），并且不是「闸门出错按问收口」——
// 那种卡连这次落在哪个网站都不可信，网站相关的东西一样都不画。
export function shouldShowSite(decision) {
  return !!decision
    && typeof decision.site === 'string'
    && decision.site.length > 0
    && decision.reason !== 'gate-failed';
}

// 这张卡该不该画「在本网站总是允许」：画了网站行、并且这个网站不是本机 / 内网（PS-4）。
// sitePrivate 由权限闸门按完整网址过 isPrivateAddress 判好放在结论上——不能拿归一过的 site 判：
// siteKey 去掉了协议和端口，http://wiki/ 归一后只剩裸名 wiki，按它判会漏掉裸名内网。
// 「禁止」的解除禁止钮走步骤行，跟这张卡无关；网站行和「管理网站规则」仍跟 shouldShowSite 走
// （本机 / 内网的网站上留着，用户还能进去加「禁止」或删掉不再生效的存量规则）
export function shouldShowSiteAllow(decision) {
  return shouldShowSite(decision) && decision?.sitePrivate !== true;
}

// 「管理网站规则」打开设置页用的地址片段：设置页按 #site=<网站> 定位并高亮那一行，
// 没有规则的网站把名字填进添加框。网站名按 URL 片段转义。
export function settingsSiteHash(site) {
  return `#site=${encodeURIComponent(site)}`;
}

// 点了「在本网站总是允许」且规则确实存上之后的提示
export const toastSiteStored = (site) => `已记住：在 ${site} 上总是允许。付款、登录、删除类操作仍会问你。`;
// 规则满了（200 条）：这次只放行，规则不存
export const toastSiteFull = () => '网站规则已满（200 条），这次只放行这一次。到设置页删掉几条再加。';
// 存储写失败 / 超时 / 别的失败：这次只放行，规则不存
export const toastSiteSaveFailed = () => '规则没存上，这次只放行这一次。';
// 「在本网站总是允许」那一步的步骤行备注（随 rowAction { kind: 'site-allowed', site } 一起发，
// 步骤行据此画「撤销」；撤销只删规则，备注文字留着——它记的是当时发生的事）
export const siteAllowNote = (site) => `已允许，并把 ${site} 设为总是允许`;
