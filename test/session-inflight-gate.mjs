/**
 * f-769 单测：「同会话在途」闸的判据（sessionInflightReason）。
 *
 * 背景：15:02 当前口径空转 48%，归因 11/20 是「机机会话还在跑上一轮」——
 * 派进去时那个会话本来就在跑。派发前只有「文件目标串行」与「方向宿主忙」两条闸，
 * 没有按条目自己的 sessionId 判断的闸。
 *
 * 判据：
 *   ① 自己上一轮在窗口内且 generation 未前进 → `self`（跳过）；
 *   ② generation 前进（上一轮回了）→ `''`（放行，闸不能永久锁死）；
 *   ③ 同会话的另一条刚派过 → `other:<id>`；
 *   ④ 超出窗口 → `''`；
 *   ⑤ 无 sessionId → `''`（走会话待创建路径，不拦）。
 *
 * 跑法：node test/session-inflight-gate.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-session-inflight-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-session-inflight-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { sessionInflightReason as __why };\n`,
  'utf8',
);
const { __why } = await import(`${copyPath.href}?t=${Date.now()}`);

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
const WINDOW = 30 * 60 * 1000;
const base = {
  itemId: 'f-a',
  sessionId: 'sess-1',
  generation: 5,
  now,
  windowMs: WINDOW,
  items: [
    { id: 'f-a', sessionId: 'sess-1' },
    { id: 'f-b', sessionId: 'sess-1' },
  ],
};

// ① 自己上一轮还没回
{
  const why = __why({ ...base, runs: { 'f-a': { autoSentAt: now - 10 * 60000, autoGeneration: 5 } } });
  ok(why === 'self', '自己上一轮在窗口内且代次未前进 → self', why);
}

// ② 代次前进（上一轮回过了）→ 放行
{
  const why = __why({ ...base, runs: { 'f-a': { autoSentAt: now - 10 * 60000, autoGeneration: 4 } } });
  ok(why === '', 'generation 前进 → 放行（不锁死）', why);
}

// ③ 同会话的另一条刚派过
{
  const why = __why({ ...base, runs: { 'f-b': { autoSentAt: now - 5 * 60000, autoGeneration: 3 } } });
  ok(why === 'other:f-b', '同会话另一条刚派过 → other:f-b', why);
}

// ④ 超出窗口
{
  const why = __why({ ...base, runs: { 'f-a': { autoSentAt: now - 40 * 60000, autoGeneration: 5 } } });
  ok(why === '', '超出 30 分钟窗口 → 放行', why);
}

// ⑤ 无 sessionId
{
  const why = __why({ ...base, sessionId: '', runs: { 'f-a': { autoSentAt: now - 60000, autoGeneration: 5 } } });
  ok(why === '', '无 sessionId → 不拦（会话待创建路径）', why);
}

// ⑥ 报告行：有 sessionInflightSkipped 时必须渲染出来（否则装了没人看得见）
{
  const { execFileSync: ex } = await import('node:child_process');
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-session-inflight-report-'));
  fs.mkdirSync(path.join(home2, 'focus-board'), { recursive: true });
  fs.writeFileSync(
    path.join(home2, 'focus-board', 'board.json'),
    JSON.stringify(
      {
        version: 1,
        seq: 5,
        items: [],
        directions: [],
        lessons: [],
        actions: [],
        sched: { runs: {}, sessionInflightSkipped: 3, sessionInflightSeen: 2, sessionInflightSeenAt: now },
      },
      null,
      0,
    ),
    'utf8',
  );
  const out = ex(process.execPath, [path.join(process.cwd(), 'scripts', 'sched-report.mjs')], {
    env: { ...process.env, DSH_HOME: home2 },
    encoding: 'utf8',
  });
  const line = out.split('\n').find((l) => l.includes('同会话在途')) || '';
  ok(/累计跳过 3 条/.test(line) && /最近认出 2 个会话/.test(line), '报告渲染「同会话在途」两个数字', line);
}

console.log(`\n${pass} passed`);