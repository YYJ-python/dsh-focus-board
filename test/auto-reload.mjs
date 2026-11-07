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
  ok(Number(hits[0] && hits[0].staleMin) === 30, 'reload-auto 带 staleMin=30', String(hits[0] && hits[0].staleMin));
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

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
