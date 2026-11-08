/**
 * f-753 单测：「空转明细」必须按在办 / 历史拆开。
 *
 * 实证 13:01：`空转明细 最近 20 条里前 3：f-736(no-write)×4、f-735(no-write)×4、f-732(note-only)×2`
 * 而这三条**全是 done** —— f-668 只把 Top 行拆了「在办 / 历史」，明细行没跟上，
 * 同一份报告里 Top 说 f-742×4、f-739×1，明细列的全是已收尾条目。
 *
 * 判据（临时 DSH_HOME 真跑 sched-report.mjs，读「空转明细」那段）：
 *   ① 明细分两段：`空转明细·在办：…` 与 `空转明细·历史样本：…（均已收尾，不构成当前节奏）`；
 *   ② 在办段只列当前 open/doing 的条目，done 条目只出现在历史段；
 *   ③ 在办段为空时写「当前没有在办条目在记空转」；
 *   ④ 同一条目跨 kind 时按 id 合并（不占两个名额）。
 *
 * 跑法：node test/report-waste-detail.mjs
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

const runReport = (items, recent) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-detail-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify({ version: 1, seq: 100, items, directions: [], lessons: [], actions: [], sched: { runs: {}, waste: { recent } } }),
    'utf8',
  );
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  return out.split('\n').find((l) => l.includes('空转明细')) || '';
};

const item = (id, status) => ({ id, title: id, status, lane: 'auto', createdAt: now - 86400000, updatedAt: now - 60000 });
// 样本的 kind 字段才是汇总依据（why 只给归因行用），两者在真账本里同值
const sample = (id, kind = 'no-write', at = now - 60000) => ({ itemId: id, kind, why: kind, at, idle: 2 });

// ① 全是已收尾：在办段为空，done 条目只出现在历史段
{
  const items = [item('h1', 'done'), item('h2', 'done'), item('h3', 'done')];
  const recent = [sample('h1'), sample('h1'), sample('h2'), sample('h3', 'note-only')];
  const line = runReport(items, recent);
  ok(/空转明细·在办：当前没有在办条目在记空转/.test(line), '全收尾：在办段写「当前没有在办条目在记空转」', line);
  ok(/空转明细·历史样本：.*均已收尾，不构成当前节奏/.test(line), '全收尾：历史段写明均已收尾', line);
  ok(/h1\(no-write\)×2/.test(line), '全收尾：历史段列出 h1×2', line);
}

// ② 有在办条目：在办段只列 open/doing，done 不进在办段
{
  const items = [item('l1', 'open'), item('l2', 'done'), item('l3', 'doing')];
  const recent = [sample('l1'), sample('l2'), sample('l3', 'note-only'), sample('l2')];
  const line = runReport(items, recent);
  const livePart = line.split('；')[0] || '';
  const historyPart = line.split('；')[1] || '';
  ok(/空转明细·在办：.*l1/.test(livePart), '有在办：在办段含 l1', livePart);
  ok(/l3/.test(livePart), '有在办：在办段含 l3', livePart);
  ok(!/l2/.test(livePart), '有在办：done 的 l2 不进在办段', livePart);
  ok(/l2/.test(historyPart), '有在办：l2 落在历史段', historyPart);
}

// ③ 同一条目跨 kind 按 id 合并（不占两个名额）
{
  const items = [item('m1', 'open')];
  const recent = [sample('m1', 'no-write'), sample('m1', 'no-write'), sample('m1', 'note-only')];
  const line = runReport(items, recent);
  const occurrences = (line.match(/m1\(/g) || []).length;
  ok(occurrences === 1, '跨 kind 合并：m1 只出现一次', String(occurrences));
  ok(/m1\(no-write×2\/note-only×1\)×3/.test(line), '跨 kind 合并：括号里带两种 kind 与各自次数（按次数降序）', line);
}

console.log(`\n${pass} passed`);
