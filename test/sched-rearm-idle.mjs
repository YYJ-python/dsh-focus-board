/**
 * f-605 单测：派发时「空转代次」只在实质进展时清零。
 *
 * 实证：f-576（超焦）waste.recent 占 11/20，idle 序列 3→1→2→1→2→3→1（21:58~22:10）。
 * f-565 修的是换路子分支清零；这里修的是**派发分支**：会话扫描代次前进（会话又说了话）
 * 也会走到派发，派发时把 autoIdle 清零 → 退避永远升不上去。
 *
 * 判据（真 schedTick）：
 *   ① 代次前进但无实质进展 → 仍派（会话有活动），但 autoIdle **不被清零**（保留旧值）；
 *   ② 有实质进展（status 变）→ autoIdle 归零；
 *   ③ 首轮（autoRounds=0）→ autoIdle 归零（没有历史可保留）；
 *   ④ 老 run 没有 autoSig 时不崩、按 rewritten 口径判断。
 *
 * 跑法：node test/sched-rearm-idle.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rearm-idle-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-rearm-idle-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { schedTick as __tick, itemSubstanceSig as __sig };\n`,
  'utf8',
);
const { __tick, __sig } = await import(`${copyPath.href}?t=${Date.now()}`);

const boardFile = path.join(home, 'focus-board', 'board.json');
const now = Date.now();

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

const item = (extra = {}) => ({
  id: 'f-r',
  title: '测试条目',
  status: 'open',
  lane: 'auto',
  directionId: 'd-t',
  sessionId: 'session-r',
  createdAt: now - 3600000,
  updatedAt: now - 60000,
  plan: [{ title: '第一步', state: 'todo' }],
  notes: [],
  conclusion: '',
  artifacts: [],
  ...extra,
});

const writeBoard = (it, run, seen = {}) =>
  fs.writeFileSync(
    boardFile,
    JSON.stringify(
      {
        version: 1,
        seq: 1,
        items: [it],
        directions: [{ id: 'd-t', title: '测试方向', enabled: true, workspace: process.cwd() }],
        sched: {
          enabled: true,
          jobs: [],
          runs: { [it.id]: run },
          autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 },
          lastTick: 0,
          seen,
          superFocus: { id: 'f-human', by: 'human' },
        },
        actions: [],
      },
      null,
      2,
    ),
    'utf8',
  );
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const jobs = () => (readBoard().sched.jobs || []).filter((j) => j.kind === 'auto');
const runOf = () => readBoard().sched.runs['f-r'] || {};

// ① 代次前进但无实质进展：仍派，但 idle 保留 3
{
  const it = item();
  writeBoard(
    it,
    {
      autoRounds: 2,
      autoIdle: 3,
      autoGeneration: 0,
      autoSentAt: now - 5 * 60000,
      autoNextAt: 0,
      autoUpdatedAt: Number(it.updatedAt || 0),
      autoSig: __sig(it),
    },
    { 'f-r': { seq: 7 } }, // 扫描代次 7 > autoGeneration 0
  );
  __tick(now);
  ok(jobs().length === 1, '代次前进 → 仍派一轮（会话有活动）', `实派 ${jobs().length}`);
  ok(Number(runOf().autoIdle) === 3, '派发时 idle 不被清零（保留 3）', `实际 ${runOf().autoIdle}`);
}

// ② 有实质进展（status 变）→ idle 归零
{
  const base = item();
  writeBoard(
    { ...base, status: 'doing' },
    {
      autoRounds: 2,
      autoIdle: 3,
      autoGeneration: 0,
      autoSentAt: now - 5 * 60000,
      autoNextAt: 0,
      autoUpdatedAt: Number(base.updatedAt || 0),
      autoSig: __sig(base),
    },
  );
  __tick(now);
  ok(jobs().length === 1, '实质进展 → 派一轮');
  ok(Number(runOf().autoIdle) === 0, '实质进展 → idle 归零', `实际 ${runOf().autoIdle}`);
}

// ③ 首轮（autoRounds=0）→ idle 归零
{
  const it = item();
  writeBoard(it, { autoRounds: 0, autoIdle: 4, autoGeneration: 0, autoSentAt: 0, autoNextAt: 0 });
  __tick(now);
  ok(jobs().length === 1, '首轮 → 派一轮');
  ok(Number(runOf().autoIdle) === 0, '首轮 → idle 归零（没有历史可保留）', `实际 ${runOf().autoIdle}`);
}

// ④ 老 run 没有 autoSig：不崩，按 rewritten 口径
{
  const it = item();
  writeBoard(it, {
    autoRounds: 2,
    autoIdle: 2,
    autoGeneration: 0,
    autoSentAt: now - 5 * 60000,
    autoNextAt: 0,
    autoUpdatedAt: Number(it.updatedAt || 0) - 1000, // updatedAt 更新过 → 老口径算进展
  });
  let threw = null;
  try {
    __tick(now);
  } catch (error) {
    threw = error;
  }
  ok(!threw, '老 run（无 autoSig）不崩', threw && threw.message);
  ok(Number(runOf().autoIdle) === 0, '老 run 按 rewritten 口径算进展 → idle 归零', `实际 ${runOf().autoIdle}`);
}

console.log(`\n${pass} passed`);
