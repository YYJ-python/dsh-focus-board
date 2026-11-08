/**
 * f-734 ④ 单测：截流在丢人话，自检要自己开单 —— 不靠人报 bug。
 *
 * 线上形状（2026-11-08）：品牌费用那句 6 段诉求，只建了 1 条，另外 5 段进 sched.unmatched
 * 就再没人看。人发现的方式是「自己想起来了」。判据必须从账本里读，不能等人说。
 *
 * 闸门口径：
 *   - 24h 内「没被任何条目接住」的片段 > UNCLAIMED_ALERT_COUNT（10）→ 报 intake-dropping；
 *   - 报成 item 类，按天分桶（sourceItemId=`intake.unclaimed:YYYY-MM-DD`）：同一份积压
 *     同一天只开一条，跨天仍会再报 —— 不做成「开过一次就永远哑」。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真账本。
 * 跑法：node test/unclaimed-doctor.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-unclaimed-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-08T12:00:00+08:00').getTime();
const HOUR = 3600 * 1000;

const segs = (n, at) =>
  Array.from({ length: n }, (_, i) => ({
    at,
    text: `第 ${i + 1} 段：人提了但没命中任何大方向的诉求，内容是具体要做的第 ${i + 1} 件事`,
    sessionId: 'session-x',
  }));

const boardWith = (unmatched, items = []) => ({
  version: 1,
  seq: 100,
  items,
  directions: [{ id: 'd-2', title: '持续完善焦点台调度', enabled: true, tags: [], status: 'active', cwd: process.cwd() }],
  sched: { jobs: [], runs: {}, unmatched },
  actions: [],
});

fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 1, grants: [] }), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'secrets.json'), '{}', 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy-f734-doctor.mjs', tmpDir);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { doctorScan as __doctorScan };\n`, 'utf8');
const { __doctorScan } = await import(copy.href);

let pass = 0;
const ok = (cond, name, detail) => {
  if (!cond) {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

const intakeFindings = (board) => __doctorScan(board, NOW).filter((row) => row.kind === 'intake-dropping');

// 1) 12 段没被接住 → 必须报
const heavy = intakeFindings(boardWith(segs(12, NOW - HOUR)));
ok(heavy.length === 1, '24h 内 12 段没进条目 → 自检报 1 条 intake-dropping', `实际 ${heavy.length}`);
ok(heavy[0] && heavy[0].severity === 'item', '报成 item 类（落条目，不是静默修）');
ok(
  heavy[0] && /intake\.unclaimed:/.test(String(heavy[0].sourceItemId)),
  '按天分桶的 sourceItemId（同一天只开一条，跨天会再报）',
  heavy[0] && heavy[0].sourceItemId,
);

// 2) 10 段（正好等于阈值）不报 —— 阈值是「超过」
ok(intakeFindings(boardWith(segs(10, NOW - HOUR))).length === 0, '正好 10 段不报（阈值是 >10）');

// 3) 已被条目承载的不算：13 段里有 2 段被承载 → 剩 11 段，仍要报；11 段全承载 → 不报
const carrying = {
  id: 'f-1',
  title: '第 1 段：人提了但没命中任何大方向的诉求，内容是具体要做的第 1 件事',
  humanAsk: '第 2 段：人提了但没命中任何大方向的诉求，内容是具体要做的第 2 件事',
  status: 'open',
  lane: 'human',
  createdAt: NOW - HOUR,
  updatedAt: NOW - HOUR,
};
ok(
  intakeFindings(boardWith(segs(13, NOW - HOUR), [carrying])).length === 1,
  '13 段里 2 段被承载 → 剩 11 段仍报',
);
ok(
  intakeFindings(boardWith(segs(11, NOW - HOUR), [carrying])).length === 0,
  '11 段里 2 段被承载 → 剩 9 段，不报',
);

// 4) 老片段（>24h）不算：昨天那一批不参与今天的判据
ok(intakeFindings(boardWith(segs(12, NOW - 30 * HOUR))).length === 0, '超过 24h 的积压不进判据');

// 5) 系统语料不算：DSH 提醒 / 后台任务通知堆多少都不该开单
const junk = Array.from({ length: 12 }, (_, i) => ({
  at: NOW - HOUR,
  text: `background job bash-${i} (bash: python x.py) finished`,
  sessionId: 'session-x',
}));
ok(intakeFindings(boardWith(junk)).length === 0, '系统语料不算人话（0 条也不报）');

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
