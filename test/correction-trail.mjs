/**
 * d-18 第 6 条（知错就改）单测：结论改口必须留痕。
 * 判据：旧结论原样进 notes（不删历史）+ 一条 conclusion-corrected 动作；结论没变就什么都不写。
 *
 * 跑法：node test/correction-trail.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-correct-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = Date.now();
const board = {
  version: 1,
  seq: 2,
  items: [
    { id: 'f-1', title: '带结论的活', status: 'done', lane: '', conclusion: '原来认为：A 已经修好了', createdAt: NOW - 1000, updatedAt: NOW - 1000, notes: [], links: [], plan: [] },
    { id: 'f-2', title: '还没结论的活', status: 'open', lane: '', conclusion: '', createdAt: NOW - 1000, updatedAt: NOW - 1000, notes: [], links: [], plan: [] },
  ],
  sched: { jobs: [], runs: {} },
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmpDir = path.join(process.cwd(), 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copy = path.join(tmpDir, `idx-correct-${Date.now()}.mjs`);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { closeAction as __close, dropAction as __drop, loadBoard as __load, saveBoard as __save };
`,
);
const m = await import(pathToFileURL(copy).href);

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

// ① 改口 → 旧结论进 notes + 留痕动作
const b1 = m.__load();
m.__close(b1, { id: 'f-1', conclusion: '更正：A 其实没修好，原因是 B 没同步' }, Date.now());
const item1 = b1.items.find((item) => item.id === 'f-1');
ok(item1.conclusion.includes('更正'), '新结论已写入');
ok(
  (item1.notes || []).some((note) => String(note.text).includes('改口留痕') && String(note.text).includes('原来认为')),
  '旧结论以「改口留痕」进 notes（不删历史）',
);
ok(
  (b1.actions || []).some((action) => action.type === 'conclusion-corrected' && String(action.itemId) === 'f-1'),
  '留了一条 conclusion-corrected 动作',
);

// ② 结论没变 → 不重复留痕
const before = (b1.items.find((item) => item.id === 'f-1').notes || []).length;
m.__close(b1, { id: 'f-1', conclusion: '更正：A 其实没修好，原因是 B 没同步' }, Date.now());
ok((b1.items.find((item) => item.id === 'f-1').notes || []).length === before, '结论没变时不重复写留痕');

// ③ 首次写结论（原本没有）→ 不算改口
const b2 = m.__load();
m.__close(b2, { id: 'f-2', conclusion: '第一次给结论' }, Date.now());
const item2 = b2.items.find((item) => item.id === 'f-2');
ok(!(item2.notes || []).some((note) => String(note.text).includes('改口留痕')), '首次给结论不算改口');

// ④ drop 改口同样留痕
const b3 = m.__load();
m.__drop(b3, { id: 'f-1', note: '放弃，理由是改成 C' }, Date.now());
const item3 = b3.items.find((item) => item.id === 'f-1');
ok(
  (item3.notes || []).some((note) => String(note.text).includes('改口留痕')),
  'drop 覆盖旧结论时同样留痕',
);

fs.rmSync(copy, { force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
