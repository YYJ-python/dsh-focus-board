/**
 * f-370 单测：同类选择题自动拍板（判据「同类题被选 ≥3 次且 ≥75% 才自动」）。
 *
 * 旧口径按选项 label 精确比串 —— 选项标签是每题一段散文，永远不重复，于是 focus auto 永远拍不了板。
 * 新口径：题类 = 显式 choiceClass 优先，否则「归一后标题前 12 字 + 选项 id 组合」；
 * 同类题的历史按 optionId 计票，ratio = 命中 / 这类题一共答过几次。
 *
 * 判据：
 *  ① 同类题 3/3（≥3 次且 ≥75%）→ 自动拍板，choiceLog 里 auto=true；
 *  ② 同类题 2/4（50%）→ 不拍，理由里带「还差 N 次」；
 *  ③ 历史倾向的选项是危险动作（部署/推送/删除…）→ 永不自动；
 *  ④ verify.mode='blind'（结果机器查不到）→ 不拍；
 *  ⑤ 不同题类（标题不同）→ 没有同类历史，不拍；
 *  ⑥ 老账本没有 choiceClass 的条目也能按 itemId 找回题类参与计票。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真账本。
 * 跑法：node test/choice-auto.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-choice-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-07T15:00:00+08:00').getTime();
const board = { version: 1, seq: 100, items: [], directions: [], sched: { jobs: [], runs: {} }, actions: [], choiceLog: [] };
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');

const src = new URL('../index.js', import.meta.url);
const box = new URL('./.tmp-choice/', import.meta.url);
fs.mkdirSync(box, { recursive: true });
const copy = new URL(`./index-${Date.now()}.mjs`, box);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { autoAction as __auto, recordChoice as __record, choiceClassOf as __class, loadBoard as __load, saveBoard as __save };\n`,
  'utf8',
);
const { __auto, __record, __class, __load, __save } = await import(copy.href);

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

const OPTS = () => [
  { id: 'a', label: '现在就推', executor: 'machine' },
  { id: 'b', label: '等授权再说', executor: 'machine' },
];
const mkItem = (id, title, extra = {}) => ({
  id,
  title,
  status: 'open',
  kind: 'choice',
  options: OPTS(),
  links: [],
  plan: [],
  createdAt: NOW,
  updatedAt: NOW,
  ...extra,
});

let b = __load();
const push = (item) => b.items.push(item);

// 历史：同一类题（同标题同选项）三次都选 a
const T1 = '这条要不要现在推上线';
for (const id of ['h1', 'h2', 'h3']) {
  const it = mkItem(id, T1);
  push(it);
  __record(b, it, it.options[0], false, NOW, '人点的');
}
// 待拍板：同类题
push(mkItem('p1', T1));
__save(b);

b = __load();
let out = __auto(b, NOW + 1000);
const p1 = b.items.find((x) => x.id === 'p1');
ok(p1.decision && p1.decision.optionId === 'a', '同类题 3/3 → 自动拍板选 a');
ok(p1.decision && p1.decision.auto === true, '决策带 auto=true');
ok((b.choiceLog || []).some((e) => e.itemId === 'p1' && e.auto === true), 'choiceLog 记下了这条自动决策');
ok(/自动决策 1 条/.test(out.text), 'auto 输出写明自动决策了几条');

// 同类题 2/4（50%）→ 不拍
const T2 = '这批数据要不要重跑一遍';
for (const [id, pick] of [['m1', 0], ['m2', 0], ['m3', 1], ['m4', 1]]) {
  const it = mkItem(id, T2);
  push(it);
  __record(b, it, it.options[pick], false, NOW, '人点的');
}
push(mkItem('p2', T2));
__save(b);
b = __load();
out = __auto(b, NOW + 2000);
const p2 = b.items.find((x) => x.id === 'p2');
ok(!p2.decision, '同类题 2/4（50%）→ 不拍');
ok(/还差 \d+ 次同向/.test(out.text), '不拍时说明还差几次（不是只说「低于阈值」）');

// 危险动作：不自动
const T3 = '这次发布要不要直接部署到生产';
for (const id of ['r1', 'r2', 'r3']) {
  const it = mkItem(id, T3, { options: [{ id: 'a', label: '直接部署到生产', executor: 'machine' }, { id: 'b', label: '先发测试环境', executor: 'machine' }] });
  push(it);
  __record(b, it, it.options[0], false, NOW, '人点的');
}
push(mkItem('p3', T3, { options: [{ id: 'a', label: '直接部署到生产', executor: 'machine' }, { id: 'b', label: '先发测试环境', executor: 'machine' }] }));
__save(b);
b = __load();
__auto(b, NOW + 3000);
ok(!b.items.find((x) => x.id === 'p3').decision, '历史倾向是危险动作（部署）→ 永不自动');

// blind：不自动
const T4 = '线上开关先打开还是等回填';
for (const id of ['b1', 'b2', 'b3']) {
  const it = mkItem(id, T4);
  push(it);
  __record(b, it, it.options[0], false, NOW, '人点的');
}
push(mkItem('p4', T4, { verify: { mode: 'blind', checklist: ['看一眼'], result: null } }));
__save(b);
b = __load();
__auto(b, NOW + 4000);
ok(!b.items.find((x) => x.id === 'p4').decision, 'blind（结果机器查不到）→ 不自动');

// 不同题类：没有同类历史
push(mkItem('p5', '完全不同的一道题要不要这样做'));
__save(b);
b = __load();
out = __auto(b, NOW + 5000);
const p5 = b.items.find((x) => x.id === 'p5');
ok(!p5.decision, '不同题类 → 不自动');
ok(/没有同类题的历史/.test(out.text), '不同题类时理由写「没有同类题的历史」');

// 老账本没有 choiceClass：按 itemId 找回题类
const T6 = '要不要把这条改成每天跑';
for (const id of ['o1', 'o2', 'o3']) {
  const it = mkItem(id, T6);
  push(it);
  __record(b, it, it.options[0], false, NOW, '人点的');
}
for (const entry of b.choiceLog) {
  if (['o1', 'o2', 'o3'].includes(entry.itemId)) delete entry.choiceClass;
}
push(mkItem('p6', T6));
__save(b);
b = __load();
__auto(b, NOW + 6000);
const p6 = b.items.find((x) => x.id === 'p6');
ok(p6.decision && p6.decision.optionId === 'a', '老账本无 choiceClass → 按 itemId 找回题类，照样能拍');

// 题类口径本身
ok(__class(mkItem('x1', T1)) === __class(mkItem('x2', T1)), '同标题同选项 → 同一题类');
ok(__class(mkItem('x3', T1)) !== __class(mkItem('x4', '另一个问题要不要现在推上线')), '标题不同 → 不同题类');
ok(__class(mkItem('x5', T1, { choiceClass: '手动指定题类' })) === '手动指定题类', '显式 choiceClass 优先');

fs.rmSync(box, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
