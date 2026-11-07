/**
 * f-333 单测：大方向退役信号 —— 龄期 / 闲置 / 完成率 / 候选判定 + 报表与列表接线。
 *
 * 跑法：node test/direction-retire-signal.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 先指向临时目录，
 * 账本全落在里面，跑完即弃，一个字节都不碰真 board.json。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-retire-signal-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-copy-signal-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  directionRetireSignal as __signal,
  directionAction as __direction,
  directionReport as __report,
};
`,
  'utf8',
);
const { __signal, __direction, __report } = await import(copyPath.href);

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

const now = Date.now();
const DAY = 86400000;
const cwd = process.cwd();
const dir = (over = {}) => ({
  id: 'd-1',
  title: '测试方向',
  prompt: 'p',
  status: 'active',
  enabled: true,
  cwd,
  createdAt: now - 20 * DAY,
  ...over,
});
const item = (id, status, daysAgo, directionId = 'd-1') => ({
  id,
  status,
  directionId,
  createdAt: now - (daysAgo + 1) * DAY,
  updatedAt: now - daysAgo * DAY,
});
const done = (n, daysAgo) => Array.from({ length: n }, (_, i) => item(`f-${i + 1}`, 'done', daysAgo));

// 1) 典型候选：0 未收尾 + 4 收尾 + 龄期 20 天 + 闲置 10 天
const s1 = __signal(dir(), done(4, 10), now);
ok(s1.candidate === true, '典型候选成立');
ok(s1.closed === 4 && s1.open === 0, '已收尾 4 / 未收尾 0');
ok(s1.reasons.some((line) => /已完成且 240 小时无新产出/.test(line)), 'reasons 写明「已完成且 N 小时无新产出」');

// 2) 有未收尾 → 非候选（其他条件都满足）
const s2 = __signal(dir(), [...done(4, 10), item('f-9', 'doing', 10)], now);
ok(s2.candidate === false, '有未收尾时非候选');
ok(s2.unmet.some((line) => /1 条未收尾/.test(line)), 'unmet 写明未收尾数');

// 3) 闲置 3 天（≥12h）→ 走「已完成」通路，仍候选（f-557 改口径前这里是非候选）
const s3 = __signal(dir(), done(4, 3), now);
ok(s3.candidate === true && s3.idleDays === 3, '闲置 3 天但已完成 → 候选');
ok(s3.completedIdle === true && s3.reasons.some((line) => /已完成且 72 小时/.test(line)), 'reasons 写明已完成通路');

// 4) 新建 2 天但已收尾完 → 候选（龄期不再是门槛）
const s4 = __signal(dir({ createdAt: now - 2 * DAY }), done(4, 2), now);
ok(s4.candidate === true && s4.ageDays === 2, '新建 2 天但已完成 → 候选');
ok(!s4.unmet.some((line) => /龄期/.test(line)), '已完成通路上不再报龄期不足');

// 5) 已收尾不足 → 非候选
const s5 = __signal(dir(), done(2, 10), now);
ok(s5.candidate === false && s5.closed === 2, '只收尾 2 条时非候选');

// 6) 从没派过活 → 非候选
const s6 = __signal(dir(), [], now);
ok(s6.candidate === false && s6.items === 0, '零条目方向非候选');

// 7) 已退役 → 不再是候选（避免把已退的又报一遍）
const s7 = __signal(dir({ status: 'retired', enabled: false }), done(4, 10), now);
ok(s7.candidate === false && s7.reasons.includes('已退役'), '已退役方向不再报候选');

// 8) pending 不挡退役，但要单独报出来（与 setDirectionRetired 口径一致）
const s8 = __signal(dir(), [...done(4, 10), item('f-8', 'pending', 10)], now);
ok(s8.candidate === true && s8.pending === 1, 'pending 不挡退役且单独报数');

// 9) dropped 不算已收尾
const s9 = __signal(dir(), [item('f-1', 'dropped', 10), item('f-2', 'dropped', 10), item('f-3', 'dropped', 10)], now);
ok(s9.candidate === false && s9.dropped === 3 && s9.closed === 0, 'dropped 不算已收尾');

// 10) 阈值可覆盖
const s10a = __signal(dir(), done(4, 10), now, { minClosed: 5 });
ok(s10a.candidate === false, 'minClosed 覆盖生效（5 > 4）');
const s10b = __signal(dir(), done(4, 3), now, { minIdleDays: 1 });
ok(s10b.candidate === true, 'minIdleDays 覆盖生效（1 < 3）');

// 11) 接线：daily brief 的 retireCandidates 与 totals
const board = { seq: 0, dirSeq: 1, items: done(4, 10), directions: [dir()], sched: {}, actions: [] };
const brief = __report(board, now);
ok(brief.retireCandidates.length === 1 && brief.retireCandidates[0].id === 'd-1', 'dirBrief 带出退役候选');
ok(brief.totals.retireCandidates === 1, 'totals.retireCandidates 计数正确');

// 12) 接线：focus direction list 行尾标「可退役」
const listed = __direction(board, { action: 'direction', mode: 'list' }, 'session-x', now);
ok(/可退役/.test(listed.text) && /闲置 10 天/.test(listed.text), 'direction list 行尾标可退役');

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
