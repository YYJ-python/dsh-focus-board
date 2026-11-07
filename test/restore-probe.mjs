/**
 * f-667 单测：blocked+owner=machine 的「恢复判据」只认**只读审计脚本**，真跑一次，exit 0 = 解锁。
 *
 * 现场（2026-11-08 03:04 实测）：blocked+auto+machine 共 5 条（f-666/f-636/f-627/f-626/f-6），
 * 其中 2 条（f-666/f-627）的 next 里就写着 `python superassets/tools/check_morning_chain.py`，
 * 但没有任何调度在定时跑它 —— 只能等人点、或等某轮会话顺手看一眼。
 *
 * 判据（7 组）：
 *  ① exit 0 → 解回 open、stall 清空、next 前缀写明「恢复判据通过」、idle 代次清零、留痕 restore-passed；
 *  ② exit≠0 → 保持 blocked、stall 不动、留痕 restore-failed（带 code）；
 *  ③ 只跑白名单目录下 check_/probe_/verify_/audit_ 开头的脚本；
 *  ④ 有副作用的命令不跑：`prod_ops.py deploy` / 裸 `psql` / `curl` 一律抽不出来；
 *  ⑤ 非 machine / 非 auto / 非 blocked 的条目一个都不碰；
 *  ⑥ 30 分钟节流，且节流键与结果键必须进两处 sched 白名单（否则每 tick 被抹，形同虚设）；
 *  ⑦ 每轮最多跑 2 条（不许一个 tick 把整库脚本全跑一遍）。
 *
 * 跑法：node test/restore-probe.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-restore-'));
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });
const boardFile = path.join(fbDir, 'board.json');

process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, 'index-restore.mjs');
fs.writeFileSync(
  copyPath,
  `${src}\nexport { restoreProbeTick as __probe, restoreScriptOf as __scriptOf, mergeSchedFromDisk as __merge, schedCfg as __cfg };\n`,
  'utf8',
);
const { __probe, __scriptOf, __merge, __cfg } = await import(pathToFileURL(copyPath).href);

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
const mk = (id, next, opts = {}) => ({
  id,
  title: id,
  status: opts.status || 'blocked',
  lane: opts.lane || 'auto',
  origin: 'machine',
  directionId: 'd-18',
  next,
  stall: opts.stall === undefined ? { owner: 'machine', note: '' } : opts.stall,
  updatedAt: now - 3600 * 1000,
  notes: [],
  plan: [],
});
const write = (items, sched = {}) =>
  fs.writeFileSync(
    boardFile,
    JSON.stringify({ seq: 900, items, directions: [], actions: [], sched: { enabled: true, jobs: [], runs: {}, seen: {}, ...sched } }, null, 2),
    'utf8',
  );
const read = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const byType = (b, t) => (b.actions || []).filter((a) => a.type === t);

/* ① exit 0 → 解锁 */
{
  write([mk('f-1', '08:05 后跑 `python superassets/tools/check_morning_chain.py`（0=PASS）')]);
  const b = read();
  const calls = [];
  const res = __probe(b, now, { run: (script) => (calls.push(script), { code: 0, detail: '' }) });
  const after = b.items.find((i) => i.id === 'f-1');
  ok(calls.length === 1 && calls[0] === 'superassets/tools/check_morning_chain.py', '抽到白名单脚本并跑了一次', JSON.stringify(calls));
  ok(res.unlocked.length === 1 && res.unlocked[0] === 'f-1', 'exit 0 → 解锁', JSON.stringify(res.unlocked));
  ok(after.status === 'open', '解回 open', after.status);
  ok(after.stall === null, 'stall 清空', JSON.stringify(after.stall));
  ok(/^恢复判据通过（.*exit 0，机器自动解锁）：/.test(String(after.next)), 'next 前缀写明「恢复判据通过」', String(after.next).slice(0, 40));
  ok(Number((b.sched.runs || {})['f-1'].autoIdle) === 0, 'idle 代次清零（不清会被立刻再判空转）');
  ok(byType(b, 'restore-passed').length === 1, '留痕 restore-passed');
}

