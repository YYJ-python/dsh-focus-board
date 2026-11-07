/**
 * f-704 单测：laneWakeAt 不许一票否决 —— 更早的时间门到点后必须真的补票。
 *
 * 现场（2026-11-08 07:39）：f-6 的恢复判据写着 07:00、判据是机器可核的 `tmall_data.brand_ad_raw > 0`，
 * 到点已 39 分钟却一条 lane-fill 都没有 —— 因为 `laneWakeAt` 被另一条 08:05 的门抬到 08:05，
 * 而函数开头那句 `if (wake && now < wake) return;` 让整段判定在 08:05 之前完全停摆。
 *
 * 判据：
 *   ① 有「已到点」的候选 + laneWakeAt 在未来 → 仍然补票（不再被 wake 挡住）；
 *   ② 补票后剩下的都是未来门 → laneWakeAt 重算成那个未来时刻（不是沿用旧值、也不是永远 0）；
 *   ③ 没有剩余未来门（都到点了）→ 补票后 laneWakeAt 清 0。
 *
 * 跑法：node test/lane-wake-recompute.mjs（临时 DSH_HOME，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lanewake-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const tmp = path.join(process.cwd(), 'test', '.tmp');
fs.mkdirSync(tmp, { recursive: true });
const copy = path.join(tmp, `idx-lanewake-${process.pid}.mjs`);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')}
export { refillLaneIfStalled as __refill, loadBoard as __load };
`,
);
const m = await import(`${pathToFileURL(copy).href}?t=${Date.now()}`);

const boardFile = path.join(home, 'focus-board', 'board.json');
const writeBoard = (b) => fs.writeFileSync(boardFile, JSON.stringify(b, null, 2), 'utf8');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));

const NOW = Date.now();
const MIN = 60 * 1000;
const at = (h, mnt) => {
  const d = new Date(NOW);
  d.setHours(h, mnt, 0, 0);
  return d.getTime();
};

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

const blockedItem = (id, next) => ({
  id,
  title: id,
  status: 'blocked',
  lane: 'auto',
  stall: { owner: 'machine', note: '' },
  next,
  createdAt: NOW - 60 * MIN,
  updatedAt: NOW - 30 * MIN,
  blockedAt: NOW - 30 * MIN,
  plan: [],
  notes: [],
});

// 一条 open（advanceable=1，仍算「接近停摆」）+ 三条 blocked（够 ≥3）
const baseBoard = (overrides = {}) => ({
  version: 1,
  seq: 100,
  items: [
    { id: 'f-open', title: '在办', status: 'open', lane: 'auto', createdAt: NOW - 60 * MIN, updatedAt: NOW - 10 * MIN, plan: [], notes: [] },
    blockedItem('f-A', `07:00 后跑一次只读判定：python superassets/tools/check_a.py`),
    blockedItem('f-B', `08:05 后跑一次只读判定：python superassets/tools/check_b.py`),
    blockedItem('f-C', `09:00 后跑一次只读判定：python superassets/tools/check_c.py`),
  ],
  directions: [],
  actions: [],
  sched: { runs: {}, laneFillAt: 0, laneWakeAt: at(8, 5), ...overrides },
});

// ① 已过门（07:00）+ wake 在未来（08:05）→ 必须补票
{
  writeBoard(baseBoard());
  const b = m.__load();
  m.__refill(b, NOW);
  const after = readBoard();
  const fill = (after.actions || []).find((a) => a.type === 'lane-fill');
  const ticket = (after.items || []).find((it) => String(it.title || '').startsWith('解封 f-A'));
  ok(Boolean(ticket), '① 更早的门到点后真的补了票（解封 f-A）', JSON.stringify((after.actions || []).slice(-2)));
  ok(Boolean(fill) && fill.for === 'f-A', '① lane-fill 指向 f-A（不是被 08:05 挡住）', JSON.stringify(fill));
  ok(Number(after.sched.laneWakeAt || 0) === 0, '① 补票后 laneWakeAt 清 0（等下一轮重算）', String(after.sched.laneWakeAt));
}

// ② 补票后剩下的都是未来门 → wake 重算成那个未来时刻
{
  const board = baseBoard({ laneFillAt: 0 });
  // f-A 已处理掉 → 换成另一条还带未来门的 blocked（否则 blocked<3，函数在开头就 return，断言会变空转）
  board.items = board.items.filter((it) => it.id !== 'f-A');
  board.items.push(blockedItem('f-D', '10:00 后跑一次只读判定：python superassets/tools/check_d.py'));
  board.sched.laneWakeAt = at(8, 5);
  writeBoard(board);
  const b = m.__load();
  m.__refill(b, NOW);
  const after = readBoard();
  ok(Number(after.sched.laneWakeAt || 0) === at(8, 5), '② 全都没到点时 laneWakeAt = 未来最近那道门（08:05）',
    String(after.sched.laneWakeAt) + ' vs ' + at(8, 5));
  ok(Number(after.sched.laneWakeAtAt || 0) > 0, '② 这一轮确实重算过（laneWakeAtAt 有值）', String(after.sched.laneWakeAtAt));
  ok((after.actions || []).some((a) => a.type === 'lane-fill-deferred'), '② 留了 lane-fill-deferred 痕');
}

// ③ 没有剩余未来门（都到点）→ 补票后 wake 清 0
{
  const board = baseBoard({ laneFillAt: 0 });
  board.sched.laneWakeAt = at(8, 5);
  for (const it of board.items) {
    if (it.id === 'f-B') it.next = '07:10 后跑一次只读判定：python superassets/tools/check_b.py';
    if (it.id === 'f-C') it.next = '07:20 后跑一次只读判定：python superassets/tools/check_c.py';
  }
  writeBoard(board);
  const b = m.__load();
  m.__refill(b, NOW);
  const after = readBoard();
  ok((after.actions || []).some((a) => a.type === 'lane-fill'), '③ 都能做时仍然补票');
  ok(Number(after.sched.laneWakeAt || 0) === 0, '③ 无剩余未来门 → laneWakeAt 清 0', String(after.sched.laneWakeAt));
}

fs.rmSync(copy, { force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
