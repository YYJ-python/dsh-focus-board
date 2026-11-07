/**
 * f-647 单测：空转样本「采样时条目是否已收尾」这一刀必须拆开。
 *
 * 背景：f-647 立项的依据是「waste.recent 20 条里 8 条样本的条目 status=done|blocked」。
 * 实测（2026-11-08 02:0x，真账本）：20 条样本里 **0 条**是在条目已收尾之后记的 ——
 * 18 条的 item.updatedAt 晚于采样时间（采样时还在跑，收尾发生在记录之后）。
 * 加上 schedTick 的 open|doing 白名单（index.js「只推还在跑的条目」）在采样前就已存在，
 * 已收尾条目根本走不到记账入口。所以真正缺的不是「记录时过滤」（已存在、再加就是死代码），
 * 而是**报告要能自己把这一刀拆开** —— 否则「已收尾还在记空转」这个假因会被第三次立项。
 *
 * 判据（真 schedTick + 真 sched-report）：
 *   ① done / dropped / blocked 条目 → 不记 waste、idle 不动（真行为，不是注释）
 *   ② 对照：open 条目 → 照常记一条（证明脚手架不是「什么都不记」）
 *   ③ 报告口径行必须同时给出「采样时就已收尾 / 采样后才收尾 / 仍在跑 / 条目已不存在」四个数
 *
 * 跑法：node test/waste-closed-samples.mjs
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-closed-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-waste-closed-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { schedTick as __tick, itemSubstanceSig as __sig };\n`,
  'utf8',
);
const { __tick, __sig } = await import(`${copyPath.href}?t=${Date.now()}`);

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
const boardFile = path.join(home, 'focus-board', 'board.json');
const ago = 30 * 60000;

// 除了 status 之外，其余条件都「像一次可判空转的派发」：有 run 历史、派发过、账本没被改写。
const render = (item) =>
  JSON.stringify({
    version: 1,
    seq: 1,
    items: [item],
    directions: [{ id: 'd-t', title: '测试方向', enabled: true, workspace: process.cwd() }],
    sched: {
      enabled: true,
      jobs: [],
      runs: {
        'f-w': {
          autoRounds: 2,
          autoIdle: 1,
          autoGeneration: 10,
          autoSessionId: 'session-machine',
          autoSentAt: now - ago,
          autoNextAt: 0,
          autoUpdatedAt: Number(item.updatedAt || 0),
          autoSig: __sig(item),
        },
      },
      seen: { 'f-w': { seq: 10, at: now - ago } },
      machineSessions: { 'session-machine': { at: now - ago, origin: 'machine' } },
      autoDay: { day: new Date(now).toISOString().slice(0, 10), count: 0 },
      lastTick: 0,
      superFocus: { id: 'f-human', by: 'human' },
    },
    actions: [],
  });

const tickWith = (status, stall) => {
  const item = {
    id: 'f-w',
    title: '口径测试',
    status,
    lane: 'auto',
    directionId: 'd-t',
    sessionId: 'session-machine',
    createdAt: now - 3600000,
    updatedAt: now - ago,
    plan: [{ title: '第一步', state: 'todo' }],
    notes: [],
    conclusion: '',
    artifacts: [],
    ...(stall ? { stall } : {}),
  };
  fs.writeFileSync(boardFile, render(item), 'utf8');
  __tick(now);
  const board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  const rows = ((board.sched.waste && board.sched.waste.recent) || []).filter((r) => r.itemId === 'f-w');
  const idle = Number(((board.sched.runs || {})['f-w'] || {}).autoIdle || 0);
  return { samples: rows.length, idle, board };
};

// ① 已收尾 / 已停 / 受阻 —— 一律不记 waste、idle 不动
for (const status of ['done', 'dropped', 'blocked']) {
  const r = tickWith(status);
  ok(r.samples === 0, `${status} 条目不记空转样本`, `样本 ${r.samples} 条`);
  ok(r.idle === 1, `${status} 条目 idle 不被推高`, `idle=${r.idle}`);
}
{
  // blocked + stall.owner=machine：f-564 的注释说这类「仍按原逻辑走」，但 open|doing 白名单更靠前，
  // 实际它也走不到记账入口。把真行为钉住，免得下一个人按注释去「修」一个不存在的问题。
  const r = tickWith('blocked', { owner: 'machine', note: '' });
  ok(r.samples === 0, 'blocked + stall.owner=machine 同样不记（白名单在更前面）', `样本 ${r.samples} 条`);
}

// ② 对照：open 条目照常记一条 —— 证明上面那些 0 是「被挡掉」，不是「脚手架没跑」
{
  const r = tickWith('open');
  ok(r.samples === 1, '对照：open 条目照常记一条（脚手架有效）', `样本 ${r.samples} 条`);
}

// ③ 报告口径：四档必须同时给出
{
  const at = now - 5 * 60000;
  const board = {
    version: 1,
    seq: 1,
    items: [
      { id: 'f-pre', title: '采样前就收尾', status: 'done', lane: 'auto', updatedAt: at - 60000, plan: [], notes: [] },
      { id: 'f-post', title: '采样后才收尾', status: 'done', lane: 'auto', updatedAt: at + 60000, plan: [], notes: [] },
      { id: 'f-run', title: '还在跑', status: 'open', lane: 'auto', updatedAt: at - 1000, plan: [], notes: [] },
    ],
    directions: [{ id: 'd-t', title: '测试方向', enabled: true, workspace: process.cwd() }],
    sched: {
      enabled: true,
      jobs: [],
      runs: {},
      seen: {},
      machineSessions: {},
      waste: {
        rounds: 4,
        noop: 4,
        recent: [
          { itemId: 'f-pre', at, kind: 'no-write', idle: 2, why: 'session-busy' },
          { itemId: 'f-post', at, kind: 'no-write', idle: 2, why: 'session-busy' },
          { itemId: 'f-run', at, kind: 'no-write', idle: 2, why: 'session-busy' },
          { itemId: 'f-gone', at, kind: 'no-write', idle: 2, why: 'session-busy' },
        ],
      },
    },
    actions: [],
  };
  fs.writeFileSync(boardFile, JSON.stringify(board), 'utf8');
  const out = spawnSync(process.execPath, [new URL('../scripts/sched-report.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')], {
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
  });
  const text = `${out.stdout || ''}${out.stderr || ''}`;
  ok(/采样时就已收尾 1 条/.test(text), '报告给出「采样时就已收尾 1 条」', text.slice(0, 120));
  ok(/采样后才收尾 1 条/.test(text), '报告给出「采样后才收尾 1 条」');
  ok(/仍在 open\|doing 1 条/.test(text), '报告给出「仍在 open|doing 1 条」');
  ok(/条目已不存在 1 条/.test(text), '报告给出「条目已不存在 1 条」');
  ok(/真缺陷，应恒为 0/.test(text), '报告写明「采样时就已收尾」才是缺陷');
}

// ④ 结构守卫：白名单必须仍在记账入口之前（移动/删除它 → 已收尾条目会重新走进去钱）
{
  const raw = fs.readFileSync(srcPath, 'utf8');
  const idxFilter = raw.indexOf("if (item.status !== 'open' && item.status !== 'doing') continue;");
  const idxWaste = raw.indexOf('board.sched.waste = pushWasteNoop(');
  ok(idxFilter > 0 && idxWaste > 0 && idxFilter < idxWaste, 'open|doing 白名单在 waste 记账之前', `${idxFilter} vs ${idxWaste}`);
}

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
