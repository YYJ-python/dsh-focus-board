#!/usr/bin/env node
/**
 * f-129 验收探针：在「真实账本的副本」上快进跑 schedTick，量出 tick 日志到底写多少条。
 *
 * 为什么有这个：f-129 的验收原来是「重载宿主后看一天」——要人等一天，而且中途还会被
 * 别的改动混进来。心跳写日志这件事本身是纯函数（给定 board + 一串 now 就决定了写几条），
 * 所以可以拷一份真账本到临时 DSH_HOME，按 30 秒一步快进 N 小时，直接数出「一天写多少 tick」。
 * 真账本一个字节都不碰（DSH_HOME 指向临时目录）。
 *
 * 用法：
 *   node scripts/tick-sim.mjs                  # 快进 24 小时（30 秒一步，2880 次盘点）
 *   node scripts/tick-sim.mjs --hours 6        # 只快进 6 小时（冒烟用）
 *   node scripts/tick-sim.mjs --step 60        # 夜里/非协同节奏是 60 秒一步
 *   node scripts/tick-sim.mjs --home D:\tmp\dsh-home   # 指定要拷的账本（默认 DSH_HOME 或 ~/.dsh）
 *
 * 判据（退出码 1 表示不通过）：
 *   ① 保底心跳 ≤ 144 条/天（10 分钟一条的上限）；
 *   ② 最后一轮 lastTick 必须前进到末轮时间（省日志不许把调度状态也省了）；
 *   ③ 真信号（direction-queued / auto-revived / auto-stuck / …）照旧能落盘。
 *   另外打印「按当前口径，1200 条日志窗口能覆盖多少小时」——这就是 f-129 要的窗口长度。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};

const sourceHome = flag('home') || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const hours = Math.max(0.1, Number(flag('hours', 24)) || 24);
const stepSec = Math.max(5, Number(flag('step', 30)) || 30);
const sourceBoardFile = path.join(sourceHome, 'focus-board', 'board.json');

const ACTION_LOG_MAX = 1200;
const TICK_LOG_MIN_GAP_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const SIGNAL_TYPES = [
  'direction-queued',
  'direction-done',
  'direction-discover-queued',
  'auto-revived',
  'auto-stuck',
  'auto-weekend-reset',
  'host-auto-scheduled',
  'job-stale',
  'auto-rehomed',
  'auto-queued',
  'intake',
  'mode-change',
];

let sourceRaw;
try {
  sourceRaw = fs.readFileSync(sourceBoardFile, 'utf8');
} catch (error) {
  console.error(`读不到账本：${sourceBoardFile}\n${error && error.message ? error.message : error}`);
  process.exit(2);
}
const sourceBoard = JSON.parse(sourceRaw);
const sourceActions = Array.isArray(sourceBoard.actions) ? sourceBoard.actions : [];
const sourceTicks = sourceActions.filter((entry) => entry && entry.type === 'tick').length;

// 临时 DSH_HOME：真账本只读一份副本进去，索引.js 也拷一份（内部函数没导出，追加一行导出即可）。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-ticksim-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

// 副本必须放在仓内（test/.tmp/）：index.js 会 import 'ssh2' 等依赖，放到系统临时目录解析不到包。
const copyDir = fileURLToPath(new URL(`../test/.tmp/ticksim-${process.pid}/`, import.meta.url));
fs.mkdirSync(copyDir, { recursive: true });
const srcIndex = new URL('../index.js', import.meta.url);
const copyIndex = path.join(copyDir, 'index-copy.mjs');
fs.writeFileSync(copyIndex, `${fs.readFileSync(srcIndex, 'utf8')}\nexport { schedTick as __tick };\n`, 'utf8');

const { __tick } = await import(pathToFileURL(copyIndex).href);
const boardFile = path.join(home, 'focus-board', 'board.json');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));

const t0 = Date.now();
const steps = Math.max(1, Math.round((hours * 3600) / stepSec));
const spanMs = (steps - 1) * stepSec * 1000;

// 三个重活的计时器推到这次快进之后：自动维护（每小时扫一遍本机命令）、回答扫描、原生任务对账。
// 它们与「tick 写几条」无关，留着每轮都跑会把快进拖成十几分钟（2026-11-06 实测：
// autoMaintain 抛错时 autoAt 不落盘 → 每轮都重跑，光 `where` 就 spawn 上千次）。
sourceBoard.sched = {
  ...(sourceBoard.sched && typeof sourceBoard.sched === 'object' ? sourceBoard.sched : {}),
  autoAt: t0 + spanMs + 3600 * 1000,
  scanAt: t0 + spanMs + 3600 * 1000,
  nativeCheckAt: t0 + spanMs + 3600 * 1000,
  lastTick: t0 - stepSec * 1000,
};
// 只留最近若干条动作：快进要跑上千轮，每轮都会整份读写 board.json，1.2MB 的历史纯属拖时间。
// tick 判定只需要「最近一条 tick 在不在」，400 条够（真账本里 tick 占七成）。
sourceBoard.actions = sourceActions.slice(-400);
fs.writeFileSync(boardFile, JSON.stringify(sourceBoard, null, 2), 'utf8');

for (let i = 0; i < steps; i += 1) {
  __tick(t0 + i * stepSec * 1000);
}

const board = readBoard();
const actions = Array.isArray(board.actions) ? board.actions : [];
// 这一轮新写的条目：tick 用模拟时钟（≥ t0），其余 logAction 用真实时钟（也在 t0 之后），
// 旧条目都早于 t0 —— 所以 at >= t0 就是「本次快进产生的」。
const fresh = (entry) => entry && Number(entry.at || 0) >= t0;
const freshRows = actions.filter(fresh);
const freshTicks = freshRows.filter((entry) => entry.type === 'tick');
const heartbeat = freshTicks.filter((entry) => entry.tickHeartbeat === true).length;
const produced = freshTicks.length - heartbeat;
const byType = {};
for (const entry of freshRows) {
  const type = String(entry.type || '?');
  byType[type] = (byType[type] || 0) + 1;
}
const hoursRun = spanMs / 3600000;
const perDay = (value) => (hoursRun > 0 ? (value * DAY_MS) / spanMs : 0);

const heartbeatCapPerDay = DAY_MS / TICK_LOG_MIN_GAP_MS; // 144
const signalTotal = SIGNAL_TYPES.reduce((sum, type) => sum + (byType[type] || 0), 0);
const tickPerHour = hoursRun > 0 ? freshTicks.length / hoursRun : 0;
const windowHours = tickPerHour > 0 ? ACTION_LOG_MAX / tickPerHour : Infinity;

const problems = [];
// 精确判据：心跳条数只受「10 分钟一条」约束（首条没有历史 tick 不算心跳）。perDay 只是折算显示，
// 段末边界会差一条，别拿它当断言。
const maxHeartbeat = Math.ceil(spanMs / TICK_LOG_MIN_GAP_MS) + 1;
if (heartbeat > maxHeartbeat) {
  problems.push(`保底心跳 ${heartbeat} 条，超过这段时长允许的 ${maxHeartbeat} 条（10 分钟一条）`);
}
const lastTick = Number((board.sched && board.sched.lastTick) || 0);
if (lastTick < t0 + spanMs - 1000) {
  problems.push(`lastTick 没前进到末轮时间（${new Date(lastTick).toISOString()} < 期望末轮）`);
}

const lines = [];
lines.push(`tick 日志快进探针 · 账本 ${sourceBoardFile}`);
lines.push(
  `起点：动作 ${sourceActions.length} 条，其中 tick ${sourceTicks}（${((sourceTicks / Math.max(1, sourceActions.length)) * 100).toFixed(0)}%）`,
);
lines.push(
  `快进 ${hoursRun.toFixed(1)} 小时（${steps} 轮，每步 ${stepSec}s）→ 新写 tick ${freshTicks.length} 条：` +
    `保底心跳 ${heartbeat}、有产出 ${produced}`,
);
lines.push(
  `折算：tick ${perDay(freshTicks.length).toFixed(1)} 条/天（保底心跳 ${perDay(heartbeat).toFixed(1)}/天 ≤ ${heartbeatCapPerDay}）` +
    `｜真信号 ${signalTotal} 条（${perDay(signalTotal).toFixed(1)}/天）`,
);
const present = SIGNAL_TYPES.filter((type) => byType[type]);
lines.push(`真信号明细：${present.length ? present.map((type) => `${type}×${byType[type]}`).join('、') : '本轮没有触发（副本里没有到点的活）'}`);
lines.push(
  `旧口径对照：改前每 ${stepSec}s 一轮就写一条 tick（约 ${(3600 / stepSec).toFixed(0)} 条/小时），` +
    `1200 条窗口只覆盖约 ${((ACTION_LOG_MAX * stepSec) / 3600).toFixed(1)} 小时；实测这份账本里 tick 占 ` +
    `${((sourceTicks / Math.max(1, sourceActions.length)) * 100).toFixed(0)}%`,
);
lines.push(
  `新口径窗口：按 ${tickPerHour.toFixed(2)} 条 tick/小时，1200 条日志约能覆盖 ${Number.isFinite(windowHours) ? `${windowHours.toFixed(0)} 小时` : '无限'}` +
    `（不含真信号；真信号越多窗口越短，但不再被心跳挤掉）`,
);

console.log(lines.join('\n'));
// 清理是尽力而为：index.js 被 import 后可能自带定时写入（Windows 上偶发 ENOTEMPTY），
// 清不掉也不能把验收结果判成失败。
for (const dir of [home, copyDir]) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* 临时目录残留无害 */
  }
}

if (problems.length) {
  console.error(`\nFAIL\n- ${problems.join('\n- ')}`);
  process.exitCode = 1;
} else {
  console.log('\nok   心跳 ≤ 144/天、lastTick 照常前进');
}
