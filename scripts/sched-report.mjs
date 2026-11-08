#!/usr/bin/env node
/**
 * 焦点台调度体检（只读）。
 *
 * 为什么有这个：d-2 每轮都要「读调度日志与面板数据，找空转 / 漏判 / 拥堵 / 撞车」，
 * 以前每轮都靠人肉 grep board.json 数条数，既慢又容易数错（f-129 就是这么发现的）。
 * 现在一条命令给结论，谁接手都先跑它，不用再重新推导。
 *
 * 用法：
 *   node scripts/sched-report.mjs            # 人看的摘要
 *   node scripts/sched-report.mjs --json     # 给机器/断言用的原始统计
 *   node scripts/sched-report.mjs --home D:\tmp\dsh-home   # 指定 DSH_HOME（默认读环境变量或 ~/.dsh）
 *
 * 它只读账本，不写任何东西；对 board.json 的结构只做「有就统计、没有就跳过」的宽容处理。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codeFreshness, freshnessLine } from './freshness.mjs';
// f-640：blocked 条目的恢复判据分类只有一份实现（blocked-audit.mjs），报告直接复用它，
// 不再复制一套正则 —— 复制一次就会漂移（l-702 的教训）。
import { classifyRecovery } from './blocked-audit.mjs';
// f-698：派发归属只算一份（写方 index.js，读方本报告），别在报告里再写一遍聚合（l-702）。
import { dispatchAttributionWithinHour, dispatchAttributionLine } from './dispatch-attribution.mjs';
// f-730：「是不是机机车厢」的唯一口径（见该文件头注释：不拿 stall.owner 兜底）。
import { isMachineLane } from './machine-lane.mjs';

const args = process.argv.slice(2);
const wantJson = args.includes('--json');
const homeFlag = args.indexOf('--home');
const home =
  (homeFlag >= 0 && args[homeFlag + 1]) || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardFile = path.join(home, 'focus-board', 'board.json');

// 环形缓冲上限从 index.js 里读，别在报告里复制一份常量 —— 复制就会漂移（f-169）。
function actionLogMax() {
  try {
    const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const hit = /const ACTION_LOG_MAX = (\d+)/.exec(src);
    if (hit) return Number(hit[1]);
  } catch {
    /* 读不到就用默认值 */
  }
  return 1200;
}
const ACTION_LOG_MAX = actionLogMax();

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const now = Date.now();

// f-621：死会话判据的两把尺子（并集）。原判据只有 seen.at 超 6 小时，于是「会话根本没回话」
// 这一类（waste 里记成 no-scan）在死会话那一行永远是 0 —— 同一份报告上半段写
// 「空转明细 f-560(no-scan)×3」、下半段写「死会话嫌疑 0 条（还开着的都还在产出）」，两行互相打脸，
// 人只能靠 Top5 猜（d-2 巡检 2026-11-07 23:08 实测）。阈值出处：NO_SCAN_MIN 取 idle 强制打停(5)
// 之前 2 轮，NO_SCAN_SEEN_MS 取一轮主动扫描的 25 分钟冷静期之上。
const STALE_SEEN_MS = 6 * HOUR; // 老判据，沿用 f-148 的口径
const NO_SCAN_MIN = 3; // 连续 3 轮没回话才算「不是偶然」
const NO_SCAN_SEEN_MS = 1 * HOUR; // 刚派下去 / 刚换会话的不算死

/**
 * f-688 / f-699：空转归因的标签索引 —— 只描述事实，不写「正常/不算缺陷」这类评价。
 * 键是**当前** why 取值（见 index.js 的 whyNoop）；旧键先经 WHY_ALIAS 归一，认不出的按历史样本单列。
 * 前一版把「不在 machineSessions」一律叫「人的会话被借用」，逐条核对发现 12/12 其实是方向宿主会话。
 */
const WHY_LABELS = {
  'no-session': '条目没有会话归属',
  'direction-host': '落在方向宿主会话（机机车道）',
  'machine-busy': '机机会话还在跑上一轮',
  'machine-silent': '机机会话说完了但账本没改',
  'human-chat': '落在人的对话里',
  'session-switched': '本轮换过会话',
};

function readBoard() {
  const raw = fs.readFileSync(boardFile, 'utf8');
  return { board: JSON.parse(raw), bytes: Buffer.byteLength(raw) };
}

function fmtAgo(ms) {
  if (!ms) return '—';
  const delta = now - ms;
  if (delta < 0) return `+${Math.round(-delta / 60000)} 分钟（未来）`;
  if (delta < HOUR) return `${Math.round(delta / 60000)} 分钟前`;
  if (delta < DAY) return `${(delta / HOUR).toFixed(1)} 小时前`;
  return `${(delta / DAY).toFixed(1)} 天前`;
}

/**
 * f-621：把 waste.recent 按条目汇总一次，给「空转明细」与「死会话判据」共用同一份数字。
 * 两行各算一遍迟早分叉 —— 那正是这次要修的毛病（同一份报告里 ×3 与 0 条并存）。
 *
 * count 的语义沿用 f-607：它是「该条目在窗口内的总样本数」，同一批被分桶截断保留的多行共享
 * 同一个值；把多行的 count 相加会重复计数（f-607 实测连推 8 次算成 1336）。所以逐条目取 max，
 * 再与窗口里的行数取大 —— 老账本的行没有 count 字段时回落到行数，迁移期照样说得通。
 */
export function wasteSummary(wasteRecent) {
  const rows = Array.isArray(wasteRecent) ? wasteRecent : [];
  const byItem = new Map();
  for (const row of rows) {
    if (!row || !row.itemId) continue;
    const id = String(row.itemId);
    const kind = String(row.kind || 'unknown');
    const prev = byItem.get(id) || {
      id,
      rows: 0,
      countMax: 0,
      kindRows: new Map(),
      lastAt: 0,
      lastNoScanAt: 0,
      total: 0,
    };
    prev.rows += 1;
    prev.countMax = Math.max(prev.countMax, Number(row.count || 0));
    prev.kindRows.set(kind, (prev.kindRows.get(kind) || 0) + 1);
    const at = Number(row.at || 0);
    prev.lastAt = Math.max(prev.lastAt, at);
    if (kind === 'no-scan') prev.lastNoScanAt = Math.max(prev.lastNoScanAt, at);
    byItem.set(id, prev);
  }
  for (const summary of byItem.values()) {
    summary.total = Math.max(summary.countMax, summary.rows);
    // 某一类的真实条数：只有该条目窗口里「只有这一类」时，total 才等于它的条数；
    // 混了别的类就只认窗口里看得到的行数（下界），不拿 total 冒充 —— 宁可报少不报错。
    summary.countOf = (kind) =>
      summary.kindRows.size === 1 && summary.kindRows.has(kind) ? summary.total : Number(summary.kindRows.get(kind) || 0);
  }
  return byItem;
}

/**
 * f-693：判据①的「有效轮次 17%」是**存量**指标 —— `waste.rounds` 是环形窗口里所有历史轮次，
 * 分母里混着已经收尾/已停的条目（04:39 实测：最近 8 条空转样本里 7 条目标现已 done，
 * 而车道此刻可推进 0 条）。17% 被当成「机器在瞎派」的证据已经误读两次（l-722、l-749）。
 *
 * 这个函数**不给「当前有效率」编一个数**：账本只存了 per-item 的 null 样本，没存 per-item 轮次，
 * 硬算出来的「当前效率」是假的（那正好是 l-722 那类错误的第二次）。它只做一件可核的事 ——
 * 把近窗口空转样本按**条目当前状态**分桶，让报告能并排打印两个口径：
 *   included（open|doing，仍在办）· excludedDone · excludedBlocked · excludedDropped · missing
 * rate = included / total（近窗口样本里仍在办条目的占比）；没有样本、或**机机车道**可推进 0 条 → null。
 * advanceable 只数 lane=auto：waste 样本本来就只由机机 tick 记（schedTick 的 open|doing 白名单），
 * 拿人车厢的 open 去撑这个分母会让「可推进 0 条」那句和「车道健康度」那一行对不上。
 */
export function effectiveRate(board, waste) {
  const items = Array.isArray(board && board.items) ? board.items : [];
  const status = new Map(
    items.filter((it) => it && it.id).map((it) => [String(it.id), String(it.status || '')]),
  );
  const summary = wasteSummary(waste && waste.recent);
  const buckets = { included: 0, excludedDone: 0, excludedBlocked: 0, excludedDropped: 0, missing: 0 };
  for (const row of summary.values()) {
    const st = status.get(row.id);
    if (st === 'open' || st === 'doing') buckets.included += row.total;
    else if (st === 'done') buckets.excludedDone += row.total;
    else if (st === 'blocked') buckets.excludedBlocked += row.total;
    else if (st === 'dropped') buckets.excludedDropped += row.total;
    else buckets.missing += row.total;
  }
  const advanceable = items.filter(
    (it) => isMachineLane(it) && (it.status === 'open' || it.status === 'doing'),
  ).length;
  const total =
    buckets.included + buckets.excludedDone + buckets.excludedBlocked + buckets.excludedDropped + buckets.missing;
  return {
    ...buckets,
    total,
    excludedClosed: buckets.excludedDone + buckets.excludedBlocked + buckets.excludedDropped,
    advanceable,
    rate: advanceable > 0 && total > 0 ? buckets.included / total : null,
  };
}

