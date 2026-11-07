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

  // 机机车道
  const machine = items.filter((entry) => entry && entry.lane === 'auto');
  const machineByStatus = {};
  for (const entry of machine) {
    const key = String(entry.status || '?');
    machineByStatus[key] = (machineByStatus[key] || 0) + 1;
  }

  // 队列：谁在排、最老多久
  const jobs = Array.isArray(sched.jobs) ? sched.jobs : [];
  const oldestJob = jobs.reduce(
    (oldest, job) => (!oldest || Number(job.at || 0) < Number(oldest.at || 0) ? job : oldest),
    null,
  );

  // 死会话嫌疑：seen 里的 at 已经很久没动（auto 条目还在 awaiting 的话很难推进）。
  // f-148：只算还开着的（open/doing）。done/blocked/dropped 的 seen 本来就不会再动，
  // 混进来会让「死会话嫌疑 38 条」变成三十多条假警报（实测 36 条里只有 4 条真开着）。
  const seen = sched.seen && typeof sched.seen === 'object' ? sched.seen : {};
  const OPEN_STATUSES = new Set(['open', 'doing']);
  const staleSeen = [];
  let staleSkipped = 0;
  for (const entry of items) {
    if (!entry || entry.lane !== 'auto') continue;
    const mark = seen[entry.id];
    const at = Number((mark && mark.at) || 0);
    if (!at || now - at < 6 * HOUR) continue;
    if (!OPEN_STATUSES.has(String(entry.status || ''))) {
      staleSkipped += 1;
      continue;
    }
    staleSeen.push({ id: entry.id, seq: Number((mark && mark.seq) || 0), at, status: entry.status });
  }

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
    autoDay: sched.autoDay || null,
    // f-407：报告自己的 stats 也是一张白名单 —— 漏了这两个键，下面「有效轮次 / 串行跳过」
    // 永远走空分支（waste 明明在账本里，报告却打不出来）。与 f-60 的 sched 白名单同形。
    waste: sched.waste && typeof sched.waste === 'object' ? sched.waste : null,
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
      lines.push(`七品质：${marks}${gaps.length ? ` · 未兑现：${gaps.join('；')}` : ' · 全部兑现'}`);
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
      // f-607：先按真实条数（谁烧得最多），再按 idle —— 以前只按 idle，分桶后条数才有区分度。
      const top = [...byItem.values()].sort((a, b) => b.count - a.count || b.idle - a.idle).slice(0, 5);
      const text = top
        .map((row) => {
          const agoMin = row.lastAt ? Math.max(0, Math.round((nowMs - row.lastAt) / 60000)) : -1;
          const tag = row.super ? ' ⚡超焦' : '';
          return `${row.id}×${row.count}${tag}${row.idle >= 3 ? `(idle=${row.idle} ⚠ 该换路子)` : `(idle=${row.idle})`}${agoMin >= 0 ? ` ${agoMin} 分钟前` : ''}`;
        })
        .join('、');
    // f-619：光有「谁在烧」不够，还要「为什么没产出」——三档全部来自账本里当场可核的事实。
    const whyCount = new Map();
    for (const row of wasteRecent) {
      const key = String((row && row.why) || 'unknown');
      whyCount.set(key, (whyCount.get(key) || 0) + 1);
    }
    if (whyCount.size) {
      const parts = [...whyCount.entries()].sort((a, b) => b[1] - a[1]).map(([key, n]) => {
        const label =
          key === 'no-session' ? '无机器会话' : key === 'session-busy' ? '会话还在跑上一轮' : key === 'session-silent' ? '会话说完了没落账' : key;
        return `${label} ${n}`;
      });
      const total = [...whyCount.values()].reduce((a, b) => a + b, 0);
      lines.push(`空转归因（窗口内 ${total} 条）：${parts.join(' / ')}`);
    }
      lines.push(`空转 Top${top.length}（谁在烧轮次）：${text} —— 同一批条目反复派、每轮只写 note 就是空转；idle≥3 该换路子，别等到 5 轮被强制打停`);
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
        return `  · 有效轮次 ${rounds - noop}/${rounds}（${rate}%），空转 ${noop}`;
      })(),
  );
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
      const byItem = new Map();
      for (const row of recent) {
        const key = `${row.itemId}|${row.kind}`;
        byItem.set(key, (byItem.get(key) || 0) + 1);
      }
      const top = [...byItem.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([key, count]) => `${key.split('|')[0]}(${key.split('|')[1]})×${count}`);
      const lastAt = recent[recent.length - 1] && Number(recent[recent.length - 1].at || 0);
      lines.push(`空转明细 最近 ${recent.length} 条里前 3：${top.join('、')}${lastAt ? `（最近 ${fmtAgo(lastAt)}）` : ''}`);
    }
  }
  const skippedNote = staleSkipped ? `；另有 ${staleSkipped} 条已收尾/已停，不计` : '';
  if (staleSeen.length) {
    lines.push(
      `死会话嫌疑 ${staleSeen.length} 条（还开着的，seen.at 超 6 小时没动）${skippedNote}：${staleSeen
        .slice(0, 6)
        .map((row) => `${row.id}(seq ${row.seq}, ${fmtAgo(row.at)})`)
        .join('、')}`,
    );
  } else if (staleSkipped) {
    lines.push(`死会话嫌疑 0 条（还开着的都还在产出）${skippedNote}`);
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
