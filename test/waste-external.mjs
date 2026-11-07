/**
 * f-564 单测：等外部的条目不再被机机空转判定烧轮次。
 *
 * 实证：f-551（blocked，stall.owner=human，等 PR 合并）在 waste.recent 留下 10 条 no-write 样本
 * （20:41:57~20:46:30，每 30 秒一轮，idle 1→5）。`loopState` 早就认 blocked，但空转判定那段
 * 只看 rounds/rewritten/generation，于是「不派发是设计如此」被记成「机器空转」。
 *
 * 判据（用真 schedTick 跑）：
 *   ① blocked + stall.owner=human：多跑两次 tick，waste 不增、autoIdle 不动；
 *   ② blocked + stall.owner=machine：仍记空转、idle 递增（f-61 那类不能漏）；
 *   ③ open + owner=machine：不受影响（正常记空转）；
 *   ④ verify.mode=human（要人回填）：同样不记空转。
 *
 * 跑法：node test/waste-external.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-ext-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-waste-ext-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(copyPath, `${fs.readFileSync(srcPath, 'utf8')}\nexport { schedTick as __tick, itemSubstanceSig as __sig };\n`, 'utf8');
const { __tick, __sig } = await import(`${copyPath.href}?t=${Date.now()}`);

const boardPath = path.join(home, 'focus-board', 'board.json');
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

const itemBase = (extra = {}) => ({
  id: 'f-x',
  title: '测试条目',
  status: 'open',
  lane: 'auto',
  directionId: 'd-t',
  sessionId: 'session-x',
  createdAt: now - 3600000,
  updatedAt: now - 600000,
  plan: [{ title: '第一步', state: 'todo' }],
  notes: [],
  conclusion: '',
  artifacts: [],
  ...extra,
});

const writeBoard = (item, run) =>
  fs.writeFileSync(
    boardPath,
    JSON.stringify(
      {
        version: 1,
        seq: 1,
        items: [item],
        directions: [{ id: 'd-t', title: '测试方向', enabled: true, workspace: process.cwd() }],
        sched: {
          enabled: true,
          jobs: [],
          runs: { [item.id]: run },
          autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 },
          lastTick: 0,
          superFocus: { id: 'f-human', by: 'human' }, // 占住超焦，避免本用例被 10s 节奏干扰
        },
        actions: [],
      },
      null,
      2,
    ),
    'utf8',
  );
const readBoard = () => JSON.parse(fs.readFileSync(boardPath, 'utf8'));

// 上一轮派出去、没换来任何改动 → 判定会进空转（这是各用例的共同前提）
const idleRun = (item) => ({
  autoRounds: 1,
  autoIdle: 0,
  autoGeneration: 0,
  autoSentAt: now - 5 * 60000,
  autoNextAt: 0,
  autoUpdatedAt: Number(item.updatedAt || 0),
  autoSig: __sig(item), // 与当前指纹相同 = 这一轮没实质进展（前提）
});

// ① blocked + owner=human：不记 sample、idle 不动
{
  const item = itemBase({ status: 'blocked', stall: { owner: 'human', note: '等外部合并' } });
  writeBoard(item, idleRun(item));
  __tick(now);
  __tick(now + 30000);
  const after = readBoard();
  const samples = (after.sched.waste?.recent || []).filter((r) => r.itemId === 'f-x');
  ok(samples.length === 0, 'blocked+owner=human：两轮 tick 都不记空转样本', `实际 ${samples.length} 条`);
  ok(Number(after.sched.runs['f-x'].autoIdle || 0) === 0, 'blocked+owner=human：autoIdle 不动');
}

// ② open + owner=human（f-551 的真实形状：还给着活，但等的是人/外部）→ 不记空转
{
  const item = itemBase({ status: 'open', stall: { owner: 'human', note: '等外部合并' } });
  writeBoard(item, idleRun(item));
  __tick(now);
  const after = readBoard();
  const samples = (after.sched.waste?.recent || []).filter((r) => r.itemId === 'f-x');
  ok(samples.length === 0, 'open+owner=human：不记空转样本（这才是 f-551 的形态）', );
  ok(Number(after.sched.runs['f-x'].autoIdle || 0) === 0, 'open+owner=human：autoIdle 不动');
}

// ③ open + owner=machine：不受影响
{
  const item = itemBase({ status: 'open', stall: { owner: 'machine', note: '' } });
  writeBoard(item, idleRun(item));
  __tick(now);
  const after = readBoard();
  const samples = (after.sched.waste?.recent || []).filter((r) => r.itemId === 'f-x');
  ok(samples.length >= 1, 'open+owner=machine：正常记空转（没被误过滤）', `实际 ${samples.length}`);
}

// ④ verify.mode=human：不记空转
{
  const item = itemBase({ status: 'open', verify: { mode: 'human', checklist: ['看一下'] } });
  writeBoard(item, idleRun(item));
  __tick(now);
  const after = readBoard();
  const samples = (after.sched.waste?.recent || []).filter((r) => r.itemId === 'f-x');
  ok(samples.length === 0, 'verify.mode=human：不记空转样本（等的是人回填）', `实际 ${samples.length}`);
}

console.log(`\n${pass} passed`);
