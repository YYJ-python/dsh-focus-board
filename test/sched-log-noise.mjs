/**
 * f-129 单测：tick 心跳条件写（不许把调度证据冲掉）。
 *
 * 跑法：node test/sched-log-noise.mjs
 * 约定：DSH_HOME 先指向临时目录，真 board.json 一个字节都不碰。
 * 内部函数没导出，所以把 index.js 复制到 test/.tmp/ 再追加一行导出（跑完即弃，别提交副本）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-ticklog-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { schedTick as __tick };\n`,
  'utf8',
);

const { __tick } = await import(copyPath.href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const writeBoard = (board) => fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
const ticks = () => (readBoard().actions || []).filter((entry) => entry && entry.type === 'tick');

const T0 = 1_800_000_000_000; // 固定时刻，别依赖当前时间
writeBoard({
  version: 1,
  seq: 0,
  items: [],
  directions: [],
  sched: {
    jobs: [],
    runs: {},
    seq: 0,
    lastTick: 0,
    // 跳过自动维护 / 回答扫描这两条重路径：本用例只关心 tick 落盘
    autoAt: T0,
    scanAt: T0,
  },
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

// 1) 第一次 tick 必须写（没有历史 tick 时不许被心跳规则吞掉），且不该被标成心跳
__tick(T0);
let rows = ticks();
ok(rows.length === 1, `第一次 tick 落盘（实际 ${rows.length} 条）`);
ok(rows.length === 1 && !rows[0].tickHeartbeat, '第一次不算心跳（tickHeartbeat 不该为 true）');

// 2) 隔 61 秒、无产出的第二轮机不该写
__tick(T0 + 61 * 1000);
rows = ticks();
ok(rows.length === 1, `61 秒后的空 tick 不写（实际 ${rows.length} 条）`);

// 3) 隔 11 分钟、无产出的第三轮该写一条心跳
__tick(T0 + 61 * 1000 + 11 * 60 * 1000);
rows = ticks();
ok(rows.length === 2, `11 分钟后的空 tick 写一条心跳（实际 ${rows.length} 条）`);
ok(rows.length === 2 && rows[1].tickHeartbeat === true, '保底心跳带 tickHeartbeat 标记');

// 4) 心跳之后再 61 秒的第四次也不该写
__tick(T0 + 61 * 1000 + 11 * 60 * 1000 + 61 * 1000);
rows = ticks();
ok(rows.length === 2, `心跳后 61 秒的空 tick 又不写了（实际 ${rows.length} 条）`);

// 5) 不写 tick 日志的那些轮次，调度状态必须照样前进（不能因为省日志把 lastTick 也省了）
ok(
  readBoard().sched.lastTick === T0 + 61 * 1000 + 11 * 60 * 1000 + 61 * 1000,
  '跳过 tick 日志时 lastTick 仍照常前进',
);

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
