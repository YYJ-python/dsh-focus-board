/**
 * f-225 单测：机机小时窗改成从 actions 里数 auto-queued（不再依赖会被并发覆盖的 machineSent）。
 *
 * 实测背景：21:03/21:04 各派一批机机活，盘上 sched.machineSent 仍是空数组——
 * 多个写者各自 loadBoard→saveBoard 会把它盖回旧值，于是 12 条/小时的上限形同虚设。
 * 动作日志是只追加的事实流，用它当额度依据不会被覆盖。
 *
 * 跑法：node test/sched-hour-count.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-hourcount-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-hourcount-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { machineRoundsWithinHour as __count, machineHourCap as __cap };\n`,
  'utf8',
);
const { __count, __cap } = await import(copy.href);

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
const act = (type, minsAgo, extra = {}) => ({ type, at: NOW - minsAgo * MIN, ...extra });

// 一小时内的两批：一批 2 条、一批 1 条（count 字段），外加一条 2 小时前的
const board = {
  actions: [act('auto-queued', 50, { count: 2 }), act('auto-queued', 10, { count: 1 }), act('auto-queued', 120, { count: 5 }), act('tick', 5)],
};
ok(__count(board, NOW) === 3, `只数一小时内的 auto-queued（count 累加，实际 ${__count(board, NOW)}）`);
ok(__count({ actions: [] }, NOW) === 0, '没有动作时返回 0');
ok(__count({}, NOW) === 0, 'board 里没有 actions 也不炸');
ok(__count({ actions: [act('auto-queued', 5)] }, NOW) === 1, '缺 count 时按 1 条算');
ok(__count({ actions: [act('auto-done', 5, { count: 9 })] }, NOW) === 0, '别的动作类型不计入');
ok(__cap(NOW) >= 2, `当期上限存在（${__cap(NOW)}）`);

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
