# f-60 补丁（待应用）：saveSched 落盘前与磁盘合并「只增不减」的调度计数

> 状态：**未应用**。2026-11-05 这一轮 `f-60` 的机器轮次里 shell 起不来
> （bash / pwsh 都是 `exit 3221225794` = STATUS_DLL_INIT_FAILED），
> 没法跑 `node --check`，而 `index.js` 会被宿主直接加载 —— 未验证的语法错误会让整个插件下线。
> 所以这一轮只把改动写死在这份文档里，等 shell 恢复后照下面逐步应用。

## 1. 现状（证据）

所有写路径都是 `loadBoard() → 改 → saveBoard()` **整份覆盖**，没有版本校验、没有合并：

| 写者 | 位置 | 握着旧板多久 |
|---|---|---|
| `schedTick` / `saveSched` | `index.js:6622-6641` | 一轮内（含扫会话、autoMaintain） |
| `hostDispatch` → `ensureDirectionSession` | `index.js:1457-1477` | `controller.create()` 全程 |
| `hostDispatch` → 落 `hostSessionId` 自愈 | `index.js:1554-1562` | `controller.prompt()` 全程 |
| `schedReport` | `index.js:6774 / 6820 / 6834` | 一次报告 |
| `giteeAutoTick` | `index.js:5047-5056` | 整个 Gitee 盘查（8 个仓 fetch） |
| 面板 `POST /sched`（配置） | `index.js:6907-6920` | 一次请求 |

指纹（board.json，2026-11-05）：

- `seen[f-51/f-52/f-53].seq` 停在基线 **300**（`at: 1793810108396`，`why: 基线`），
  但 f-51 在 `1793810570730` 明确发过第 2 轮（`autoRounds: 2`）——
  代次曾 >300，随后被旧板写回 300。
- 于是机机闸门 `rounds > 0 && generation <= lastGeneration`（`index.js:6568`）**永远成立**，
  条目每 25 分钟只做 `idle + 1`，一路空转到 142/145 才被判 blocked。
- 同类丢更新：d-2 的 `hostSessionId` 从 `d673…` 被清空后又新建 `eba…`；
  `sched.lastDirectionAt` 被写回 `0`（`index.js:6522` 的常量被旧板覆盖）。

## 2. 本轮只改这一处

**只合并三个「只增不减」的计数：`seen` / `autoDay` / `lastDirectionAt`。**
`runs`、`jobs`、`directions` 的合并是另一步（jobs 是真队列，合并要小心），不在本轮。

### 2.1 新增纯函数（建议放在 `schedCfg` 之后、`runsWithinHour` 之前，约 `index.js:6486`）

```js
/**
 * 落盘前与磁盘合并「只增不减」的调度计数。
 * 长耗时写者（hostDispatch / giteeAutoTick / 面板 POST /sched）手里那份板可能是几十秒前的，
 * 整份覆盖会把别人刚写进去的代次盖回旧值 —— 2026-11-05 就因此让 seen 回到基线、
 * 机机闸门永远卡住（f-60），lastDirectionAt 也被写回 0。
 */
function mergeSchedFromDisk(local) {
  const out = {
    seen: { ...(local.seen && typeof local.seen === 'object' ? local.seen : {}) },
    autoDay: local.autoDay || null,
    lastDirectionAt: Number(local.lastDirectionAt || 0),
  };
  let disk = null;
  try {
    disk = JSON.parse(fs.readFileSync(boardPath(), 'utf8'));
  } catch {
    return out; // 读不到盘就按本轮的写（第一次落盘 / 文件坏了）
  }
  const sched = disk && disk.sched && typeof disk.sched === 'object' ? disk.sched : null;
  if (!sched) return out;

  // seen：代次只许前进。磁盘 seq 更大就采磁盘那条；一样大时取 at 更晚的（命中词/分数一起带走）。
  const diskSeen = sched.seen && typeof sched.seen === 'object' ? sched.seen : {};
  for (const [itemId, mark] of Object.entries(diskSeen)) {
    if (!mark || typeof mark !== 'object') continue;
    const mine = out.seen[itemId];
    const diskSeq = Number(mark.seq || 0);
    const mineSeq = Number((mine && mine.seq) || 0);
    if (!mine || diskSeq > mineSeq || (diskSeq === mineSeq && Number(mark.at || 0) > Number(mine.at || 0))) {
      out.seen[itemId] = mark;
    }
  }

  // autoDay：同一天取较大的 count；跨天不合并（别把昨天的预算带进今天，否则一天能跑两倍）。
  const diskDay = sched.autoDay && typeof sched.autoDay === 'object' ? sched.autoDay : null;
  const mineDay = out.autoDay && typeof out.autoDay === 'object' ? out.autoDay : null;
  if (diskDay && mineDay && diskDay.day === mineDay.day) {
    out.autoDay = {
      day: mineDay.day,
      count: Math.max(Number(diskDay.count || 0), Number(mineDay.count || 0)),
    };
  }

  // lastDirectionAt：单调递增，谁大用谁（防把大方向之间的 10 分钟间隔写回 0 而让几条方向撞车）。
  out.lastDirectionAt = Math.max(Number(sched.lastDirectionAt || 0), out.lastDirectionAt);
  return out;
}
```

### 2.2 改 `saveSched`（`index.js:6622-6641`）

现在是：

```js
  const saveSched = (extra) => {
    if (board.dirBriefDay !== localDayKey(now)) {
      board.dirBrief = directionReport(board, now);
      board.dirBriefDay = localDayKey(now);
    }
    board.sched = {
      ...cfg,
      seen,
      scan: scan.scan,
      runs,
      jobs: [...cfg.jobs, ...enqueued],
      scanAt: needScan ? now : scanAt,
      autoDay,
      autoAt: autoReport ? now : autoAt,
      lastDirectionAt,
      ...extra,
    };
    saveBoard(board);
  };
```

