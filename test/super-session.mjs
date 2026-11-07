/**
 * f-503 单测：超级焦点投递到「专用会话」，不和人的对话抢队列。
 *
 * 望月原话：「超级焦点所在对话的提示词需求要最优先发送；如果与 dsh 设定冲突、同一对话里
 * 提不到最高优先级，就单开一个新对话专门做超级焦点的需求。」
 *
 * 跑法：node test/super-session.mjs（DSH_HOME 指临时目录，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-super-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-super.mjs', tmpDir);
fs.writeFileSync(copyPath, `${src}\nexport { ensureSuperSession as __ensure, mergeBoardSidecar as __merge, mergeSchedFromDisk as __mergeSched, saveBoard as __save };\n`, 'utf8');
const { __ensure, __merge, __mergeSched, __save } = await import(copyPath.href);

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

const boardFile = path.join(home, 'focus-board', 'board.json');
const writeBoard = (extra = {}) => {
  const board = {
    items: [],
    directions: [{ id: 'd-x', title: '测试方向', workspace: process.cwd(), status: 'active', enabled: true, hostSessionId: 'session-direction' }],
    actions: [],
    superFocus: { id: 'f-super' },
    sched: {},
    ...extra,
  };
  fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
  return board;
};
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));

/* 1) 第一次：建一条专用会话，并把 id 记进 sched */
writeBoard();
const calls = [];
const controller = {
  async create(opts) {
    calls.push(opts);
    return { sessionId: `session-super-${calls.length}` };
  },
};
const first = await __ensure(controller, readBoard(), { id: 'f-super', directionId: 'd-x' });
ok(first === 'session-super-1', '建出了专用会话', first);
ok(calls.length === 1, '只建一次', String(calls.length));
ok(calls[0] && String(calls[0].cwd || '').length > 0, 'create 带了工作空间', JSON.stringify(calls[0]));
ok(readBoard().sched.superSessionId === first, '会话 id 落进 board.sched');
ok(readBoard().sched.superSessionAt > 0, '落盘时间也记了');
const created = (readBoard().actions || []).filter((a) => a.type === 'super-session-created');
ok(created.length === 1, '留痕 super-session-created', String(created.length));

/* 2) 第二次：复用同一条会话，不再 create */
const second = await __ensure(controller, readBoard(), { id: 'f-super', directionId: 'd-x' });
ok(second === first, '第二次复用同一条会话', `${first} vs ${second}`);
ok(calls.length === 1, '没有重复建会话', String(calls.length));

/* 3) 换一条没有记录的账本：应该重新建（不会拿别处的 id 乱用） */
writeBoard();
const third = await __ensure(controller, readBoard(), { id: 'f-super' });
ok(third === 'session-super-2', '新账本重新建一条', third);
ok(calls.length === 2, 'create 次数 +1', String(calls.length));

/* 4) 没有 create 能力的宿主：明确报错，不静默 */
writeBoard();
let threw = '';
try {
  await __ensure({}, readBoard(), { id: 'f-super' });
} catch (error) {
  threw = String((error && error.message) || error);
}
ok(/sessionController\.create/.test(threw), '宿主没有 create 时报明确错误', threw);

/* 3b) f-530：工作空间链 —— 条目自己带 cwd 时必须优先用它 */
writeBoard();
const beforeCwdCalls = calls.length;
await __ensure(controller, readBoard(), { id: 'f-super', directionId: 'd-x', cwd: 'D:/workspaces/demo' });
const cwdCall = calls[beforeCwdCalls];
ok(cwdCall && cwdCall.cwd === 'D:/workspaces/demo', 'item.cwd 优先（create 收到它）', JSON.stringify(cwdCall));
const cwdLog = (readBoard().actions || []).filter((a) => a.type === 'super-session-created').pop();
ok(cwdLog && cwdLog.workspaceFrom === 'item.cwd', '留痕写明 workspaceFrom=item.cwd', JSON.stringify(cwdLog));