/* ② exit≠0 → 保持 blocked */
{
  write([mk('f-2', '判据：node plugins/dsh-focus-board/scripts/check-super-sticky.mjs')]);
  const b = read();
  __probe(b, now, { run: () => ({ code: 1, detail: '有违规 2 次' }) });
  const after = b.items.find((i) => i.id === 'f-2');
  ok(after.status === 'blocked', 'exit≠0 → 仍是 blocked', after.status);
  ok(after.stall && after.stall.owner === 'machine', 'stall 不动', JSON.stringify(after.stall));
  const failed = byType(b, 'restore-failed');
  ok(failed.length === 1 && Number(failed[0].ran[0].code) === 1, '留痕 restore-failed 且带 code', JSON.stringify(failed[0] && failed[0].ran));
}

/* ③+④ 只认白名单目录的只读审计脚本 */
{
  ok(__scriptOf('`python superassets/tools/check_d23.py`') === 'superassets/tools/check_d23.py', '抽 check_*.py');
  ok(__scriptOf('node plugins/dsh-focus-board/scripts/verify_brand_allocation_windows.py') === 'plugins/dsh-focus-board/scripts/verify_brand_allocation_windows.py', '抽 scripts/verify_*');
  ok(__scriptOf('python superassets/tools/prod_ops.py deploy --projects supertune') === '', 'prod_ops.py deploy 不许被抽出来（有副作用）');
  ok(__scriptOf('psql -c "select 1"') === '', '裸 psql 不许被抽出来');
  ok(__scriptOf('curl -s http://x/api/v1/ops/deploy') === '', 'curl 不许被抽出来');
  ok(__scriptOf('python superassets/tools/refresh_products_data.py') === '', '非 check/probe/verify/audit 前缀不跑（etl 会写库）');
  ok(__scriptOf('python other/dir/check_x.py') === '', '白名单目录之外不跑');
}

/* ⑤ 只碰 blocked + auto + machine */
{
  write([
    mk('f-open', 'python superassets/tools/check_a.py', { status: 'open' }),
    mk('f-human', 'python superassets/tools/check_a.py', { stall: { owner: 'human', note: '' } }),
    mk('f-lane', 'python superassets/tools/check_a.py', { lane: 'human' }),
    mk('f-ok', 'python superassets/tools/check_a.py'),
  ]);
  const b = read();
  const calls = [];
  __probe(b, now, { run: (s) => (calls.push(s), { code: 0, detail: '' }) });
  ok(calls.length === 1, '只跑 blocked+auto+machine 的那一条', String(calls.length));
  ok(b.items.find((i) => i.id === 'f-open').status === 'open', '不动 open 条目');
  ok(b.items.find((i) => i.id === 'f-human').status === 'blocked', '不动等人的条目');
}

/* ⑥ 节流 + 双白名单 */
{
  write([mk('f-3', 'python superassets/tools/check_b.py')]);
  const b = read();
  __probe(b, now, { run: () => ({ code: 1, detail: '' }) });
  ok(Number(b.sched.restoreProbeAt) === now, '落 restoreProbeAt');
  const again = __probe(b, now + 60 * 1000, { run: () => ({ code: 0, detail: '' }) });
  ok(again === null, '30 分钟内第二次被节流（返回 null）');
  const merged = __merge({ seen: {}, autoDay: null, lastDirectionAt: 0, restoreProbeAt: 4321, restoreProbe: { at: 4321, ran: [] } });
  ok(Number(merged.restoreProbeAt) === 4321 && Number(merged.restoreProbe.at) === 4321, 'mergeSchedFromDisk 带 restoreProbe/At', JSON.stringify(merged.restoreProbe));
  const cfg = __cfg({ sched: { restoreProbeAt: 99, restoreProbe: { at: 99, ran: [] } } });
  ok(Number(cfg.restoreProbeAt) === 99 && Number(cfg.restoreProbe.at) === 99, 'schedCfg 带 restoreProbe/At', JSON.stringify(cfg.restoreProbe));
}

/* ⑦ 每轮最多 2 条 */
{
  write([
    mk('f-a', 'python superassets/tools/check_a.py'),
    mk('f-b', 'python superassets/tools/check_b.py'),
    mk('f-c', 'python superassets/tools/check_c.py'),
  ]);
  const b = read();
  const calls = [];
  __probe(b, now, { run: (s) => (calls.push(s), { code: 1, detail: '' }) });
  ok(calls.length === 2, '一个 tick 最多跑 2 条', String(calls.length));
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
