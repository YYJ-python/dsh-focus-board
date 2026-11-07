/**
 * f-563 单测：空转口径只认「实质进展」。
 *
 * 症状：`index.js` 原来用 `rewritten = item.updatedAt > run.autoUpdatedAt` 判「这一轮有进展」，
 * 而写一条 note 同样刷新 updatedAt —— 于是「只写 note 不改状态」的空转轮把自己洗白，
 * 有效轮次率虚高（sched-report 实测 3%，样本 f-551/f-541 全是这种）。
 *
 * 判据：
 *   ① 只有 notes / updatedAt 变 → noteOnly=true、substantive=false（记空转，kind=note-only）；
 *   ② status / plan / conclusion / artifacts / rollback / stall.owner 任一变 → substantive=true；
 *   ③ 老 run 没有 autoSig（升级前数据）→ 退回旧口径，避免把历史条目全判成空转；
 *   ④ 什么都没动 → noteOnly=false、substantive=false（记 no-write）。
 *
 * 跑法：node test/waste-substantive.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-subst-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-waste-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\n` +
    'export { autoProgressOf as __progress, itemSubstanceSig as __sig, pushWasteNoop as __push, schedTick as __tick };\n',
  'utf8',
);

const { __progress, __sig, __push, __tick } = await import(`${copyPath.href}?t=${Date.now()}`);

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

const base = () => ({
  id: 'f-t',
  title: '测试条目',
  status: 'open',
  lane: 'auto',
  updatedAt: 1000,
  plan: [{ title: '第一步', state: 'todo' }],
  notes: [],
  conclusion: '',
  artifacts: [],
});
const runOf = (item) => ({ autoRounds: 1, autoUpdatedAt: 1000, autoSig: __sig(item) });

// ① 只写 note
{
  const before = base();
  const run = runOf(before);
  const after = { ...before, updatedAt: 2000, notes: [{ at: 2000, text: '本轮空转' }] };
  const p = __progress(after, run);
  ok(p.rewritten === true, '只写 note：rewritten=true');
  ok(p.substantive === false, '只写 note：substantive=false（不算进展）');
  ok(p.noteOnly === true, '只写 note：noteOnly=true（该记 note-only）');
}

// ④ 什么都没动
{
  const item = base();
  const p = __progress(item, runOf(item));
  ok(p.rewritten === false && p.noteOnly === false, '什么都没动：rewritten=false、noteOnly=false');
  ok(p.substantive === false, '什么都没动：substantive=false（记 no-write）');
}

// ② 各类实质字段
const substantiveCases = [
  ['status 变 open→doing', (i) => ({ ...i, status: 'doing', updatedAt: 2000 })],
  ['plan 步骤 todo→done', (i) => ({ ...i, plan: [{ title: '第一步', state: 'done' }], updatedAt: 2000 })],
  ['conclusion 写上了', (i) => ({ ...i, conclusion: '已修复，见 commit abc1234', updatedAt: 2000 })],
  ['artifacts 多了一条', (i) => ({ ...i, artifacts: ['docs/x.md'], updatedAt: 2000 })],
  ['rollback 补上了', (i) => ({ ...i, rollback: 'git revert abc1234', updatedAt: 2000 })],
  ['stall.owner 变了', (i) => ({ ...i, stall: { owner: 'human', note: '等确认' }, updatedAt: 2000 })],
];
for (const [name, mutate] of substantiveCases) {
  const before = base();
  const p = __progress(mutate(before), runOf(before));
  ok(p.substantive === true, `${name}：substantive=true`);
  ok(p.noteOnly === false, `${name}：noteOnly=false`);
}

// ③ 老 run 没有 autoSig：退回旧口径
{
  const before = base();
  const runOld = { autoRounds: 1, autoUpdatedAt: 1000 }; // 无 autoSig
  const noteOnlyItem = { ...before, updatedAt: 2000, notes: [{ at: 2000, text: 'x' }] };
  const p1 = __progress(noteOnlyItem, runOld);
  ok(p1.substantive === true, '老 run（无 autoSig）：退回旧口径，更新过就算进展（不误杀历史条目）');
  const p2 = __progress(before, runOld);
  ok(p2.substantive === false, '老 run（无 autoSig）且没改：仍判空转');
}

// waste 台账能区分 note-only 与 no-write
{
  let waste = { noop: 0, rounds: 3, recent: [] };
  waste = __push(waste, { itemId: 'f-a', at: 1, kind: 'note-only', idle: 1 });
  waste = __push(waste, { itemId: 'f-b', at: 2, kind: 'no-write', idle: 1 });
  const kinds = waste.recent.map((r) => r.kind).sort().join(',');
  ok(kinds === 'no-write,note-only', `waste 明细保留两类 kind（实际 ${kinds}）`);
  ok(waste.noop === 2, '两类都计入 noop 总数');
}

// ---- E2E：真 schedTick 跑一次，只写 note 的轮次必须记成 note-only ----
const now = Date.now();
const e2eItem = {
  id: 'f-e2e',
  title: 'E2E 条目',
  status: 'open',
  lane: 'auto',
  directionId: 'd-t',
  sessionId: 'session-e2e',
  updatedAt: now - 6 * 60000,
  plan: [{ title: '第一步', state: 'todo' }],
  notes: [],
  conclusion: '',
  artifacts: [],
};
const boardPath = path.join(home, 'focus-board', 'board.json');
const writeBoard = (item, run) =>
  fs.writeFileSync(
    boardPath,
    JSON.stringify(
      {
        version: 1,
        seq: 1,
        items: [item],
        directions: [{ id: 'd-t', title: '测试方向', enabled: true, workspace: process.cwd() }],
        sched: {
          enabled: true,
          jobs: [],
          runs: { [item.id]: run },
          autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 },
          lastTick: 0,
          superFocus: null,
        },
        actions: [],
      },
      null,
      2,
    ),
    'utf8',
  );
const readBoard = () => JSON.parse(fs.readFileSync(boardPath, 'utf8'));

// 场景 A：上一轮派出去了，回来只写了一条 note（指纹没变）
{
  const runBase = {
    autoRounds: 1,
    autoIdle: 0,
    autoGeneration: 0,
    autoSentAt: now - 5 * 60000,
    autoNextAt: 0,
    autoUpdatedAt: now - 6 * 60000,
    autoSig: __sig(e2eItem),
  };
  writeBoard({ ...e2eItem, updatedAt: now - 60000, notes: [{ at: now - 60000, text: '本轮只写了 note' }] }, runBase);
  __tick(now);
  const after = readBoard();
  const last = (after.sched.waste?.recent || []).filter((r) => r.itemId === 'f-e2e').slice(-1)[0];
  ok(Boolean(last), 'E2E：tick 后出现该条的空转样本');
  ok(last && last.kind === 'note-only', `E2E：只写 note 记成 note-only（实际 ${last && last.kind}）`);
  ok(Number(after.sched.runs['f-e2e'].autoIdle) === 1, 'E2E：idle 照常 +1（没被 note 洗白）');
}

// 场景 B：这一轮改了 status（实质进展）→ 不留空转样本，且被正常派发
{
  const runBase = {
    autoRounds: 1,
    autoIdle: 2,
    autoGeneration: 0,
    autoSentAt: now - 5 * 60000,
    autoNextAt: 0,
    autoUpdatedAt: now - 6 * 60000,
    autoSig: __sig(e2eItem),
  };
  const before = (readBoard().sched.waste?.noop) || 0;
  writeBoard({ ...e2eItem, status: 'doing', updatedAt: now - 60000 }, runBase);
  __tick(now);
  const after = readBoard();
  ok(
    Number(after.sched.runs['f-e2e'].autoIdle) === 0,
    'E2E：实质进展（status 变）后 idle 归零',
  );
  // 新 board 里没有历史 waste，所以这里看「有没有为 f-e2e 记样本」而不是比总数
  const e2eSamples = (after.sched.waste?.recent || []).filter((r) => r.itemId === 'f-e2e');
  ok(e2eSamples.length === 0, 'E2E：实质进展的轮次不记空转样本', `实际 ${e2eSamples.length} 条（before noop=${before}）`);
}

console.log(`\n${pass} passed`);