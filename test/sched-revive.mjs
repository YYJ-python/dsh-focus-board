/**
 * f-61 单测：机机条目「复活」通道。
 *
 * 跑法（shell 恢复后）：node test/sched-revive.mjs
 * 约定（skill dsh-plugin-testing）：DSH_HOME 先指向临时目录，真 board.json 一个字节都不碰。
 * 内部函数没导出，所以把 index.js 复制到 test/.tmp/ 再追加一行导出（跑完即弃，别提交副本）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-revive-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\n` +
    'export { reviveIdleStoppedItems as __revive, schedReport as __report, AUTO_IDLE_STOP as __idleStop };\n',
  'utf8',
);

const { __revive, __report, __idleStop } = await import(copyPath.href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const writeBoard = (board) => fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');

const item = (id, extra) => ({
  id,
  title: `测试 ${id}`,
  status: 'blocked',
  lane: 'auto',
  directionId: 'd-2',
  sessionId: 'session-test',
  createdAt: 1,
  updatedAt: 1,
  next: '测试用',
  ...extra,
});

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

// 一条 direction job，assigned 给 d-2；items 的 createdAt 都早于 job.at，避免被 auto-tag 顺带改写。
const directionJob = (id) => ({ id, kind: 'direction', directionId: 'd-2', at: 1000, executor: 'client' });

writeBoard({
  version: 1,
  seq: 200,
  directions: [],
  items: [
    item('f-100', {}), // 该复活：blocked + autoIdle 到顶 + 本方向 + 没复活过
    item('f-101', {}), // 不该复活：autoIdle=0（不是空转停的）
    item('f-102', { revives: 2 }), // 不该复活：已用满 2 次
    item('f-103', { lane: 'human' }), // 不该复活：人机车道
    item('f-104', { directionId: 'd-3' }), // 不该复活：别的方向
  ],
  sched: {
    jobs: [directionJob('j-9')],
    runs: {
      'f-100': { autoIdle: 5, autoGeneration: 300, autoRounds: 3, autoNextAt: 9e15, lastResult: 'done:host-auto:x' },
      'f-101': { autoIdle: 0, autoGeneration: 300, autoRounds: 1 },
      'f-102': { autoIdle: 5, autoGeneration: 300, autoRounds: 1 },
      'f-103': { autoIdle: 5, autoGeneration: 300, autoRounds: 1 },
      'f-104': { autoIdle: 5, autoGeneration: 300, autoRounds: 1 },
    },
  },
});

// 1) 方向一轮 done → 只复活 f-100
let result = __report('j-9', 'done', 'host:session-test');
let board = readBoard();
const byId = (id) => board.items.find((entry) => entry.id === id);
ok(Array.isArray(result.revived) && result.revived.length === 1 && result.revived[0] === 'f-100', '只复活该复活的那一条');
ok(byId('f-100').status === 'open', '复活后 status=open');
ok(byId('f-100').revives === 1, 'revives 记 1 次');
const revivedRun = board.sched.runs['f-100'];
ok(revivedRun.autoIdle === 0, 'autoIdle 清零');
ok(revivedRun.autoGeneration === 0, 'autoGeneration 清零（放开代次闸）');
ok(revivedRun.autoRounds === 0, 'autoRounds 清零（否则 generation 也是 0 时立刻再判 idle）');
ok(revivedRun.autoNextAt === 0, 'autoNextAt 清零');
ok(byId('f-101').status === 'blocked', 'autoIdle=0 的（授权/复核停的）不动');
ok(byId('f-102').status === 'blocked', 'revives 用满 2 次的不再复活');
ok(byId('f-103').status === 'blocked', '人机车道的条目不动');
ok(byId('f-104').status === 'blocked', '别的方向的条目不动');
ok(
  Array.isArray(board.actions) && board.actions.some((entry) => entry.type === 'auto-revived'),
  'actions 里留了 auto-revived',
);
ok(board.sched.jobs.every((job) => job.id !== 'j-9'), 'direction job 已出队');

// 2) 复活后再停一次、revives 已用满 → 不再复活
board = readBoard();
board.items.find((entry) => entry.id === 'f-100').status = 'blocked';
board.items.find((entry) => entry.id === 'f-100').revives = 2;
board.sched.jobs = [directionJob('j-10')];
board.sched.runs['f-100'] = { autoIdle: 3, autoGeneration: 9, autoRounds: 2 };
writeBoard(board);
result = __report('j-10', 'done', 'host:session-test');
board = readBoard();
ok((result.revived || []).length === 0 && board.items.find((entry) => entry.id === 'f-100').status === 'blocked', 'revives 封顶后不再复活');

// 3) 方向那一轮没成（failed）→ 不复活
board = readBoard();
board.items.find((entry) => entry.id === 'f-100').revives = 0;
board.items.find((entry) => entry.id === 'f-100').status = 'blocked';
board.sched.jobs = [directionJob('j-11')];
board.sched.runs['f-100'] = { autoIdle: 2, autoGeneration: 9, autoRounds: 2 };
writeBoard(board);
result = __report('j-11', 'failed', 'boom');
ok((result.revived || []).length === 0 && readBoard().items.find((entry) => entry.id === 'f-100').status === 'blocked', '方向失败时不复活');

// 3b) 走宿主原生「自动化任务」投递（scheduled）同样算成功 → 也要复活
board = readBoard();
board.items.find((entry) => entry.id === 'f-100').revives = 0;
board.items.find((entry) => entry.id === 'f-100').status = 'blocked';
board.sched.jobs = [directionJob('j-12')];
board.sched.runs['f-100'] = { autoIdle: 5, autoGeneration: 9, autoRounds: 2 };
writeBoard(board);
result = __report('j-12', 'scheduled', 'schedule:schedule-x');
board = readBoard();
ok(
  (result.revived || []).length === 1 && board.items.find((entry) => entry.id === 'f-100').status === 'open',
  'scheduled 投递也算成功并复活',
);

// 4) 常量对齐：判死阈值必须和调度器用的是同一个（2026-11-05 起是 5，旧断言写 2 已过期）
ok(__idleStop === 5, `AUTO_IDLE_STOP 是 5（实际 ${__idleStop}）`);

// 5) 没有匹配条目时安静返回空数组
writeBoard({ version: 1, seq: 1, directions: [], items: [], sched: { jobs: [], runs: {} } });
ok(__revive(readBoard(), 'd-2').length === 0, '没有可复活的条目时返回空数组');

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
