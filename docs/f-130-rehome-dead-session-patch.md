# f-130：auto 派发前先看会话是否还活着，死了就换会话（**已应用** 2026-11-06 11:0x）

> 状态：**已应用**（`index.js:1563-1723` 五个函数，接线在 `index.js:2037` 的 auto 分支）。
> `node --check index.js` 通过；`node test/sched-rehome.mjs` **25 条断言全绿**（含真派发链路 `autoTargetSession`）；
> `node scripts/rehome-dry.mjs` 拿真账本判定：15 条未收尾 auto 条目里 11 条判「该换」，f-52 的会话文件 631 分钟没动、
> d-2 的方向会话 0 分钟前还在长。真机触发要等下一次可派发的机机轮次（见 §3）。

## 1. 现状（证据，2026-11-06 00:31 实测）

| 事实 | 值 |
|---|---|
| f-52 的会话 | `item.sessionId = session-734d36fa-3f05-49ca-b5f3-a8f276627c3c` |
| 派发记录 | `runs[f-52].at = [1793810150060, 1793896302706]`，00:31 这轮结果 `scheduled` |
| 代次 | `sched.seen[f-52] = { seq: 300, at: 1793810108396, why: '基线…' }` —— **派过一轮，seq 一分没动** |
| 会话文件 | 该会话 `session.v4.jsonl.zstd` 的 mtime 2026-11-06 00:32（11:05 复查时 631 分钟前） |
| 死循环 | `rounds>0 && generation<=lastGeneration` → 每 25 分钟 idle+1 → 两次 blocked → 方向下一轮 `auto-revived`（已 3 次） |

根因：`fireViaSchedule` 只负责「把提示词投到某个 sessionId」，**不问那条会话还能不能产出回答**。

## 2. 改了什么（五段，全部在 index.js）

### 2.1 两个判定函数

- `sessionHealth(board, item, now)`（`index.js:1563`）—— 这条焦点在它的会话里最近 6 小时有没有产出过回答（`sched.seen[item.id].at`）。
- `sessionFresh(sessionId, now, lookup, maxAgeMs)`（`index.js:1581`）—— **会话文件**最近有没有在长（`sessionFiles()` 是现成映射，lookup 可注入给单测）。

### 2.2 组合判据 `shouldRehome`（`index.js:1613`）——对原设计的一次修正

原文档只按 `seen` 判「不健康就换」。拿真账本一看会出问题：d-2 的方向会话 **0 分钟前还在长**，
很多条目只是「这一轮还没轮到它回答」。只按 seen 判，等于把活从活会话里抢走，还会每轮写一条假 `auto-rehomed`。

所以三个信号一起看：

| 情况 | 判定 | 依据（2026-11-06 11:05 实测） |
|---|---|---|
| 6 小时内回答过 | 不换 | —— |
| 没回答、但会话文件还在长 | **不换**（会话活着，只是没轮到这个焦点） | d-2 方向会话 mtime = 11:04，0 分钟前 |
| 没回答、会话文件也不长 / 文件没了 | **换** | f-52 会话 mtime = 00:32，631 分钟前 |

### 2.3 换会话 + 建活会话

- `rehomeDeadSession(board, item, nextSessionId, why, now)`（`index.js:1624`）：切 `item.sessionId`、
  把 `sched.seen[item.id]` 的 seq/at 归零（旧会话的序号跟新会话无关）、写 `auto-rehomed` 日志（带 from/to/why）。
- `ensureLiveDirectionSession(controller, board, dir, now)`（`index.js:1652`）：现成的方向会话活着就复用，
  文件已经不长就 `controller.create` 建一条新的并落盘（`hostSessionId` / `hostSessionCwd`，留 `direction-session-rebuild`）。
  写盘用 `loadBoard()` 现读的那份，不拿调用方的旧 board 整份覆盖（f-60 的教训）。

### 2.4 派发前接线：`autoTargetSession`（`index.js:1687`，在 auto 分支 `index.js:2037` 调用）

把「要不要换 / 换到哪 / 该不该硬发」收成一个可单测的异步函数，返回 `{ sessionId, rehome, skipped }`：

- `rehome` 非空 → 已换会话并落盘；
- `skipped` 有值 → 出队（`schedReport('skipped')`），比如会话死了又没有可换的大方向；
- 目标跟当前同一条 → 不做无意义的「换」，避免每轮写假日志。

只改 auto 分支；`rejudge` / `direction` 的目标会话由人或方向自己的 hostSessionId 决定，不动。

## 3. 验证

| 步骤 | 命令 | 结果 |
|---|---|---|
| 语法 | `node --check index.js` | 通过 |
| 单测 | `node test/sched-rehome.mjs` | **25 passed**（原 13 条 + shouldRehome 四组合 + autoTargetSession 真派发链路 7 条） |
| 真账本判定 | `node scripts/rehome-dry.mjs --open` | 15 条未收尾 auto 条目：会换 11、不换 4；f-52/f-53 → d-2 活会话；f-61/f-106/f-130/f-134 判「不换」（回答新鲜） |

单测跑通前踩到的：`test/sched-rehome.mjs` 只解构了 `{ __health, __rehome }` 却用了 `__fresh` → `ReferenceError`。
**这是「单测写了但没跑过」的典型形态**：先修解构再跑，别把跑不过当成补丁写错。

`scripts/rehome-dry.mjs` 是只读探针：拷真账本到临时 `DSH_HOME`，对每条 `lane=auto` 条目算一遍
`sessionHealth` / `sessionFresh` / `shouldRehome`，打印「换过去会是哪条会话、它自己活不活」。
不派发、不写盘，用来在真机触发前先看判定落点对不对。

真机待验（下一次可派发的机机轮次，约 00:30 方向轮或面板「立即执行一次」后）：
- `actions` 出现 `auto-rehomed`（带 from/to/why）；
- 对应条目 `sessionId` 变成该方向的活会话，`seen[id].why` = 「换会话后重置基线」，随后 seq 开始前进；
- 同一条不再每 25 分钟进 idle。

## 4. 边界

- 不动 `fireViaSchedule` 本身（它对 direction / rejudge 也在用）。
- 不动复活逻辑（f-61 已上线）；这条只保证「复活之后投得进一条活会话」。
- 6 小时阈值沿用原文档；要调只改 `sessionHealth` / `sessionFresh` 的默认参数。
- 不碰授权、凭据、push / 部署相关逻辑。
