/**
 * f-488 单测：经验库满 300 时淘汰谁。
 * 判据：retired 先走 → hits+injected×2 升序 → 更老先走；淘汰必须留痕 lesson-evicted；
 *       高价值（被引用过的）经验不能被新进的噪声挤掉。
 * 全部在临时 DSH_HOME 里跑，不碰真账本。
 *
 * 跑法：node test/lesson-evict.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-lesson-evict-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-07T17:00:00+08:00').getTime();
const MAX = 300;

function mkLesson(i, extra = {}) {
  return {
    id: `l-${i}`,
    title: `经验 ${i}`,
    body: `正文 ${i}：为什么、怎么做、证据。`,
    tags: ['test'],
    status: 'active',
    source: 'human',
    createdAt: NOW - (MAX - i) * 60000,
    updatedAt: NOW - (MAX - i) * 60000,
    hits: 0,
    injected: 0,
    repeated: 0,
    ...extra,
  };
}

const board = {
  version: 1,
  seq: 10,
  lessonSeq: MAX,
  items: [],
  lessons: Array.from({ length: MAX }, (_, idx) => {
    const i = idx + 1;
    // 三条高价值（被注入/被查过）、一条 retired
    if (i === 1) return mkLesson(i, { hits: 7, injected: 4 });
    if (i === 2) return mkLesson(i, { injected: 9 });
    if (i === 3) return mkLesson(i, { hits: 3 });
    if (i === 4) return mkLesson(i, { status: 'retired' });
    return mkLesson(i);
  }),
  directions: [],
  sched: { jobs: [], runs: {} },
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 1), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'secrets.json'), '{}', 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-lesson-evict-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { lessonAction as __lesson, loadBoard as __load, saveBoard as __save, trimLessons as __trim, lessonValueScore as __score };
`,
  'utf8',
);
const { __lesson, __load, __save, __trim, __score } = await import(copy.href);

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

// ① 纯函数：305 条 → 淘汰 5 条，retired 必走，高价值必留
{
  const list = Array.from({ length: 305 }, (_, idx) => {
    const i = idx + 1;
    if (i === 1) return mkLesson(i, { hits: 7, injected: 4 });
    if (i === 2) return mkLesson(i, { status: 'retired' });
    return mkLesson(i);
  });
  const { kept, evicted } = __trim(list, MAX);
  const keptIds = kept.map((row) => row.id);
  const evictedIds = evicted.map((row) => row.id);
  ok(kept.length === MAX, '保留 300 条');
  ok(evicted.length === 5, '淘汰 5 条');
  ok(evictedIds.includes('l-2'), 'retired 的最先被淘汰');
  ok(keptIds.includes('l-1'), '有 hits 的高价值经验被保住');
  ok(!evictedIds.includes('l-1'), '高价值经验没被淘汰');
  ok(keptIds.indexOf('l-1') < keptIds.indexOf('l-300'), '保持原始顺序（没被洗牌）');
}

// ② 真链路：库满时 add 一条 → 恒 300 条、淘汰留痕、高价值存活
{
  const fresh = __load();
  const result = __lesson(fresh, { action: 'add', title: '新进的经验：一次性噪声', body: '说明', tags: ['test'] }, 'sess', NOW);
  __save(fresh);
  const after = __load();
  ok(result.ok === true, 'add 成功');
  ok(after.lessons.length === MAX, '库仍是 300 条');
  ok(after.lessons.some((row) => row.id === 'l-1'), '高价值 l-1（hits 7）还在');
  ok(after.lessons.some((row) => row.id === 'l-2'), '高价值 l-2（injected 9）还在');
  ok(!after.lessons.some((row) => row.id === 'l-4'), 'retired 的 l-4 被淘汰');
  const logged = (after.actions || []).filter((row) => row.type === 'lesson-evicted').pop();
  ok(Boolean(logged), 'actions 里有 lesson-evicted 留痕');
  ok(logged && Array.isArray(logged.evicted) && logged.evicted.length === 1, '留痕里写了淘汰了哪条');
  ok(logged && logged.evicted[0] && logged.evicted[0].id === 'l-4', '留痕写明被淘汰的是 l-4');
  ok(/按价值淘汰/.test(String(logged && logged.why)), '留痕写了为什么淘汰它');
  // f-570：刚写进去的那条不许被自己淘汰（实测事故：l-640 写入即被按「价值分 0」挤掉）
  ok(result.ok === true && result.id && after.lessons.some((row) => row.id === result.id), '新写入的那条还在库里（不受「价值分 0」误伤）');
}

// ③ f-570：淘汰优先挑噪声 —— 自检链式条目先走，别动「从未引用但正经」的经验
{
  const list = Array.from({ length: MAX + 2 }, (_, idx) => {
    const i = idx + 1;
    // l-1 是自检噪声（历史最多的那一类），l-2 是正经但对齐度低的新经验
    if (i === 1) return mkLesson(i, { title: '自检：自检：f-99「某条已收尾」已收尾，但 plan 还有 todo' });
    // 正经经验取「最近写的」：桶内再按 at 排，老的才先走 —— 这里要验的是「噪声优先」，不是「新的优先」
    if (i === 2) return mkLesson(i, { title: '正经经验：先读实现再断言机制缺失', createdAt: NOW, updatedAt: NOW });
    return mkLesson(i, { title: `经验 ${i}` });
  });
  const { kept, evicted } = __trim(list, MAX);
  ok(evicted.length === 2, '超 2 条 → 淘汰 2 条', `实际 ${evicted.length}`);
  ok(evicted.some((row) => row.id === 'l-1'), '自检链式噪声先被淘汰', evicted.map((r) => r.id).join(','));
  ok(kept.some((row) => row.id === 'l-2'), '正经经验被保住', evicted.map((r) => r.id).join(','));
}

// ④ f-570：protectId 指向的那条永不被淘汰（即使它是全库分数最低的）
{
  const list = Array.from({ length: MAX + 3 }, (_, idx) => mkLesson(idx + 1));
  const { kept, evicted } = __trim(list, MAX, { protectId: `l-${MAX + 3}` });
  ok(kept.some((row) => row.id === `l-${MAX + 3}`), 'protectId 指定的条目被保住');
  ok(evicted.length === 3 && !evicted.some((row) => row.id === `l-${MAX + 3}`), '淘汰名单里没有它');
}

// ③ 没满时不淘汰、不留痕
{
  const small = { version: 1, seq: 1, lessonSeq: 2, items: [], lessons: [mkLesson(1), mkLesson(2)], directions: [], sched: { jobs: [], runs: {} }, actions: [] };
  const result = __lesson(small, { action: 'add', title: '三条以内随便加', body: '说明' }, 'sess', NOW);
  ok(result.ok === true, '未满时可以加');
  ok(small.lessons.length === 3, '未满时不淘汰');
  ok(!(small.actions || []).some((row) => row.type === 'lesson-evicted'), '未满时不写淘汰留痕');
}

// ④ 打分口径：retired 恒最低；injected 权重是 hits 的 2 倍
{
  ok(__score({ status: 'retired', hits: 99, injected: 99 }) === -1, 'retired 打分恒为 -1（最先淘汰）');
  ok(__score({ status: 'active', hits: 10, injected: 0 }) === 10, 'hits 计 1 分');
  ok(__score({ status: 'active', hits: 0, injected: 10 }) === 20, 'injected 计 2 分');
}

console.log(`\n${pass} passed`);
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
