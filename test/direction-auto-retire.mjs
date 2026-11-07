/**
 * f-528 单测：大方向「机器自己退役」—— 候选持续 24h 才动手，停用 / 候选态一律不动。
 *
 * 跑法：node test/direction-auto-retire.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 先指向临时目录，
 * 账本全落在里面，跑完即弃，一个字节都不碰真 board.json。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-auto-retire-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-copy-auto-retire-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  autoRetireDirections as __autoRetire,
  publicDirections as __public,
  RETIRE_AUTO_AFTER_MS as __afterMs,
};
`,
  'utf8',
);
const { __autoRetire, __public, __afterMs } = await import(copyPath.href);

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

const now = Date.now();
const DAY = 86400000;
const cwd = process.cwd();
const makeDir = (over = {}) => ({
  id: 'd-1',
  title: '测试方向',
  prompt: 'p',
  status: 'active',
  enabled: true,
  cwd,
  createdAt: now - 20 * DAY,
  ...over,
});
const item = (id, status, daysAgo, directionId = 'd-1') => ({
  id,
  status,
  directionId,
  createdAt: now - (daysAgo + 1) * DAY,
  updatedAt: now - daysAgo * DAY,
});
const done = (n, daysAgo) => Array.from({ length: n }, (_, i) => item(`f-${i + 1}`, 'done', daysAgo));
const boardWith = (dirs, items) => ({ seq: 0, dirSeq: 2, items, directions: dirs, sched: {}, actions: [] });

ok(__afterMs === 24 * 60 * 60 * 1000, '确认窗口是 24 小时');

// 1) 第一次看到候选：只记时间，不退役
const board = boardWith([makeDir()], done(4, 10));
const r1 = __autoRetire(board, now);
ok(r1.length === 0, '首次候选不退役');
ok(board.directions[0].status === 'active', '首次候选后方向仍 active');
ok(Number(board.sched.retireCandidateSeen['d-1'] || 0) === now, '候选起点记进 sched.retireCandidateSeen');
const log1 = (board.actions || []).filter((a) => a.type === 'direction-auto-retired');
ok(log1.length === 0, '首次候选没有 auto-retired 留痕');

// 2) 12 小时后再跑：还没到 24h，仍不动
const board2 = boardWith([makeDir()], done(4, 10));
board2.sched = { retireCandidateSeen: { 'd-1': now - 12 * 3600000 } };
const r2 = __autoRetire(board2, now);
ok(r2.length === 0 && board2.directions[0].status === 'active', '12 小时内不退役');
ok(Number(board2.sched.retireCandidateSeen['d-1'] || 0) === now - 12 * 3600000, '未到点时不清掉起点');

// 3) 25 小时后再跑：机器自己退役 + 留痕 + 运行记录 + 清掉起点
const board3 = boardWith([makeDir()], done(4, 10));
board3.sched = { retireCandidateSeen: { 'd-1': now - 25 * 3600000 } };
const r3 = __autoRetire(board3, now);
ok(r3.length === 1 && r3[0] === 'd-1', '候选持续 24h 后自动退役');
ok(board3.directions[0].status === 'retired' && board3.directions[0].enabled === false, '方向变成已退役且停用');
ok(Number(board3.directions[0].retiredAt || 0) === now, 'retiredAt 记下时刻');
const log3 = (board3.actions || []).filter((a) => a.type === 'direction-auto-retired');
ok(log3.length === 1 && log3[0].actor === 'machine', '动作日志记 direction-auto-retired（actor=machine）');
const run3 = (board3.directions[0].runs || []).find((run) => run.kind === 'retired');
ok(Boolean(run3) && /机器自动退役/.test(run3.note || ''), '运行记录里能看到「机器自动退役」及判据');
ok(!board3.sched.retireCandidateSeen['d-1'], '退役后清掉候选起点');

// 4) 停用方向不自动退役（那是人自己的意图）
const board4 = boardWith([makeDir({ enabled: false, status: 'paused' })], done(4, 10));
board4.sched = { retireCandidateSeen: { 'd-1': now - 25 * 3600000 } };
const r4 = __autoRetire(board4, now);
ok(r4.length === 0 && board4.directions[0].status !== 'retired', '停用方向不自动退役');
ok(!board4.sched.retireCandidateSeen['d-1'], '停用方向的候选起点被清掉');

// 5) 候选态（proposed）不自动退役
const board5 = boardWith([makeDir({ status: 'proposed', enabled: false })], done(4, 10));
board5.sched = { retireCandidateSeen: { 'd-1': now - 25 * 3600000 } };
const r5 = __autoRetire(board5, now);
ok(r5.length === 0, 'proposed 不自动退役');

// 6) 有一半条目又被拉回 doing：候选不成立，起点清掉、下一轮重新计
const board6 = boardWith(
  [makeDir()],
  [...done(4, 10), item('f-99', 'doing', 10)],
);
board6.sched = { retireCandidateSeen: { 'd-1': now - 25 * 3600000 } };
const r6 = __autoRetire(board6, now);
ok(r6.length === 0 && board6.directions[0].status === 'active', '有未收尾条目不退役');
ok(!board6.sched.retireCandidateSeen['d-1'], '候选失效后清掉起点');

// 7) 已删掉的方向不占着这张表
const board7 = boardWith([], []);
board7.sched = { retireCandidateSeen: { 'd-gone': now - 25 * 3600000 } };
__autoRetire(board7, now);
ok(!board7.sched.retireCandidateSeen['d-gone'], '不存在方向的候选起点被清掉');

// 8) 面板：候选 + 起点 → autoRetireAt（人看见的是倒计时，不是按钮）
const board8 = boardWith([makeDir()], done(4, 10));
board8.sched = { retireCandidateSeen: { 'd-1': now - 3 * 3600000 } };
const rows = __public(board8, now);
ok(rows.length === 1 && rows[0].retire.candidate === true, '面板行仍是候选');
ok(Number(rows[0].retire.autoRetireAt || 0) === now - 3 * 3600000 + __afterMs, '面板带出 autoRetireAt = 起点 + 24h');

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
