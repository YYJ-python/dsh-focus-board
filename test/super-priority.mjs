/**
 * f-368 单测：超级焦点的调度特权。
 *
 * 判据（望月 2026-11-07）：最高调度优先、无冷静、零等待 —— 它不受
 * 每日上限 / 小时上限 / 单条轮次上限 / 冷却时间 挡住；别的条目照旧被挡。
 *
 * 做法：构造「今日配额已用尽 + 两条机机活」的账本，跑 schedTick，看谁被派。
 *
 * 跑法：node test/super-priority.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-prio-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = Date.now();
const mkItem = (id, extra = {}) => ({
  id,
  title: `活 ${id}`,
  status: 'open',
  lane: 'auto',
  origin: 'human',
  fast: true,
  createdAt: NOW - 3600000,
  updatedAt: NOW - 3600000,
  sessionId: 'session-test-1',
  notes: [],
  links: [],
  plan: [{ title: '做', state: 'todo' }],
  ...extra,
});

const board = {
  version: 1,
  seq: 10,
  // f-1 普通机机条目；f-2 是超级焦点，但**属于人的待办（lane 非 auto）**——
  // 望月 2026-11-07 要求：指定为超级焦点之后，哪怕它是人的条目也要机器一路推。
  items: [mkItem('f-1'), mkItem('f-2', { lane: '', origin: 'human', sessionId: 'session-test-1' })],
  directions: [],
  superFocus: { id: 'f-2', by: 'human', at: NOW, auto: false, reason: '人工指定' },
  sched: {
    enabled: true,
    seq: 0,
    jobs: [],
    runs: {},
    // 今日配额拉满：正常情况下任何机机活都不该再被派
    autoDay: { day: new Date(NOW).toISOString().slice(0, 10), count: 9999 },
  },
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmpDir = path.join(process.cwd(), 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copy = path.join(tmpDir, `idx-prio-${Date.now()}.mjs`);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { schedTick as __tick };\n`);
const m = await import(pathToFileURL(copy).href);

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

let result = null;
try {
  result = m.__tick(NOW);
} catch (error) {
  console.error('schedTick 抛错：', error && error.message);
}

const store = JSON.parse(fs.readFileSync(path.join(home, 'focus-board', 'board.json'), 'utf8'));
const jobs = (store.sched && store.sched.jobs) || [];
const queued = jobs.map((job) => job.itemId);
ok(queued.includes('f-2'), `日配额用尽时，超级焦点 f-2 仍被派（实得 ${JSON.stringify(queued)}）`);
// f-375：配额不再拦人 —— 普通条目也照派（这里同时证明「日上限」字段已变成纯统计）。
ok(queued.includes('f-1'), '配额字段再大也不再拦普通机机条目（f-375 取消配额）');
const superJob = jobs.find((job) => job.itemId === 'f-2');
ok(Boolean(superJob), '队列里有 f-2 的 job');
const runs = (store.sched && store.sched.runs) || {};
const run = runs['f-2'] || {};
ok(Number(run.autoNextAt || 0) - NOW <= 60 * 1000, `f-2 的下一轮时间不是冷静期（实得 +${Math.round((Number(run.autoNextAt || 0) - NOW) / 1000)}s）`);

fs.rmSync(copy, { force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
