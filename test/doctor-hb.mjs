/**
 * f-606 单测：doctorTick 的心跳三态（尝试 / 成功 / 错误）。
 *
 * 实证：`scripts/sched-report.mjs` 的七品质行永远是「还没跑过 doctor（等一次自检 tick）」，
 * 而写 sched.quality 的只有 doctorTick（6h 一次），调用点又在宿主 setInterval 的 catch{} 里。
 * 于是「没到 6 小时」与「每次都失败」在报告里长得一模一样。
 *
 * 判据：
 *   ① 成功一轮 → doctorTriedAt / doctorAt / qualityAt 都有值，doctorErr 为空；
 *   ② 探针抛异常 → 返回 null、doctorErr 记下原因、qualityAt 不写、doctorAt 不推进（下一 tick 可重试）；
 *   ③ 6 小时节流内 → 直接返回 null 且 doctorTriedAt 不变（不是「又值得一次」）。
 *
 * 跑法：node test/doctor-hb.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-doctor-hb-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-doctor-hb-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { doctorTick as __doctor, DOCTOR_INTERVAL_MS as __every };\n`,
  'utf8',
);
const { __doctor, __every } = await import(`${copyPath.href}?t=${Date.now()}`);

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  }
};

const now = Date.now();
const baseBoard = () => ({
  version: 1,
  seq: 1,
  items: [],
  directions: [],
  lessons: [],
  actions: [],
  sched: { runs: {}, autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 } },
});

// ① 成功
{
  const board = baseBoard();
  const result = __doctor(board, now);
  const s = board.sched;
  ok(Number(s.doctorTriedAt) === now, '成功：doctorTriedAt 写下', String(s.doctorTriedAt));
  ok(Number(s.doctorAt) === now, '成功：doctorAt 推进', String(s.doctorAt));
  ok(Number(s.qualityAt) === now, '成功：qualityAt 写下', String(s.qualityAt));
  ok(s.doctorErr === '', '成功：doctorErr 为空', JSON.stringify(s.doctorErr));
  ok(Array.isArray(s.quality), '成功：quality 是数组', JSON.stringify(s.quality));
  ok(result === null || typeof result === 'object', '成功：返回值形状不崩');
}

// ② 探针抛异常（用 getter 让 qualitySnapshot 读 items 时炸）
{
  const board = baseBoard();
  let boom = false;
  Object.defineProperty(board, 'items', {
    get() {
      if (boom) throw new Error('模拟探针炸了');
      return [];
    },
    configurable: true,
  });
  boom = true;
  let threw = null;
  let result = 'x';
  try {
    result = __doctor(board, now + 1000);
  } catch (error) {
    threw = error;
  }
  const s = board.sched;
  ok(!threw, '失败：doctorTick 自己吞掉异常不往上抛', threw && threw.message);
  ok(result === null, '失败：返回 null（宿主不需要额外判断）', String(result));
  ok(String(s.doctorErr).includes('模拟探针炸了'), '失败：doctorErr 记下真实原因', String(s.doctorErr));
  ok(!s.qualityAt, '失败：qualityAt 不写', String(s.qualityAt));
  ok(!Number(s.doctorAt), '失败：doctorAt 不推进（下一 tick 可重试）', String(s.doctorAt));
  ok(Number(s.doctorTriedAt) === now + 1000, '失败：doctorTriedAt 仍记（报告能看出试过）', String(s.doctorTriedAt));
}

// ③ 6 小时节流内不再跑
{
  const board = baseBoard();
  board.sched.doctorAt = now - 60 * 1000; // 1 分钟前刚成功
  board.sched.doctorTriedAt = now - 60 * 1000;
  const before = board.sched.doctorTriedAt;
  const result = __doctor(board, now);
  ok(result === null, '节流：6h 内返回 null');
  ok(board.sched.doctorTriedAt === before, '节流：doctorTriedAt 不变（没跑就不该刷）', String(board.sched.doctorTriedAt));
  ok(__every === 6 * 60 * 60 * 1000, '节流：窗口仍是 6 小时', String(__every));
}

console.log(`\n${pass} passed`);
