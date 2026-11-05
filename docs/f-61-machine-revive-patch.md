# f-61 补丁（待应用）：机机条目「复活」通道

> 状态：**未应用**。2026-11-05 这一轮 `f-61` 的机器轮次里 shell 仍起不来（`node --version` → `exit 3221225794` = 0xC0000142，
> 与 f-60 同一个沙箱侧问题，见 l-44 / f-62）。`index.js` 会被宿主直接加载，未过 `node --check` 不能改，
> 所以把改动与单测都写死在这里，等 shell 恢复后照抄。

## 1. 现状（证据，2026-11-05）

| 事实 | 位置 |
|---|---|
| 机机条目 blocked 后被调度器直接跳过 | `index.js:6806` `if (item.status === 'blocked') continue;` |
| idle 闸门只认「代次前进」 | `index.js:6810-6816` `rounds > 0 && generation <= lastGeneration` → 走 idle 分支 |
| idle 到 `AUTO_IDLE_STOP`(=2) 就判死 | `index.js:6821-6829`（另一处 `7065-7072` 是「发不出去」的同类判死） |
| 全库没有复活路径 | `grep -n 'revive\|复活\|重新武装'` 只命中 `index.js:6003` 的 `revives: 0`（f-63 新建「人提的」机机条目时带的字段，还没人用） |

后果：`lane=auto` 的 8 条（f-48~f-55）全部 blocked，`sched.autoDay.count = 0`；
f-51/52/53 的 `autoIdle` 一路涨到 142/145 才停。**人工把 blocked 改回 doing 也没用**——
`runs.autoIdle` 还在、`autoGeneration` 不前进，25 分钟后继续 idle+1 再判死。

## 2. 本轮只改这一处

**方向新一轮完成（`schedReport` 的 direction 分支、`result === 'done'`）时，把该方向下「因 idle 停住」的机机条目
重新武装一轮；每条最多 2 次。**

为什么挂在「方向新一轮」而不是定时器：大方向本来就是「这一轮该干什么」的唯一来源，
新一轮开始时正是重新评估上一轮停住之活的最佳时机；挂在定时器上会变成无意义的自动复活。

### 2.1 新增常量 + 纯函数（建议放在 `AUTO_IDLE_STOP` 那组常量之后，约 `index.js:5697`）

```js
const AUTO_REVIVE_MAX = 2;

/**
 * 机机复活：把「因 idle 停住」的机器条目重新武装一轮。
 *
 * 为什么需要：schedTick 对 blocked 直接 continue，而 idle 闸门用 generation 判断
 * 「上一轮有没有新回答」—— 会话读不到新回答时代次永远不前进，条目只能一路 idle+1
 * 到 AUTO_IDLE_STOP 被 blocked，人工改回 doing 也会 25 分钟后再次判死（f-51/52/53 到 142/145）。
 *
 * 重新武装要同时清四个值，缺一个都发不出去：
 *   - autoIdle = 0      → 下次不再是「又空转一轮」
 *   - autoGeneration = 0 → 放开 `generation <= lastGeneration` 这道闸
 *   - autoRounds = 0    → rounds>0 才走 idle 分支；不清就会在 generation 也是 0 时立刻再判 idle
 *   - autoNextAt = 0    → 别让上一轮的 8 分钟间隔继续压着
 * `revives` 单独计数并封顶 AUTO_REVIVE_MAX，避免「复活 → 空转 → 再停」的死循环。
 * 只复活 idle 停住的（autoIdle >= AUTO_IDLE_STOP）；因授权/复核/无会话停住的别动。
 */
function reviveIdleStoppedItems(board, directionId, now = Date.now()) {
  const wanted = textOf(directionId);
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const runs = sched.runs && typeof sched.runs === 'object' ? { ...sched.runs } : {};
  const revived = [];
  for (const item of board.items) {
    if (item.lane !== 'auto') continue;
    if (textOf(item.directionId) !== wanted) continue;
    if (item.status !== 'blocked') continue;
    const run = runs[item.id] && typeof runs[item.id] === 'object' ? runs[item.id] : {};
    if (Number(run.autoIdle || 0) < AUTO_IDLE_STOP) continue;
    if (Number(item.revives || 0) >= AUTO_REVIVE_MAX) continue;
    const before = textOf(item.next);
    item.status = 'open';
    item.revives = Number(item.revives || 0) + 1;
    item.revivedAt = now;
    item.updatedAt = now;
    item.next =
      `方向 ${wanted || '—'} 又起了一轮，上一轮停在 idle：先按现状重新评估（该做 / 已做完 / 绕不过什么），再决定继续或收尾。` +
      `${before ? `原下一步：${before}` : ''}`.slice(0, 400);
    runs[item.id] = {
      ...run,
      autoIdle: 0,
      autoGeneration: 0,
      autoRounds: 0,
      autoNextAt: 0,
      autoStuck: '',
      revivedAt: now,
      revivedFrom: textOf(run.lastResult) || '',
    };
    revived.push(item.id);
  }
  if (!revived.length) return revived;
  board.sched = { ...sched, runs };
  logAction(board, 'scheduler', 'auto-revived', { directionId: wanted, items: revived, max: AUTO_REVIVE_MAX });
  return revived;
}
```

