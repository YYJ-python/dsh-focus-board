/**
 * machine-lane-parity.mjs —— 「是不是机机车厢」两份实现必须同口径（f-730）。
 *
 * 背景：`index.js` 不能 import `scripts/machine-lane.mjs`（98 个单测把 index.js 复制到
 * test/.tmp/ 再 import，相对子模块解析失败，f-720 实测），所以两边各留一份。
 * 本项目对「两份实现」的既定处理是**不复制逻辑、用测试钉住**（f-720 的 waste-metric-parity 同理）。
 *
 * 本测试同时钉三件事：
 *   1. 两份实现在同一张用例表上逐条一致；
 *   2. 车道健康度的 blocked **只数机机**，但报告行必须标出口径（全账本数 + 未标 lane 的条数）；
 *   3. `sched-report.mjs` 里不再有裸的 `lane === 'auto'`（口径收敛，不许再各写各的）。
 *
 * 跑法：node test/machine-lane-parity.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMachineLane as fromModule } from '../scripts/machine-lane.mjs';

let bad = 0;
const chk = (name, ok, detail = '') => {
  if (!ok) bad += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`);
};

// 用 DSH_HOME 隔离 + 复制 index.js 的既有手法取插件侧那份实现
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lane-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
fs.writeFileSync(
  path.join(home, 'focus-board', 'board.json'),
  JSON.stringify({ version: 1, seq: 1, items: [], lessons: [], directions: [], sched: {}, actions: [] }),
  'utf8',
);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL(`./index-lane-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')}\nexport { isMachineLane as __lane };\n`,
  'utf8',
);
const { __lane: fromIndex } = await import(copy.href);

// 用例表：含实测里的两个真实形状（f-229 owner=machine / f-551 owner=human，lane 都是 undefined）
const CASES = [
  ['lane=auto', { lane: 'auto' }, true],
  ['lane=human 显式（不回落）', { lane: 'human', origin: 'machine' }, false],
  ['lane 缺省 + origin=machine', { origin: 'machine' }, true],
  ['lane 缺省 + source=doctor', { source: 'doctor' }, true],
  ['lane 缺省 + 无任何线索', { id: 'f-551', stall: { owner: 'human' } }, false],
  ['lane 缺省 + 只有 stall.owner=machine（f-229 形状）→ 不算机机', { id: 'f-229', stall: { owner: 'machine' } }, false],
  ['lane=MAuto 大小写/空格不该误判', { lane: ' auto ' }, true],
  ['null', null, false],
  ['非对象', 'auto', false],
];

for (const [name, item, want] of CASES) {
  const a = fromModule(item);
  const b = fromIndex(item);
  chk(`${name} → ${want}`, a === want && b === want, `module=${a} index=${b}`);
}

// 真实账本形状：两条 blocked 老条目都不该被算进机机
const blockedSample = [
  { id: 'f-229', status: 'blocked', stall: { owner: 'machine' } },
  { id: 'f-551', status: 'blocked', stall: { owner: 'human' } },
];
chk('真实两条 blocked 老条目都不算机机', blockedSample.every((it) => fromModule(it) === false && fromIndex(it) === false));

// 报告里不许再有裸的 lane === 'auto'
const report = fs.readFileSync(new URL('../scripts/sched-report.mjs', import.meta.url), 'utf8');
const bare = report.match(/lane\s*===\s*'auto'/g) || [];
chk("sched-report 里没有裸的 lane === 'auto'", bare.length === 0, `found=${bare.length}`);

// 车道健康度那行必须带口径标注（全账本 blocked / 未标 lane）
chk('车道健康度行带全账本口径', /机机口径；全账本 blocked/.test(report));

console.log(`\n${bad === 0 ? '全部通过 ✅' : `失败 ${bad} 条 ❌`}`);
process.exit(bad === 0 ? 0 : 1);
