#!/usr/bin/env node
/**
 * 只读探针：列出「已收尾但 plan 还没收口」的条目，并分成两类。
 *
 * 为什么需要（l-465）：`status=done` 且 plan 里还有 todo/doing 的条目不是「259 个 bug」，
 * 而是两类数据卫生问题：
 *   A 滞后   —— 活干完了，但 close/update 没把 plan 回写（f-404 修了机器端根因）
 *   B 范围外 —— 那几步开工后被划给别的条目（f-103→f-104），但 plan 上没标移交
 * 另外还有一大类是 doctor 自检条目自身（f-487 已止住新增，属历史存量）——必须分开数，
 * 否则会把「自己在检查自己」的噪声当成欠账。
 *
 * 用法：
 *   node scripts/plan-stale-report.mjs               # 汇总 + 前 20 条
 *   node scripts/plan-stale-report.mjs --all         # 全部明细（id 一行一条）
 *   node scripts/plan-stale-report.mjs --json        # 机器可读
 *   DSH_HOME=/tmp/x node scripts/plan-stale-report.mjs   # 只读别的账本副本
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardPath = path.join(home, 'focus-board', 'board.json');

if (!fs.existsSync(boardPath)) {
  console.error(`找不到账本：${boardPath}`);
  process.exit(2);
}

const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
const items = Array.isArray(board.items) ? board.items : [];
const OPEN_STEPS = new Set(['todo', 'doing']);

const rows = [];
for (const item of items) {
  if (!item || item.status !== 'done') continue;
  const plan = Array.isArray(item.plan) ? item.plan : [];
  const open = plan.filter((step) => step && OPEN_STEPS.has(String(step.state)));
  if (!open.length) continue;
  const isDoctor = String(item.source || '') === 'doctor' || String(item.title || '').startsWith('自检：');
  rows.push({
    id: item.id,
    title: String(item.title || '').slice(0, 60),
    isDoctor,
    openSteps: open.map((step) => String(step.title || '')),
    conclusionHasEvidence: /[0-9a-f]{7,40}|\.(?:py|js|mjs|ts|vue|sql|md|json|ya?ml|sh)\b|无需产物/.test(
      String(item.conclusion || ''),
    ),
  });
}

const real = rows.filter((row) => !row.isDoctor);
const doctor = rows.filter((row) => row.isDoctor);
const withEvidence = real.filter((row) => row.conclusionHasEvidence);

if (args.has('--json')) {
  console.log(JSON.stringify({ total: rows.length, doctorSelf: doctor.length, real: real.length, items: real }, null, 2));
  process.exit(0);
}

console.log(`账本：${boardPath}`);
console.log(`done 但 plan 未收口：共 ${rows.length} 条`);
console.log(`  · doctor 自检条目自身：${doctor.length} 条（f-487 已止住新增，属历史存量）`);
console.log(`  · 真条目：${real.length} 条（其中结论里已带证据的 ${withEvidence.length} 条 → 大概率是「滞后」，可核对后直接标 done）`);
console.log('');
console.log('处置口径（l-465）：滞后 → 核对证据后标 done + note 写证据出处；范围外 → 标 done + note 写「已移交 X」。');
console.log('不要写 dropped：plan 状态白名单只有 done/doing/todo/blocked，dropped 会被折回 todo。');
console.log('');

const shown = args.has('--all') ? real : real.slice(0, 20);
for (const row of shown) {
  const mark = row.conclusionHasEvidence ? '滞后?' : '待判';
  console.log(`${row.id} [${mark}] ${row.title}`);
  console.log(`    未收口：${row.openSteps.join(' / ').slice(0, 160)}`);
}
if (!args.has('--all') && real.length > shown.length) {
  console.log(`…另有 ${real.length - shown.length} 条，用 --all 看全量`);
}
