/**
 * f-198 回归：原生「自动化任务」v2 的 timing 形状必须**恰好**是 kind + 对应选择器。
 *
 * 线上问题（2026-11-06）：每小时 7 条 direction-native-reschedule 全部失败，错误
 * `v2:invalid_rule: timing must contain exactly kind and its matching selector.`。
 * 宿主的 validateTiming / parseDailyInput / parseWeeklyInput（app.asar）用 hasExactKeys 卡死：
 *   every  → { kind, every_seconds }        （整数，≥60）
 *   daily  → { kind, daily: { time, time_zone } }
 *   weekly → { kind, weekly: { time, time_zone, weekdays } }
 * 插件以前传 camelCase（everySeconds / time / timeZone 平铺），多出来的键直接 invalid_rule。
 *
 * 这里用「key 集合精确相等」钉住，而不是只断言某个键存在 —— 后者对多传键毫无抵抗力。
 *
 * 跑法：node test/schedule-timing.mjs
 */
import fs from 'node:fs';

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { scheduleTimingOf as __timing };\n`, 'utf8');
const { __timing } = await import(copy.href);

let pass = 0;
const ok = (cond, name, detail) => {
  if (!cond) {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};
const keysOf = (obj) => Object.keys(obj || {}).sort().join(',');
const sameKeys = (obj, expect) => keysOf(obj) === [...expect].sort().join(',');

// 1) every：只有 kind + every_seconds，且秒数是整数 ≥60
const every = __timing({ type: 'interval', intervalMin: 45 });
ok(sameKeys(every, ['kind', 'every_seconds']), 'every 的 key 恰好是 kind+every_seconds', keysOf(every));
ok(every.kind === 'every', 'every.kind === every');
ok(Number.isInteger(every.every_seconds) && every.every_seconds >= 60, 'every_seconds 是整数且 ≥60', String(every.every_seconds));
ok(every.every_seconds === 2700, '45 分钟 → 2700 秒', String(every.every_seconds));

// 2) 下限：契约要求 ≥60 秒；normalizeDirectionSchedule 会先把 intervalMin 夹到 30 分钟，
//    所以这里只断言「无论输入多小，出来的秒数都 ≥60」——别把夹取顺序写死进断言。
const tiny = __timing({ type: 'interval', intervalMin: 0.2 });
ok(tiny.every_seconds >= 60, '再小的间隔也 ≥60 秒', String(tiny.every_seconds));

// 3) daily：只有 kind + daily，daily 里只有 time + time_zone
const daily = __timing({ type: 'daily', time: '00:30' });
ok(sameKeys(daily, ['kind', 'daily']), 'daily 的 key 恰好是 kind+daily', keysOf(daily));
ok(sameKeys(daily.daily, ['time', 'time_zone']), 'daily.daily 的 key 恰好是 time+time_zone', keysOf(daily.daily));
ok(/^\d{2}:\d{2}:\d{2}(\.\d{3})?$/.test(daily.daily.time), 'daily.time 是 HH:mm:ss(.SSS)', daily.daily.time);
ok(typeof daily.daily.time_zone === 'string' && daily.daily.time_zone.length > 0, 'daily.time_zone 非空');

// 4) weekly：只有 kind + weekly，weekly 里只有 time + time_zone + weekdays
const weekly = __timing({ type: 'weekly', time: '07:30', weekdays: [1, 3] });
ok(sameKeys(weekly, ['kind', 'weekly']), 'weekly 的 key 恰好是 kind+weekly', keysOf(weekly));
ok(sameKeys(weekly.weekly, ['time', 'time_zone', 'weekdays']), 'weekly.weekly 的 key 恰好是 time+time_zone+weekdays', keysOf(weekly.weekly));
ok(Array.isArray(weekly.weekly.weekdays) && weekly.weekly.weekdays.length === 2, 'weekly.weekdays 原样带上');

// 5) 反向样本：camelCase 的旧形状必须被判为不合格（否则测试自己就是假的）
const legacyEvery = { kind: 'every', everySeconds: 2700 };
ok(!sameKeys(legacyEvery, ['kind', 'every_seconds']), '旧的 camelCase every 形状不符合契约（反向样本有效）');

try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* Windows 上偶发删不掉，无妨 */
}
console.log(`\n${pass} passed`);