> 注意 `item.next` 那行的 `.slice(0, 400)` 只截了后半段。写成先拼完整再赋值更清楚：
> `const merged = '方向 … 原下一步：…'; item.next = merged.slice(0, 400);`

### 2.2 在 `schedReport` 的 direction 分支调用（`index.js:7006-7039`）

现在结尾是：

```js
    if (tagged) logAction(board, 'scheduler', 'auto-tag', { directionId: job.directionId, count: tagged });
    board.sched = { ...cfg, jobs: cfg.jobs.filter((entry) => entry.id !== jobId) };
    logAction(board, 'scheduler', `direction-${textOf(result) || 'done'}`, {
      directionId: job.directionId,
      note: textOf(note).slice(0, 120),
    });
    saveBoard(board);
    return { ok: true, direction: dir || null, tagged, mode: cfg.mode };
```

改成（**必须在 `board.sched = {...}` 之后再复活**，否则这一行会把 `runs` 覆盖回 `cfg.runs`）：

```js
    if (tagged) logAction(board, 'scheduler', 'auto-tag', { directionId: job.directionId, count: tagged });
    board.sched = { ...cfg, jobs: cfg.jobs.filter((entry) => entry.id !== jobId) };
    logAction(board, 'scheduler', `direction-${textOf(result) || 'done'}`, {
      directionId: job.directionId,
      note: textOf(note).slice(0, 120),
    });
    // 方向新一轮真的发出去了 → 把上一轮停在 idle 的机器活重新武装一次（f-61）。
    const revived = textOf(result) === 'done' ? reviveIdleStoppedItems(board, job.directionId || (dir && dir.id) || '', now) : [];
    saveBoard(board);
    return { ok: true, direction: dir || null, tagged, revived, mode: cfg.mode };
```

## 3. 验证（shell 恢复后）

1. `node --check index.js`
2. `node test/sched-revive.mjs`（同轮已写好，见下）
3. 真机：下一次 d-2 到点（或面板「立即执行一次」）后，看 `/focus-board/sched` 的 `runs[x].autoIdle`
   被清零、`board.items` 里 f-52/f-53 回到 `open`，`actions` 里有 `auto-revived`。

## 4. 边界（本轮明确不做）

- 不复活「授权 / 复核 / 无会话」停住的条目：那不是空转，是等外部条件，复活只会白烧一轮。
- 不动 `AUTO_MAX_ROUNDS`（6）：复活是「另起一个周期」，`autoRounds` 清零后仍受 6 轮约束，
  再叠加 `revives <= 2`，单条总轮次上限 18 轮。
- 不碰授权、凭据判定、push / 部署相关逻辑。
- **应用前先重读一遍 `schedReport` 的 direction 分支**：`index.js` 今天被并行会话改过多次
  （7102 → 7147 → 7360 行），行号会漂，锚点用函数名与 `logAction('direction-…')` 那一行。
