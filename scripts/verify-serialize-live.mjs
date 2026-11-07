/**
 * f-483 真机验收（只读）：把真账本拷到临时 DSH_HOME，注入两条「都要改同一个文件」的机机活，
 * 跑一次 schedTick，看同目标串行有没有真的生效。真账本一个字节都不碰。
 *
 * 判据：
 *   ① 两条同目标里只派出 1 条（另一条被 auto-serialized 跳过）；
 *   ② board.sched.jobs 里 auto job 的 targets 两两不相交；
 *   ③ sched.serializedSkipped ≥ 1；
 *   ④ 被跳过的那条没被标 blocked（下一 tick 还能派）。
 *
 * 用法：node scripts/verify-serialize-live.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-serialize-live-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });

// 1) 拷真账本（只读源）
const realBoard = path.join(os.homedir(), '.dsh', 'focus-board', 'board.json');
const board = JSON.parse(fs.readFileSync(realBoard, 'utf8'));

// 2) 注入两条同目标 + 一条不同目标的机机活；都给一个「已存在的会话」，让 loopState 放行
const dir = (board.directions || []).find((d) => d.id === 'd-19') || (board.directions || [])[0];
const sid = dir && dir.hostSessionId;
if (!sid) {
  console.error('没有可用的方向会话来承载测试条目');
  process.exit(1);
}
const now = Date.now();
let seq = Number(board.seq || 0);
const mk = (title, next) => {
  seq += 1;
  return {
    id: `f-t${seq}`,
    title,
    next,
    status: 'open',
    lane: 'auto',
    origin: 'machine',
    directionId: dir.id,
    sessionId: sid,
    createdAt: now,
    updatedAt: now,
    notes: [],
    plan: [],
    links: [],
    artifacts: [],
  };
};
board.seq = seq;
board.items.push(mk('改 plugins/dsh-focus-board/index.js 的保存逻辑', '补一条断言'));
board.items.push(mk('在 dsh-focus-board 里再改 index.js（另一处）', '补测试'));
board.items.push(mk('改 superportal/src/App.vue 的侧栏宽度', '量宽度'));
// 清掉在途队列，保证本 tick 只看这三条
board.sched.jobs = [];
board.sched.enabled = true;
board.sched.autoDay = { day: new Date(now).toISOString().slice(0, 10), count: 0 };
board.sched.lastTick = 0;
board.sched.runs = {};
board.items = board.items.filter((item) => {
  if (item.status !== 'open' && item.status !== 'doing') return true;
  // 其它 open 条目：临时挪走，避免抢预算/干扰计数
  return item.id.startsWith('f-t') || item.lane === 'human' || item.origin === 'human';
});
fs.writeFileSync(path.join(fbDir, 'board.json'), `${JSON.stringify(board, null, 2)}\n`, 'utf8');
fs.writeFileSync(path.join(fbDir, 'grants.json'), JSON.stringify({ grants: [] }), 'utf8');

// 3) 用仓库里的实现跑一次真 schedTick
process.env.DSH_HOME = home;
const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const copy = path.join(repo, 'test', '.tmp', 'index-serialize-live.mjs');
fs.mkdirSync(path.dirname(copy), { recursive: true });
fs.writeFileSync(copy, `${src}\nexport { schedTick as __tick };\n`, 'utf8');
const { __tick } = await import(pathToFileURL(copy).href);
__tick(now);

const after = JSON.parse(fs.readFileSync(path.join(fbDir, 'board.json'), 'utf8'));
const jobs = (after.sched.jobs || []).filter((job) => job.kind === 'auto');
const targetsOf = (job) => (Array.isArray(job.targets) ? job.targets : []);
const mine = jobs.filter((job) => String(job.itemId).startsWith('f-t'));
const testItems = after.items.filter((item) => String(item.id).startsWith('f-t'));
const skipped = (after.actions || []).filter((a) => a.type === 'auto-serialized');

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

ok(mine.length === 2, `三条测试活里派出 2 条（同文件的留 1 条、不同文件的 1 条）`, `实派 ${mine.length}: ${mine.map((j) => j.itemId).join(',')}`);
const sameTarget = mine.filter((job) => targetsOf(job).includes('dsh-focus-board:index.js'));
ok(sameTarget.length === 1, '同目标（dsh-focus-board:index.js）只派 1 条', `实派 ${sameTarget.length}`);
ok(skipped.length >= 1, '被跳过的那条留痕 auto-serialized', `实际 ${skipped.length} 条`);
ok(Number(after.sched.serializedSkipped || 0) >= 1, 'sched.serializedSkipped ≥ 1', String(after.sched.serializedSkipped));
// 所有 auto job 的 targets 两两不相交
const seen = new Map();
let clash = 0;
for (const job of jobs) {
  for (const t of targetsOf(job)) {
    if (seen.has(t) && seen.get(t) !== job.itemId) clash += 1;
    else seen.set(t, job.itemId);
  }
}
ok(clash === 0, '队列里同一 target 不并存', `相交 ${clash}`);
const blockedTest = testItems.filter((item) => item.status === 'blocked');
ok(blockedTest.length === 0, '被跳过的那条没被标 blocked（下一 tick 还能派）', blockedTest.map((i) => i.id).join(','));

console.log(`\n${pass} passed · 临时账本 ${home}`);

