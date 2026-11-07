/**
 * f-490 单测：对账日志要能直接读出「为什么没刷」（以前只有 gone/drift/ms）。
 *
 * 跑法：node test/reconcile-visibility.mjs
 *
 * 背景：2026-11-07 实测「原生对账跑了 118 次、prompt 刷新停在 06:11，drift=1 但一次没刷」，
 * payload 里没有任何「跳过原因」，只能靠翻历史动作反推。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-reconcile-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-reconcile.mjs', tmpDir);
fs.writeFileSync(copyPath, `${src}\nexport { reconcileLogEntry as __log };\n`, 'utf8');
const { __log } = await import(copyPath.href);

let pass = 0;
const ok = (cond, name, detail) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  }
};

const t0 = 1000;
const t1 = 4100;

/* 1) 正常一轮：prompt 那一支的可见性字段都要带出来 */
const entry = __log(
  {
    ok: true,
    gone: ['d-9'],
    drift: [{ id: 'd-2' }],
    prompt: {
      stale: 2,
      skipped: [
        { id: 'd-1', why: 'not-in-catalog' },
        { id: 'd-3', why: 'row-missing' },
      ],
      catalog: 7,
      catalogIds: ['schedule-a', 'schedule-b'],
    },
  },
  t0,
  t1,
  null,
);
ok(entry.type === 'direction-native-reconciled', '成功一轮的类型不变');
ok(entry.payload.gone === 1 && entry.payload.drift === 1, 'gone/drift 计数照旧');
ok(entry.payload.promptStale === 2, '带出「几条待刷」', String(entry.payload.promptStale));
ok(
  entry.payload.promptSkipped.join(',') === 'd-1:not-in-catalog,d-3:row-missing',
  '带出「谁被跳过、为什么」',
  entry.payload.promptSkipped.join(','),
);
ok(entry.payload.catalog === 7, '带出 catalog 条数', String(entry.payload.catalog));
ok(entry.payload.catalogIds.length === 2, '带出 catalog 前几个 id（对不上时能直接比）');
ok(entry.payload.ms === 3100, '耗时照旧', String(entry.payload.ms));

/* 2) 完全没有 prompt 字段（老调用方/更早的返回体）：不许崩，字段给默认值 */
const bare = __log({ ok: true, gone: [], drift: [] }, t0, t1, null);
ok(bare.payload.promptStale === 0 && Array.isArray(bare.payload.promptSkipped), '缺 prompt 字段时退化成空，不抛错');
ok(bare.payload.promptSkipped.length === 0 && bare.payload.catalogIds.length === 0, '空数组而不是 undefined');
ok(bare.payload.catalog === 0, 'catalog 缺省 0');

/* 3) 出错那一轮：类型变成 failed，且仍带 reason/ms */
const failed = __log(null, t0, t1, new Error('schedule service exploded'));
ok(failed.type === 'direction-native-reconcile-failed', '出错走 failed 类型');
ok(/schedule service/.test(String(failed.payload.reason)), '失败原因带出来', String(failed.payload.reason));
ok(failed.payload.ms === 3100, '失败也记耗时');

/* 4) 跳过原因只有三种，别悄悄扩成一个自由文本字段 */
ok(/'no-native-id'/.test(src) && /'not-in-catalog'/.test(src) && /'row-missing'/.test(src), '三种跳过原因都在源码里');
ok(/promptSkipped:/.test(src), '对账日志里确实带 promptSkipped');

console.log(`\n${pass} passed`);
