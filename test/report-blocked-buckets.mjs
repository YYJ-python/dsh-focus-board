/**
 * f-648 单测：blocked 复查行必须分三桶，不能把「等时间点」写成「现在能动」。
 *
 * 实证：报告曾写「blocked 可复查 6/10 条（恢复判据满足或已到点）」，而同一时刻
 * blocked-audit.mjs 明确这 6 条里 4 条未到点（09:00 / 04:10 / 08:20 / 07:30，当时 02:09）。
 *
 * 判据（临时 DSH_HOME 真跑 sched-report.mjs，读「blocked 复查」那一行）：
 *   ① 只有 machine-check 判据 → 进「可立即复查」；
 *   ② 有时间点且未到 → 进「等时间点」，并给「最近一个 … 还有 N 分钟」；
 *   ③ 只写「等人」→ 计入等人；抽不出条件 → 计入「条件不明」并点名；
 *   ④ 三桶相加 = blocked 总数（不重不漏）。
 *
 * 跑法：node test/report-blocked-buckets.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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

const script = path.join(process.cwd(), 'scripts', 'sched-report.mjs');
const runReport = (items) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-blocked-buckets-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify({ version: 1, seq: 1, items, directions: [], lessons: [], actions: [], sched: { runs: {} } }),
    'utf8',
  );
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  return out.split('\n').find((l) => l.includes('blocked 复查')) || '';
};

const blocked = (id, next, stall = { owner: 'machine' }) => ({
  id,
  title: id,
  status: 'blocked',
  lane: 'auto',
  next,
  stall,
});

// ① machine-check 只有判据（没有时间点）→ 可立即复查
{
  const line = runReport([blocked('f-a', '判据：`prod_ops.py status --projects supertune` 的 dirty == 0 就部署')]);
  ok(/可立即复查 1 条（f-a）/.test(line), 'machine-check → 可立即复查', line);
  ok(/等时间点 0 条/.test(line), 'machine-check → 等时间点为 0', line);
}

// ② 时间点未到 → 等时间点 + 还有 N 分钟
{
  const later = new Date();
  later.setHours(later.getHours() + 3, 30, 0, 0);
  const clock = `${String(later.getHours()).padStart(2, '0')}:30`;
  const line = runReport([blocked('f-b', `等到 ${clock} 之后跑 python superassets/tools/prod_ops.py deploy --projects superportal`)]);
  ok(/等时间点 1 条/.test(line), '未到点 → 归入等时间点', line);
  ok(/最近一个 .* 还有 \d+ 分钟/.test(line), '未到点 → 给「还有 N 分钟」', line);
  ok(/可立即复查 0 条/.test(line), '未到点 → 不进可立即复查（这正是 f-648 的 bug）', line);
}

// ③ 等人 / 条件不明
{
  const line = runReport([
    blocked('f-c', '等望月填凭据，不需要我做别的', { owner: 'human' }),
    blocked('f-d', '', { owner: '' }),
  ]);
  ok(/等人 1 条/.test(line), 'human → 计入等人', line);
  ok(/条件不明 1 条/.test(line), '抽不出条件 → 计入条件不明', line);
  ok(/blocked 复查 2 条/.test(line), '总数对得上', line);
}

// ④ 三桶相加 = 总数（不重不漏）
{
  const later = new Date();
  later.setHours(later.getHours() + 2, 0, 0, 0);
  const clock = `${String(later.getHours()).padStart(2, '0')}:00`;
  const line = runReport([
    blocked('f-1', 'GET /api/v1/ops/deploy 的 dirty == 0'),
    blocked('f-2', `${clock} 之后跑 python superassets/tools/prod_ops.py deploy --projects supertune`),
    blocked('f-3', '等授权', { owner: 'human' }),
    blocked('f-4', '', { owner: '' }),
  ]);
  const nums = [...line.matchAll(/(?:可立即复查|等时间点|等人|条件不明) (\d+) 条/g)].map((m) => Number(m[1]));
  // 三桶口径：可立即复查 + 等时间点 + 等人 + 条件不明 = 4
  ok(nums.length >= 4 && nums.slice(0, 4).reduce((a, b) => a + b, 0) === 4, '三桶相加 = blocked 总数', `${JSON.stringify(nums)} / ${line}`);
}

console.log(`\n${pass} passed`);
