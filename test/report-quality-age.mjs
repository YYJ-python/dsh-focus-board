/**
 * f-765 单测：七品质行必须标明「这份分数是哪一刻算的」。
 *
 * 实证 14:02：`七品质：… 兑现 5/7，无数据：懂人类、干活利索` 而同屏下面写
 * 「当前口径 近 26 条空转样本里仍在办 8 条（31%）」—— 账本里 `sched.qualityAt` 是
 * 196 分钟前，缓存冒充了实时值。这条给行尾加采样龄。
 *
 * 判据（临时 DSH_HOME 真跑 sched-report.mjs，读「七品质」那行）：
 *   ① 龄 < 30 分钟 → 出现 `（新：算于 N 分钟前）`；
 *   ② 30 分钟 ≤ 龄 < 6 小时 → 出现 `（算于 N 分钟前）`，且**不**出现「已过期」；
 *   ③ 龄 ≥ 6 小时 → 出现「已过期」提示；
 *   ④ 有 quality 但缺 qualityAt → `（采样时刻未知）`。
 *
 * 跑法：node test/report-quality-age.mjs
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
const quality = [
  { id: 'proactive', name: '主动', state: 'ok', detail: '596 轮' },
  { id: 'efficient', name: '干活利索', state: 'no-data', detail: '当前效率 N/A' },
];

const runReport = (schedExtra) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-quality-age-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify(
      {
        version: 1,
        seq: 10,
        items: [],
        directions: [],
        lessons: [],
        actions: [],
        sched: { runs: {}, quality, ...schedExtra },
      },
      null,
      0,
    ),
    'utf8',
  );
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  return out.split('\n').find((l) => l.includes('七品质')) || '';
};

// ① 10 分钟前 → 标「新」
{
  const line = runReport({ qualityAt: now - 10 * 60000 });
  ok(/（新：算于 10 分钟前）/.test(line), '龄 10 分钟 → 标「新」', line);
  ok(!/已过期/.test(line), '龄 10 分钟 → 不提示过期', line);
}

// ② 196 分钟前 → 只标龄，不说过期（正是本条的实测值）
{
  const line = runReport({ qualityAt: now - 196 * 60000 });
  ok(/（算于 196 分钟前）/.test(line), '龄 196 分钟 → 标「算于 196 分钟前」', line);
  ok(!/已过期/.test(line), '龄 196 分钟（<6h）→ 不提示过期', line);
}

// ③ 7 小时前 → 提示已过期
{
  const line = runReport({ qualityAt: now - 7 * 3600 * 1000 });
  ok(/已过期/.test(line), '龄 7 小时 → 提示已过期', line);
  ok(/空转归因\/车道健康度/.test(line), '过期提示指向下面的实时口径', line);
}

// ④ 有 quality 但缺 qualityAt
{
  const line = runReport({});
  ok(/（采样时刻未知）/.test(line), '缺 qualityAt → 采样时刻未知', line);
}

console.log(`\n${pass} passed`);
