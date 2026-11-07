/**
 * f-526 单测：plan 存量收口的两个脚本（report 分类 / backfill 回写）行为正确。
 *
 * 判据：
 *   ① report 能把「done 但 plan 未收口」分成 doctor 自检自身 vs 真条目，并标出「结论带证据」；
 *   ② backfill 默认 dry-run 不写盘；
 *   ③ --apply 只动「结论带证据」与「结论写明移交」的两类，uncertain 不动、doctor 条目不动；
 *   ④ 回写后 plan 全 done，且 notes 追加了证据出处的 note；
 *   ⑤ apply 前会留备份。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真账本。
 * 跑法：node test/plan-stale.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-plan-stale-'));
const boardDir = path.join(home, 'focus-board');
fs.mkdirSync(boardDir, { recursive: true });

const NOW = new Date('2026-11-07T18:00:00+08:00').getTime();
const board = {
  version: 1,
  seq: 10,
  items: [
    // lag：已收尾、plan 还有 todo、结论带 commit 证据
    {
      id: 'f-1',
      title: '滞后型条目',
      status: 'done',
      lane: 'auto',
      createdAt: NOW - 86400000,
      updatedAt: NOW - 3600000,
      conclusion: '已修，提交 abc1234 并通过 test/x.mjs',
      plan: [
        { title: '第一步', state: 'done' },
        { title: '第二步', state: 'todo' },
      ],
      notes: [],
    },
    // handoff：结论写明并入别处
    {
      id: 'f-2',
      title: '范围外条目',
      status: 'done',
      lane: 'auto',
      createdAt: NOW - 86400000,
      updatedAt: NOW - 3600000,
      conclusion: '并入主焦点 f-9，本条不单独派活',
      plan: [{ title: '唯一的步', state: 'todo' }],
      notes: [],
    },
    // uncertain：没有证据也没有移交字样 → 不该动
    {
      id: 'f-3',
      title: '待判条目',
      status: 'done',
      lane: 'auto',
      createdAt: NOW - 86400000,
      updatedAt: NOW - 3600000,
      conclusion: '做完了但没有可核对的落点',
      plan: [{ title: '某一步', state: 'doing' }],
      notes: [],
    },
    // doctor 自检条目 → 不该动
    {
      id: 'f-4',
      title: '自检：某条已收尾但 plan 还有一步',
      status: 'done',
      lane: 'auto',
      source: 'doctor',
      createdAt: NOW - 86400000,
      updatedAt: NOW - 3600000,
      conclusion: '自检结论',
      plan: [{ title: '核对', state: 'todo' }],
      notes: [],
    },
  ],
  directions: [],
  sched: { jobs: [], runs: {} },
  actions: [],
};
const boardPath = path.join(boardDir, 'board.json');
fs.writeFileSync(boardPath, JSON.stringify(board, null, 2), 'utf8');

let pass = 0;
const fail = (name, extra = '') => {
  console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  process.exitCode = 1;
};
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail(name, extra);
  }
};

const run = (script, args = []) =>
  execFileSync(process.execPath, [path.join(repo, 'scripts', script), ...args], {
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
  });

// ① report 分类
const report = run('plan-stale-report.mjs');
ok(/共 4 条/.test(report), 'report 统计到 4 条 done-未收口', report.split('\n')[1]);
ok(/doctor 自检条目自身：1 条/.test(report), 'report 把 doctor 自检条目单独数出来');
ok(/真条目：3 条/.test(report), 'report 数出 3 条真条目');
ok(/已带证据的 1 条/.test(report), 'report 标出结论带证据的条数');

// ② dry-run 不写盘
const before = fs.readFileSync(boardPath, 'utf8');
run('plan-stale-backfill.mjs');
ok(fs.readFileSync(boardPath, 'utf8') === before, 'backfill 默认 dry-run 不写盘');

// ③④ apply
const applied = run('plan-stale-backfill.mjs', ['--apply', '--batch', '50']);
ok(/已回写 2 条/.test(applied), 'apply 只回写 lag + handoff 两条', applied.trim().split('\n').pop());
const after = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
const pick = (id) => after.items.find((item) => item.id === id);
ok(pick('f-1').plan.every((s) => s.state === 'done'), 'f-1 的 plan 全标 done');
ok(pick('f-2').plan.every((s) => s.state === 'done'), 'f-2 的 plan 全标 done');
ok(pick('f-3').plan.some((s) => s.state === 'doing'), 'f-3（uncertain）保持原样');
ok(pick('f-4').plan.some((s) => s.state === 'todo'), 'f-4（doctor 自检自身）保持原样');
ok(
  (pick('f-1').notes || []).some((n) => /f-520 批量收口/.test(n.text || '')),
  '回写时在 notes 留了证据出处',
);

// ⑤ 备份存在
const backups = fs.readdirSync(boardDir).filter((name) => name.includes('.bak-f526-'));
ok(backups.length === 1, `apply 前留了 1 份备份（实际 ${backups.length}）`);

// ⑥ 幂等：再跑一次不应再有可回写项
const again = run('plan-stale-backfill.mjs', ['--apply', '--batch', '50']);
ok(/没有可应用项/.test(again), '再跑一次没有可应用项（幂等）');

console.log(`\n${pass} passed`);
if (process.exitCode) process.exit(process.exitCode);
