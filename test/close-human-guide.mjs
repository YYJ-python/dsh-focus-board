/**
 * f-748 单测：人提的条目收尾，要留两样东西 —— 「人怎么验」和「下一棒是谁」。
 *
 * 背景（2026-11-08 望月，两次提）：
 *   1) 他从「已收尾」点『去对话』跳回**提问那条会话**，而结论（SQL/审计号）写在干活那条会话里，
 *      本会话最后一轮只有一句「下一步我会做」→ 人问「这是收尾了吗」。
 *   2) 「如果收尾是把下一阶段工作转移了，那下阶段工作的编号是什么也要指出来」。
 *
 * 闸门口径（只卡 origin==='human'，机机条目不受影响）：
 *   A. 结论里要有「怎么验 / 在哪看 / 验证步骤…」这类字样，或 verify:'human'，或 checklist 非空；
 *   B. 结论里出现移交语义（下一步/接棒/后续/下一阶段…）时，必须点名一条**真实存在且未收尾**的 f-N；
 *      写「无需移交」可放行。
 *
 * 跑法：node test/close-human-guide.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-close-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-08T12:20:00+08:00').getTime();

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy-f748.mjs', tmpDir);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { closeAction as __close };\n`, 'utf8');
const { __close } = await import(copy.href);

let pass = 0;
const ok = (cond, name, detail) => {
  if (!cond) {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

const item = (id, extra = {}) => ({
  id,
  title: `条目 ${id}`,
  status: 'open',
  lane: 'human',
  createdAt: NOW - 3600e3,
  updatedAt: NOW - 3600e3,
  links: [],
  plan: [],
  ...extra,
});

const boardOf = (items) => ({ version: 1, seq: 900, items, directions: [], sched: { jobs: [], runs: {} }, actions: [] });

const close = (items, id, args) => {
  const board = boardOf(items);
  const result = __close(board, { id, ...args }, NOW);
  const after = board.items.find((row) => row.id === id);
  return { result, after };
};

// A 组：人提的条目必须有「人怎么验」
{
  const { result, after } = close([item('f-1', { origin: 'human' })], 'f-1', {
    conclusion: '做完了：审计 2223 成功，合计 1,915,095.68',
  });
  ok(result.ok === false, 'A1 人提的条目、只写 SQL 审计号 → 拒绝收尾');
  ok(after.status === 'open', 'A2 拒绝时条目状态不变（不会半个收尾）');
  ok(/怎么验/.test(result.text), 'A3 拒绝信息直接告诉它该写什么');
}
{
  const { result, after } = close([item('f-2', { origin: 'human' })], 'f-2', {
    conclusion: '做完了。\n怎么验：打开 8000 的「货盘看板」→ 店铺=优瞳虚拟店铺-归集品牌费 → 品牌花费 合计应为 1,915,095.68',
  });
  ok(result.ok === true && after.status === 'done', 'A4 带「怎么验」→ 可以收尾');
}
{
  const { result } = close([item('f-3', { origin: 'human' })], 'f-3', {
    conclusion: '做完了',
    verify: 'human',
    checklist: ['打开货盘看板', '看合计 1,915,095.68'],
  });
  ok(result.ok === true, 'A5 verify:human + checklist → 可以收尾');
}
{
  const { result } = close([item('f-4', { origin: 'machine', lane: 'auto' })], 'f-4', {
    conclusion: '做完了：runner 已改，单测 8 条绿',
  });
  ok(result.ok === true, 'A6 机机条目不受这条闸影响（不逼它写给人看的验证步骤）');
}

// B 组：移交下一阶段必须点名编号
{
  const { result } = close([item('f-10', { origin: 'human' })], 'f-10', {
    conclusion: '怎么验：打开货盘看板看合计。残留：财务预测需重跑才见新值。',
  });
  ok(result.ok === false, 'B1 写了「残留/下一步」却没点名编号 → 拒绝');
  ok(/f-\d|编号/.test(result.text), 'B2 拒绝信息要提到「编号」');
}
{
  // f-786 之后：点名了还不够，账本里必须有那条边（这里子项 links 指回本条）。
  const next = item('f-742', { origin: 'machine', links: [{ to: 'f-11', kind: 'relates', note: '接棒' }] });
  const { result } = close([item('f-11', { origin: 'human' }), next], 'f-11', {
    conclusion: '怎么验：打开货盘看板看合计。下一步：f-742 继续冲刷财务预测。',
  });
  ok(result.ok === true, 'B3 点名真实且未收尾的 f-742 → 可以收尾');
}
{
  const { result } = close([item('f-12', { origin: 'human' })], 'f-12', {
    conclusion: '怎么验：打开货盘看板看合计。下一步：f-999999 接着做。',
  });
  ok(result.ok === false, 'B4 点了不存在的编号 → 拒绝（不许拿假编号糊过去）');
}
{
  const done = item('f-700', { origin: 'machine', status: 'done' });
  const { result } = close([item('f-13', { origin: 'human' }), done], 'f-13', {
    conclusion: '怎么验：打开货盘看板看合计。下一步：f-700 已收尾，不用再跟。',
  });
  ok(result.ok === false, 'B5 点名一条已收尾的编号 → 拒绝（那是死指针）');
}
{
  const { result } = close([item('f-14', { origin: 'human' })], 'f-14', {
    conclusion: '怎么验：打开货盘看板看合计。无需移交：这件事到此为止。',
  });
  ok(result.ok === true, 'B6 明写「无需移交」→ 放行（不硬凑编号）');
}

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
