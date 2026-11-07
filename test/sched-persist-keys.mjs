/**
 * f-407 单测：sched 快照必须「保底不丢」，waste / doctorAt / machineQuietAt 不能再被保存抹掉。
 *
 * 跑法：node test/sched-persist-keys.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 指向临时目录，
 * 账本全落在里面，一个字节都不碰真 board.json。
 *
 * 原来的 bug：saveSched 用白名单重建 board.sched（{...cfg, seen, scan, runs, ...}），
 * 没列进去的键每次保存都被丢掉 —— 写了等于没写、不报错：
 *   · board.sched.waste 恒为 null → sched-report 永远打不出「有效轮次 x/y」；
 *   · board.sched.doctorAt 被抹 → doctor 的 6 小时节流退化成每 tick 一次（1–2 分钟一条）；
 *   · board.sched.machineQuietAt 被抹 → 窗口外重复 log machine-quiet。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-sched-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const src = fs.readFileSync(srcPath, 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url); // .gitignore 已忽略，与其它单测同一个临时目录
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-sched-persist.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${src}\nexport { schedSnapshot as __snap, doctorTick as __doctorTick, mergeBoardSidecar as __merge };\n`,
  'utf8',
);

const { __snap, __doctorTick, __merge } = await import(copyPath.href);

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

const HOUR = 60 * 60 * 1000;

/* 1) 未知键保底 + 覆盖顺序：live 打底 → cfg 覆盖 → over 最后 */
const live0 = {
  waste: { rounds: 5, noop: 1, lastNoopAt: 111 },
  doctorAt: 222,
  machineQuietAt: 333,
  someFutureKey: { keep: true },
  noiseBudget: 7, // cfg 里也有，应被 cfg 覆盖
};
const cfg0 = { enabled: true, tickSec: 10, noiseBudget: 99 };
const over0 = { seen: { 'f-1': { seq: 3 } } };
const snap1 = __snap(live0, cfg0, over0);
ok(snap1.waste && snap1.waste.rounds === 5 && snap1.waste.noop === 1, 'waste 保留（rounds/noop）');
ok(snap1.doctorAt === 222, 'doctorAt 保留');
ok(snap1.machineQuietAt === 333, 'machineQuietAt 保留');
ok(snap1.someFutureKey && snap1.someFutureKey.keep === true, '未知新键也保留（以后加字段不用改白名单）');
ok(snap1.noiseBudget === 99, 'cfg 覆盖 live 的同名旧值');
ok(snap1.seen && snap1.seen['f-1'].seq === 3, 'over（本轮现算字段）最后覆盖');
ok(snap1.enabled === true && snap1.tickSec === 10, 'cfg 的其它字段照常落');

/* 2) 连续两次保存（模拟连续 tick）后三个键仍在，且 waste 能累加 */
const snap2 = __snap(
  snap1,
  { ...cfg0, tickSec: 20 },
  { waste: { ...snap1.waste, rounds: snap1.waste.rounds + 2 }, seen: {} },
);
ok(snap2.waste && snap2.waste.rounds === 7, '第二次保存后 waste 仍在且累加（5→7）');
ok(snap2.doctorAt === 222, '第二次保存后 doctorAt 仍在');
ok(snap2.machineQuietAt === 333, '第二次保存后 machineQuietAt 仍在');
ok(snap2.tickSec === 20, '第二次保存 cfg 变更生效');

/* 3) doctorTick 的 6 小时节流：靠 sched.doctorAt，不能被保存环节吃掉 */
const emptyBoard = () => ({
  version: 1,
  items: [],
  directions: [],
  lessons: [],
  actions: [],
  sched: {},
});
const now = 1794031137329;
const fresh = emptyBoard();
fresh.sched.doctorAt = now - 1 * HOUR;
__doctorTick(fresh, now);
ok(fresh.sched.doctorAt === now - 1 * HOUR, '6 小时内不重跑（doctorAt 原样，未被刷新）');

const stale = emptyBoard();
stale.sched.doctorAt = now - 7 * HOUR;
__doctorTick(stale, now);
ok(stale.sched.doctorAt === now, '超过 6 小时才跑，并刷新 doctorAt');

const never = emptyBoard();
__doctorTick(never, now);
ok(never.sched.doctorAt === now, '首次运行会打上 doctorAt（否则永远节流不了）');

/* 4) 静态不变量：saveSched 必须走 schedSnapshot，不许退回白名单重建 */
ok(/board\.sched\s*=\s*schedSnapshot\(/.test(src), 'saveSched 用 schedSnapshot 重建');
ok(
  !/board\.sched\s*=\s*\{\s*\n\s*\.\.\.cfg,/.test(src),
  '没有残留「board.sched = { ...cfg, ... }」的白名单重建',
);

/* 5) 写盘边界防丢（f-407 第二段）：旧快照整份回写时，单调计数必须从磁盘并回来 */
{
  const diskBoard = {
    items: [],
    sched: {
      waste: { rounds: 5, noop: 1, lastNoopAt: 111 },
      doctorAt: 222,
      machineQuietAt: 333,
      autoDay: { day: '2026-11-07', count: 7 },
    },
  };
  const diskFile = new URL('./merge-disk.json', tmpDir);
  fs.writeFileSync(diskFile, JSON.stringify(diskBoard), 'utf8');
  const diskPath = diskFile instanceof URL ? diskFile.pathname.replace(/^\/([A-Za-z]:)/, '$1') : String(diskFile);

  // 落后的内存快照：这三个键完全没有（正是实测里「6 秒后被抹掉」的那种板）
  const stale = { items: [], sched: { enabled: true } };
  __merge(stale, diskPath);
  ok(stale.sched.waste && stale.sched.waste.rounds === 5 && stale.sched.waste.noop === 1, '旧快照回写：waste 从磁盘并回');
  ok(stale.sched.doctorAt === 222, '旧快照回写：doctorAt 从磁盘并回');
  ok(stale.sched.machineQuietAt === 333, '旧快照回写：machineQuietAt 从磁盘并回');

  // 内存里已经更新（rounds 更大）时不能被磁盘的旧值写小
  const newer = { items: [], sched: { waste: { rounds: 9, noop: 2 }, doctorAt: 999 } };
  __merge(newer, diskPath);
  ok(newer.sched.waste.rounds === 9 && newer.sched.waste.noop === 2, '并回取较大值：waste 不会被写小（9 保持 9）');
  ok(newer.sched.doctorAt === 999, '并回取较大值：doctorAt 不会被写旧');
  ok(newer.sched.autoDay && newer.sched.autoDay.count === 7, '原有 autoDay 并回不受影响');
}

console.log(`\n${pass} passed`);
