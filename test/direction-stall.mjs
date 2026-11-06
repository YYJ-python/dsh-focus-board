/**
 * f-262 单测：方向全关 + 长时间无方向轮 = 停摆；有人提的活所属方向要自愈，没有就只告警。
 *
 * 实测背景：2026-11-06 21:0x 八条方向全部 enabled=false，两小时零方向轮、零告警。
 *
 * 跑法：node test/direction-stall.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-stall-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-stall-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { directionsStalled as __stalled, resumeDirectionsForHumanWork as __resume };\n`,
  'utf8',
);
const { __stalled, __resume } = await import(copy.href);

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
const dir = (id, enabled) => ({ id, status: 'active', enabled, prompt: 'p', schedule: { type: 'interval', intervalMin: 30 } });
const boardWith = (dirs, extra = {}) => ({
  directions: dirs,
  items: [],
  actions: [{ type: 'direction-done', at: NOW - 90 * MIN }],
  sched: { enabled: true },
  ...extra,
});

// 1) 全关 + 90 分钟没方向轮 → 停摆
const stall = __stalled(boardWith([dir('d-1', false), dir('d-8', false)]), NOW);
ok(stall.stalled === true, '全关且 90 分钟无方向轮 → 判停摆');
ok(stall.active === 2 && stall.enabled === 0, `计数正确（active=${stall.active} enabled=${stall.enabled}）`);

// 2) 有一条开着 → 不算停摆
ok(__stalled(boardWith([dir('d-1', false), dir('d-8', true)]), NOW).stalled === false, '有一条开着不算停摆');

// 3) 全关但 5 分钟前还有方向轮 → 不算（刚关的别急着报）
const justRan = boardWith([dir('d-1', false)], { actions: [{ type: 'direction-done', at: NOW - 5 * MIN }] });
ok(__stalled(justRan, NOW).stalled === false, '刚关不到 30 分钟不算停摆');

// 4) 调度本身关着 → 不算（人主动暂停）
ok(__stalled(boardWith([dir('d-1', false)], { sched: { enabled: false } }), NOW).stalled === false, '调度关着不算停摆');

// 5) 自愈：只恢复「有人提的未收尾条目」所属方向
const b = boardWith([dir('d-1', false), dir('d-8', false), dir('d-9', false)], {
  items: [
    { id: 'f-1', status: 'open', origin: 'human', directionId: 'd-8' },
    { id: 'f-2', status: 'open', origin: 'agent', directionId: 'd-9' },
    { id: 'f-3', status: 'done', origin: 'human', directionId: 'd-1' },
  ],
});
const resumed = __resume(b, NOW);
ok(resumed.length === 1 && resumed[0] === 'd-8', `只恢复人提条目所属方向（实际 ${JSON.stringify(resumed)}）`);
ok(b.directions.find((x) => x.id === 'd-8').enabled === true, 'd-8 被打开');
ok(b.directions.find((x) => x.id === 'd-9').enabled === false, '没被点名的 d-9 保持关闭');
ok(b.directions.find((x) => x.id === 'd-1').enabled === false, '已收尾的人提条目不算（d-1 保持关闭）');

// 6) 没有人类活 → 一条都不恢复（只告警）
const quiet = boardWith([dir('d-1', false)]);
ok(__resume(quiet, NOW).length === 0, '没有人提的未收尾条目时不恢复');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
