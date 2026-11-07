/**
 * f-619 单测：空转归因字段必须「写得进、存得住、取得回」。
 *
 * 背景（2026-11-07）：空转 294/355（83%），但 waste 只记 kind: no-write/no-scan，
 * 看不出「为什么这一轮没产出」，于是每轮只能靠猜挑下一刀。
 * 这个白名单坑今天已经踩了 4 次（mergeWasteRecent 是字段白名单，不加就静默丢），所以用单测钉住。
 *
 * 跑法：node test/waste-why.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-why-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-waste-why-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { pushWasteNoop as __push, mergeWasteRecent as __merge };
`,
  'utf8',
);
const { __push, __merge } = await import(copy.href);
const raw = fs.readFileSync(src, 'utf8');

let pass = 0;
const ok = (cond, name, detail) => {
  if (!cond) {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

// ① 写进去：pushWasteNoop 必须保留 why
const w1 = __push(null, { itemId: 'f-1', at: 1000, kind: 'no-write', idle: 2, why: 'session-busy' });
ok(w1 && Array.isArray(w1.recent) && w1.recent[0].why === 'session-busy', 'pushWasteNoop 保留 why', JSON.stringify(w1 && w1.recent && w1.recent[0]));

// ② 存得住：mergeWasteRecent 的白名单必须带 why（不加就静默丢）
const merged = __merge([], [{ itemId: 'f-1', at: 1000, kind: 'no-write', idle: 2, why: 'session-silent' }]);
ok(merged[0] && merged[0].why === 'session-silent', 'mergeWasteRecent 白名单里含 why', JSON.stringify(merged[0]));

// ③ 三档口径在源码里都在（no-session / session-busy / session-silent）
for (const key of ['no-session', 'session-busy', 'session-silent']) {
  ok(raw.includes(`'${key}'`), `源码里出现归因档位 ${key}`);
}

// ④ 归因只用当场可查的事实：不许出现「猜」的字面（timeout/unknown 之类兜底可以，但不能把推测写成原因）
ok(!/why:\s*'unknown'/.test(raw), '归因里不写 unknown 兜底冒充结论');

// ⑤ f-688：四档口径必须钉住 —— 空 sessionId 才是 no-session；
//    不在 machineSessions 还要分「方向宿主会话（机机车道）」与「人的对话」，别一律叫 human-session
//    （前一版就是这么错的：12/12 样本其实是 directions[].hostSessionId，却被打成「人的会话，属正常」）。
ok(/if \(!sid\) return 'no-session';/.test(raw), '空 sessionId → no-session');
ok(/return hosts\.has\(sid\) \? 'direction-host' : 'human-chat';/.test(raw), '不在 machineSessions → 方向宿主 / 人的对话 两档分开');
ok(/return sessionAt && sentAtMs && sessionAt > sentAtMs \? 'session-silent' : 'machine-busy';/.test(raw), '在 machineSessions → silent / busy');
// 只看归因函数那一段：别的地方还有 human-session-title-* 这类无关字样（会话标题还原），别误判。
const whyBlock = raw.slice(raw.indexOf('const whyNoop = '), raw.indexOf('board.sched.waste = pushWasteNoop'));
ok(!/'human-session'/.test(whyBlock), '归因函数里不再有 human-session 这个旧标签（它把两种会话混成一类）');
{
  const report = fs.readFileSync(new URL('../scripts/sched-report.mjs', import.meta.url), 'utf8');
  ok(/'direction-host':/.test(report), '报告里 direction-host 有自解释标签（不裸露英文键）');
  ok(/'human-chat':/.test(report), '报告里 human-chat 有自解释标签');
  ok(!/正常，不算缺陷/.test(report), '报告不再给归因贴「正常，不算缺陷」这种评价（标签只描述事实）');
  ok(/样本是历史记录/.test(report), '报告标明「样本是历史记录，条目之后可能已收尾」');
}

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
