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
  `${fs.readFileSync(src, 'utf8')}\nexport { directionAutoTune as __tune, loadBoard as __load, saveBoard as __save, normalizeDirections as __norm };\n`,
  'utf8',
);
const { __tune, __load, __save, __norm } = await import(copy.href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const T0 = 1_800_000_000_000; // 固定时刻，别依赖当前时间
const tunes = () => (__load().actions || []).filter((entry) => entry && entry.type === 'direction-autotune');

const seed = (jobs, dirOver = {}, items = []) => {
  // f-534 之后 saveBoard 会把磁盘上的 items 并回来：先清掉旧文件，避免上一用例的条目泄漏。
  try {
    fs.rmSync(boardFile, { force: true });
  } catch {
    /* 没有就算了 */
  }
  return __save({
    version: 1,
    seq: 0,
    items,
    directions: [
      {
        id: 'd-1',
        title: '测试方向',
        status: 'active',
        enabled: true,
        cwd: process.cwd(),
        lastRunAt: T0,
        schedule: { type: 'interval', intervalMin: 60 },
        ...dirOver,
      },
    ],
    sched: { jobs, runs: {}, seq: 0, lastTick: T0, autoAt: T0, scanAt: T0 },
    actions: [],
  });
};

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
const qItems = [
  { id: 'p1', directionId: 'd-1', lane: 'auto', status: 'done', createdAt: T0, updatedAt: T0 },
  { id: 'p2', directionId: 'd-1', lane: 'auto', status: 'done', createdAt: T0, updatedAt: T0 },
];
const qJobs = [
  { id: 'j1', kind: 'auto', itemId: 'p1' },
  { id: 'j2', kind: 'auto', itemId: 'p2' },
];
seed(qJobs, {}, qItems);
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

// 5) f-337：原生驱动 —— lastRunAt=0，但方向 4h 前就建好、一直没有产出 → 空闲放松到 120
const H = 3600000;
seed([], { lastRunAt: 0, nativeDeliveredAt: T0 - 4 * H, createdAt: T0 - 4 * H });
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(
  rows.some((row) => row.from === 60 && row.to === 120 && row.why === '空闲 3h+，放松'),
  '原生驱动 4h 空闲 → 60→120',
  JSON.stringify(rows),
);

// 6) 同一状态但有积压 → 积压优先，仍收紧到 30
seed(qJobs, { lastRunAt: 0, nativeDeliveredAt: T0 - 4 * H }, qItems);
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(rows.some((row) => row.to === 30 && row.why === '有积压，收紧'), '有积压时仍收紧到 30');

// 7) 没有任何时间戳（刚建）→ 不放松，维持基准 60
seed([], { lastRunAt: 0, nativeDeliveredAt: 0 });
board = __load();
const c7 = __tune(board, T0);
__save(board);
ok(c7 === 0 && tunes().length === 0, '没有时间戳时不放松（维持 60）', `changed=${c7}`);

// 8) 写回字段必须过 normalize 往返（f-180/f-337 的根因：不在白名单里读盘就丢）
const norm = __norm([
  { id: 'd-9', title: 't', prompt: 'p', status: 'active', enabled: true, nativeDeliveredAt: T0 - H, nativeNextAt: T0 + H },
]);
ok(
  norm[0].nativeDeliveredAt === T0 - H && norm[0].nativeNextAt === T0 + H,
  'normalize 保留 nativeDeliveredAt/nativeNextAt',
);

// 9) f-337：blocked 不算积压 —— 10 条 blocked（4h 没动）+ 方向 4h 无产出，仍然放松到 120
const blockedItems = Array.from({ length: 10 }, (_, i) => ({
  id: `f-b${i}`,
  lane: 'auto',
  status: 'blocked',
  directionId: 'd-1',
  createdAt: T0 - 4 * H,
  updatedAt: T0 - 4 * H,
}));
seed([], { lastRunAt: 0, nativeDeliveredAt: T0 - 4 * H, createdAt: T0 - 4 * H }, blockedItems);
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(rows.some((row) => row.to === 120), '10 条 blocked 不算积压（仍放松到 120）', JSON.stringify(rows));

// 10) 真正在跑的（doing）≥3 条 → 仍然收紧到 30
const doingItems = Array.from({ length: 3 }, (_, i) => ({
  id: `f-d${i}`,
  lane: 'auto',
  status: 'doing',
  directionId: 'd-1',
  updatedAt: T0,
}));
seed([], { lastRunAt: T0, nativeDeliveredAt: T0 }, doingItems);
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(rows.some((row) => row.to === 30), '3 条 doing 仍算积压（收紧到 30）');

// 11) f-339：每 30 分钟都在跑（lastRunAt/nativeDeliveredAt 都是刚刚），但 3h 没有新产出 → 仍放松
const oldItem = { id: 'f-old', directionId: 'd-1', status: 'done', createdAt: T0 - 4 * H, updatedAt: T0 - 4 * H };
seed([], { lastRunAt: T0, nativeDeliveredAt: T0 }, [oldItem]);
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(
  rows.some((row) => row.to === 120 && row.why === '空闲 3h+，放松'),
  '每轮都在跑但 3h 无产出 → 仍放松到 120',
  JSON.stringify(rows),
);

// 12) 有产出（1h 前更新过）→ 回到 base
const freshItem = { id: 'f-new', directionId: 'd-1', status: 'done', createdAt: T0 - 2 * H, updatedAt: T0 - 1 * H };
seed([], { lastRunAt: T0, baseIntervalMin: 60, schedule: { type: 'interval', intervalMin: 120 } }, [freshItem]);
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(rows.some((row) => row.to === 60 && row.why === '回到基准'), '有产出 → 从 120 回到 base 60', JSON.stringify(rows));

// 13) f-339 滞后：1 分钟内 openAuto 2→3，只允许调一次
const twoDoing = Array.from({ length: 2 }, (_, i) => ({
  id: `f-x${i}`,
  lane: 'auto',
  status: 'doing',
  directionId: 'd-1',
  createdAt: T0,
  updatedAt: T0,
}));
seed([], { lastRunAt: T0, baseIntervalMin: 60, schedule: { type: 'interval', intervalMin: 30 } }, twoDoing);
board = __load();
__tune(board, T0);
__save(board);
const afterFirst = tunes().length;
board = __load();
board.items.push({ id: 'f-x2', lane: 'auto', status: 'doing', directionId: 'd-1', createdAt: T0, updatedAt: T0 });
__tune(board, T0 + 60 * 1000);
__save(board);
ok(
  afterFirst === 1 && tunes().length === 1,
  '1 分钟内 openAuto 2→3 只调一次（不翻烧饼）',
  `first=${afterFirst} total=${tunes().length}`,
);

// 14) f-485：全局队列里全是别的方向的 job → 本方向不收紧（回基准）
const foreignItems = Array.from({ length: 5 }, (_, i) => ({
  id: `f-o${i}`,
  directionId: 'd-2',
  lane: 'auto',
  status: 'done',
  createdAt: T0,
  updatedAt: T0,
}));
const foreignJobs = foreignItems.map((it, i) => ({ id: `j-o${i}`, kind: 'auto', itemId: it.id }));
seed(foreignJobs, { lastRunAt: T0, baseIntervalMin: 60, schedule: { type: 'interval', intervalMin: 30 } }, foreignItems);
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(
  rows.some((row) => row.to === 60) && !rows.some((row) => row.to === 30),
  '别的方向的 5 条 job 排队 → 本方向回基准 60（不被收紧）',
  JSON.stringify(rows),
);

// 15) f-485：本方向自己有 2 条 job → 收紧
const ownItems = Array.from({ length: 2 }, (_, i) => ({
  id: `f-m${i}`,
  directionId: 'd-1',
  lane: 'auto',
  status: 'done',
  createdAt: T0,
  updatedAt: T0,
}));
const ownJobs = ownItems.map((it, i) => ({ id: `j-m${i}`, kind: 'auto', itemId: it.id }));
seed(ownJobs, { lastRunAt: T0, schedule: { type: 'interval', intervalMin: 60 } }, ownItems);
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(rows.some((row) => row.to === 30), '本方向自己 2 条 job → 收紧到 30', JSON.stringify(rows));

// 16) f-695：doctor 之类只改 item.updatedAt 不算产出 —— createdAt 4h 前、updatedAt 刚刚 → 仍放松
const bumped = { id: 'f-bump', directionId: 'd-1', lane: 'auto', status: 'done', createdAt: T0 - 4 * H, updatedAt: T0 };
seed([], { lastRunAt: T0 }, [bumped]);
board = __load();
__tune(board, T0);
__save(board);
rows = tunes();
ok(rows.some((row) => row.to === 120), 'doctor 刷 updatedAt 不算产出（仍放松到 120）', JSON.stringify(rows));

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
