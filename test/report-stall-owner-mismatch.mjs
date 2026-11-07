/**
 * f-672 单测：报告要点出「stall 归属与文本对不上」的 blocked 条目。
 *
 * 实证：f-626 的 next 写着「需要人换口径」，stall.owner 却是 machine —— blockedAuditTick 与
 * 补给通道都按 owner=machine 挑人，于是它被当成「机器可推」的候选，推不动又不写实卡点。
 * 自检（焦点台 doctor）正是从「同一条方向里既有 done 又有 blocked，且 blocked 没写清在等什么」
 * 里发现这处的（d-23：12 done / 4 blocked）。
 *
 * 判据（临时 DSH_HOME 真跑 sched-report.mjs）：
 *  ① owner=machine 但文本写着「需要人/换口径」→ 点名，并标出它的 owner；
 *  ② owner=human 且文本给了「时刻 + 机器命令」→ 也点名（反向：人被当成机器）；
 *  ③ 归属与文本一致时不出现这一行（不制造噪音）。
 *
 * 跑法：node test/report-stall-owner-mismatch.mjs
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
const runReport = (items) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-stall-owner-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify({ version: 1, seq: 1, items, directions: [], lessons: [], actions: [], sched: { runs: {} } }),
    'utf8',
  );
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  fs.rmSync(home, { recursive: true, force: true });
  return out;
};

const blocked = (id, next, owner) => ({
  id,
  title: id,
  status: 'blocked',
  lane: 'auto',
  origin: 'machine',
  next,
  stall: { owner, note: '' },
  updatedAt: Date.now() - 600000,
  notes: [],
  plan: [],
});

/* ① owner=machine 但文本写着「需要人」→ 点名 */
{
  const out = runReport([blocked('f-1', '机器换过通道/会话/参数都试过：需要人换口径或补信息', 'machine')]);
  ok(/blocked 归属自检：1 条/.test(out), '机器归属 + 文本说等人 → 点名', out.match(/blocked 归属自检[^\n]*/)?.[0]);
  ok(/f-1\(machine\)/.test(out), '点名时带上它的 owner', out.match(/blocked 归属自检[^\n]*/)?.[0]);
  ok(/应改 stall\.owner/.test(out), '给出该怎么改');
}

/* ② owner=human 但文本给了「时刻 + 机器命令」→ 也点名（反向也算不一致） */
{
  const out = runReport([blocked('f-2', '08:05 后跑 `python superassets/tools/check_morning_chain.py`', 'human')]);
  ok(/blocked 归属自检：1 条/.test(out), '人的归属 + 文本是可跑的机器判据 → 点名', out.match(/blocked 归属自检[^\n]*/)?.[0]);
  ok(/f-2\(human\)/.test(out), '点名带 owner=human');
}

/* ③ 归属与文本一致 → 不出现这一行（不制造噪音） */
{
  const out = runReport([
    blocked('f-3', '08:05 后跑 `python superassets/tools/check_morning_chain.py`', 'machine'),
    blocked('f-4', '等望月补 SMB_PASSWORD（值只有他知道）', 'human'),
  ]);
  ok(!/blocked 归属自检/.test(out), '一致时不输出该行（无噪音）', out.match(/blocked 归属自检[^\n]*/)?.[0] || '(无)');
}

console.log(`\n${pass} passed`);
