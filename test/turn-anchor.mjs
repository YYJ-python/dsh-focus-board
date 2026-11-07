/**
 * f-221 单测：已收尾条目上的「去对话」要能落到**准确的轮次**。
 *
 * 轮次口径由宿主算（`transcriptTrace`）：日志里 `agent/inbox/spliced` 出现在 `turn/start` 之前，
 * 所以那一条提示词属于**下一个**轮次（turnNo + 1）。这条算术很容易写反 ——
 * 写反的表现是「点进去落到上一轮 / 下一轮」，人只会觉得"跳得不准"，很难定位。
 *
 * 本测试用一条**真的 zstd 会话文件**（Node 24 的 zlib.zstdCompressSync）跑一遍，断言：
 *   ① f-1 第一次出现在第 1 轮 ⇒ trace(..., 'f-1').turn === 1；
 *   ② f-1 在第 3 轮又出现一次 ⇒ 仍返回第一个轮次 1（"它自己那一轮"= 提出它的那轮）；
 *   ③ f-2 只在第 2 轮出现 ⇒ turn === 2；
 *   ④ 不点名条目时 turn === 0（整段 trace 不该假装有轮次）；
 *   ⑤ turns === 3（总轮数）与 promptHead 前缀。
 *
 * 跑法：node test/turn-anchor.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-turn-'));
process.env.DSH_HOME = home;
process.env.USERPROFILE = home;   // os.homedir() 在 Windows 上读它
process.env.HOME = home;
process.env.FB_USE_SCHEDULES = '0';

const sessionDir = path.join(home, '.dsh', 'sessions', 'ws-a', 'sess-1');
fs.mkdirSync(sessionDir, { recursive: true });

const line = (obj) => JSON.stringify(obj);
const spliced = (text, at) => line({
  type: 'agent/inbox/spliced',
  time: at,
  data: { inserted: [{ role: 'user', content: [{ type: 'text', text }] }] },
});
const turnStart = (at) => line({ type: 'turn/start', time: at, data: {} });
const turnEnd = (at) => line({ type: 'turn/end', time: at, data: { reason: { kind: 'stop' } } });

const raw = [
  // transcriptTailLines 会丢掉第一行（尾部读法假定它是半行），真实会话文件开头也总有 session/start
  line({ type: 'session/start', time: 1, data: {} }),
  spliced('【焦点 f-1】先做第一件事', 1000),
  turnStart(1001),                                   // 第 1 轮
  turnEnd(1002),
  spliced('【大方向 d-2】换一件事', 2000),
  turnStart(2001),                                   // 第 2 轮
  turnEnd(2002),
  spliced('【焦点 f-1】又回到第一件', 3000),
  turnStart(3001),                                   // 第 3 轮
  turnEnd(3002),
].join('\n') + '\n';

fs.writeFileSync(
  path.join(sessionDir, 'session-2026.jsonl.zstd'),
  zlib.zstdCompressSync(Buffer.from(raw, 'utf8')),
);

// ── 第二个会话：验证「子代理回执不算锚点」（2026-11-07 f-221 实测的坑）──────────
// 真实情况：f-221 的第 1 轮里有一条被复制进对话的子代理回执（"Agent xxx sent a message:
// s-f-221-1 完成 … f-221 …"），旧逻辑把 turn 锚在它上面，人点「去对话」落到无关位置。
// 现在期望：跳过噪音，锚到第 2 轮那条干净的人类提示词。
const sessionDir2 = path.join(home, '.dsh', 'sessions', 'ws-a', 'sess-2');
fs.mkdirSync(sessionDir2, { recursive: true });
const rawNoisy = [
  line({ type: 'session/start', time: 1, data: {} }),
  spliced('Agent 90f49969-dae1-4638-84dd-d89df59141a1 sent a message: s-f-221-1 完成，产物 f-221', 1000),
  turnStart(1001),                                   // 第 1 轮（噪音）
  turnEnd(1002),
  spliced('【焦点 f-221】已收尾焦点加「去对话」按钮', 2000),
  turnStart(2001),                                   // 第 2 轮（干净）
  turnEnd(2002),
].join('\n') + '\n';
fs.writeFileSync(
  path.join(sessionDir2, 'session-2026.jsonl.zstd'),
  zlib.zstdCompressSync(Buffer.from(rawNoisy, 'utf8')),
);

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-turn-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { transcriptTrace as __trace };
`,
  'utf8',
);
const { __trace } = await import(copyPath.href);

const bad = [];
const f1 = __trace('sess-1', 60, 'f-1');
if (f1.turn !== 1) bad.push(`f-1 应落在第 1 轮，实际 ${f1.turn}`);
if (f1.turns !== 3) bad.push(`总轮数应为 3，实际 ${f1.turns}`);
if (!String(f1.promptHead || '').startsWith('【焦点 f-1】')) {
  bad.push(`promptHead 应以「【焦点 f-1】」开头，实际 ${JSON.stringify(f1.promptHead)}`);
}
if (!Array.isArray(f1.events) || f1.events.length === 0) bad.push('f-1 的事件为空');

const f2 = __trace('sess-1', 60, 'f-2');
if (f2.turn !== 0) bad.push(`f-2 从未出现，turn 应为 0，实际 ${f2.turn}`);
if ((f2.events || []).length !== 0) bad.push('f-2 从未出现，事件应为空');

const d2 = __trace('sess-1', 60, 'd-2');
if (d2.turn !== 2) bad.push(`d-2 应落在第 2 轮，实际 ${d2.turn}`);

const all = __trace('sess-1', 60, '');
if (all.turn !== 0) bad.push(`不点名条目时 turn 应为 0，实际 ${all.turn}`);

// 子代理回执不能当锚点：f-221 的 turn 必须是第 2 轮（干净那条），不是第 1 轮（回执）
const noisy = __trace('sess-2', 60, 'f-221');
if (noisy.turn !== 2) bad.push(`子代理回执场景：应锚到第 2 轮（干净提示词），实际 ${noisy.turn}`);
if (!String(noisy.promptHead || '').startsWith('【焦点 f-221】')) {
  bad.push(`子代理回执场景：promptHead 应是干净提示词，实际 ${JSON.stringify(noisy.promptHead)}`);
}

if (bad.length) {
  console.error('❌ f-221 轮次锚点断言失败：');
  for (const item of bad) console.error('   -', item);
  process.exit(1);
}
console.log('✅ f-221 轮次锚点：f-1→第 1 轮、d-2→第 2 轮、f-2 不误命中、总计 3 轮');
