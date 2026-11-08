/**
 * f-696 单测：机机轮次不许塞进「正排着方向原生活」的会话。
 *
 * 背景：13~20/20 空转样本落在方向宿主会话（`index.js:15023` 那段就是把它当默认归属）。
 * 实测里方向动作很密，光靠时间邻近证不了共线（对照组 20/20 也命中），所以改成用队列事实判定：
 * 队列里还有未发出的 direction job 指向这个会话 → 本轮不派机机轮次。
 *
 * 跑法：node test/sched-direction-busy.mjs（临时 DSH_HOME，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dirbusy-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-dirbusy-${process.pid}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { schedTick as __tick };\n`, 'utf8');
const { __tick } = await import(copy.href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const writeBoard = (b) => fs.writeFileSync(boardFile, JSON.stringify(b, null, 2), 'utf8');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));

const NOW = Date.now();
const MIN = 60 * 1000;
const HOST = 'session-host-d1';
const ITEM = 'f-900';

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

const makeBoard = (jobs) => ({
  version: 1,
  seq: 10,
  items: [
    {
      id: ITEM,
      title: '机机条目（借用了方向宿主会话）',
      status: 'open',
      lane: 'auto',
      directionId: 'd-1',
      sessionId: HOST,
      createdAt: NOW - 2 * 60 * MIN,
      updatedAt: NOW - MIN,
    },
  ],
  directions: [{ id: 'd-1', title: '方向一', hostSessionId: HOST, createdAt: NOW - 3 * 60 * MIN }],
  actions: [],
  sched: {
    jobs,
    directionWindow: { startHour: 0, endHour: 24 },
    runs: { [ITEM]: { at: [], lastKind: '', lastGeneration: 0, lastResult: '', nextAt: 0 } },
    seq: 10,
    lastTick: NOW - 60 * MIN,
    seen: {},
  },
});

const autoJobs = () => (readBoard().sched.jobs || []).filter((job) => job && job.kind === 'auto' && job.itemId === ITEM);

// ① 方向活还在队列里没发出去 → 本轮不派机机轮次，并记下跳过条数
writeBoard(makeBoard([{ id: 'j-dir', kind: 'direction', directionId: 'd-1', at: NOW - 1000 }]));
__tick(NOW);
{
  const b = readBoard();
  ok(autoJobs().length === 0, '方向活待发时：不给同会话的机机条目排队', `实际 ${autoJobs().length}`);
  ok(Number(b.sched.directionBusySkipped || 0) >= 1, '跳过条数落盘（directionBusySkipped）', String(b.sched.directionBusySkipped));
}

// ② 队列清空后 → 正常派
writeBoard(makeBoard([]));
__tick(NOW);
ok(autoJobs().length === 1, '方向队列清空后：恢复派机机轮次', `实际 ${autoJobs().length}`);

// ③ f-703：**本 tick 才排出来的**方向活也必须被认出来。
// 原实现（f-696）在 directionDue 之前就把 busy 集合建好了，而本轮新排的 direction job 是
// directionDue 之后才并进 cfg.jobs 的 —— 真正发生的那一刻护栏看不见它，directionBusySkipped 一直是 undefined。
{
  const board = makeBoard([]);
  board.directions[0] = {
    ...board.directions[0],
    enabled: true,
    prompt: '把这件事往下推',
    nativeScheduleId: '',
    createdAt: NOW - 90 * MIN, // 归一化后 intervalMin 默认 30，要 90 分钟前创建才到点
    schedule: { type: 'interval', intervalMin: 30 },
  };
  delete board.sched.lastDirectionAt;
  writeBoard(board);
  __tick(NOW);
  {
    const b = readBoard();
    const dirJobs = (b.sched.jobs || []).filter((job) => job && job.kind === 'direction');
    ok(dirJobs.length === 1, '本轮新排出一条方向活（前提成立）', `实际 ${dirJobs.length}`);
    ok(autoJobs().length === 0, '本 tick 新排的方向活：同会话的机机条目不排队', `实际 ${autoJobs().length}`);
    ok(Number(b.sched.directionBusySkipped || 0) >= 1, '跳过条数落盘（本 tick 口径）', String(b.sched.directionBusySkipped));
    ok(Number(b.sched.directionBusySeen || 0) >= 1, 'directionBusySeen 记下认出的忙会话数', String(b.sched.directionBusySeen));
  }
}

// ④ 结构守卫：busy 集合必须在机机循环之前现算，并且把 enqueued 也并进去
{
  const raw = fs.readFileSync(src, 'utf8');
  ok(/\.\.\.\(Array\.isArray\(cfg\.jobs\) \? cfg\.jobs : \[\]\), \.\.\.enqueued\]/.test(raw),
    'busy 集合同时看 cfg.jobs 与 enqueued');
  const idxSet = raw.indexOf('let directionBusySessions = new Set();');
  const idxDue = raw.indexOf('const dir = directionDue(board, cfg, now);');
  const idxUse = raw.indexOf('directionBusySessions.has(textOf(item.sessionId))');
  const idxFill = raw.indexOf('directionBusySeen = directionBusySessions.size');
  ok(idxSet > 0 && idxDue > 0 && idxUse > 0 && idxFill > 0, '四处锚点都在', `${idxSet}/${idxDue}/${idxUse}/${idxFill}`);
  ok(idxDue < idxFill && idxFill < idxUse, '填充点在 directionDue 之后、机机循环使用之前', `${idxDue} < ${idxFill} < ${idxUse}`);
}

// ③ f-706：方向活走原生投递、不进队列 —— 最近 10 分钟投递过也算忙
{
  const board = makeBoard([]);
  board.directions[0].nativeDeliveredAt = NOW - 5 * MIN;
  writeBoard(board);
  __tick(NOW);
  ok(autoJobs().length === 0, '方向最近 10 分钟原生投递过：同样不给机机条目排队', `实际 ${autoJobs().length}`);
  ok(Number(readBoard().sched.directionBusySeen || 0) >= 1, 'directionBusySeen 记下「认出 N 个忙会话」', String(readBoard().sched.directionBusySeen));
}

// ④ 方向很久没投递（>10 分钟）→ 不算忙，机机照旧能派
{
  const board = makeBoard([]);
  board.directions[0].nativeDeliveredAt = NOW - 30 * MIN;
  writeBoard(board);
  __tick(NOW);
  ok(autoJobs().length === 1, '方向 30 分钟没投递：机机正常派', `实际 ${autoJobs().length}`);
}

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
