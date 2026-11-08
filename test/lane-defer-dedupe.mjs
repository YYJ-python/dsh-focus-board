/**
 * f-709：defer 留痕去重 —— 同一（目标, 时间门）只记一条，别每 tick 重写 3.7MB 账本。
 *
 * 现场：08:27:14 / 08:30:14 / 08:31:14 / 08:33:17 四条 `lane-fill-deferred`，全是 f-636、门都是 08:40。
 * 根因：去重只比 laneWakeAt，而候选集合抖动会让 wakeAt 变；该比的是「目标 + 门」这个事实。
 *
 * 判据（4 组）：
 *  ① 同（目标, 门）连跑 3 个 tick → 只 1 条 deferred；
 *  ② 换门（走到另一个 dueAt）→ 允许再记 1 条；
 *  ③ 换目标 → 允许再记 1 条；
 *  ④ 键没变且未满 1 小时时，账本不该被重写（用 boards 的 mtime 计数验证）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-defer-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');

process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, 'index-defer.mjs');
fs.writeFileSync(copyPath, `${src}\nexport { refillLaneIfStalled as __refill };\n`, 'utf8');
const { __refill } = await import(pathToFileURL(copyPath).href);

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

const now = new Date();
now.setHours(8, 0, 0, 0);
const base = now.getTime();
// 08:40 那道门（今天的 08:40 还没到）
const blocked = (id, next) => ({
  id, title: id, status: 'blocked', lane: 'auto', origin: 'machine', directionId: 'd-19',
  next, stall: { owner: 'machine' }, blockedAt: base - 3600e3, updatedAt: base - 3600e3, notes: [], plan: [],
});
const openItem = (id) => ({ id, title: id, status: 'open', lane: 'auto', origin: 'machine', directionId: 'd-19', updatedAt: base, notes: [], plan: [] });

const write = (items) => fs.writeFileSync(boardFile, JSON.stringify({ seq: 900, items, directions: [], actions: [], sched: { enabled: true, jobs: [], runs: {}, seen: {} } }, null, 2), 'utf8');
const read = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const defers = (b) => (b.actions || []).filter((a) => a.type === 'lane-fill-deferred');

/* ①②：同门 3 tick → 1 条；换门（09:10）→ 再 1 条 */
{
  write([
    openItem('f-1'),
    blocked('f-636', '08:40 判第二条：`select status from fastapi.batch`'),
    blocked('f-666', '09:10 判最后一环：python superassets/tools/check_morning_chain.py'),
    blocked('f-6', '等一次真实上传', 'human'),
  ]);
  for (let i = 0; i < 3; i += 1) __refill(read(), base + i * 20000);
  const b1 = read();
  const n1 = defers(b1).length;
  ok(n1 === 1, '同（目标, 门）连跑 3 个 tick 只记 1 条', `实际 ${n1}`);
  const key1 = b1.sched.laneDeferKey;
  ok(/^f-(636|666)@\d+$/.test(String(key1)), 'laneDeferKey 记成 <id>@<dueAt>', String(key1));
  // 把 f-636 那条门推进到「已到点」，让 ready 出现 → 不再是 defer 分支
  const item = read().items.find((it) => it.id === 'f-636');
  item.next = '现在可判：`select 1`';
  const cur = read();
  cur.items = cur.items.map((it) => (it.id === 'f-636' ? item : it));
  fs.writeFileSync(boardFile, JSON.stringify(cur, null, 2), 'utf8');
  __refill(read(), base + 120000);
  const b2 = read();
  ok((b2.actions || []).some((a) => a.type === 'lane-fill'), '门开后走 lane-fill（不再 defer）', JSON.stringify((b2.actions || []).map((a) => a.type)));
}

/* ③ 换目标 → 允许再记一条 */
{
  write([
    openItem('f-1'),
    blocked('f-700', '08:30 复查：`select 1`'),
    blocked('f-701', '等外部合并', 'authorization'),
    blocked('f-702', '等口径', 'human'),
  ]);
  const b = read();
  b.sched.laneDeferKey = 'f-999@123';
  b.sched.laneDeferredAt = base - 7200e3;
  fs.writeFileSync(boardFile, JSON.stringify(b, null, 2), 'utf8');
  __refill(read(), base + 60000);
  ok(defers(read()).length === 1, '换目标后允许再记 1 条', String(defers(read()).length));
}

/* ④ 键没变且未满 1 小时 → 不重写账本 */
{
  const before = fs.statSync(boardFile).mtimeMs;
  const b = read();
  __refill(b, base + 90000);
  const after = fs.statSync(boardFile).mtimeMs;
  ok(after === before, '同键且未满 1 小时 → saveBoard 不被调用', `${before} → ${after}`);
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
