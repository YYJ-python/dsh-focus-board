/**
 * f-211 单测：同一文件冲突扫描（派发前的硬闸）。
 *
 * 为什么要有：几路子代理分头改同一个文件，写盘必然互相覆盖 —— 后写者赢，
 * 而且没人知道丢了什么。所以派发前先扫一遍声明的 files，冲突就整批拒绝。
 *
 * 跑法：node test/fanout-conflict.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 指临时目录，不碰真账本。
 * 内部函数没导出，所以把 index.js 复制到 test/.tmp/ 再在末尾追加一行导出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-fanout-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-fanout-copy.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { scanFanoutConflicts as __scan };\n`,
);

const { __scan } = await import(copyPath.href);

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name} ${extra}`);
  }
};

// ① 两路声明同一文件 → 冲突，且两边任务都点得出来
{
  const r = __scan([
    { kind: 'implement', task: '改 A', files: ['src/a.js'] },
    { kind: 'implement', task: '改 B', files: ['src/a.js'] },
  ]);
  ok('同一文件被判冲突', r.conflicts.length === 1, JSON.stringify(r.conflicts));
  ok('冲突里带文件名', r.conflicts[0] && r.conflicts[0].file === 'src/a.js');
  ok('冲突里两路的任务名都在', r.conflicts[0] && r.conflicts[0].tasks.join('|') === '改 A|改 B');
}

// ② 文件不重叠 → 不冲突
{
  const r = __scan([
    { kind: 'implement', task: '改 A', files: ['src/a.js'] },
    { kind: 'implement', task: '改 B', files: ['src/b.js'] },
  ]);
  ok('不同文件不冲突', r.conflicts.length === 0);
}

// ③ 三路里有一对撞车 → 只报那一对
{
  const r = __scan([
    { kind: 'implement', task: 'A', files: ['x.js'] },
    { kind: 'implement', task: 'B', files: ['y.js'] },
    { kind: 'implement', task: 'C', files: ['y.js', 'z.js'] },
  ]);
  ok('只报撞车的那一对', r.conflicts.length === 1 && r.conflicts[0].file === 'y.js', JSON.stringify(r.conflicts));
}

// ④ 同一个任务里重复声明同一个文件 → 不算自己撞自己
{
  const r = __scan([{ kind: 'implement', task: 'A', files: ['x.js', 'x.js'] }]);
  ok('同一任务重复声明不算冲突', r.conflicts.length === 0, JSON.stringify(r.conflicts));
}

// ⑤ 改码类没声明 files → undeclared 提示（不静默放过）
{
  const r = __scan([
    { kind: 'implement', task: '改 A' },
    { kind: 'fix', task: '修 B' },
  ]);
  ok('改码类没声明 → 两条都进 undeclared', r.undeclared.length === 2, JSON.stringify(r.undeclared));
  ok('都没声明时不算冲突', r.conflicts.length === 0);
}

// ⑥ 探针类（probe）没声明 files → 不进 undeclared（读操作不需要声明）
{
  const r = __scan([{ kind: 'probe', task: '看看 node 版本' }]);
  ok('probe 没声明不告警', r.undeclared.length === 0, JSON.stringify(r.undeclared));
}

// ⑦ 空列表 / 脏输入不抛
{
  ok('空列表返回空', __scan([]).conflicts.length === 0);
  ok('undefined 不抛', __scan(undefined).conflicts.length === 0);
  ok('含 null 项不抛', __scan([null, { kind: 'probe', task: 'x' }]).conflicts.length === 0);
}

// ⑧ 文件路径大小写/空白：只做 trim，不猜语义（同一份真实文件应写成同一串）
{
  const r = __scan([
    { kind: 'implement', task: 'A', files: [' src/a.js '] },
    { kind: 'implement', task: 'B', files: ['src/a.js'] },
  ]);
  ok('前后空白被 trim 后算同一文件', r.conflicts.length === 1, JSON.stringify(r.conflicts));
}

// ⑨ 超过单父上限的任务不参与扫描（与派发上限一致）
{
  const tasks = Array.from({ length: 6 }, (_, i) => ({ kind: 'implement', task: `T${i}`, files: ['same.js'] }));
  const r = __scan(tasks);
  ok('只扫前 3 路（SUBAGENT_MAX_PER_PARENT）', r.conflicts.length === 2, JSON.stringify(r.conflicts.length));
}

console.log(`\nfanout-conflict: ${pass} 通过 / ${fail} 失败`);
fs.rmSync(home, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
