/**
 * f-716：自动重载的熔断不该误伤并行提交。
 *
 * 现场（09:39）：`hour-cap：attemptsInHour=3` 之后熔断，磁盘比载入旧 8 分钟没人管，
 * 报告还喊「请手工跑 node scripts/reload-plugin.mjs --apply」—— 把机器能自干的活推给人。
 *
 * 判据（4 组）：
 *  ① 同一 (磁盘, 载入) 组合试满 2 次、且**不算太陈旧** → pair-cap 拦下；
 *  ② 换了新磁盘版本（pair 不同）→ 不共用配额，照常放行；
 *  ③ 陈旧 > 20 分钟且同 pair 已试满 → override 一次（reload-override + reload-auto）；
 *  ④ 报告文案里不再出现「请手工跑」。
 *
 * 两个容易踩的坑（本文件已处理）：
 *  - 插件算「磁盘 mtime」取的是**自己那份模块文件**的 mtime（import.meta.url）→ 基准必须用 test/.tmp 副本；
 *  - `AUTO_RELOAD_ATTEMPT_AT` 是**进程级**节流，所以各用例的时间必须各自 +20 分钟，否则后一例被前一例挡掉。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-breaker-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');

process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, 'index-breaker.mjs');
fs.writeFileSync(copyPath, `${src}\nexport { autoReloadIfStale as __autoReload };\n`, 'utf8');
const { __autoReload } = await import(pathToFileURL(copyPath).href);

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

const diskMtime = Math.round(fs.statSync(copyPath).mtimeMs);
const t0 = Date.now();
const types = (b) => (b.actions || []).map((a) => a.type);

const run = ({ at, loadedAgoMin, pairDisk = diskMtime, tries = 2, pairLoadedAgoMin = loadedAgoMin }) => {
  const board = {
    items: [],
    directions: [],
    actions: [{ at: at - 60 * 60000, type: 'plugin-boot', codeMtime: diskMtime - loadedAgoMin * 60000 }],
    sched: {
      autoReloadAt: at - 30 * 60000,
      autoReloadPairKey: `${pairDisk}@${diskMtime - pairLoadedAgoMin * 60000}`,
      autoReloadPairTries: tries,
      autoReloadHourAt: at - 30 * 60000,
    },
  };
  fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
  __autoReload(JSON.parse(fs.readFileSync(boardFile, 'utf8')), at);
  return JSON.parse(fs.readFileSync(boardFile, 'utf8'));
};

/* ① 同 pair 试满 2 次、只陈旧 10 分钟 → pair-cap */
{
  const after = run({ at: t0, loadedAgoMin: 10 });
  ok(types(after).includes('reload-skip'), '同 pair 满 2 次 → 记 reload-skip', types(after).join(','));
  const skip = (after.actions || []).filter((a) => a.type === 'reload-skip').slice(-1)[0];
  ok(skip && skip.reason === 'pair-cap', 'skip reason = pair-cap', String(skip && skip.reason));
  ok(!types(after).includes('reload-auto'), '这次没有 spawn');
}

/* ② 换了新磁盘版本（pair 不同）→ 照常放行 */
{
  const at = t0 + 20 * 60000;
  const after = run({ at, loadedAgoMin: 10, pairDisk: diskMtime - 5 * 60000, pairLoadedAgoMin: 10 });
  ok(types(after).includes('reload-auto'), '换新版本后照常触发 reload-auto', types(after).join(','));
}

/* ③ 陈旧 25 分钟且同 pair 已满 → override */
{
  const at = t0 + 40 * 60000;
  const after = run({ at, loadedAgoMin: 25 });
  ok(types(after).includes('reload-override'), '陈旧 25 分钟 → 记 reload-override', types(after).join(','));
  ok(types(after).includes('reload-auto'), 'override 之后确实 spawn 了');
}

/* ④ 报告里不再出现「请手工跑」 */
{
  const report = fs.readFileSync(path.join(repo, 'scripts', 'sched-report.mjs'), 'utf8');
  ok(!report.includes('请手工跑'), '报告文案里没有「请手工跑」');
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
