#!/usr/bin/env node
/**
 * blocked 条目的「恢复判据」复查（只读）—— f-640。
 *
 * 为什么有这个：d-2 巡检 01:08 实测 机机 open 1 / blocked 10 —— 车道事实上停摆。
 * 逐条读 blocked 的 next，9 条 lane=auto 里有 6 条写着「机器可自检」的恢复判据
 * （dirty==0、batch done、时间到点跑脚本…），但**没有任何机制定期去查这些条件是否满足**；
 * 复活通道只覆盖「idle 停住」那一类。于是它们就一直 blocked 着，等人来看。
 *
 * 本脚本只做「把可判定的条件翻译成可执行的东西」，不改账本：
 *   machine-check —— 提到接口 / DB / 命令的，原样摘出「该跑哪条」
 *   time-window   —— 能解析出时刻的（04:10 / 07:35 / 9 点后 / 明早），算出「到点没」
 *   human         —— stall.owner=human 或写明等人/等授权/等上传
 *   unknown       —— 抽不出可判定条件（下一步本身该重写）
 *
 * 用法：
 *   node scripts/blocked-audit.mjs            # 人看
 *   node scripts/blocked-audit.mjs --json     # 给机器/断言
 *   node scripts/blocked-audit.mjs --home D:\tmp\dsh-home
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const wantJson = args.includes('--json');
const homeFlag = args.indexOf('--home');
const home = (homeFlag >= 0 && args[homeFlag + 1]) || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardFile = path.join(home, 'focus-board', 'board.json');
const now = new Date();

const pad = (n) => String(n).padStart(2, '0');
const clock = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** 从一段文字里抽恢复条件并分类。纯函数，便于单测。 */
export function classifyRecovery(text, stall = {}, nowDate = new Date()) {
  const t = String(text || '');
  const owner = String((stall && stall.owner) || '');
  const reasons = [];

  // human：主人是人，或文字里明说等人（注意「不需要人」是反例 —— 别把它也算成等人）
  // f-705：与 index.js 的 RECOVERY_HUMAN_RE 保持同口径（含「等…上传」夹字写法）。
  const humanHit = owner === 'human' || /(?<!不)需要人|等(人|授权|外部)|等人回|等上传|等[^。；]{0,30}上传|等你/.test(t);
  if (humanHit) reasons.push('human');

  // machine-check：提到了可执行的判据
  const machHit =
    /dirty\s*==|dirty\s*===|fastapi\.batch|fastapi\.task_batch|GET\s+\/api\/|prod_ops|check_[a-z_]+\.(py|mjs)|python\s+superassets\/tools\//i.test(
      t,
    );
  if (machHit) reasons.push('machine-check');

  // time-window：能解析出时刻
  let due = null;
  const hm = /(\d{1,2}):(\d{2})/.exec(t);
  const dian = /(\d{1,2})\s*点后/.exec(t);
  const tomorrow = /明早|明天|次日/.test(t);
  if (hm || dian) {
    const hh = Number((hm || dian)[1]);
    const mm = hm ? Number(hm[2]) : 0;
    due = new Date(nowDate);
    due.setHours(hh, mm, 0, 0);
    // 不做过点顺延：写「04:10」就是今天的 04:10 —— 过了就是「已到点该复查了」，
    // 顺延到明天会把「早就该查」误报成「还没到」（f-640 第一次实跑就是这么想的）。
    reasons.push('time-window');
  } else if (tomorrow) {
    due = new Date(nowDate);
    due.setDate(due.getDate() + 1);
    due.setHours(0, 0, 0, 0);
    reasons.push('time-window');
  }

  return {
    kinds: reasons.length ? reasons : ['unknown'],
    machineHint: machHit ? firstCommandLine(t) : '',
    dueAt: due ? due.toISOString() : null,
    dueLocal: due ? `${due.getMonth() + 1}-${pad(due.getDate())} ${clock(due)}` : '',
    duePassed: due ? nowDate >= due : null,
  };
}

/** 摘出第一段「像命令/判据」的片段（最多 120 字），让人能直接照抄执行。 */
function firstCommandLine(text) {
  const parts = String(text)
    .split(/[；;。\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const hit = parts.find((s) =>
    /dirty\s*==|fastapi\.batch|GET\s+\/api\/|prod_ops|check_[a-z_]+\.(py|mjs)|python\s+superassets\/tools\//i.test(s),
  );
  return (hit || parts[0] || '').slice(0, 120);
}

function main() {
  const board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  const items = Array.isArray(board.items) ? board.items : [];
  const blocked = items.filter((it) => it && it.status === 'blocked');
  const rows = blocked.map((it) => {
    const stall = it.stall && typeof it.stall === 'object' ? it.stall : {};
    const text = [it.next, stall.note, stall.stallNote].filter(Boolean).join(' ； ');
    return { id: it.id, lane: it.lane || '', title: String(it.title || '').slice(0, 40), ...classifyRecovery(text, stall, now) };
  });

  if (wantJson) {
    console.log(JSON.stringify({ checkedAt: now.toISOString(), total: rows.length, rows }, null, 2));
    return;
  }

  const byKind = {};
  for (const r of rows) for (const k of r.kinds) byKind[k] = (byKind[k] || 0) + 1;
  console.log(`blocked 复查 · ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${clock(now)} · 共 ${rows.length} 条`);
  console.log(`分类：${Object.entries(byKind).map(([k, n]) => `${k} ${n}`).join(' / ') || '无'}`);
  for (const r of rows) {
    const tag = r.kinds.join('+');
    let extra = '';
    if (r.dueLocal) extra = r.duePassed ? ` · 已到点（${r.dueLocal}）` : ` · 未到点（${r.dueLocal}）`;
    if (r.machineHint) extra += ` · 跑：${r.machineHint}`;
    console.log(`  ${r.id} [${tag}] ${r.title}${extra}`);
  }
  const actionable = rows.filter((r) => r.kinds.includes('machine-check') || (r.duePassed === true)).length;
  console.log(`\n可立即机器复查：${actionable} 条；等时间点：${rows.filter((r) => r.duePassed === false).length} 条；等人：${rows.filter((r) => r.kinds.includes('human')).length} 条`);
}

// 只在「被直接执行」时跑主流程：sched-report 会 import 本文件的 classifyRecovery，
// 若按环境变量判，报告一 import 就会顺带打印一份清单（f-640 实测踩到）。
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly && !process.env.BLOCKED_AUDIT_LIB) main();
