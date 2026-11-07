/**
 * f-687 单测：doctor 的七品质结果必须落得住（quality / qualityAt / doctorErr）。
 *
 * 现场（2026-11-08 03:57 实测真账本）：`sched.doctorAt = doctorTriedAt = 1794081463946`，
 * 但 `qualityAt`、`quality`、`doctorErr` **全部缺失** —— 报告只能写「尝试过但没留下结果」，
 * 读的人分不清「没跑」和「跑了没存」。
 *
 * 判据（真函数，四条写路径各一条）：
 *  ① `doctorTick` 写进内存的 quality/qualityAt，经一次 `saveBoard` + `loadBoard` 仍在（主路径）；
 *  ② `schedCfg`（快照重建 / POST /sched 的白名单）带这三个键（不带就被抹）；
 *  ③ `mergeSchedFromDisk` 带这三个键，且「qualityAt 更新者胜」；
 *  ④ `mergeSchedAppendOnly`（写盘边界）同样按 qualityAt 保留较新的一份；
 *  ⑤ 旧快照（磁盘上 qualityAt 更旧）不会把新结果盖回去。
 *
 * 跑法：node test/doctor-persist.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-doctor-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');
process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, `index-doctor-${process.pid}.mjs`);
fs.writeFileSync(
  copyPath,
  `${src}
export { doctorTick as __doctor, saveBoard as __save, loadBoard as __load, schedCfg as __cfg,
  mergeSchedFromDisk as __mergeDisk, mergeSchedAppendOnly as __mergeAppend, qualitySnapshot as __q };
`,
  'utf8',
);
const { __doctor, __save, __load, __cfg, __mergeDisk, __mergeAppend, __q } = await import(
  pathToFileURL(copyPath).href
);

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
const seed = {
  version: 1,
  seq: 5,
  items: [
    {
      id: 'f-1',
      title: 't',
      status: 'open',
      lane: 'auto',
      origin: 'machine',
      createdAt: now - 3600000,
      updatedAt: now - 600000,
      plan: [],
      notes: [],
    },
  ],
  directions: [],
  actions: [],
  sched: { enabled: true, jobs: [], runs: {}, seen: {}, lastTick: 0 },
};
fs.writeFileSync(boardFile, JSON.stringify(seed), 'utf8');

/* ① 主路径：doctorTick → saveBoard → loadBoard */
{
  const board = __load();
  const before = Number(board.sched && board.sched.doctorAt);
  __doctor(board, now + 1000); // 距上次 6h 才跑；这里用「未来时间」绕过节流
  ok(Boolean(board.sched && typeof board.sched.quality === 'object' && board.sched.quality), 'doctorTick 在内存里写了 quality');
  ok(Number(board.sched.qualityAt) > 0, 'doctorTick 在内存里写了 qualityAt', String(board.sched.qualityAt));
  __save(board);
  const reread = __load();
  const s = reread.sched || {};
  ok(Boolean(s.quality && typeof s.quality === 'object'), 'saveBoard 后 quality 仍在', JSON.stringify(s.quality));
  ok(Number(s.qualityAt) > 0, 'saveBoard 后 qualityAt 仍在', String(s.qualityAt));
  ok('doctorErr' in s, 'saveBoard 后 doctorErr 键仍在（空串也算写过了）', JSON.stringify(s.doctorErr));
  void before;
}

/* ② schedCfg 白名单 */
{
  const cfg = __cfg({ sched: { qualityAt: 123, quality: { a: 1 }, doctorErr: 'boom' } });
  ok(Number(cfg.qualityAt) === 123, 'schedCfg 带 qualityAt', String(cfg.qualityAt));
  ok(cfg.quality && Number(cfg.quality.a) === 1, 'schedCfg 带 quality', JSON.stringify(cfg.quality));
  ok(cfg.doctorErr === 'boom', 'schedCfg 带 doctorErr', String(cfg.doctorErr));
}

/* ③ mergeSchedFromDisk：qualityAt 更新者胜 */
{
  fs.writeFileSync(
    boardFile,
    JSON.stringify({ ...seed, sched: { ...seed.sched, qualityAt: 500, quality: { old: true }, doctorErr: 'old' } }),
    'utf8',
  );
  const outNew = __mergeDisk({ seen: {}, autoDay: null, lastDirectionAt: 0, qualityAt: 900, quality: { fresh: true }, doctorErr: '' });
  ok(Number(outNew.qualityAt) === 900 && outNew.quality && outNew.quality.fresh === true, '内存更新 → 用内存那份', JSON.stringify(outNew.quality));
  const outOld = __mergeDisk({ seen: {}, autoDay: null, lastDirectionAt: 0, qualityAt: 100, quality: { stale: true }, doctorErr: 'x' });
  ok(Number(outOld.qualityAt) === 500 && outOld.quality && outOld.quality.old === true, '磁盘更新 → 用磁盘那份', JSON.stringify(outOld.quality));
  ok(outOld.doctorErr === 'old', 'doctorErr 跟着较新那份走', String(outOld.doctorErr));
}

/* ④ 写盘边界：mergeSchedAppendOnly 也按 qualityAt 保留较新 */
{
  const target = { sched: { qualityAt: 100, quality: { stale: true }, doctorErr: '' } };
  __mergeAppend(target, { qualityAt: 700, quality: { fresh: true }, doctorErr: 'new' });
  ok(Number(target.sched.qualityAt) === 700 && target.sched.quality.fresh === true, '写盘边界：磁盘较新 → 采用磁盘那份', JSON.stringify(target.sched.quality));
  const target2 = { sched: { qualityAt: 900, quality: { mine: true }, doctorErr: '' } };
  __mergeAppend(target2, { qualityAt: 700, quality: { old: true }, doctorErr: 'old' });
  ok(Number(target2.sched.qualityAt) === 900 && target2.sched.quality.mine === true, '写盘边界：内存较新 → 不被旧快照盖回', JSON.stringify(target2.sched.quality));
}

/* ⑤ qualitySnapshot 本身是纯函数（不变式：不写盘、不改 board.sched） */
{
  const b = __load();
  const before = JSON.stringify(b.sched);
  const snap = __q(b, now);
  ok(snap && typeof snap === 'object', 'qualitySnapshot 返回对象');
  ok(JSON.stringify(b.sched) === before, 'qualitySnapshot 不改 sched（纯函数）');
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed`);
