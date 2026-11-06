/**
 * f-233 回归：原生对账必须留痕，失败不许被静默吞掉。
 *
 * 线上问题（2026-11-06）：`Promise.resolve().then(() => reconcileNativeSchedules()).catch(() => {})`
 * —— 对账抛错时什么都不记，而 nativeCheckAt 照常前进，报告看起来永远健康；
 * 结果 d-8 的投递写回（f-180）一直不出现，却查不到任何线索。
 *
 * 这里测两个纯函数（不读盘）：
 *   reconcileLogEntry(result|error, startedAt, now, error) → { type, payload }
 *   shouldLogReconcileFailure(board, reason, now)           → 同错 10 分钟内只记一条
 *
 * 跑法：node test/native-reconcile-log.mjs
 */
import fs from 'node:fs';

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { reconcileLogEntry as __entry, shouldLogReconcileFailure as __should };\n`,
  'utf8',
);
const { __entry, __should } = await import(copy.href);

const T = 1_790_000_000_000; // 固定时刻
const MIN = 60 * 1000;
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

// 1) 成功且无漂移：留一条 reconciled，带耗时
const good = __entry({ ok: true, gone: [], drift: [] }, T, T + 120, null);
ok(good.type === 'direction-native-reconciled', '成功 → reconciled', good.type);
ok(good.payload.ok === true && good.payload.ms === 120, '成功带 ok/ms', JSON.stringify(good.payload));
ok(good.payload.gone === 0 && good.payload.drift === 0, '无漂移时计数为 0');

// 2) 成功但逻辑上没成（例如 no-schedule-service）：ok=false + reason 都要落
const soft = __entry({ ok: false, reason: 'no-schedule-service', gone: ['d-1'], drift: [] }, T, T + 5, null);
ok(soft.type === 'direction-native-reconciled' && soft.payload.ok === false, 'ok=false 也照记不吞');
ok(soft.payload.reason === 'no-schedule-service' && soft.payload.gone === 1, 'reason 与 gone 计数都在', JSON.stringify(soft.payload));

// 3) 抛错：记 failed，reason 同时带 code 与 message
const boom = __entry(null, T, T + 30, { code: 'catalog_failed', message: 'catalog() rejected' });
ok(boom.type === 'direction-native-reconcile-failed', '抛错 → failed', boom.type);
ok(String(boom.payload.reason).includes('catalog_failed') && String(boom.payload.reason).includes('catalog() rejected'), '失败原因带 code+message', boom.payload.reason);
ok(boom.payload.ms === 30, '失败也带耗时', String(boom.payload.ms));

// 4) 去重：同错 10 分钟内只记一条，换错或超时后重新记
const boardWith = (reason, at) => ({ actions: [{ type: 'direction-native-reconcile-failed', reason, at }] });
ok(__should({ actions: [] }, 'x', T) === true, '没有历史失败 → 要记');
ok(__should(boardWith('same', T), 'same', T + 5 * MIN) === false, '同错 5 分钟内 → 不再记');
ok(__should(boardWith('same', T), 'same', T + 10 * MIN) === true, '同错满 10 分钟 → 再记');
ok(__should(boardWith('same', T), 'other', T + MIN) === true, '换了错误原因 → 立刻记');

try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* Windows 上偶发删不掉，无妨 */
}
console.log(`\n${pass} passed`);