/**
 * f-621：死会话嫌疑 = 两类并集。
 *   stale   —— seen.at 超 6 小时没动（老判据，f-148）
 *   no-scan —— 窗口内 no-scan ≥ 3 次，且 seen.at 已超 1 小时（会话压根没回话，不是「刚派下去」）
 * 只算还开着的（open/doing）：done/blocked 的 seen 本来就不会再动（f-148 的教训）。
 * 返回 { rows, skipped, noScanOpen }，noScanOpen 给「0 条」时的口径说明用。
 */
export function deadSessionScan(board, at = Date.now()) {
  const schedRaw = board && board.sched && typeof board.sched === 'object' ? board.sched : {};
  const items = Array.isArray(board && board.items) ? board.items : [];
  const seen = schedRaw.seen && typeof schedRaw.seen === 'object' ? schedRaw.seen : {};
  const runs = schedRaw.runs && typeof schedRaw.runs === 'object' ? schedRaw.runs : {};
  const waste = wasteSummary(schedRaw.waste && schedRaw.waste.recent);
  const OPEN = new Set(['open', 'doing']);
  const rows = [];
  let skipped = 0;
  let noScanOpen = 0;
  for (const item of items) {
    if (!item || item.lane !== 'auto' || !item.id) continue;
    const id = String(item.id);
    const mark = seen[id] && typeof seen[id] === 'object' ? seen[id] : {};
    const seenAt = Number(mark.at || 0);
    const summary = waste.get(id);
    const noScan = summary ? summary.countOf('no-scan') : 0;
    const isOpen = OPEN.has(String(item.status || ''));
    if (isOpen && noScan > 0) noScanOpen += noScan;
    const stale = seenAt > 0 && at - seenAt >= STALE_SEEN_MS;
    const quietNoScan = seenAt > 0 && at - seenAt >= NO_SCAN_SEEN_MS && noScan >= NO_SCAN_MIN;
    if (!stale && !quietNoScan) continue;
    if (!isOpen) {
      skipped += 1;
      continue;
    }
    const run = runs[id] && typeof runs[id] === 'object' ? runs[id] : {};
    const runSession = String(run.autoSessionId || '');
    rows.push({
      id,
      seq: Number(mark.seq || 0),
      at: seenAt,
      status: item.status,
      stale,
      noScan,
      noScanLastAt: summary ? summary.lastNoScanAt : 0,
      // f-620：条目换过会话（runs.autoSessionId 与 item.sessionId 不同）时序号回落不算「没扫描」，
      // 这时的 no-scan 可能只是换绑前的历史样本 —— 标出来，别让两条机制互相打脸。
      sessionSwitched: Boolean(runSession) && runSession !== String(item.sessionId || ''),
    });
  }
  return { rows, skipped, noScanOpen };
}

