/**
 * f-362 单测：超级焦点——唯一、人指定优先、机器只补位、收尾后自动换人。
 *
 * 跑法：node test/super-focus.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-super-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-07T12:00:00+08:00').getTime();
const DAY = 86400000;
const board = {
  version: 1,
  seq: 10,
  items: [
    { id: 'f-1', title: '等人拍板的事', status: 'blocked', lane: '', kind: 'choice', stall: { owner: 'human', note: '等选择' }, createdAt: NOW - DAY, updatedAt: NOW - 60000, links: [], plan: [] },
    { id: 'f-2', title: '正在推进的事', status: 'doing', lane: '', stall: { owner: 'machine', note: '' }, createdAt: NOW - 2 * DAY, updatedAt: NOW - 3600000, links: [], plan: [] },
    { id: 'f-3', title: '机机的活', status: 'open', lane: 'auto', stall: { owner: 'machine', note: '' }, createdAt: NOW - 3 * DAY, updatedAt: NOW - 5 * 3600000, links: [], plan: [] },
    { id: 'f-4', title: '已收尾的', status: 'done', lane: '', createdAt: NOW - 3 * DAY, updatedAt: NOW - 2 * DAY, links: [], plan: [] },
  ],
  sched: { jobs: [], runs: {} },
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmpDir = path.join(process.cwd(), 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copy = path.join(tmpDir, `idx-super-${Date.now()}.mjs`);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { normalizeSuperFocus as __norm, setSuperFocus as __set, pickSuperFocus as __pick, loadBoard as __load, saveBoard as __save, digest as __digest, panelPayload as __payload };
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

// ① 没有超级焦点 → 机器自选「最需要人的注意力」的那条
// f-556：机器自选只在 open/doing 里挑 —— blocked 不会被派发，不能占着 ★（f-1 是 blocked 的「等人拍板」）
const b1 = m.__load();
const picked = m.__norm(b1, NOW);
ok(picked && picked.id === 'f-2', `机器自选命中能推的 f-2（实得 ${picked && picked.id}）`);
ok(picked.by === 'machine', '自选的来源标记为 machine');
ok(picked.id !== 'f-1', '有 open/doing 时不选 blocked 的 f-1（f-556）');
ok(!/只剩受阻/.test(picked.reason || ''), '不是回落，reason 不该提受阻', picked.reason);

// ② 人指定 → 机器不许换（哪怕 f-1 更急）
const b2 = m.__load();
const set = m.__set(b2, 'f-2', NOW);
ok(set.ok && b2.superFocus.id === 'f-2' && b2.superFocus.by === 'human', '人工指定 f-2 生效');
const after = m.__norm(b2, NOW);
ok(after.id === 'f-2', '人指定之后，机器再算也不会换成更急的 f-1');

// ③ 唯一：账本里只有一个 superFocus
ok(typeof b2.superFocus === 'object' && !Array.isArray(b2.superFocus), '超级焦点是单值，不是列表');

// ④ 人指定的那条收尾 → 机器自动补选一个
const b3 = m.__load();
m.__set(b3, 'f-2', NOW);
b3.items.find((item) => item.id === 'f-2').status = 'done';
const repick = m.__norm(b3, NOW);
ok(repick && repick.id !== 'f-2' && repick.by === 'machine', `人指定的那条收尾后机器补选（实得 ${repick && repick.id}）`);
ok(repick.id === 'f-3', '补选在能推的条目里挑（f-2 收尾后是 f-3，而不是 blocked 的 f-1）');

// ④b f-694（改 f-556 的旧口径）：一条 open/doing 都没有时，机器**不再**把 ★ 挂到 blocked 上。
// 实测 2026-11-08 04:58：★ 在 f-636↔f-229↔f-693 之间每 2~6 分钟跳一次，理由都是「只剩受阻条目」，
// 而 blocked 根本不会被派发 —— 这个 ★ 只是点亮面板。现在返回 null，让「没有可推进条目」成为可读事实。
{
  const b5 = m.__load();
  for (const item of b5.items) {
    if (item.status === 'open' || item.status === 'doing') item.status = 'done';
  }
  const fb = m.__norm(b5, NOW);
  ok(fb === null, `只剩 blocked 时机器自选返回 null（不落地到 blocked，f-694）（实得 ${fb && fb.id}）`);
  ok(b5.superFocus === null, '清空之后 board.superFocus 是 null，不残留旧指针');
}

// ④c f-556：机器自己选的条目变成 blocked 时要被自己纠偏；人选的 blocked 不动
{
  const b6 = m.__load();
  b6.superFocus = { id: 'f-1', by: 'machine', at: NOW, auto: true, reason: '机器自选' };
  const re = m.__norm(b6, NOW);
  ok(re && re.id !== 'f-1' && re.by === 'machine', `机器选的 blocked 会被换掉（实得 ${re && re.id}）`);
  const target = b6.items.find((i) => i.id === re.id);
  ok(target && (target.status === 'open' || target.status === 'doing'), '换到的必须是能推的条目');
}
{
  const b7 = m.__load();
  b7.superFocus = { id: 'f-1', by: 'human', at: NOW, auto: false, reason: '人工指定' };
  const kept = m.__norm(b7, NOW);
  ok(kept && kept.id === 'f-1', '人指定的受阻条目仍然保留（人选的机器不许换）');
}

// ④d f-559：聚光灯是给人的 —— 机器活不许抢 ★
{
  const b8 = m.__load();
  for (const item of b8.items) item.status = item.id === 'f-2' || item.id === 'f-3' ? 'open' : item.status;
  const picked8 = m.__norm(b8, NOW);
  ok(picked8 && picked8.id === 'f-2', `同时有人条目与机机条目时选人的（实得 ${picked8 && picked8.id}）`);
  ok(!/人的事都清空了/.test(picked8.reason || ''), '选人的时候不该出现「暂用机机条目」', picked8.reason);
}
{
  const b9 = m.__load();
  for (const item of b9.items) {
    if (item.id === 'f-2') item.status = 'done'; // 人的活清空
    if (item.id === 'f-3') item.status = 'open'; // 只剩机机的 open
  }
  const picked9 = m.__norm(b9, NOW);
  ok(picked9 && picked9.id === 'f-3', `人的事清空了才轮到机机条目（实得 ${picked9 && picked9.id}）`);
  ok(/人的事都清空了/.test(picked9.reason || ''), 'reason 写明「人的事都清空了，暂用机机条目」', picked9.reason);
}
{
  const b10 = m.__load();
  b10.items.find((i) => i.id === 'f-2').status = 'done';
  b10.items.find((i) => i.id === 'f-3').status = 'blocked'; // 人的 f-1 也 blocked（stall=human）
  const picked10 = m.__norm(b10, NOW);
  // f-694：全 blocked 时不再挑「机器推得动的那条」—— 一条能推的都没有就返回 null
  // （旧口径来自 f-556「那也比没有超焦好」，实测证明它换来的只是每 2~6 分钟跳一次）。
  ok(picked10 === null, `全 blocked 时机器自选返回 null（f-694）（实得 ${picked10 && picked10.id}）`);
}
{
  const b11 = m.__load();
  b11.items.find((i) => i.id === 'f-2').status = 'done';
  b11.items.find((i) => i.id === 'f-3').status = 'blocked';
  b11.items.find((i) => i.id === 'f-1').stall = { owner: 'human', note: '等凭据' };
  b11.items.find((i) => i.id === 'f-3').stall = { owner: 'human', note: '等授权' };
  const picked11 = m.__norm(b11, NOW);
  ok(picked11 === null, `全都在等人/等授权时机器自选返回 null（f-694）（实得 ${picked11 && picked11.id}）`);
}

// ④e f-575：机器选的条目变成「等人/等授权」时，也要被纠偏（与 pick 同口径）
{
  const b12 = m.__load();
  b12.superFocus = { id: 'f-2', by: 'machine', at: NOW, auto: true, reason: '机器自选' };
  b12.items.find((i) => i.id === 'f-2').stall = { owner: 'human', note: '等望月填凭据' };
  const re12 = m.__norm(b12, NOW);
  ok(re12 && re12.id !== 'f-2', `机器选的「等人」条目会被换掉（实得 ${re12 && re12.id}）`);
  ok(re12 && re12.by === 'machine', '换掉之后仍是机器自选');
}
// ④f 口径同源：keep 判据必须复用 machineCanAdvance（否则选与保又会分叉）
{
  const srcText = fs.readFileSync(src, 'utf8');
  ok(/function machineCanAdvance\(item\)/.test(srcText), 'machineCanAdvance 存在');
  ok(/const advanceable = tier\.filter\(machineCanAdvance\);/.test(srcText), 'pick 用它过滤');
  ok(/\(item\.status === 'open' \|\| item\.status === 'doing'\) && machineCanAdvance\(item\)/.test(srcText), 'keep 也用它（同一口径）');
}

// ⑤ 交还机器
const b4 = m.__load();
m.__set(b4, 'f-3', NOW);
const rel = m.__set(b4, '-', NOW);
ok(rel.ok && rel.released, '「-」= 交还机器');
ok(b4.superFocus.by === 'machine', '交还后来源回到 machine');

// ⑥ 不能把已收尾的设为超级焦点
const b5 = m.__load();
const bad = m.__set(b5, 'f-4', NOW);
ok(!bad.ok && /未收尾|done/.test(bad.error || ''), '已收尾条目不能当超级焦点');

// ⑦ 注入里排第一并带 ★
const b6 = m.__load();
m.__set(b6, 'f-3', NOW);
const text = m.__digest(b6);
const lines = String(text).split('\n').filter((line) => line.startsWith('- '));
ok(lines[0] && lines[0].includes('★'), '注入里第一条带 ★');
ok(lines[0] && lines[0].includes('f-3'), '注入里 ★ 的就是超级焦点本身');

// ⑧ 面板 payload：人指定 → 置顶 + 带 by；机机条目 → 走 superFocus.item 摘要
const b7 = m.__load();
m.__set(b7, 'f-2', NOW); // f-2 是人的 doing 条目
m.__save(b7);
const payload = m.__payload();
ok(payload.superFocus && payload.superFocus.id === 'f-2' && payload.superFocus.by === 'human', 'payload 带 superFocus 且 by=human');
ok(payload.open && payload.open[0] && payload.open[0].id === 'f-2', 'payload.open 第一条就是超级焦点');
ok(payload.open.filter((item) => item.id === 'f-2').length === 1, '超级焦点在列表里只出现一次');

// 机机条目当超级焦点：它不在 open 里，必须靠 superFocus.item 提供摘要
const b8 = m.__load();
m.__set(b8, 'f-3', NOW);
m.__save(b8);
const payload8 = m.__payload();
ok(payload8.superFocus && payload8.superFocus.id === 'f-3', '机机条目也能当超级焦点');
ok(payload8.superFocus.item && payload8.superFocus.item.title, '机机超级焦点带 item 摘要（前端横幅靠它渲染）');
ok(!payload8.open.some((item) => item.id === 'f-3'), '机机条目不会混进人的 open 列表');

fs.rmSync(copy, { force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);

/* f-646：机器自选不许 A→B→A 乒乓 —— 10 分钟内不把「刚被换下的那条」重新挑回来。
   实测 2026-11-08 01:31-01:36：f-229→f-645→f-644→f-229，五分钟连换三次。 */
{
  const now = Date.now();
  const b = {
    items: [
      { id: 'f-A', title: 'A', status: 'open', lane: 'human', updatedAt: now - 1000, priority: 'P0' },
      { id: 'f-B', title: 'B', status: 'open', lane: 'human', updatedAt: now - 2000 },
    ],
    actions: [{ at: now - 60 * 1000, actor: 'scheduler', type: 'super-focus-normalized', from: 'f-A', to: 'f-B' }],
    sched: {},
  };
  const picked = m.__pick(b, now);
  ok(picked && picked.id === 'f-B', '刚被换下的 f-A 在 10 分钟内不会被重新挑回（选中 f-B）', picked && picked.id);

  const b2 = JSON.parse(JSON.stringify(b));
  b2.actions[0].at = now - 11 * 60 * 1000; // 超出窗口 → 允许回头
  const picked2 = m.__pick(b2, now);
  ok(picked2 && picked2.id === 'f-A', '超过 10 分钟窗口后允许回头（f-A 的分更高）', picked2 && picked2.id);
}
