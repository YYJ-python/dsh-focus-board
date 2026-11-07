/**
 * f-371 单测：经验的「用没被用」必须可观测，「同一个坑」必须计次并升级成机制。
 *
 * 判据：
 *  ① lesson add 同一个坑（标题归一后相等 / 互相包含）→ 不新增条目，repeated++ 并把新证据补进 notes；
 *  ② lesson list 才算「读过」：hits++ 且 save→load 后仍在（不是内存里的假数）；
 *  ③ autoMaintain 每次给注入 Top-N 记 injected（让 300 条轮转，而不是永远同一批）；
 *  ④ repeated≥2 → 自动落一条「该升级成机制」的自检条目（带方向，3 天内不重复）；
 *  ⑤ hits≥3 且正文够长 → 自动 promote 成 skill（写进临时 DSH_HOME 的 skills/）。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真账本。
 * 跑法：node test/lesson-usage.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';


const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lesson-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-07T14:00:00+08:00').getTime();
const board = {
  version: 1,
  seq: 0,
  lessonSeq: 0,
  items: [],
  lessons: [],
  directions: [{ id: 'd-2', title: '持续完善焦点台调度', enabled: true, schedule: { type: 'interval', intervalMin: 30 }, runs: [], createdAt: NOW - 86400000 }],
  sched: { jobs: [], runs: {} },
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');

const src = new URL('../index.js', import.meta.url);
const box = new URL('./.tmp-lesson/', import.meta.url);
fs.mkdirSync(box, { recursive: true });
const copy = new URL(`./index-${Date.now()}.mjs`, box);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { lessonAction as __lesson, autoMaintain as __maintain, lessonDigest as __digest, loadBoard as __load, saveBoard as __save };\n`,
  'utf8',
);
const { __lesson, __maintain, __digest, __load, __save } = await import(copy.href);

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

const TITLE = '验收脚本首跑全红、重跑全绿，先怀疑轮询窗口太短';
const BODY = '首跑全红时先看轮询窗口：窗口太短会把「还没写完」当成「链路断了」。做法是先等满窗口再判红。';

// ① 第一次 add → 新建
let b = __load();
const first = __lesson(b, { action: 'add', title: TITLE, body: BODY, tags: ['验收'] }, 's', NOW);
__save(b);
ok(first.ok && first.id === 'l-1', '第一次 add 建出 l-1');
ok(__load().lessons.length === 1, '经验库只有 1 条');

// ② 同一个坑再来一次 → 不新增，repeated=1，notes 记新证据
b = __load();
const second = __lesson(
  b,
  { action: 'add', title: TITLE, body: '第二次踩：轮询窗口 800ms 太短', evidence: 'f-999 的命令输出' },
  's',
  NOW + 1000,
);
__save(b);
b = __load();
ok(b.lessons.length === 1, '同一个坑没有建第二条经验');
ok(Number(b.lessons[0].repeated) === 1, 'repeated 记到 1');
ok(Array.isArray(b.lessons[0].notes) && b.lessons[0].notes.length === 1, '新证据补进了 notes');
ok(second.id === 'l-1', '返回的是既有条目 l-1');

// ③ 标题只是「包含」也算同一个坑（不是前 N 个字相同）
b = __load();
__lesson(b, { action: 'add', title: `${TITLE}不是链路断了`, body: '第三次' }, 's', NOW + 2000);
__save(b);
b = __load();
ok(b.lessons.length === 1 && Number(b.lessons[0].repeated) === 2, '归一后互相包含 → 仍算同一个坑（repeated=2）');

// ④ 不同的坑照常新建
b = __load();
__lesson(b, { action: 'add', title: '部署前先存 openapi 与 commit', body: '部署前把 openapi 存一份、把当前 commit 记下来，回滚时才能对得上；没有这两样就不要动生产环境。' }, 's', NOW + 3000);
__save(b);
b = __load();
ok(b.lessons.length === 2, '不同的坑照常新建（共 2 条）');

// ⑤ lesson list 才算「读过」：hits++ 且落盘
b = __load();
__lesson(b, { action: 'list', query: '部署前' }, 's', NOW + 4000);
__save(b);
b = __load();
const deployLesson = b.lessons.find((lesson) => lesson.title.includes('openapi'));
ok(Number(deployLesson.hits) === 1, '读过一次的 hits=1');
ok(Number(__load().lessons.find((l) => l.id === deployLesson.id).hits) === 1, 'hits 落盘（save→load 仍在）');

// ⑥ autoMaintain：注入计数 + 同坑重复落一条「该升级成机制」的自检条目
b = __load();
const report = __maintain(b, NOW + 5000);
__save(b);
b = __load();
const l1 = b.lessons.find((lesson) => lesson.id === 'l-1');
ok(Number(l1.injected) === 1, '注入 Top-N 记了 injected=1');
const escalated = b.items.find((item) => String(item.title).startsWith('自检：经验 l-1'));
ok(Boolean(escalated), '同坑重复 ≥2 次 → 自动落了一条自检条目');
ok(escalated && escalated.directionId === 'd-2', '落出的条目带方向（不会被挂死）');
ok(Number(report.repeatedItems) >= 1, 'autoMaintain 报告里记了 repeatedItems');

// ⑦ 同一个坑再跑一次维护：3 天内不重复开条目
b = __load();
__maintain(b, NOW + 6000);
__save(b);
b = __load();
ok(b.items.filter((item) => String(item.title).startsWith('自检：经验 l-1')).length === 1, '3 天内不重复开同坑条目');

// ⑧ 读满 3 次 → 自动升级成 skill
b = __load();
const target = b.lessons.find((lesson) => lesson.title.includes('openapi'));
target.hits = 3;
__save(b);
b = __load();
__maintain(b, NOW + 7000);
__save(b);
b = __load();
const promoted = b.lessons.find((lesson) => lesson.title.includes('openapi'));
ok(Boolean(promoted.promoted && promoted.promoted.path), '读满 3 次自动升级成 skill');
ok(Boolean(promoted.promoted) && fs.existsSync(promoted.promoted.path), 'skill 文件真的写出来了');
ok(fs.readFileSync(promoted.promoted.path, 'utf8').includes('部署前先存 openapi'), 'skill 正文带上了经验正文');

// ⑨ 注入摘要把这些数摊开给人/机器看
const digest = __digest(__load());
ok(/同坑3次/.test(digest), '注入摘要里能看到同坑次数');

fs.rmSync(box, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
