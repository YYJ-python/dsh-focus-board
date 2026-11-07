/**
 * 焦点子看板「推进中的卡」单测（f-105，望月 2026-11-05）。
 *
 * 要证明的两件事：
 *   1. 某条正在被推进（宿主说它的会话刚有动静 / 连发钉在它 / 有写入在途）时，
 *      整张卡变灰、自动折叠、**展开点不动**，右上角换成微动态图标；
 *   2. 「等你」的条目哪怕会话刚动过也不许折叠 —— 人得能展开接着动手。
 *
 * 跑法：node test/ui-lock.mjs（不碰真账本、不连宿主：fetch 全走桩）。
 * 做法：用一个极小的 React 桩把 client.js 渲染成普通对象树，再在树上断言。
 * 不测像素，只测「谁能点、谁不能点、卡里有没有可点的按钮」。
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../client.js', import.meta.url));

/* ---------------------------------------------------------------- */
/* 1. 浏览器桩：window / document / localStorage / fetch             */
/* ---------------------------------------------------------------- */

const BOARD = {
  counts: { open: 3, doing: 0, blocked: 0, total: 3 },
  sched: { enabled: true, jobs: [] },
  pending: [],
  machine: [],
  lessons: [],
  tools: [],
  grants: [],
  directions: [],
  closed: [],
  open: [
    {
      // 正在被推进：宿主的会话 5 分钟内刚有动静（tone=active / live=true）
      id: 'f-live',
      title: '正在被推进的那条',
      status: 'open',
      kind: 'task',
      tone: 'active',
      toneLabel: '正在跑',
      live: true,
      liveAt: Date.now() - 30_000,
      review: 'fresh',
      sessionId: 'sess-live',
      verify: { mode: 'machine', checklist: [], result: null },
      options: [],
      plan: [],
      loop: { ok: true },
      next: '这条的下一步不该在折叠时露出来',
      updatedAt: Date.now(),
    },
    {
      // 等望月动手：哪怕会话刚动过，也必须可展开（否则他没法接着做）
      id: 'f-human',
      title: '等望月点头的那条',
      status: 'open',
      kind: 'choice',
      tone: 'attention',
      toneLabel: '等你',
      live: true,
      liveAt: Date.now() - 10_000,
      review: 'fresh',
      sessionId: 'sess-human',
      verify: { mode: 'machine', checklist: [], result: null },
      options: [{ id: 'a', label: '就这么办', executor: 'machine', recommended: true }],
      plan: [],
      loop: { ok: false, why: '等你拍板' },
      next: '选一个方案',
      updatedAt: Date.now(),
    },
    {
      // 普通条目：没在推进，可展开
      id: 'f-idle',
      title: '普通的那条',
      status: 'open',
      kind: 'task',
      tone: 'idle',
      toneLabel: '非活跃',
      live: false,
      review: 'fresh',
      sessionId: 'sess-idle',
      verify: { mode: 'machine', checklist: [], result: null },
      options: [],
      plan: [],
      loop: { ok: true },
      next: '接着做下一步',
      updatedAt: Date.now() - 86_400_000,
    },
  ],
};

const fetchCalls = [];
// 写接口挂起：用来观察「写入在途时整张卡锁住」这一段，测完再手动放行
let holdPost = null;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const method = String((init && init.method) || 'GET').toUpperCase();
  fetchCalls.push(`${method} ${u}`);
  if (method !== 'GET' && u.endsWith('item')) {
    return new Promise((resolve) => {
      holdPost = resolve;
    });
  }
  if (u.endsWith('diag') && init && init.body) {
    const payload = JSON.parse(String(init.body));
    if (payload.event === 'render-error' || payload.event === 'slot-inject-error') {
      console.error('[diag]', payload);
    }
  }
  let body = {};
  if (u.endsWith('board')) body = BOARD;
  else if (u.endsWith('grants')) body = { grants: [] };
  else if (u.endsWith('sched')) body = { cfg: { enabled: true, jobs: [] } };
  else if (u.endsWith('status')) body = { busy: [], sched: { jobs: [] } };
  else if (u.endsWith('mirror')) body = { lessons: [], tools: [], grants: [] };
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
};

