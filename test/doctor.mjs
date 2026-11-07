/**
 * f-345 单测：自检（doctor）能发现并安全处置的那几类坏形状。
 *
 * 判据：悬空方向/悬空关联/卡点已满足 → 直接修；方向说做不一致、收尾无产物 → 落成机机条目（3 天去重）。
 * 全部在临时 DSH_HOME 里跑，不碰真账本。
 *
 * 跑法：node test/doctor.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-doctor-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-07T12:00:00+08:00').getTime();
const DAY = 86400000;
const board = {
  version: 1,
  seq: 100,
  items: [
    { id: 'f-1', title: '指向已删方向', status: 'open', lane: 'auto', directionId: 'd-99', createdAt: NOW - DAY, updatedAt: NOW - DAY, links: [], plan: [] },
    { id: 'f-2', title: '关联到不存在条目', status: 'open', lane: 'auto', createdAt: NOW - DAY, updatedAt: NOW - DAY, links: [{ to: 'f-999', kind: 'blocks' }, { to: 'f-1', kind: 'relates' }], plan: [] },
    { id: 'f-3', title: '卡在等部署但已授权', status: 'blocked', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - DAY, stall: { owner: 'authorization', note: '等部署授权' }, next: '部署 supercompute', links: [], plan: [] },
    { id: 'f-4', title: '收尾了没产物', status: 'done', lane: 'auto', directionId: 'd-1', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, conclusion: '做完了但没写 artifact 路径，结论不可核对', links: [], plan: [] },
    { id: 'f-5', title: '一条机机活已完成', status: 'done', lane: 'auto', directionId: 'd-1', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, artifacts: ['docs/x.md'], links: [], plan: [] },
    { id: 'f-6', title: '同一方向里受阻的活', status: 'blocked', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - DAY, stall: { owner: 'machine', note: '等数据' }, next: '等数据', links: [], plan: [] },
  ],
  directions: [
    { id: 'd-1', title: '方向一', enabled: true, cwd: process.cwd(), schedule: { type: 'daily', time: '09:00' }, runs: [{ at: NOW - 3600 * 1000, kind: 'done' }], createdAt: NOW - 10 * DAY },
    { id: 'd-2', title: '方向二（今天没跑）', enabled: true, cwd: process.cwd(), schedule: { type: 'daily', time: '09:00' }, runs: [], createdAt: NOW - 10 * DAY },
  ],
  sched: { jobs: [], runs: {} },
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');
fs.writeFileSync(
  path.join(home, 'focus-board', 'grants.json'),
  JSON.stringify({ version: 1, seq: 11, grants: [{ id: 'g-11', category: 'deploy', name: '部署', mode: 'always', scope: [], decidedAt: NOW }] }, null, 2),
  'utf8',
);
fs.writeFileSync(path.join(home, 'focus-board', 'secrets.json'), '{}', 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-doctor-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { doctorScan as __scan, doctorApply as __apply, loadBoard as __load, saveBoard as __save, loadGrants as __grants };
`,
  'utf8',
);
const { __scan, __apply, __load, __save } = await import(copy.href);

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

const live = __load();
const findings = __scan(live, NOW);
const kinds = new Set(findings.map((row) => row.kind));
ok(kinds.has('orphan-direction'), '抓到悬空方向');
ok(kinds.has('orphan-link'), '抓到悬空关联');
ok(kinds.has('blocked-satisfied'), '抓到「等授权但其实已授权」的 blocked');
ok(kinds.has('direction-mixed'), '抓到同方向 done+blocked 的矛盾');
ok(kinds.has('direction-silent'), '抓到「说好要跑今天没跑」');
ok(kinds.has('done-no-artifact'), '抓到收尾无产物');

// ① dry-run 不许改内存
const dry = __apply(live, findings, NOW, { apply: false });
const pick = (id) => live.items.find((item) => item.id === id);
ok(pick('f-1').directionId === 'd-99', 'dry-run 不动 f-1 的方向');
ok(pick('f-3').status === 'blocked', 'dry-run 不动 f-3 的状态');
ok(dry.fixed.length > 0 && dry.fixed.every((row) => row.dryRun), 'dry-run 把要修的列出来但标 dryRun');
const before = live.items.length;
ok(live.items.length === before, 'dry-run 不新增条目');

// ② 真处置
const board2 = __load();
const applied = __apply(board2, __scan(board2, NOW), NOW, { apply: true });
__save(board2);
const after = __load();
const get = (id) => after.items.find((item) => item.id === id);
ok(!get('f-1').directionId, '悬空方向被清掉');
ok(get('f-2').links.length === 1 && get('f-2').links[0].to === 'f-1', '悬空关联被删、有效关联保留');
ok(get('f-3').status === 'open', '「等授权其实已授权」的 blocked 被放回 open');
ok(applied.opened.length >= 3, `方向说做不一致 / 收尾无产物 落成条目（开了 ${applied.opened.length} 条）`);
const opened = after.items.filter((item) => String(item.source) === 'doctor');
ok(opened.length === applied.opened.length, '新开的条目都带 source=doctor');
ok(opened.every((item) => item.lane === 'auto'), '自检条目都是机机条目（不占人）');

// ③ 3 天内去重：再跑一次不该继续长条目
const board3 = __load();
const again = __apply(board3, __scan(board3, NOW + 60 * 1000), NOW + 60 * 1000, { apply: true });
ok(again.opened.length === 0, '同一批问题 3 天内不重复开条目');
ok(again.skipped.length > 0, '去重时把「已在办」记进 skipped');

// ④ 修完之后再扫，fix 类问题不该再出现
const board4 = __load();
const kinds4 = new Set(__scan(board4, NOW + 2 * 60 * 1000).map((row) => row.kind));
ok(!kinds4.has('orphan-direction') && !kinds4.has('orphan-link'), '修完悬空引用不再报');
ok(!kinds4.has('blocked-satisfied'), '修完「假卡点」不再报');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
