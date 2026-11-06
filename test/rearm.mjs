/**
 * f-139 单测：把停住的机器条目重新打开时，必须同步清 idle 代次（否则下一轮又被打回）。
 *
 * 跑法：node test/rearm.mjs
 * 约定（skill dsh-plugin-testing）：DSH_HOME 指临时目录，账本写进去，跑完即弃。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rearm-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-rearm-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  updateAction as __update,
  reviveIdleStoppedItems as __revive,
  loadBoard as __load,
  saveBoard as __save,
};
`,
  'utf8',
);
const { __update, __revive, __load, __save } = await import(copyPath.href);

let pass = 0;
const ok = (cond, name) => {
  if (!cond) {
    console.error(`FAIL ${name}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

const now = Date.now();
const item = (id, over = {}) => ({
  id,
  title: `条目 ${id}`,
  status: 'blocked',
  lane: 'auto',
  directionId: 'd-1',
  createdAt: now,
  updatedAt: now,
  notes: [],
  ...over,
});
const seed = (items, runs) => {
  const board = { seq: 0, dirSeq: 0, items, directions: [], sched: { runs }, actions: [] };
  __save(board);
  return board;
};
const staleRun = () => ({ autoIdle: 5, autoGeneration: 9, autoRounds: 3, autoNextAt: now + 3600_000, autoStuck: 'no-answer', lastResult: 'done:host-auto:s1' });
const isCleared = (run) =>
  run && run.autoIdle === 0 && run.autoGeneration === 0 && run.autoRounds === 0 && run.autoNextAt === 0 && run.autoStuck === '';

// 1) focus update：blocked → open 清零四个代次，revives 不被消耗
{
  seed([item('f-1')], { 'f-1': staleRun() });
  const r = __update(__load(), { id: 'f-1', status: 'open' }, now);
  const b = __load();
  ok(r.ok, 'update 成功');
  ok(isCleared(b.sched.runs['f-1']), 'blocked→open：autoIdle/Generation/Rounds/NextAt/Stuck 全清零');
  ok(Number(b.items[0].revives || 0) === 0, '手动重开不消耗 revive 额度');
  ok(b.sched.runs['f-1'].rearmReason === 'manual-reopen', '留痕 manual-reopen');
  ok(b.sched.runs['f-1'].rearmedAt > 0, '记 rearmedAt');
}

// 2) 已经是 open 的条目再 update（只改 note）：不能再清一遍
{
  seed([item('f-1', { status: 'open' })], { 'f-1': { ...staleRun(), autoIdle: 2 } });
  const before = __load().sched.runs['f-1'];
  __update(__load(), { id: 'f-1', note: '只记一笔' }, now);
  const after = __load().sched.runs['f-1'];
  ok(after.autoIdle === before.autoIdle && after.rearmReason === before.rearmReason, 'open 状态下的普通 update 不动计数');
}

// 3) 人机条目（lane=human）重开：不碰调度计数
{
  seed([item('f-2', { lane: 'human' })], { 'f-2': staleRun() });
  __update(__load(), { id: 'f-2', status: 'open' }, now);
  const b = __load();
  ok(b.sched.runs['f-2'].autoIdle === 5, 'lane=human 重开不清机器计数');
}

// 4) 已收尾的机器条目重开（done → open）也要重新武装
{
  seed([item('f-3', { status: 'done' })], { 'f-3': staleRun() });
  __update(__load(), { id: 'f-3', status: 'open' }, now);
  const b = __load();
  ok(isCleared(b.sched.runs['f-3']) && b.sched.runs['f-3'].rearmReason === 'manual-reopen', 'done→open 也重新武装');
}

// 5) 方向轮复活：行为不变，且计 revives 封顶
{
  seed([item('f-4')], { 'f-4': staleRun() });
  const board = __load();
  const revived = __revive(board, 'd-1', now);
  ok(revived.includes('f-4'), 'idle 停住的条目被复活');
  const it = board.items.find((x) => x.id === 'f-4');
  ok(it.status === 'open' && Number(it.revives) === 1, '复活后 status=open、revives+1');
  ok(isCleared(board.sched.runs['f-4']) && String(board.sched.runs['f-4'].rearmReason).startsWith('direction:'), '复活走同一个清零函数并留 direction 原因');
}

// 6) 复活封顶与「不是 idle 停的」不复活
{
  seed([item('f-5', { revives: 2 }), item('f-6')], {
    'f-5': staleRun(),
    'f-6': { ...staleRun(), autoIdle: 1 },
  });
  const board = __load();
  const revived = __revive(board, 'd-1', now);
  ok(!revived.includes('f-5'), 'revives 到封顶不再复活');
  ok(!revived.includes('f-6'), 'autoIdle 未到阈值不复活');
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
