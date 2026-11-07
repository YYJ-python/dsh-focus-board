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

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
