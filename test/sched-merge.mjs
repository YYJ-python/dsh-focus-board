/**
 * f-60 单测：saveSched 落盘前与磁盘合并「只增不减」的调度计数。
 *
 * 跑法（shell 恢复后）：node test/sched-merge.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 先指向临时目录，
 * 账本、晨报、skills 全落在里面，跑完即弃，一个字节都不碰真 board.json。
 *
 * 内部函数没有导出，所以把 index.js 复制到 test/.tmp/ 再在末尾追加一行导出；
 * 副本放在插件目录内，node 才能沿目录向上解析到插件自己的 node_modules（ssh2 / yaml）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-merge-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { mergeSchedFromDisk as __merge };\n`,
  'utf8',
);

const { __merge } = await import(copyPath.href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const write = (sched) => fs.writeFileSync(boardFile, JSON.stringify({ items: [], sched }, null, 2), 'utf8');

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

// 1) 磁盘上的代次更大 → 采磁盘：内存里的旧值不许把 seen 回退（这就是 f-51/52/53 卡死的那个方向）
write({ seen: { 'f-1': { seq: 500, at: 2000, matched: true } } });
let out = __merge({ seen: { 'f-1': { seq: 400, at: 1000 } }, autoDay: null, lastDirectionAt: 0 });
ok(out.seen['f-1'].seq === 500, 'seen 取磁盘较大的 seq（400 不回退 500）');

// 2) 内存里的代次更大 → 采内存（本轮的新进展不能被磁盘旧值盖掉）
out = __merge({ seen: { 'f-2': { seq: 700, at: 3000 } }, autoDay: null, lastDirectionAt: 0 });
ok(out.seen['f-2'].seq === 700, 'seen 取内存较大的 seq');

// 3) 同 seq 取 at 更晚的那条（命中词 / 分数不丢）
write({ seen: { 'f-3': { seq: 9, at: 1000, hits: ['旧'] } } });
out = __merge({ seen: { 'f-3': { seq: 9, at: 5000, hits: ['新'] } }, autoDay: null, lastDirectionAt: 0 });
ok(out.seen['f-3'].at === 5000, 'seen 同 seq 取 at 更晚的');

// 4) autoDay 同日取较大的 count（预算不能被写回 0）
write({ seen: {}, autoDay: { day: '2026-11-05', count: 7 } });
out = __merge({ seen: {}, autoDay: { day: '2026-11-05', count: 3 }, lastDirectionAt: 0 });
ok(out.autoDay.count === 7, 'autoDay 同日取较大 count');

// 5) autoDay 跨天不合并（否则昨天用掉的预算会把今天卡死）
write({ seen: {}, autoDay: { day: '2026-11-04', count: 7 } });
out = __merge({ seen: {}, autoDay: { day: '2026-11-05', count: 0 }, lastDirectionAt: 0 });
ok(out.autoDay.day === '2026-11-05' && out.autoDay.count === 0, 'autoDay 跨天不合并');

// 6) lastDirectionAt 单调递增（被写回 0 就是几条大方向同一分钟撞车）
write({ seen: {}, lastDirectionAt: 999 });
out = __merge({ seen: {}, autoDay: null, lastDirectionAt: 0 });
ok(out.lastDirectionAt === 999, 'lastDirectionAt 不回退到 0');

// 7) 没有盘 / 读盘失败时不抛，按本轮值返回
fs.rmSync(boardFile);
out = __merge({ seen: { 'f-9': { seq: 1, at: 1 } }, autoDay: null, lastDirectionAt: 5 });
ok(out.seen['f-9'].seq === 1 && out.lastDirectionAt === 5, '无盘时按本轮值返回');

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
