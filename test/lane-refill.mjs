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
fs.writeFileSync(
  copyPath,
  `${src}\nexport { refillLaneIfStalled as __refill, mergeSchedFromDisk as __mergeSched, schedCfg as __schedCfg };\n`,
  'utf8',
);
const { __refill, __mergeSched, __schedCfg } = await import(pathToFileURL(copyPath).href);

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

/* ⑥ f-664：节流键被抹掉（模拟 tick 快照）也不许为同一条目重复开「解封」票 */
{
  const existing = {
    id: 'f-900',
    title: '解封 f-3：按它的恢复判据跑一次只读判定',
    // 真实现场：解封票自己也会 blocked（判据是「08:05 后再跑」这类时间门）——
    // 它一 blocked，车道可推进就回到 1，补给通道就会再开一张同票。这里复现这一点。
    status: 'blocked',
    lane: 'auto',
    origin: 'machine',
    updatedAt: now,
    notes: [],
    plan: [],
  };
  write([
    openItem('f-1'),
    existing,
    blockedItem('f-3', 'python superassets/tools/prod_ops.py run x'),
    blockedItem('f-4', '等一次真实上传', 'human'),
    blockedItem('f-5', 'GET /api/v1/ops/deploy 看 dirty'),
  ]);
  const before = (read().items || []).length;
  __refill(read(), now + 3 * 60 * 60 * 1000); // 已过 6h 窗口，且 laneFillAt 为 0（模拟被 tick 抹掉）
  const b = read();
  ok((b.items || []).length === before, '同一条目已有未收尾的「解封」条目 → 不再开新票', `${before} → ${(b.items || []).length}`);
  ok(byType(b, 'lane-fill').length === 0, '这种情况不记 lane-fill（没造新条目）');
  ok(byType(b, 'lane-fill-deduped').length === 1, '记 lane-fill-deduped 留痕', String(byType(b, 'lane-fill-deduped').length));
}

/* ⑦ f-664：节流键必须进两处白名单 —— 否则每 tick 被抹掉，6 小时锁形同虚设（同坑第 5 次） */
{
  write([openItem('f-1')]); // 盘上先放一份「没有节流键」的账本，避免上一组测试留下的更大的值把 max 顶掉
  const merged = __mergeSched({ seen: {}, autoDay: null, lastDirectionAt: 0, laneFillAt: 1234, laneStalledAt: 567 });
  ok(Number(merged.laneFillAt) === 1234, 'mergeSchedFromDisk 带 laneFillAt', String(merged.laneFillAt));
  ok(Number(merged.laneStalledAt) === 567, 'mergeSchedFromDisk 带 laneStalledAt', String(merged.laneStalledAt));
  const cfg = __schedCfg({ sched: { laneFillAt: 999, laneStalledAt: 111 } });
  ok(Number(cfg.laneFillAt) === 999, 'schedCfg 带 laneFillAt', String(cfg.laneFillAt));
  ok(Number(cfg.laneStalledAt) === 111, 'schedCfg 带 laneStalledAt', String(cfg.laneStalledAt));
}

/* ⑧ f-671：判据带时间门且还没到 → 不派人，只记 laneWakeAt（最早那个时刻） */
{
  const at3 = new Date(now);
  at3.setHours(3, 0, 0, 0);
  write([
    openItem('f-1'),
    blockedItem('f-3', '04:10 只读核验 `select count(*) from fastapi.batch`'),
    blockedItem('f-4', '08:05 后跑 `python superassets/tools/check_morning_chain.py`'),
    blockedItem('f-5', '等一次真实上传', 'human'),
  ]);
  const b = read();
  __refill(b, at3.getTime());
  const after = read();
  const def = byType(after, 'lane-fill-deferred');
  ok(byType(after, 'lane-fill').length === 0, '全部未到点 → 不补票（不派人去核一个还没发生的事）');
  ok(def.length === 1 && def[0].for === 'f-3', '记 lane-fill-deferred 且指向最早那条', JSON.stringify(def[0] || null));
  const w = new Date(after.sched.laneWakeAt);
  ok(w.getHours() === 4 && w.getMinutes() === 10, 'laneWakeAt = 最早时间门 04:10', String(w.toLocaleString('zh-CN', { hour12: false })));
  ok(String(def[0].dueLocal).includes('4:10') || String(def[0].dueLocal).includes('04:10'), '留痕带 dueLocal', String(def[0].dueLocal));

  // ⑨ 未到 laneWakeAt → 整段跳过（不刷 lane-stalled / 不重复 deferred）
  const stalledBefore = byType(after, 'lane-stalled').length;
  __refill(read(), at3.getTime() + 30 * 60 * 1000);
  const again = read();
  ok(
    byType(again, 'lane-fill-deferred').length === def.length && byType(again, 'lane-stalled').length === stalledBefore,
    'laneWakeAt 未到 → 不再记任何动作（不空转）',
    JSON.stringify({ deferred: byType(again, 'lane-fill-deferred').length, stalled: byType(again, 'lane-stalled').length }),
  );

  // ⑩ 过了 laneWakeAt → 正常补一条，并把 laneWakeAt 归零
  __refill(read(), at3.getTime() + 2 * 60 * 60 * 1000); // 05:00，过了 04:10
  const fired = read();
  ok(byType(fired, 'lane-fill').length === 1, '到点后补 1 条', String(byType(fired, 'lane-fill').length));
  ok(Number(fired.sched.laneWakeAt) === 0, '补完把 laneWakeAt 归零', String(fired.sched.laneWakeAt));
}

/* ⑪ 不带时间门的候选 → 立刻补（不要被 laneWakeAt 误挡） */
{
  write([
    openItem('f-1'),
    blockedItem('f-3', '`GET /api/v1/ops/deploy` 看 dirty'),
    blockedItem('f-4', '04:10 只读核验 `select 1`'),
    blockedItem('f-5', '等一次真实上传', 'human'),
  ]);
  __refill(read(), now);
  ok(byType(read(), 'lane-fill').length === 1, '没有时间门的判据 → 直接补一条');
}

/* ⑫ f-671：laneWakeAt 必须进两处白名单（同族坑：不进来就被 tick 旧快照抹掉） */
{
  write([openItem('f-1')]);
  const merged = __mergeSched({ seen: {}, autoDay: null, lastDirectionAt: 0, laneWakeAt: 4321 });
  ok(Number(merged.laneWakeAt) === 4321, 'mergeSchedFromDisk 带 laneWakeAt', String(merged.laneWakeAt));
  const cfg = __schedCfg({ sched: { laneWakeAt: 555 } });
  ok(Number(cfg.laneWakeAt) === 555, 'schedCfg 带 laneWakeAt', String(cfg.laneWakeAt));
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
