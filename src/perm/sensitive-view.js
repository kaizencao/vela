// 敏感输入框的「值给 AI 看」遮罩视图（PRD PS-3 / 技术方案 3.4）：敏感输入框（密码 / 验证码 /
// 卡号 / 有效期 / 安全码这一类）的值一律换成「（已隐藏）」，行内标注「这是敏感输入框」，
// 元素本身照常列出。识别规则在 src/perm/sensitive-input.js 的 isSensitiveInput，这里只管取值出口。
//
// 约束（页内注入要原样嵌入，见 src/content/injected.js 的五个取值出口）：
// 这个文件只有这一个导出函数。它引用 isSensitiveInput——页内嵌入时两个函数成对嵌入，
// 敏感判定仍然只有一份规则；除这一处引用外不引用模块外的任何东西，单测会比较各处嵌入的文字。
// 只读元素的属性（type / value / maxLength / getAttribute / labels），不碰布局不碰样式；
// el 是普通对象时（Node 单测用假元素）缺的成员按没有算。
// 返回 null（不是敏感输入框，值照常显示）或 { value, note }：
//   value  遮罩后的值，固定「（已隐藏）」
//   note   行内标注，固定「这是敏感输入框」
import { isSensitiveInput } from './sensitive-input.js';

export function sensitiveFieldView(el, labelText) {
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
