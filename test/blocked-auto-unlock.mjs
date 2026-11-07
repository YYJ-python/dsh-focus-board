/**
 * f-649 单测：blocked「到点自动解锁」。
 *
 * 背景（2026-11-08 02:09 实测）：车道健康度「可推进 0 条 · blocked 8 条」，而 f-636(04:10) /
 * f-631(07:30) / f-627(08:20) / f-635(09:00) 的恢复判据就是「到点跑一条命令」——f-640 只把它们
 * 列成清单，到点那一刻没有任何机制把条目解回来，车道就一直是 0 可推进。
 *
 * 判据（真 tick 函数 + 真账本结构）：
 *   ① 到点 + owner=machine + 有机器可跑的命令 + 无人挡 → 解回 open、stall 清空、next 前缀写清、idle 清零
 *   ② 未到点 → 不动
 *   ③ 等人（owner=human）→ 不动，即使时刻已过
 *   ④ 到点但没有机器可跑的命令（f-6 那种「等一次真实上传（02:00 兜底）」）→ 不动
 *   ⑤ sched.blockedAudit 记录 checkedAt / due(passed) / machineCheck / human / unlocked
 *   ⑥ 10 分钟节流；过了窗口能再查
 *   ⑦ 与 scripts/blocked-audit.mjs 的 classifyRecovery 对照：同一段文字必须给出同一个 due / 是否过点
 *   ⑧ mergeSchedFromDisk 白名单必须带 blockedAudit / blockedAuditAt（l-717 同坑）
 *
 * 跑法：node test/blocked-auto-unlock.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-blocked-audit-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-blocked-audit-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { blockedAuditTick as __audit, recoveryDueAt as __due, mergeSchedFromDisk as __mergeSched, schedCfg as __cfg };
`,
  'utf8',
);
const { __audit, __due, __mergeSched, __cfg } = await import(`${copyPath.href}?t=${Date.now()}`);
const { classifyRecovery } = await import('../scripts/blocked-audit.mjs');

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

// 固定「现在」= 今天 04:30（本地时区）：04:10 已过点、09:00 未到点。
const now = new Date();
now.setHours(4, 30, 0, 0);
const NOW = now.getTime();

const mk = (id, next, stall, lane = 'auto') => ({
  id,
  title: id,
  status: 'blocked',
  lane,
  createdAt: NOW - 3600000,
  updatedAt: NOW - 1800000,
  plan: [],
  notes: [],
  next,
  stall,
  artifacts: [],
  conclusion: '',
});

const boardFile = path.join(home, 'focus-board', 'board.json');
const seed = () => ({
  version: 1,
  seq: 1,
  items: [
    mk('f-due', '恢复判据：① 04:10 只读核验 `fastapi.batch` 里 yeyezi 的批次 status=done → 然后部署', { owner: 'machine', note: '' }),
    mk('f-future', '恢复判据：9 点后跑一次 python superassets/tools/prod_ops.py deploy --projects superportal', { owner: 'machine', note: '' }),
    mk('f-human', '等（外部）：PR #12945 的 Submission gate 在 2026-11-08T11:27Z 之后自动重跑转绿', { owner: 'human', note: '' }),
    mk('f-upload', '等一次真实上传（02:00 兜底的批次跑完再判）', { owner: 'machine', note: '' }),
  ],
  directions: [{ id: 'd-t', title: '测试方向', enabled: true, workspace: process.cwd() }],
  sched: {
    enabled: true,
    jobs: [],
    runs: { 'f-due': { autoIdle: 3, autoRounds: 4, autoGeneration: 7, autoNextAt: 0, autoSentAt: NOW - 600000 } },
    seen: {},
    machineSessions: {},
    lastTick: 0,
  },
  actions: [],
});

const write = (board) => fs.writeFileSync(boardFile, JSON.stringify(board), 'utf8');
const byId = (board, id) => board.items.find((it) => it.id === id);

// ① 第一轮：只有 f-due 该被解
{
  const board = seed();
  const audit = __audit(board, NOW);
  ok(Boolean(audit), '复查返回了结果（没有被节流掉）');
  ok(audit.unlocked.length === 1 && audit.unlocked[0] === 'f-due', '只有到点那一条被解锁', JSON.stringify(audit.unlocked));
  const due = byId(board, 'f-due');
  ok(due.status === 'open', '解回 open', due.status);
  ok(due.stall === null, 'stall 被清空', JSON.stringify(due.stall));
  ok(/^到点复查（.+已过，机器自动解锁）：/.test(String(due.next)), 'next 前缀写清「到点复查 + 时刻」', String(due.next).slice(0, 40));
  ok(Number(due.updatedAt) === NOW, 'updatedAt 刷新');
  ok(Number(board.sched.runs['f-due'].autoIdle) === 0, 'idle 代次清零（不清会被立刻再判空转）', String(board.sched.runs['f-due'].autoIdle));
  ok(Number(board.sched.runs['f-due'].rearmedAt) === NOW, 'rearmMachineRun 记了 rearmedAt');

  ok(byId(board, 'f-future').status === 'blocked', '未到点（09:00）→ 不动');
  ok(byId(board, 'f-human').status === 'blocked', '等人（owner=human）→ 不动，哪怕时刻已过');
  ok(byId(board, 'f-upload').status === 'blocked', '到点但没有机器可跑的命令 → 不动（f-6 那种）');

  const ba = board.sched.blockedAudit;
  ok(ba && Number(ba.checkedAt) === NOW, 'sched.blockedAudit.checkedAt 落盘');
  ok(ba.blocked === 4, 'blockedAudit 记了 blocked 总数', String(ba.blocked));
  ok(ba.machineCheck.includes('f-due') && ba.machineCheck.includes('f-future'), 'machineCheck 覆盖有命令的条目');
  ok(ba.human.includes('f-human'), 'human 桶含等人条目');
  const dueRow = ba.due.find((row) => row.id === 'f-due');
  const futureRow = ba.due.find((row) => row.id === 'f-future');
  ok(dueRow && dueRow.passed === true, 'due 里 f-due 标 passed');
  ok(futureRow && futureRow.passed === false, 'due 里 f-future 标未过点');
  ok(
    board.actions.some((a) => a.type === 'blocked-auto-unlock' && (a.items || []).includes('f-due')),
    '落 blocked-auto-unlock 留痕',
  );

  // ⑥ 节流：1 分钟后再跑必须跳过，且不重复解锁/不解锁新的
  const again = __audit(board, NOW + 60000);
  ok(again === null, '10 分钟内第二次复查被节流（返回 null）');
  // 过了窗口（11 分钟后）能再查：f-future 仍未到点，f-due 已不在 blocked 列表
  const later = __audit(board, NOW + 11 * 60000);
  ok(later && later.blocked === 3, '过窗口复查：blocked 只剩 3 条（f-due 已解）', later && String(later.blocked));
  ok(later.unlocked.length === 0, '过窗口复查没有再解锁（09:00 还没到）', JSON.stringify(later && later.unlocked));
}

// ⑦ 与 blocked-audit.mjs 的对照：同一条口径的两份实现不许漂移
{
  const table = [
    '恢复判据：① 04:10 只读核验 `fastapi.batch` 里 yeyezi 的批次 status=done',
    '9 点后（或确认那 2 个批次跑完）跑一次 python superassets/tools/prod_ops.py deploy --projects superportal',
    '恢复判据：0=5/5 PASS / 1=有红 / 3=未判需 08:20 再跑',
    '等（外部）：PR #12945 的 Submission gate 在 2026-11-08T11:27Z 之后自动重跑转绿',
    '明日 07:30 是新阵列第一次真跑 olap cron，跑挂就断 09:00 日报',
    '不需要人：dirty == 0 时部署 supertune',
    '明早再跑 check_d23.py 收口',
    '没有任何时刻，只有一句人工描述',
  ];
  for (const text of table) {
    const mine = __due(text, NOW);
    const theirs = classifyRecovery(text, {}, new Date(NOW));
    const same =
      (mine.dueAt === null && theirs.dueAt === null) ||
      (mine.dueAt !== null && theirs.dueAt !== null && new Date(mine.dueAt).toISOString() === theirs.dueAt);
    ok(same, `due 口径一致：${text.slice(0, 22)}…`, `${JSON.stringify(mine)} vs ${JSON.stringify(theirs)}`);
    ok(mine.passed === (theirs.duePassed === null ? null : theirs.duePassed), `过点判定一致：${text.slice(0, 22)}…`);
  }
}

// ⑧ 白名单：tick 收尾整份覆盖不许把 blockedAudit 抹掉
{
  const disk = seed();
  disk.status = undefined;
  disk.sched.blockedAudit = { checkedAt: 123, blocked: 9, due: [], machineCheck: [], human: [], unknown: [], unlocked: [] };
  disk.sched.blockedAuditAt = 123;
  write(disk);
  const out = __mergeSched({ seen: {}, autoDay: null, lastDirectionAt: 0 });
  ok(out && out.blockedAudit && Number(out.blockedAudit.checkedAt) === 123, 'mergeSchedFromDisk 白名单带 blockedAudit', JSON.stringify(out && out.blockedAudit));
  ok(Number(out.blockedAuditAt) === 123, 'mergeSchedFromDisk 白名单带 blockedAuditAt', String(out && out.blockedAuditAt));
}

// ⑨ saveBoard 那条路（schedCfg）也必须带 blockedAudit —— 只加 mergeSchedFromDisk 不够：
//    实测 02:15:37 写进账本、02:19 就不见了；抹掉它的是 schedCfg → saveSched({...cfg})，
//    而 mergeSchedFromDisk 只护 tick 那一份快照。
{
  const cfg = __cfg({ sched: { blockedAuditAt: 456, blockedAudit: { checkedAt: 456, blocked: 3, due: [], unlocked: [] } } });
  ok(
    cfg && cfg.blockedAudit && Number(cfg.blockedAudit.checkedAt) === 456,
    'schedCfg 白名单带 blockedAudit',
    JSON.stringify(cfg && cfg.blockedAudit),
  );
  ok(Number(cfg.blockedAuditAt) === 456, 'schedCfg 白名单带 blockedAuditAt', String(cfg && cfg.blockedAuditAt));
}

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
