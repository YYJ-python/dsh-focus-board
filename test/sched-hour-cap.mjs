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
  `${fs.readFileSync(src, 'utf8')}\nexport { machineHourFull as __full, MACHINE_PER_HOUR as __cap };\n`,
  'utf8',
);
const { __full, __cap } = await import(copy.href);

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

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed`);