const makeNode = () => {
  const node = {
    id: '',
    textContent: '',
    style: {},
    children: [],
    appendChild(child) {
      node.children.push(child);
      return child;
    },
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ top: 0, height: 0, width: 0, left: 0, bottom: 0 }),
    scrollIntoView() {},
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  return node;
};

globalThis.document = {
  head: makeNode(),
  body: makeNode(),
  getElementById: () => null,
  createElement: () => makeNode(),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  removeEventListener() {},
};

globalThis.localStorage = {
  store: new Map(),
  getItem(k) {
    return this.store.has(k) ? this.store.get(k) : null;
  },
  setItem(k, v) {
    this.store.set(k, String(v));
  },
  removeItem(k) {
    this.store.delete(k);
  },
};
// Node 24 的 navigator 是只读 getter，只能 defineProperty 覆盖
const fakeNavigator = { clipboard: { writeText: async () => {} } };
Object.defineProperty(globalThis, 'navigator', { value: fakeNavigator, configurable: true });
globalThis.getComputedStyle = () => ({ overflowY: 'auto' });
globalThis.setInterval = () => 0;
globalThis.clearInterval = () => {};
globalThis.requestAnimationFrame = () => 0;
globalThis.window = {
  innerHeight: 900,
  innerWidth: 1440,
  addEventListener() {},
  removeEventListener() {},
  getComputedStyle: () => ({ overflowY: 'auto' }),
  localStorage: globalThis.localStorage,
  __ModuleLoader__: { load() {} },
};

/* ---------------------------------------------------------------- */
/* 2. React 桩：把组件渲染成对象树（不碰 DOM），钩子跨渲染保留         */
/* ---------------------------------------------------------------- */

const pendingEffects = [];
// 钩子单元按「组件类型」跨渲染保留：桩不做真正的 React 调度，但状态必须活过一次重渲染，
// 否则 effect 里 setBoard 之后第二次渲染又回到 null，卡片永远渲染不出来。
const cellsStore = new Map();
let hookStack = [];

const React = {
  createElement(type, props, ...children) {
    const merged = { ...(props || {}) };
    if (children.length) merged.children = children.length === 1 ? children[0] : children;
    // 类组件（错误边界）：实例化后直接 render，不让 'new' 之外的方式调用
    if (typeof type === 'function' && type.prototype && typeof type.prototype.render === 'function') {
      const inst = new type(merged);
      inst.props = merged;
      inst.state = inst.state || {};
      return { wrapper: true, type: type.name || 'Anonymous', props: merged, children: inst.render() };
    }
    // 函数组件就地展开（测试只关心渲染结果，不关心调度）
    if (typeof type === 'function') {
      let cells = cellsStore.get(type);
      if (!cells) {
        cells = [];
        cellsStore.set(type, cells);
      }
      hookStack.push({ cells, idx: 0 });
      try {
        const out = type(merged);
        // 组件可能返回 null / 数组
        return { wrapper: true, type: type.name || 'Anonymous', props: merged, children: out === null ? [] : out };
      } finally {
        hookStack.pop();
      }
    }
    return { type, props: merged };
  },
  useState(init) {
    const ctx = hookStack[hookStack.length - 1];
    if (!ctx) throw new Error('useState outside render');
    const i = ctx.idx++;
    if (!(i in ctx.cells)) ctx.cells[i] = typeof init === 'function' ? init() : init;
    const set = (next) => {
      ctx.cells[i] = typeof next === 'function' ? next(ctx.cells[i]) : next;
    };
    return [ctx.cells[i], set];
  },
  useRef(init) {
    const ctx = hookStack[hookStack.length - 1];
    if (!ctx) throw new Error('useRef outside render');
    const i = ctx.idx++;
    if (!(i in ctx.cells)) ctx.cells[i] = { current: init };
    return ctx.cells[i];
  },
  useEffect(fn) {
    pendingEffects.push(fn);
  },
  Component: class Component {
    constructor(props) {
      this.props = props;
      this.state = {};
    }
    setState() {}
  },
};

