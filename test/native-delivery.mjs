/**
 * f-180 回归：原生任务的「投递」要能回写到方向，而且同一次投递只记一次。
 *
 * 线上问题（2026-11-06 14:19 实测）：d-8 的原生任务 13:31 已投递，但方向的
 * lastRunAt=0、runs=[]，看板上永远显示「没跑过」——机器分不清「没投递」和「投递了但没干活」。
 *
 * catalog 行到底带哪些字段没有公开契约，所以这里把几种可能形状都钉住。
 *
 * 跑法：node test/native-delivery.mjs
 */
import fs from 'node:fs';

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { nativeDeliverySnapshot as __snap, applyNativeDelivery as __apply, deliveryFromStore as __fromStore };\n`,
  'utf8',
);
const { __snap, __apply, __fromStore } = await import(copy.href);

const H = 3600 * 1000;
const T = 1_790_000_000_000; // 固定时刻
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

// 1) 各种 catalog 形状都要认出来
const shapes = [
  { id: 's1', lastDelivery: { scheduledAt: T }, nextRunAt: T + H, sessionId: 'session-a' },
  { id: 's2', lastDeliveredAt: T, scheduledAt: T + H, sessionId: 'session-b' },
  { id: 's3', deliveredAt: T, nextAt: T + H, target: { sessionId: 'session-c' } },
  { id: 's4', lastDeliveryAt: T, next: { scheduledAt: T + H } },
];
for (const row of shapes) {
  const snap = __snap(row);
  ok(snap.deliveredAt === T, `${row.id} 投递时刻识别`, `实际 ${snap.deliveredAt}`);
  ok(snap.nextAt === T + H, `${row.id} 下一轮识别`, `实际 ${snap.nextAt}`);
}

// 2) 空行 / 坏数据不炸
ok(__snap(null).deliveredAt === 0, '空行返回 0');
ok(__snap({ id: 'x' }).deliveredAt === 0, '没有投递字段返回 0');

// 3) 回写幂等：第一次写、第二次同一条不重复写
const dir = { id: 'd-8', nativeScheduleId: 's1' };
const first = __apply(dir, shapes[0]);
ok(first.changed === true && dir.nativeDeliveredAt === T && dir.nativeNextAt === T + H, '第一次投递写回方向');
const again = __apply(dir, shapes[0]);
ok(again.changed === false && dir.nativeDeliveredAt === T, '同一次投递不重复写');

// 4) 新的一次投递（更晚）要更新；更早的迟到数据不覆盖
const late = __apply(dir, { id: 's1', lastDelivery: { scheduledAt: T + H }, nextRunAt: T + 2 * H });
ok(late.changed === true && dir.nativeDeliveredAt === T + H && dir.nativeNextAt === T + 2 * H, '新投递更新、下一轮跟着走');
const stale = __apply(dir, { id: 's1', lastDelivery: { scheduledAt: T } });
ok(stale.changed === false && dir.nativeDeliveredAt === T + H, '更早的投递不会把记录打回去');


// 5) f-180 回退数据源：catalog 行不带投递字段，读 durable store 的 tables.tasks[id]
const storeFixture = {
  unit: { name: 'schedule', version: 2 },
  tables: {
    tasks: {
      's1': {
        record: { id: 's1', kind: 'every', everySeconds: 5400, scheduledAt: T + H },
        lastDelivery: { scheduledAt: T, deliveredAt: T + 1000, targetSessionId: 'session-a' },
      },
    },
  },
};
const storeSnap = __fromStore(storeFixture, 's1');
ok(storeSnap.deliveredAt === T, 'store：投递时刻来自 lastDelivery.scheduledAt', `实际 ${storeSnap.deliveredAt}`);
ok(storeSnap.nextAt === T + H, 'store：下一轮来自 record.scheduledAt', `实际 ${storeSnap.nextAt}`);
ok(__fromStore(storeFixture, 'nope').deliveredAt === 0, 'store：未知 id 返回 0');
ok(__fromStore(null, 's1').deliveredAt === 0, 'store：空对象返回 0');
ok(__fromStore({ tables: {} }, 's1').deliveredAt === 0, 'store：没有 tasks 表返回 0');

// 6) store 快照同样能写回方向（与 catalog 快照共用 applyNativeDelivery）
const dir2 = { id: 'd-8', nativeScheduleId: 's1' };
const moved = __apply(dir2, { deliveredAt: storeSnap.deliveredAt, nextAt: storeSnap.nextAt });
ok(moved.changed === true && dir2.nativeDeliveredAt === T && dir2.nativeNextAt === T + H, 'store 快照写回方向');


// 7) 真实 store 的时间是 ISO 字符串（2026-11-06 实测被 number-only 解析坑过，全判成 0）
const isoStore = {
  tables: {
    tasks: {
      s9: {
        record: { kind: 'every', scheduledAt: '2026-11-06T07:01:28.064Z' },
        lastDelivery: { scheduledAt: '2026-11-06T05:31:28.064Z', deliveredAt: '2026-11-06T05:31:28.175Z' },
      },
    },
  },
};
const isoSnap = __fromStore(isoStore, 's9');
ok(isoSnap.deliveredAt === Date.parse('2026-11-06T05:31:28.064Z'), 'store：ISO 字符串投递时刻能解析', `实际 ${isoSnap.deliveredAt}`);
ok(isoSnap.nextAt === Date.parse('2026-11-06T07:01:28.064Z'), 'store：ISO 字符串下一轮能解析', `实际 ${isoSnap.nextAt}`);
ok(__snap({ id: 's9', lastDelivery: { scheduledAt: '2026-11-06T05:31:28.064Z' } }).deliveredAt === Date.parse('2026-11-06T05:31:28.064Z'), 'catalog 行给 ISO 也能解析');

try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* Windows 上偶发删不掉，无妨 */
}
console.log(`\n${pass} passed`);
