/**
 * f-53 回归：队列得能自己清过期活，人车道不被机机/大方向的 job 挤掉。
 *
 * 两条不变量（都是线上踩过的形状）：
 *  ① 宿主侧也要有过期出队：只有客户端会清 job 时，浏览器关着 / 执行器没起来，
 *     陈旧 job（2026-11-06 实测有躺 2 小时多的 rejudge）会一直占着 maxPerTick。
 *  ② 人车道的预算只该数「人的活」：原来拿整条队列长度比 maxPerTick，
 *     机机一轮排 2 条就能把队列顶满，人的重新判断永远排不进去。
 *
 * 跑法：node test/sched-stale-jobs.mjs（临时 DSH_HOME，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-stalejobs-'));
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
const HOUR = 60 * MIN;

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

/** 每轮都是干净账本：autoAt/scanAt/nativeCheckAt 设成当前 → 跳过重活；lastTick 往前挪 → 过盘点门槛。 */
const makeBoard = (items, jobs, extra = {}) => ({
  version: 1,
  seq: 10,
  items,
  directions: [],
  actions: [],
  sched: {
    jobs,
    runs: {},
    seq: 10,
    lastTick: NOW - HOUR,
    autoAt: NOW,
    scanAt: NOW,
    nativeCheckAt: NOW,
    seen: {},
    ...extra,
  },
});

// ── 用例 1：过期出队 ──────────────────────────────────────────────
writeBoard(
  makeBoard(
    [{ id: 'f-1', title: '测试', status: 'open', lane: 'human', sessionId: 's-1', createdAt: 1, updatedAt: NOW }],
    [
      { id: 'j-1', kind: 'rejudge', itemId: 'f-1', at: NOW - 31 * MIN }, // 过期 rejudge
      { id: 'j-2', kind: 'send', itemId: 'f-1', at: NOW - 1 * MIN }, // 新鲜 send，留
      { id: 'j-3', kind: 'direction', directionId: 'd-9', at: NOW - 25 * HOUR, executor: 'host' }, // 超过 24h，作废
      { id: 'j-4', kind: 'direction', directionId: 'd-9', at: NOW - 23 * HOUR, executor: 'host' }, // 还没到 24h，留
      { id: 'j-5', kind: 'auto', itemId: 'f-1', at: NOW - 31 * MIN, executor: 'host' }, // 过期机机，也要清
    ],
  ),
);
__tick(NOW);
let board = readBoard();
let liveJobs = (board.sched.jobs || []).map((job) => job.id);
ok(!liveJobs.includes('j-1'), '过期 rejudge 被清掉');
ok(!liveJobs.includes('j-5'), '过期 auto 也被清掉');
ok(liveJobs.includes('j-2'), '新鲜 send 留着');
ok(!liveJobs.includes('j-3'), '超过 24 小时的 direction 作废');
ok(liveJobs.includes('j-4'), '23 小时的 direction 留着（0 点排的活早上还该跑）');
const staleLogs = (board.actions || []).filter((entry) => entry && entry.type === 'job-stale');
ok(staleLogs.length === 3, 'job-stale 落日志 3 条', `实际 ${staleLogs.length}`);
ok(
  staleLogs.some((entry) => entry.id === 'j-1' && entry.kind === 'rejudge' && entry.ageMin >= 31),
  'job-stale 带 id / kind / 等了多久',
);

// ── 用例 2：队列被机机/大方向的 job 占满，人的活照样排得进去 ─────────
const fullQueue = [1, 2, 3, 4].map((n) => ({
  id: `j-d${n}`,
  kind: 'direction',
  directionId: 'd-9',
  at: NOW - 5 * MIN,
  executor: 'host',
}));
writeBoard(
  makeBoard(
    [{ id: 'f-2', title: '人的活', status: 'open', lane: 'human', sessionId: 's-2', createdAt: 1, updatedAt: NOW, lastJudgeAt: 0 }],
    fullQueue,
    {
      seen: { 'f-2': { seq: 5, at: NOW - 1000, matched: true, score: 9, hits: ['命中'], why: '' } },
      runs: { 'f-2': { at: [], lastKind: '', lastGeneration: 0, lastResult: '', nextAt: 0 } },
    },
  ),
);
__tick(NOW);
board = readBoard();
const rejudged = (board.sched.jobs || []).filter((job) => job.kind === 'rejudge' && job.itemId === 'f-2');
ok(rejudged.length === 1, '队列里已有 4 条 direction 时，人的 rejudge 仍能排进去', `实际 ${rejudged.length}`);
ok((board.sched.jobs || []).length === 5, '原有 4 条 direction 一条没丢', `实际 ${(board.sched.jobs || []).length}`);

try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* Windows 上偶发删不掉，无妨 */
}
console.log(`\n${pass} passed`);
