/**
 * f-774 单测：「同会话在途」闸的可见性 —— 零跳过也要能解释。
 *
 * 背景：f-769 的闸 15:55 随宿主生效后，报告里没有那行（只在 skipped||seen 有值时才打印），
 * 于是「闸在工作但没对象」与「闸根本没跑到」长得一样 —— f-703 踩过同一个坑。
 *
 * 判据（临时 DSH_HOME 真跑 sched-report.mjs）：
 *   ① 有评估有跳过 → 三个数字都出，且带「最近一轮评估」字样；
 *   ② 有评估零跳过 → 出现「跳过 0 条＝评估过但都不在途」；
 *   ③ 零评估且可推进>0 → 出现「闸没跑到」提示；
 *   ④ 零评估且可推进=0 → 不出这行（没东西可派时不该刷屏）。
 *
 * 跑法：node test/report-inflight-eval.mjs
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

const runReport = (sched, items = []) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-inflight-eval-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify({ version: 1, seq: 9, items, directions: [], lessons: [], actions: [], sched: { runs: {}, ...sched } }, null, 0),
    'utf8',
  );
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  return out.split('\n').find((l) => l.includes('同会话在途')) || '';
};

const machineItem = (id) => ({
  id,
  title: id,
  status: 'open',
  lane: 'auto',
  sessionId: `sess-${id}`,
  createdAt: now - 60000,
  updatedAt: now - 60000,
  notes: [],
  artifacts: [],
  plan: [],
});

// ① 有评估有跳过
{
  const line = runReport(
    { sessionInflightChecked: 3, sessionInflightSkipped: 2, sessionInflightSeen: 1, sessionInflightCheckedAt: now, sessionInflightSeenAt: now },
    [machineItem('f-a')],
  );
  ok(/最近一轮评估 3 条/.test(line), '有评估：显示评估 3 条', line);
  ok(/累计跳过 2 条/.test(line), '有评估：显示跳过 2 条', line);
  ok(/最近认出 1 个会话/.test(line), '有评估：显示认出 1 个会话', line);
}

// ② 有评估零跳过
{
  const line = runReport({ sessionInflightChecked: 4, sessionInflightSkipped: 0, sessionInflightCheckedAt: now }, [machineItem('f-b')]);
  ok(/最近一轮评估 4 条/.test(line), '零跳过：仍显示评估 4 条', line);
  ok(/跳过 0 条＝评估过但都不在途/.test(line), '零跳过：解释为「评估过但都不在途」', line);
}

// ③ 零评估且可推进>0 → 闸没跑到
{
  const line = runReport({}, [machineItem('f-c'), machineItem('f-d')]);
  ok(/闸没跑到/.test(line), '零评估 + 可推进>0 → 提示「闸没跑到」', line);
}

// ④ 零评估且可推进=0 → 不出这行
{
  const line = runReport({}, []);
  ok(line === '', '零评估 + 无可推进 → 不刷屏', line);
}

console.log(`\n${pass} passed`);
