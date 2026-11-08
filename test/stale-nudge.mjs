/**
 * f-749：陈旧推进（stale nudge）—— 没有新回答时也给一次机会。
 *
 * 现场（望月原话「就是不行动、没有机器发提示词」）：可推进 4 条 / blocked 0 / jobs 0、一小时只派 9 轮。
 * 机械原因：派发只由「有实质进展 / 新回答」触发；会话静默 → 条目永远落空转分支，参数怎么调都没用。
 *
 * 判据（4 组）：
 *  ① 有 run 记录（已派过）且静默 40 分钟 → 派 1 条，`why` 里带 nudge；
 *  ② 静默只有 5 分钟 → 不派（还有新回答的窗口）；
 *  ③ 已 nudge 3 次 → 不再 nudge（回退到正常退避）；
 *  ④ 首轮（rounds=0）走正常派发，why 不带 nudge。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-nudge-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');

process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, 'index-nudge.mjs');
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
const dir = { id: 'd-19', title: 'd', status: 'active', hostSessionId: 'session-ph', createdAt: now - 86400e3 };
const item = (id) => ({
  id,
  title: `活 ${id}`,
  status: 'open',
  lane: 'auto',
  origin: 'machine',
  directionId: 'd-19',
  sessionId: 'session-ph',
  createdAt: now - 86400e3,
  updatedAt: now - 3600e3,
  notes: [],
  plan: [],
  links: [],
});
const write = (items, runs) =>
  fs.writeFileSync(
    boardFile,
    JSON.stringify(
      {
        seq: 900,
        items,
        directions: [dir],
        actions: [],
        sched: { enabled: true, jobs: [], runs, seen: {}, enabledAt: now - 86400e3, lastTick: 0 },
      },
      null,
      2,
    ),
    'utf8',
  );
const read = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const jobs = (b) => (b.sched.jobs || []).filter((j) => j.kind === 'auto');

/* ① 静默 40 分钟 → nudge 派发 */
{
  write([item('f-1')], { 'f-1': { autoRounds: 2, autoSentAt: now - 40 * 60000, autoNextAt: 0, autoIdle: 0, autoGeneration: 0, autoUpdatedAt: now - 3600e3 } });
  __tick(now);
  const j = jobs(read());
  ok(j.length === 1, '静默 40 分钟 → 派 1 条', `jobs=${j.length}`);
  ok(j[0] && /nudge/.test(String(j[0].why)), 'why 里带 nudge', String(j[0] && j[0].why).slice(0, 40));
  ok(Number((read().sched.runs['f-1'] || {}).nudges) === 1, 'runs.nudges 记到 1');
}

/* ② 静默 5 分钟 → 不派 */
{
  write([item('f-1')], { 'f-1': { autoRounds: 2, autoSentAt: now - 5 * 60000, autoNextAt: 0, autoIdle: 0, autoGeneration: 0, autoUpdatedAt: now - 3600e3 } });
  __tick(now);
  ok(jobs(read()).length === 0, '静默 5 分钟 → 不派（等新回答窗口）');
}

/* ③ 已 nudge 3 次 → 不再 nudge */
{
  write([item('f-1')], { 'f-1': { autoRounds: 2, autoSentAt: now - 40 * 60000, autoNextAt: 0, autoIdle: 0, autoGeneration: 0, nudges: 3, autoUpdatedAt: now - 3600e3 } });
  __tick(now);
  ok(jobs(read()).length === 0, 'nudge 3 次后不再 nudge');
}

/* ④ 首轮正常派发，why 不带 nudge */
{
  write([item('f-1')], {});
  __tick(now);
  const j = jobs(read());
  ok(j.length === 1 && !/nudge/.test(String(j[0].why)), '首轮正常派发且不是 nudge', String(j[0] && j[0].why).slice(0, 30));
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
