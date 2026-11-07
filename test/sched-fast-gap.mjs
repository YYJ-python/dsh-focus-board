/**
 * f-147 回归：快车道（origin:human / fast=true）的轮间隔必须是 3 分钟，不是 30 秒。
 *
 * 线上形态：条目每轮都会改写账本（updatedAt 前进），调度器把「改写」当成新回答、跳过 idle 闸，
 * 于是只剩 autoNextAt 这一道间隔。它原来写死 0.5 分钟 → 同一焦点 1 分钟被派两轮
 * （2026-11-06 实测 f-138 11:47:39→11:48:37、f-139 12:03:33→12:04:33、f-140 12:13:53→12:14:52）。
 *
 * 跑法：node test/sched-fast-gap.mjs（临时 DSH_HOME，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-fastgap-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { schedTick as __tick };\n`, 'utf8');
const { __tick } = await import(copy.href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const writeBoard = (board) => fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));

const NOW = Date.now();
const MIN = 60 * 1000;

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

const item = () => ({
  id: 'f-9',
  title: '快车道条目',
  status: 'open',
  lane: 'auto',
  fast: true,
  directionId: 'd-1',
  sessionId: 'session-x',
  createdAt: NOW - MIN,
  updatedAt: NOW - 1000,
});

const makeBoard = () => ({
  version: 1,
  seq: 10,
  // f-559：机器会自己挑一条 ★ 超焦（优先人的 open），而 ★ 的间隔是 10 秒 —— 用它来验
  // 「快车道 3 分钟」会把结论污染成 10s。这里放一条人的 open 条目把 ★ 占住，
  // 让本用例只验「机机 fast 条目的间隔」（这正是文件头写的意图）。
  items: [
    item(),
    { id: 'f-human', title: '人的条目（占住超焦）', status: 'open', lane: 'human', createdAt: NOW - MIN, updatedAt: NOW - 1000 },
  ],
  directions: [],
  actions: [],
  sched: {
    jobs: [],
    // 本用例只验「机机条目的间隔」，与派活时窗无关：把窗口开成全天（默认 0–9 点，
    // 白天跑这条测试会因为窗口外而一条都排不出来 —— f-231 的窗口就是这样把老测试打红的）。
    directionWindow: { startHour: 0, endHour: 24 },
    runs: { 'f-9': { at: [], lastKind: '', lastGeneration: 0, lastResult: '', nextAt: 0 } },
    seq: 10,
    lastTick: NOW - 60 * MIN,
    autoAt: NOW,
    scanAt: NOW,
    nativeCheckAt: NOW,
    seen: {},
  },
});

const autoJobs = () => (readBoard().sched.jobs || []).filter((job) => job.kind === 'auto' && job.itemId === 'f-9');

// 第 1 轮：该排一条
writeBoard(makeBoard());
__tick(NOW);
ok(autoJobs().length === 1, '第一轮排出机机任务', `实际 ${autoJobs().length}`);

const nextAt = Number((readBoard().sched.runs['f-9'] || {}).autoNextAt || 0);
ok(nextAt - NOW === 3 * MIN, '下一轮排在 3 分钟后（不是 30 秒）', `实际 ${Math.round((nextAt - NOW) / 1000)}s`);

// 模拟这一轮被派出去（清空队列）；同时条目真被 agent 推进过（plan 步骤变了）——
// f-563 之后「只写 note / 只刷 updatedAt」不算进展，会被判空转并退避，所以要验快车道间隔
// 必须用实质进展（plan 状态变化），否则测的是退避而不是间隔。
const dispatched = readBoard();
dispatched.sched.jobs = [];
dispatched.items[0].updatedAt = NOW + 30 * 1000;
dispatched.items[0].plan = [{ title: '第一步', state: 'done' }];
writeBoard(dispatched);

// 第 2 轮（61 秒后）：条目有改写也不再排，间隔没到
__tick(NOW + 61 * 1000);
ok(autoJobs().length === 0, '61 秒后的 tick 不再派（间隔未到）', `实际 ${autoJobs().length}`);

// 第 3 轮（181 秒后）：间隔已到，该排第二轮
const before3 = readBoard();
before3.sched.jobs = [];
writeBoard(before3);
__tick(NOW + 181 * 1000);
ok(autoJobs().length === 1, '181 秒后排出第二轮', `实际 ${autoJobs().length}`);

try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* Windows 上偶发删不掉，无妨 */
}
console.log(`\n${pass} passed`);
