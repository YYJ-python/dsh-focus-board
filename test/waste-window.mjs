/**
 * f-607 单测：空转采样窗口按条目分桶。
 *
 * 实证：`waste.recent` 最近 20 条里 f-576 占 11 条（21:58~22:10），报告的「谁在烧轮次」
 * Top5 被单一超焦刷屏，f-560/f-604/f-577/f-572 几乎看不见。
 *
 * 判据：
 *   ① 同一 id 记 10 次 → 窗口内该 id 最多 3 条，且每条带 count=10（真实条数不丢）；
 *   ② 两个 id 各 5 次 → 两者都还在窗口里（不再互相挤掉）；
 *   ③ 总条数仍 ≤ WASTE_RECENT_MAX(20)；
 *   ④ 合并（磁盘 + 内存）同样按桶截断，不因两条来源而翻倍。
 *
 * 跑法：node test/waste-window.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-window-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-waste-window-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { mergeWasteRecent as __merge, pushWasteNoop as __push, WASTE_RECENT_MAX as __max, WASTE_PER_ITEM_MAX as __per };\n`,
  'utf8',
);
const { __merge, __push, __max, __per } = await import(`${copyPath.href}?t=${Date.now()}`);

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
const entries = (id, n, stepMs = 1000) =>
  Array.from({ length: n }, (_, i) => ({ itemId: id, at: now + i * stepMs, kind: 'no-write', idle: i }));

// ① 单条目刷屏
{
  const rows = __merge([], entries('f-576', 10));
  const mine = rows.filter((row) => row.itemId === 'f-576');
  ok(mine.length <= __per, `同 id 最多留 ${__per} 条`, `实留 ${mine.length}`);
  ok(mine.every((row) => row.count === 10), '每条都带真实条数 count=10', JSON.stringify(mine.map((r) => r.count)));
  ok(rows.length <= __max, '总条数 ≤ 上限', `实际 ${rows.length}`);
}

// ② 两条目互相不再挤掉
{
  const a = entries('f-576', 5, 2000);
  const b = entries('f-560', 5, 2000);
  const rows = __merge([], [...a, ...b]);
  const ids = new Set(rows.map((row) => row.itemId));
  ok(ids.has('f-576') && ids.has('f-560'), '两个条目都还在窗口里', [...ids].join(','));
  ok(rows.filter((r) => r.itemId === 'f-576').length <= __per, 'f-576 仍受每条目上限约束');
  ok(rows.length <= __max, '总条数 ≤ 20（两条都截断后）', `实际 ${rows.length}`);
}

// ③ 分桶 + 总量上限：10 个条目各 5 次 → 每条目 3 条 = 30 > 20，总量必须被裁到 20
{
  const all = [];
  for (let i = 0; i < 10; i += 1) all.push(...entries(`f-${i}`, 5, 1000 + i));
  const rows = __merge([], all);
  ok(rows.length <= __max, '条目很多时总条数仍 ≤ 20', `实际 ${rows.length}`);
  ok(rows.every((row) => row.count >= 5), '每条仍带真实条数（≥5）', JSON.stringify(rows.map((r) => r.count)));
}

// ④ 磁盘 + 内存合并：同一批样本来自两处，不翻倍
{
  const disk = entries('f-576', 6, 3000);
  const memo = entries('f-576', 6, 3000);
  const rows = __merge(disk, memo);
  const mine = rows.filter((row) => row.itemId === 'f-576');
  ok(mine.length <= __per, '磁盘+内存并回后仍 ≤ 每条目上限', `实留 ${mine.length}`);
  ok(mine.every((row) => row.count === 6), '同一 at 去重后 count=6（不因两份来源翻倍）', JSON.stringify(mine.map((r) => r.count)));
}

// ⑤ pushWasteNoop 逐步累加也守口径
{
  let waste = { recent: [] };
  for (let i = 0; i < 8; i += 1) {
    waste = __push(waste, { itemId: 'f-576', at: now + i * 1000, kind: 'no-write', idle: i });
  }
  ok(waste.recent.filter((row) => row.itemId === 'f-576').length <= __per, 'pushWasteNoop 逐步累加仍 ≤ 每条目上限', `实留 ${waste.recent.length}`);
  ok(waste.recent.every((row) => row.count === 8), '步骤累加后 count=8', JSON.stringify(waste.recent.map((r) => r.count)));
}

console.log(`\n${pass} passed`);
