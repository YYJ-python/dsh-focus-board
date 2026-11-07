/**
 * f-621 单测：死会话判据必须把「会话根本没回话」（waste 里的 no-scan）算进去，
 * 并且与同一份报告里的「空转明细」用同一套计数 —— 否则两行互相打脸。
 *
 * 背景（d-2 巡检 2026-11-07 23:08 实测）：同一份报告上半段写
 * 「空转明细 f-560(no-scan)×3」，下半段写「死会话嫌疑 0 条（还开着的都还在产出）」。
 * 读码：死会话判据只看 sched.seen[id].at 超 6 小时，完全不看 no-scan。
 *
 * 跑法：node test/report-dead-session.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'scripts', 'sched-report.mjs');
const HOUR = 3600 * 1000;
const now = Date.now();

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

// 纯函数部分：import 前必须置 SCHED_REPORT_LIB，否则模块会顺手打印一份体检报告。
process.env.SCHED_REPORT_LIB = '1';
const { deadSessionScan, wasteSummary } = await import(new URL(`file://${script.replace(/\\/g, '/')}`).href);
const src = fs.readFileSync(script, 'utf8');

// ── ① 老判据仍在：seen.at 超 6 小时 ───────────────────────────────
const staleBoard = {
  items: [{ id: 'f-901', lane: 'auto', status: 'open' }],
  sched: { seen: { 'f-901': { at: now - 7 * HOUR, seq: 12 } } },
};
const staleScan = deadSessionScan(staleBoard, now);
ok(staleScan.rows.length === 1 && staleScan.rows[0].stale === true, '老判据：seen.at 超 6 小时算死会话', JSON.stringify(staleScan.rows));

// ── ② no-scan 接进判据：no-scan ≥ 3 且 seen.at 超 1 小时 ──────────
const noScanBoard = {
  items: [{ id: 'f-902', lane: 'auto', status: 'open' }],
  sched: {
    seen: { 'f-902': { at: now - 2 * HOUR, seq: 377 } },
    waste: {
      recent: [
        { itemId: 'f-902', at: now - 100 * 60000, kind: 'no-scan', count: 3, idle: 3 },
        { itemId: 'f-902', at: now - 90 * 60000, kind: 'no-scan', count: 3, idle: 4 },
      ],
    },
  },
};
const noScanScan = deadSessionScan(noScanBoard, now);
ok(noScanScan.rows.length === 1 && noScanScan.rows[0].noScan === 3, 'no-scan×3 + seen.at 2 小时 → 算死会话', JSON.stringify(noScanScan.rows));
ok(noScanScan.rows[0] && noScanScan.rows[0].stale === false, 'no-scan 那条不该被误标成 seen.at 超 6 小时');

// ── ③ 刚派下去的不算死：seen.at 只有 30 分钟 ──────────────────────
const freshBoard = JSON.parse(JSON.stringify(noScanBoard));
freshBoard.sched.seen['f-902'].at = now - 30 * 60000;
ok(deadSessionScan(freshBoard, now).rows.length === 0, 'seen.at 30 分钟内即使有 no-scan 也不算死会话');

// ── ④ 计数不能把多行的 count 相加（f-607 的坑）：一行 count=7 就是 7 次 ──
const bigCountBoard = {
  items: [{ id: 'f-903', lane: 'auto', status: 'open' }],
  sched: {
    seen: { 'f-903': { at: now - 2 * HOUR, seq: 9 } },
    waste: { recent: [{ itemId: 'f-903', at: now - 50 * 60000, kind: 'no-scan', count: 7 }] },
  },
};
const bigScan = deadSessionScan(bigCountBoard, now);
ok(bigScan.rows[0] && bigScan.rows[0].noScan === 7, '分桶截断后按 count 记真实次数（1 行 count=7 → 7 次，不是 1 次）', JSON.stringify(bigScan.rows));

// ── ⑤ 混合类别时只认下界，不拿总样本数冒充 no-scan 次数 ──────────
const mixedBoard = {
  items: [{ id: 'f-904', lane: 'auto', status: 'open' }],
  sched: {
    seen: { 'f-904': { at: now - 2 * HOUR, seq: 5 } },
    waste: {
      recent: [
        { itemId: 'f-904', at: now - 80 * 60000, kind: 'no-scan', count: 5 },
        { itemId: 'f-904', at: now - 70 * 60000, kind: 'no-scan', count: 5 },
        { itemId: 'f-904', at: now - 60 * 60000, kind: 'no-write', count: 5 },
      ],
    },
  },
};
const mixedScan = deadSessionScan(mixedBoard, now);
ok(mixedScan.rows.length === 0, '窗口里混了 no-write 时 no-scan 只算下界 2 次（不拿 total=5 冒充）', JSON.stringify(mixedScan.rows));

// ── ⑥ 已收尾/已停的不算，只进 skipped ────────────────────────────
const closedBoard = JSON.parse(JSON.stringify(staleBoard));
closedBoard.items[0].status = 'done';
const closedScan = deadSessionScan(closedBoard, now);
ok(closedScan.rows.length === 0 && closedScan.skipped === 1, 'done 条目 seen.at 再老也只进 skipped，不出现在死会话里');

// ── ⑦ f-620 换绑提示：runs.autoSessionId 与 item.sessionId 不同才提示 ──
const switchBoard = {
  items: [{ id: 'f-905', lane: 'auto', status: 'open', sessionId: 'sess-new' }],
  sched: {
    seen: { 'f-905': { at: now - 2 * HOUR, seq: 4 } },
    runs: { 'f-905': { autoSessionId: 'sess-old' } },
    waste: { recent: [{ itemId: 'f-905', at: now - 30 * 60000, kind: 'no-scan', count: 4 }] },
  },
};
const switchScan = deadSessionScan(switchBoard, now);
ok(switchScan.rows[0] && switchScan.rows[0].sessionSwitched === true, 'runs.autoSessionId ≠ item.sessionId → 标「可能只是换绑」');
const sameBoard = JSON.parse(JSON.stringify(switchBoard));
sameBoard.items[0].sessionId = 'sess-old';
ok(deadSessionScan(sameBoard, now).rows[0].sessionSwitched === false, '会话没换过就不打换绑提示（不猜）');

// ── ⑧ 命令行走一遍：三份 board 的人类可读输出 ────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dead-session-'));
// 本文件置了 SCHED_REPORT_LIB=1 才 import 不跑主流程；子进程会继承这个环境变量，
// 必须清掉，否则 CLI 一行都不打（第一版就栽在这里，测出来全是空输出）。
const childEnv = { ...process.env, SCHED_REPORT_LIB: '' };
function runReport(name, board) {
  const home = path.join(tmp, name);
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
  const out = execFileSync(process.execPath, [script, '--home', home], { encoding: 'utf8', env: childEnv });
  return out;
}

const boardA = staleBoard; // seen.at 7 小时
const textA = runReport('a', boardA);
ok(/死会话嫌疑 1 条/.test(textA) && /seen 7\.0 小时前/.test(textA), 'CLI：老判据那条写成「seen 7.0 小时前」', textA.split('\n').find((l) => l.includes('死会话')));

const boardB = noScanBoard; // no-scan×3，seen.at 2 小时
const textB = runReport('b', boardB);
const deadB = textB.split('\n').find((l) => l.includes('死会话')) || '';
ok(/死会话嫌疑 1 条/.test(deadB) && /no-scan×3/.test(deadB) && /最近一次/.test(deadB), 'CLI：no-scan 那条显示「no-scan×N，最近一次 M 分钟前」', deadB);
const detailB = textB.split('\n').find((l) => l.includes('空转明细')) || '';
ok(/f-902\(no-scan\)×3/.test(detailB), 'CLI：空转明细与死会话用的是同一个数（都 ×3）', detailB);

const boardC = freshBoard; // no-scan×3 但 seen.at 30 分钟
const textC = runReport('c', boardC);
const deadC = textC.split('\n').find((l) => l.includes('死会话')) || '';
ok(/死会话嫌疑 0 条/.test(deadC) && /窗口内 no-scan 3 次/.test(deadC), 'CLI：0 条时也要交代窗口里的 no-scan 次数（不再说「都还在产出」）', deadC);
ok(!/还开着的都还在产出/.test(textC), 'CLI：已删掉「还开着的都还在产出」这句假话');

const textD = runReport('d', switchBoard);
ok(/可能只是换绑，见 f-620/.test(textD), 'CLI：换过会话的那条带 f-620 提示', textD.split('\n').find((l) => l.includes('死会话')));

// ── ⑨ 真账本副本回跑（只读）：不许崩，且 stats 里有 noScanOpen ──────
{
  const realFile = path.join(os.homedir(), '.dsh', 'focus-board', 'board.json');
  if (fs.existsSync(realFile)) {
    const home = path.join(tmp, 'real');
    fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
    fs.copyFileSync(realFile, path.join(home, 'focus-board', 'board.json'));
    const json = JSON.parse(execFileSync(process.execPath, [script, '--home', home, '--json'], { encoding: 'utf8', env: childEnv }));
    ok(Array.isArray(json.staleSeen) && typeof json.noScanOpen === 'number', '真账本副本：--json 有 staleSeen 数组与 noScanOpen 数字', JSON.stringify({ staleSeen: (json.staleSeen || []).length, noScanOpen: json.noScanOpen }));
    const human = execFileSync(process.execPath, [script, '--home', home], { encoding: 'utf8', env: childEnv });
    ok(/死会话嫌疑/.test(human) || /空转明细/.test(human), '真账本副本：人类可读输出正常');
  } else {
    ok(true, '真账本不存在，跳过回跑');
  }
}

// ── ⑩ 口径守卫：阈值常量与换绑提示必须在源码里，别被下一个人删掉 ──
for (const needle of ['STALE_SEEN_MS', 'NO_SCAN_MIN', 'NO_SCAN_SEEN_MS', 'f-620']) {
  ok(src.includes(needle), `源码里保留判据常量 / 提示：${needle}`);
}
ok(/deadSessionScan\s*\(/.test(src) && /wasteSummary\s*\(/.test(src), '报告里死会话与空转明细共用汇总函数');

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
