#!/usr/bin/env node
/**
 * 快车道轮间隔复核（只读）：机机条目里 fast/origin:human 的那些，相邻两轮到底隔了多久。
 *
 * 为什么有这个：f-147 把 fast 间隔从 30 秒改成 3 分钟后，验证方式一直是「手写 node -e 打印
 * runs[id].log 再心算差值」——每次都要重新拼一遍，还容易算错（2026-11-06 就是这么复发了几轮提醒）。
 * 这个脚本把「读 runs → 算相邻间隔 → 标出旧口径（<3 分钟）」一次做成命令，谁接手都能直接跑。
 *
 * 用法：
 *   node scripts/auto-gap.mjs                       # 看全部快车道条目最近两轮
 *   node scripts/auto-gap.mjs --since 12:37        # 只看这之后发出的轮次（避开改前历史）
 *   node scripts/auto-gap.mjs --min 3 --check       # 间隔 <3 分钟即 exit 1（验收用）
 *   node scripts/auto-gap.mjs --home D:\tmp\dsh-home --json
 *
 * 判据说明：log 里的 at 是「派发时刻」，快车道由 autoNextAt 保证同一条两次派发至少隔 3 分钟；
 * 所以出现 <3 分钟的相邻两轮 = 旧口径（0.5 分钟）还在跑，或宿主还没载入新代码。
 * 只读账本，不写任何东西。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);

const home = flag('home') || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardFile = path.join(home, 'focus-board', 'board.json');
const minMin = Number(flag('min', 3)) || 3;
const minMs = minMin * 60 * 1000;
// tick 是 60 秒一跳，3 分钟的间隔可能落在 2:59；给 30 秒容差，别把它误判成旧口径。
const toleranceMs = 30 * 1000;
const json = has('json');
const check = has('check');

/** --since 接受 HH:MM（今天）或完整 ISO；默认 0 = 全部历史。 */
function parseSince(raw) {
  const text = String(raw || '').trim();
  if (!text) return 0;
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) {
    const [h, m, sec] = text.split(':').map(Number);
    const d = new Date();
    d.setHours(h, m, sec || 0, 0);
    return d.getTime();
  }
  const t = Date.parse(text);
  return Number.isNaN(t) ? 0 : t;
}
const since = parseSince(flag('since', ''));

let board;
try {
  board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
} catch (error) {
  console.error(`读不到账本：${boardFile}\n${error && error.message ? error.message : error}`);
  process.exit(2);
}

const items = new Map((Array.isArray(board.items) ? board.items : []).map((item) => [item.id, item]));
const runs = board.sched && typeof board.sched.runs === 'object' ? board.sched.runs : {};
const isFast = (item) => Boolean(item && (item.origin === 'human' || item.fast === true));
const fmt = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });

const rows = [];
for (const [id, run] of Object.entries(runs)) {
  const item = items.get(id);
  if (!isFast(item)) continue;
  const at = (Array.isArray(run.log) ? run.log : []).map((entry) => Number(entry && entry.at)).filter((t) => t > 0);
  if (at.length < 2) continue;
  const gaps = [];
  for (let i = 1; i < at.length; i += 1) {
    // 只看「后一轮」在 since 之后的间隔，避开改前历史。
    if (since && at[i] < since) continue;
    gaps.push({ from: at[i - 1], to: at[i], ms: at[i] - at[i - 1] });
  }
  if (!gaps.length) continue;
  rows.push({
    id,
    status: String(item.status || ''),
    times: at.slice(-4).map(fmt),
    gaps: gaps.map((g) => Math.round(g.ms / 60000)),
    violations: gaps.filter((g) => g.ms < minMs - toleranceMs),
    last: at[at.length - 1],
  });
}
rows.sort((a, b) => b.last - a.last);

const violations = rows.flatMap((row) => row.violations.map((g) => ({ id: row.id, ...g })));

if (json) {
  console.log(
    JSON.stringify(
      {
        boardFile,
        since,
        minMin,
        rows: rows.map((row) => ({ id: row.id, status: row.status, times: row.times, gapsMin: row.gaps })),
        violations: violations.map((v) => ({ id: v.id, from: v.from, to: v.to, gapMin: Math.round(v.ms / 60000) })),
      },
      null,
      2,
    ),
  );
} else if (!rows.length) {
  console.log(
    `没有可判定的快车道轮次${since ? `（${fmt(since)} 之后没有相邻两轮）` : ''}：` +
      '要么宿主还没载入新代码、还没派过两轮，要么账本里没有 fast/origin:human 条目。',
  );
} else {
  const lines = [];
  lines.push(`快车道轮间隔 · 账本 ${boardFile}${since ? `（只看 ${fmt(since)} 之后）` : '（全部历史）'}`);
  for (const row of rows) {
    const bad = row.gaps.some((g) => g * 60000 < minMs - toleranceMs) ? '  ← 有 <' + minMin + ' 分钟的间隔（旧口径）' : '';
    lines.push(
      `- ${row.id} [${row.status}] ${row.times.slice(-3).join(' → ')}｜相邻间隔(分钟) ${row.gaps.join(' / ')}${bad}`,
    );
  }
  lines.push(
    violations.length
      ? `\n注意 有 ${violations.length} 个间隔 <${minMin} 分钟（旧口径，或宿主还没载入新 index.js）：${violations
          .slice(0, 8)
          .map((v) => `${v.id} ${fmt(v.from)}→${fmt(v.to)}（${Math.round(v.ms / 60000)} 分钟）`)
          .join('、')}`
      : `\nok 所有相邻间隔 ≥${minMin} 分钟`,
  );
  if (json) lines.push(JSON.stringify(violations));
  console.log(lines.join('\n'));
}

if (check && violations.length) process.exitCode = 1;
