/**
 * f-194 回归：direction-autotune 的日志必须能证明「到底调了没调」。
 *
 * 线上问题（2026-11-06 15:21）：近 1 小时 54 条 direction-autotune，每条都是 from==to
 * （30→30、45→45）——原来先写 dir.schedule.intervalMin = target，再读它当 from。
 *
 * 这里钉三件事：
 *   1) 目标与当前一致 → 不写日志（changed=0）；
 *   2) 目标不同 → 写一条，且 from 是改之前的值、to 是新值；
 *   3) 落盘后再跑一次 → 不再重复写（说明 raw 写回真的存住了，而不是每轮都在跳）。
 *
 * 跑法：node test/direction-autotune.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-tune-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { directionAutoTune as __tune, loadBoard as __load, saveBoard as __save };\n`,
  'utf8',
);
const { __tune, __load, __save } = await import(copy.href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const T0 = 1_800_000_000_000; // 固定时刻，别依赖当前时间
const tunes = () => (__load().actions || []).filter((entry) => entry && entry.type === 'direction-autotune');

const seed = (jobs) =>
  __save({
    version: 1,
    seq: 0,
    items: [],
    directions: [
      {
        id: 'd-1',
        title: '测试方向',
        status: 'active',
        enabled: true,
        cwd: process.cwd(),
        lastRunAt: T0,
        schedule: { type: 'interval', intervalMin: 60 },
      },
    ],
    sched: { jobs, runs: {}, seq: 0, lastTick: T0, autoAt: T0, scanAt: T0 },
    actions: [],
  });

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

// 1) 空载：目标=基准=60，与当前一致 → 不写日志
seed([]);
let board = __load();
__tune(board, T0);
__save(board);
ok(tunes().length === 0, '目标与当前一致时不写日志', `实际 ${tunes().length} 条`);

// 2) 有积压（queued>=2）→ 收紧到 30：from 必须是改之前的 60
seed([{ id: 'j1' }, { id: 'j2' }]);
board = __load();
const changed = __tune(board, T0);
__save(board);
let rows = tunes();
ok(changed === 1, '有积压时调了一次', `实际 ${changed}`);
ok(rows.length === 1, '只写一条 autotune', `实际 ${rows.length}`);
ok(rows.length === 1 && rows[0].from === 60 && rows[0].to === 30, 'from 是改之前的值、to 是新值', JSON.stringify(rows[0] || {}));
ok(__load().directions[0].schedule.intervalMin === 30, 'intervalMin 真落盘到 30');

// 3) 落盘后再跑一次：已经 30 → 不再重复写（证明不是每轮都在跳）
board = __load();
__tune(board, T0);
__save(board);
ok(tunes().length === 1, '第二轮不再重复写', `实际 ${tunes().length} 条`);

// 4) 从没写过 from==to 的记录（这就是 f-194 的根因形态）
ok(tunes().every((row) => row.from !== row.to), '日志里没有 from==to 的噪音记录');

try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* Windows 上偶发删不掉，无妨 */
}
try {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 同上 */
}
console.log(`\n${pass} passed`);
