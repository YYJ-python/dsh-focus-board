/**
 * f-698 单测：`auto-queued` 必须能自证「派了谁」。
 *
 * 实证（2026-11-08 05:58 d-2 巡检）：报告说「近 1 小时派发 7 轮」，把那 7 条动作全打出来，
 * 每条的 payload 都只有 `{count: 1, day: 137}` —— itemId / 会话 / rank 一个都没有。
 * 于是「是不是同一两条在被反复派」「派给了哪个会话」都查不到，只能回头猜。
 *
 * 判据：
 *   ① 写方：schedTick 记的 `auto-queued` 必须带 items，每条含 {id, rank, why, sid}，sid ≤ 36 字符，且 ≤ 8 条；
 *   ② 读方：dispatchAttributionWithinHour 逐条归属、按条目聚合；
 *   ③ 兼容：老动作（只有 count）不计入归属，单独计入 legacyRounds —— 不拿总数冒充「派给了谁」；
 *   ④ 截断：count > items 长度时，差额进 truncated，不许静默丢；
 *   ⑤ 报告：车道健康度那一行要打印归属，没有归属时明说。
 *
 * 跑法：node test/dispatch-attribution.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { dispatchAttributionWithinHour, dispatchAttributionLine } from '../scripts/dispatch-attribution.mjs';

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
const HOUR = 3600 * 1000;

// ① 逐条归属 + 按条目聚合
{
  const board = {
    actions: [
      { at: now - 50 * 60000, type: 'auto-queued', count: 3, day: 10, items: [
        { id: 'f-1', rank: 1, why: '超焦', sid: 'session-aaaa' },
        { id: 'f-2', rank: 2, why: '有人等', sid: 'session-bbbb' },
        { id: 'f-1', rank: 3, why: '停滞久', sid: 'session-aaaa' },
      ] },
      { at: now - 10 * 60000, type: 'auto-queued', count: 1, day: 11, items: [
        { id: 'f-1', rank: 1, why: '超焦', sid: 'session-aaaa' },
      ] },
    ],
  };
  const r = dispatchAttributionWithinHour(board, now);
  ok(r.rounds === 4, '① 轮次按 count 累加（3+1=4）', String(r.rounds));
  ok(r.attributed === 4, '① 归属条数 = items 总数', String(r.attributed));
  ok(r.byItem[0].id === 'f-1' && r.byItem[0].rounds === 3, '① 按条目聚合：f-1 被派 3 轮', JSON.stringify(r.byItem[0]));
  ok(r.byItem[0].why === '超焦' && r.byItem[0].sid === 'session-aaaa', '① 留最近一次的 why/sid');
  ok(r.byItem[1].id === 'f-2' && r.byItem[1].rounds === 1, '① f-2 被派 1 轮');
  ok(r.legacyRounds === 0 && r.truncated === 0, '① 新动作不产生 legacy/truncated');
}

// ② 老动作兼容：只有 count 的样本不能被算成「派给了谁」
{
  const board = {
    actions: [
      { at: now - 30 * 60000, type: 'auto-queued', count: 7, day: 137 },
      { at: now - 5 * 60000, type: 'auto-queued', count: 1, day: 138, items: [{ id: 'f-9', rank: 1, why: 'x', sid: 's' }] },
    ],
  };
  const r = dispatchAttributionWithinHour(board, now);
  ok(r.rounds === 8, '② 总轮次 8（7 旧 + 1 新）', String(r.rounds));
  ok(r.legacyRounds === 7, '② 老动作单独计 7 轮', String(r.legacyRounds));
  ok(r.attributed === 1 && r.byItem.length === 1 && r.byItem[0].id === 'f-9', '② 归属里只有新动作那条', JSON.stringify(r.byItem));
  ok(/7 轮是旧动作/.test(dispatchAttributionLine(r)), '② 文案明说「7 轮是旧动作」', dispatchAttributionLine(r));
}

// ③ 截断：count 大于 items（写方最多留 8 条）
{
  const board = { actions: [{ at: now, type: 'auto-queued', count: 11, items: Array.from({ length: 8 }, (_, i) => ({ id: `f-${i}`, rank: i, why: 'w', sid: 's' })) }] };
  const r = dispatchAttributionWithinHour(board, now);
  ok(r.rounds === 11 && r.attributed === 8 && r.truncated === 3, '③ 11 轮里 8 条有明细、3 条记 truncated', JSON.stringify({ rounds: r.rounds, attributed: r.attributed, truncated: r.truncated }));
  ok(/超过 8 条上限/.test(dispatchAttributionLine(r)), '③ 文案点明截断', dispatchAttributionLine(r));
}

// ④ 窗口：1 小时外的不算
{
  const board = { actions: [{ at: now - 2 * HOUR, type: 'auto-queued', count: 5, items: [{ id: 'f-x', rank: 1, why: 'w', sid: 's' }] }] };
  const r = dispatchAttributionWithinHour(board, now);
  ok(r.rounds === 0 && r.byItem.length === 0, '④ 1 小时外的动作不计');
  ok(/没派过/.test(dispatchAttributionLine(r)), '④ 空窗口文案是「近 1 小时没派过」', dispatchAttributionLine(r));
}

// ⑤ 写方结构守卫：payload 必须带 items，且 sid 截断、最多 8 条
{
  const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  ok(/items: queuedDetail\.slice\(0, 8\)/.test(src), '⑤ 写方 logAction 带 items 且最多 8 条');
  ok(/sid: textOf\(item\.sessionId\)\.slice\(0, 36\)/.test(src), '⑤ sid 截断到 36 字符');
  ok(/queuedDetail\.push\(\{/.test(src) && /id: textOf\(item\.id\)/.test(src), '⑤ 明细里有条目 id');
}

// ⑥ 真跑报告：车道健康度那一行要出现归属文案
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dispatch-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  const board = {
    version: 1,
    seq: 1,
    items: [{ id: 'f-1', title: 'x', status: 'open', lane: 'auto', updatedAt: now - 60000 }],
    directions: [],
    lessons: [],
    actions: [
      { at: now - 5 * 60000, actor: 'scheduler', type: 'auto-queued', count: 2, day: 3, items: [
        { id: 'f-1', rank: 1, why: '超焦', sid: 'session-1234567890' },
        { id: 'f-1', rank: 2, why: '停滞久', sid: 'session-1234567890' },
      ] },
    ],
    sched: { runs: {} },
  };
  fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
  const script = path.join(process.cwd(), 'scripts', 'sched-report.mjs');
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  const line = out.split('\n').find((l) => l.includes('车道健康度')) || '';
  ok(/归属 2\/2 轮：f-1×2/.test(line), '⑥ 车道健康度打印归属（f-1×2）', line);
}

console.log(`\n${pass} passed`);
