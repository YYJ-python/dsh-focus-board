# f-129：tick 心跳别把调度证据冲掉（**已应用** 2026-11-06 10:4x）

> 状态：**已应用并在宿主生效**（`index.js:9163-9192`，2026-11-06 10:39 起新逻辑生效，10:49 出现第一条心跳标记）。
> `node --check index.js` 通过，`test/sched-log-noise.mjs` 7 条断言全绿，`scripts/tick-sim.mjs --hours 24`
> 快进实测 144 条/天（改前 tick 占日志 74%）。真机证据见 §3。

## 1. 现状（证据，2026-11-06 10:32 实测 `node scripts/sched-report.mjs`）

| 事实 | 位置 / 数 |
|---|---|
| 每轮盘点都写一条 `tick` | 改前 `index.js` 里 `logAction(board,'scheduler','tick',…)`（现 `9163-9192`） |
| 盘点节奏 | `index.js:8719-8720`：collab `tickSec=30`，其余 `60` → 一昼夜 1440~2880 条 |
| 环形缓冲 | `ACTION_LOG_MAX = 1200`（`logAction` 里 `slice(-1200)`，`index.js:9439`） |
| 实测占比 | `board.json` 里 tick **883/1200 = 74%**（改前基线存 `docs/f-129-before.json` / `.txt`） |

后果：d-2 的活是「读调度日志找空转」，可是窗口不到一天（30s 一轮 → 1200 条只够 10 小时），
`direction-queued` / `auto-revived` / `host-auto-scheduled` / `auto-stuck` 这些真信号被心跳挤掉。

## 2. 改了什么（本轮只动这一处）

tick 改为**条件写**：有产出、或距上一条 tick ≥10 分钟（保底心跳）、或从没写过时才落盘。

```js
  // f-129：心跳别把证据冲掉。只在「有产出 / 心跳到期 / 第一次」时写，其余跳过。
  const TICK_LOG_MIN_GAP_MS = 10 * 60 * 1000;
  let lastTickLogAt = 0;
  { /* 从 board.actions 尾部往前找最近一条 type==='tick' 的 at */ }
  const tickProduced = enqueued.length > 0 || dir.jobs.length > 0 || scan.matched.length > 0;
  const tickDue = !lastTickLogAt || now - lastTickLogAt >= TICK_LOG_MIN_GAP_MS;
  if (tickProduced || tickDue) {
    logAction(board, 'scheduler', 'tick', {
      at: now, // ← 见下面注意 1
      mode: cfg.mode,
      enqueued: enqueued.length + dir.jobs.length,
      matched: scan.matched.map((hit) => `${hit.itemId}#${hit.seq}(${hit.score})`),
      jobs: enqueued.map((job) => `${job.id}:${job.kind}:${job.itemId}`),
      ...(tickProduced || !lastTickLogAt ? {} : { tickHeartbeat: true }),
    });
  }
```

注意（都是实测踩出来的，不是推演）：

1. **必须显式写 `at: now`**。`logAction` 默认 `at: Date.now()`（`index.js:9438`），而心跳判定比的是
   `schedTick(now)` 传进来的时钟。原补丁没带 `at` 时，`test/sched-log-noise.mjs` 用固定时钟 `T0` 跑出
   4 条假失败（第二次 tick 也写了）：条目 `at` 是真实时钟、`now` 是 T0，差值永远 ≥10 分钟 → 每轮都判「到期」。
   生产里两者相同，所以线上不带 `at` 也不会坏，但**单测永远测不到心跳规则**。带上 `at: now` 后两边同源。
2. `enqueued.length + dir.jobs.length` 才是真实产出数（原来只报 `enqueued.length`，方向任务看着像 0）。
3. 常量放函数内，不引模块级新常量（`TICK_*` 在别处已有同名风险）；`mode-change` 仍是单独一条 action，不受影响。
4. 不动 `auto-idle-stop` 的写法，不动 `ACTION_LOG_MAX`，不碰授权 / 凭据 / push / 部署。

## 3. 验证（已跑；只剩真机复测）

| 步骤 | 命令 | 结果 |
|---|---|---|
| 语法 | `node --check index.js` | 通过（无输出、exit 0） |
| 单测 | `node test/sched-log-noise.mjs` | **7 passed**：首次写 / 61s 空轮不写 / 11 分钟写且带 `tickHeartbeat` / 心跳后 61s 又不写 / 跳过日志时 `lastTick` 照常前进 |
| 快进实测 | `node scripts/tick-sim.mjs --hours 24` | **tick 144 条/天**（保底心跳 142 + 有产出 2），真信号照常落盘（`direction-queued` / `direction-discover-queued` / `auto-queued` 各 1）；窗口从 10 小时拉到 ~200 小时 |

`tick-sim.mjs` 是什么：拷一份**真账本**到临时 `DSH_HOME`，把 `index.js` 拷进 `test/.tmp/` 追加一行导出，
按 30 秒一步快进 24 小时，直接数出「一天写多少 tick」。真账本一个字节不碰（清理是尽力而为）。
它把 f-129 的验收从「人等一天」变成「机器 1 分钟出数」，下次任何改动动了 tick 节奏都能拿它回归。

真机复测（2026-11-06 11:0x 实测，已生效）：

```
10:30–10:38  每分钟一条 tick（旧逻辑，tickSec=60）
10:49:01     tickHeartbeat:true   ← 空轮到点才写，间隔 11 分钟（旧逻辑必写 11 条）
10:50:01     matched:["f-106#31325(9)"]        ← 有产出，照写
10:52:01     jobs:["j-207:auto:f-137"]         ← 机机派活，照写
11:03:01     jobs:["j-209:auto:f-129"]
```

判据全部命中：心跳只在到期时出现、有产出的轮次一条不少、`tickHeartbeat` 字段只可能由新代码写出
（宿主里跑的就是新逻辑）。之后 `node scripts/sched-report.mjs` 观察 tick 占比随环形缓冲轮换下降即可。

**别被存量占比骗了**（2026-11-06 11:08 踩到）：改完 30 分钟，`sched-report` 仍显示「存量 tick 74%」——
那是环形缓冲里的历史（890 条旧 tick 要等新条目把它们顶出去，按新节奏要上百小时）。所以报告
已改成两行并列：**存量**占比（历史，别用来判断当前节奏）+ **近 1 小时写入口径**（tick 条数 / 占比 / 心跳数）。
11:08 实测近 1 小时 51%，其中大半还是改前那半小时的旧心跳；下一小时才会落到 ~6 条/小时。
不这么分开，d-2 每轮都会把「存量 74%」当成「没修好」重开一次。

## 5. 边界

- 不改 `auto-idle-stop`（那条是另一件事）。
- 不改 `ACTION_LOG_MAX`：日志总量不变，只是把心跳的份额让给真信号。
