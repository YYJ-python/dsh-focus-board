/**
 * f-786 单测：主线链路（因果链）不能在账本里断掉。
 *
 * 背景（2026-11-08 实测）：
 *   · f-760（人提，已收尾）结论原文「后续只追 f-742」，但 f-760.links=[]、
 *     f-742.links=[]、f-742.parentId 不存在 —— 链只活在散文里，面板「因果链」里
 *     f-742 是孤点，人从「已收尾」点进去看不到后续。
 *   · 461 条机机条目里只有 5 条带 parent 且全已收尾；16:35 建的 f-779/f-780
 *     从 f-774 派生却没挂父 —— closeAction 的「子项未收尾、主线不许沉默收尾」闸
 *     （index.js 的 derivedOpen 段）只认 parentId/links，不挂父就永远不触发。
 *
 * 两条判据拆成纯函数测：
 *   ① inferParentFromRuns —— 机机会话开新条目时，从 sched.runs 找「本会话正在跑、
 *      30 分钟内派过、仍在办」的那条当父；窗口外/已收尾/别的会话一律不推断。
 *   ② missingChainLinks —— 结论点名了未收尾 f-N，图里没有边就返回缺边的 id。
 *
 * 跑法：node test/chain-link.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-chain-link-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const src = fs.readFileSync(srcPath, 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-chain-link-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${src}\nexport { inferParentFromRuns as __inferParent, missingChainLinks as __missingLinks, chainEdges as __chainEdges };\n`,
  'utf8',
);
const { __inferParent, __missingLinks, __chainEdges } = await import(`${copyPath.href}?t=${Date.now()}`);

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  }
};

const now = Date.now();
const MIN = 60 * 1000;

/* ── ① inferParentFromRuns ───────────────────────────────────────────── */

const machineBoard = {
  items: [
    { id: 'f-a', status: 'open' },
    { id: 'f-b', status: 'doing' },
    { id: 'f-c', status: 'done' },
    { id: 'f-d', status: 'open' },
  ],
  sched: {
    runs: {
      'f-a': { autoSessionId: 'sess-1', autoSentAt: now - 5 * MIN },
      'f-c': { autoSessionId: 'sess-1', autoSentAt: now - 3 * MIN },
      'f-d': { autoSessionId: 'sess-2', autoSentAt: now - 50 * MIN },
      'f-b': { autoSessionId: 'sess-2', autoSentAt: now - 10 * MIN },
    },
  },
};

ok(
  __inferParent(machineBoard, 'sess-1', now) === 'f-a',
  '本会话 5 分钟前派过、仍在办 → 推断为父',
  __inferParent(machineBoard, 'sess-1', now),
);
ok(
  __inferParent(machineBoard, 'sess-1', now) !== 'f-c',
  '已收尾条目不当父（f-c 3 分钟前派过但 done）',
  __inferParent(machineBoard, 'sess-1', now),
);
ok(__inferParent(machineBoard, 'sess-2', now) === 'f-b', '同会话多条时取最近派发的那条');
ok(__inferParent(machineBoard, 'sess-3', now) === '', '没被派过的会话（人机的）不推断');
ok(
  __inferParent({ items: [{ id: 'f-x', status: 'open' }], sched: { runs: { 'f-x': { autoSessionId: 'sess-9', autoSentAt: now - 240 * MIN } } } }, 'sess-9', now) === '',
  '超过 3 小时窗口不推断（宁可没链，不挂错父）',
);
ok(
  __inferParent({ items: [{ id: 'f-x', status: 'open' }], sched: { runs: { 'f-x': { autoSessionId: 'sess-9', autoSentAt: now - 60 * MIN } } } }, 'sess-9', now) === 'f-x',
  '长任务跑 1 小时再开条目也要挂上父（f-792 实测：首版 30 分钟窗口漏掉）',
);
ok(__inferParent({ items: [], sched: {} }, 'sess-1', now) === '', '空账本不炸');

/* ── ② missingChainLinks ─────────────────────────────────────────────── */

const board = {
  items: [
    { id: 'f-p', status: 'done', links: [] },
    { id: 'f-c1', status: 'open', parentId: '', links: [] },
    { id: 'f-c2', status: 'open', parentId: '', links: [{ to: 'f-p', kind: 'parent', note: '子→父' }] },
  ],
};

