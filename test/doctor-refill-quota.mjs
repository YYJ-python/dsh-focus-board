/**
 * f-686 单测：自检条目要有「单轮配额 + 在办总数」两道闸。
 *
 * 实证：03:58 一轮补进 13 条同模板「自检：…」（f-672…f-685），车道从可推进 0 跳到 14。
 * 根因不是去重失效（那是按 (sourceItemId, checkKind) 诚实地判的，13 条确实是 13 个不同主体），
 * 而是 `DOCTOR_MAX_PER_KIND = 5` 是**每类各 5 条**，类别一多总数就没上限。
 *
 * 判据（直接调 doctorApply，不走 scan）：
 *   ① 一次给 10 条不同主体的 item 类 finding → 只新建 3 条，其余 7 条进 skipped 且 reason 写「配额」；
 *   ② 账本里已有 8 条在办自检 → 再给新 finding → 一条都不新建，skipped 写「在办自检条目已达上限」；
 *   ③ 已存在同 (sourceItemId, checkKind) 的仍按老规则去重（不被配额掩盖）。
 *
 * 跑法：node test/doctor-refill-quota.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-doctor-quota-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-doctor-quota-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { doctorApply as __apply, DOCTOR_OPEN_PER_ROUND_MAX as __per, DOCTOR_OPEN_TOTAL_MAX as __total };\n`,
  'utf8',
);
const { __apply, __per, __total } = await import(`${copyPath.href}?t=${Date.now()}`);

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

const now = Date.now();
const finding = (sourceItemId, kind = 'risky-no-rollback') => ({
  severity: 'item',
  kind,
  sourceItemId,
  detail: `${sourceItemId} 是高风险的收尾，但没有结构化回滚口径`,
  next: '补 rollback',
});

const freshBoard = (seedItems = []) => ({ version: 1, seq: 900, items: [...seedItems], directions: [], sched: {} });

const doctorItem = (id, status = 'open') => ({
  id,
  title: `自检：seed ${id}`,
  status,
  lane: 'auto',
  createdAt: now - 60000,
  updatedAt: now - 60000,
  notes: [],
  artifacts: [],
  plan: [],
  source: 'doctor',
  sourceItemId: `seed-${id}`,
  checkKind: 'risky-no-rollback',
});

// ① 单轮配额
{
  const board = freshBoard();
  const findings = Array.from({ length: 10 }, (_, i) => finding(`x-${i}`));
  const result = __apply(board, findings, now, { apply: true });
  ok(result.opened.length === __per, `一轮最多新建 ${__per} 条`, `实建 ${result.opened.length}`);
  ok(result.skipped.length === 10 - __per, '其余进 skipped', `skipped ${result.skipped.length}`);
  ok(
    result.skipped.every((row) => /配额/.test(String(row.why || ''))),
    'skipped 的 reason 写明是配额',
    JSON.stringify(result.skipped.map((r) => r.why)),
  );
  ok(board.items.length === __per, '账本里只多了配额允许的条数', `items ${board.items.length}`);
}

// ② 在办总数上限
{
  const seeds = Array.from({ length: __total }, (_, i) => doctorItem(`f-9${i}`));
  const board = freshBoard(seeds);
  // 8 条种子的主体仍在报同一判据（否则 f-404 会把它们自动收尾，那是另一条路径）
  const liveFindings = seeds.map((row) => finding(row.sourceItemId));
  const result = __apply(board, [...liveFindings, finding('y-1'), finding('y-2')], now, { apply: true });
  ok(result.opened.length === 0, '在办自检已满时不再新建', `实建 ${result.opened.length}`);
  const capped = result.skipped.filter((row) => String(row.sourceItemId || '').startsWith('y-'));
  ok(
    capped.length === 2 && capped.every((row) => /在办自检条目已达上限/.test(String(row.why || ''))),
    '新主体的 skipped 写明在办上限（种子的「已在办」不算）',
    JSON.stringify(result.skipped.map((r) => r.why)),
  );
}

// ③ 老去重仍然生效（同 sourceItemId + checkKind 已在办 → skipped 说「已在办」，不是配额）
{
  const dup = { ...doctorItem('f-95'), sourceItemId: 'z-1', checkKind: 'risky-no-rollback' };
  const board = freshBoard([dup]);
  const result = __apply(board, [finding('z-1')], now, { apply: true });
  ok(result.opened.length === 0, '同 (sourceItemId, checkKind) 已在办 → 不新建');
  ok(/已在办/.test(String(result.skipped[0] && result.skipped[0].why || '')), '去重原因仍是「已在办」', JSON.stringify(result.skipped.map((r) => r.why)));
}

console.log(`\n${pass} passed`);
