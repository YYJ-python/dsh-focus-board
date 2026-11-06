/**
 * f-225 单测：调度总闸（collab / 空闲两种模式的 tickSec / minGapMin / maxPerHour）。
 *
 * 来由：实测机机约 15 次/小时、方向约 10 次/小时，而 collab 上限是 60 次/小时 =
 * 等于没设防；收成 20 次/小时 + 最小 5 分钟间隔。
 *
 * 跑法：node test/sched-throttle.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-throttle-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-throttle-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { schedCfg as __cfg, AUTO_PER_DAY as __perDay, AUTO_MAX_ROUNDS as __maxRounds };\n`, 'utf8');
const { __cfg, __perDay, __maxRounds } = await import(copy.href);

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

const collab = __cfg({ sched: {}, items: [] });
ok(collab.maxPerHour === 20, `collab 上限 20 次/小时（实际 ${collab.maxPerHour}）`);
ok(collab.minGapMin === 5, `collab 最小间隔 5 分钟（实际 ${collab.minGapMin}）`);
ok(collab.tickSec === 30, 'collab tick 仍 30 秒');

// 显式 override 仍然优先，但被夹在 30 以内（防止有人又把闸开到 60）
const over = __cfg({ sched: { overrides: { maxPerHour: 99, minGapMin: 1 } }, items: [] });
ok(over.maxPerHour === 30, `override 被夹到 30（实际 ${over.maxPerHour}）`);
ok(over.minGapMin === 1, 'override 的 minGapMin 仍生效（人显式设置优先）');

// 空闲态比协作态更轻
const idle = __cfg({ sched: {}, items: [], schedIdleHint: true });
ok(idle.maxPerHour <= collab.maxPerHour, '非协作态不比协作态更松');

// f-236：每日预算与单条轮次上限（token 账单的主项）
ok(__perDay === 60, `机机车道每天上限 60 轮（实际 ${__perDay}）`);
ok(__maxRounds === 12, `单条机机活每天最多 12 轮（实际 ${__maxRounds}）`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed`);
