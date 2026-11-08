/**
 * f-720 一致性护栏：`qualitySnapshot()` 的 efficient 探针 与 `sched-report` 的 `effectiveRate()`
 * 是两份实现（不能共享模块：98 个单测把 index.js 复制到 test/.tmp/ 再 import，相对子模块会解析失败），
 * 所以必须用测试钉住「同一账本 → 同一个率」。
 *
 * 背景：2026-11-08 同一时刻探针报 86%（累计计数器）、报告报 23%（近样本分桶），两个相反结论。
 *
 * 跑法：node test/waste-metric-parity.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-parity-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-parity-${process.pid}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { qualitySnapshot as __q };\n`, 'utf8');
const { __q } = await import(copy.href);
const { effectiveRate } = await import(new URL('../scripts/sched-report.mjs', import.meta.url));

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
const item = (id, status, lane = 'auto') => ({
  id,
  title: `条目 ${id}`,
  status,
  lane,
  createdAt: NOW - 60 * MIN,
  updatedAt: NOW - MIN,
});
const row = (id) => ({ itemId: id, at: NOW - MIN, kind: 'no-write', why: 'machine-busy' });
const makeBoard = (items, recent, rounds = 100, noop = 80) => ({
  items,
  directions: [],
  actions: [],
  lessons: [],
  sched: { waste: { rounds, noop, recent } },
});

const probe = (board) => __q(board, NOW).find((row2) => row2.id === 'efficient');
const countPct = (text) => {
  const m = String(text || '').match(/当前口径 (\d+)%/);
  return m ? Number(m[1]) : null;
};

// ① 在办条目多、累计空转高 → 探针必须按当前口径判 ok（不是按 86% 判 gap）
{
  const board = makeBoard(
    [item('f-1', 'open'), item('f-2', 'doing'), item('f-3', 'done'), item('f-4', 'done')],
    [row('f-1'), row('f-2'), row('f-3'), row('f-3'), row('f-3')],
    100,
    90,
  );
  const eff = effectiveRate(board, board.sched.waste);
  const p = probe(board);
  ok(Math.round(eff.rate * 100) === countPct(p.detail), '探针百分比 == effectiveRate', `${p.detail} vs ${eff.rate}`);
  ok(p.state === 'ok', '当前口径低（40%）→ ok，不被累计 90% 拉红', p.detail);
  ok(/累计含历史/.test(p.detail), 'detail 里写明累计口径只是参考', p.detail);
}

// ② 在办条目少、空转都压在在办条目上 → 探针必须按当前口径判 gap
{
  const board = makeBoard(
    [item('f-1', 'open'), item('f-2', 'done'), item('f-3', 'done'), item('f-4', 'done')],
    [row('f-1'), row('f-1'), row('f-2')],
    100,
    10,
  );
  const eff = effectiveRate(board, board.sched.waste);
  const p = probe(board);
  ok(Math.round(eff.rate * 100) === countPct(p.detail), '探针百分比 == effectiveRate（gap 场景）', `${p.detail} vs ${eff.rate}`);
  ok(p.state === 'gap', '当前口径高（66%）→ gap，即使累计只有 10%', p.detail);
}

// ③ 可推进 0 条 → 两边都必须给 N/A（rate=null），不能给一个看似真实的百分比
{
  const board = makeBoard([item('f-9', 'done')], [row('f-9')], 50, 40);
  const eff = effectiveRate(board, board.sched.waste);
  const p = probe(board);
  ok(eff.rate === null, 'effectiveRate：可推进 0 → rate=null', String(eff.rate));
  ok(p.state === 'no-data', '探针：可推进 0 → no-data（不假装有结论）', p.detail);
  ok(/N\/A|无法判断/.test(p.detail), 'detail 明说不适用', p.detail);
}

// ④ 近样本全压在已收尾条目上（在办样本 0）→ 不能判 ok，必须 no-data（没有证据不等于好）
{
  const board = makeBoard([item('f-1', 'open'), item('f-2', 'done')], [row('f-2'), row('f-2')], 100, 90);
  const p = probe(board);
  ok(p.state === 'no-data', '在办样本 0 条 → no-data（不拿「0%」当达标）', p.detail);
  ok(/全在已收尾/.test(p.detail), 'detail 写明样本都落在已收尾条目上', p.detail);
}

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
