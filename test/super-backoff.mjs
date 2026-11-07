/**
 * f-549 单测：超级焦点有优先权、没有免疫权。
 *
 * 真机形态（2026-11-07）：f-539 是人工指定的超焦，被 10 秒一轮连派 16 次、每轮只写 note，
 * 单条就吃满了当天的空转样本。超焦该「优先」但不该「免疫退避」：
 *   idle < 3  → 仍按 SUPER_TICK_GAP_MS（10 秒）快推（人点了就是要快）
 *   idle ≥ 3  → 跟普通条目共用 backoffOf（base×2^idle，封顶 60 分钟），并留痕 super-focus-backoff
 *
 * 跑法：node test/super-backoff.mjs（临时 DSH_HOME，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-superbo-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL(`./index-superbo-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { schedTick as __tick };\n`, 'utf8');
const { __tick } = await import(copy.href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const writeBoard = (b) => fs.writeFileSync(boardFile, JSON.stringify(b, null, 2), 'utf8');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));

const NOW = Date.now();
const MIN = 60 * 1000;
const ITEM = 'f-9';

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

/** 造一份「上上轮派出去、账本没被改写」的账本：这样下一 tick 会走空转分支。 */
const makeBoard = (idle) => ({
  version: 1,
  seq: 20,
  superFocus: { id: ITEM, at: NOW - 60 * MIN },
  items: [
    {
      id: ITEM,
      title: '人工指定的超级焦点',
      status: 'open',
      lane: 'auto',
      directionId: 'd-1',
      sessionId: 'session-super',
      createdAt: NOW - 120 * MIN,
      // 比 autoUpdatedAt 旧 → rewritten=false，走空转
      updatedAt: NOW - 30 * MIN,
    },
  ],
  directions: [],
  actions: [],
  sched: {
    jobs: [],
    directionWindow: { startHour: 0, endHour: 24 },
    runs: {
      [ITEM]: {
        at: [NOW - 20 * MIN],
        lastKind: 'auto',
        lastGeneration: 7,
        lastResult: 'done:auto',
        autoGeneration: 7,
        autoRounds: 1,
        autoSentAt: NOW - 20 * MIN,
        autoUpdatedAt: NOW - 10 * MIN,
        autoIdle: idle,
        nextAt: 0,
      },
    },
    seq: 20,
    lastTick: NOW - 60 * MIN,
    autoAt: NOW,
    scanAt: NOW,
    nativeCheckAt: NOW,
    seen: { [ITEM]: { seq: 7 } },
  },
});

// ① idle=1：还在「优先」区，间隔仍是 10 秒
writeBoard(makeBoard(1));
__tick(NOW);
{
  const run = (readBoard().sched.runs || {})[ITEM] || {};
  const gapSec = Math.round((Number(run.autoNextAt || 0) - NOW) / 1000);
  ok(gapSec === 10, '超焦 idle=1 → 仍是 10 秒（优先权保留）', `实际 ${gapSec}s`);
  ok(Number(run.autoIdle || 0) === 2, '空转代次 +1', `实际 ${run.autoIdle}`);
  const backoff = (readBoard().actions || []).filter((a) => a.type === 'super-focus-backoff');
  ok(backoff.length === 0, 'idle=1 不留退避痕');
}

// ② idle=3：进入退避区，间隔被拉开到封顶 60 分钟，且留痕
writeBoard(makeBoard(3));
__tick(NOW);
{
  const b = readBoard();
  const run = (b.sched.runs || {})[ITEM] || {};
  const gapMin = Math.round((Number(run.autoNextAt || 0) - NOW) / MIN);
  ok(gapMin >= 24, '超焦 idle=3 → 退避到 ≥24 分钟（base 8×2^3 已封顶 60 分钟）', `实际 ${gapMin} 分钟`);
  const backoff = (b.actions || []).filter((a) => a.type === 'super-focus-backoff');
  ok(backoff.length === 1, '留痕 super-focus-backoff 一条', `实际 ${backoff.length}`);
  ok(backoff.length === 1 && backoff[0].idle === 4 && backoff[0].fromSec === 10, '留痕写了原间隔与新间隔', JSON.stringify(backoff[0] || {}));
  const wasted = (b.sched.waste && Array.isArray(b.sched.waste.recent) ? b.sched.waste.recent : []).filter((row) => row.itemId === ITEM);
  ok(wasted.length >= 1 && wasted[wasted.length - 1].super === true, '浪费台账里标出这一轮来自超焦（super=true）');
}

// ③ 同一窗口内再 tick 一次：闸门要挡住，不许再记一次空转（这是 f-558 的根因）
writeBoard(makeBoard(3));
__tick(NOW);
const idle1 = Number(((readBoard().sched.runs || {})[ITEM] || {}).autoIdle || 0);
const noop1 = Number((readBoard().sched.waste || {}).noop || 0);
__tick(NOW + 15 * 1000);
{
  const b = readBoard();
  const idle2 = Number(((b.sched.runs || {})[ITEM] || {}).autoIdle || 0);
  const noop2 = Number((b.sched.waste || {}).noop || 0);
  ok(idle2 === idle1, '同一窗口内再 tick：空转代次不再 +1（闸门对超焦生效）', `${idle1} → ${idle2}`);
  ok(noop2 === noop1, '浪费台账不重复计数', `${noop1} → ${noop2}`);
}

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