/* 3c) f-530：既没方向也没 item.cwd → 才用 process.cwd()，且必须留痕标出来（不静默） */
writeBoard();
const beforeFallback = calls.length;
await __ensure(controller, readBoard(), { id: 'f-super' });
const fbCall = calls[beforeFallback];
ok(fbCall && String(fbCall.cwd) === String(process.cwd()), '两样都没有才回落 process.cwd', JSON.stringify(fbCall));
const fbLog = (readBoard().actions || []).filter((a) => a.type === 'super-session-created').pop();
ok(fbLog && fbLog.workspaceFrom === 'process.cwd', '回落必须留痕（workspaceFrom=process.cwd）', JSON.stringify(fbLog));

/* 5) 静态落点：派发分支里超级焦点先于「会话健康换会话」，且有路由留痕 */
ok(/const isSuperTarget = Boolean\(superId\) && freshItem\.id === superId/.test(src), '派发前判定是不是超级焦点');
ok(/super-session-routed/.test(src), '换到专用会话要留痕');
ok(/if \(sessionId && !isSuperTarget\) \{/.test(src), '超级焦点不再走「健康检查换会话」（否则会把专用会话换回去）');
ok(/super-session-fallback/.test(src), '建会话失败要留痕并退回原会话');

/* 6) 写盘边界：内存里丢了 superSessionId，磁盘有 → 必须并回来（真机 09:34 就是被整份回写抹成 null） */
{
  const diskBoard = {
    items: [],
    directions: [],
    actions: [],
    sched: {
      superSessionId: 'session-from-disk',
      superSessionAt: 1234567890,
      superSessionCwd: 'D:/x',
    },
  };
  fs.writeFileSync(boardFile, JSON.stringify(diskBoard, null, 2), 'utf8');
  const memo = { items: [], directions: [], actions: [], sched: {} };
  __merge(memo, boardFile);
  ok(memo.sched.superSessionId === 'session-from-disk', '旧快照回写时把 superSessionId 从磁盘并回', String(memo.sched.superSessionId));
  ok(Number(memo.sched.superSessionAt) === 1234567890, '并回时带上建会话时间');
  ok(memo.sched.superSessionCwd === 'D:/x', '并回时带上工作空间');
  // 内存里已经有值时不覆盖（磁盘的旧值不许赢）
  const memo2 = { items: [], directions: [], actions: [], sched: { superSessionId: 'session-in-memo' } };
  __merge(memo2, boardFile);
  ok(memo2.sched.superSessionId === 'session-in-memo', '内存里已有就用内存的（磁盘旧值不覆盖）', memo2.sched.superSessionId);
}

/* 7) f-616：超焦会话超体积上限要轮换（不能只增不减） */
{
  const MB = 1024 * 1024;
  writeBoard({ sched: { superSessionId: 'session-old-big', superSessionAt: 1 } });
  const before = calls.length;
  const rotated = await __ensure(controller, readBoard(), { id: 'f-super', directionId: 'd-x' }, { sessionBytes: () => 3.13 * MB });
  ok(rotated !== 'session-old-big', `超限的旧超焦会话不被复用（实得 ${rotated}）`);
  ok(calls.length === before + 1, '超限时真的新建了一条', String(calls.length - before));
  const rb = readBoard();
  ok(rb.sched.superSessionId === rotated, 'sched.superSessionId 换成新会话', String(rb.sched.superSessionId));
  const rot = (rb.actions || []).filter((a) => a.type === 'super-session-rotated').pop();
  ok(rot && rot.from === 'session-old-big' && rot.to === rotated, '留痕 super-session-rotated 带 from/to', JSON.stringify(rot));
  ok(rot && Number(rot.bytes) > 2.5 * MB && Number(rot.limit) === 2.5 * MB, '留痕里带旧会话体积与上限', JSON.stringify(rot));
  ok(Array.isArray(rb.sched.superRetired) && rb.sched.superRetired.includes('session-old-big'), '旧会话记进 superRetired（留着只读）', JSON.stringify(rb.sched.superRetired));
}

/* 8) f-616 反例：没超限就照旧复用，不许每轮新建 */
{
  writeBoard({ sched: { superSessionId: 'session-old-small', superSessionAt: 1 } });
  const before = calls.length;
  const reused = await __ensure(controller, readBoard(), { id: 'f-super', directionId: 'd-x' }, { sessionBytes: () => 1 * 1024 * 1024 });
  ok(reused === 'session-old-small', `没超限就复用（实得 ${reused}）`);
  ok(calls.length === before, '没超限时不新建', String(calls.length - before));
}

/* 9) f-629：sched 键存活 —— 轮换写下的记录不许被 tick 的旧快照抹掉（同类坑第三次，做成机制） */
{
  const MB = 1024 * 1024;
  writeBoard({ sched: { superSessionId: 'session-old-big', superSessionAt: 1 } });
  await __ensure(controller, readBoard(), { id: 'f-super', directionId: 'd-x' }, { sessionBytes: () => 3.1 * MB });
  const onDisk = readBoard();
  ok(Array.isArray(onDisk.sched.superRetired) && onDisk.sched.superRetired.includes('session-old-big'), 'ensureSuperSession 把旧会话记进 superRetired');
  // 模拟 tick 收尾：它手里是「建会话之前」的旧 sched（没有 superRetired），走一遍并回
  const stale = { seen: {}, autoDay: null, lastDirectionAt: 0, machineSent: [], superSessionId: '', superSessionAt: 0, superSessionCwd: '' };
  const merged = __mergeSched(JSON.parse(JSON.stringify(stale)));
  ok(Array.isArray(merged.superRetired) && merged.superRetired.includes('session-old-big'), '旧快照并回后 superRetired 仍在（不被抹掉）', JSON.stringify(merged.superRetired));
  ok(merged.superSessionId === onDisk.sched.superSessionId, '并回后 superSessionId 也仍在', merged.superSessionId);

  // 机制：ensureSuperSession 往 sched 上写的每个键，mergeSchedFromDisk 的 out 里都必须有
  const srcText = src; // 本测试里 src 就是 index.js 的全文
  const outBlock = (srcText.match(/function mergeSchedFromDisk\(local\) \{\s*const out = \{([\s\S]*?)\n {2}\};/) || [])[1] || '';
  for (const key of ['superSessionId', 'superSessionAt', 'superSessionCwd', 'superRetired']) {
    ok(new RegExp(`\\b${key}:`).test(outBlock), `mergeSchedFromDisk 并回名单里有 ${key}（加了字段忘了并回 = 红灯）`);
  }
}

/* 10) f-663：写界合并 —— 盘上的只增不减字段，不能被内存里的旧快照抹掉 */
{
  writeBoard({ sched: { superRetired: ['session-old-1', 'session-old-2'], superSessionId: 'session-disk', superSessionAt: 999 } });
  const stale = { items: [], directions: [], actions: [], sched: { superSessionId: 'session-mem', superSessionAt: 1 } };
  __save(stale);
  const disk = readBoard();
  ok(Array.isArray(disk.sched.superRetired) && disk.sched.superRetired.length === 2, '盘上的 superRetired 不被旧快照抹掉', JSON.stringify(disk.sched.superRetired));
  ok(disk.sched.superSessionId === 'session-disk', 'superSession* 取盘上更晚的', String(disk.sched.superSessionId));
}
{
  writeBoard({ sched: {} });
  const withRetired = { items: [], directions: [], actions: [], sched: { superRetired: ['session-mem-1'] } };
  __save(withRetired);
  ok((readBoard().sched.superRetired || []).includes('session-mem-1'), '内存里有、盘上没有 → 写进盘');
}
{
  writeBoard({ sched: { seen: { 'f-x': { seq: 10, at: 1 } } } });
  const mine = { items: [], directions: [], actions: [], sched: { seen: { 'f-x': { seq: 3, at: 9 } } } };
  __save(mine);
  ok(Number(readBoard().sched.seen['f-x'].seq) === 10, 'seen 同 id 取 seq 大的', JSON.stringify(readBoard().sched.seen['f-x']));
}

console.log(`\n${pass} passed`);