/* ---------------------------------------------------------------- */
/* 3. 加载 bundle，取出「main」座位的面板组件                          */
/* ---------------------------------------------------------------- */

let captured = null;
globalThis.window.__ModuleLoader__ = {
  load(payload) {
    captured = payload;
  },
};

const source = fs.readFileSync(src, 'utf8');
// bundle 是普通脚本：window.__ModuleLoader__.load({ id, factory })；用 Function 执行，注入桩
// eslint-disable-next-line no-new-func
new Function('window', 'document', 'localStorage', 'navigator', 'getComputedStyle', 'fetch', 'setInterval', 'clearInterval', source)(
  globalThis.window,
  globalThis.document,
  globalThis.localStorage,
  globalThis.navigator,
  globalThis.getComputedStyle,
  globalThis.fetch,
  globalThis.setInterval,
  globalThis.clearInterval,
);

if (!captured) throw new Error('bundle 没有调用 __ModuleLoader__.load');
const mod = captured.factory((name) => {
  if (name === 'react') return React;
  throw new Error(`未知依赖 ${name}`);
});

const seats = new Map();
const unsubs = [];
mod.apply({
  uiWorkspace: undefined,
  sessions: undefined,
  slots: {
    inject(_slot, factory) {
      // 宿主在座位可用时回调这个 factory；测试里立即回调
      unsubs.push(factory);
      factory();
    },
    register(options, render) {
      seats.set(options.name, render);
      return { dispose() {} };
    },
  },
});

/* ---------------------------------------------------------------- */
/* 4. 渲染 + 断言                                                    */
/* ---------------------------------------------------------------- */

const renderPanel = async () => {
  const render = seats.get('main');
  if (!render) throw new Error('main 座位没有注册（面板会凭空消失）');
  const props = { sessionId: 'sess-human', services: {} };
  let tree = render(props);
  // 跑掉 effect 里的 getBoard()，再重渲染一次拿到真实列表
  pendingEffects.splice(0).forEach((fn) => fn());
  await new Promise((resolve) => setTimeout(resolve, 0));
  tree = render(props);
  pendingEffects.splice(0).forEach((fn) => fn());
  return tree;
};

/** 深度遍历对象树，收集所有节点。 */
const kidsOf = (node) => {
  if (!node || typeof node !== 'object') return [];
  if (node.wrapper) return node.children;
  const p = node.props;
  return p && p.children !== undefined ? p.children : [];
};

const walk = (node, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, out));
    return out;
  }
  if (node.props || node.wrapper) out.push(node);
  walk(kidsOf(node), out);
  return out;
};

const textOf = (node) => {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.props) return textOf(kidsOf(node));
  return '';
};

const findCard = (tree, id) => walk(tree).find((node) => node.props && node.props.id === `focus-card-${id}`);

