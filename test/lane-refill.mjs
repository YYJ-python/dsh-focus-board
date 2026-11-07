/**
 * f-651：车道接近停摆时的补给通道。
 *
 * 现场：可推进 1 条 / blocked 6 条 / 近 1 小时派发 14 轮，报告喊了「先解 blocked 或补条」却没人动。
 *
 * 判据（5 组）：
 *  ① 车道正常（可推进 ≥2）→ 什么都不做；
 *  ② 停摆（可推进 ≤1 且 blocked ≥3）→ 记 `lane-stalled`，带 blocked 清单；
 *  ③ 存在「判据可自检」的 blocked → 补 1 条机机活 `lane-fill`，且不碰原条目状态；
 *  ④ 6 小时内第二次 → 不重复补（`laneFillAt` 锁定）；
 *  ⑤ 没有可自检的 blocked → 记 `lane-fill-barren` 并同样锁 6 小时（补给通道不许自己制造空转）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lane-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');

process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, 'index-lane.mjs');
fs.writeFileSync(copyPath, `${src}\nexport { refillLaneIfStalled as __refill };\n`, 'utf8');
const { __refill } = await import(pathToFileURL(copyPath).href);

let pass = 0;
const ok = (cond, name, detail) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  }
};

const now = Date.now();
const blockedItem = (id, next, owner = 'machine', at = now - 3 * 3600 * 1000) => ({
  id,
  title: `blocked ${id}`,
  status: 'blocked',
  lane: 'auto',
  origin: 'machine',
  directionId: 'd-19',
  next,
  stall: { owner },
  blockedAt: at,
  updatedAt: at,
  notes: [],
  plan: [],
});
const openItem = (id) => ({ id, title: `open ${id}`, status: 'open', lane: 'auto', origin: 'machine', directionId: 'd-19', updatedAt: now, notes: [], plan: [] });

const write = (items, sched = {}) =>
  fs.writeFileSync(boardFile, JSON.stringify({ seq: 900, items, directions: [], actions: [], sched: { enabled: true, jobs: [], runs: {}, seen: {}, ...sched } }, null, 2), 'utf8');
const read = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const byType = (b, t) => (b.actions || []).filter((a) => a.type === t);

/* ① 车道正常 → 不动 */
{
  write([openItem('f-1'), openItem('f-2'), blockedItem('f-3', 'python x.py')]);
  __refill(read(), now);
  const b = read();
  ok(byType(b, 'lane-stalled').length === 0 && byType(b, 'lane-fill').length === 0, '可推进 ≥2 → 既不记停摆也不补活');
}

/* ② + ③ 停摆且有可自检 blocked → 记 lane-stalled 并补 1 条 */
{
  write([
    openItem('f-1'),
    blockedItem('f-3', 'python superassets/tools/prod_ops.py status --projects supertune'),
    blockedItem('f-4', '等一次真实上传', 'human'),
    blockedItem('f-5', 'GET /api/v1/ops/deploy 看 dirty'),
  ]);
  __refill(read(), now);
  const b = read();
  ok(byType(b, 'lane-stalled').length === 1, '停摆 → 记 lane-stalled', String(byType(b, 'lane-stalled').length));
  ok(byType(b, 'lane-fill').length === 1, '有可自检 blocked → 补 1 条', String(byType(b, 'lane-fill').length));
  const created = (b.items || []).find((it) => it.id === byType(b, 'lane-fill')[0].created);
  ok(Boolean(created) && created.lane === 'auto' && created.status === 'open', '补出来的是机机活且 open');
  const target = (b.items || []).find((it) => it.id === 'f-3');
  ok(target.status === 'blocked', '不擅自改被解封条目的状态（仍 blocked）');
  ok(String(created.next).includes('prod_ops'), '新条目的 next 里带着原恢复判据', String(created.next).slice(0, 60));
}

/* ④ 6 小时内第二次 → 不重复补 */
{
  const b = read();
  const fills = byType(b, 'lane-fill').length;
  __refill(b, now + 60 * 60 * 1000);
  ok(byType(read(), 'lane-fill').length === fills, '6 小时内第二次不再补', `之前 ${fills}，之后 ${byType(read(), 'lane-fill').length}`);
}

/* ⑤ 没有可自检的 blocked → 记 barren 并锁 6 小时 */
{
  write([openItem('f-1'), blockedItem('f-4', '等一次真实上传', 'human'), blockedItem('f-6', '等口径确认', 'human'), blockedItem('f-7', '等外部合并', 'authorization')]);
  __refill(read(), now + 2 * 60 * 60 * 1000);
  const b = read();
  ok(byType(b, 'lane-fill-barren').length === 1, '无可自检 blocked → 记 lane-fill-barren');
  ok(byType(b, 'lane-fill').length === 0, '这种情况下不补活（避免刷条目）');
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
