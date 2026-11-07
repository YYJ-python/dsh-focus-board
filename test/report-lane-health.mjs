/**
 * f-641 单测：报告要能把「车道停摆」与「机器瞎派」分开。
 *
 * 实证：01:08 报告只说「有效轮次 77/436（18%）、空转 359」，读者看不出机机车道只剩 1 条 open
 * （blocked 10 / done 427）—— 有效率低的主因之一其实是「没活可派」。
 *
 * 判据（用临时 DSH_HOME 真跑 sched-report.mjs，读「车道健康度」那一行）：
 *   ① 可推进 0~2 条 → 文案含「车道接近停摆」且数字对得上；
 *   ② 可推进 3~5 条 → 「车道偏瘦」；
 *   ③ 可推进 >5 条 → 「车道正常」；
 *   ④ 「近 1 小时派发 N 轮」只数 `auto-queued` 且 1 小时内的动作（旧的/别的类型不算）。
 *
 * 跑法：node test/report-lane-health.mjs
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
const now = Date.now();

const runReport = ({ open, blocked, dispatchLastHour = 0, dispatchOld = 0 }) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lane-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  const items = [];
  for (let i = 0; i < open; i += 1) {
    items.push({ id: `f-o${i}`, title: `在办 ${i}`, status: 'open', lane: 'auto', updatedAt: now - 60000 });
  }
  for (let i = 0; i < blocked; i += 1) {
    items.push({ id: `f-b${i}`, title: `受阻 ${i}`, status: 'blocked', lane: 'auto', stall: { owner: 'machine' } });
  }
  const actions = [];
  for (let i = 0; i < dispatchLastHour; i += 1) {
    actions.push({ at: now - 60 * 1000 * (i + 1), actor: 'scheduler', type: 'auto-queued' });
  }
  for (let i = 0; i < dispatchOld; i += 1) {
    actions.push({ at: now - 3 * 60 * 60 * 1000, actor: 'scheduler', type: 'auto-queued' });
  }
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify({ version: 1, seq: 1, items, directions: [], lessons: [], actions, sched: { runs: {} } }),
    'utf8',
  );
  const out = execFileSync(process.execPath, [script], {
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
  });
  return { line: out.split('\n').find((l) => l.includes('车道健康度')) || '', out };
};

// ① 可推进 1 条
{
  const { line } = runReport({ open: 1, blocked: 10, dispatchLastHour: 4 });
  ok(line.includes('可推进 1 条'), '可推进 1 条：数字对得上', line);
  ok(line.includes('车道接近停摆'), '可推进 1 条：判为接近停摆', line);
  ok(line.includes('blocked 10 条'), 'blocked 数对得上', line);
  ok(line.includes('近 1 小时派发 4 轮'), '近 1 小时派发数对得上', line);
}

// ② 可推进 4 条
{
  const { line } = runReport({ open: 4, blocked: 2 });
  ok(line.includes('可推进 4 条'), '可推进 4 条：数字对得上', line);
  ok(line.includes('车道偏瘦'), '可推进 4 条：判为偏瘦', line);
}

// ③ 可推进 9 条
{
  const { line } = runReport({ open: 9, blocked: 0 });
  ok(line.includes('可推进 9 条'), '可推进 9 条：数字对得上', line);
  ok(line.includes('车道正常'), '可推进 9 条：判为正常', line);
}

// ④ 只数 1 小时内的 auto-queued
{
  const { line } = runReport({ open: 6, blocked: 1, dispatchLastHour: 2, dispatchOld: 7 });
  ok(line.includes('近 1 小时派发 2 轮'), '旧的 auto-queued 不计入 1 小时窗口', line);
}

console.log(`\n${pass} passed`);
