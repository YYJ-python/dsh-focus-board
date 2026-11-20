/**
 * f-371（f-991 修订）单测：经验的「用没被用」必须可观测，「同一个坑」必须计次。
 *
 * f-991 起 autoMaintain（四个台账每小时自动长）随调度器一起下线，所以：
 *   · 注入计数 injected / 同坑自动落自检条目 / 读满 3 次自动升级 skill 都不再自动发生；
 *   · 保留的是「记录 + 手动升级」：add 计次、list 计 hits、promote 手动写 SKILL.md。
 *
 * 判据：
 *  ① lesson add 同一个坑（标题归一后相等 / 互相包含）→ 不新增条目，repeated++ 并把新证据补进 notes；
 *  ② lesson list 才算「读过」：hits++ 且 save→load 后仍在（不是内存里的假数）；
 *  ③ lesson promote 真的写出 SKILL.md（正文带上经验正文）；
 *  ④ 注入摘要里能看到同坑次数。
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
  sched: {},
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');

const src = new URL('../index.js', import.meta.url);
const box = new URL('./.tmp-lesson/', import.meta.url);
fs.mkdirSync(box, { recursive: true });
const copy = new URL(`./index-${Date.now()}.mjs`, box);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { lessonAction as __lesson, lessonDigest as __digest, loadBoard as __load, saveBoard as __save };\n`,
  'utf8',
);
const { __lesson, __digest, __load, __save } = await import(copy.href);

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

const TITLE = '部署前先存 openapi 旧文档，再改接口';
let b = __load();
__lesson(
  b,
  {
    action: 'add',
    title: TITLE,
    body: '部署前先存 openapi 旧文档，再改接口；否则旧版接口对不上时无从回滚。',
    tags: ['部署', 'openapi'],
    evidence: 'superportal/src/api/openapi.json',
  },
  's',
  NOW,
);
__save(b);

// ① 同一个坑再 add 一次：不新增，repeated=1，证据补进 notes
b = __load();
const repeated = __lesson(
  b,
  { action: 'add', title: '部署前先存 openapi 旧文档，再改接口（第二次踩到）', body: '又踩了一次', evidence: 'commit abc1234' },
  's',
  NOW + 1000,
);
__save(b);
b = __load();
ok(b.lessons.length === 1, '同一个坑没有重复建条目');
ok(Number(b.lessons[0].repeated) === 1, `repeated=1（实际 ${b.lessons[0].repeated}）`);
ok(JSON.stringify(repeated).includes('repeated') || String(repeated.text || '').includes('第 2 次'), '返回话说清了是同一个坑');
ok((b.lessons[0].notes || []).some((note) => String(note.text || '').includes('abc1234')), '新证据补进了 notes');

// ② lesson list 才算读过：hits++ 且落盘
b = __load();
__lesson(b, { action: 'list', query: '部署前' }, 's', NOW + 2000);
__save(b);
b = __load();
ok(Number(b.lessons[0].hits) === 1, `读过一次 hits=1（实际 ${b.lessons[0].hits}）`);

// ③ 手动 promote：写出 SKILL.md，正文带上经验正文
b = __load();
const promoted = __lesson(b, { action: 'promote', id: b.lessons[0].id, name: 'lesson-openapi-backup' }, 's', NOW + 3000);
__save(b);
b = __load();
const skillPath = b.lessons[0] && b.lessons[0].promoted && b.lessons[0].promoted.path;
ok(Boolean(skillPath) && fs.existsSync(skillPath), 'promote 真的写出了 SKILL.md');
ok(Boolean(skillPath) && fs.readFileSync(skillPath, 'utf8').includes('部署前先存 openapi'), 'skill 正文带上了经验正文');

// ④ 注入摘要里能看到同坑次数
const digest = __digest(__load());
ok(/同坑2次/.test(digest), `注入摘要里能看到同坑次数（实际：${digest.replace(/\n/g, ' ').slice(0, 120)}）`);

fs.rmSync(box, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
