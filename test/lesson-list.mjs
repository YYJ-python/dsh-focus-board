/**
 * f-51 单测：lesson list 不能再崩、hits 要能累加、退役经验不能被顺手删掉。
 *
 * 跑法：node test/lesson-list.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 先指向临时目录，
 * 账本全落在里面，跑完即弃，一个字节都不碰真 board.json。
 *
 * 原来的 bug：lessonListText 结尾写 `board.lessons = lessons` —— `lessons` 在这个函数里
 * 根本不存在（那是 lessonAction 里的局部变量），于是 `lesson list` 每次都抛
 * ReferenceError，hits 永远不涨，自动升级 skill 那条路彻底断掉（f-51）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lesson-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp-lesson/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { lessonListText as __list };\n`,
  'utf8',
);

const { __list } = await import(copyPath.href);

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

const mk = (id, extra = {}) => ({
  id,
  title: `标题 ${id}`,
  body: `正文 ${id}`,
  tags: ['t'],
  status: 'active',
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const board = () => ({
  items: [],
  lessons: [mk('l-1'), mk('l-2', { status: 'retired' }), mk('l-3', { status: 'draft' })],
});

// 1) 直接调不抛（原 bug 在这里抛 ReferenceError）
let b = board();
let threw = null;
try {
  __list(b, {});
} catch (error) {
  threw = error;
}
ok(threw === null, 'lesson list 不抛错');

// 2) hits 连跑两次 1 → 2
b = board();
__list(b, {});
const first = b.lessons.find((l) => l.id === 'l-1').hits;
__list(b, {});
const second = b.lessons.find((l) => l.id === 'l-1').hits;
ok(first === 1 && second === 2, `hits 连跑两次 1 → 2（实际 ${first} → ${second}）`);

// 3) 默认视图不显示退役，但落盘仍是全量 → 退役的还在
b = board();
__list(b, {});
ok(b.lessons.length === 3, '落盘保留全量 3 条（退役的没被删）');
ok(b.lessons.some((l) => l.id === 'l-2' && l.status === 'retired'), '退役条目仍在账本里');

// 4) 按 tag 过滤时也只写回全量，不把没命中的删掉
b = board();
__list(b, { tag: '不存在的标签' });
ok(b.lessons.length === 3, '无命中时账本保持 3 条');

// 5) all:true 时退役的也一起显示，命中计数照样涨
b = board();
const text = __list(b, { all: true });
ok(text.includes('l-2'), 'all:true 时显示退役条目');
ok(b.lessons.find((l) => l.id === 'l-2').hits === 1, '退役条目命中计数也累加');

// 6) limit 只影响显示条数，不影响 hits 的对象集合
b = board();
__list(b, { limit: 1 });
ok(b.lessons.find((l) => l.id === 'l-1').hits === 0, 'limit=1 只加最近一条的 hits');
ok(b.lessons.find((l) => l.id === 'l-3').hits === 1, 'limit=1 时最近那条（l-3）hits=1');

fs.rmSync(tmpDir, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
