#!/usr/bin/env node
/**
 * refresh-quality.mjs —— 把账本里**落盘的**七品质快照（sched.quality）按当前代码重算一次。
 *
 * 为什么需要它（f-720，2026-11-08 实测）：
 *   `sched.quality` 由 `doctorTick` 写，而 doctorTick 有 **6 小时节流**。所以「探针口径改对了」
 *   不等于「报告立刻变对」：改完代码后，报告读到的还是旧代码写下的那份快照 ——
 *   实测 `sched.quality.efficient` 仍是旧口径「空转 504/586（86%）state=gap」，
 *   而当前代码算出来是「当前口径 15%…state=ok」。报告那行 ✗ 是**陈旧缓存**，不是又分叉了。
 *
 * 口径：快照只是**派生缓存**，唯一来源仍是 `qualitySnapshot(board)`（本脚本直接调它，不另算）。
 *
 * 用法：
 *   node scripts/refresh-quality.mjs            # 需要时才写（默认）
 *   node scripts/refresh-quality.mjs --dry-run  # 只打印差异
 *   node scripts/refresh-quality.mjs --force    # 即使一样也重写 qualityAt
 *
 * 安全：只改 sched.quality / sched.qualityAt 两个键，其余原样；写前把账本备份到
 * `board.json.bak-quality-<时间戳>`，写用 tmp+rename（不留半截文件）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const FORCE = args.has('--force');

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardPath = path.join(dshHome, 'focus-board', 'board.json');
if (!fs.existsSync(boardPath)) {
  console.error(`找不到账本：${boardPath}`);
  process.exit(2);
}

// 借单测同款手法：把 index.js 复制到 test/.tmp/ 并导出 qualitySnapshot，
// 这样算的是插件真代码（index.js 是插件入口，不能直接 import）。
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const root = path.resolve(here, '..');
const tmpDir = path.join(root, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copy = path.join(tmpDir, `quality-refresh-${Date.now()}.mjs`);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(path.join(root, 'index.js'), 'utf8')}\nexport { qualitySnapshot as __q };\n`,
  'utf8',
);
const { __q } = await import(`file://${copy.replace(/\\/g, '/')}`);

const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
const now = Date.now();
const snap = __q(board, now);

const sched = board.sched && typeof board.sched === 'object' ? board.sched : (board.sched = {});
const before = Array.isArray(sched.quality) ? sched.quality : null;
const pick = (rows) => (rows || []).map((r) => `${r.id}:${r.state}:${String(r.detail || '').slice(0, 60)}`);
const same = before && JSON.stringify(pick(before)) === JSON.stringify(pick(snap));

console.log(`账本：${boardPath}`);
console.log(`旧快照 qualityAt=${sched.qualityAt ? new Date(sched.qualityAt).toLocaleString('zh-CN') : '(无)'}`);
for (const row of snap) {
  const old = (before || []).find((x) => x.id === row.id);
  const mark = old && old.state === row.state && String(old.detail || '') === String(row.detail || '') ? '  ' : '≠ ';
  console.log(`${mark}${row.name}(${row.id}) 旧=${old ? old.state : '(无)'} 新=${row.state} ｜ ${row.detail}`);
}
if (same && !FORCE) {
  console.log('\n快照与当前代码算出的一致，无需重写（要强制重写 qualityAt 加 --force）。');
  process.exit(0);
}
if (DRY) {
  console.log('\n--dry-run：不写盘。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = `${boardPath}.bak-quality-${stamp}`;
fs.copyFileSync(boardPath, backup);
sched.quality = snap;
sched.qualityAt = now;
const tmp = `${boardPath}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(board), 'utf8');
fs.renameSync(tmp, boardPath);
console.log(`\n已重写 sched.quality（备份：${path.basename(backup)}）`);
