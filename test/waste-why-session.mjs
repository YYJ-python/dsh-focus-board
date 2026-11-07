/**
 * f-633 单测：空转归因要分清「没有会话」与「人的会话被机机借用」。
 *
 * 实证：空转归因出现「无机器会话 15 / 会话还在跑上一轮 5」，但 `markMachineSession`（index.js:228）
 * 只登记插件自己 create 出来的会话；人的对话被机机车道借用（f-560：有 sessionId 但不在
 * machineSessions 里）也被记成 no-session，于是 15/20 样本指向一个不是缺陷的状态。
 *
 * 判据（真 schedTick）：
 *   ① 条目没有 sessionId → why=no-session（真缺陷）
 *   ② 有 sessionId 但不在 machineSessions → why=human-session（正常）
 *   ③ 在 machineSessions 且会话在本轮派发后没活跃 → why=session-busy
 *   ④ 在 machineSessions 且派发后活跃过 → why=session-silent
 *
 * 跑法：node test/waste-why-session.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-why-session-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-why-session-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { schedTick as __tick, itemSubstanceSig as __sig };\n`,
  'utf8',
);
const { __tick, __sig } = await import(`${copyPath.href}?t=${Date.now()}`);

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
const boardFile = path.join(home, 'focus-board', 'board.json');
const ago = 30 * 60000;

const runOnce = (sessionId, machineSessions, sessionAt) => {
  const item = {
    id: 'f-w',
    title: '归因测试',
    status: 'open',
    lane: 'auto',
    directionId: 'd-t',
    sessionId,
    createdAt: now - 3600000,
    updatedAt: now - ago, // 派发后没被改写
    plan: [{ title: '第一步', state: 'todo' }],
    notes: [],
    conclusion: '',
    artifacts: [],
  };
  fs.writeFileSync(
    boardFile,
    JSON.stringify({
      version: 1,
      seq: 1,
      items: [item],
      directions: [{ id: 'd-t', title: '测试方向', enabled: true, workspace: process.cwd() }],
      sched: {
        enabled: true,
        jobs: [],
        runs: {
          'f-w': {
            autoRounds: 2,
            autoIdle: 1,
            autoGeneration: 10,
            autoSessionId: sessionId, // 会话没换
            autoSentAt: now - ago,
            autoNextAt: 0,
            autoUpdatedAt: Number(item.updatedAt || 0),
            autoSig: __sig(item),
          },
        },
        seen: { 'f-w': { seq: 10, at: now - ago } },
        machineSessions,
        autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 },
        lastTick: 0,
        superFocus: { id: 'f-human', by: 'human' },
      },
      actions: [],
    }),
    'utf8',
  );
  __tick(now);
  const board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  const rows = (board.sched.waste && board.sched.waste.recent) || [];
  const mine = rows.filter((r) => r.itemId === 'f-w');
  return mine.length ? mine[mine.length - 1].why : '(没记样本)';
};

// ① 没有会话归属
ok(runOnce('', {}, 0) === 'no-session', '无 sessionId → no-session', runOnce('', {}, 0));

// ② 有会话但不是机器建的（人的对话被借用）
{
  const why = runOnce('session-human', {}, 0);
  ok(why === 'human-session', '有 sessionId 但非机器建 → human-session', why);
}

// ③ 机器建的会话，派发后没活跃
{
  const why = runOnce('session-machine', { 'session-machine': { at: now - 2 * ago, origin: 'machine' } }, 0);
  ok(why === 'session-busy', '机器会话且派发后没活跃 → session-busy', why);
}

// ④ 机器建的会话，派发后活跃过（但账本没改）
{
  const why = runOnce('session-machine', { 'session-machine': { at: now - 60000, origin: 'machine' } }, 0);
  ok(why === 'session-silent', '机器会话且派发后活跃 → session-silent', why);
}

console.log(`\n${pass} passed`);