改成：

```js
  const saveSched = (extra) => {
    if (board.dirBriefDay !== localDayKey(now)) {
      board.dirBrief = directionReport(board, now);
      board.dirBriefDay = localDayKey(now);
    }
    // f-60：整份覆盖前先跟磁盘对一次「只增不减」的计数，别把别人刚写的代次/预算盖回旧值。
    const merged = mergeSchedFromDisk({ seen, autoDay, lastDirectionAt });
    board.sched = {
      ...cfg,
      seen: merged.seen,
      scan: scan.scan,
      runs,
      jobs: [...cfg.jobs, ...enqueued],
      scanAt: needScan ? now : scanAt,
      autoDay: merged.autoDay,
      autoAt: autoReport ? now : autoAt,
      lastDirectionAt: merged.lastDirectionAt,
      ...extra,
    };
    saveBoard(board);
  };
```

注意两处：`extra` 仍然最后展开（当前调用点只传 `lastTick` / `lastMode`，不冲突）；
`autoDay` 可能是 `{day,count}` 对象，`merged.autoDay` 保持同一形状，别改成数字。

## 3. 验证（shell 恢复后按顺序）

1. `node --check index.js`
2. `node test/sched-merge.mjs`（本轮同时写好的用例，见第 4 节）
3. 真机：重载宿主（`plugin_manager set_bundle` 关→开）后 `curl http://127.0.0.1:59492/focus-board/sched`，
   确认 `cfg.seen` 的 seq **只增不减**；等一个 tick 周期后再看一次，回退即失败。

## 4. `test/sched-merge.mjs`（同轮已写好并落盘，只差跑）

> 实际文件：`test/sched-merge.mjs`。下面是**同内容**存档，以文件为准（文件里用 `copyPath.href`
> 做 `import()`，比 `pathToFileURL(pathname)` 在 Windows 上更稳；`pathToFileURL` 那段是早期草稿）。


```js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-merge-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

// 内部函数没有导出：把 index.js 复制一份到插件目录下的 test/.tmp（同进程能解析到 node_modules），
// 末尾追加一行导出。跑完即弃，别提交这个副本。
const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(copyPath, `${fs.readFileSync(srcPath, 'utf8')}\nexport { mergeSchedFromDisk as __merge };\n`);

const { __merge } = await import(pathToFileURL(copyPath.pathname).href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const write = (sched) => fs.writeFileSync(boardFile, JSON.stringify({ items: [], sched }, null, 2));

let pass = 0;
const ok = (cond, name) => {
  if (!cond) {
    console.error(`FAIL ${name}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

// 1) 磁盘上的代次更大 → 采磁盘，内存里的旧值不许回退
write({ seen: { 'f-1': { seq: 500, at: 2000, matched: true } } });
let out = __merge({ seen: { 'f-1': { seq: 400, at: 1000 } }, autoDay: null, lastDirectionAt: 0 });
ok(out.seen['f-1'].seq === 500, 'seen 取磁盘较大的 seq（400 不回退 500）');

// 2) 内存更大 → 采内存
out = __merge({ seen: { 'f-2': { seq: 700, at: 3000 } }, autoDay: null, lastDirectionAt: 0 });
ok(out.seen['f-2'].seq === 700, 'seen 取内存较大的 seq');

// 3) 同 seq 取 at 更晚的那条（命中词不丢）
write({ seen: { 'f-3': { seq: 9, at: 1000, hits: ['旧'] } } });
out = __merge({ seen: { 'f-3': { seq: 9, at: 5000, hits: ['新'] } }, autoDay: null, lastDirectionAt: 0 });
ok(out.seen['f-3'].at === 5000, 'seen 同 seq 取 at 更晚的');

// 4) autoDay 同日取大
write({ seen: {}, autoDay: { day: '2026-11-05', count: 7 } });
out = __merge({ seen: {}, autoDay: { day: '2026-11-05', count: 3 }, lastDirectionAt: 0 });
ok(out.autoDay.count === 7, 'autoDay 同日取较大 count');

// 5) autoDay 跨天不合并（今天从 0 重新算）
write({ seen: {}, autoDay: { day: '2026-11-04', count: 7 } });
out = __merge({ seen: {}, autoDay: { day: '2026-11-05', count: 0 }, lastDirectionAt: 0 });
ok(out.autoDay.day === '2026-11-05' && out.autoDay.count === 0, 'autoDay 跨天不合并');

// 6) lastDirectionAt 单调递增
write({ seen: {}, lastDirectionAt: 999 });
out = __merge({ seen: {}, autoDay: null, lastDirectionAt: 0 });
ok(out.lastDirectionAt === 999, 'lastDirectionAt 不回退到 0');

// 7) 没有盘 / 空盘时不抛，按本轮值写
fs.rmSync(boardFile);
out = __merge({ seen: { 'f-9': { seq: 1, at: 1 } }, autoDay: null, lastDirectionAt: 5 });
ok(out.seen['f-9'].seq === 1 && out.lastDirectionAt === 5, '无盘时按本轮值返回');

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
```

## 5. 边界（本轮明确不做）

- 不合并 `runs` / `jobs` / `items`：那是另一个层次（真队列、真状态），要单独立条。
- 不引入文件锁 / 版本号：本轮只保证「这三个计数不回退」，把最贵的症状（代次卡死）先去掉。
- 不碰授权、凭据判定、push / 部署相关逻辑。
