/**
 * f-702 单测：退役的方向不许再挂着原生定时任务（会按点空醒 = 纯烧钱，d-19 口径）。
 *
 * 现场：2026-11-08 06:45 宿主报告「schedule-… 被删了」，对应 d-20「超级焦点」；d-20 那时已被退役，
 * 两种状态本来一致。但**这条不变量原来没有任何机器判据** —— 谁手一抖留下 nativeScheduleId，
 * 就会继续每小时醒一次、每次只证明「同一件事已经做完了」。
 *
 * 判据：
 *   ① 退役 + 有 nativeScheduleId → 报告必须点名警告，且 stats.retiredDirs.withNative 列出 id；
 *   ② 退役 + 已清空 → 不出现警告（别制造噪声）；
 *   ③ 活着的方向有 nativeScheduleId 是正常的（那是它的闹钟），不算警告。
 *
 * 跑法：node test/retired-no-schedule.mjs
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
const run = (directions) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-retired-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify({ version: 1, seq: 1, items: [], directions, lessons: [], actions: [], sched: { runs: {} } }),
    'utf8',
  );
  try {
    const text = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
    const json = execFileSync(process.execPath, [script, '--json'], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
    return { text, stats: JSON.parse(json) };
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

// ① 退役但还挂着任务 → 警告 + stats 点名
{
  const { text, stats } = run([
    { id: 'd-20', title: '超级焦点', status: 'retired', enabled: false, nativeScheduleId: 'schedule-ae724e9b-9f82' },
  ]);
  const line = text.split('\n').find((l) => l.includes('退役方向仍挂着原生定时任务')) || '';
  ok(Boolean(line), '① 退役方向仍挂任务 → 报告点名', line);
  ok(/d-20/.test(line), '① 警告里带方向 id', line);
  ok(/空醒/.test(line), '① 警告说清后果（空醒）', line);
  ok(Array.isArray(stats.retiredDirs.withNative) && stats.retiredDirs.withNative[0] === 'd-20', '① --json 里 retiredDirs.withNative 列出 d-20',
    JSON.stringify(stats.retiredDirs));
}

// ② 退役且已清空 → 不提；③ 活着的方向挂任务不算
{
  const { text, stats } = run([
    { id: 'd-20', title: '超级焦点', status: 'retired', enabled: false, nativeScheduleId: '' },
    { id: 'd-2', title: '调度完善', status: 'active', enabled: true, nativeScheduleId: 'schedule-live-1' },
  ]);
  ok(!/退役方向仍挂着原生定时任务/.test(text), '② 退役已清空 → 不出现警告（不制造噪声）');
  ok(stats.retiredDirs.total === 1 && stats.retiredDirs.withNative.length === 0, '② --json 计数正确（1 条退役 / 0 条带任务）',
    JSON.stringify(stats.retiredDirs));
  ok(!/d-2（schedule-live-1）/.test(text), '③ 活着的方向挂任务不算警告');
}

// ④ 真账本：d-20 已退役且已清空 → 现在不该有这条警告
{
  const realHome = process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.dsh') : path.join(os.homedir(), '.dsh');
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: realHome }, encoding: 'utf8' });
  const flagged = out.split('\n').find((l) => l.includes('退役方向仍挂着原生定时任务')) || '';
  ok(flagged === '', '④ 真账本没有「退役还挂任务」的方向', flagged);
}

console.log(`\n${pass} passed`);