function main() {
  let loaded;
  try {
    loaded = readBoard();
  } catch (error) {
    console.error(`读不到账本：${boardFile}\n${error && error.message ? error.message : error}`);
    process.exitCode = 2;
    return;
  }
  const { board, bytes } = loaded;
  const actions = Array.isArray(board.actions) ? board.actions : [];
  const items = Array.isArray(board.items) ? board.items : [];
  const sched = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const byType = new Map();
  for (const entry of actions) {
    const type = entry && typeof entry.type === 'string' ? entry.type : '?';
    byType.set(type, (byType.get(type) || 0) + 1);
  }
  const count = (type) => byType.get(type) || 0;

  // 心跳占比：tick 是不是把日志窗口吃掉了
  const tickRows = actions.filter((entry) => entry && entry.type === 'tick');
  const heartbeat = tickRows.filter((entry) => entry && entry.tickHeartbeat === true).length;

  // 空转：idle-stop 残留 + 每条被停了多久
  const idleStop = new Map();
  for (const entry of actions) {
    if (!entry || entry.type !== 'auto-idle-stop' || !entry.itemId) continue;
    const prev = idleStop.get(entry.itemId) || { count: 0, idle: 0, lastAt: 0 };
    idleStop.set(entry.itemId, {
      count: prev.count + 1,
      idle: Math.max(prev.idle, Number(entry.idle || 0)),
      lastAt: Math.max(prev.lastAt, Number(entry.at || 0)),
    });
  }

  // 机机车道（f-730：口径统一走 isMachineLane，不再各写各的表达式）
  const machine = items.filter((entry) => isMachineLane(entry));
  const machineByStatus = {};
  for (const entry of machine) {
    const key = String(entry.status || '?');
    machineByStatus[key] = (machineByStatus[key] || 0) + 1;
  }
  // 全账本 blocked（含 lane 缺省的老条目）—— 只用于在「车道健康度」那行标注口径，
  // 免得「机机 blocked 0 条」与「blocked 复查 2 条」看起来自相矛盾。
  const blockedAll = items.filter((entry) => entry && String(entry.status || '') === 'blocked');
  const blockedUnlabeled = blockedAll.filter((entry) => !String(entry.lane || '').trim());

  // 队列：谁在排、最老多久
  const jobs = Array.isArray(sched.jobs) ? sched.jobs : [];
  const oldestJob = jobs.reduce(
    (oldest, job) => (!oldest || Number(job.at || 0) < Number(oldest.at || 0) ? job : oldest),
    null,
  );

  // 死会话嫌疑：f-621 起是两类并集 —— seen.at 超 6 小时（老判据）∪ no-scan≥3 且 seen.at 超 1 小时。
  // f-148：只算还开着的（open/doing）。done/blocked/dropped 的 seen 本来就不会再动，
  // 混进来会让「死会话嫌疑 38 条」变成三十多条假警报（实测 36 条里只有 4 条真开着）。
  const dead = deadSessionScan(board);
  const staleSeen = dead.rows;
  const staleSkipped = dead.skipped;

  // 近 1 小时「写入口径」：存量占比会被环形缓冲里的历史拖住（f-129 改完当天，
  // 存量还是 74%，但实际每小时只写 6 条 —— 只看存量会误判成「没修好」，d-2 会反复重开这条）。
  const recentRows = actions.filter((entry) => entry && Number(entry.at || 0) >= now - HOUR);
  const recentTicks = recentRows.filter((entry) => entry && entry.type === 'tick');
  const recentHeartbeat = recentTicks.filter((entry) => entry && entry.tickHeartbeat === true).length;
  const recent = {
    actions: recentRows.length,
    ticks: recentTicks.length,
    heartbeat: recentHeartbeat,
    share: recentRows.length ? recentTicks.length / recentRows.length : 0,
  };

  const stats = {
    home,
    boardFile,
    bytes,
    actions: actions.length,
    byType: Object.fromEntries([...byType.entries()].sort((a, b) => b[1] - a[1])),
    tick: { total: tickRows.length, heartbeat, share: actions.length ? tickRows.length / actions.length : 0 },
    recent,
    idleStop: [...idleStop.entries()]
      .map(([id, value]) => ({ id, ...value }))
      .sort((a, b) => b.count - a.count),
    machine: { total: machine.length, byStatus: machineByStatus },
    jobs: jobs.map((job) => ({ id: job.id, kind: job.kind, at: Number(job.at || 0), executor: job.executor || '' })),
    oldestJob: oldestJob ? { id: oldestJob.id, kind: oldestJob.kind, at: Number(oldestJob.at || 0) } : null,
    staleSeen,
    staleSeenSkipped: staleSkipped,
    // f-621：「死会话 0 条」也要能交代窗口里的 no-scan 有多少 —— 否则两行口径又对不上。
    noScanOpen: dead.noScanOpen,
    autoDay: sched.autoDay || null,
    // f-407：报告自己的 stats 也是一张白名单 —— 漏了这两个键，下面「有效轮次 / 串行跳过」
    // 永远走空分支（waste 明明在账本里，报告却打不出来）。与 f-60 的 sched 白名单同形。
    waste: sched.waste && typeof sched.waste === 'object' ? sched.waste : null,
    // f-693：判据①的两个口径都要能从 --json 读到（报告里并排打印的那两个数）。
    effective:
      sched.waste && typeof sched.waste === 'object' ? effectiveRate(board, sched.waste) : null,
    // f-698：派发归属也要进 stats 白名单（f-407 的坑：漏键 = 下游永远走空分支）。
    // f-702：退役方向的原生定时任务必须为 0（有就是白烧小时级唤醒）。
    retiredDirs: (() => {
      const dirs = Array.isArray(board.directions) ? board.directions : [];
      const retired = dirs.filter((dir) => dir && String(dir.status || '') === 'retired');
      const alive = retired.filter((dir) => String(dir.nativeScheduleId || '').trim());
      return { total: retired.length, withNative: alive.map((dir) => dir.id), ids: retired.map((dir) => dir.id) };
    })(),
    dispatch: dispatchAttributionWithinHour(board, now),
    serializedSkipped: Number(sched.serializedSkipped || 0),
    serializedAt: Number(sched.serializedAt || 0),
    mode: sched.mode || '',
    lastTickAt: Number(sched.lastTick || 0),
  };

  if (wantJson) {
    console.log(JSON.stringify(stats, null, 2));
    return;
  }

  const pct = (value) => `${(value * 100).toFixed(0)}%`;
  const lines = [];
  lines.push(`焦点台调度体检 · ${new Date(now).toLocaleString('zh-CN')}`);
  lines.push(`账本 ${boardFile}（${(bytes / 1024).toFixed(0)} KB）· 模式 ${stats.mode || '?'} · 上次盘点 ${fmtAgo(stats.lastTickAt)}`);
  lines.push(
    `动作 ${actions.length} 条｜存量 tick ${tickRows.length}（${pct(stats.tick.share)}，其中心跳保底 ${heartbeat}）` +
      ` ← 这是环形缓冲里的历史，改完口径后要几小时才轮换掉，别拿它判断当前节奏`,
  );
  lines.push(
    `近 1 小时新增 ${recent.actions} 条｜tick ${recent.ticks}（${pct(recent.share)}，心跳保底 ${recent.heartbeat}）` +
      (recent.share > 0.15
        ? `  ← tick 偏多：心跳只有 ${recent.heartbeat} 条，其余是「有产出」触发的；f-169 已改成只在新回答时写，宿主载入后会回落`
        : ''),
  );
  // f-169：窗口多长要按「当前写入速率」算，不是拍脑袋。上限 8000 条，速率按近 1 小时实测算。
  if (recent.actions > 0) {
    const windowHours = ACTION_LOG_MAX / recent.actions;
    lines.push(
      `日志窗口：${ACTION_LOG_MAX} 条 ÷ 近 1 小时 ${recent.actions} 条 ≈ ${windowHours.toFixed(1)} 小时` +
        (windowHours < 24 ? '  ← 不到一天，按 f-129 的目标还欠' : ''),
    );
  }
  if (idleStop.length) {
    const rows = [...idleStop.entries()]
      .map(([id, value]) => ({ id, ...value }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);
    lines.push(`空转残留 ${rows.reduce((sum, row) => sum + row.count, 0)} 条：${rows.map((row) => `${row.id}×${row.count}(idle 到 ${row.idle})`).join('、')}`);
  } else {
    lines.push('空转残留 0 条');
  }
  // f-488：经验库容量与「下一批会被淘汰的是谁」—— 淘汰按价值（retired 先走 → 用得少的先走），
  // 不按时间，所以这里要把「谁在候选名单上」显出来：是噪声还是资产，一眼可判断。
  {
    const lessons = Array.isArray(board.lessons) ? board.lessons : [];
    const max = 300;
    const scored = lessons
      .map((lesson) => ({
        id: String((lesson && lesson.id) || '?'),
        score: (lesson && String(lesson.status) === 'retired') ? -1 : Number((lesson && lesson.hits) || 0) + Number((lesson && lesson.injected) || 0) * 2,
        title: String((lesson && lesson.title) || '').slice(0, 24),
      }))
      .sort((a, b) => a.score - b.score);
    const head = scored.slice(0, 3).map((row) => `${row.id}(分=${row.score})`);
    lines.push(`经验 ${lessons.length}/${max}${lessons.length >= max ? '（已满：再来一条就按价值淘汰最上面的）' : ''}${head.length ? ` · 下一个被淘汰会是：${head.join('、')}` : ''}`);
    // f-498：第 7 条的判据要的是「每周新增/升级与重复犯错次数同时可查」，容量行回答不了这个。
    lines.push(lessonWeekLine(lessons, Date.now()));
    // f-535：七品质的探针结果由 doctorTick 落进 sched.quality（单一来源），这里只显示，不另算。
    const quality = Array.isArray((board.sched || {}).quality) ? board.sched.quality : null;
    if (quality && quality.length) {
      const marks = quality
        .map((row) => `${row.name}${row.state === 'ok' ? '✓' : row.state === 'gap' ? '✗' : '·'}`)
        .join(' ');
      const gaps = quality.filter((row) => row.state === 'gap').map((row) => `${row.name}（${row.detail}）`);
      const noData = quality.filter((row) => row.state !== 'ok' && row.state !== 'gap').map((row) => row.name);
      // f-731：三档分开 —— no-data 不是「兑现」。以前只要没有 gap 就打「全部兑现」，
      // 结果行里两个 `·`（没有数据）被这句话盖住了。
      const verdict = gaps.length
        ? ` · 未兑现：${gaps.join('；')}${noData.length ? ` · 无数据：${noData.join('、')}` : ''}`
        : noData.length
          ? ` · 兑现 ${quality.length - noData.length}/${quality.length}，无数据：${noData.join('、')}（没证据 ≠ 达标）`
          : ' · 全部兑现';
      // f-765：这份分数是 doctorTick 落下的**缓存**，不标采样时刻就会被当成实时值 ——
      // 实测 14:02：qualityAt 是 196 分钟前，行里写「干活利索 无数据」，而同屏下面的
      // 实时口径已经是「仍在办 8/26（31%）」，两行看起来互相打脸。
      const qAt = Number((board.sched || {}).qualityAt || 0);
      let ageNote = '';
      if (!qAt) ageNote = '（采样时刻未知）';
      else {
        const mins = Math.max(0, Math.round((Date.now() - qAt) / 60000));
        ageNote = mins < 30 ? '（新：算于 ' + mins + ' 分钟前）' : `（算于 ${mins} 分钟前）`;
        if (mins >= 6 * 60) ageNote += ' · 已过期，看实时口径请参考下面的空转归因/车道健康度';
      }
      lines.push(`七品质：${marks}${verdict}${ageNote}`);
    } else {
      // f-606：以前只会说「等一次自检 tick」，分不清「真没到 6 小时」与「每次都失败被吞掉」。
      // 三选一（按证据判读，不猜）：
      const schedNow = board.sched || {};
      const triedAt = Number(schedNow.doctorTriedAt || 0);
      const err = String(schedNow.doctorErr || '').trim();
      const when = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
      if (triedAt && err) {
        lines.push(`七品质：doctor 跑过但失败了（最近 ${when(triedAt)}）—— ${err.slice(0, 160)}`);
      } else if (triedAt) {
        const mins = Math.max(0, Math.round((Date.now() - triedAt) / 60000));
        lines.push(`七品质：doctor 最近一次尝试在 ${when(triedAt)}（${mins} 分钟前）但没留下结果 —— 看 doctorErr 是否为空/被抹`);
      } else {
        lines.push('七品质：本进程从未调用 doctorTick（6h 节流未到、或宿主 setInterval 没走到）—— 不是「等一次 tick」那么简单');
      }
    }
    // f-536：空转总数看不出「谁在烧轮次」。按 itemId 聚合 waste.recent，直接点名，
    // idle≥3 的标出来 —— 这些条目再派下去大概率还是只写一条 note。
    const wasteRecent = Array.isArray((board.sched || {}).waste && board.sched.waste.recent) ? board.sched.waste.recent : [];
    if (wasteRecent.length) {
      const byItem = new Map();
      for (const row of wasteRecent) {
        const id = String((row && row.itemId) || '?');
        const at = Number((row && row.at) || 0);
        const prev = byItem.get(id) || { id, count: 0, rows: 0, idle: 0, lastAt: 0, super: false };
        // f-607：窗口已按条目分桶（同 id 最多留 3 条），真实条数在 row.count 上 —— 只数行数会少算。
        // 老账本里的行没有 count 字段，回落到「行数」口径，两者取大（迁移期混合数据也说得通）。
        prev.rows += 1;
        prev.count = Math.max(prev.count, Number((row && row.count) || 0), prev.rows);
        prev.idle = Math.max(prev.idle, Number((row && row.idle) || 0));
        prev.lastAt = Math.max(prev.lastAt, at);
        // f-549：超焦的空转要单独标出来 —— 一条超焦能吃掉当天大部分空转样本（f-539 占过 16/20）。
        if (row && row.super === true) prev.super = true;
        byItem.set(id, prev);
      }
      const nowMs = Date.now();
      const fmtTop = (rowsList) =>
        rowsList
          .map((row) => {
            const agoMin = row.lastAt ? Math.max(0, Math.round((nowMs - row.lastAt) / 60000)) : -1;
            const tag = row.super ? ' ⚡超焦' : '';
            return `${row.id}×${row.count}${tag}${row.idle >= 3 ? `(idle=${row.idle} ⚠ 该换路子)` : `(idle=${row.idle})`}${agoMin >= 0 ? ` ${agoMin} 分钟前` : ''}`;
          })
          .join('、');
      // f-668：以前 Top5 不分「在办 / 历史」—— 03:10 实测 5/5 全是已收尾/已丢弃条目，
      // 行文却是「谁在烧轮次」，读起来像「现在这 5 条在烧」，而真正在办的条目其实是 0。
      // 现在按 item.status 分两组：open|doing = 在办；其余（done/dropped/blocked）= 历史/已停。
      const statusOf = new Map(items.map((it) => [String(it.id), String(it.status || '')]));
      const isRunning = (row) => ['open', 'doing'].includes(statusOf.get(row.id) || '');
      // f-607：先按真实条数（谁烧得最多），再按 idle —— 以前只按 idle，分桶后条数才有区分度。
      const ranked = [...byItem.values()].sort((a, b) => b.count - a.count || b.idle - a.idle);
      const runningTop = ranked.filter(isRunning).slice(0, 5);
      const historyRanked = ranked.filter((row) => !isRunning(row));
    // f-619：光有「谁在烧」不够，还要「为什么没产出」——三档全部来自账本里当场可核的事实。
    // f-699：先归一标签再计数 —— `session-busy` 是 `machine-busy` 的旧名，两个字面量各打一行
    // 会让读者以为是两种原因（实测 06:03：「机机会话还在跑上一轮 3 / 机机会话还在跑上一轮 3」）。
    const WHY_ALIAS = new Map([
      ['session-busy', 'machine-busy'],
      ['session-silent', 'machine-silent'],
    ]);
    const whyCount = new Map();
    const legacyWhy = new Map();
    // f-745：归因要和「是否仍在办」交叉，不能两行分开让读者自己拼。
    // 实测 12:00：`落在人的对话里 13` 被读成「机器现在正往人的对话里塞活」，
    // 而按 (why × item.status) 交叉后同一时刻是「仍在办 3 / 已收尾 10」。
    // 判据用**条目当前** status（样本里有 itemId，直接查索引）。
    const statusById = new Map(items.map((it) => [String(it.id), String(it.status || '')]));
    const isLive = (row) => ['open', 'doing'].includes(statusById.get(String((row && row.itemId) || '')) || '');
    for (const row of wasteRecent) {
      const raw = String((row && row.why) || 'unknown');
      const key = WHY_ALIAS.get(raw) || raw;
      if (!WHY_LABELS[key]) {
        // 认不出的键就是旧标签（f-688 之前叫 human-session / no-session）—— 语义已被推翻，
        // 不混进当前分布，单独一行标「历史样本」，否则「人在借会话」这个假因会被第三次当真。
        legacyWhy.set(key, (legacyWhy.get(key) || 0) + 1);
        continue;
      }
      const cur = whyCount.get(key) || { n: 0, live: 0 };
      cur.n += 1;
      if (isLive(row)) cur.live += 1;
      whyCount.set(key, cur);
    }
    if (whyCount.size || legacyWhy.size) {
      // 阈值 0.5：一半以上样本的条目**现在**还开着，才说明这一档真的在烧当前轮次；
      // 低于一半多半是历史样本（条目早收尾了），不该拿它判断当前节奏。
      const parts = [...whyCount.entries()]
        .sort((a, b) => b[1].n - a[1].n)
        .map(([key, v]) => {
          const closed = v.n - v.live;
          const burning = v.n > 0 && v.live / v.n >= 0.5;
          return `${WHY_LABELS[key]} ${v.n}（仍在办 ${v.live} / 已收尾 ${closed}）${burning ? ' ← 这一档在烧当前轮次' : ''}`;
        });
      const total = [...whyCount.values()].reduce((a, b) => a + b.n, 0);
      const legacyParts = [...legacyWhy.entries()].sort((a, b) => b[1] - a[1]).map(([key, n]) => `${key} ${n}`);
      const legacyTotal = [...legacyWhy.values()].reduce((a, b) => a + b, 0);
      lines.push(
        `空转归因（窗口内 ${total + legacyTotal} 条）：${parts.length ? parts.join(' / ') : '（当前标签下没有样本）'}` +
          (legacyTotal
            ? `；另有历史样本（旧标签）${legacyTotal} 条：${legacyParts.join(' / ')} —— 这些标签已被 f-688 推翻，不计入上面的分布`
            : ''),
      );
      // f-639：样本里没有记录「条目当时的状态」，所以别拿样本里的 itemId 去对**现在的** status
      // 下结论 —— 实测 20 条里有 16 条的条目后来已 done/blocked，那是「记录后才收尾」，
      // 不是「已收尾还在记空转」（候选本来就被 openItems/isOpen 过滤掉了）。
      // f-647：同一个假因第二次被立项，说明只写「现在 N/M 已不在 open/doing」不够 —— 那个数字
      // 恰好就是假因的证据。必须再拆一刀，用 item.updatedAt 与采样时间比：
      //   updatedAt > 采样时间 ⇒ 采样时还在跑，收尾发生在记录之后（正常）；
      //   updatedAt <= 采样时间 ⇒ 采样时就已收尾（真缺陷，应恒为 0：schedTick 只推 open|doing）。
      const sampleSplit = (() => {
        const byId = new Map(items.map((it) => [it.id, it]));
        let closedBefore = 0;
        let closedAfter = 0;
        let running = 0;
        let unknown = 0;
        for (const row of wasteRecent) {
          const it = byId.get(String((row && row.itemId) || ''));
          if (!it) {
            unknown += 1;
            continue;
          }
          if (['open', 'doing'].includes(String(it.status || ''))) {
            running += 1;
            continue;
          }
          if (Number(it.updatedAt || 0) > Number((row && row.at) || 0)) closedAfter += 1;
          else closedBefore += 1;
        }
        return { closedBefore, closedAfter, running, unknown };
      })();
      lines.push(
        `  （口径拆开：样本是历史记录 —— 采样时就已收尾 ${sampleSplit.closedBefore} 条（真缺陷，应恒为 0）` +
          ` / 采样后才收尾 ${sampleSplit.closedAfter} 条（当时还在跑，是收尾前的 tick）` +
          ` / 仍在 open|doing ${sampleSplit.running} 条` +
          `${sampleSplit.unknown ? ` / 条目已不存在 ${sampleSplit.unknown} 条` : ''}；` +
          `判定入口是 schedTick 的 open|doing 白名单）`,
      );
    }
      if (runningTop.length) {
        lines.push(
          `空转 Top${runningTop.length}（在办条目 · 谁在烧轮次）：${fmtTop(runningTop)} —— 同一批条目反复派、每轮只写 note 就是空转；idle≥3 该换路子，别等到 5 轮被强制打停`,
        );
      } else {
        lines.push('空转 Top（在办条目）：当前没有在办条目在烧轮次（车道可推进 0 条 → 看上面 blocked 复查行）');
      }
      if (historyRanked.length) {
        const lastHistoryAt = historyRanked.reduce((max, row) => Math.max(max, Number(row.lastAt || 0)), 0);
        const historyAgoMin = lastHistoryAt ? Math.max(0, Math.round((nowMs - lastHistoryAt) / 60000)) : -1;
        const historySamples = historyRanked.reduce((sum, row) => sum + Number(row.count || 0), 0);
        lines.push(
          `空转历史样本 ${historySamples} 条（${historyRanked.length} 个条目已收尾/已停${historyAgoMin >= 0 ? `，最近一次 ${historyAgoMin} 分钟前` : ''}）` +
            ' —— 这些不会再被派发，别拿来判断当前节奏',
        );
      }
    }
  }
  lines.push(
    `机机条目 ${machine.length} 条：${Object.entries(machineByStatus).map(([key, value]) => `${key} ${value}`).join(' / ') || '无'}` +
      (stats.autoDay ? `  · 今日已排 ${Number(stats.autoDay.count || 0)} 轮（${stats.autoDay.day || '?'}）` : '') +
      // f-375：不按轮次限流之后，看的是「花的 token 有多少是有效的」。
      (() => {
        const waste = stats.waste && typeof stats.waste === 'object' ? stats.waste : null;
        if (!waste) return '';
        const rounds = Number(waste.rounds || 0);
        const noop = Number(waste.noop || 0);
        if (!rounds) return '  · 产出率 —（还没有派出的轮次）';
        const rate = Math.round(((rounds - noop) / rounds) * 100);
        // f-693：并排给两个口径。左边是存量（历史窗口全算），右边只描述近窗口样本的归属 ——
        // 可推进 0 条时右边必须是 N/A，否则 17% 又会被当成「机器此刻在瞎派」。
        const eff = stats.effective || effectiveRate(board, waste);
        let current;
        if (!eff.total) {
          current = 'N/A（近窗口没有空转样本可拆）';
        } else if (eff.rate === null) {
          // f-699：可推进 0 条时不能只说 N/A —— 读者最想知道的是「那在等什么」。
          // 时刻全部取自 blocked-audit 的 classifyRecovery（与下面「blocked 复查」行同一实现，
          // 不另写一套解析），所以两行对得上。
          const waiting = machine
            .filter((it) => it && it.status === 'blocked')
            .map((it) => {
              const stall = it.stall && typeof it.stall === 'object' ? it.stall : {};
              const text = [it.next, stall.note, stall.stallNote].filter(Boolean).join(' ； ');
              const rc = classifyRecovery(text, stall, new Date(now));
              return { id: String(it.id), due: String(rc.dueLocal || ''), kinds: rc.kinds || [] };
            });
          const timed = waiting.filter((w) => w.due).sort((a, b) => a.due.localeCompare(b.due));
          const eventWait = waiting.length - timed.length;
          const head = timed.slice(0, 4).map((w) => `${w.id} 等 ${w.due}`).join('、');
          const waitText = waiting.length
            ? `车道在等 ${waiting.length} 条 blocked：${head || '没有能解析出时刻的'}${timed.length > 4 ? ' …' : ''}` +
              (eventWait ? `；另有 ${eventWait} 条没有时刻（事件门 / 等人）` : '')
            : '车道里没有 blocked 条目';
          current =
            `N/A（可推进 ${eff.advanceable} 条；近 ${eff.total} 条空转样本 ${eff.excludedClosed} 条属已收尾/已停条目 —— 左边 ${rate}% 是存量，不能读作当前效率）` +
            ` —— ${waitText}（明细见下面「blocked 复查」行）`;
        } else {
          current = `近 ${eff.total} 条空转样本里仍在办 ${eff.included} 条（${Math.round(eff.rate * 100)}%），已收尾/已停 ${eff.excludedClosed} 条不计`;
        }
        return `  · 有效轮次 ${rounds - noop}/${rounds}（${rate}% · 全量含历史 · 空转 ${noop}）  · 当前口径 ${current}`;
      })(),
  );
  // f-641：「有效轮次低」有时不是机器瞎派，而是**车道里根本没活可派**。
  // 这把两件事拆开：可推进条数（open+doing）/ blocked 累积 / 近 1 小时实际派了几轮。
  {
    const advanceable = machine.filter((item) => {
      const status = String((item && item.status) || '');
      return status === 'open' || status === 'doing';
    }).length;
    const blockedCount = Number(machineByStatus.blocked || 0);
    // f-698：以前只数「近 1 小时派发 N 轮」，读者看不出派给了谁（7 条动作全只有 {count,day}）。
    // 现在并排给归属：「归属 3/7 轮：f-692×2(...)、f-693×1」/「5 轮是旧动作」。
    const dispatchAttr = stats.dispatch || dispatchAttributionWithinHour(board);
    // 轮次口径只有一个：sum(count)。原来这里额外数「动作条数」，同屏出现「派发 6 轮」与
    // 「归属 0/7 轮」两个数（实测 05:59）—— 同一事实两处各数一遍正是本条要修的毛病。
    const dispatchedLastHour = dispatchAttr.rounds;
    const verdict =
      advanceable <= 2
        ? '⚠ 车道接近停摆 —— 先解 blocked（看各条 next 里的恢复判据）或补条，别再加派发'
        : advanceable <= 5
          ? '车道偏瘦（可推进 ≤5 条）：留意 blocked 累积'
          : '车道正常';
    lines.push(
      // f-730：blocked 只数机机车厢，但必须**标出口径**，否则「机机 blocked 0 条」与下面
      // 「blocked 复查 N 条」（数全账本）同屏看起来像打架。全账本数与本行不同时补一句。
      `车道健康度：可推进 ${advanceable} 条 · blocked ${blockedCount} 条` +
        (blockedAll.length !== blockedCount
          ? `（机机口径；全账本 blocked ${blockedAll.length} 条${blockedUnlabeled.length ? `，其中 ${blockedUnlabeled.length} 条老条目未标 lane` : ''} → 明细见下面「blocked 复查」行）`
          : '') +
        ` · 近 1 小时派发 ${dispatchedLastHour} 轮（${dispatchAttributionLine(dispatchAttr)}） · ${verdict}`,
    );
  }
  // f-640：blocked 条目的恢复判据没人复查 —— 车道会静默停摆（实测 open 1 / blocked 10）。
  // f-648：**必须分三桶**。上一版把 machine-check 与「已到点」糊成一句「恢复判据满足或已到点」，
  // 把「等 7 小时的事」写成了「现在能动」（实测 6/10 里 4 条其实未到点）。
  // f-705：**必须与 blockedAuditTick 同一份判据**。07:58 实测两处口径分叉：报告写「可立即复查 1 条
  // （f-6）」，同一刻审计的结果是「已到点 1 条 · 本轮无解锁」—— f-6 的文本含「等一次真实上传」，
  // 审计按 RECOVERY_HUMAN_RE 判「等人」，永远不会自动解锁；而报告用 classifyRecovery 把它归进
  // 「可立即复查」。现在优先读 `sched.blockedAudit`（blockedAuditTick 每 10 分钟写一次的四桶 + due），
  // 只有审计过期（>20 分钟）才回落到 classifyRecovery，并在行尾注明。
  {
    const blockedItems = items.filter((it) => it && it.status === 'blocked');
    const audit = sched.blockedAudit && typeof sched.blockedAudit === 'object' ? sched.blockedAudit : null;
    const auditAt = Number((audit && audit.checkedAt) || 0);
    const AUDIT_FRESH_MS = 20 * 60 * 1000;
    const fresh = Boolean(audit && auditAt && now - auditAt <= AUDIT_FRESH_MS);
    const laneOf = new Map(items.map((it) => [String(it.id), String((it && it.lane) || '')]));
    const immediate = [];
    const waiting = [];
    const dueStuck = []; // 已到点、但按审计判据不会自动解锁 —— 必须点名并给原因
    const humanOnly = [];
    let unknownOnly = 0;

    // 解析审计里的 "M-D HH:MM"（本地时间），用于算「还有几分钟」
    const dueMsOf = (dueLocal) => {
      const m = /^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(String(dueLocal || ''));
      if (!m) return 0;
      const d = new Date(now);
      d.setMonth(Number(m[1]) - 1, Number(m[2]));
      d.setHours(Number(m[3]), Number(m[4]), 0, 0);
      return d.getTime();
    };

    if (blockedItems.length && fresh) {
      const humanSet = new Set((Array.isArray(audit.human) ? audit.human : []).map(String));
      const machineSet = new Set((Array.isArray(audit.machineCheck) ? audit.machineCheck : []).map(String));
      const dueMap = new Map((Array.isArray(audit.due) ? audit.due : []).map((row) => [String(row && row.id), row]));
      for (const it of blockedItems) {
        const id = String(it.id);
        const d = dueMap.get(id);
        const isHuman = humanSet.has(id);
        const isMachine = machineSet.has(id);
        if (d && d.passed !== true) {
          waiting.push({ id, dueLocal: String(d.dueLocal || '') });
          continue;
        }
        // 与 blockedAuditTick 的解锁条件逐字对齐：到点 + 机器判据 + 非等人 + 机机车厢
        if (d && d.passed === true && isMachine && !isHuman && laneOf.get(id) === 'auto') {
          immediate.push(id);
          continue;
        }
        if (d && d.passed === true) {
          dueStuck.push({
            id,
            dueLocal: String(d.dueLocal || ''),
            why: isHuman
              ? '文本按审计属「等人/等上传」，不会自动解锁'
              : !isMachine
                ? '没写机器可核的判据'
                : '不是机机车厢（lane≠auto），机器不解',
          });
          continue;
        }
        if (isHuman) {
          humanOnly.push(id);
          continue;
        }
        if (isMachine) {
          immediate.push(id); // 没有时间门的机器判据：随时能查
          continue;
        }
        unknownOnly += 1;
      }
    } else if (blockedItems.length) {
      // 审计过期 / 从没跑过 → 回落近似判据（只用于展示，不当作「会解锁」的承诺）
      for (const it of blockedItems) {
        const stall = it.stall && typeof it.stall === 'object' ? it.stall : {};
        const text = [it.next, stall.note, stall.stallNote].filter(Boolean).join(' ； ');
        const rc = classifyRecovery(text, stall, new Date(now));
        if (rc.dueAt && rc.duePassed !== true) {
          waiting.push({ id: it.id, dueLocal: rc.dueLocal || '' });
          continue;
        }
        if (rc.kinds.includes('machine-check') || rc.duePassed === true) immediate.push(it.id);
        else if (rc.kinds.includes('human')) humanOnly.push(it.id);
        else unknownOnly += 1;
      }
    }

    if (blockedItems.length) {
      waiting.sort((a, b) => dueMsOf(a.dueLocal) - dueMsOf(b.dueLocal));
      const nowMs = Date.now();
      const parts = [];
      parts.push(
        `可立即复查 ${immediate.length} 条${immediate.length ? `（${immediate.slice(0, 6).join('、')}${immediate.length > 6 ? ' …' : ''}）` : ''}`,
      );
      parts.push(
        `等时间点 ${waiting.length} 条${waiting.length ? `（${waiting.slice(0, 4).map((w) => `${w.id} ${w.dueLocal}`).join('、')}${waiting.length > 4 ? ' …' : ''}）` : ''}`,
      );
      if (waiting.length) {
        const mins = Math.max(0, Math.round((dueMsOf(waiting[0].dueLocal) - nowMs) / 60000));
        if (mins) parts.push(`最近一个 ${waiting[0].dueLocal} 还有 ${mins} 分钟`);
      }
      if (dueStuck.length) {
        parts.push(
          `已到点但不会自动解锁 ${dueStuck.length} 条（${dueStuck
            .slice(0, 4)
            .map((row) => `${row.id}：${row.why}`)
            .join('；')}${dueStuck.length > 4 ? ' …' : ''}）`,
        );
      }
      parts.push(`等人 ${humanOnly.length} 条${unknownOnly ? ` · 条件不明 ${unknownOnly} 条（blocked 却没写可判定条件）` : ''}`);
      lines.push(
        `blocked 复查 ${blockedItems.length} 条（审计${fresh ? ` ${fmtAgo(auditAt)}` : '过期'}）= ${parts.join(' · ')}` +
          ' —— 清单跑 `node scripts/blocked-audit.mjs`；「可自动解锁」的四条判据 = 已到点 + 机器可核 + 非等人 + 机机车厢',
      );
      if (!fresh) {
        lines.push(
          `⚠ 审计${auditAt ? `已过期（${fmtAgo(auditAt)}，阈值 20 分钟）` : '还没跑过'} —— 上面这行是 classifyRecovery 的近似判据，` +
            '「可立即复查」不等于「会自动解锁」；等 blockedAuditTick 下一次复查（10 分钟一轮）后再看',
        );
      }
      // f-672：stall 归属与文本对不上 —— 这类条目会被「机器可推」当成本钱（blockedAuditTick /
      // 补给通道都按 owner=machine 挑人），但人一看那段字就知道机器推不动（f-626「需要人换口径」、
      // f-6「等一次真实上传」都标着 machine）。报告负责点名，改不改是条目的事。
      {
        const HUMAN_TEXT_RE = /需要人|等人|等授权|等上传|等[^。；]{0,30}上传|等你|换口径/;
        const mismatch = blockedItems.filter((it) => {
          const stall = it.stall && typeof it.stall === 'object' ? it.stall : {};
          const owner = String(stall.owner || '').trim();
          const text = [it.next, stall.note, stall.stallNote].filter(Boolean).join(' ； ');
          if (owner === 'machine' && HUMAN_TEXT_RE.test(text)) return true;
          if ((owner === 'human' || owner === 'authorization') && /[0-9]{1,2}:[0-9]{2}|点后/.test(text) && /python |node |check_/.test(text)) {
            return true;
          }
          return false;
        });
        if (mismatch.length) {
          lines.push(
            `blocked 归属自检：${mismatch.length} 条 stall 归属与文本不一致（${mismatch
              .slice(0, 6)
              .map((it) => `${it.id}(${String((it.stall || {}).owner || '?')})`)
              .join('、')}）—— 文本写着等人/换口径，却被记成机器可推；这类条目机器永远推不动。人车厢（lane!==auto）应改 stall.owner；机机车厢（lane=auto）改不动 —— 调度器会把 owner 改回 machine（机不找人），这类应当 drop 或改写判据`,
          );
        }
      }
      // f-649：「到点」现在有自动解锁（index.js blockedAuditTick，10 分钟一轮）。这一行是它的**观测点**：
      // 复查停了 / 到点却没解，都会在这一行显形 —— 否则闭环失效时又回到「没人知道」。
      const ba = sched && sched.blockedAudit && typeof sched.blockedAudit === 'object' ? sched.blockedAudit : null;
      if (ba) {
        const auditAgoMin = Math.max(0, Math.round((nowMs - Number(ba.checkedAt || 0)) / 60000));
        const dueRows = Array.isArray(ba.due) ? ba.due : [];
        const passed = dueRows.filter((row) => row && row.passed === true);
        const unlockedIds = Array.isArray(ba.unlocked) ? ba.unlocked : [];
        const machineSet = new Set(Array.isArray(ba.machineCheck) ? ba.machineCheck : []);
        const humanSet = new Set(Array.isArray(ba.human) ? ba.human : []);
        // 到点、机器可跑、没人挡、却没出现在 unlocked 里 —— 四条判据里有一条没满足，是真缺陷。
        const stuck = passed.filter(
          (row) => row && row.owner === 'machine' && machineSet.has(row.id) && !humanSet.has(row.id) && !unlockedIds.includes(row.id),
        );
        lines.push(
          `blocked 到点解锁：复查于 ${fmtAgo(Number(ba.checkedAt || 0))} · 已到点 ${passed.length} 条` +
            `${unlockedIds.length ? ` · 已自动解锁 ${unlockedIds.length} 条（${unlockedIds.slice(0, 5).join('、')}）` : ' · 本轮无解锁'}` +
            `${stuck.length ? ` · ⚠ 已到点但没解 ${stuck.length} 条（${stuck.slice(0, 4).map((row) => `${row.id} ${row.dueLocal}`).join('、')}）—— 查四条判据（机器可推/已过点/有命令/无人挡）` : ''}` +
            `${auditAgoMin > 20 ? ` · ⚠ 复查已停 ${auditAgoMin} 分钟（定时器挂了？看 blockedAuditAt）` : ''}`,
        );
      }
    }
  }
  lines.push(
    jobs.length
      ? `队列 ${jobs.length} 条，最老 ${oldestJob.kind}:${oldestJob.id} 排于 ${fmtAgo(Number(oldestJob.at || 0))}`
      : '队列空',
  );
  // f-409：把「为什么这么排」打出来（d-19 判据④：排序按不做的代价，且报告能看到依据）。
  // job 上的 rank/why/stallMin 是派发那一刻 machinePriority() 算的；队列顺序 = 优先级顺序。
  {
    const autoJobs = jobs.filter((job) => job && job.kind === 'auto');
    if (autoJobs.length) {
      const basis = autoJobs.slice(0, 5).map((job) => {
        const rank = job.rank === undefined ? '?' : Number(job.rank);
        const stall = job.stallMin === undefined ? '?' : `${Number(job.stallMin)}m`;
        return `${job.itemId}(rank${rank}·${job.why || '未标注'}·停滞${stall})`;
      });
      lines.push(`排序依据 ${basis.join(' → ')}`);
      if (autoJobs.length > 5) lines.push(`  （另有 ${autoJobs.length - 5} 条同序排队，未展开）`);
    }
  }
  // f-483：同目标串行跳过的条数（多 agent 同时改同一个文件的保护，不算空转）。
  {
    const skipped = Number(stats.serializedSkipped || 0);
    if (skipped) {
      const at = Number(stats.serializedAt || 0);
      lines.push(`串行跳过 累计 ${skipped} 条（同目标正在被改${at ? `，最近 ${fmtAgo(at)}` : ''}）`);
    }
  }
  // f-489：空转明细 —— 谁在空转、属于哪一类（判据①要降到 80% 以上，先得说清这 8 次是谁）。
  {
    const recent = Array.isArray(stats.waste && stats.waste.recent) ? stats.waste.recent : [];
    if (recent.length) {
      // f-621：与「死会话嫌疑」共用 wasteSummary —— 两行必须是同一套计数，各自数一遍必然分叉。
      // 只数行数会漏掉被 f-607 分桶截断的样本（明细×3 而真实 5 时，人又会觉得两行对不上）。
      const summary = wasteSummary(recent);
      const flat = [];
      for (const item of summary.values()) {
        for (const kind of item.kindRows.keys()) flat.push({ id: item.id, kind, count: item.countOf(kind) });
      }
      // f-753：明细行也要按「在办 / 历史」拆 —— f-668 只拆了 Top 行，于是同一份报告里
      // Top 说「f-742×4、f-739×1」，明细却列着 f-736/f-735/f-732（实测三条全是 done）。
      // 判据用条目**当前** status，与 Top 行同一个 isRunning。
      const statusOf = new Map(items.map((it) => [String(it.id), String(it.status || '')]));
      const isLiveId = (id) => ['open', 'doing'].includes(statusOf.get(String(id)) || '');
      // 同一个条目可能在不同轮次落进不同 kind —— 按 id 合并一次，别让 f-742 占掉两个名额。
      const byId = new Map();
      for (const row of flat) {
        const cur = byId.get(row.id) || { id: row.id, count: 0, kinds: new Map() };
        cur.count += row.count;
        cur.kinds.set(row.kind, (cur.kinds.get(row.kind) || 0) + row.count);
        byId.set(row.id, cur);
      }
      const merged = [...byId.values()].map((row) => ({
        ...row,
        kindText: [...row.kinds.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => (row.kinds.size > 1 ? `${k}×${n}` : k)).join('/'),
      }));
      const liveRows = merged.filter((row) => isLiveId(row.id)).sort((a, b) => b.count - a.count);
      const historyRows = merged.filter((row) => !isLiveId(row.id)).sort((a, b) => b.count - a.count);
      const fmtRows = (rows) => rows.slice(0, 3).map((row) => `${row.id}(${row.kindText})×${row.count}`).join('、');
      const lastAt = recent[recent.length - 1] && Number(recent[recent.length - 1].at || 0);
      const ago = lastAt ? `（最近 ${fmtAgo(lastAt)}）` : '';
      const parts = [];
      parts.push(liveRows.length ? `空转明细·在办：${fmtRows(liveRows)}` : '空转明细·在办：当前没有在办条目在记空转');
      if (historyRows.length) {
        const closedIds = new Set(historyRows.map((row) => String(row.id)));
        parts.push(
          `空转明细·历史样本：${closedIds.size} 个条目已收尾/已停，近 3 条是 ${fmtRows(historyRows)}（均已收尾，不构成当前节奏）`,
        );
      }
      lines.push(`最近 ${recent.length} 条样本 —— ${parts.join('；')}${ago}`);
    }
  }
  const skippedNote = staleSkipped ? `；另有 ${staleSkipped} 条已收尾/已停，不计` : '';
  if (staleSeen.length) {
    const parts = staleSeen.slice(0, 6).map((row) => {
      const bits = [];
      if (row.stale) bits.push(`seen ${fmtAgo(row.at)}`);
      if (row.noScan >= NO_SCAN_MIN) {
        bits.push(`no-scan×${row.noScan}${row.noScanLastAt ? `，最近一次 ${fmtAgo(row.noScanLastAt)}` : ''}`);
      }
      const hint = row.sessionSwitched ? ' (可能只是换绑，见 f-620)' : '';
      return `${row.id}(seq ${row.seq}${bits.length ? `，${bits.join('，')}` : ''})${hint}`;
    });
    lines.push(
      `死会话嫌疑 ${staleSeen.length} 条（还开着的；判据 = seen.at 超 ${STALE_SEEN_MS / HOUR} 小时 ∪ ` +
        `no-scan≥${NO_SCAN_MIN} 且 seen.at 超 ${NO_SCAN_SEEN_MS / HOUR} 小时）${skippedNote}：${parts.join('、')}`,
    );
  } else if (staleSkipped || dead.noScanOpen) {
    // f-621：原来这句写死「还开着的都还在产出」，而当窗口里有 no-scan×3 时它是假话。
    // 现在把两件事分开说：seen.at 都在阈值内 + no-scan 有多少但没到「≥3 次且超 1 小时」。
    lines.push(
      `死会话嫌疑 0 条（还开着的 seen.at 都在 ${STALE_SEEN_MS / HOUR} 小时内；窗口内 no-scan ${dead.noScanOpen} 次，` +
        `未达「≥${NO_SCAN_MIN} 次且超 ${NO_SCAN_SEEN_MS / HOUR} 小时」）${skippedNote}`,
    );
  }
  // f-233：原生对账最近一次到底跑成没跑成。以前失败被 `catch(() => {})` 吞掉，
  // nativeCheckAt 照样前进，看起来永远健康。
  {
    const rows = (board.actions || []).filter(
      (entry) => entry && (entry.type === 'direction-native-reconciled' || entry.type === 'direction-native-reconcile-failed'),
    );
    const last = rows.length ? rows[rows.length - 1] : null;
    if (!last) {
      lines.push('原生对账：还没有留痕（宿主跑的是没有对账日志的版本）');
    } else if (last.type === 'direction-native-reconcile-failed') {
      lines.push(`原生对账：最近一次失败（${fmtAgo(last.at)}）· ${String(last.reason || '').slice(0, 100)}`);
    } else {
      const bits = [`ok=${last.ok ? 'true' : 'false'}`];
      if (Number(last.gone || 0)) bits.push(`gone=${last.gone}`);
      if (Number(last.drift || 0)) bits.push(`drift=${last.drift}`);
      if (Number(last.ms || 0)) bits.push(`${last.ms}ms`);
      if (last.reason) bits.push(String(last.reason).slice(0, 60));
      lines.push(`原生对账：最近一次 ${fmtAgo(last.at)} · ${bits.join(' · ')}`);
    }
  }
  // f-203：宿主到底载入了哪一版代码 —— 不再靠副作用猜。
  {
    const boots = (board.actions || []).filter((entry) => entry && entry.type === 'plugin-boot');
    const boot = boots.length ? boots[boots.length - 1] : null;
    let diskMtime = 0;
    try {
      diskMtime = fs.statSync(new URL('../index.js', import.meta.url)).mtimeMs;
    } catch {
      diskMtime = 0;
    }
    lines.push(freshnessLine(codeFreshness(boot, diskMtime)));
    // f-667：机器车道的「可自动解封」要一眼可见 —— 探针结果落在 sched.restoreProbe 里
    //（跑过什么、exit code 多少），不是每条一次动作日志，所以从 sched 读，别从 actions 猜。
    {
      const rp = (board.sched && typeof board.sched === 'object' ? board.sched.restoreProbe : null) || null;
      const blockedAuto = (Array.isArray(board.items) ? board.items : []).filter(
        // 这里问的是「可自动解封」：机机车道 **且** 卡点归属机器。车道口径走 isMachineLane（f-730），
        // `stall.owner==='machine'` 只作为「能不能自动解」的附加条件，不当车道判据。
        (item) => item && item.status === 'blocked' && isMachineLane(item) && item.stall && item.stall.owner === 'machine',
      );
      if (rp && rp.at) {
        const ran = Array.isArray(rp.ran) ? rp.ran : [];
        // f-710：三分档 —— 通过 / 未判（待再跑）/ 失败，别把 exit 3 的「未判」算成失败。
        const stateOf = (row) => {
          const code = Number(row && row.code);
          if (row && (row.state === 'pass' || row.state === 'retry' || row.state === 'fail')) return row.state;
          return code === 0 ? 'pass' : code === 3 ? 'retry' : 'fail'; // 旧记录没有 state 字段
        };
        const passed = ran.filter((row) => stateOf(row) === 'pass').length;
        const retrying = ran.filter((row) => stateOf(row) === 'retry');
        const failed = ran.filter((row) => stateOf(row) === 'fail').length;
        const at = new Date(Number(rp.at)).toLocaleTimeString('zh-CN', { hour12: false });
        const retryMap = (board.sched && board.sched.restoreRetry) || {};
        const retryNote = retrying
          .map((row) => {
            const due = Number((retryMap[row.id] || {}).dueAt || 0);
            const when = due
              ? new Date(due).toLocaleTimeString('zh-CN', { hour12: false })
              : '未记录重跑时刻';
            return `${row.id} 未判（${when} 再跑）`;
          })
          .join(' / ');
        const head = ran.length
          ? ran
              .slice(0, 3)
              .map((row) => `${row.id} exit ${row.code}${stateOf(row) === 'retry' ? '(未判)' : ''}`)
              .join(' / ')
          : rp.note || '没有可自动核验的只读审计脚本';
        lines.push(
          `可自动解封（${at} 那一轮）：跑了 ${ran.length} 条，通过 ${passed} 条` +
            (retrying.length ? ` / 未判待再跑 ${retrying.length} 条（${retryNote}）` : '') +
            (failed ? ` / 失败 ${failed} 条` : '') +
            ` —— ${head}`,
        );
      } else if (blockedAuto.length) {
        lines.push(`可自动解封：机器车道有 ${blockedAuto.length} 条 blocked，探针还没跑过`);
      }
    }
    // f-696：因「该会话正排着方向原生活」跳过的机机轮次（不算空转，得让人看见）。
    // f-703：还要能看出**护栏有没有在工作** —— 原来只有「累计跳过」，装了没触发时只能靠猜。
    // 现在并排给「本 tick 认出几个忙会话」（directionBusySeen）与「最近认出时刻」。
    {
      const bs = board.sched && typeof board.sched === 'object' ? board.sched : {};
      const seen = Number(bs.directionBusySeen || 0);
      const seenAt = Number(bs.directionBusySeenAt || 0);
      const skipped = Number(bs.directionBusySkipped || 0);
      if (skipped > 0) {
        lines.push(
          `方向会话占用：累计跳过 ${skipped} 条机机轮次（最近 ${new Date(Number(bs.directionBusyAt || 0)).toLocaleTimeString('zh-CN', { hour12: false })}）—— 这些轮次不记空转` +
            (seenAt ? `；最近一次认出 ${seen} 个忙会话（${new Date(seenAt).toLocaleTimeString('zh-CN', { hour12: false })}）` : ''),
        );
      } else if (seenAt) {
        lines.push(
          `方向会话占用：护栏认出过 ${seen} 个忙会话（最近 ${new Date(seenAt).toLocaleTimeString('zh-CN', { hour12: false })}），` +
            '但还没真跳过任何一轮 —— 说明那些轮次本来也轮不到派（看可推进/节流那两行）',
        );
      } else {
        lines.push(
          '方向会话占用：护栏还没认出过忙会话 —— 判据是「队列里有 direction job」∪「该方向最近 10 分钟有过原生投递」；' +
            '两者都没有才算不忙。若方向确实在派、这里却长期为 0，先查 directions[].nativeDeliveredAt 是否有值（f-706 就是补这一条）',
        );
      }
      // f-769：与「方向宿主忙」并列给出「同会话在途」的两个数字 —— 空转 48% 里一半是这种情况，
      // 得能一眼分清到底被哪道闸拦住的。
      // f-774：外加「本 tick 评估几条」—— 零跳过时也能看出闸跑没跑到（f-703 的老坑）。
      const inflightSkipped = Number(bs.sessionInflightSkipped || 0);
      const inflightSeen = Number(bs.sessionInflightSeen || 0);
      const inflightSeenAt = Number(bs.sessionInflightSeenAt || 0);
      const inflightChecked = Number(bs.sessionInflightChecked || 0);
      const inflightCheckedAt = Number(bs.sessionInflightCheckedAt || 0);
      if (inflightChecked || inflightSkipped || inflightSeen) {
        const stamp = inflightCheckedAt || inflightSeenAt;
        const when = stamp ? `（最近 ${new Date(stamp).toLocaleTimeString('zh-CN', { hour12: false })}）` : '';
        lines.push(
          `同会话在途：最近一轮评估 ${inflightChecked} 条 · 累计跳过 ${inflightSkipped} 条 · 最近认出 ${inflightSeen} 个会话${when}` +
            ' —— 评估 0 条＝本轮没有带会话的候选，跳过 0 条＝评估过但都不在途',
        );
      } else if (machine.filter((it) => ['open', 'doing'].includes(String(it.status || ''))).length > 0) {
        // 用本函数作用域里的 machine 自己数（advanceable 只在上面那个块里可见）。
        const adv = machine.filter((it) => ['open', 'doing'].includes(String(it.status || ''))).length;
        lines.push(
          `同会话在途：闸没跑到 —— 可推进 ${adv} 条但没有一条带 sessionId（看会话待创建那几行，或闸被更早的 continue 拦住了）`,
        );
      }
    }
    // f-701：自动重载「上次尝试 / 上次跳过」—— 静默停摆时，靠这一行定位到底卡在哪道闸。
    // 06:40 实测：载入比磁盘旧 55 分钟、92 分钟没有 reload-auto，而六道闸账面全放行、哪里都没留痕。
    {
      const st = board.sched && typeof board.sched === 'object' ? board.sched : {};
      const lastAt = Number(st.autoReloadAt || 0);
      const skipAt = Number(st.reloadSkipAt || 0);
      const reason = String(st.reloadSkipReason || '').trim();
      const detail = st.reloadSkipDetail && typeof st.reloadSkipDetail === 'object' ? st.reloadSkipDetail : {};
      if (lastAt || skipAt) {
        const bits = [];
        if (lastAt) bits.push(`上次尝试 ${fmtAgo(lastAt)}`);
        if (skipAt) {
          const kv = Object.entries(detail)
            .map(([k, v]) => `${k}=${String(v).slice(0, 40)}`)
            .join(' ');
          bits.push(`上次跳过 ${fmtAgo(skipAt)}（${reason || '?'}${kv ? `：${kv}` : ''}）`);
        }
        lines.push(`自动重载：${bits.join(' · ')}`);
      } else {
        lines.push('自动重载：没有尝试也没有跳过留痕（要么从没判断过，要么载入的是没有归因的旧版本）');
      }
    }
    // f-632：自动重载熔断时别静默循环 —— 报告里直接说「需要人跑一次」。
    const st = (board.sched && typeof board.sched === 'object' ? board.sched : {});
    const blockedAt = Number(st.autoReloadBlockedAt || 0);
    if (blockedAt && Date.now() - blockedAt < 60 * 60 * 1000) {
      lines.push(
        `⚠ 自动重载已停手（最近一次熔断保留在账本里）：同一磁盘版本试满后不再重试，等下一次代码变更会自动再来；若磁盘比载入新超过 20 分钟，会自动 override 一次（不需要人跑命令）`,
      );
    } else if (st.autoReloadOff) {
      lines.push('⚠ 自动重载已关闭（sched.autoReloadOff）：改动不会自动生效，需手工重载');
    }
  }
  // f-278：派活 prompt 的实际字数 —— 从 durable 存储只读（不依赖宿主服务），
  // 与记下的期望字数（nativePromptChars）并列，让「优化生效没有」不再靠口头说。
  // 完整预算（固定注入各段 + 过期判定 + 跨段重复句）跑 scripts/prompt-budget.mjs。
  {
    let rows = [];
    try {
      const store = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'schedule.json'), 'utf8'));
      const tasks = store && store.tables && store.tables.tasks ? store.tables.tasks : {};
      rows = (Array.isArray(board.directions) ? board.directions : [])
        .filter((dir) => dir && dir.nativeScheduleId && tasks[dir.nativeScheduleId])
        .map((dir) => {
          const rec = (tasks[dir.nativeScheduleId] && tasks[dir.nativeScheduleId].record) || {};
          const text = String(rec.prompt || '');
          const legacy = text.includes('共 15 条 · 一次性全给');
          const want = Number(dir.nativePromptChars || 0);
          return { text: `${dir.id} ${text.length} 字${legacy ? '（含旧信条全文）' : ''}${want ? ` / 期望 ${want}` : ''}`, legacy };
        });
    } catch {
      rows = [];
    }
    if (rows.length) {
      const stale = rows.some((row) => row.legacy);
      lines.push(`提示词：派活 ${rows.map((row) => row.text).join('；')}${stale ? ' ← 等宿主重载后会自动刷新' : ''}`);
    }
  }
  // f-180：靠原生「自动化任务」驱动的方向，投递记录只在宿主那边的 schedule 存储里；
  // 插件这边现在把投递时刻回写到方向（nativeDeliveredAt/nativeNextAt），报告把这一行露出来，
  // 让「从没投递」和「投递了但没干活」一眼可分。
  // f-702（d-19 口径）：退役的方向不该再有任何「按点醒来」—— 一次空醒就是一次纯烧钱。
  // 实测 2026-11-08 06:45 d-20 退役、宿主任务被删；但这条不变量原来没人查，谁的手一抖
  // 留下 nativeScheduleId，就会继续每小时醒一次、每次只证明「同一件事已经做完了」。
  {
    const dirs = Array.isArray(board.directions) ? board.directions : [];
    const retired = dirs.filter((dir) => dir && String(dir.status || '') === 'retired');
    const alive = retired.filter((dir) => String(dir.nativeScheduleId || '').trim());
    if (alive.length) {
      lines.push(
        `⚠ 退役方向仍挂着原生定时任务 ${alive.length} 条：${alive
          .slice(0, 6)
          .map((dir) => `${dir.id}（${String(dir.nativeScheduleId).slice(0, 20)}）`)
          .join('、')} —— 会继续按节奏空醒；去「自动化任务」删掉，或 focus direction 里清掉 nativeScheduleId`,
      );
    }
  }
  const nativeDirs = (Array.isArray(board.directions) ? board.directions : []).filter(
    (dir) => dir && dir.nativeScheduleId && Number(dir.nativeDeliveredAt || 0) > 0,
  );
  if (nativeDirs.length) {
    const clock = (ms) => (ms ? new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }) : '—');
    lines.push(
      `原生投递：${nativeDirs
        .slice(0, 6)
        .map((dir) => `${dir.id} ${clock(Number(dir.nativeDeliveredAt))} 投递、下一轮 ${clock(Number(dir.nativeNextAt))}`)
        .join('；')}`,
    );
  }
  const interesting = ['direction-queued', 'direction-done', 'auto-revived', 'auto-stuck', 'host-auto-scheduled', 'job-stale', 'auto-rehomed'];
  const present = interesting.filter((type) => byType.has(type));
  lines.push(`真信号：${present.length ? present.map((type) => `${type}×${count(type)}`).join('、') : '窗口里一条都没有——先看窗口是不是太短'}`);
  console.log(lines.join('\n'));
}

