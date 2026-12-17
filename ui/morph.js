// 按键增量更新：没变的节点保持原对象，过渡、焦点、悬停和已加载的图片都不中断。
// data-keep（无值）的元素完全由脚本维护；data-keep="children" 只同步属性，不动内容。
const runtimeClasses = ['linked', 'highlight'];
const keyAttributes = ['id', 'data-row', 'data-lane', 'data-track-kind', 'data-track-key'];

export function keyOf(node) {
  for (const name of keyAttributes) {
    const value = node.getAttribute(name);
    if (value != null) return name + '=' + value;
  }
  const action = node.getAttribute('data-action');
  return action == null ? '' : 'action=' + action + '|' + (node.getAttribute('data-value') ?? node.getAttribute('data-account') ?? '');
}
export function describe(node) {
  if (!node.getAttribute) return { tag: node.nodeName, key: '', name: '' };
  return { tag: node.nodeName, key: keyOf(node), name: (node.getAttribute('class') || '').split(' ')[0] };
}
// 每个新节点对应的旧节点序号，-1 为新建。标签和键必须一致；无键节点优先找首个类名相同的。
export function matchNodes(old, next) {
  const used = new Set(), result = next.map(() => -1);
  const pass = same => next.forEach((item, i) => {
    if (result[i] >= 0) return;
    const index = old.findIndex((other, at) => !used.has(at) && other.tag === item.tag && other.key === item.key && same(other, item));
    if (index >= 0) { used.add(index); result[i] = index; }
  });
  pass((a, b) => a.name === b.name);
  pass(() => true);
  return result;
}
// 最长递增子序列里的旧节点留在原地，只搬动其余的。
export function steadyNodes(order) {
  const length = [], from = [];
  let last = -1;
  order.forEach((at, i) => {
    length[i] = 1;
    from[i] = -1;
    if (at < 0) return;
    for (let j = 0; j < i; j++) {
      if (order[j] >= 0 && order[j] < at && length[j] >= length[i]) { length[i] = length[j] + 1; from[i] = j; }
    }
    if (last < 0 || length[i] > length[last]) last = i;
  });
  const steady = new Set();
  for (; last >= 0; last = from[last]) steady.add(order[last]);
  return steady;
}
export function mergeClasses(current, next) {
  const kept = runtimeClasses.filter(name => current.split(' ').includes(name) && !next.split(' ').includes(name));
  return [next, ...kept].filter(Boolean).join(' ');
}

// 展开的下拉框延迟到失焦时再更新，只保留最近一次的选项。
const pendingSelects = new WeakMap();
function syncSelect(event) {
  const node = event.target;
  const next = pendingSelects.get(node);
  pendingSelects.delete(node);
  if (next && node.isConnected) update(node, next);
}

function update(node, next) {
  if (node.nodeType !== 1) {
    if (node.data !== next.data) node.data = next.data;
    return;
  }
  const keep = next.getAttribute('data-keep');
  if (keep === '') return;
  const classes = mergeClasses(node.getAttribute('class') || '', next.getAttribute('class') || '');
  for (const { name, value, namespaceURI } of next.attributes) {
    const wanted = name === 'class' ? classes : value;
    if (node.getAttribute(name) !== wanted) node.setAttributeNS(namespaceURI, name, wanted);
  }
  if (keep) return;
  for (const { name } of [...node.attributes]) {
    if (next.hasAttribute(name)) continue;
    if (name !== 'class' || !classes) node.removeAttribute(name);
    else if (node.getAttribute('class') !== classes) node.setAttribute('class', classes);
  }
  const select = node.nodeName === 'SELECT';
  if (select && node === document.activeElement) {
    if (!pendingSelects.has(node)) node.addEventListener('blur', syncSelect, { once: true });
    pendingSelects.set(node, next);
    return;
  }
  const selectedValue = select && next.value;
  updateChildren(node, next);
  if (select && node.value !== selectedValue) node.value = selectedValue;
}
function updateChildren(parent, next) {
  const old = [...parent.childNodes], fresh = [...next.childNodes];
  const matches = matchNodes(old.map(describe), fresh.map(describe));
  const used = new Set(matches), steady = steadyNodes(matches);
  old.forEach((node, i) => { if (!used.has(i)) node.remove(); });
  let cursor = parent.firstChild;
  fresh.forEach((item, i) => {
    const node = matches[i] < 0 ? item : old[matches[i]];
    if (node !== item) update(node, item);
    if (node === cursor || steady.has(matches[i])) cursor = node.nextSibling;
    else if (node !== item && parent.moveBefore) parent.moveBefore(node, cursor);
    else parent.insertBefore(node, cursor);
  });
}
export function morph(root, markup) {
  const template = document.createElement('template');
  template.innerHTML = markup;
  updateChildren(root, template.content);
}
