/**
 * f-409 单测：机机队列按「不做的代价」排，不再按上次派发时间轮转。
 *
 * 跑法：node test/sched-priority.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：DSH_HOME 指向临时目录，账本不动真的。
 *
 * d-19 判据④：超级焦点 > 被 blocks 引用的条目 > 正在推进的 > 其它；同一档里停滞越久越先。
 * 原来的 `superFirst` 只有「超焦第一 + autoSentAt 升序」——停了 6 小时的条目会排在
 * 2 分钟前刚派过的条目后面，正好与判据相反。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-prio-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const src = fs.readFileSync(srcPath, 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url); // .gitignore 已忽略
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-sched-priority.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${src}\nexport { machinePriority as __prio, compareMachinePriority as __cmp };\n`,
  'utf8',
);
const { __prio, __cmp } = await import(copyPath.href);

let pass = 0;
const ok = (cond, name) => {
  if (!cond) {
    console.error(`FAIL ${name}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

const HOUR = 60 * 60 * 1000;
const now = 1794031157463;
const item = (id, extra = {}) => ({ id, status: 'open', lane: 'auto', updatedAt: now - 1 * HOUR, ...extra });
const sortQueue = (items, ctx = {}) => {
  const full = { now, superFocusId: '', stillNeeded: new Set(), runs: {}, ...ctx };
  return items
    .map((it) => ({ item: it, priority: __prio(it, full) }))
    .sort(__cmp)
    .map((entry) => entry.item.id);
};

/* 1) 超级焦点永远第一（即使它是人车道、即使它最不「停滞」） */
const superItem = item('f-super', { lane: 'human', updatedAt: now - 60 * 1000 });
const others = [item('f-a'), item('f-b', { updatedAt: now - 10 * HOUR })];
ok(sortQueue([...others, superItem], { superFocusId: 'f-super' })[0] === 'f-super', '超级焦点排第一（人车道也进队列）');
ok(__prio(superItem, { superFocusId: 'f-super', now }).rank === 0, '超焦 rank=0');
ok(/超级焦点/.test(__prio(superItem, { superFocusId: 'f-super', now }).why), 'why 写明原因（可核对）');

/* 2) 被 blocks 引用的排在同档其它之前 */
const needed = item('f-needed', { updatedAt: now - 60 * 1000 });
const plain = [item('f-x', { updatedAt: now - 10 * HOUR }), item('f-y', { updatedAt: now - 20 * HOUR })];
const withNeeded = sortQueue([...plain, needed], { stillNeeded: new Set(['f-needed']) });
ok(withNeeded[0] === 'f-needed', '被 blocks 引用排第一（其它停滞更久也让位）');
ok(__prio(needed, { stillNeeded: new Set(['f-needed']), now }).rank === 1, 'blocks 引用 rank=1');

/* 3) 同档里停滞越久越先 —— 这是对旧行为（autoSentAt 轮转）的直接纠正 */
const fresh = item('f-fresh', { updatedAt: now - 2 * 60 * 1000 }); // 2 分钟前刚有产出
const stale6h = item('f-stale6h', { updatedAt: now - 6 * HOUR });
const stale1h = item('f-stale1h', { updatedAt: now - 1 * HOUR });
const order = sortQueue([fresh, stale6h, stale1h]);
ok(order[0] === 'f-stale6h' && order[1] === 'f-stale1h' && order[2] === 'f-fresh', '停滞 6h > 1h > 2 分钟（同档按停滞降序）');
ok(__prio(stale6h, { now }).stallMs === 6 * HOUR, 'stallMs 按 updatedAt 算');

/* 4) 「正在推进」进 rank2，排在同档「其它」之前 */
const advancing = item('f-adv', { updatedAt: now - 30 * 1000 });
const runs = { 'f-adv': { autoSentAt: now - 5 * 60 * 1000, autoUpdatedAt: now - 10 * 60 * 1000 } };
ok(__prio(advancing, { runs, now }).rank === 2, '上一轮有产出 → rank=2');
const q4 = sortQueue([item('f-idle', { updatedAt: now - 3 * HOUR }), advancing], { runs });
ok(q4[0] === 'f-adv', '「正在推进」排在停滞 3h 的「其它」之前');

/* 5) 确定性：同输入同顺序（报告可复现）；停滞相同时按 id 升序 */
const tie = [item('f-z', { updatedAt: now - HOUR }), item('f-a', { updatedAt: now - HOUR })];
ok(JSON.stringify(sortQueue(tie)) === JSON.stringify(['f-a', 'f-z']), '停滞相同 → 按 id 升序（确定性）');
ok(JSON.stringify(sortQueue(tie)) === JSON.stringify(sortQueue(tie)), '同输入两次排序结果一致');

console.log(`\n${pass} passed`);
