/**
 * f-130 单测：auto 派发前的会话健康检查 + 换会话时重建基线。
 *
 * 跑法：node test/sched-rehome.mjs
 * 约定：DSH_HOME 先指向临时目录（这两个函数只改内存里的 board，不落盘；
 * 但 index.js 顶层会读 homeDir，还是先设好，别让它摸到真账本）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rehome-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { sessionHealth as __health, rehomeDeadSession as __rehome, sessionFresh as __fresh, shouldRehome as __decide, autoTargetSession as __target };\n`,
  'utf8',
);

const { __health, __rehome, __fresh, __decide, __target } = await import(copyPath.href);

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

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

const makeBoard = (seenAt) => ({
  version: 1,
  seq: 10,
  items: [
    { id: 'f-9', title: '测试条目', status: 'open', lane: 'auto', directionId: 'd-2', sessionId: 'session-old', createdAt: 1, updatedAt: 1 },
  ],
  directions: [{ id: 'd-2', title: 'x', prompt: 'p', enabled: true, hostSessionId: 'session-dir', schedule: { type: 'interval', intervalMin: 60 } }],
  sched: {
    jobs: [],
    runs: {},
    seen: { 'f-9': { seq: 300, at: seenAt, score: 0, hits: [], matched: false, why: '基线' } },
  },
  actions: [],
});

// 1) 7 小时没产出 → 不健康
let board = makeBoard(NOW - 7 * HOUR);
let health = __health(board, board.items[0], NOW);
ok(health.ok === false && /7 小时/.test(health.why), `7 小时没产出判不健康（${health.why}）`);

// 2) 1 小时前有产出 → 健康，seq 带回来
board = makeBoard(NOW - 1 * HOUR);
health = __health(board, board.items[0], NOW);
ok(health.ok === true && health.seq === 300, '1 小时前有产出判健康');

// 3) 完全没有记录 → 不健康（新条目第一次不换）
board = makeBoard(NOW);
delete board.sched.seen['f-9'];
health = __health(board, board.items[0], NOW);
ok(health.ok === false && /没有任何回答记录/.test(health.why), '无 seen 记录判不健康');

// 4) 没有 sessionId → 不健康
board = makeBoard(NOW - HOUR);
health = __health(board, { id: 'f-9', sessionId: '' }, NOW);
ok(health.ok === false && /没有会话归属/.test(health.why), '没有会话归属判不健康');

// 5) 换会话：sessionId 切过去、基线归零、日志留痕
board = makeBoard(NOW - 7 * HOUR);
const moved = __rehome(board, board.items[0], 'session-new', '会话 7 小时没有产出', NOW);
ok(moved && moved.from === 'session-old' && moved.to === 'session-new', '返回 from/to');
ok(board.items[0].sessionId === 'session-new', '条目的 sessionId 已切到新会话');
const mark = board.sched.seen['f-9'];
ok(mark.seq === 0 && mark.at === 0 && /重置基线/.test(mark.why), 'seen 基线归零并写明原因');
const logged = (board.actions || []).find((entry) => entry.type === 'auto-rehomed');
ok(Boolean(logged) && logged.from === 'session-old' && logged.to === 'session-new', 'auto-rehomed 落日志（带 from/to）');

// 6) 条目不存在 → 返回 null，且不落日志
board = makeBoard(NOW - 7 * HOUR);
const before = (board.actions || []).length;
const none = __rehome(board, { id: 'f-none' }, 'session-new', 'x', NOW);
ok(none === null && (board.actions || []).length === before, '条目不存在时不写日志、返回 null');

// 7) 新会话 id 为空 → 不做半成品改动
board = makeBoard(NOW - 7 * HOUR);
const empty = __rehome(board, board.items[0], '   ', 'x', NOW);
ok(empty === null && board.items[0].sessionId === 'session-old', '新会话为空时原样不动');

// 8) sessionFresh：会话文件最近有没有在长（lookup 注入，不碰真 ~/.dsh/sessions）
const probe = path.join(home, 'probe.jsonl.zstd');
fs.writeFileSync(probe, 'x');
const lookup = () => probe;
fs.utimesSync(probe, new Date(NOW - 1 * HOUR), new Date(NOW - 1 * HOUR));
ok(__fresh('s1', NOW, lookup).ok === true, '1 小时前更新过的会话文件判活');
fs.utimesSync(probe, new Date(NOW - 7 * HOUR), new Date(NOW - 7 * HOUR));
const staleFresh = __fresh('s1', NOW, lookup);
ok(staleFresh.ok === false && /7 小时/.test(staleFresh.why), `7 小时没更新的会话文件判死（${staleFresh.why}）`);
ok(__fresh('s2', NOW, () => '').ok === false && /找不到/.test(__fresh('s2', NOW, () => '').why), '找不到会话文件判死');

// 9) shouldRehome：两个信号一起判，别把活从「还活着的会话」里抢走
//    a) 有回答 → 不换
board = makeBoard(NOW - 1 * HOUR);
fs.utimesSync(probe, new Date(NOW - 7 * HOUR), new Date(NOW - 7 * HOUR));
ok(__decide(board, board.items[0], 'session-old', NOW, lookup).rehome === false, '有回答时不换会话');

//    b) 没回答，但会话文件还在长（人/机器在里面忙别的）→ 不换
board = makeBoard(NOW - 7 * HOUR);
fs.utimesSync(probe, new Date(NOW - 1 * HOUR), new Date(NOW - 1 * HOUR));
const keep = __decide(board, board.items[0], 'session-old', NOW, lookup);
ok(keep.rehome === false && keep.health.ok === false && keep.fresh.ok === true, '没回答但会话文件还在长 → 不换');

//    c) 没回答 + 会话文件也不长（死会话）→ 换
fs.utimesSync(probe, new Date(NOW - 7 * HOUR), new Date(NOW - 7 * HOUR));
const dead = __decide(board, board.items[0], 'session-old', NOW, lookup);
ok(dead.rehome === true && /7 小时/.test(dead.health.why) && /7 小时/.test(dead.fresh.why), '死会话 → 换');

//    d) 找不到会话文件（会话被删）→ 换
ok(__decide(board, board.items[0], 'session-old', NOW, () => '').rehome === true, '会话文件不存在 → 换');

// 10) autoTargetSession（真派发链路）：死会话 → 建新方向会话 + 换会话 + 落盘 + 留痕
const boardFile = path.join(home, 'focus-board', 'board.json');
const writeBoard = (b) => fs.writeFileSync(boardFile, JSON.stringify(b, null, 2), 'utf8');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
let created = 0;
const fakeController = {
  create: async () => {
    created += 1;
    return { sessionId: 'session-newdir' };
  },
};

board = makeBoard(NOW - 7 * HOUR);
writeBoard(board);
const planDead = await __target(fakeController, board, board.items[0], 'session-old', NOW);
ok(Boolean(planDead.rehome) && planDead.sessionId === 'session-newdir', '死会话 → 换到新建的方向会话');
const afterDead = readBoard();
ok(afterDead.items[0].sessionId === 'session-newdir', '换会话已落盘（items.sessionId）');
ok(afterDead.directions[0].hostSessionId === 'session-newdir', '新方向会话 id 已落盘（directions.hostSessionId）');
ok(afterDead.sched.seen['f-9'].seq === 0 && /重置基线/.test(afterDead.sched.seen['f-9'].why), '换会话后基线已归零');
const loggedTypes = (afterDead.actions || []).map((entry) => entry.type);
ok(loggedTypes.includes('auto-rehomed') && loggedTypes.includes('direction-session-rebuild'), '换会话与建会话都留痕');

// 11) 有回答 → 原样返回，不建会话、不写盘
board = makeBoard(NOW - 1 * HOUR);
writeBoard(board);
created = 0;
const planOk = await __target(fakeController, board, board.items[0], 'session-old', NOW);
ok(!planOk.rehome && planOk.sessionId === 'session-old' && created === 0, '有回答 → 不换也不建会话');

// 12) 没回答但会话文件还在长 → 不换（别把活从活会话里抢走）
board = makeBoard(NOW - 7 * HOUR);
writeBoard(board);
fs.utimesSync(probe, new Date(NOW - 1 * HOUR), new Date(NOW - 1 * HOUR));
created = 0;
const planLive = await __target(fakeController, board, board.items[0], 'session-old', NOW, lookup);
ok(!planLive.rehome && planLive.sessionId === 'session-old' && created === 0, '活会话（文件在长）→ 不抢走也不建会话');

// 13) 会话死了、但没有归属的大方向 → skipped（出队，不硬发）
board = makeBoard(NOW - 7 * HOUR);
delete board.items[0].directionId;
writeBoard(board);
const planOrphan = await __target(fakeController, board, board.items[0], 'session-old', NOW);
ok(!planOrphan.rehome && /没有归属的大方向/.test(String(planOrphan.skipped || '')), '没有可换的方向 → skipped');

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
