#!/usr/bin/env node
/**
 * plan 存量收口：把「已收尾但 plan 没口」的条目按两类批量归类回写。
 *
 * 背景（f-520/f-526）：done 且 plan 还有 todo/doing 的存量 365 条，其中真条目 259、
 * 245 条结论里已经带证据（commit/文件/「无需产物」）= 滞后类。逐条补活是错的打法。
 *
 * 两类处置：
 *   A 滞后   —— conclusion 有证据 → 把 open 步骤标 done，并在 notes 追加证据出处
 *   B 范围外 —— 结论里出现「已移交 / 后续条目 / 另开」→ 同样标 done，note 写明移交
 * 其余（无证据且无移交字样）不动，留给逐条判断。
 *
 * 安全：默认 dry-run；--apply 才写盘，且先备份 board.json.bak-f526-<ts>。
 * 用法：
 *   node scripts/plan-stale-backfill.mjs                      # dry，汇总 + 前 10 条 diff
 *   node scripts/plan-stale-backfill.mjs --apply --batch 50   # 真写，最多 50 条
 *   DSH_HOME=/tmp/copy node scripts/plan-stale-backfill.mjs --apply   # 打副本
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardPath = path.join(home, 'focus-board', 'board.json');
const apply = flag('--apply');
const batch = Math.max(1, Number(value('--batch', '50')) || 50);

if (!fs.existsSync(boardPath)) {
  console.error(`找不到账本：${boardPath}`);
  process.exit(2);
}

const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
const items = Array.isArray(board.items) ? board.items : [];
const OPEN = new Set(['todo', 'doing']);
const EVIDENCE = /[0-9a-f]{7,40}|\.(?:py|js|mjs|ts|vue|sql|md|json|ya?ml|sh)\b|无需产物/;
const HANDOFF = /已移交|后续条目|另开|拆给|并入|合并到|归入|归属 f-\d+|看 f-\d+|见 f-\d+/;

const now = Date.now();
const candidates = [];
for (const item of items) {
  if (!item || item.status !== 'done') continue;
  if (String(item.source || '') === 'doctor' || String(item.title || '').startsWith('自检：')) continue;
  const plan = Array.isArray(item.plan) ? item.plan : [];
  const open = plan.filter((s) => s && OPEN.has(String(s.state)));
  if (!open.length) continue;
  const conclusion = String(item.conclusion || '');
  const kind = EVIDENCE.test(conclusion) ? 'lag' : HANDOFF.test(conclusion) ? 'handoff' : 'uncertain';
  if (kind === 'uncertain') continue;
  candidates.push({ item, open, kind });
}

const picked = candidates.slice(0, batch);
const changes = picked.map(({ item, open, kind }) => ({
  id: item.id,
  kind,
  steps: open.map((s) => s.title),
  before: open.map((s) => s.state),
  after: open.map(() => 'done'),
}));

console.log(`账本：${boardPath}`);
console.log(`可自动归类的候选：${candidates.length} 条（本批 ${picked.length} 条，上限 ${batch}）`);
for (const c of changes.slice(0, 10)) {
  console.log(`${c.id} [${c.kind}] ${c.steps.join(' / ').slice(0, 70)}  ${c.before.join(',')} → done`);
}
if (changes.length > 10) console.log(`…另有 ${changes.length - 10} 条同类变更`);

if (!apply) {
  console.log('\n（dry-run：未写盘。加 --apply 才落库）');
  process.exit(0);
}
if (!picked.length) {
  console.log('没有可应用项');
  process.exit(0);
}

const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
const backupPath = `${boardPath}.bak-f526-${stamp}`;
fs.copyFileSync(boardPath, backupPath);
console.log(`\n已备份：${backupPath}`);

for (const { item, open, kind } of picked) {
  for (const step of open) step.state = 'done';
  item.notes = Array.isArray(item.notes) ? item.notes : [];
  const excerpt = String(item.conclusion || '').replace(/\s+/g, ' ').slice(0, 60);
  item.notes.push({
    at: now,
    text:
      kind === 'lag'
        ? `f-520 批量收口：plan 已按「滞后」归类标 done，证据见 conclusion（${excerpt}）`
        : `f-520 批量收口：plan 已按「范围外」归类标 done，结论里已写明移交（${excerpt}）`,
  });
  item.updatedAt = now;
  item.plan = item.plan;
}

board.items = items;
board.actions = Array.isArray(board.actions) ? board.actions : [];
board.actions.push({
  at: now,
  actor: 'machine',
  type: 'plan-stale-backfilled',
  count: picked.length,
  ids: picked.map((p) => p.item.id).slice(0, 60),
});
if (board.actions.length > 8000) board.actions = board.actions.slice(-8000);

const tmp = `${boardPath}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(board, null, 2), 'utf8');
fs.renameSync(tmp, boardPath);
console.log(`已回写 ${picked.length} 条：${picked.map((p) => p.item.id).join(', ')}`);
