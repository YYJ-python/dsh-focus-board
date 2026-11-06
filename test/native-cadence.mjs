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
};
export function __setCtx(value) { pluginCtx = value; }
`,
  'utf8',
);
const { __drift, __timing, __norm, __reconcile, __load, __save, __text, __setCtx } = await import(copyPath.href);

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
const svc = {
  catalog: async () => [{ id: 's1', sessionId: 'sess' }, { id: 's2', sessionId: 'sess' }],
  delete: async (req) => {
    calls.push(['delete', __text(req && req.id)]);
    return { ok: true };
  },
  create: async (sessionId, spec) => {
    calls.push(['create', sessionId, spec.every_seconds || JSON.stringify(spec.daily || spec.weekly || {})]);
    return { id: 's2' };
  },
};
__setCtx({ get: (key) => (key === 'schedule' ? svc : null) });

const result = await __reconcile();
ok('reconcile 报出 1 条漂移', result && Array.isArray(result.drift) && result.drift.length === 1, JSON.stringify(result));
ok('reconcile 删掉了旧的原生任务 s1', calls.some((c) => c[0] === 'delete' && c[1] === 's1'), JSON.stringify(calls));
ok('reconcile 按每 3600 秒新建了原生任务', calls.some((c) => c[0] === 'create' && Number(c[2]) === 3600), JSON.stringify(calls));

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
console.log(`\n${fail ? '✗' : '✓'} native-cadence：${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
