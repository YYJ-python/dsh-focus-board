/**
 * f-546 单测：超焦不许被 auto-idle-stop 停死。
 *
 * 真机故障（2026-11-07）：f-539（人工指定的超焦）18:40:13 被 `auto-idle-stop` 打成 blocked，
 * 之后因为调度只推 open/doing 而再也不进队列 —— 等于「最该被推进的那条」被自己的刹车停死。
 * d-20 的原话是「无冷静期、零等待，一路推进到解决」。
 *
 * 跑法：node test/super-idle.mjs（纯函数，不碰账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-super-idle-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-super-idle-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(copyPath, `${src}\nexport { idleStopDecision as __decide, AUTO_IDLE_STOP as __AUTO, SUPER_IDLE_STOP as __SUPER, schedTick as __tick, itemSubstanceSig as __sig };\n`, 'utf8');
const { __decide, __AUTO, __SUPER, __tick, __sig } = await import(copyPath.href);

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

/* 1) 普通机机条目：到 5 轮才停（刹车照旧） */
ok(__AUTO === 5 && __SUPER === 10, `阈值：普通 ${__AUTO} / 超焦 ${__SUPER}`);
let d = __decide(false, 4);
ok(d.stop === false && d.switchRoute === false, '普通条目 idle=4：不停');
d = __decide(false, 5);
ok(d.stop === true, '普通条目 idle=5：停（原刹车不变）');

/* 2) 超焦：5~9 轮换路子，不 block */
d = __decide(true, 4);
ok(d.stop === false && d.switchRoute === false, '超焦 idle=4：还没到，继续推');
d = __decide(true, 5);
ok(d.stop === false && d.switchRoute === true, '超焦 idle=5：**不 block**，改换路子');
d = __decide(true, 9);
ok(d.stop === false && d.switchRoute === true, '超焦 idle=9：仍在换路子');

/* 3) 超焦：到 10 轮才允许停 */
d = __decide(true, 10);
ok(d.stop === true, '超焦 idle=10：才允许停');
ok(d.limit === __SUPER, `判据里带回阈值（实得 ${d.limit}）`);

/* 4) 退避：换路子要退避而不是原地立刻再推（backoffOf 在 schedTick 里，这里用静态断言钉住口径） */
ok(/const switchGapMs = backoffOf\(item, idle\);/.test(src), '换路子用 backoffOf(item, idle) 算间隔（不是立刻重推）');
// f-565：换路子不能把卡住计数清零 —— 清零会让「换路子→重派→只写 note 又算空转」把 idle 打回 1，
// 实测 f-541 在 1→2→3→1→2→3 打转 12 轮、退避永远升不上去。只有实质进展（f-563）才归零。
ok(
  /autoIdle: Math\.max\(Number\(run\.autoIdle \|\| 0\), idle\)/.test(src),
  '换路子保留 idle（不清零，卡住计数跨换路子累积）',
);
ok(
  !/autoIdle: 0, autoNextAt: now \+ switchGapMs/.test(src),
  '旧写法「换路子后 idle 归零」已被移除（防止回归）',
);
ok(/base \* Math\.pow\(2,/.test(src) && /AUTO_BACKOFF_MAX_MIN = 60/.test(src), '退避口径仍是 base×2^idle、封顶 60 分钟');

/* 5) 静态落点：分支真的接上了 + 有留痕 */
ok(/idleStopDecision\(isSuperItem, idle\)/.test(src), 'schedTick 分支用 idleStopDecision 判');
ok(/logAction\(board, 'scheduler', 'super-idle-switch'/.test(src), '换路子要留痕 super-idle-switch');
ok(/owner: 'machine'/.test(src) && /超焦连 \$\{idle\} 轮无产出/.test(src), '到 10 轮停下时写 stall=machine + 说明');

/* 6) 真 schedTick：超焦到「换路子」档时，卡住计数不许被打回 1（f-565 实证 f-541 的 1→2→3 打转） */
{
  const now = Date.now();
  const item = {
    id: 'f-s',
    title: '超焦测试',
    status: 'open',
    lane: 'auto',
    directionId: 'd-t',
    sessionId: 'session-s',
    createdAt: now - 3600000,
    updatedAt: now - 780000,
    plan: [{ title: '第一步', state: 'todo' }],
    notes: [],
    conclusion: '',
    artifacts: [],
  };
  const board = {
    version: 1,
    seq: 1,
    items: [item],
    directions: [{ id: 'd-t', title: '测试方向', enabled: true, workspace: process.cwd() }],
    sched: {
      enabled: true,
      jobs: [],
      superFocus: { id: 'f-s', by: 'human' },
      runs: {
        'f-s': {
          autoRounds: 1,
          autoIdle: 5, // 已到「换路子」档
          autoGeneration: 0,
          autoSentAt: now - 13 * 60000,
          autoNextAt: 0,
          autoUpdatedAt: Number(item.updatedAt || 0),
          autoSig: __sig(item),
        },
      },
      autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 },
      lastTick: 0,
    },
    actions: [],
  };
  const boardFile = path.join(home, 'focus-board', 'board.json');
  fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
  __tick(now);
  const after = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  const run = after.sched.runs['f-s'] || {};
  ok(Number(run.autoIdle) >= 5, `换路子后 idle 不降（实际 ${run.autoIdle}，旧代码会变 0）`);
}

console.log(`\n${pass} passed`);