let pass = 0;
const ok = (cond, name) => {
  if (!cond) {
    console.error(`FAIL ${name}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

const tree = await renderPanel();
const nodes = walk(tree);
ok(nodes.length > 10, `面板渲染出 ${nodes.length} 个节点（没整块消失）`);

const live = findCard(tree, 'f-live');
const human = findCard(tree, 'f-human');
const idle = findCard(tree, 'f-idle');
ok(Boolean(live && human && idle), '三张卡都在（推进中 / 等你 / 普通）');

// ① 推进中的卡：变灰 + 虚线 + 有微动态图标 + 说明条
ok(live && live.props.style.opacity < 0.7, `推进中的卡变灰（opacity=${live && live.props.style.opacity}）`);
ok(live && String(live.props.style.filter || '').includes('saturate'), '推进中的卡降饱和');
ok(live && String(live.props.style.border || '').includes('dashed'), '推进中的卡用虚线边框区分');
const liveNodes = walk(live);
ok(liveNodes.some((node) => String(node.props.className || '').includes('fb-spin')), '推进中的卡有微动态图标（fb-spin）');
ok(liveNodes.some((node) => node.props.className === 'fb-pulling'), '推进中的卡挂了 fb-pulling（过渡动画）');

// ② 推进中的卡：折叠且展开点不动
ok(!textOf(live).includes('这条的下一步不该在折叠时露出来'), '推进中的卡展开内容没渲染（自动折叠）');
const liveHeader = liveNodes.find((node) => node.props.role === 'button');
ok(liveHeader && liveHeader.props.tabIndex === -1, '推进中的卡标题不可聚焦（tabIndex=-1）');
if (liveHeader) liveHeader.props.onClick(); // 点它
const liveAfter = findCard(await renderPanel(), 'f-live');
ok(!textOf(liveAfter).includes('这条的下一步不该在折叠时露出来'), '点了标题也不会展开（不可被展开）');
ok(textOf(liveAfter).includes('展开也点不动') || textOf(liveAfter).includes('已折叠'), '卡里有「为什么点不动」的说明');

// ②b 望月 2026-11-07（f-502）：活跃/锁住的卡也必须能设超焦 —— 按钮在标题行，且不跟着卡片一起锁死。
const liveToggles = liveNodes.filter((node) => node.props && node.props['data-fb-super-toggle']);
ok(liveToggles.length === 1, `一张卡只有一个超焦开关（实得 ${liveToggles.length}）`);
const liveToggle = liveToggles[0];
ok(Boolean(liveToggle && liveToggle.type === 'button'), '超焦开关是个按钮');
ok(liveToggle && !('disabled' in liveToggle.props), '活跃（锁住）时超焦按钮仍可点（不带 disabled）');
ok(liveToggle && textOf(liveToggle).includes('设为超焦'), '文案是「☆ 设为超焦」');
ok(liveHeader !== undefined, '标题行存在（下面验按钮确实在这一行里）');
ok(Boolean(liveHeader) && textOf(liveHeader).includes('设为超焦'), '超焦按钮就在标题行里，不在展开体里');
// f-542（望月 2026-11-07「没找到提升为超级焦点的按钮」）：按钮必须**排得上号** —— 原来它在很长的
// 状态徽章后面，窗口窄时被挤出卡片右侧；现在改为「标题之后、徽章之前」，且标题行允许换行。
ok(liveHeader && liveHeader.props.style.flexWrap === 'wrap', '标题行允许换行（长徽章不会把后面的东西挤出卡片）');
const headerKids = liveHeader ? kidsOf(liveHeader) : [];
const toggleIndex = headerKids.findIndex((node) => node && node.props && node.props['data-fb-super-toggle']);
const badgeIndex = headerKids.findIndex(
  (node) =>
    node &&
    node.props &&
    typeof node.props.title === 'string' &&
    node.props.title !== '' &&
    !node.props['data-fb-super-toggle'] &&
    textOf(node).includes('·'),
);
ok(toggleIndex >= 0, `超焦按钮是标题行的直接子节点（实得 index=${toggleIndex}）`);
ok(badgeIndex < 0 || toggleIndex < badgeIndex, `超焦按钮排在状态徽章之前（toggle=${toggleIndex} badge=${badgeIndex}）`);
const badge = badgeIndex >= 0 ? headerKids[badgeIndex] : null;
ok(badge && (badge.props.style.flex === '0 1 auto' || badge.props.style.minWidth === 0), '状态徽章可收缩（minWidth:0），不再挤占空间');
// 点它不能顺带展开：stopPropagation 必须被调用
const clickEvent = {
  stopped: false,
  stopPropagation() {
    this.stopped = true;
  },
};
if (liveToggle) liveToggle.props.onClick(clickEvent);
ok(clickEvent.stopped, '点超焦按钮会阻止冒泡（不会顺带展开/收起卡片）');
if (holdPost) {
  holdPost({ ok: true, status: 200, json: async () => BOARD, text: async () => JSON.stringify(BOARD) });
}
await new Promise((resolve) => setTimeout(resolve, 0));

// ③ 「等你」的卡不被折叠：会话刚动过也一样，点一下就能展开接着动手
ok(human && human.props.style.opacity === 1, '等你的卡不降透明度（人得能读）');
const humanHeader = walk(human).find((node) => node.props.role === 'button');
ok(humanHeader && humanHeader.props.tabIndex === 0, '等你的卡标题可聚焦');
if (humanHeader) humanHeader.props.onClick();
const humanAfter = findCard(await renderPanel(), 'f-human');
ok(textOf(humanAfter).includes('选一个方案'), '等你的卡能展开（下一步露出来）');
const humanButtons = walk(humanAfter).filter((node) => node.type === 'button');
ok(humanButtons.length > 0, `等你的卡里按钮还在（${humanButtons.length} 个）`);

// ④ 普通卡可展开
ok(idle && idle.props.style.opacity === 1, '普通卡不降透明度');
const idleHeader = walk(idle).find((node) => node.props.role === 'button');
ok(idleHeader && idleHeader.props.tabIndex === 0, '普通卡标题可聚焦');
const humanButtonsAfter = walk(findCard(await renderPanel(), 'f-human')).filter(
  (node) => node.type === 'button',
);
ok(
  humanButtonsAfter.every((node) => typeof node.props.title === 'string' && node.props.title !== ''),
  '按钮都有 title（禁用时说清为什么）',
);
if (idleHeader) idleHeader.props.onClick();
const idleAfter = findCard(await renderPanel(), 'f-idle');
ok(textOf(idleAfter).includes('接着做下一步'), '普通卡点标题能展开');

// ⑤ 同一时间只展开一条：展开普通卡后，等你的卡自动收起
const humanCollapsedAgain = findCard(await renderPanel(), 'f-human');
ok(!textOf(humanCollapsedAgain).includes('选一个方案'), '同一时间只展开一条（旧的自动收起）');

// ⑥ 点一个写按钮之后：同一张卡立刻整体锁住（这就是「再点也不会重复触发」的证据）
holdPost = null;
const idleExpanded = findCard(await renderPanel(), 'f-idle');
const finishButton = walk(idleExpanded).find(
  (node) => node.type === 'button' && String(textOf(node)).includes('收尾'),
);
ok(Boolean(finishButton), '普通卡展开后有「✓ 收尾」按钮');
if (finishButton) finishButton.props.onClick();
const lockedCard = findCard(await renderPanel(), 'f-idle');
ok(lockedCard.props.style.opacity < 0.7, '点收尾后这张卡立刻变灰');
ok(textOf(lockedCard).includes('正在执行「收尾」'), '卡上写明正在执行哪个动作');
ok(!textOf(lockedCard).includes('接着做下一步'), '写入在途时展开内容消失（不可能再点第二个按钮）');
const doubleClick = walk(lockedCard).find((node) => node.type === 'button' && String(textOf(node)).includes('收尾'));
ok(!doubleClick, '收尾按钮已从树上消失（第二次点不到）');

// 放行这次写入 → 解锁，卡片恢复可读可点
if (holdPost) {
  holdPost({ ok: true, status: 200, json: async () => BOARD, text: async () => JSON.stringify(BOARD) });
}
await new Promise((resolve) => setTimeout(resolve, 0));
const unlockedCard = findCard(await renderPanel(), 'f-idle');
ok(unlockedCard.props.style.opacity === 1, '写入返回后自动解锁（不用刷新页面）');

console.log(`\n${pass} passed`);

