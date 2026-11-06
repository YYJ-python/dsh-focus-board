/**
 * f-145 单测：方向的「原生任务节奏」与「时间表」不一致时必须重排。
 *
 * 跑法：node test/native-cadence.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：DSH_HOME 先指向临时目录，
 * 账本全落在里面，跑完即弃，一个字节都不碰真 board.json。
 * 内部函数没有导出，所以把 index.js 复制到 test/.tmp/ 再在末尾追加导出。
 *
 * 覆盖：drift 判定（不一致 / 一致 / 未启用 / 任务被删）+ reconcile 真去重排
 * （删旧建新、写回 nativeScheduleId/nativeTiming、记 direction-native-reschedule）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cadence-'));
process.env.DSH_HOME = home;
// 不能设 FB_USE_SCHEDULES=0：ensureNativeDirection 会直接 disabled-by-env，重排就测不到了。
delete process.env.FB_USE_SCHEDULES;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-cadence-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  nativeCadenceDrift as __drift,
  nativeTimingOf as __timing,
  normalizeDirections as __norm,
  reconcileNativeSchedules as __reconcile,
  loadBoard as __load,
  saveBoard as __save,
  textOf as __text,
  scheduleCreateCompat as __createCompat,
  scheduleTimingOf as __timingV2,
  scheduleDeleteCompat as __deleteCompat,
};
export function __setCtx(value) { pluginCtx = value; }
`,
  'utf8',
);
const { __drift, __timing, __norm, __reconcile, __load, __save, __text, __createCompat, __timingV2, __deleteCompat, __setCtx } = await import(copyPath.href);

let pass = 0;
let fail = 0;
const ok = (name, cond, detail) => {
  if (cond) {
    pass += 1;
    console.log(`✓ ${name}`);
  } else {
    fail += 1;
    console.log(`✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
};

const dir = (over = {}) => ({
  id: 'd-9',
  title: '焦点台灵魂与大纲自治',
  prompt: 'p',
  status: 'active',
  enabled: true,
  nativeScheduleId: 's1',
  nativeTiming: '',
  hostSessionId: 'sess',
  cwd: process.cwd(),
  schedule: { type: 'interval', time: '00:00', weekdays: [1], intervalMin: 60 },
  ...over,
});
const wantInterval = JSON.stringify(__timing({ type: 'interval', intervalMin: 60 }));
const wantDaily = JSON.stringify(__timing({ type: 'daily', time: '00:30' }));

// ---- 纯函数：drift 判定 ----
ok('空 nativeTiming（历史数据）→ 判漂移', __drift([dir()], new Set(['s1'])).length === 1);
ok(
  '漂移项带 want：每 60 分钟 = every_seconds 3600',
  __drift([dir()], new Set(['s1']))[0].want.includes('"every_seconds":3600'),
  __drift([dir()], new Set(['s1']))[0].want,
);
ok('nativeTiming 与时间表一致 → 不漂移', __drift([dir({ nativeTiming: wantInterval })], new Set(['s1'])).length === 0);
ok(
  '停在 daily 00:30 但时间表是每 60 分钟 → 判漂移',
  __drift([dir({ nativeTiming: wantDaily })], new Set(['s1'])).length === 1,
);
ok('未启用（暂停）的方向不重排', __drift([dir({ enabled: false })], new Set(['s1'])).length === 0);
ok('候选方向（还没采纳）不重排', __drift([dir({ status: 'proposed' })], new Set(['s1'])).length === 0);
ok('原生任务已被删 → 不在这里重排（走 gone 分支）', __drift([dir()], new Set()).length === 0);
ok('没有原生任务的方向不受影响', __drift([dir({ nativeScheduleId: '' })], new Set(['s1'])).length === 0);

// ---- 端到端：reconcile 真去重排 ----
const board = __load();
board.directions = __norm([dir()]);
board.dirSeq = 9;
__save(board);

const calls = [];
// 宿主 v2 签名：create({ title, prompt, timing, target }, actorSessionId) / edit({id, action:'delete'})
const svc = {
  catalog: async () => [{ id: 's1', sessionId: 'sess' }, { id: 's2', sessionId: 'sess' }],
  edit: async (req) => {
    calls.push(['edit', __text(req && req.action), __text(req && req.id)]);
    return { ok: true };
  },
  create: async (spec, sessionId) => {
    calls.push([
      'create',
      sessionId,
      __text(spec && spec.timing && spec.timing.kind),
      // f-198：v2 的选择器是 every_seconds（camelCase 会被宿主 invalid_rule 拒）
      Number(spec && spec.timing && spec.timing.every_seconds),
      __text(spec && spec.target && spec.target.kind),
    ]);
    return { id: 's2' };
  },
};
__setCtx({ get: (key) => (key === 'schedule' ? svc : null) });

const result = await __reconcile();
ok('reconcile 报出 1 条漂移', result && Array.isArray(result.drift) && result.drift.length === 1, JSON.stringify(result));
ok(
  'reconcile 用 v2 的 edit(action=delete) 删掉旧的原生任务 s1',
  calls.some((c) => c[0] === 'edit' && c[1] === 'delete' && c[2] === 's1'),
  JSON.stringify(calls),
);
ok(
  'reconcile 用 v2 timing.every/every_seconds=3600 新建原生任务',
  calls.some((c) => c[0] === 'create' && c[2] === 'every' && c[3] === 3600),
  JSON.stringify(calls),
);
ok(
  '新建时 target 是 { kind: session }',
  calls.some((c) => c[0] === 'create' && c[4] === 'session'),
  JSON.stringify(calls),
);

const after = __load();
const fresh = __norm(after.directions).find((entry) => entry.id === 'd-9');
ok('写回新的 nativeScheduleId', fresh && fresh.nativeScheduleId === 's2', fresh && fresh.nativeScheduleId);
ok('写回 nativeTiming（下次对账不再漂移）', fresh && fresh.nativeTiming === wantInterval, fresh && fresh.nativeTiming);
ok('再跑一次 reconcile 不再漂移', (await __reconcile()).drift.length === 0);
ok(
  '记了 direction-native-reschedule',
  (after.actions || []).some((a) => a && a.type === 'direction-native-reschedule' && a.directionId === 'd-9'),
);

// ---- 反面：建新任务失败时必须保住旧任务（2026-11-06 d-9 就是这样把原生任务弄丢的）----
const board2 = __load();
board2.directions = __norm([dir({ nativeTiming: wantDaily })]);
__save(board2);
const calls2 = [];
const svc2 = {
  catalog: async () => [{ id: 's1', sessionId: 'sess', title: '方向 d-9：焦点台灵魂与大纲自治' }],
  delete: async (req) => {
    calls2.push(['delete', __text(req && req.id)]);
    return { ok: true };
  },
  create: async () => {
    throw Object.assign(new Error('rrule SECONDLY not allowed'), { code: 'invalid_rule' });
  },
};
__setCtx({ get: (key) => (key === 'schedule' ? svc2 : null) });
const r2 = await __reconcile();
const after2 = __norm(__load().directions).find((entry) => entry.id === 'd-9');
const lastAct = (__load().actions || []).filter((a) => a && a.type === 'direction-native-reschedule').pop() || {};
ok('建失败：reconcile 仍报出漂移（不吞掉）', Boolean(r2 && r2.drift && r2.drift.length === 1), JSON.stringify(r2));
ok('建失败：没有删旧任务', !calls2.some((c) => c[0] === 'delete' && c[1] === 's1'), JSON.stringify(calls2));
ok('建失败：nativeScheduleId 仍是旧的 s1', Boolean(after2 && after2.nativeScheduleId === 's1'), after2 && after2.nativeScheduleId);
ok(
  '建失败：动作日志记 ok=false + 原因',
  lastAct.ok === false && String(lastAct.detail || '').includes('invalid_rule'),
  JSON.stringify(lastAct),
);

ok(
  '建失败：detail 同时带 code 与 message（诊断要靠 message）',
  String(lastAct.detail || '').includes('invalid_rule') && String(lastAct.detail || '').includes('SECONDLY'),
  JSON.stringify(lastAct),
);
// ---- 兼容层：v2 失败退回 v1；timing 映射；删除两代都试 ----
const v1Calls = [];
const v1svc = {
  create: async (sessionId, spec) => {
    v1Calls.push([typeof sessionId, spec && spec.every_seconds]);
    if (typeof sessionId === 'object') throw Object.assign(new Error('v2 unsupported'), { code: 'invalid_input' });
    return { id: 'old-1' };
  },
};
const v1res = await __createCompat(v1svc, {
  sessionId: 'sess',
  title: 't',
  prompt: 'p',
  timing: { kind: 'every', everySeconds: 3600 },
  legacy: { every_seconds: 3600 },
});
ok('v2 失败时退回 v1（via=v1, 拿到 id）', v1res.ok === true && v1res.via === 'v1' && v1res.record.id === 'old-1', JSON.stringify(v1res));
ok('v1 回退用 (sessionId, {every_seconds}) 老签名', v1Calls.length === 2 && v1Calls[1][0] === 'string' && Number(v1Calls[1][1]) === 3600, JSON.stringify(v1Calls));

// f-198：v2 的 timing 是「恰好 kind + 对应选择器」（宿主 validateTiming 用 hasExactKeys 卡死），
// 所以 every 是 every_seconds、daily/weekly 都得把参数塞进同名子对象 —— 旧断言锁的正是错的形状。
ok(
  'timing 映射：interval 60 → every/every_seconds=3600',
  __timingV2({ type: 'interval', intervalMin: 60 }).kind === 'every' &&
    __timingV2({ type: 'interval', intervalMin: 60 }).every_seconds === 3600 &&
    !('everySeconds' in __timingV2({ type: 'interval', intervalMin: 60 })),
  JSON.stringify(__timingV2({ type: 'interval', intervalMin: 60 })),
);
ok(
  'timing 映射：daily 00:30 → daily{time,time_zone}',
  __timingV2({ type: 'daily', time: '00:30' }).kind === 'daily' &&
    __timingV2({ type: 'daily', time: '00:30' }).daily.time === '00:30:00.000' &&
    Boolean(__timingV2({ type: 'daily', time: '00:30' }).daily.time_zone),
  JSON.stringify(__timingV2({ type: 'daily', time: '00:30' })),
);
ok(
  'timing 映射：weekly → weekly{time,time_zone,weekdays}',
  __timingV2({ type: 'weekly', time: '09:00', weekdays: [1, 3] }).kind === 'weekly' &&
    JSON.stringify(__timingV2({ type: 'weekly', time: '09:00', weekdays: [1, 3] }).weekly.weekdays) === '[1,3]',
  JSON.stringify(__timingV2({ type: 'weekly', time: '09:00', weekdays: [1, 3] })),
);

const delCalls = [];
const v2Del = await __deleteCompat({ edit: async (req) => { delCalls.push(['edit', __text(req.action), __text(req.id)]); return {}; } }, { sessionId: 's', id: 'x' });
ok('删除优先走 v2 edit(action=delete)', v2Del.ok === true && v2Del.via === 'v2' && delCalls[0][1] === 'delete', JSON.stringify(delCalls));
const delCalls2 = [];
const oldDel = await __deleteCompat({ delete: async (req) => { delCalls2.push(['delete', __text(req.id)]); return {}; } }, { sessionId: 's', id: 'y' });
ok('没有 edit 的老宿主删除退回 v1 delete', oldDel.ok === true && oldDel.via === 'v1' && delCalls2[0][1] === 'y', JSON.stringify(delCalls2));

console.log(`\n${fail ? '✗' : '✓'} native-cadence：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
