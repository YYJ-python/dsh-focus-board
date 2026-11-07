/**
 * f-699 单测：① 空转归因的旧/新标签归一后只打一行；② 可推进 0 条时报告要说「在等哪几条、几点到点」。
 *
 * 实证（2026-11-08 06:03）：`空转归因（窗口内 20 条）：human-session 9 / 落在方向宿主会话（机机车道） 5 /
 * 机机会话还在跑上一轮 3 / 机机会话还在跑上一轮 3` —— `session-busy` 与 `machine-busy` 是同一个语义，
 * 各打一行像两种原因；`human-session` 是 f-688 之前的旧标签，直接漏出原始键名。
 * 另一头：`当前口径 N/A（可推进 0 条…）` 之后就没了，读者看不出**在等什么**（f-666 等 08:05、f-636 等 08:40）。
 *
 * 判据：
 *   ① session-busy 与 machine-busy 合成一行（计数相加），行里不出现原始键名；
 *   ② 旧标签单独一行「另有历史样本（旧标签）N 条」，不混进分布；
 *   ③ 可推进 0 条时，「当前口径」行必须列出 blocked 的到点时刻（复用 classifyRecovery，与 blocked 复查行同源）；
 *   ④ 没有时刻的 blocked（事件门 / 等人）单独计数，不硬编一个时间。
 *
 * 跑法：node test/lane-wait-null.mjs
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

const now = Date.now();
const script = path.join(process.cwd(), 'scripts', 'sched-report.mjs');

const runReport = (board) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lane-wait-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
  try {
    const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
    return out;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

const sample = (why, itemId = 'f-done') => ({ itemId, at: now - 60000, kind: 'no-write', why, idle: 1, count: 1 });
const doneItem = { id: 'f-done', title: '已收尾', status: 'done', lane: 'auto', updatedAt: now - 120000 };
const blocked = (id, next) => ({
  id,
  title: id,
  status: 'blocked',
  lane: 'auto',
  stall: { owner: 'machine', note: '' },
  next,
  updatedAt: now - 300000,
});

// ① 归因合并：两个同义标签 → 一行
{
  const board = {
    version: 1,
    seq: 1,
    items: [doneItem],
    directions: [],
    lessons: [],
    actions: [],
    sched: {
      runs: {},
      waste: { rounds: 10, noop: 10, recent: [sample('session-busy'), sample('session-busy'), sample('machine-busy')] },
    },
  };
  const out = runReport(board);
  const line = out.split('\n').find((l) => l.includes('空转归因')) || '';
  ok(/机机会话还在跑上一轮 3/.test(line), '① 同义标签合成一行且计数相加（… 3）', line);
  ok(!/session-busy/.test(line), '① 行里不再漏出原始键名 session-busy', line);
  ok((line.match(/机机会话还在跑上一轮/g) || []).length === 1, '① 「机机会话还在跑上一轮」只出现一次', line);
}

// ② 历史样本单列
{
  const board = {
    version: 1,
    seq: 1,
    items: [doneItem],
    directions: [],
    lessons: [],
    actions: [],
    sched: { runs: {}, waste: { rounds: 5, noop: 5, recent: [sample('human-session'), sample('human-session'), sample('machine-busy')] } },
  };
  const out = runReport(board);
  const line = out.split('\n').find((l) => l.includes('空转归因')) || '';
  ok(/另有历史样本（旧标签）2 条：human-session 2/.test(line), '② 旧标签单独一行并写明已被 f-688 推翻', line);
  ok(/机机会话还在跑上一轮 1/.test(line) && !/human-session 2 \//.test(line), '② 旧标签不混进当前分布', line);
}

// ③④ 可推进 0 条：N/A 之后必须说清在等谁、几点
{
  const board = {
    version: 1,
    seq: 1,
    items: [
      doneItem,
      blocked('f-666', '08:05 后（不早于 08:00 窗口关闭）跑一次只读判定：node scripts/x.mjs'),
      blocked('f-636', '08:40 判第二条（到点自动解锁）：select status from fastapi.batch'),
      blocked('f-6', '等一次「品牌推广 → 小红书」真实上传（superportal 上传页）'),
    ],
    directions: [],
    lessons: [],
    actions: [],
    sched: { runs: {}, waste: { rounds: 9, noop: 9, recent: [sample('machine-busy')] } },
  };
  const out = runReport(board);
  const line = out.split('\n').find((l) => l.includes('当前口径')) || '';
  ok(/N\/A/.test(line), '③ 仍是 N/A（不编假有效率）', line);
  ok(/车道在等 3 条 blocked/.test(line), '③ 列出在等几条', line);
  ok(/f-666 等 11-08 08:05/.test(line) || /f-666 等 .*08:05/.test(line), '③ 带上 f-666 的到点时刻', line);
  ok(/f-636 等 .*08:40/.test(line), '③ 带上 f-636 的到点时刻', line);
  ok(/另有 1 条没有时刻/.test(line), '④ 事件门（等上传）单独计数，不硬编时间', line);
  ok(/明细见下面「blocked 复查」行/.test(line), '③ 指向同一份 blocked 复核明细（不重复维护两套）', line);
}

console.log(`\n${pass} passed`);
