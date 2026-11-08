/**
 * f-758：会话还在跑 ≠ 空转 —— 长任务（audit+build+部署十几分钟）不该被自己的退避掐断。
 *
 * 现场：只认「账本没变 = 空转」，于是十几分钟的活 idle 一路涨到 5 被停；人看到的是「机器好像停了」。
 *
 * 判据（3 组）：
 *  ① 该会话最近 5 分钟有活动 → 不记空转、idle 不涨、60 秒后重探，并留 `machine-busy-recheck`；
 *  ② 会话 10 分钟没动 → 仍按空转处理（真停住了要能被抓住）；
 *  ③ busy 路径不改 autoIdle（不奖励也不惩罚）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-busy-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');

process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, 'index-busy.mjs');
fs.writeFileSync(copyPath, `${src}\nexport { schedTick as __tick };\n`, 'utf8');
const { __tick } = await import(pathToFileURL(copyPath).href);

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

const now = Date.now();
const SID = 'session-busy-ph';
const dir = { id: 'd-19', title: 'd', status: 'active', hostSessionId: SID, createdAt: now - 86400e3 };
const item = {
  id: 'f-1',
  title: '长任务',
  status: 'open',
  lane: 'auto',
  origin: 'machine',
  directionId: 'd-19',
  sessionId: SID,
  createdAt: now - 86400e3,
  updatedAt: now - 3600e3,
  notes: [],
  plan: [],
  links: [],
};
const write = (busyAgoMin, starts = {}) =>
  fs.writeFileSync(
    boardFile,
    JSON.stringify(
      {
        seq: 900,
        items: [item],
        directions: [dir],
        actions: [],
        sched: {
          enabled: true,
          jobs: [],
          runs: { 'f-1': { autoRounds: 2, autoSentAt: now - 40 * 60000, autoNextAt: 0, autoIdle: 2, autoGeneration: 0, autoUpdatedAt: now - 3600e3, nudges: 3, ...starts } },
          seen: {},
          enabledAt: now - 86400e3,
          lastTick: 0,
          machineSessions: { [SID]: { at: now - busyAgoMin * 60000, origin: 'machine' } },
        },
      },
      null,
      2,
    ),
    'utf8',
  );
const read = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const wasteCount = (b) => ((b.sched.waste && b.sched.waste.recent) || []).length;
const acts = (b, t) => (b.actions || []).filter((a) => a.type === t);

/* ① 会话 1 分钟前活跃 → busy：不记空转、idle 不涨、60 秒后重探 */
{
  write(1);
  __tick(now);
  const b = read();
  ok(wasteCount(b) === 0, '会话刚活动过 → 不记空转样本', `waste=${wasteCount(b)}`);
  ok(Number(b.sched.runs['f-1'].autoIdle) === 2, 'idle 不涨（保持 2）', String(b.sched.runs['f-1'].autoIdle));
  const nextAt = Number(b.sched.runs['f-1'].autoNextAt || 0);
  ok(nextAt > now && nextAt <= now + 61 * 1000, '60 秒后重探', `nextIn=${Math.round((nextAt - now) / 1000)}s`);
  ok(acts(b, 'machine-busy-recheck').length === 1, '留痕 machine-busy-recheck');
}

/* ② 会话 10 分钟没动 → 仍按空转处理 */
{
  write(10);
  __tick(now);
  const b = read();
  ok(wasteCount(b) === 1, '会话 10 分钟没动 → 记 1 条空转', `waste=${wasteCount(b)}`);
  ok(Number(b.sched.runs['f-1'].autoIdle) === 3, 'idle 涨到 3', String(b.sched.runs['f-1'].autoIdle));
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
