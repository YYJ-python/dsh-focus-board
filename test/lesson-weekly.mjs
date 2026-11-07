/**
 * f-498 单测：sched-report 的「经验周报」四个数怎么算。
 * 判据（d-18 第 7 条）：本周新增 / 本周升级成 skill / 同坑重复次数 / 重复率，同时可查；
 * 边界要按「本周一 00:00」切：周日 23:59 算上周、周一 00:01 算本周。
 *
 * 跑法：node test/lesson-weekly.mjs
 */
process.env.SCHED_REPORT_LIB = '1'; // 导入时不跑主流程

const { lessonWeekReport, lessonWeekLine } = await import('../scripts/sched-report.mjs');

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

// 2026-11-04 是周三；本周一 = 2026-11-02 00:00（本地时区）
const NOW = new Date('2026-11-04T15:00:00+08:00').getTime();
const monday = new Date('2026-11-02T00:00:00+08:00').getTime();
const sundayLate = new Date('2026-11-01T23:59:00+08:00').getTime();

const lessons = [
  // 本周内新增（周一 00:01 起算本周）—— 边界：周一 00:00 整也算本周
  { id: 'l-1', title: '周一零点整', createdAt: monday, updatedAt: monday, source: 'auto-harvest', repeated: 0 },
  { id: 'l-2', title: '周一下午', createdAt: monday + 10 * 3600000, updatedAt: monday, source: 'human', repeated: 3 },
  { id: 'l-3', title: '今天', createdAt: NOW - 3600000, updatedAt: NOW, source: 'auto-harvest', repeated: 2 },
  // 上周日 23:59 —— 不该算进本周
  { id: 'l-4', title: '上周日最后一分钟', createdAt: sundayLate, updatedAt: sundayLate, source: 'human', repeated: 5 },
  // 上周升级、本周升级各一条
  { id: 'l-5', title: '上周升级', createdAt: sundayLate, updatedAt: sundayLate, promoted: { at: sundayLate, name: 'old' }, repeated: 0 },
  { id: 'l-6', title: '本周升级', createdAt: monday + 7200000, updatedAt: NOW, promoted: { at: monday + 7200000, name: 'new' }, repeated: 0 },
  // 老经验（上周新增、本周没动），repeated 也要计入总数
  { id: 'l-7', title: '老经验', createdAt: sundayLate - 86400000, updatedAt: sundayLate, repeated: 4 },
];

const r = lessonWeekReport(lessons, NOW);
ok(r.added === 4, `本周新增按周一 00:00 切（实际 ${r.added}，应为 4：l-1/l-2/l-3/l-6）`);
ok(r.autoHarvest === 2, `本周新增里 auto-harvest 2 条（实际 ${r.autoHarvest}）`);
ok(r.upgraded === 1, `本周升级成 skill 只算本周 promoted.at（实际 ${r.upgraded}，应为 1）`);
ok(r.repeatedTotal === 14, `同坑重复总数是全部 repeated 之和（实际 ${r.repeatedTotal}，应为 3+2+5+4=14）`);
ok(r.repeatedRows === 4, `repeated≥2 的条数应为 4（l-2=3, l-3=2, l-4=5, l-7=4）`);
ok(r.rate === 100, `重复率 = repeated≥2 条数 ÷ 本周新增 = 4/4 = 100%（实际 ${r.rate}）`);

// 边界反证：把 NOW 挪到周日 23:59，同一批数据里「本周」应变成上周一起算的那一周
const sundayNow = new Date('2026-11-08T23:59:00+08:00').getTime(); // 同一周的周日
const r2 = lessonWeekReport(lessons, sundayNow);
ok(r2.added === 4, `同一周的周日看，新增仍是 4 条（实际 ${r2.added}）`);

// 下周再看：前面这 4 条全部滚出「本周」
const nextWeek = new Date('2026-11-11T10:00:00+08:00').getTime();
const r3 = lessonWeekReport(lessons, nextWeek);
ok(r3.added === 0, `下一周看，本周新增为 0（实际 ${r3.added}）`);
ok(r3.rate === 0, `没有新增时重复率是 0 而不是 NaN（实际 ${r3.rate}）`);

// 文案里必须能读出四个数（不是「—」）
const line = lessonWeekLine(lessons, NOW);
ok(/新增 4 条/.test(line), '文案里有「新增 4 条」');
ok(/auto-harvest 2/.test(line), '文案里区分 auto-harvest 条数');
ok(/升级成 skill 1 条/.test(line), '文案里有「升级成 skill 1 条」');
ok(/同坑重复 14 次/.test(line), '文案里有「同坑重复 14 次」');
ok(/占新增 100%/.test(line), '文案里有重复率');
ok(!/—/.test(line), '缺数是 0，不写「—」');

// 空账本 / 脏数据不炸
const empty = lessonWeekReport([], NOW);
ok(empty.added === 0 && empty.repeatedTotal === 0 && empty.rate === 0, '空账本返回全 0，不 NaN');
const dirty = lessonWeekReport([null, undefined, { id: 'x' }], NOW);
ok(dirty.added === 0 && dirty.upgraded === 0, '脏数据（null/缺字段）不抛错');

console.log(`\n${pass} passed`);
