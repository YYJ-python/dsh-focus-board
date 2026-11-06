#!/usr/bin/env node
/**
 * 成本一眼看：一条命令把「焦点台今天花了多少轮、花在什么时段、谁在跑」打出来。
 *
 * 为什么要有它：2026-11-06 望月问「token 和钱用量大增」，我查了四轮才拼出全景
 * （轮次 / 高峰占比 / 方向是否全关 / machineSent 是否失效）。以后一行就能看，不用再翻 board.json。
 *
 * 用法：node scripts/cost-report.mjs [--hours 24]
 * 只读，不改任何文件。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const hoursAt = args.indexOf('--hours');
const HOURS = hoursAt >= 0 ? Math.max(1, Number(args[hoursAt + 1]) || 24) : 24;
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const BOARD = path.join(HOME, 'focus-board', 'board.json');

const now = Date.now();
const since = now - HOURS * 60 * 60 * 1000;

let board = null;
try {
  board = JSON.parse(fs.readFileSync(BOARD, 'utf8'));
} catch (error) {
  console.error(`读不到账本：${BOARD}\n${error.message}`);
  process.exit(2);
}

const actions = Array.isArray(board.actions) ? board.actions : [];
const within = (type) => actions.filter((a) => a && a.type === type && Number(a.at || 0) > since);

// 北京时间判断高峰（周一至周五 9–12 / 14–18）
const isPeak = (ms) => {
  const bj = new Date(ms + 8 * 60 * 60 * 1000);
  const day = bj.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = bj.getUTCHours();
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
};

const rounds = [...within('auto-done'), ...within('direction-done'), ...within('rejudge')];
const peak = rounds.filter((a) => isPeak(Number(a.at || 0))).length;
const byHour = new Map();
for (const a of rounds) {
  const key = new Date(Number(a.at || 0) + 8 * 60 * 60 * 1000).toISOString().slice(11, 13);
  byHour.set(key, (byHour.get(key) || 0) + 1);
}

// 最近一小时的机机派发（与小时闸口径一致：数 auto-queued 的 count）
const hourAgo = now - 60 * 60 * 1000;
let machineHour = 0;
for (const a of within('auto-queued')) {
  const at = Number(a.at || 0);
  if (at > hourAgo) machineHour += Math.max(1, Number(a.count || 1));
}

const dirs = Array.isArray(board.directions) ? board.directions : [];
const activeDirs = dirs.filter((d) => d && d.status === 'active');
const enabledDirs = activeDirs.filter((d) => d.enabled);
const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
const machineSent = Array.isArray(sched.machineSent) ? sched.machineSent : [];

const pct = (n, total) => (total ? `${Math.round((n / total) * 100)}%` : '—');

console.log(`焦点台成本快照 · 近 ${HOURS} 小时 · ${new Date(now).toLocaleString('zh-CN')}`);
console.log('────────────────────────────────────────');
console.log(`LLM 轮次        ${rounds.length}  （机机 ${within('auto-done').length} / 方向 ${within('direction-done').length} / 重判 ${within('rejudge').length}）`);
console.log(`高峰时段占比    ${peak} 轮 = ${pct(peak, rounds.length)}（工作日 9–12 / 14–18 单价翻倍）`);
console.log(`最近一小时机机  ${machineHour} 轮（上限：平峰 12 / 高峰 4）  machineSent=${machineSent.length}`);
console.log(`方向            active ${activeDirs.length} · 开着 ${enabledDirs.length}${enabledDirs.length === 0 && activeDirs.length ? '  ⚠ 全关（自动化静默）' : ''}`);
console.log(`调度            enabled=${sched.enabled !== false} · jobs=${(sched.jobs || []).length}`);
if (byHour.size) {
  const rows = [...byHour.entries()].sort();
  console.log('按小时（北京）');
  for (const [h, n] of rows) console.log(`  ${h}:00  ${String(n).padStart(3)} ${'█'.repeat(Math.min(40, n))}`);
}
const topItems = new Map();
for (const a of within('auto-done')) topItems.set(a.itemId || '?', (topItems.get(a.itemId || '?') || 0) + 1);
const top = [...topItems.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
if (top.length) {
  console.log('最耗轮次的条目');
  for (const [id, n] of top) console.log(`  ${id}  ${n} 轮`);
}
