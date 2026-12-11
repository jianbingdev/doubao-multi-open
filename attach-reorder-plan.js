'use strict';
// 待发送图片拖动换序的纯计算：豆包只允许"删除 + 重新添加"来改顺序，
// 这里算出最少要删/重加哪些图。
// 语义：把原下标 from 的图移到最终下标 to（0 起），返回：
//   deleteOriginal 要删掉的原下标（升序）
//   readdOrder     重新添加时使用的原下标顺序
//   finalOrder     拖完后的完整顺序
function planReorder(n, from, to) {
  if (!Number.isInteger(n) || n < 2) return null;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 0 || from >= n || to < 0 || to >= n || from === to) return null;

  const finalOrder = [];
  for (let i = 0; i < n; i++) if (i !== from) finalOrder.push(i);
  finalOrder.splice(to, 0, from);

  let deleteOriginal = [];
  let readdOrder = [];
  if (to > from) {
    // 往后拖：图本身 + 目标位置之后的图必须重加；中间的不动
    deleteOriginal.push(from);
    for (let i = to + 1; i < n; i++) deleteOriginal.push(i);
    readdOrder = deleteOriginal.slice();
  } else {
    // 往前拖：只能删掉目标位置之后的全部图，再把新顺序接到保留下来的前缀末尾
    for (let i = to; i < n; i++) deleteOriginal.push(i);
    readdOrder.push(from);
    for (let i = to; i < from; i++) readdOrder.push(i);
    for (let i = from + 1; i < n; i++) readdOrder.push(i);
  }
  return { from, to, finalOrder, deleteOriginal, readdOrder };
}

module.exports = { planReorder };
