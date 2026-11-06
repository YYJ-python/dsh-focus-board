/**
 * f-236 单测：并发 saveBoard 不能把「每日预算」清成 0。
 *
 * 实测背景：22:37 盘上 `sched.autoDay` 是 null，当日已派 240 轮机机活，
 * 每日 60 的封顶一次都没触发 —— 因为每次 saveBoard 都把别的写者读到的旧快照写回去。
 * 修法：mergeBoardSidecar 里对 autoDay 取「同一天较大 count / 更新的一天」，machineSent 取并集。
 *
 * 跑法：node test/sched-budget-merge.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-budget-'));
process.env.DSH_HOME = home;
const dir = path.join(home, 'focus-board');
fs.mkdirSync(dir, { recursive: true });
const boardFile = path.join(dir, 'board.json');

const writeDisk = (sched) =>
  fs.writeFileSync(boardFile, JSON.stringify({ version: 1, items: [], actions: [], sched }, null, 2), 'utf8');

writeDisk({ jobs: [], autoDay: { day: '2026-11-06', count: 42 }, machineSent: [Date.now() - 5 * 60 * 1000] });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-budget-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { mergeBoardSidecar as __merge };\n`, 'utf8');
const { __merge } = await import(copy.href);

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

// 1) 本地快照没有 autoDay（典型并发场景）→ 从盘上并回来
const mine = { sched: { jobs: [] } };
__merge(mine, boardFile);
ok(mine.sched.autoDay && mine.sched.autoDay.count === 42, `autoDay 从磁盘并回（${JSON.stringify(mine.sched.autoDay)}）`);
ok((mine.sched.machineSent || []).length === 1, 'machineSent 也从磁盘并回');

// 2) 本地同一天 count 更大 → 取大的
const mine2 = { sched: { jobs: [], autoDay: { day: '2026-11-06', count: 50 } } };
__merge(mine2, boardFile);
ok(mine2.sched.autoDay.count === 50, `同一天取较大 count（${mine2.sched.autoDay.count}）`);

// 3) 本地是昨天 → 取盘上今天
const mine3 = { sched: { jobs: [], autoDay: { day: '2026-11-05', count: 900 } } };
__merge(mine3, boardFile);
ok(mine3.sched.autoDay.day === '2026-11-06' && mine3.sched.autoDay.count === 42, '跨天取更新的那天（不把昨天预算带进今天）');

// 4) 盘上没有 autoDay → 保留本地
writeDisk({ jobs: [] });
const mine4 = { sched: { jobs: [], autoDay: { day: '2026-11-06', count: 7 } } };
__merge(mine4, boardFile);
ok(mine4.sched.autoDay.count === 7, '磁盘没有 autoDay 时保留本地');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
