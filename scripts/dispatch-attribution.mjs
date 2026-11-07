/**
 * f-698：近 1 小时「派了谁」—— 把 `auto-queued` 动作按条目归属拆开（只读、纯函数）。
 *
 * 为什么单独一个模块：写方是 index.js（schedTick），读方是 sched-report.mjs；同一份统计写两份
 * 必然漂移（l-702 的教训：同一事实两处各数一遍）。所以聚合一式一份，报告直接 import。
 *
 * 背景（2026-11-08 05:58 d-2 巡检）：报告说「近 1 小时派发 7 轮」，但 7 条 `auto-queued` 的 payload
 * 全是 `{count:1, day:137}` —— `itemId` 一个都没有。于是「是不是同一两条在被反复派」「派给了哪个会话」
 * 都查不到，只能回头猜。
 *
 * 口径：
 *   · 新动作带 `items:[{id,rank,why,sid}]` → 逐条归属，计入 `attributed`；
 *   · 老动作（没 items）只贡献 `legacyRounds`，明着标出来，**不当成**「派给了谁」；
 *   · 同一 tick 的 count 可能大于 items 长度（写方最多留 8 条）→ 差额记进 `truncated`；
 *   · 轮次总数仍以 `count` 为准（与 machineRoundsWithinHour 同源），items 只用于归属。
 */
export function dispatchAttributionWithinHour(board, now = Date.now()) {
  const acts = Array.isArray(board && board.actions) ? board.actions : [];
  const byItem = new Map();
  let rounds = 0;
  let attributed = 0;
  let legacyRounds = 0;
  let truncated = 0;
  for (const a of acts) {
    if (!a || a.type !== 'auto-queued') continue;
    const at = Number(a.at || 0);
    if (now - at > 60 * 60 * 1000) continue;
    const count = Math.max(1, Number(a.count || 1));
    rounds += count;
    const items = Array.isArray(a.items) ? a.items : [];
    if (!items.length) {
      legacyRounds += count;
      continue;
    }
    for (const row of items) {
      const id = String((row && row.id) || '').trim();
      if (!id) continue;
      const prev = byItem.get(id) || { id, rounds: 0, lastAt: 0, why: '', sid: '', rank: null };
      prev.rounds += 1;
      if (at >= prev.lastAt) {
        prev.lastAt = at;
        prev.why = String((row && row.why) || '').slice(0, 40);
        prev.sid = String((row && row.sid) || '').slice(0, 36);
        prev.rank = row && row.rank !== undefined ? Number(row.rank) : null;
      }
      byItem.set(id, prev);
    }
    attributed += items.length;
    if (items.length < count) truncated += count - items.length;
  }
  return {
    rounds,
    attributed,
    legacyRounds,
    truncated,
    // 谁被派得最多 —— 报告直接点名，不用再靠人翻 actions。
    byItem: [...byItem.values()].sort((a, b) => b.rounds - a.rounds || b.lastAt - a.lastAt),
  };
}

/** 一句话文案：给报告那一行用。没有归属时明说「旧动作没有归属」，不拿总数冒充。
 *  刻意不写括号：调用方会把它整体放进一对括号里，嵌套括号读起来像乱码（实测一行两个 （））。 */
export function dispatchAttributionLine(attr, limit = 4) {
  const a = attr && typeof attr === 'object' ? attr : { rounds: 0, attributed: 0, legacyRounds: 0, byItem: [] };
  if (!a.rounds) return '近 1 小时没派过';
  const head = (Array.isArray(a.byItem) ? a.byItem : [])
    .slice(0, limit)
    .map((row) => `${row.id}×${row.rounds}${row.why ? `(${row.why})` : ''}`)
    .join('、');
  const parts = [];
  parts.push(head ? `归属 ${a.attributed}/${a.rounds} 轮：${head}` : `归属 0/${a.rounds} 轮`);
  if (a.truncated) parts.push(`另有 ${a.truncated} 轮超过 8 条上限未记明细`);
  if (a.legacyRounds) parts.push(`${a.legacyRounds} 轮是旧动作，只有 count、没记派给谁`);
  return parts.join('；');
}
