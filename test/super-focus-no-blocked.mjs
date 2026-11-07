/**
 * f-694 单测：机器自选的 ★ 不许落到 blocked 条目上（抖动永动机的根）。
 *
 * 实证（2026-11-08 04:58，d-2 巡检）：`super-focus-normalized` 每 2~6 分钟一次
 * —— 04:26 f-636→f-229、04:40 f-229→f-693、04:45 f-693→f-636、04:50 f-636→f-229，
 * 理由全是「已不在未收尾清单，机器补选（没有能推的了，只剩受阻条目）」。
 * 链条：pick 回落到 blocked → 下一轮 keep 判它「不是 open|doing」→ 再 pick → 再换。
 * 而 blocked 条目不会被派发（schedTick 的状态白名单只放 open/doing），这个 ★ 只是点亮面板。
 *
 * 判据：
 *   ① 只剩 blocked → 机器自选返回 null（★ 为空，是一条可读事实），且 board.superFocus 被清掉；
 *   ② 有 open/doing → 照旧选它（不是「从此不选」）；
 *   ③ 连续 3 次收敛不再产生 super-focus-normalized（抖动止住），只留一条 super-focus-empty；
 *   ④ 结构守卫：机器路径（normalizeSuperFocus）必须传 allowBlockedFallback:false ——
 *      以后谁改回默认值，这条会红，而不是等到面板又跳。
 *
 * 跑法：node test/super-focus-no-blocked.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-noblocked-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-08T05:00:00+08:00').getTime();
const item = (id, status, lane, stall) => ({
  id,
  title: id,
  status,
  lane: lane || '',
  stall: stall || { owner: 'machine', note: '' },
  createdAt: NOW - 86400000,
  updatedAt: NOW - 60000,
  links: [],
  plan: [],
});

const writeBoard = (b) =>
  fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(b, null, 2), 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmpDir = path.join(process.cwd(), 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copy = path.join(tmpDir, `idx-noblocked-${Date.now()}.mjs`);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export {
  normalizeSuperFocus as __norm,
  pickSuperFocus as __pick,
  effectiveSuperFocus as __effective,
  loadBoard as __load,
  saveBoard as __save,
};
`,
);
const m = await import(pathToFileURL(copy).href);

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

// ① 只剩 blocked → null
{
  const b = {
    version: 1,
    seq: 1,
    items: [item('f-636', 'blocked'), item('f-229', 'blocked', '', { owner: 'human', note: '等人' })],
    sched: {},
    actions: [],
  };
  writeBoard(b);
  const board = m.__load();
  const picked = m.__norm(board, NOW);
  ok(picked === null, '① 只剩 blocked → 机器自选返回 null', String(picked && picked.id));
  ok(board.superFocus === null, '① board.superFocus 被清成 null（不是挂着某个 blocked）', JSON.stringify(board.superFocus));
}

// ② 有 open/doing → 照旧选
{
  const b = {
    version: 1,
    seq: 1,
    items: [item('f-blocked', 'blocked'), item('f-open', 'open'), item('f-doing', 'doing')],
    sched: {},
    actions: [],
  };
  writeBoard(b);
  const board = m.__load();
  const picked = m.__norm(board, NOW);
  ok(picked && (picked.id === 'f-open' || picked.id === 'f-doing'), '② 有能推的条目时照旧选它', String(picked && picked.id));
  ok(picked.by === 'machine', '② 仍是机器自选');
  ok(!/只剩受阻/.test(picked.reason || ''), '② reason 不再有「只剩受阻」这句假话', picked.reason);
}

// ③ 抖动止住：★ 原本挂在 blocked 上 → 第一次收敛清空并留痕，之后再算不重复写
{
  const b = {
    version: 1,
    seq: 1,
    items: [item('f-636', 'blocked'), item('f-693', 'blocked')],
    sched: {},
    actions: [],
    superFocus: { id: 'f-636', by: 'machine', at: NOW - 120000, auto: true, reason: '机器补选（没有能推的了，只剩受阻条目）' },
  };
  writeBoard(b);
  const board = m.__load();
  const s1 = m.__effective(board, NOW);
  ok(s1 === null && board.superFocus === null, '③ 第一次收敛：★ 清空', JSON.stringify(s1));
  const empties = board.actions.filter((a) => a.type === 'super-focus-empty');
  ok(empties.length === 1, '③ 留一条 super-focus-empty 说明为什么没有 ★', `条数=${empties.length}`);
  ok(/没有可推进条目/.test(String((empties[0] || {}).reason || '')), '③ 理由写明「没有可推进条目」', (empties[0] || {}).reason);

  m.__save(board);
  const board2 = m.__load();
  m.__effective(board2, NOW + 120000);
  m.__effective(board2, NOW + 240000);
  const normalized = board2.actions.filter((a) => a.type === 'super-focus-normalized');
  ok(normalized.length === 0, '③ 后续两次收敛不再产生 super-focus-normalized（抖动止住）', `条数=${normalized.length}`);
  ok(board2.actions.filter((a) => a.type === 'super-focus-empty').length === 1, '③ 也不会重复刷 empty 事件', String(board2.actions.filter((a) => a.type === 'super-focus-empty').length));
}

// ③b 池子来回变（f-636 blocked ↔ f-693 blocked）也不该再换 ★
{
  const mk = (blockedId) => ({
    version: 1,
    seq: 1,
    items: [item('f-636', 'blocked'), item('f-693', 'blocked')],
    sched: {},
    actions: [],
    superFocus: { id: blockedId, by: 'machine', at: NOW - 60000, auto: true, reason: '机器补选' },
  });
  writeBoard(mk('f-636'));
  const b1 = m.__load();
  m.__effective(b1, NOW);
  writeBoard(mk('f-693'));
  const b2 = m.__load();
  m.__effective(b2, NOW + 60000);
  const swaps = [...b1.actions, ...b2.actions].filter((a) => a.type === 'super-focus-normalized');
  ok(swaps.length === 0, '③b 在两个 blocked 之间来回也不产生 normalized 事件', `条数=${swaps.length}`);
}

// ④ 结构守卫：机器路径必须显式关掉 blocked 回落
{
  const srcText = fs.readFileSync(src, 'utf8');
  ok(
    /pickSuperFocus\(board, now, \{ allowBlockedFallback: false \}\)/.test(srcText),
    '④ normalizeSuperFocus 调用 pickSuperFocus 时传了 allowBlockedFallback:false',
  );
  ok(/const allowBlockedFallback = options\.allowBlockedFallback !== false;/.test(srcText), '④ 默认值仍是 true（人的路径保留回落）');
  const b = { version: 1, seq: 1, items: [item('f-1', 'blocked')], sched: {}, actions: [] };
  const fallback = m.__pick(b, NOW, { allowBlockedFallback: true });
  ok(fallback && fallback.id === 'f-1', '④ 显式允许时仍可回落到 blocked（人路径/兼容）', String(fallback && fallback.id));
  const noFallback = m.__pick(b, NOW, { allowBlockedFallback: false });
  ok(noFallback === null, '④ 关掉回落 → null', String(noFallback && noFallback.id));
}

fs.rmSync(copy, { force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