// f-498：d-18 第 7 条的判据是「每周新增/升级 lesson 数与重复犯错次数同时可查」。
// 之前只有容量行，回答不了「这周沉淀了几条、升级了几条、同一个坑重复了几次」。
// 这四个数全部从账本现算，缺就是 0，不写「—」。
export function lessonWeekReport(lessons, now = Date.now()) {
  const list = Array.isArray(lessons) ? lessons : [];
  const base = new Date(now);
  const sinceMonday = (base.getDay() + 6) % 7; // 周一=0 … 周日=6
  const weekStart = new Date(now).setHours(0, 0, 0, 0) - sinceMonday * 86400000;
  const addedRows = list.filter((row) => Number((row && row.createdAt) || 0) >= weekStart);
  const upgradedRows = list.filter((row) => row && row.promoted && Number((row.promoted || {}).at || 0) >= weekStart);
  const repeatedRows = list.filter((row) => Number((row && row.repeated) || 0) >= 2);
  const repeatedTotal = list.reduce((sum, row) => sum + Math.max(0, Number((row && row.repeated) || 0)), 0);
  const autoRows = addedRows.filter((row) => /auto-harvest|auto/i.test(String((row && row.source) || '')));
  return {
    weekStart,
    added: addedRows.length,
    autoHarvest: autoRows.length,
    upgraded: upgradedRows.length,
    repeatedTotal,
    repeatedRows: repeatedRows.length,
    rate: addedRows.length ? Math.round((repeatedRows.length / addedRows.length) * 100) : 0,
  };
}

export function lessonWeekLine(lessons, now = Date.now()) {
  const r = lessonWeekReport(lessons, now);
  return (
    `经验周报（本周一 00:00 起）：新增 ${r.added} 条（auto-harvest ${r.autoHarvest}）` +
    ` · 升级成 skill ${r.upgraded} 条` +
    ` · 同坑重复 ${r.repeatedTotal} 次（repeated≥2 的 ${r.repeatedRows} 条，占新增 ${r.rate}%）`
  );
}

// 被 import（单测）时不自动跑主流程，避免测试里顺手打印一份体检报告。
if (!process.env.SCHED_REPORT_LIB) main();