ok(
  JSON.stringify(__missingLinks(board, board.items[0], ['f-c1'])) === '["f-c1"]',
  '点名了但零边 → 返回缺边 id（f-760 的真实情形）',
  JSON.stringify(__missingLinks(board, board.items[0], ['f-c1'])),
);
ok(
  JSON.stringify(__missingLinks(board, { id: 'f-p', links: [{ to: 'f-c1', kind: 'relates' }] }, ['f-c1'])) === '[]',
  '父条目 links → 子项 算连上',
);
ok(
  JSON.stringify(__missingLinks(board, { id: 'f-p', links: [] }, ['f-c2'])) === '[]',
  '子项 links → 父条目（parent 反过来写）也算连上',
);
ok(
  JSON.stringify(__missingLinks(board, { id: 'f-p', links: [] }, ['f-nope'])) === '[]',
  '账本里不存在的编号不报（那是另一条闸的事）',
);

const childParentId = {
  items: [
    { id: 'f-p', links: [] },
    { id: 'f-c', status: 'open', parentId: 'f-p', links: [] },
  ],
};
ok(
  JSON.stringify(__missingLinks(childParentId, childParentId.items[0], ['f-c'])) === '[]',
  '子项 parentId 指向父条目也算连上',
);

const multi = {
  items: [
    { id: 'f-p', links: [{ to: 'f-a', kind: 'relates' }] },
    { id: 'f-a', status: 'open', links: [] },
    { id: 'f-b', status: 'open', links: [] },
  ],
};
ok(
  JSON.stringify(__missingLinks(multi, multi.items[0], ['f-a', 'f-b'])) === '["f-b"]',
  '多条里只报没连上的那一条',
  JSON.stringify(__missingLinks(multi, multi.items[0], ['f-a', 'f-b'])),
);

/* ── ③ chainEdges：机机条目的 links 也要进图 ───────────────────────────── */

const real = {
  items: [
    { id: 'f-742', status: 'open', links: [{ to: 'f-760', kind: 'parent' }] },
    { id: 'f-743', status: 'done', links: [{ to: 'f-742', kind: 'relates' }] },
    { id: 'f-760', status: 'done', links: [] },
    { id: 'f-c', status: 'open', parentId: 'f-742', links: [] },
    { id: 'f-x', status: 'open', links: [{ to: 'f-nope', kind: 'relates' }] },
  ],
};
const edges = __chainEdges(real, []);
const hasEdge = (from, to) => edges.some((e) => e.from === from && e.to === to);
ok(hasEdge('f-742', 'f-760'), '机机条目 links 的 parent 边进图（实测 f-760 曾不在图里）', JSON.stringify(edges));
ok(hasEdge('f-743', 'f-742'), '已收尾人提条目的 relates 边也进图');
ok(hasEdge('f-742', 'f-c'), 'parentId → 子项 的边方向是 parent → child');
ok(!edges.some((e) => e.to === 'f-nope'), '指向不存在条目的 link 不进图');
const deduped = __chainEdges(real, [{ from: 'f-742', to: 'f-760', kind: 'parent' }]);
ok(deduped.filter((e) => e.from === 'f-742' && e.to === 'f-760').length === 1, '与 baseEdges 重复的边只保留一条');

/* ── ④ 源码级装配断言（纯函数没人调用 = 白改）──────────────────────────── */

ok(/enforceMachineLane\(item\);\s*\n\s*\/\/ f-786/.test(src), 'openAction 在 enforceMachineLane 之后接了 f-786 推断');
ok(/inferParentFromRuns\(board, sessionId, now\)/.test(src), 'openAction 真的调用了 inferParentFromRuns');
ok(/missingChainLinks\(board, item, live\)/.test(src), 'closeAction 真的调用了 missingChainLinks');
ok(/const edges = chainEdges\(board, graph\.edges\)/.test(src), 'payload 的图真的改用 chainEdges');

console.log(`\n${pass} passed`);
if (process.exitCode) {
  console.error('有断言失败');
} else {
  console.log('chain-link 全绿');
}
