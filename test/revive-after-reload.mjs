/**
 * f-256 单测：重载后自动重开「等重载」的 blocked 条目。
 *
 * 判据：① stallNote/next 含「等宿主重载 / 重载后 / plugin-boot …」；② 被 block 的时刻早于本次 codeMtime。
 * 只重开 lane=auto 或 origin=human；等授权/等数据的 blocked 不动。
 *
 * 跑法：node test/revive-after-reload.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-revive-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = Date.now();
const BOOT = NOW;
const board = {
  version: 1,
  seq: 1,
  items: [
    // 1) 等重载、block 得比这版早 → 应重开
    {
      id: 'f-1',
      title: '等重载的机机活',
      status: 'blocked',
      lane: 'auto',
      stall: { note: '等宿主重载：载入 17:53 / 磁盘 18:26' },
      next: '重载后重开验三条',
      updatedAt: NOW - 60 * 60 * 1000,
      rounds: 3,
    },
    // 2) 等授权 → 不该动
    {
      id: 'f-2',
      title: '等授权',
      status: 'blocked',
      lane: 'auto',
      stall: { note: '等 g-23 授权' },
      next: '授权后跑迁移',
      updatedAt: NOW - 60 * 60 * 1000,
    },
    // 3) 等重载但 block 得比这版还晚 → 不该动
    {
      id: 'f-3',
      title: '等下一版',
      status: 'blocked',
      lane: 'auto',
      stall: { note: '等宿主重载' },
      updatedAt: NOW + 5 * 60 * 1000,
    },
    // 4) open 的条目不该被动
    { id: 'f-4', title: '正常在跑', status: 'open', lane: 'auto', updatedAt: NOW - 1000 },
  ],
  actions: [],
  sched: { jobs: [], runs: { 'f-1': { autoIdle: 5, autoRounds: 3, autoNextAt: NOW + 99999 } } },
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-revive-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { reviveReloadBlocked as __revive };\n`, 'utf8');
const { __revive } = await import(copy.href);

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

const b = JSON.parse(fs.readFileSync(path.join(home, 'focus-board', 'board.json'), 'utf8'));
const revived = __revive(b, BOOT, NOW);
const pick = (id) => b.items.find((item) => item.id === id);

ok(revived.length === 1 && revived[0] === 'f-1', `只重开等重载的那一条（实际 ${JSON.stringify(revived)}）`);
ok(pick('f-1').status === 'open', 'f-1 变回 open');
ok(pick('f-1').stall.note === '', 'f-1 的卡点说明被清空（不再显示旧卡点）');
ok(!b.sched.runs['f-1'].autoIdle, 'f-1 的 autoIdle 归零');
ok(!b.sched.runs['f-1'].autoNextAt, 'f-1 的 autoNextAt 清零（下一轮立刻可排）');
ok(b.sched.runs['f-1'].rearmReason === 'reload-landed', '留痕 reason=reload-landed');
ok(pick('f-2').status === 'blocked', '等授权的 f-2 不动');
ok(pick('f-3').status === 'blocked', 'block 得比这版晚的 f-3 不动');
ok(pick('f-4').status === 'open', 'open 的 f-4 不受影响');
ok((b.actions || []).some((action) => action.type === 'rearmed-after-reload'), '留痕 rearmed-after-reload');
ok(__revive(b, BOOT, NOW).length === 0, '同一版重跑一次不会重复重开');

// f-265：先写代码、后 block 的条目也必须重开。旧判据比「代码 mtime」，这种条目
// （blocked@21:37 > mtime@21:36）永远比不上 → 重开机制对它们等于不存在。
const late = JSON.parse(JSON.stringify(b));
late.items.push({
  id: 'f-5',
  title: '先写代码后 block',
  status: 'blocked',
  lane: 'auto',
  stall: { note: '等宿主重载' },
  next: '重载后验三条',
  updatedAt: NOW - 30 * 60 * 1000,
});
ok(__revive(late, NOW, NOW).includes('f-5'), 'f-265：block 早于进程启动就重开，不再比代码 mtime');

// f-296：措辞是「载入 / 这版 / 新版本 / 重启后」的也要认得（f-225/f-236 用的就是「载入后」）。
const wording = JSON.parse(JSON.stringify(b));
wording.items.push(
  {
    id: 'f-6',
    title: '载入后验收',
    status: 'blocked',
    lane: 'auto',
    stall: { note: '等这版载入' },
    next: '载入后跑四项验收',
    updatedAt: NOW - 20 * 60 * 1000,
  },
  {
    id: 'f-7',
    title: '重启后核对',
    status: 'blocked',
    origin: 'human',
    stall: { note: '重启后看' },
    next: '重启后回读',
    updatedAt: NOW - 20 * 60 * 1000,
  },
  {
    id: 'f-8',
    title: '本次启动后才 block',
    status: 'blocked',
    lane: 'auto',
    stall: { note: '载入后验收' },
    next: '载入后验收',
    updatedAt: NOW + 5 * 60 * 1000,
  },
);
const revivedWording = __revive(wording, NOW, NOW);
ok(revivedWording.includes('f-6'), 'f-296：「等这版载入 / 载入后」能重开');
ok(revivedWording.includes('f-7'), 'f-296：human 条目的「重启后」也能重开');
ok(!revivedWording.includes('f-8'), 'f-296：本次启动之后才 block 的不重开');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
