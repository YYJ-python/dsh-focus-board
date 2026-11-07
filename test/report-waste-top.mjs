/**
 * f-668 单测：报告「空转 Top」必须分开「在办条目」与「历史样本」。
 *
 * 现场（2026-11-08 03:10 实测）：Top5 五条全是已收尾/已丢弃（f-664 dropped、f-637/f-653/f-667/f-656 done），
 * 行文却是「谁在烧轮次」；真正在办的条目数其实是 0 —— 读的人会以为那 5 条现在还在烧。
 *
 * 判据（三份 board）：
 *  ① 全在办 → `空转 Top N（在办条目 …）`，且**不出现**历史样本行；
 *  ② 混在办+历史 → 两行都在：Top 只列在办的，历史只给汇总（条数 + 条目数 + 最近一次）；
 *  ③ 全历史 → 明确写「当前没有在办条目在烧轮次（车道可推进 0 条 → 看上面 blocked 复查行）」，不把历史伪装成 Top。
 *
 * 跑法：node test/report-waste-top.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const reportPath = path.join(repo, 'scripts', 'sched-report.mjs');

let pass = 0;
const ok = (cond, name, detail) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  }
};

const now = Date.now();
const item = (id, status) => ({
  id,
  title: id,
  status,
  lane: 'auto',
  origin: 'machine',
  updatedAt: now - 5 * 60000,
  createdAt: now - 3600000,
  notes: [],
  plan: [],
});
const sample = (itemId, minutesAgo, count = 2) => ({
  itemId,
  at: now - minutesAgo * 60000,
  kind: 'no-write',
  idle: 2,
  why: 'session-busy',
  count,
});

function render(items, samples) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-wtop-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  const board = {
    version: 1,
    seq: 999,
    items,
    directions: [],
    sched: {
      enabled: true,
      jobs: [],
      runs: {},
      seen: {},
      machineSessions: {},
      waste: { rounds: 20, noop: samples.length, lastNoopAt: now, recent: samples },
    },
    actions: [],
  };
  fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
  const out = spawnSync(process.execPath, [reportPath], {
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
  });
  const text = `${out.stdout || ''}${out.stderr || ''}`;
  fs.rmSync(home, { recursive: true, force: true });
  return text;
}

/* ① 全在办 */
{
  const text = render([item('f-1', 'open'), item('f-2', 'doing')], [sample('f-1', 3), sample('f-2', 7, 3)]);
  ok(/空转 Top2（在办条目 · 谁在烧轮次）：/.test(text), '全在办 → Top 标「在办条目」', text.match(/空转 Top[^\n]*/)?.[0]);
  ok(/f-2×3/.test(text) && /f-1×2/.test(text), '在办组按条数列出（f-2×3、f-1×2）', text.match(/空转 Top[^\n]*/)?.[0]);
  ok(!/空转历史样本/.test(text), '全在办 → 不出现历史样本行');
}

/* ② 混在办 + 历史 */
{
  const text = render(
    [item('f-1', 'open'), item('f-9', 'done')],
    [sample('f-1', 2), sample('f-9', 9, 4)],
  );
  const topLine = text.match(/空转 Top[^\n]*/)?.[0] || '';
  const histLine = text.match(/空转历史样本[^\n]*/)?.[0] || '';
  ok(/空转 Top1（在办条目/.test(topLine), '混合 → Top 只统计在办', topLine);
  ok(/f-1×2/.test(topLine) && !/f-9×4/.test(topLine), '混合 → 历史条目不进 Top', topLine);
  ok(/空转历史样本 4 条（1 个条目已收尾\/已停，最近一次 9 分钟前）/.test(histLine), '混合 → 历史只给汇总一行', histLine);
  ok(/别拿来判断当前节奏/.test(histLine), '历史行写明「别拿来判断当前节奏」');
}

/* ③ 全历史 */
{
  const text = render(
    [item('f-8', 'done'), item('f-9', 'dropped')],
    [sample('f-8', 5, 3), sample('f-9', 11, 2)],
  );
  ok(
    /空转 Top（在办条目）：当前没有在办条目在烧轮次（车道可推进 0 条 → 看上面 blocked 复查行）/.test(text),
    '全历史 → 明确写「当前没有在办条目在烧轮次」',
    text.match(/空转 Top[^\n]*/)?.[0],
  );
  ok(!/空转 Top\d+（在办条目/.test(text), '全历史 → 不把历史伪装成 TopN');
  ok(/空转历史样本 5 条（2 个条目已收尾\/已停/.test(text), '全历史 → 历史汇总给出条数与条目数', text.match(/空转历史样本[^\n]*/)?.[0]);
}

console.log(`\n${pass} passed`);
