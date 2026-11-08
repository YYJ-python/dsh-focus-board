/**
 * f-710 单测：恢复判据脚本的 exit 3 = 「未判，稍后再跑」，不能被当成失败。
 *
 * 实证：08:42 报告写「可自动解封：跑了 1 条，通过 0 条 —— f-627 exit 3」，而 f-627 的判据里
 * 明写「0=5/5 PASS / 1=有红 / 3=未判需 08:20 再跑」—— 「过会儿再来」这条指令没有落地：
 * 旧代码 `code !== 0 → continue`，然后等 30 分钟节流，也不记「几点该重跑」。
 *
 * 判据（注入 run，直接调 restoreProbeTick）：
 *   ① code 3 → 不解锁、不记失败，写进 `sched.restoreRetry[id]`（dueAt = now + 20min），ran 里 state='retry'；
 *   ② 到点后**不受 30 分钟节流限制**能再跑（第二次给 0 → 解锁，retry 记录被清）；
 *   ③ code 1 → state='fail'，不进 retry；
 *   ④ 旧记录（没有 state 字段）报告仍按 code 推断（这里只验 tick 侧契约）。
 *
 * 跑法：node test/restore-retry.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-restore-retry-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-restore-retry-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { restoreProbeTick as __probe, RESTORE_RETRY_CODE as __code, RESTORE_RETRY_MS as __retryMs, RESTORE_PROBE_MS as __probeMs };\n`,
  'utf8',
);
const { __probe, __code, __retryMs, __probeMs } = await import(`${copyPath.href}?t=${Date.now()}`);

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  }
};

const now = Date.now();
const mkBoard = () => ({
  version: 1,
  seq: 1,
  items: [
    {
      id: 'f-x',
      title: '恢复判据测试',
      status: 'blocked',
      lane: 'auto',
      updatedAt: now - 60000,
      notes: [],
      artifacts: [],
      plan: [],
      stall: { owner: 'machine', note: '' },
      next: '恢复判据：`python superassets/tools/check_morning_chain.py`（0=5/5 PASS / 1=有红 / 3=未判需 08:20 再跑）',
    },
  ],
  directions: [],
  sched: { runs: {} },
});

ok(__code === 3, '常量：未判码是 3', String(__code));
ok(__retryMs === 20 * 60 * 1000, '常量：重跑间隔 20 分钟', String(__retryMs));
ok(__probeMs === 30 * 60 * 1000, '常量：常规节流 30 分钟', String(__probeMs));

// ① code 3 → retry
{
  const board = mkBoard();
  const result = __probe(board, now, { run: () => ({ code: 3, detail: '未判' }) });
  const ran = (board.sched.restoreProbe || {}).ran || [];
  ok(result && result.unlocked.length === 0, '未判：不解锁', JSON.stringify(result && result.unlocked));
  ok(ran[0] && ran[0].state === 'retry', '未判：ran 里 state=retry', JSON.stringify(ran[0] && ran[0].state));
  ok(board.items[0].status === 'blocked', '未判：条目仍是 blocked', board.items[0].status);
  const retry = (board.sched.restoreRetry || {})['f-x'] || {};
  ok(Number(retry.dueAt) === now + __retryMs, '未判：写进 restoreRetry 且 dueAt=+20min', String(retry.dueAt));
}

// ② 到点后不受节流限制，能再跑；code 0 → 解锁且清 retry
{
  const board = mkBoard();
  board.sched.restoreProbeAt = now - 60 * 1000; // 1 分钟前刚跑过（正常会被 30 分钟节流挡住）
  board.sched.restoreRetry = { 'f-x': { at: now - __retryMs - 1000, dueAt: now - 1000, script: 'x.py' } };
  const skipped = __probe(board, now, { run: () => ({ code: 0 }) });
  ok(skipped !== null, '到点重跑：没被 30 分钟节流挡住', String(skipped));
  ok(board.items[0].status === 'open', '到点重跑：code 0 → 解锁为 open', board.items[0].status);
  ok(!(board.sched.restoreRetry || {})['f-x'], '到点重跑：retry 记录被清');
  const ran = (board.sched.restoreProbe || {}).ran || [];
  ok(ran[0] && ran[0].state === 'pass', '到点重跑：state=pass', JSON.stringify(ran[0] && ran[0].state));
}

// ③ code 1 → fail，不进 retry
{
  const board = mkBoard();
  const result = __probe(board, now, { run: () => ({ code: 1, detail: '有红' }) });
  const ran = (board.sched.restoreProbe || {}).ran || [];
  ok(result && result.unlocked.length === 0, '失败：不解锁');
  ok(ran[0] && ran[0].state === 'fail', '失败：state=fail', JSON.stringify(ran[0] && ran[0].state));
  ok(!(board.sched.restoreRetry || {})['f-x'], '失败：不写 retry 记录');
}

// ④ 未到点的 retry 不触发重跑（节流仍生效）
{
  const board = mkBoard();
  board.sched.restoreProbeAt = now - 60 * 1000;
  board.sched.restoreRetry = { 'f-x': { at: now - 1000, dueAt: now + __retryMs, script: 'x.py' } };
  const skipped = __probe(board, now, { run: () => ({ code: 0 }) });
  ok(skipped === null, '未到点：仍按 30 分钟节流跳过', String(skipped));
}

console.log(`\n${pass} passed`);
