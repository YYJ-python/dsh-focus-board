/**
 * f-620 单测：会话换绑/轮换后，空转判定不能把「换了会话」读成「没扫描」。
 *
 * 实证：f-560 连出 3 条 no-scan，但 run.autoGeneration=8133 而 sched.seen['f-560'].seq=377 ——
 * 某次派发后会话被换绑（f-616 超焦会话按体积轮换 / auto-rehomed 14 次），新会话序号从小值重数，
 * `generation < lastGeneration` 就被读成「扫描没跟上」，从此每轮都记 no-scan。
 *
 * 判据（真 schedTick）：
 *   ① 会话换绑 + 序号回落 → 记 why=session-switched、kind≠no-scan，autoGeneration 对齐到新序号；
 *   ② 换绑这一轮 idle 不清零（换会话不是进展）；
 *   ③ 会话没换 + 序号回落 → 仍是 no-scan（老口径不误伤）；
 *   ④ 留痕 auto-session-switched 出现在 actions 里。
 *
 * 跑法：node test/sched-session-switch.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-session-switch-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-session-switch-${process.pid}.mjs`, tmpDir);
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

const makeItem = (sessionId) => ({
  id: 'f-sw',
  title: '换绑测试',
  status: 'open',
  lane: 'auto',
  directionId: 'd-t',
  sessionId,
  createdAt: now - 3600000,
  updatedAt: now - 900000, // 15 分钟前，且没有新 note → 没被改写
  plan: [{ title: '第一步', state: 'todo' }],
  notes: [],
  conclusion: '',
  artifacts: [],
});

const writeBoard = (it, run, seenSeq) =>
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
          seen: { [it.id]: { seq: seenSeq, at: now - 3600000 } },
          autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 },
          lastTick: 0,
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
const lastWaste = () => {
  const rows = readBoard().sched.waste && readBoard().sched.waste.recent;
  return Array.isArray(rows) && rows.length ? rows[rows.length - 1] : null;
};
const ago = 30 * 60000;

// ① + ② + ④ 会话被换绑（run 里记的是旧会话），序号从 8133 回落到 377
{
  const it = makeItem('session-NEW');
  writeBoard(
    it,
    {
      autoRounds: 3,
      autoIdle: 2,
      autoGeneration: 8133,
      autoSessionId: 'session-OLD',
      autoSentAt: now - ago,
      autoNextAt: 0,
      autoUpdatedAt: Number(it.updatedAt || 0),
      autoSig: __sig(it),
    },
    377,
  );
  __tick(now);
  const board = readBoard();
  const run = board.sched.runs['f-sw'] || {};
  const row = lastWaste();
  ok(Boolean(row), '换绑：记了一笔空转样本（这一轮确实没产出）');
  ok(row && row.why === 'session-switched', '换绑：why=session-switched', row && row.why);
  ok(row && row.kind !== 'no-scan', '换绑：不再误判成 no-scan', row && row.kind);
  ok(Number(run.autoGeneration) === 377, '换绑：autoGeneration 对齐到新会话序号 377', String(run.autoGeneration));
  ok(String(run.autoSessionId) === 'session-NEW', '换绑：记下新会话 id', String(run.autoSessionId));
  ok(Number(run.autoIdle) === 3, '换绑：idle 照常 +1（换会话不等于有进展）', String(run.autoIdle));
  const logged = (board.actions || []).some((a) => String(a.type || a.kind || a.action || '').includes('auto-session-switched'));
  ok(logged, '换绑：留痕 auto-session-switched', JSON.stringify((board.actions || []).slice(-1)));
}

// ③ 会话没换 + 序号回落 → 仍是 no-scan
{
  const it = makeItem('session-SAME');
  writeBoard(
    it,
    {
      autoRounds: 3,
      autoIdle: 1,
      autoGeneration: 8133,
      autoSessionId: 'session-SAME',
      autoSentAt: now - ago,
      autoNextAt: 0,
      autoUpdatedAt: Number(it.updatedAt || 0),
      autoSig: __sig(it),
    },
    377,
  );
  __tick(now);
  const row = lastWaste();
  ok(row && row.kind === 'no-scan', '未换绑：序号回落仍判 no-scan', row && row.kind);
  ok(row && row.why !== 'session-switched', '未换绑：why 不是 session-switched', row && row.why);
}

console.log(`\n${pass} passed`);
