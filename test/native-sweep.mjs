/**
 * f-225 单测：清理「自动化任务」页里历史遗留的机机任务。
 *
 * 实测背景：宿主 81 条任务只有 1 条 active，其余 80 条是早期逐条焦点留下的尸体。
 * 这里只测「选谁」这一层（纯函数），不碰真实 schedule 服务。
 *
 * 跑法：node test/native-sweep.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-sweep-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./test/.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-sweep-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { selectStaleItemTasks as __select };\n`, 'utf8');
const { __select } = await import(copy.href);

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
const old = new Date(now - 48 * 3600 * 1000).toISOString();
const fresh = new Date(now - 10 * 60 * 1000).toISOString();
const task = (title, status, scheduledAt) => ({
  status,
  record: { title, scheduledAt },
  sessionId: 'session-x',
});

const store = {
  tables: {
    tasks: {
      a: task('焦点 f-129：调度日志被 tick 心跳冲掉三成', 'inactive', old),
      b: task('焦点 f-128：重新判断', 'inactive', old),
      c: task('大方向发现：归纳最近的提示词', 'inactive', old),
      d: task('焦点 f-6：品牌推广-小红书', 'inactive', old),
      e: task('方向 d-8：焦点台全自动化', 'active', fresh),
      f: task('焦点 f-130：刚停 10 分钟', 'inactive', fresh),
      g: task('人类自己建的提醒', 'inactive', old),
      h: task('焦点 f-49：没有时间戳', 'inactive', ''),
    },
  },
};

const picked = __select(store, now, { limit: 50 }).map((row) => row.id);
ok(picked.includes('a') && picked.includes('b'), '清「焦点 f-N」尸体');
ok(picked.includes('c'), '清「大方向发现」尸体');
ok(picked.includes('d'), '清「焦点 f-6」尸体');
ok(!picked.includes('e'), 'active 任务不动');
ok(!picked.includes('f'), '刚停 10 分钟的先留着（给人看结果）');
ok(!picked.includes('g'), '不是插件命名的任务不动');
ok(picked.includes('h'), '没有时间戳的旧任务也清');

const limited = __select(store, now, { limit: 2 });
ok(limited.length === 2, '单轮限量生效（最多 N 条）');

const empty = __select(null, now, {});
ok(Array.isArray(empty) && empty.length === 0, '存储缺失时返回空，不抛');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed`);
