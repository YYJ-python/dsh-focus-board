/**
 * f-634 单测：「换路子」必须真的换一个可观测的参数，不能只改 item.next 文案。
 *
 * 实证：空转 Top5 全是 `idle≥3 ⚠ 该换路子`（f-560×16 / f-626×9），但 switchRoute 分支只写
 * autoIdle/autoNextAt/item.next —— sessionId 一个没动，下一轮还是同一条路。
 *
 * 判据（真 schedTick，超焦 idle=5 触发 switchRoute）：
 *   ① 机器自己建的会话 → item.sessionId 清空、run.autoPrevSessionId 记旧值、
 *      autoGeneration 归零、autoSwitches +1、logAction payload 里 switched='session'；
 *   ② 人的会话（被机机借用）→ sessionId **不动**（机器不改人的线程），switched='none'；
 *   ③ 两种情况 idle 都不清零（f-565 的口径保持）。
 *
 * 跑法：node test/sched-switch-route.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-switch-route-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-switch-route-${process.pid}.mjs`, tmpDir);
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

const scenario = (sessionId, machineSessions) => {
  const item = {
    id: 'f-s',
    title: '换路子测试',
    status: 'open',
    lane: 'auto',
    directionId: 'd-t',
    sessionId,
    createdAt: now - 3600000,
    updatedAt: now - 30 * 60000,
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
        superFocus: { id: 'f-s', by: 'human' }, // 让它是超焦（switchRoute 只对超焦生效）
        runs: {
          'f-s': {
            autoRounds: 6,
            autoIdle: 5, // 到 switchRoute 档
            autoGeneration: 10,
            autoSessionId: sessionId,
            autoSentAt: now - 60 * 60000,
            autoNextAt: 0,
            autoUpdatedAt: Number(item.updatedAt || 0),
            autoSig: __sig(item),
          },
        },
        seen: { 'f-s': { seq: 10, at: now - 30 * 60000 } },
        machineSessions,
        autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 },
        lastTick: 0,
      },
      actions: [],
    }),
    'utf8',
  );
  __tick(now);
  return JSON.parse(fs.readFileSync(boardFile, 'utf8'));
};

const switchAction = (board) =>
  (board.actions || []).filter((a) => String(a.type || '').includes('super-idle-switch')).slice(-1)[0] || null;

// ① 机器建的会话 → 真的交还重选
{
  const board = scenario('session-machine', { 'session-machine': { at: now - 3600000, origin: 'machine' } });
  const item = board.items[0];
  const run = board.sched.runs['f-s'] || {};
  const act = switchAction(board);
  ok(Boolean(act), '机器会话：触发了 super-idle-switch');
  ok(String(item.sessionId || '') === '', '机器会话：sessionId 被清空（下一轮重选）', String(item.sessionId));
  ok(String(run.autoPrevSessionId || '') === 'session-machine', '机器会话：autoPrevSessionId 记下旧值', String(run.autoPrevSessionId));
  ok(Number(run.autoGeneration) === 0, '机器会话：autoGeneration 归零待重对齐', String(run.autoGeneration));
  ok(Number(run.autoSwitches) === 1, '机器会话：autoSwitches 计数 +1', String(run.autoSwitches));
  ok(Number(run.autoIdle) >= 5, '机器会话：idle 不清零（单调不减，f-565 口径）', String(run.autoIdle));
  ok(act && act.switched === 'session', '机器会话：payload 里 switched=session', act && act.switched);
  ok(act && String(act.prevSessionId || '').startsWith('session-machine'), '机器会话：payload 里带旧会话', act && act.prevSessionId);
  ok(/已把机器会话交还重选/.test(String(item.next || '')), '机器会话：next 写清换了什么', item.next);
}

// ② 人的会话（被借用）→ 不动人的线程
{
  const board = scenario('session-human', {});
  const item = board.items[0];
  const run = board.sched.runs['f-s'] || {};
  const act = switchAction(board);
  ok(String(item.sessionId || '') === 'session-human', '人的会话：sessionId 保持不动', String(item.sessionId));
  ok(Number(run.autoIdle) >= 5, '人的会话：idle 不清零（单调不减）', String(run.autoIdle));
  ok(act && act.switched === 'none', '人的会话：payload 里 switched=none', act && act.switched);
  ok(/人的会话/.test(String(item.next || '')), '人的会话：next 说明为什么不换会话', item.next);
}

console.log(`\n${pass} passed`);
