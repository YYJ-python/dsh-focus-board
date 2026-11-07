/**
 * f-534 单测：并发写保护 + 裁容量口径。
 *
 * 症状（f-526 实证）：会话 A 拿着旧快照保存，把会话 B 这期间新建的条目整条抹掉
 * （`f-526` 17:47 建、17:48 后从 items 里消失，只剩 sched.runs 残影）。
 *
 * 判据：
 *   ① 落盘前把磁盘上的 items 并回来：旧快照保存后，磁盘上独有的新条目仍在；
 *   ② 并回动作留痕：actions 里有 `items-revived-from-disk`；
 *   ③ 裁容量到 MAX_ITEMS 时未收尾优先：501 条里能挤掉已收尾的，不挤 open 的；
 *   ④ 裁掉的条数有 `items-evicted` 留痕（不静默）；
 *   ⑤ 同 id 冲突取 updatedAt 新的那份（旧快照不能把新版本改回去）。
 *
 * 全在临时 DSH_HOME 里跑，真 board.json 一个字节不碰。
 * 跑法：node test/board-cap.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-board-cap-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-cap-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\n` +
    'export { saveBoard as __save, loadBoard as __load, MAX_ITEMS as __max, isOpen as __isOpen };\n',
  'utf8',
);

const { __save, __load, __max } = await import(`${copyPath.href}?t=${Date.now()}`);

const boardFile = path.join(home, 'focus-board', 'board.json');
const read = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const write = (board) => fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
const blank = () => ({ version: 1, seq: 1, items: [], directions: [], sched: { jobs: [], runs: {} }, actions: [] });
const item = (id, extra = {}) => ({
  id,
  title: `测试 ${id}`,
  status: 'done',
  lane: 'auto',
  createdAt: 1,
  updatedAt: 1,
  plan: [],
  notes: [],
  ...extra,
});

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  }
};

// ---- ① 旧快照写回不能抹掉磁盘上的新条目 ----
write({ ...blank(), items: [item('f-old'), item('f-new', { status: 'open', updatedAt: 2 })] });
const stale = { ...blank(), items: [item('f-old')] }; // 旧快照：没见过 f-new
__save(stale);
const afterRevive = read();
ok(afterRevive.items.some((it) => it.id === 'f-new'), '旧快照保存后，磁盘独有的 f-new 仍存在');
ok(
  (afterRevive.actions || []).some((a) => a.type === 'items-revived-from-disk'),
  '并回留痕 items-revived-from-disk 存在',
);

// ---- ⑤ 同 id 取 updatedAt 新的 ----
write({ ...blank(), items: [item('f-dup', { title: '磁盘新版', updatedAt: 99 })] });
__save({ ...blank(), items: [item('f-dup', { title: '旧快照旧版', updatedAt: 5 })] });
ok(read().items.find((it) => it.id === 'f-dup').title === '磁盘新版', '同 id 冲突取 updatedAt 新的那份');

// ---- ③ 裁容量：未收尾优先 ----
const many = [];
for (let i = 0; i < __max; i += 1) {
  many.push(item(`f-done-${i}`, { status: 'done', updatedAt: 1000 + i }));
}
// 一条很久以前创建的 open 条目（updatedAt 最小），旧口径会第一个被挤掉
many.push(item('f-open-ancient', { status: 'open', updatedAt: 1 }));
write({ ...blank(), items: many });
__save(read()); // 触发裁剪
const afterCap = read();
ok(afterCap.items.length === __max, `裁剪后条目数 = MAX_ITEMS（${afterCap.items.length}/${__max}）`);
ok(
  afterCap.items.some((it) => it.id === 'f-open-ancient'),
  '未收尾的 f-open-ancient 没被容量挤掉',
);
ok(
  !afterCap.items.some((it) => it.id === 'f-done-0'),
  '被挤掉的是最旧的已收尾条目（f-done-0）',
);

// ---- ④ 裁剪留痕 ----
ok(
  (afterCap.actions || []).some((a) => a.type === 'items-evicted' && Number(a.count) >= 1),
  '裁剪留痕 items-evicted 带条数',
);

// ---- 不写坏：保存后 loadBoard 能读回 ----
ok(Array.isArray(__load().items), '保存后的账本仍可被 loadBoard 正常读回');

console.log(`\n${pass} passed`);
