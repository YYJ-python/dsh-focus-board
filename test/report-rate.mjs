/**
 * f-693 单测：判据①的「有效轮次 17%」是存量，不能当当前效率。
 *
 * 实证（2026-11-08 04:39）：`waste={rounds:527,noop:438}` → 17%，但最近 8 条空转样本里 7 条
 * 目标条目现已 done，车道此刻可推进 0 条。17% 被当成「机器在瞎派」的证据已经误读两次（l-722、l-749）。
 *
 * 判据（纯函数 effectiveRate + 真跑 sched-report 读那一行）：
 *   ① 已收尾（done/dropped）的样本必须被排除，并在 rate 里剔除计数；
 *   ② blocked 的样本同样排除（它现在不会再被派发）；
 *   ③ 可推进 0 条 → rate 必须是 null，报告那一段必须写 N/A（不许给出一个像效率的数）。
 *
 * 跑法：node test/report-rate.mjs
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SCHED_REPORT_LIB = '1';
const { effectiveRate } = await import(new URL(`../scripts/sched-report.mjs?t=${Date.now()}`, import.meta.url).href);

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

const at = Date.now();
const item = (id, status) => ({ id, title: id, status, lane: 'auto', updatedAt: at - 60000 });
const sample = (itemId, count) => ({ itemId, at, kind: 'no-write', idle: 2, why: 'session-busy', count });

// ① 排除已收尾：1 条在办 + 7 条已 done（复现实测比例）
{
  const items = [item('f-live', 'open'), ...Array.from({ length: 7 }, (_, i) => item(`f-done${i}`, 'done'))];
  const recent = [sample('f-live', 1), ...Array.from({ length: 7 }, (_, i) => sample(`f-done${i}`, 1))];
  const r = effectiveRate({ items }, { rounds: 8, noop: 8, recent });
  ok(r.included === 1, '① 在办样本计入 1 条', `included=${r.included}`);
  ok(r.excludedDone === 7, '① 7 条已收尾样本被排除', `excludedDone=${r.excludedDone}`);
  ok(r.rate !== null && Math.abs(r.rate - 1 / 8) < 1e-9, '① rate 只按仍在办的 1/8 算', `rate=${r.rate}`);
  ok(r.total === 8, '① 样本总数 8（分母是样本数，不是历史轮次）', `total=${r.total}`);
}

// ② 排除 blocked / dropped，并把它们计数分开
{
  const items = [item('f-live', 'doing'), item('f-b', 'blocked'), item('f-x', 'dropped'), item('f-gone-yet', 'open')];
  const recent = [sample('f-live', 2), sample('f-b', 3), sample('f-x', 1), sample('f-ghost', 4)];
  const r = effectiveRate({ items }, { rounds: 10, noop: 10, recent });
  ok(r.excludedBlocked === 3, '② blocked 样本排除并计数', `excludedBlocked=${r.excludedBlocked}`);
  ok(r.excludedDropped === 1, '② dropped 样本排除并计数', `excludedDropped=${r.excludedDropped}`);
  ok(r.missing === 4, '② 账本里已不存在的条目单独计数', `missing=${r.missing}`);
  ok(r.included === 2, '② 在办（doing）样本计入', `included=${r.included}`);
  ok(r.excludedClosed === 4, '② excludedClosed = done+dropped+blocked = 4', `excludedClosed=${r.excludedClosed}`);
}

// ③ 可推进 0 条 → rate = null（报告必须显示 N/A）
{
  const items = Array.from({ length: 5 }, (_, i) => item(`f-done${i}`, 'done'));
  const recent = items.map((it) => sample(it.id, 1));
  const r = effectiveRate({ items }, { rounds: 20, noop: 20, recent });
  ok(r.advanceable === 0, '③ 可推进 0 条', `advanceable=${r.advanceable}`);
  ok(r.rate === null, '③ 可推进 0 → rate 为 null（不是 0%、不是 17%）', `rate=${r.rate}`);
  ok(r.excludedDone === 5, '③ 5 条全属已收尾', `excludedDone=${r.excludedDone}`);
}

// ④ 真跑报告：可推进 0 条那一段必须出现 N/A，且原来的存量百分比仍在
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rate-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  const items = Array.from({ length: 3 }, (_, i) => item(`f-done${i}`, 'done'));
  const board = {
    version: 1,
    seq: 1,
    items,
    directions: [],
    lessons: [],
    actions: [],
    sched: {
      runs: {},
      waste: { rounds: 89, noop: 64, recent: items.map((it) => sample(it.id, 1)) },
    },
  };
  fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
  const script = path.join(process.cwd(), 'scripts', 'sched-report.mjs');
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home, SCHED_REPORT_LIB: '' }, encoding: 'utf8' });
  const line = out.split('\n').find((l) => l.includes('有效轮次')) || '';
  ok(/全量含历史/.test(line), '④ 报告仍给出存量口径', line);
  ok(/当前口径 N\/A/.test(line), '④ 可推进 0 条时当前口径是 N/A', line);
  ok(/不能读作当前效率/.test(line), '④ 报告写明为什么不能读', line);
  ok(/89-64|25\/89/.test(line), '④ 存量数字仍是 25/89', line);
}

console.log(`\n${pass} passed`);
process.exitCode = process.exitCode || 0;
