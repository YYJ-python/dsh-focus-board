/**
 * f-489 真机验证（只读真账本）：在「真账本的副本」上造一次空转，看 waste.recent 有没有真的记下是谁。
 *
 * 为什么不干等生产：宿主载入 + 恰好撞上一次真空转可能几小时都不来；而「这一轮判成空转 →
 * 记一条明细」是纯函数级行为，拷一份真账本、把某条的 autoSentAt 调到两小时前、跑一次真
 * schedTick 就能复现。真账本一个字节都不碰。
 *
 * 判据：
 *   ① waste.noop 只涨 1（不是涨 2、也不是不涨）；
 *   ② waste.recent 末尾就是这条 episode，kind='no-write'，带 itemId/sentAgoMin/noteAgoMin；
 *   ③ 环上限 20 条不变；
 *   ④ 被记的那条没被标 blocked（还在 idle 计数里，没到上限）。
 *
 * 用法：node scripts/verify-waste-live.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-live-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });

// 1) 拷真账本（只读源）
const board = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'focus-board', 'board.json'), 'utf8'));
const now = Date.now();

// 2) 挑一条「有会话、open、lane=auto」的条目造空转；没有就现造一条
let victim = (board.items || []).find(
  (item) => item.lane === 'auto' && item.status === 'open' && item.sessionId && item.directionId,
);
if (!victim) {
  const dir = (board.directions || []).find((d) => d.hostSessionId) || (board.directions || [])[0];
  if (!dir || !dir.hostSessionId) {
    console.error('没有可承载测试条目的方向会话');
    process.exit(1);
  }
  board.seq = Number(board.seq || 0) + 1;
  victim = {
    id: `f-waste-${board.seq}`,
    title: 'waste.recent 验收用的临时条目',
    next: '不需要真的做',
    status: 'open',
    lane: 'auto',
    origin: 'machine',
    directionId: dir.id,
    sessionId: dir.hostSessionId,
    createdAt: now,
    updatedAt: now,
    notes: [{ at: now - 45 * 60 * 1000, text: '上一条 note（45 分钟前）' }],
    plan: [],
  };
  board.items.push(victim);
}

// 造「上一轮派出去之后什么都没改」：updatedAt 必须早于 autoSentAt，否则 rewritten=true 会走派发分支。
victim.updatedAt = now - 3 * 60 * 60 * 1000;
board.sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
const beforeNoop = Number((board.sched.waste && board.sched.waste.noop) || 0);
const beforeRecent = Array.isArray(board.sched.waste && board.sched.waste.recent)
  ? board.sched.waste.recent.length
  : 0;
// 只留这一条候选，避免别的条目抢跑或干扰计数
board.items = (board.items || []).filter(
  (item) => item.id === victim.id || item.lane === 'human' || item.origin === 'human',
);
board.sched.jobs = [];
board.sched.enabled = true;
board.sched.waste = {
  ...(board.sched.waste || {}),
  noop: beforeNoop,
  recent: Array.isArray(board.sched.waste && board.sched.waste.recent) ? board.sched.waste.recent : [],
};
// 造「两小时前派过一轮、之后什么都没发生」
board.sched.runs = {
  [victim.id]: {
    autoRounds: 2,
    // generation 是 seen[id].seq（扫描序号）；autoGeneration 必须与它相等，
    // 否则 generation > lastGeneration 会被判成「有新回答」，直接走派发而不是空转。
    autoGeneration: Number((board.sched.seen && board.sched.seen[victim.id] && board.sched.seen[victim.id].seq) || 0),
    // 判「有改写」用的是 item.updatedAt > run.autoUpdatedAt（不是 autoSentAt）；
    // 不补这一项，上一轮的「没改写」永远判不出来。
    autoUpdatedAt: now - 3 * 60 * 60 * 1000,
    autoSentAt: now - 2 * 60 * 60 * 1000,
    autoNextAt: 0,
    autoIdle: 1,
    autoStuck: '',
    lastKind: 'auto',
  },
};
board.sched.lastTick = 0;
board.sched.autoDay = { day: new Date(now).toISOString().slice(0, 10), count: 0 };

fs.writeFileSync(path.join(fbDir, 'board.json'), `${JSON.stringify(board, null, 2)}\n`, 'utf8');
fs.writeFileSync(path.join(fbDir, 'grants.json'), JSON.stringify({ grants: [] }), 'utf8');

// 3) 用仓库里的实现跑一次真 schedTick
process.env.DSH_HOME = home;
const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const copy = path.join(repo, 'test', '.tmp', 'index-waste-live.mjs');
fs.mkdirSync(path.dirname(copy), { recursive: true });
fs.writeFileSync(copy, `${src}\nexport { schedTick as __tick };\n`, 'utf8');
const { __tick } = await import(pathToFileURL(copy).href);
try { __tick(now); } catch (e) { console.error('TICK THREW:', e && e.message); }

const after = JSON.parse(fs.readFileSync(path.join(fbDir, 'board.json'), 'utf8'));
const waste = after.sched.waste || {};
const recent = Array.isArray(waste.recent) ? waste.recent : [];
const mine = recent.filter((row) => row.itemId === victim.id);
const last = mine[mine.length - 1] || null;
const afterItem = (after.items || []).find((item) => item.id === victim.id);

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

ok(Number(waste.noop) === beforeNoop + 1, `waste.noop 只涨 1（${beforeNoop} → ${waste.noop}）`, String(waste.noop));
ok(Boolean(last), 'waste.recent 里记下了这一条', JSON.stringify(recent.slice(-2)));
ok(last && last.itemId === victim.id, '记的是被造空转的那条', last && last.itemId);
ok(last && last.kind === 'no-write', "类别是 no-write（序号跟上了但账本没被改写）", last && last.kind);
ok(last && Number(last.sentAgoMin) >= 100, '带上「上一轮派发是多久以前」', last && String(last.sentAgoMin));
ok(last && Number.isFinite(Number(last.noteAgoMin)) && Number(last.noteAgoMin) >= 0, '带上「上一条 note 是多久以前」', last && String(last.noteAgoMin));
ok(recent.length <= 20, `环上限不变（${beforeRecent} → ${recent.length}）`, String(recent.length));
ok(!afterItem || afterItem.status !== 'blocked', '这一轮只是记一笔，没到停的线', afterItem && afterItem.status);

console.log(`\n${pass} passed · 临时账本 ${home}`);


