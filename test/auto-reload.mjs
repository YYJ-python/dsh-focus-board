/**
 * f-610：磁盘比载入新 → 自动重载。
 *
 * 判据（4 组）：
 *  ① 磁盘比载入新 30 分钟 → 记 `reload-auto`，带 staleMin；
 *  ② 磁盘只新 1 分钟（中间态）→ 不动手；
 *  ③ 一小时内第二次 → 不动手（节流），且不重复写 reload-auto；
 *  ④ 连续失败到上限 → `autoReloadOff` 置位，之后不再尝试。
 *
 * 单测一律 `FOCUS_BOARD_NO_SPAWN=1`，绝不真的拉起重载（那会把当前宿主进程的插件换掉）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-autoreload-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');

process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, 'index-autoreload.mjs');
fs.writeFileSync(
  copyPath,
  `${src}\nexport { schedTick as __tick, autoReloadIfStale as __autoReload };\n`,
  'utf8',
);
const { __tick, __autoReload } = await import(pathToFileURL(copyPath).href);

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

const diskMtime = Math.round(fs.statSync(path.join(repo, 'index.js')).mtimeMs);
const base = { items: [], directions: [], actions: [], sched: { enabled: true, jobs: [], runs: {}, seen: {} } };
const writeBoard = (board) => fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const reloads = (board) => (board.actions || []).filter((a) => a.type === 'reload-auto');

/* ① 陈旧 30 分钟 → 触发 */
{
  const now = Date.now();
  const board = JSON.parse(JSON.stringify(base));
  board.actions.push({ at: now - 30 * 60000, actor: 'scheduler', type: 'plugin-boot', codeMtime: diskMtime - 30 * 60000 });
  board.sched.lastTick = 0;
  writeBoard(board);
  __autoReload(board, now);
  const after = readBoard();
  const hits = reloads(after);
  ok(hits.length === 1, '陈旧 30 分钟 → 记一次 reload-auto', `命中 ${hits.length}`);
  const staleMin = Number(hits[0] && hits[0].staleMin);
  // 允许 1 分钟误差：index.js 可能在本进程读盘与插件读盘之间被并行会话再写一次。
  ok(staleMin >= 25 && staleMin <= 60, 'reload-auto 带 staleMin（≥25，实测会因并行编辑继续变大）', String(staleMin));
  ok(Number(after.sched.autoReloadAt || 0) === now, 'autoReloadAt 落盘（节流基准）');
}

/* ② 只新 1 分钟（正在写的中间态）→ 不动手 */
{
  const now = Date.now() + 5 * 60000;
  const board = JSON.parse(JSON.stringify(base));
  board.actions.push({ at: now - 60000, actor: 'scheduler', type: 'plugin-boot', codeMtime: diskMtime - 60000 });
  writeBoard(board);
  __autoReload(board, now);
  ok(reloads(readBoard()).length === 0, '只新 1 分钟 → 不重载');
}

/* ③ 一小时内第二次 → 节流 */
{
  const now = Date.now() + 10 * 60000;
  const board = JSON.parse(JSON.stringify(base));
  board.actions.push({ at: now - 40 * 60000, actor: 'scheduler', type: 'plugin-boot', codeMtime: diskMtime - 40 * 60000 });
  board.sched.autoReloadAt = now - 10 * 60000; // 10 分钟前刚试过
  writeBoard(board);
  __autoReload(board, now);
  ok(reloads(readBoard()).length === 0, '一小时内第二次 → 被节流');
}

/* ④ 失败到上限 → 停手 */
{
  const now = Date.now() + 20 * 60000;
  const board = JSON.parse(JSON.stringify(base));
  board.actions.push({ at: now - 40 * 60000, actor: 'scheduler', type: 'plugin-boot', codeMtime: diskMtime - 40 * 60000 });
  board.sched.autoReloadFails = 2;
  writeBoard(board);
  __autoReload(board, now);
  ok(reloads(readBoard()).length === 0, '失败 2 次后不再尝试');
}

/* ⑤ schedTick 也会调它（不是只存在于一个没人调的函数里） */
ok(/autoReloadIfStale\(board, now\);/.test(src), 'schedTick 里真的调了 autoReloadIfStale');
ok(/reload-auto/.test(src) && /reload-auto-failed/.test(src), '两种留痕都在源码里');

/* ⑥ f-624 真机复现：板上的 autoReloadAt 被并发写者整份覆盖抹掉后，仍然只允许一次
      —— 两次 tick 之间把账本重写成「没有 autoReloadAt」的版本（模拟另一个写者最后写赢）。 */
{
  const now = Date.now() + 30 * 60000;
  const board = JSON.parse(JSON.stringify(base));
  board.actions.push({ at: now - 40 * 60000, actor: 'scheduler', type: 'plugin-boot', codeMtime: diskMtime - 40 * 60000 });
  writeBoard(board);
  __tick(now);
  const first = reloads(readBoard()).length;
  // 模拟并发写者：把 autoReloadAt 抹掉后整份覆盖
  const clobbered = readBoard();
  delete clobbered.sched.autoReloadAt;
  writeBoard(clobbered);
  __tick(now + 10000);
  __tick(now + 70000);
  const afterClobber = reloads(readBoard()).length;
  ok(first === 1, '第一次 tick 触发 1 次', String(first));
  ok(afterClobber === 1, '板上节流键被抹掉后，进程内节流仍然只允许 1 次（真机 70 秒 3 次那个 bug）', `实际 ${afterClobber}`);
}

/* ⑦ f-644：长命进程不许「2 次后永久放弃」。真机现象：同一进程里尝试过 2 次后，
     磁盘陈旧 27 分钟、过了 15 分钟窗口 68 分钟都毫无动作。
     ⚠️ 与 f-632 的闸合起来才是完整口径：**同一 (磁盘@载入) pair 30 分钟只试一次、每小时最多 3 次**。
     所以这里用 31 分钟的间隔（能过 pair 闸），断言「过了 2 次之后仍然会重试」，而不是「每 16 分钟都能重试」
     —— 后者与 f-632 的熔断直接冲突，第一版就是这么写红了两条。 */
{
  const start = Date.now() + 6 * 3600 * 1000;
  const board = JSON.parse(JSON.stringify(base));
  board.actions.push({ at: start - 40 * 60000, actor: 'scheduler', type: 'plugin-boot', codeMtime: diskMtime - 40 * 60000 });
  writeBoard(board);
  let fired = 0;
  for (let i = 0; i < 4; i += 1) {
    __tick(start + i * 31 * 60000);
    const cur = readBoard();
    if (reloads(cur).length > fired) fired = reloads(cur).length;
    delete cur.sched.autoReloadAt;
    delete cur.sched.autoReloadPairDisk;
    delete cur.sched.autoReloadHourAt;
    delete cur.sched.autoReloadCount;
    writeBoard(cur);
  }
  ok(fired >= 3, '过了 2 次后仍会重试（31 分钟间隔，4 次里至少 3 次；不再 2 次自锁）', `实际 ${fired}`);
}
{
  const now = Date.now() + 9 * 3600 * 1000;
  const before = reloads(readBoard()).length;
  __tick(now);
  __tick(now + 16 * 60000);
  const n = reloads(readBoard()).length - before;
  // f-632：同一 pair 30 分钟内只试一次 —— 16 分钟内的第二次必须被挡住。
  ok(n <= 1, '同一 pair 30 分钟内不会重复重载（16 分钟内的第二次被挡）', `实际 ${n}`);
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);

