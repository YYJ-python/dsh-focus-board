/**
 * f-538 真机验证（只读真账本）：空转之后，下一次轮间隔是不是真的按 2 的幂退避。
 *
 * 背景：判据①写的是「连续 3 轮无产出 → 下次间隔翻倍」，但 `gapOf(item)` 完全忽略 idle ——
 * 实测 `waste.recent` 里 f-530 五分钟被判空转 5 次、sentAgo 恒 1/1/2/2/3 分钟（= 一直 60 秒）。
 *
 * 做法：拷真账本到临时 DSH_HOME，把一条机机活伪造成「两小时前派过、之后什么都没改」，
 * 依次把 autoIdle 设成 1 / 2 / 3 / 10 各跑一次真 schedTick，读回 `runs[id].autoNextAt - now`
 * 与 `waste.recent` 里的 `nextInMin`。真账本零改动。
 *
 * 判据：base=3 分钟（fast）时，间隔应为 6 / 12 / 24 / 60（封顶）分钟。
 *
 * 用法：node scripts/verify-backoff-live.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-backoff-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');

const base = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'focus-board', 'board.json'), 'utf8'));

// 用真账本里一条 open 的机机活当样本；没有就造一条（带方向会话）
const build = (idle) => {
  const now = Date.now();
  const board = JSON.parse(JSON.stringify(base));
  let item = (board.items || []).find((i) => i.lane === 'auto' && i.status === 'open' && i.sessionId);
  if (!item) {
    const dir = (board.directions || []).find((d) => d.hostSessionId);
    if (!dir) throw new Error('没有可用的方向会话来承载样本');
    board.seq = Number(board.seq || 0) + 1;
    item = {
      id: `f-backoff-${board.seq}`,
      title: 'backoff 验收样本',
      next: '不需要真的做',
      status: 'open',
      lane: 'auto',
      origin: 'machine',
      directionId: dir.id,
      sessionId: dir.hostSessionId,
      createdAt: now,
      updatedAt: now - 3 * 60 * 60 * 1000,
      notes: [],
      plan: [],
    };
    board.items.push(item);
  }
  item.status = 'open';
  item.updatedAt = now - 3 * 60 * 60 * 1000;
  // holdUntil 是「从对话截流来的活先压一会儿」的闸：样本必须清掉，否则 loop 里直接 continue。
  item.holdUntil = 0;
  item.dormantDays = 0;
  // 只留这条 + 人的条目，避免别的活抢跑
  board.items = (board.items || []).filter((i) => i.id === item.id || i.lane === 'human' || i.origin === 'human');
  board.sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  board.sched.jobs = [];
  board.sched.enabled = true;
  board.sched.lastTick = 0;
  board.sched.autoDay = { day: new Date(now).toISOString().slice(0, 10), count: 0 };
  board.sched.waste = { ...(board.sched.waste || {}), recent: [] };
  board.sched.runs = {
    [item.id]: {
      autoRounds: 6,
      // generation 必须等于 seen[id].seq，才会被判「没有新回答」进空转分支
      autoGeneration: Number((board.sched.seen && board.sched.seen[item.id] && board.sched.seen[item.id].seq) || 0),
      autoUpdatedAt: now - 3 * 60 * 60 * 1000,
      autoSentAt: now - 2 * 60 * 60 * 1000,
      autoNextAt: 0,
      autoIdle: idle,
      lastKind: 'auto',
    },
  };
  return { board, now, itemId: item.id };
};

process.env.DSH_HOME = home;
const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const copy = path.join(repo, 'test', '.tmp', 'index-backoff.mjs');
fs.mkdirSync(path.dirname(copy), { recursive: true });
fs.writeFileSync(copy, `${src}\nexport { schedTick as __tick };\n`, 'utf8');
const { __tick } = await import(pathToFileURL(copy).href);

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

// 空转分支里 idle 先 +1 再用（run.autoIdle+1），所以 fixture 给 n 时实际指数是 n+1：
// n=1 → 3*2^2=12；n=2 → 24；n=3 → 48；n=10 → 封顶 60。
const expect = { 1: 12, 2: 24, 3: 48, 10: 60 };
for (const idle of [1, 2, 3, 10]) {
  const { board, now, itemId } = build(idle);
  fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
  __tick(now);
  const after = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  const run = (after.sched.runs || {})[itemId] || {};
  const gapMin = Math.round((Number(run.autoNextAt || 0) - now) / 60000);
  const lastWaste = (after.sched.waste.recent || []).slice(-1)[0] || {};
  ok(
    gapMin === expect[idle],
    `idle=${idle} → 下次间隔 ${expect[idle]} 分钟`,
    `实际 ${gapMin}`,
  );
  if (idle !== 10) ok(Number(lastWaste.nextInMin) === expect[idle], `idle=${idle} 的 waste.recent 记下 nextInMin=${expect[idle]}`, String(lastWaste.nextInMin));
  if (idle === 10) ok(Number(lastWaste.nextInMin) === 60, '封顶 60 分钟也写进 waste.recent', String(lastWaste.nextInMin));
}

console.log(`\n${pass} passed · 临时账本 ${home}`);
