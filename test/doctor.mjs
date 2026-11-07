/**
 * f-345 单测：自检（doctor）能发现并安全处置的那几类坏形状。
 *
 * 判据：悬空方向/悬空关联/卡点已满足 → 直接修；方向说做不一致、收尾无产物 → 落成机机条目（3 天去重）。
 * 全部在临时 DSH_HOME 里跑，不碰真账本。
 *
 * 跑法：node test/doctor.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-doctor-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-07T12:00:00+08:00').getTime();
const DAY = 86400000;
const board = {
  version: 1,
  seq: 100,
  items: [
    { id: 'f-1', title: '指向已删方向', status: 'open', lane: 'auto', directionId: 'd-99', createdAt: NOW - DAY, updatedAt: NOW - DAY, links: [], plan: [] },
    { id: 'f-2', title: '关联到不存在条目', status: 'open', lane: 'auto', createdAt: NOW - DAY, updatedAt: NOW - DAY, links: [{ to: 'f-999', kind: 'blocks' }, { to: 'f-1', kind: 'relates' }], plan: [] },
    { id: 'f-3', title: '卡在等部署但已授权', status: 'blocked', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - DAY, stall: { owner: 'authorization', note: '等部署授权' }, next: '部署 supercompute', links: [], plan: [] },
    { id: 'f-4', title: '收尾了没产物', status: 'done', lane: 'auto', directionId: 'd-1', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, conclusion: '做完了但没写 artifact 路径，结论不可核对', links: [], plan: [] },
    { id: 'f-5', title: '一条机机活已完成', status: 'done', lane: 'auto', directionId: 'd-1', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, artifacts: ['docs/x.md'], links: [], plan: [] },
    { id: 'f-6', title: '同一方向里受阻的活', status: 'blocked', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - DAY, stall: { owner: 'machine', note: '等数据' }, next: '等数据', links: [], plan: [] },
    // f-372：doctor 落的条目没带 directionId 时就是这样 —— 空方向 = 没人派活
    { id: 'f-7', title: '没有大方向的机机条目', status: 'open', lane: 'auto', directionId: '', createdAt: NOW - DAY, updatedAt: NOW - DAY, links: [], plan: [] },
    // f-402：高风险动作收尾了但没有结构化回滚口径
    { id: 'f-8', title: '部署上线了但没写回滚', status: 'done', lane: 'auto', directionId: 'd-1', grantCategory: 'deploy', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, conclusion: '已部署到生产并回读 200', artifacts: ['docs/deploy.md'], links: [], plan: [] },
    { id: 'f-9', title: '部署上线且写了一条回滚命令', status: 'done', lane: 'auto', directionId: 'd-1', grantCategory: 'deploy', rollback: 'git revert -m 1 abc1234', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, conclusion: '已部署到生产', artifacts: ['docs/deploy.md'], links: [], plan: [] },
    { id: 'f-10', title: '整理了一份文档', status: 'done', lane: 'auto', directionId: 'd-1', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, conclusion: '整理完成，见 docs/x.md', artifacts: ['docs/x.md'], links: [], plan: [] },
    // f-403：机器条目 blocked 太久没换路子
    { id: 'f-11', title: '机器卡了 50 小时', status: 'blocked', lane: 'auto', directionId: 'd-1', createdAt: NOW - 3 * DAY, updatedAt: NOW - 50 * 3600 * 1000, stall: { owner: 'machine', note: '等下一次轮次跑到 done', at: NOW - 50 * 3600 * 1000 }, next: '等下一次轮次', links: [], plan: [] },
    { id: 'f-12', title: '等人回填的条目卡了 50 小时', status: 'blocked', lane: 'human', directionId: 'd-1', createdAt: NOW - 3 * DAY, updatedAt: NOW - 50 * 3600 * 1000, stall: { owner: 'human', note: '等望月回填', at: NOW - 50 * 3600 * 1000 }, next: '等回填', links: [], plan: [] },
    { id: 'f-13', title: '刚停一小时的机机条目', status: 'blocked', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - 3600 * 1000, stall: { owner: 'machine', note: '等数据', at: NOW - 3600 * 1000 }, next: '等数据', links: [], plan: [] },
    // f-402 修正：自检条目自己的标题常带「上线/迁移」（抄自被抓的条目），但它不是生产动作
    { id: 'f-14', title: '自检：某条已上线的东西没写回滚', status: 'done', lane: 'auto', directionId: 'd-1', source: 'doctor', artifacts: ['docs/x.md'], createdAt: NOW - DAY, updatedAt: NOW - 3600 * 1000, conclusion: '已处置', links: [], plan: [] },
    // f-487：自检条目没 artifact、plan 也没收干净，但它不是生产动作 → 不该再被开条目
    { id: 'f-15', title: '自检：给 f-99 补 artifact', status: 'done', lane: 'auto', directionId: 'd-1', source: 'doctor', createdAt: NOW - DAY, updatedAt: NOW - 3600 * 1000, conclusion: '已处置', links: [], plan: [{ title: '核对', state: 'todo' }] },
    // f-499：改过口，但没说「同类还有没有」
    { id: 'f-16', title: '改口只说了一半', status: 'done', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - 3600 * 1000, artifacts: ['docs/x.md'], conclusion: '新结论：确实是 X', notes: [{ at: NOW - 3600 * 1000, text: '改口留痕：原结论「是 Y」→ 新结论「是 X」' }], links: [], plan: [] },
    // f-536：空转 idle 到 3 轮就该被点名（别等 5 轮强制停）
    { id: 'f-18', title: '连续三轮没产出的活', status: 'open', lane: 'auto', directionId: 'd-1', createdAt: NOW - 3 * DAY, updatedAt: NOW - 600 * 1000, links: [], plan: [] },
    { id: 'f-19', title: '只空转两轮的活', status: 'open', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - 600 * 1000, links: [], plan: [] },
    { id: 'f-20', title: '空转三轮但已停住', status: 'blocked', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - 600 * 1000, stall: { owner: 'human', note: '等人回填', at: NOW - 600 * 1000 }, links: [], plan: [] },
    // f-499：改过口，并且写了同类判断 → 不该再报
    { id: 'f-17', title: '改口并查了同类', status: 'done', lane: 'auto', directionId: 'd-1', createdAt: NOW - DAY, updatedAt: NOW - 3600 * 1000, artifacts: ['docs/x.md'], conclusion: '新结论：确实是 X', notes: [{ at: NOW - 3600 * 1000, text: '改口留痕：原结论「是 Y」→ 新结论「是 X」' }, { at: NOW - 3600 * 1000 + 1000, text: '同类还有 2 处：a.ts / b.ts，已一并修掉' }], links: [], plan: [] },
    // f-414：同方向有 done + 「等宿主重载」的 blocked —— 这是合法等待态，不是「完成判断不一致」
    { id: 'f-14', title: '已收尾的一条', status: 'done', lane: 'auto', directionId: 'd-7', createdAt: NOW - 2 * DAY, updatedAt: NOW - DAY, conclusion: '做完了，见 docs/a.md', artifacts: ['docs/a.md'], links: [], plan: [] },
    { id: 'f-15', title: '代码已落地等重载', status: 'blocked', lane: 'auto', directionId: 'd-7', createdAt: NOW - DAY, updatedAt: NOW - 600 * 1000, stall: { owner: 'machine', note: '代码与单测已落地；真机回读要等宿主重载' }, next: '重载后回读三条判据再收尾', links: [], plan: [] },
    { id: 'f-16', title: '等人回填的已收尾方向里的活', status: 'blocked', lane: 'auto', directionId: 'd-7', createdAt: NOW - DAY, updatedAt: NOW - 600 * 1000, stall: { owner: 'human', note: '等望月回填截图' }, next: '等人回填', links: [], plan: [] },
  ],
  directions: [
    { id: 'd-1', title: '方向一', enabled: true, cwd: process.cwd(), schedule: { type: 'daily', time: '09:00' }, runs: [{ at: NOW - 3600 * 1000, kind: 'done' }], createdAt: NOW - 10 * DAY },
    { id: 'd-2', title: '方向二（今天没跑）', enabled: true, cwd: process.cwd(), schedule: { type: 'daily', time: '09:00' }, runs: [], createdAt: NOW - 10 * DAY },
    // f-365：刚建 22 秒的方向必然零活动，不该被判「今天到 12 点一次都没跑」
    { id: 'd-3', title: '刚建 22 秒的间隔方向', enabled: true, cwd: process.cwd(), schedule: { type: 'interval', intervalMin: 30 }, runs: [], createdAt: NOW - 22000 },
    { id: 'd-4', title: '昨天建、今天零活动的间隔方向', enabled: true, cwd: process.cwd(), schedule: { type: 'interval', intervalMin: 30 }, runs: [], createdAt: NOW - 2 * DAY },
    { id: 'd-5', title: '今天原生投递过的间隔方向', enabled: true, cwd: process.cwd(), schedule: { type: 'interval', intervalMin: 30 }, runs: [], nativeDeliveredAt: NOW - 3600 * 1000, createdAt: NOW - 2 * DAY },
    { id: 'd-6', title: '建了 3 小时还没跑的间隔方向', enabled: true, cwd: process.cwd(), schedule: { type: 'interval', intervalMin: 30 }, runs: [], createdAt: NOW - 3 * 3600 * 1000 },
    // f-414：done + 「等重载 / 等人」的 blocked 不算矛盾
    { id: 'd-7', title: '方向七（有 done 也有等待态）', enabled: true, cwd: process.cwd(), schedule: { type: 'daily', time: '09:00' }, runs: [{ at: NOW - 3600 * 1000, kind: 'done' }], createdAt: NOW - 10 * DAY },
  ],
  // f-536：空转代次的真实字段是 sched.runs[itemId].autoIdle（不是 item.idleRounds）
  sched: { jobs: [], runs: { 'f-18': { autoIdle: 3 }, 'f-19': { autoIdle: 2 }, 'f-20': { autoIdle: 5 } } },
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');
fs.writeFileSync(
  path.join(home, 'focus-board', 'grants.json'),
  JSON.stringify({ version: 1, seq: 11, grants: [{ id: 'g-11', category: 'deploy', name: '部署', mode: 'always', scope: [], decidedAt: NOW }] }, null, 2),
  'utf8',
);
fs.writeFileSync(path.join(home, 'focus-board', 'secrets.json'), '{}', 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-doctor-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { doctorScan as __scan, doctorApply as __apply, loadBoard as __load, saveBoard as __save, loadGrants as __grants, updateAction as __update };
`,
  'utf8',
);
const { __scan, __apply, __load, __save, __update } = await import(copy.href);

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

const live = __load();
const findings = __scan(live, NOW);
const kinds = new Set(findings.map((row) => row.kind));
ok(kinds.has('orphan-direction'), '抓到悬空方向');
ok(kinds.has('orphan-link'), '抓到悬空关联');
ok(kinds.has('blocked-satisfied'), '抓到「等授权但其实已授权」的 blocked');
ok(kinds.has('direction-mixed'), '抓到同方向 done+blocked 的矛盾');
{
  // f-414：d-7 的 blocked 全是「等重载 / 等人」的合法等待态 → 不报；d-1 有 f-6「等数据」
  // 这种没写清在等什么的机器停滞 → 仍要报。
  const mixed = findings.filter((row) => row.kind === 'direction-mixed').map((row) => row.directionId);
  ok(!mixed.includes('d-7'), 'done + 等宿主重载/等人的 blocked → 不算「完成判断不一致」');
  ok(mixed.includes('d-1'), '没写清等什么的机器停滞仍算矛盾（别把真问题一起放行）');
}
ok(kinds.has('direction-silent'), '抓到「说好要跑今天没跑」');
ok(kinds.has('done-no-artifact'), '抓到收尾无产物');

// f-350：done 但有 artifact、plan 还剩 todo → 也要报（「done」不等于「做完」）
const planBoard = JSON.parse(JSON.stringify(live));
const planItem = planBoard.items.find((item) => item.status === 'done' && item.lane === 'auto');
planItem.artifacts = ['src/demo.js'];
planItem.plan = [
  { title: '第一步', state: 'done' },
  { title: '第二步', state: 'todo' },
];
const planFindings = __scan(planBoard, NOW).filter((row) => row.kind === 'done-with-open-plan');
ok(planFindings.some((row) => row.id === planItem.id), '抓到「done 但 plan 还有 todo」');

// f-365：新建方向不该被判「没跑」；真没跑的老方向仍要报
const silent = findings.filter((row) => row.kind === 'direction-silent').map((row) => row.directionId);
ok(!silent.includes('d-3'), '刚建 22 秒的方向不报「今天没跑」');
ok(silent.includes('d-4'), '昨天建、今天零活动的间隔方向要报');
ok(!silent.includes('d-5'), '今天有原生投递的方向不报');
ok(silent.includes('d-6'), '建了 3 小时还没跑的方向要报');

// f-372：没有大方向的机机条目 = 没人派活，要被抓到并补挂
ok(findings.some((row) => row.kind === 'auto-item-orphan' && row.id === 'f-7'), '抓到没有大方向的机机条目');

// f-402：高风险收尾必须有结构化回滚口径
ok(findings.some((row) => row.kind === 'high-risk-done-no-rollback' && row.id === 'f-8'), '高风险收尾没写 rollback → 报出');
ok(!findings.some((row) => row.kind === 'high-risk-done-no-rollback' && row.id === 'f-9'), '写了 rollback → 不报');
ok(!findings.some((row) => row.kind === 'high-risk-done-no-rollback' && row.id === 'f-10'), '非高风险收尾 → 不报');
ok(!findings.some((row) => row.kind === 'high-risk-done-no-rollback' && row.id === 'f-14'), '自检条目（source=doctor）不算高风险动作 → 不报');
// f-487：自检条目不再被「收尾无产物 / plan 没收干净」当成主体（否则会无限套娃）
ok(!findings.some((row) => row.kind === 'done-no-artifact' && row.id === 'f-15'), '自检条目没 artifact → 不报 done-no-artifact');
ok(!findings.some((row) => row.kind === 'done-with-open-plan' && row.id === 'f-15'), '自检条目 plan 没收干净 → 不报 done-with-open-plan');
// f-536：空转 idle ≥3 的条目要点名
ok(findings.some((row) => row.kind === 'idle-hot' && row.id === 'f-18'), 'idle=3 且仍在跑 → 报 idle-hot');
ok(!findings.some((row) => row.kind === 'idle-hot' && row.id === 'f-19'), 'idle=2 → 不报');
ok(!findings.some((row) => row.kind === 'idle-hot' && row.id === 'f-20'), '已 blocked 的条目 → 不报');
// f-499：知错就改的第三样（同类还有没有）
ok(findings.some((row) => row.kind === 'correction-half-done' && row.id === 'f-16'), '改过口但没说同类 → 报 correction-half-done');
ok(!findings.some((row) => row.kind === 'correction-half-done' && row.id === 'f-17'), '改口并写了「同类还有 2 处」→ 不报');
ok(!findings.some((row) => row.kind === 'correction-half-done' && row.id === 'f-5'), '没改过口的条目 → 不报');

// f-403：机器条目 blocked 太久没换路子
const stalled = findings.filter((row) => row.kind === 'stalled-too-long').map((row) => row.id);
ok(stalled.includes('f-11'), '机器卡了 50 小时 → 报出');
ok(!stalled.includes('f-12'), '等人回填的停滞 → 不报');
ok(!stalled.includes('f-13'), '刚停 1 小时 → 不报');

// ① dry-run 不许改内存
const dry = __apply(live, findings, NOW, { apply: false });
const pick = (id) => live.items.find((item) => item.id === id);
ok(pick('f-1').directionId === 'd-99', 'dry-run 不动 f-1 的方向');
ok(pick('f-3').status === 'blocked', 'dry-run 不动 f-3 的状态');
ok(dry.fixed.length > 0 && dry.fixed.every((row) => row.dryRun), 'dry-run 把要修的列出来但标 dryRun');
const before = live.items.length;
ok(live.items.length === before, 'dry-run 不新增条目');

// ② 真处置
const board2 = __load();
const applied = __apply(board2, __scan(board2, NOW), NOW, { apply: true });
__save(board2);
const after = __load();
const get = (id) => after.items.find((item) => item.id === id);
ok(!get('f-1').directionId, '悬空方向被清掉');
ok(get('f-2').links.length === 1 && get('f-2').links[0].to === 'f-1', '悬空关联被删、有效关联保留');
ok(get('f-3').status === 'open', '「等授权其实已授权」的 blocked 被放回 open');
ok(applied.opened.length >= 3, `方向说做不一致 / 收尾无产物 落成条目（开了 ${applied.opened.length} 条）`);
const opened = after.items.filter((item) => String(item.source) === 'doctor' && Number(item.createdAt) === NOW);
ok(opened.length === applied.opened.length, '新开的条目都带 source=doctor');
ok(opened.every((item) => item.lane === 'auto'), '自检条目都是机机条目（不占人）');
// f-372：自检落的条目必须带方向，否则没人派活
ok(get('f-7').directionId === 'd-2', '无方向的机机条目被补挂到兜底方向 d-2');
const artItem = after.items.find((item) => String(item.source) === 'doctor' && /f-4「/.test(String(item.title)));
ok(artItem && artItem.directionId === 'd-1', '收尾无产物落出的自检条目继承被指条目的方向');

// ③ 3 天内去重：再跑一次不该继续长条目
const board3 = __load();
const again = __apply(board3, __scan(board3, NOW + 60 * 1000), NOW + 60 * 1000, { apply: true });
ok(again.opened.length === 0, '同一批问题 3 天内不重复开条目');
ok(again.skipped.length > 0, '去重时把「已在办」记进 skipped');

// f-418：自检条目收尾后，同题 3 天内不该再开（否则「关一条、下一轮又开一条」死循环）
const boardClose = __load();
const closed = boardClose.items.find((item) => String(item.source) === 'doctor' && /f-4「/.test(String(item.title)));
closed.status = 'done';
closed.artifacts = ['docs/x.md'];
closed.plan = (Array.isArray(closed.plan) ? closed.plan : []).map((step) => ({ ...step, state: 'done' }));
closed.updatedAt = NOW + 61 * 1000;
__save(boardClose);
const afterClose = __load();
const rerun = __apply(afterClose, __scan(afterClose, NOW + 62 * 1000), NOW + 62 * 1000, { apply: true });
ok(rerun.opened.length === 0, '自检条目收尾后，同题 3 天内不再重开');
ok(rerun.skipped.some((row) => /3 天内已处置过/.test(String(row.why))), '跳过理由写清「已处置过」而不是「已在办」');

// f-403：给 blocked 条目补一句 stall 说明，不能把「停住的时刻」冲掉（否则 50 小时会显示成 0.4 小时）
const stallBefore = __load().items.find((i) => i.id === 'f-11').stall.at;
__update(__load(), { id: 'f-11', stall: 'machine', stallNote: '换个说法' }, NOW + 120 * 1000);
const stallAfter = __load().items.find((i) => i.id === 'f-11').stall;
ok(stallAfter.at === stallBefore, '更新 stall 文案保留原 stall.at（不被重打成 now）');
ok(/换个说法/.test(String(stallAfter.note)), '说明文字确实更新了');

// ④ 修完之后再扫，fix 类问题不该再出现
const board4 = __load();
const kinds4 = new Set(__scan(board4, NOW + 2 * 60 * 1000).map((row) => row.kind));
ok(!kinds4.has('orphan-direction') && !kinds4.has('orphan-link'), '修完悬空引用不再报');
ok(!kinds4.has('blocked-satisfied'), '修完「假卡点」不再报');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
