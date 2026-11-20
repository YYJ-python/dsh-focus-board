/**
 * f-990 单测：账本读盘缓存 + 瘦身（不改行为，只改代价）。
 *
 * 判据：
 *  ① 进程内缓存命中：连读两次，第二次不重新解析（用「外部改盘后必须看到新值」反证缓存键有效）；
 *  ② 外部写盘（另一个写者 / 测试）后，下一次 loadBoard 读到新内容（mtimeNs 键失效）；
 *  ③ saveBoard 之后，下一次 loadBoard 读到的是刚写的（写后更新缓存，不读旧盘）；
 *  ④ 保存时退役板块的顶层键被清掉（directions / tools / dirBrief …）；
 *  ⑤ sched 只留三样旁路（sessionLabels / machineSessions / labelTombstones）；
 *  ⑥ 动作日志裁到上限。
 *
 * 跑法：node test/load-cache.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cache-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
const file = path.join(home, 'focus-board', 'board.json');

const seed = {
  version: 1,
  seq: 5,
  items: [{ id: 'f-1', title: '原始标题', status: 'open', createdAt: 1, updatedAt: 1, notes: [], plan: [], links: [] }],
  directions: [{ id: 'd-1', title: '退役板块' }],
  dirBrief: { any: true },
  tools: [{ name: 'old-tool' }],
  sched: { jobs: [], runs: { 'f-1': { boom: true } }, sessionLabels: { s1: '会话一' }, labelTombstones: [] },
  actions: Array.from({ length: 2600 }, (_, i) => ({ at: i, actor: 'scheduler', type: `evt-${i}` })),
  lessons: [],
};
fs.writeFileSync(file, JSON.stringify(seed), 'utf8');

const src = new URL('../index.js', import.meta.url);
const box = new URL('./.tmp-cache/', import.meta.url);
fs.mkdirSync(box, { recursive: true });
const copy = new URL(`./index-${Date.now()}.mjs`, box);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { loadBoard as __load, saveBoard as __save };\n`, 'utf8');
const { __load, __save } = await import(copy.href);

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

// ①/② 外部改盘：先读一次（填缓存），再改盘，再读 → 必须是新值
const first = __load();
ok(first.items[0].title === '原始标题', '① 首次读取拿到盘上内容');
const changed = { ...seed, items: [{ ...seed.items[0], title: '外部改过的标题' }] };
fs.writeFileSync(file, JSON.stringify(changed), 'utf8');
const second = __load();
ok(second.items[0].title === '外部改过的标题', '② 外部写盘后缓存失效（读到新值）', second.items[0].title);

// ③ 写后读：saveBoard 之后内存里立刻能读到刚写的
second.items[0].title = '我自己改的标题';
__save(second);
const third = __load();
ok(third.items[0].title === '我自己改的标题', '③ saveBoard 之后读到的是刚写的（不是旧盘）');

// ④/⑤/⑥ 瘦身
const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
ok(!('directions' in onDisk) && !('tools' in onDisk) && !('dirBrief' in onDisk), '④ 退役板块的顶层键被清掉');
ok(
  JSON.stringify(Object.keys(onDisk.sched).sort()) === JSON.stringify(['labelTombstones', 'sessionLabels']),
  '⑤ sched 只留旁路键',
  JSON.stringify(Object.keys(onDisk.sched)),
);
ok(onDisk.sched.sessionLabels.s1 === '会话一', '⑤ 会话改名被保住');
ok(onDisk.actions.length === 2000, `⑥ 动作日志裁到 2000（实际 ${onDisk.actions.length}）`);

// 体积：不该比种子的紧凑 JSON 大太多（写过一次后应明显更小）
const bytes = fs.statSync(file).size;
ok(bytes < 200 * 1024, `瘦身后体积合理（${Math.round(bytes / 1024)}KB）`);

fs.rmSync(box, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
