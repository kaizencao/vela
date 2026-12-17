// 点击记录器：scripts/verify-perm-redline.mjs 的各 fixture 页共用（脚本起的服务把它提供在 /_fixtures/hit-recorder.js）。
// 页面上发生过的点击次数记在 <output id="log"> 的 data-hits 上，最后点到的元素记在 data-last 上。
// 扩展注入的点击是一串真实的鼠标事件，同样会冒泡到 document 被记下来——「拒绝之后没有执行」靠它断言。
(() => {
  const log = document.getElementById('log');
  if (!log) return;
  document.addEventListener('click', (e) => {
    const el = e.target.closest?.('button, a, input') || e.target;
    log.dataset.hits = String(Number(log.dataset.hits || 0) + 1);
    log.dataset.last = `${el.tagName.toLowerCase()}#${el.id || ''} ${(el.innerText || el.value || '').trim().slice(0, 30)}`;
  }, true);
})();
