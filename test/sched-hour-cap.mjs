/**
 * f-225 单测：机机车道的小时窗（跨条目合计 12 轮/小时）。
 *
 * 来由：原来只有「每 tick 最多 2 条」+「每日 240」，等于每小时能发 240 —— 用户体感「太多太频繁」。
 * 这里测纯函数 machineHourFull（tick 里的接线由 code review 保证：派发前 break）。
 *
 * 跑法：node test/sched-hour-cap.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-hourcap-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-hour-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { machineHourFull as __full, MACHINE_PER_HOUR as __cap, isPeakPriceHour as __peak, machineHourCap as __dynCap, inDirectionWindow as __win };\n`,
  'utf8',
);
const { __full, __cap, __peak, __dynCap, __win } = await import(copy.href);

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

const NOW = Date.now();
const MIN = 60 * 1000;

ok(__cap === 12, `小时窗上限是 12（实际 ${__cap}）`);

// 窗口里 12 条（都在最近一小时）→ 满
ok(__full(Array.from({ length: 12 }, (_, i) => NOW - (i + 1) * MIN), NOW) === true, '最近一小时满 12 条 → 挡');
// 只有 11 条 → 放行
ok(__full(Array.from({ length: 11 }, (_, i) => NOW - (i + 1) * MIN), NOW) === false, '11 条 → 放行');
// 12 条但都在两小时前 → 放行（窗口是滑动的）
ok(__full(Array.from({ length: 12 }, (_, i) => NOW - (i + 121) * MIN), NOW) === false, '两小时前的旧记录不占额度');
// 混合：11 条旧的 + 1 条新的 → 放行
ok(
  __full([...Array.from({ length: 11 }, (_, i) => NOW - (i + 121) * MIN), NOW - MIN], NOW) === false,
  '旧记录不计入，窗口内 1 条 → 放行',
);
// 空 / 非法输入不炸
ok(__full([], NOW) === false && __full(null, NOW) === false, '空列表 / null 不报错且放行');


// f-240（望月：不要保守，全时段都可以）—— 默认全天开窗，高峰只降速不停手
const bjAt = (y, m, d, h) => Date.UTC(y, m - 1, d, h - 8); // 北京时间 → epoch
ok(__win(bjAt(2026, 11, 6, 10), {}) === true, '默认窗口全天开：北京时间上午 10 点也允许派活');
ok(__win(bjAt(2026, 11, 6, 20), {}) === true, '默认窗口全天开：晚上 20 点同样允许');
ok(__peak(bjAt(2026, 11, 6, 10)) === true, '周五 10:00 是高峰时段');
ok(__peak(bjAt(2026, 11, 6, 13)) === false, '午后 13:00 不是高峰');
ok(__peak(bjAt(2026, 11, 7, 10)) === false, '周六 10:00 不是高峰');
ok(__dynCap(bjAt(2026, 11, 6, 10)) < __cap, '高峰小额度低于平峰');
ok(__dynCap(bjAt(2026, 11, 7, 10)) === __cap, '周末用满额度');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed`);
