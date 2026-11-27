/**
 * Focus Board — a durable, cross-session task ledger for the Harness agent.
 *
 * Why this exists: a long conversation loses the user's original intent, several
 * requests inside one conversation blur into each other, and conclusions reached
 * halfway are forgotten. Memory plugins retrieve text; they do not hold an
 * authoritative list of "what is still open and what is the next step".
 *
 * So this plugin owns a plain JSON board on disk plus two prompt contributions:
 *  - a static rules section (how the agent must keep the board), and
 *  - a dynamic runtime context (the currently open items, rebuilt every step).
 * The `focus` tool is the only writer.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { Client as SSHClient } from 'ssh2';
import YAML from 'yaml';

const NS = 'dsh-focus-board';
const BOARD_VERSION = 1;
// f-988：500 条（1.18MB）里绝大部分是已收尾的历史；300 条仍能保住「未收尾 + 近期归档」。
const MAX_ITEMS = 300;
const MAX_NOTES = 8;
const REVIEW_STALE_DAYS = 7;
const REVIEW_DRIFT_MAX = 4;
const DAY_MS = 86400000;

const OPEN_STATUSES = new Set(['open', 'doing', 'blocked']);
const ALL_STATUSES = new Set(['open', 'doing', 'blocked', 'pending', 'done', 'dropped']);
// 插件自己发进对话的提示词标记：新增回答检测靠它区分「人触发的新回答」与「插件催出来的回答」。
const REJUDGE_PROMPT_MARK = '【重新判断】';
const AUTO_PROMPT_MARK = '【自动推进】';

// 规则全文：只给 `focus brief topic=rules` 与排查用，不再每步注入（每步注入的是下面的 RULES_COMPACT）。
// f-988：随大方向 / 机机自动 / 自检 / 工具台账一起下线后，规则从 31 条收成 16 条 —— 留下的都是
// 「不这样做就会真出事」的边界；机制类说明写进各自文档，不再塞进每一步的上下文。
const RULES_FULL = `## 焦点台（Focus Board）
你有一份持久、跨会话的任务账本，工具名 \`focus\`。它不是记忆检索：它是唯一权威的待办与结论清单，用户和你读同一份清单。规则：
1. 用户每提出一个新的请求，**先** \`focus open\`（title=一句话任务名，intent=用户原话要点），再动手；同一请求推进中不要重复 open。
2. 推进时用 \`focus update\`（status=doing）追加 note（进展或半成品结论）与 next（下一步）；一个结论只要还没定稿，就写进 note。
3. 收工用 \`focus close\` 写 conclusion（定稿结论）与 artifact（产出路径）；确认放弃用 \`focus drop\` 写明原因。
4. **答复结尾不要写焦点台摘要**：一行也不要。清单在面板、条带上、每步注入的运行时上下文里，聊天里再抄都是噪音。需要提醒卡点时，就在正文里说那一件事（谁在等、等什么）。
5. 账本里 doing 却多轮无进展的项，主动提醒「收尾还是搁置」，不要静默遗忘。
6. 一个用户请求对应一个 item；琐碎单步操作不记账。
7. **条目会过期**：代码和文档在演进，旧结论随时可能被间接覆盖。每条都有复核时钟与产物指纹：\`⟳过期Nd\`（超过 ${REVIEW_STALE_DAYS} 天没复核）、\`⚠依据已变\`（登记的产物被改过）、\`⚠依据丢失\`（产物已不存在）。见到标记**先核对它是否仍然成立**（读文件 / 看 git log），再决定推进、改 next 或收尾；核对完调 \`focus review <id>\` 重建基线并重置计时。
8. **一件事往往是一串步骤**：有明确阶段（方案→实现→验证→收口）时，open/update 用 \`plan\` 传整条链路（\`[{title, state: done|doing|todo|blocked, note}]\`），并用 \`step\` 指明当前处在哪一步；已有步骤也要写进去。面板按 plan 画进度，配 \`intent\`（初衷）与 \`conclusion\`（结论）构成首尾完整的一件事。
9. **一件事也会和另一件事有关系**：阻塞、相关、从属都用 \`links: [{to:'f-6', kind:'blocks'|'relates'|'parent', note}]\` 记下来（整条替换）。面板据此画因果链，并在每条上显示「阻塞谁 / 被谁阻塞」；确认关系变了就 update 重写。
10. **多数焦点本质是选择题**：要望月拍板的事用 \`kind:'choice'\` + \`options:[{id,label,note,recommended}]\` 把候选摆出来（推荐项第一，最多 5 个）；他口头给了选择就用 \`focus decide <id> <option>\` 记账。
11. **焦点就是卡点，必须说清卡在谁身上**：每条用 \`stall: 'human'|'machine'|'authorization'|'policy'\` 注明——\`human\`=等他操作/确认；\`machine\`=等机器跑完；\`authorization\`=机器能做但缺人类授权（push、生产库写、花钱）；\`policy\`=被 AI 规则/禁区拦住。选项还要写 \`executor\`（选完谁干）。
12. **说清不了就别猜着做**：提示词含糊（vague）/ 前后矛盾（contradiction）/ 撞项目规则（rule）/ 撞代码现状（code）时，立刻 \`focus open\` 一条 \`kind:'clarify'\`，用 \`issues\` 逐条点出**具体哪句有问题、和什么冲突、要他答什么**，并尽量给 \`options\`（每个读法一个候选，推荐项标 recommended）。**在他回答前不要动相关代码**；答复里把矛盾点原样列给他看。
13. **「下一步建议」里凡是需要他动手的，必须同时落成条目**：只要结论是「等你回一句话 / 点一下 / 给个授权 / 填个值」，就在同一步用 \`focus open\`（或 update 已有条目）把它变成有 \`stall\`、有 \`next\` 的焦点——聊天会滚动，账本不会。
14. **授权判定必须同时按 category 与 scope**：给了 category 就只比同 category 且（该条无 scope 或 scope 命中）的记录；scope 单独命中只在没给 category 时成立。动手前 \`grant check\`，别猜；**永远不猜凭据值、不写值、不回显值**。
15. **「加到大纲 / 加一句语录」走 \`focus action=outline sub=append\`，不要手改文件**：写前备份、同名幂等、留痕。信条不分级，每条尽量带一句「用法」。
16. **改完先自检再交付**：\`node --check\` / 单测 / 回读现场，三样至少跑一样；交付写「改了什么 / 怎么验的 / 还剩什么」，缺证据不算交付。`;

// 每步注入的规则段：只发「不这样做就会真出事」的 10 条，其余按需 `focus brief topic=rules`。
const RULES_COMPACT = `## 焦点台（Focus Board）
\`focus\` 是唯一权威账本。每步只发核心；全文按需 \`focus brief topic=rules\`：
1. 新请求先 \`focus open\`（title + intent）；同一请求不重复。
2. 推进 \`focus update\`：note 写进展，next 写下一步。
3. 收工 \`focus close\`（conclusion + artifact）；放弃 \`focus drop\` 写原因。
4. 答复结尾不写焦点台摘要；提醒卡点只说那一件事。
5. 见到 ⟳过期 / ⚠依据已变 / ⚠依据丢失：先核对再推进；核对完 \`focus review\`。
6. 有阶段的事用 \`plan\` 写全步骤链 + \`step\` 标当前步（走过的也要写）；一件事与另一件事的关系用 \`links\`（blocks / relates / parent）记成因果链。
7. 要望月拍板的做成 \`kind:'choice'\` + \`options\`（推荐项第一）。
8. 每条写 \`stall\`（human/machine/authorization/policy）；「下一步建议」里要他动手的，同时落成条目，不许只写在聊天里。
9. 含糊 / 矛盾 / 撞规则或代码：先 \`focus open kind:'clarify'\` + \`issues\` 逐条问，别猜着做。
10. 授权按 category + scope 判，值不猜不写；「加到大纲」走 \`focus action=outline sub=append\`。`;

const TOOL_DESCRIPTION = [
  '维护跨会话任务账本（焦点台）。每个新的用户请求先 open 建条目，推进中 update 追加进展与下一步，',
  '收工 close 写定稿结论与产物，放弃 drop 写原因，list 返回未收尾项。',
  '代码与文档会演进，旧条目会被间接覆盖：每条带过期计时与产物指纹，list 里标 ⟳过期Nd / ⚠依据已变 / ⚠依据丢失，',
  '核对仍成立后用 review 重建基线并重置计时。',
  '一件事的完整因果链用 plan（步骤）+ links（blocks / relates / parent）记下来，注入摘要与面板都按它展示进度。',
  '条目跨对话长期存在，是用户和你共用的待办真相；答复结尾不要写焦点台摘要（表和一行的都不要），清单在面板与注入里。',
  '「加到大纲 / 加一句语录」不要手改文件：用 action=outline sub=append 续写进 ~/.dsh/focus-board/outline.md 的「信条」一节（编号 N+1；同名幂等、写前备份、留痕 outline-appended）。',
].join('');

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function homeDir() {
  const fromEnv = textOf(process.env.DSH_HOME);
  return fromEnv || path.join(os.homedir(), '.dsh');
}

function boardPath() {
  return path.join(homeDir(), 'focus-board', 'board.json');
}

/**
 * 本机相关配置（不是秘密）：~/.dsh/focus-board/config.json。
 * 公开发布后这些路径不能写死在代码里 —— 别人的机器没有 supertrend_array 这套目录。
 * 优先级：环境变量 > config.json > 空（该功能整体降级为「未配置」，不影响账本本身）。
 */
let pluginConfigCache = null;
function pluginConfig() {
  if (pluginConfigCache) return pluginConfigCache;
  pluginConfigCache = {};
  try {
    const raw = fs.readFileSync(path.join(homeDir(), 'focus-board', 'config.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') pluginConfigCache = parsed;
  } catch {
    /* 没有配置文件就用环境变量 / 默认值 */
  }
  return pluginConfigCache;
}

function configText(key) {
  return textOf(pluginConfig()[key]);
}

function emptyBoard() {
  return { version: BOARD_VERSION, seq: 0, items: [] };
}

/**
 * f-988（减负）：账本读盘的进程内缓存。
 *
 * 实测（2026-11-20，5.58MB 真账本）：一次 `JSON.parse` 51ms。而 60 秒一次的定时器会
 * `loadBoard()` 4~5 次、每个模型步的注入段又会各读一次（未收尾/经验/工具三段 = 3 次），
 * 于是主线程每分钟白烧 ~250ms、每步白烧 ~150ms —— 这就是「DSH 变慢」里属于焦点台的那一份。
 *
 * 缓存键用 `mtimeNs:size:ino`（纳秒级），任何外部写入（测试直接写盘、另一个进程写）都会
 * 让键变化；本进程 saveBoard 写盘后自己把新键记上，所以不会读到旧盘。
 * 注意：**只缓存「盘上那份原始 JSON」**，loadBoard 仍然每次都返回新的整理对象 ——
 * 调用方照旧可以随便改返回值再 saveBoard，不会污染缓存。
 */
let diskCache = null; // { key, data }
function boardFileKey() {
  try {
    const st = fs.statSync(boardPath(), { bigint: true });
    return `${st.mtimeNs}:${st.size}:${st.ino}`;
  } catch {
    return null;
  }
}

function readBoardDisk() {
  const key = boardFileKey();
  if (diskCache && key && diskCache.key === key) return diskCache.data;
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(boardPath(), 'utf8'));
  } catch {
    data = null;
  }
  diskCache = key ? { key, data } : null;
  return data;
}

function loadBoard() {
  try {
    const data = readBoardDisk();
    if (!data || !Array.isArray(data.items)) return emptyBoard();
    // 账本里除了 items 还有一堆「账本级」字段（loop / choiceLog / gitee / rejudge / sched…）。
    // 这里以前只挑认识的那几个返回，结果新加的字段每次读盘就被静默丢掉 —— 踩过两次
    // （v0.18 的 choiceLog、2026-11-04 的 sched）。现在把不认识的顶层键原样带回来。
    // f-988：大方向 / 工具台账 / 调度器退役后，这几类顶层键不再往回带（否则每写一次盘都把历史包袱抄一遍）。
    const LEGACY_KEYS = new Set(['directions', 'dirSeq', 'dirBrief', 'dirBriefDay', 'tools', 'toolSeq', 'rejudge']);
    const known = new Set(['version', 'seq', 'loop', 'choiceLog', 'lessons', 'lessonSeq', 'secretIndex', 'items', 'recentHuman', 'sched', 'superFocus', 'hiddenChains', 'humanCursor', 'humanScanAt']);
    const extras = {};
    for (const [key, value] of Object.entries(data)) {
      if (LEGACY_KEYS.has(key)) continue;
      if (!known.has(key)) extras[key] = value;
    }
    return {
      version: BOARD_VERSION,
      seq: Number.isFinite(Number(data.seq)) ? Number(data.seq) : 0,
      loop: data.loop && typeof data.loop === 'object' ? data.loop : null,
      choiceLog: Array.isArray(data.choiceLog) ? data.choiceLog : [],
      items: data.items.filter((item) => item && typeof item.id === 'string'),
      // 人最近说过的原话（摘要用；不再靠它建条目）。
      recentHuman: Array.isArray(data.recentHuman) ? data.recentHuman.slice(-40) : [],
      // 经验：踩过的坑 / 定下的做法；攒够了可以升级成真正的 skill。
      lessons: normalizeLessons(data.lessons),
      lessonSeq: Number.isFinite(Number(data.lessonSeq)) ? Number(data.lessonSeq) : 0,
      // 凭证索引：自动发现的环境变量名（只有名字，没有值）。
      secretIndex: Array.isArray(data.secretIndex) ? data.secretIndex.slice(-200) : [],
      // 旁路数据：会话改名 / 超级焦点 / 人手动隐藏的链 / 人话扫描游标。
      // 这几个键既在 known 里、又必须原样带回去 —— 漏一个就等于每次读盘把它们抹掉。
      sched: data.sched && typeof data.sched === 'object' ? data.sched : {},
      superFocus: data.superFocus && typeof data.superFocus === 'object' ? data.superFocus : null,
      hiddenChains: Array.isArray(data.hiddenChains) ? data.hiddenChains : [],
      humanCursor: data.humanCursor && typeof data.humanCursor === 'object' ? data.humanCursor : {},
      humanScanAt: Number.isFinite(Number(data.humanScanAt)) ? Number(data.humanScanAt) : 0,
      ...extras,
    };
  } catch {
    return emptyBoard();
  }
}

/**
 * 账本里「只加不改」的旁路数据：会话改名 + 超级焦点。
 *
 * 为什么要在写盘边界并一次：任何一次拿旧快照 saveBoard（HTTP 路由 / focus 工具 / 面板）
 * 都会把别的写者刚加进去的改名与超焦整份抹掉（2026-11-06 实测：改名成功、动作也记了，
 * 紧接着的 saveBoard 带来的是没有 labels 的旧 board，落盘后像「什么都没发生」）。
 * 合并口径：按 id 只加不改；删除走 sched.labelTombstones，否则并回来等于「删不掉」。
 */
function mergeBoardSidecar(board, file) {
  const disk = file === boardPath() ? readBoardDisk() : (() => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  })();
  if (!disk) return;
  const memo = board.sched && typeof board.sched === 'object' ? board.sched : {};
  const diskSched = disk.sched && typeof disk.sched === 'object' ? disk.sched : null;
  if (!diskSched) {
    board.sched = memo;
    return;
  }
  const tombstones = Array.isArray(diskSched.labelTombstones) ? diskSched.labelTombstones : [];
  const gone = new Set([...tombstones, ...(Array.isArray(memo.labelTombstones) ? memo.labelTombstones : [])]);
  const fromDisk = diskSched.sessionLabels;
  if (fromDisk && typeof fromDisk === 'object') {
    const keep = {};
    for (const [sid, value] of Object.entries(fromDisk)) {
      if (!gone.has(sid)) keep[sid] = value;
    }
    memo.sessionLabels = { ...keep, ...(memo.sessionLabels && typeof memo.sessionLabels === 'object' ? memo.sessionLabels : {}) };
    for (const sid of gone) delete memo.sessionLabels[sid];
  }
  board.sched = memo;
  // 超级焦点：内存里没有就从磁盘并回（同一份理由，旧快照不该抹掉人指定的焦点）。
  if (!board.superFocus && disk.superFocus && typeof disk.superFocus === 'object') {
    board.superFocus = disk.superFocus;
  }
  // 人最近说过的话：按 seq 去重后并集（面板与注入都要读它）。
  if (Array.isArray(disk.recentHuman) && disk.recentHuman.length) {
    const mine = Array.isArray(board.recentHuman) ? board.recentHuman : [];
    const seen = new Set(mine.map((row) => `${row && row.sessionId}:${row && row.seq}`));
    const merged = [...mine];
    for (const row of disk.recentHuman) {
      const key = `${row && row.sessionId}:${row && row.seq}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(row);
    }
    merged.sort((a, b) => Number((a && a.at) || 0) - Number((b && b.at) || 0));
    board.recentHuman = merged.slice(-40);
  }
}

function missingChainLinks(board, item, ids) {
  const owner = item && typeof item === 'object' ? item : {};
  const items = board && Array.isArray(board.items) ? board.items : [];
  return (Array.isArray(ids) ? ids : []).filter((id) => {
    const key = textOf(id);
    if (!key) return false;
    const target = items.find((row) => textOf(row && row.id) === key);
    if (!target) return false;
    const forward = (Array.isArray(owner.links) ? owner.links : []).some((link) => textOf(link && link.to) === key);
    const backward =
      textOf(target.parentId) === textOf(owner.id) ||
      (Array.isArray(target.links) ? target.links : []).some((link) => textOf(link && link.to) === textOf(owner.id));
    return !(forward || backward);
  });
}

/**
 * f-786：因果链的边必须从**整本账**来，不能只从「人车道 open」来。
 *
 * 旧实现：`linkGraph(open)` 只喂人车道 open 条目，机机条目的 links 全被丢掉；
 * payload 里又只补 `parentId` 那种边。实测 f-742（机机）→ f-760 的 parent 链接
 * 补进去后图里仍看不到，节点里也没有 f-760。
 *
 * 这里把两种写法都认下来并去重：
 *   · `item.links` 里的每一条（to 必须真实存在）；
 *   · `item.parentId` → 子项（方向是 parent → child，与图里 parent 边一致）。
 */
function chainEdges(board, baseEdges) {
  const items = board && Array.isArray(board.items) ? board.items : [];
  const byId = new Map(items.map((item) => [textOf(item && item.id), item]));
  const edges = (Array.isArray(baseEdges) ? baseEdges : []).map((edge) => ({ ...edge }));
  const has = (from, to) => edges.some((edge) => edge.from === from && edge.to === to);
  for (const item of items) {
    const from = textOf(item && item.id);
    if (!from) continue;
    for (const link of Array.isArray(item.links) ? item.links : []) {
      const to = textOf(link && link.to);
      if (!to || !byId.has(to) || has(from, to)) continue;
      edges.push({ from, to, kind: textOf(link && link.kind) || 'relates' });
    }
    const parentId = textOf(item.parentId);
    if (parentId && byId.has(parentId) && !has(parentId, from)) {
      edges.push({ from: parentId, to: from, kind: 'parent' });
    }
  }
  return edges;
}

function mergeSchedAppendOnly(target, diskSched) {
  if (!target || typeof target !== 'object') return target;
  const sched = target.sched && typeof target.sched === 'object' ? target.sched : {};
  const disk = diskSched && typeof diskSched === 'object' ? diskSched : {};
  const arr = (value) => (Array.isArray(value) ? value : []);
  // superRetired：并集去重，留最近 5 条（旧会话留只读，是证据）
  const retired = [...new Set([...arr(sched.superRetired), ...arr(disk.superRetired)].filter(Boolean))].slice(-5);
  if (retired.length) sched.superRetired = retired;
  // machineSent：并集、只留正数、按时间升序裁 200（f-225 的口径）
  const sent = [
    ...new Set([...arr(sched.machineSent), ...arr(disk.machineSent)].map((t) => Number(t || 0)).filter((t) => t > 0)),
  ]
    .sort((a, b) => a - b)
    .slice(-200);
  if (sent.length) sched.machineSent = sent;
  // seen：同 id 取 seq 大的；seq 相同取 at 更晚的（f-60 的口径）
  const mineSeen = sched.seen && typeof sched.seen === 'object' ? { ...sched.seen } : {};
  for (const [itemId, mark] of Object.entries(disk.seen && typeof disk.seen === 'object' ? disk.seen : {})) {
    if (!mark || typeof mark !== 'object') continue;
    const cur = mineSeen[itemId];
    const mineSeq = Number((cur && cur.seq) || 0);
    const diskSeq = Number(mark.seq || 0);
    if (!cur || diskSeq > mineSeq || (diskSeq === mineSeq && Number(mark.at || 0) > Number(cur.at || 0))) {
      mineSeen[itemId] = mark;
    }
  }
  if (Object.keys(mineSeen).length) sched.seen = mineSeen;
  // superSession*：盘上更晚就用盘上的（f-503 的口径）
  const diskSuperAt = Number(disk.superSessionAt || 0);
  if (textOf(disk.superSessionId) && diskSuperAt > Number(sched.superSessionAt || 0)) {
    sched.superSessionId = textOf(disk.superSessionId);
    sched.superSessionAt = diskSuperAt;
    if (textOf(disk.superSessionCwd)) sched.superSessionCwd = textOf(disk.superSessionCwd);
  }
  // f-687：doctor 的七品质结果在写盘边界再护一次 —— 「按 qualityAt 更新者胜」，
  // 与 doctorAt 的单调口径一致（那两个键在 mergeBoardSidecar 里已经是 max 语义）。
  const qualityAt = Number(disk.qualityAt || 0);
  if (qualityAt && qualityAt >= Number(sched.qualityAt || 0)) {
    sched.qualityAt = qualityAt;
    if (disk.quality && typeof disk.quality === 'object') sched.quality = disk.quality;
    sched.doctorErr = textOf(disk.doctorErr);
  }
  target.sched = sched;
  return target;
}

function saveBoard(board) {
  const file = boardPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 落盘前把「不该被旧快照覆盖」的旁路字段从磁盘并回来。
  try {
    mergeBoardSidecar(board, file);
  } catch {
    /* 读不到就当没有：宁可丢旁路，也不要写坏账本 */
  }
  // ---- 并发写保护（f-534）-------------------------------------------------
  // 症状：另一个会话拿着「旧快照」保存时，会把这期间新建的条目整条抹掉——
  // 因为 mergeBoardSidecar 只并旁路字段，不并 items。
  // 做法：落盘前先把磁盘上的 items 并回来（同 id 取 updatedAt 新的），再裁容量。
  try {
    // f-988：走缓存（不再每次写盘都重解析 5.6MB）。缓存键是纳秒 mtime，外部写入照样能看见。
    const onDisk = readBoardDisk();
    // f-663：sched 的只增不减字段也要在写盘前并一次（不然 tick 的旧快照会把轮换记录抹掉）。
    mergeSchedAppendOnly(board, onDisk && onDisk.sched);
    if (onDisk && Array.isArray(onDisk.items) && onDisk.items.length) {
      const byId = new Map();
      for (const it of board.items) if (it && it.id) byId.set(it.id, it);
      let revived = 0;
      let refreshed = 0;
      for (const it of onDisk.items) {
        if (!it || !it.id) continue;
        const mine = byId.get(it.id);
        if (!mine) {
          byId.set(it.id, it);
          revived += 1;
        } else if (Number(it.updatedAt || 0) > Number(mine.updatedAt || 0)) {
          byId.set(it.id, it);
          refreshed += 1;
        }
      }
      // f-534：`refreshed > 0` 也必须把结果写回 board.items —— 只算 revived 的话，
      // 「旧快照把较新版本改回去」这种情况算了却丢了（2026-11-07 test/board-cap.mjs 抓到）。
      if (revived || refreshed) {
        board.items = [...byId.values()];
        // 不静默：让「被旧快照救回来几条」在动作日志里查得到
        if (revived) logAction(board, 'scheduler', 'items-revived-from-disk', { count: revived });
        if (refreshed) logAction(board, 'scheduler', 'items-refreshed-from-disk', { count: refreshed });
      }
    }
  } catch {
    /* 首次写入 / 文件损坏：没有可并的旧账本，按现状写 */
  }

  if (board.items.length > MAX_ITEMS) {
    // 裁容量时**未收尾条目优先**（f-534）：以前只按 updatedAt 排序，
    // 一条挂了很久的 open 条目会先被挤掉，而收尾条目的 updatedAt 反而更新。
    const open = [];
    const closed = [];
    for (const it of board.items) (isOpen(it) ? open : closed).push(it);
    const byNewest = (a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    open.sort(byNewest);
    closed.sort(byNewest);
    const kept = open.concat(closed).slice(0, MAX_ITEMS);
    const dropped = board.items.length - kept.length;
    board.items = kept;
    if (dropped > 0) logAction(board, 'scheduler', 'items-evicted', { count: dropped });
  }
  // f-988 瘦身：把退役功能的残余从账本里清掉（sched 只留三样旁路数据）。
  // 实测旧账本 sched 占 0.54MB、actions 1.3MB；这两块对现在的插件已经没有任何用途。
  if (board.sched && typeof board.sched === 'object') {
    const keep = ['sessionLabels', 'machineSessions', 'labelTombstones'];
    const slim = {};
    for (const key of keep) if (board.sched[key] !== undefined) slim[key] = board.sched[key];
    board.sched = slim;
  }
  if (Array.isArray(board.actions) && board.actions.length > ACTION_LOG_MAX) {
    board.actions = board.actions.slice(-ACTION_LOG_MAX);
  }
  // f-988：不再缩进写（实测 5.58MB → 3.3MB，落盘与下次解析都更快）。
  // 账本是机器状态，人看的是面板；要看排版可 `node -e "console.log(JSON.stringify(require(...),null,2))"`。
  const tmp = `${file}.${process.pid}.tmp`;
  const payload = `${JSON.stringify(board)}\n`;
  fs.writeFileSync(tmp, payload, 'utf8');
  fs.renameSync(tmp, file);
  // 写盘后把新内容记进缓存：下一次 loadBoard 不用重读重解析。
  const key = boardFileKey();
  if (key) diskCache = { key, data: board };
}

function isOpen(item) {
  return OPEN_STATUSES.has(item.status);
}

function openItems(board) {
  return board.items.filter(isOpen).sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
}

/** 未收尾条目，超级焦点排第一。 */
function humanOpen(board) {
  // f-988：车道（lane）概念已下线 —— 未收尾就是未收尾，不再分「人的」与「机机的」。
  const list = openItems(board);
  // 超级焦点永远排第一：面板与注入都按这个顺序取第一条。
  const superId = textOf(board && board.superFocus && board.superFocus.id);
  if (!superId) return list;
  const idx = list.findIndex((item) => item.id === superId);
  if (idx <= 0) return list;
  return [list[idx], ...list.slice(0, idx), ...list.slice(idx + 1)];
}

function shortList(values) {
  if (!Array.isArray(values)) return [];
  return values.map((value) => textOf(value)).filter(Boolean);
}

function oneLine(item) {
  const next = textOf(item.next);
  const conclusion = textOf(item.conclusion);
  const progress = planProgress(item.plan);
  const stage = progress.total > 0 ? ` (${progress.done}/${progress.total})` : '';
  const tail = next ? `下一步 ${next}` : conclusion ? `结论 ${conclusion}` : '';
  // f-988：车道已下线，list 里不再有「机机 / 已被方向收录」前缀。
  return `${item.id} ${item.status} ${item.title}${stage}${tail ? `｜${tail}` : ''}`;
}

/* ------------------------------------------------------------------ */
/* 复核（re-review）：代码与文档在演进，旧结论会被间接覆盖。每条因此有 */
/* 审查时钟（超期）和产物指纹（被改 / 被删）。复核动作重建基线并重置。  */
/* ------------------------------------------------------------------ */

function statOf(baseDir, ref) {
  const value = textOf(ref);
  if (!value || /^[a-z]+:\/\//i.test(value)) return null;
  const abs = path.isAbsolute(value) ? value : path.join(baseDir, value);
  try {
    const st = fs.statSync(abs);
    return { at: Math.round(st.mtimeMs), size: st.size };
  } catch {
    return null;
  }
}

function artifactRefs(item, extra) {
  const refs = shortList(item && item.artifacts);
  const tail = textOf(extra);
  if (tail) refs.push(tail);
  return refs.slice(0, REVIEW_DRIFT_MAX);
}

/** First base directory that can actually resolve one of the refs. */
function resolveBase(refs, hint) {
  const candidates = [];
  const given = textOf(hint);
  if (given && path.isAbsolute(given)) candidates.push(given);
  const env = textOf(process.env.DSH_WORKSPACE);
  if (env) candidates.push(env);
  candidates.push(process.cwd());
  for (const base of candidates) {
    if (refs.some((ref) => statOf(base, ref))) return base;
  }
  return candidates[candidates.length - 1];
}

/** Rebuild one item's fingerprint baseline. */
function applyReview(item, now, hint) {
  const refs = artifactRefs(item, '');
  const base = resolveBase(refs, hint);
  const prints = {};
  for (const ref of refs) prints[ref] = statOf(base, ref);
  item.review = { at: now, base, prints };
  return { base, prints };
}

/** fresh | stale | drifted | missing. */
function reviewState(item, now) {
  const review = item && item.review && typeof item.review === 'object' ? item.review : null;
  const since = Number((review && review.at) || item.updatedAt || 0);
  const days = since ? Math.floor((now - since) / DAY_MS) : 0;
  const prints = review && review.prints && typeof review.prints === 'object' ? review.prints : null;
  if (!prints) {
    return days >= REVIEW_STALE_DAYS ? { state: 'stale', days, changed: [] } : { state: 'fresh', days, changed: [] };
  }
  const base = textOf(review.base) || process.cwd();
  const changed = [];
  let missing = false;
  for (const ref of Object.keys(prints)) {
    const mark = prints[ref];
    const current = statOf(base, ref);
    if (!mark && !current) continue;
    if (mark && !current) {
      missing = true;
      changed.push(ref);
      continue;
    }
    if (!mark && current) {
      changed.push(ref);
      continue;
    }
    if (mark && current && (mark.size !== current.size || mark.at !== current.at)) changed.push(ref);
  }
  if (missing) return { state: 'missing', days, changed };
  if (changed.length) return { state: 'drifted', days, changed };
  return days >= REVIEW_STALE_DAYS ? { state: 'stale', days, changed } : { state: 'fresh', days, changed };
}

function reviewMark(state) {
  if (state.state === 'missing') return '⚠依据丢失';
  if (state.state === 'drifted') return '⚠依据已变';
  if (state.state === 'stale') return `⟳过期${state.days}天`;
  return '';
}

/* ── 超级焦点（f-988 精简）──────────────────────────────────────────
 * 人的注意力是稀缺资源，账本再全也需要一条「现在最该看这条」的指针。
 * 精简后只保留**人指定**这一档（f-831 就是人指定在用）：
 *  · 唯一：账本里最多一条；
 *  · 只有人能设、人能清，机器不再自选，也不做打分/纠偏/抖动抑制；
 *  · 条目收尾或搁置后指针自动失效（不留死指针），下次注入会如实显示「无」。
 * 机制上不做特殊照顾（不插队、不改变任何调度，只影响显示与注入排序）。
 */
function normalizeSuperFocus(board) {
  const state = board && board.superFocus;
  const id = textOf(state && state.id);
  if (!id) return null;
  const items = Array.isArray(board.items) ? board.items : [];
  const item = items.find((row) => textOf(row && row.id) === id);
  if (!item || !OPEN_STATUSES.has(item.status)) return null;
  return { id, by: 'human', at: Number(state.at || 0), auto: false, reason: textOf(state.reason) || '人工指定' };
}

function setSuperFocus(board, id, now = Date.now()) {
  const wanted = textOf(id);
  if (!wanted || wanted === '-') {
    board.superFocus = null;
    return { ok: true, released: true };
  }
  const items = Array.isArray(board.items) ? board.items : [];
  const item = items.find((entry) => entry.id === wanted);
  if (!item) return { ok: false, error: `账本里没有 ${wanted}` };
  if (!OPEN_STATUSES.has(item.status)) {
    return { ok: false, error: `${wanted} 已经是「${item.status}」，超级焦点只能是未收尾条目` };
  }
  board.superFocus = { id: item.id, by: 'human', at: now, reason: '人工指定' };
  return { ok: true, item };
}

function superAction(board, args, now = Date.now()) {
  const res = setSuperFocus(board, args && args.id, now);
  if (!res.ok) return { ok: false, text: res.error };
  const state = normalizeSuperFocus(board);
  logAction(board, 'human', 'super-focus', { id: state ? state.id : '', released: Boolean(res.released) });
  saveBoard(board);
  if (!state) return { ok: true, text: '超级焦点已清空。' };
  const item = (board.items || []).find((entry) => entry.id === state.id);
  return {
    ok: true,
    text: `超级焦点 = ${state.id}「${item ? textOf(item.title) : ''}」（人工指定，直到它收尾或你清空）。`,
  };
}

/**
 * 注入用摘要（f-988「求精」）：不再全量盘点，只回答一件事 ——
 * **人最近说了什么，那些话现在走到哪了。**
 *
 * 取数口径（全部来自账本事实，不猜）：
 *  · 起点 = `board.recentHuman`（按会话扫到的真人提示词原文，最近 7 天，最多 4 句）；
 *  · 每句话挂到「同一会话、说话后 30 分钟内创建」的条目上 —— 那就是它对出来的活；
 *  · 走因果链：顺着 parentId 找到根，再把根下面未收尾的子孙压成一行；
 *  · 每条只报四件事：进度（步骤 done/total）、下一步、卡在谁、前置未完成的条目。
 *
 * 没有新的人话时，退到「超级焦点 + 最近动过的未收尾项」各一行，并如实说明。
 */
const DIGEST_WINDOW_DAYS = 7;

function agoTextOf(at, now = Date.now()) {
  const mins = Math.max(0, Math.round((now - Number(at || 0)) / 60000));
  if (mins < 60) return mins + ' 分钟前';
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours + ' 小时前';
  return Math.round(hours / 24) + ' 天前';
}
const DIGEST_CHAINS = 4;

function chainRootOf(items, item) {
  let cur = item;
  const byId = new Map(items.map((row) => [row.id, row]));
  for (let depth = 0; depth < 6; depth += 1) {
    const parentId = textOf(cur && cur.parentId);
    if (!parentId || !byId.has(parentId)) return cur;
    cur = byId.get(parentId);
  }
  return cur;
}

function stallLabelOf(item) {
  const owner = item && item.stall && typeof item.stall === 'object' ? textOf(item.stall.owner) : '';
  if (owner === 'human') return '等你';
  if (owner === 'authorization') return '等授权';
  if (owner === 'policy') return '被规则拦住';
  if (owner === 'external') return '等外部';
  if (item && item.status === 'blocked') return '受阻';
  return '机器可推';
}

function openBlockersOf(items, item) {
  const out = [];
  // links 的语义是「本条目 blocks 它」——所以「我被谁挡住」要看别人的 links 指不指我。
  const selfId = textOf(item && item.id);
  for (const other of items) {
    if (!OPEN_STATUSES.has(other.status)) continue;
    const blocked = (Array.isArray(other.links) ? other.links : []).some(
      (link) => link && textOf(link.kind) === 'blocks' && textOf(link.to) === selfId,
    );
    if (!blocked) continue;
    out.push(`${other.id}「${textOf(other.title).slice(0, 24)}」`);
  }
  return out;
}

function focusLine(items, item, now) {
  const progress = planProgress(item.plan);
  const steps = progress.total ? ` ${progress.done}/${progress.total}` : '';
  const mark = reviewMark(reviewState(item, now));
  const parts = [`${item.id} ${textOf(item.title).slice(0, 48)}`, `${textOf(item.status)}${steps}`];
  if (mark) parts.push(mark);
  const next = textOf(item.next).slice(0, 70);
  const blockers = openBlockersOf(items, item);
  const bits = [parts.join(' · ')];
  if (next) bits.push(`下一步：${next}`);
  bits.push(`卡：${stallLabelOf(item)}`);
  if (blockers.length) bits.push(`前置未完成：${blockers.join('、')}`);
  return `  → ${bits.join(' ｜ ')}`;
}

function recentChains(board, now, superId = '') {
  const items = Array.isArray(board.items) ? board.items : [];
  const open = items.filter((item) => OPEN_STATUSES.has(item.status));
  const since = now - DIGEST_WINDOW_DAYS * DAY_MS;
  const prompts = (Array.isArray(board.recentHuman) ? board.recentHuman : [])
    .filter((row) => row && textOf(row.text) && Number(row.at || 0) >= since)
    .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
    .slice(0, DIGEST_CHAINS * 3);
  const used = new Set();
  const lines = [];
  for (let pi = 0; pi < prompts.length; pi += 1) {
    const prompt = prompts[pi];
    if (lines.length >= DIGEST_CHAINS) break;
    const at = Number(prompt.at || 0);
    const sid = textOf(prompt.sessionId);
    // 同一会话、说话后 30 分钟内建的条目 = 这句话对出来的活（建条目是紧随其后的动作）。
    let born = open.filter(
      (item) =>
        textOf(item.sessionId) === sid &&
        Number(item.createdAt || 0) >= at - 60 * 1000 &&
        Number(item.createdAt || 0) <= at + 30 * 60 * 1000,
    );
    // 换过会话 / 建得晚一点的情况：拿原话开头 8 个字去标题与初衷里对一次（同一条需求常被
    // 另开会话干活）。只认「创建时间晚于这句话」的条目，避免把旧条目硬挂上来。
    if (!born.length) {
      const key = textOf(prompt.text).replace(/\s+/g, '').slice(0, 8);
      if (key.length >= 6) {
        born = open.filter((item) => {
          const hay = `${textOf(item.title)}${textOf(item.intent)}`.replace(/\s+/g, '');
          return hay.includes(key) && Number(item.createdAt || 0) >= at;
        });
      }
    }
    if (!born.length) {
      // 人说了但没建条目：只报**最新那一句**（近 24 小时），别把过去每一句都铺进来。
      const newest = pi === 0 && now - at < DAY_MS;
      if (!newest) continue;
      const text = textOf(prompt.text).replace(/^[<>]+/, '').slice(0, 60);
      lines.push(`- ${agoTextOf(at, now)}：你说「${text}」—— 这一句还没建条目`);
      continue;
    }
    const root = chainRootOf(items, born[0]);
    if (used.has(root.id)) continue;
    used.add(root.id);
    const children = open.filter((item) => textOf(item.parentId) === root.id && !used.has(item.id));
    const text = textOf(prompt.text).replace(/^[<>]+/, '').slice(0, 60);
    lines.push(`- ${agoTextOf(at, now)}：你说「${text}」`);
    // 超级焦点已经在摘要最上面单独一行了，链里不再重复它（否则同一条出现两次）。
    if (OPEN_STATUSES.has(root.status) && root.id !== superId) lines.push(focusLine(items, root, now));
    for (const child of children.slice(0, 2)) {
      used.add(child.id);
      lines.push(`    ↳ ${focusLine(items, child, now).replace(/^ {2}→ /, '')}`);
    }
    if (children.length > 2) lines.push(`    ↳ …另 ${children.length - 2} 个子项`);
  }
  return lines;
}

function digest(board) {
  const now = Date.now();
  const items = Array.isArray(board.items) ? board.items : [];
  const open = items.filter((item) => OPEN_STATUSES.has(item.status));
  const superState = normalizeSuperFocus(board);
  const superItem = superState ? open.find((item) => item.id === superState.id) : null;
  const lines = recentChains(board, now, superItem ? superItem.id : '');
  if (!lines.length) {
    // 近期没有人话：退回「最值得看的 3 条未收尾」（有人等的优先，其次受阻，再次最近动过的）。
    const ranked = open
      .filter((item) => !superItem || item.id !== superItem.id)
      .slice()
      .sort((a, b) => {
        const rank = (item) => (item.stall && item.stall.owner === 'human' ? 0 : item.status === 'blocked' ? 1 : 2);
        const diff = rank(a) - rank(b);
        return diff !== 0 ? diff : Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
      })
      .slice(0, 3);
    if (ranked.length) {
      lines.push('- 近 7 天没有新的人话记录；当前未收尾（按「等你 > 受阻 > 最近动过」取前 3）');
      for (const item of ranked) lines.push(focusLine(items, item, now));
    }
  }
  if (superItem) {
    lines.unshift(`- ★ 人指定的超级焦点：${focusLine(items, superItem, now).replace(/^ {2}→ /, '')}`);
  }
  if (!lines.length) {
    return '';
  }
  const stale = open.filter((item) => reviewState(item, now).state !== 'fresh').length;
  const tail = [`未收尾 ${open.length} 项`];
  if (stale) tail.push(`${stale} 项该复核（\`focus review <id>\`）`);
  tail.push('其余用 `focus list` 查');
  return [
    `[焦点台] 人最近说了什么、走到哪了（近 ${DIGEST_WINDOW_DAYS} 天，最多 ${DIGEST_CHAINS} 条主线）。回答前先核对：本次请求是否已在账本里、该更新哪一条。`,
    ...lines,
    `- ${tail.join(' · ')}`,
  ].join('\n');
}
function table(board, items, totalOpen) {
  if (items.length === 0) return '焦点台：当前没有未收尾项。';
  const now = Date.now();
  const rows = items.map((item) => {
    const mark = reviewMark(reviewState(item, now));
    const progress = planProgress(item.plan);
    const stage = progress.total > 0 ? ` ${progress.done}/${progress.total}` : '';
    return `| ${item.id} | ${item.status}${mark ? ` ${mark}` : ''}${stage} | ${item.title} | ${textOf(item.next) || textOf(item.conclusion) || '—'} |`;
  });
  const head = [
    `| id | 状态 | 任务 | 下一步 / 结论 |`,
    '| --- | --- | --- | --- |',
    ...rows,
  ];
  const note = totalOpen > items.length ? `\n（另有 ${totalOpen - items.length} 项未收尾）` : '';
  return `${head.join('\n')}${note}`;
}

function findItem(board, id) {
  const wanted = textOf(id);
  if (!wanted) return undefined;
  return board.items.find((item) => item.id === wanted);
}

function touch(item) {
  item.updatedAt = Date.now();
  return item;
}

/** Artifacts are a set, not a log: re-registering a path must not inflate the list. */
function addArtifact(item, ref) {
  const value = textOf(ref);
  if (!value) return;
  const known = shortList(item.artifacts).filter((entry) => entry !== value);
  known.push(value);
  item.artifacts = known.slice(-8);
}

/* ------------------------------------------------------------------ */
/* 流程（plan）：一件事常常是一串步骤。条目本身是「当前这一步」，plan    */
/* 记整条链路（每步状态 + 备注），面板据此画流程与进度，首尾才完整。      */
/* ------------------------------------------------------------------ */

const PLAN_STATES = new Set(['done', 'doing', 'todo', 'blocked']);
const PLAN_MAX = 12;

function normalizePlan(raw) {
  if (!Array.isArray(raw)) return [];
  const steps = [];
  for (const entry of raw.slice(0, PLAN_MAX)) {
    const source = typeof entry === 'string' ? { title: entry } : entry && typeof entry === 'object' ? entry : null;
    if (!source) continue;
    const title = textOf(source.title);
    if (!title) continue;
    const state = textOf(source.state);
    steps.push({
      title: title.slice(0, 120),
      state: PLAN_STATES.has(state) ? state : 'todo',
      note: textOf(source.note).slice(0, 200),
    });
  }
  return steps;
}

function planProgress(plan) {
  const steps = Array.isArray(plan) ? plan : [];
  return { done: steps.filter((step) => step.state === 'done').length, total: steps.length };
}

/**
 * f-785：因果链节点要能看出「处理到哪一步」，不能只有标题 + 状态。
 *
 * 望月 2026-11-08：「因果链的第一个焦点往往就是人类发起的需求……人类可以清晰知道自己
 * 关心的处理到什么程度了」。原来的节点只有 id/title/status/lane/origin/progress，人点开
 * 链还得逐条翻条目才知道差什么。
 *
 * 全部从条目现成字段取，**不推断、不补写**；没有就留空（面板上自然不显示）：
 *   - next           这一步要做什么（没有就靠 stall 说明卡点）
 *   - stall / stallNote 卡在谁身上 / 卡在什么条件（stall 在账本里可能是对象 {owner, note}）
 *   - lastConclusion 收尾或最近一次结论的前 80 字（全文仍要点开条目看）
 *   - hasArtifact    有没有交付物（artifacts 数组或 artifact 字段，任一非空）
 */
function chainNodeOf(item) {
  const row = item && typeof item === 'object' ? item : {};
  // stall 在账本里有两种写法：对象 {owner, note} / 光秃秃一个 "machine"。
  // 光有 owner 不是「卡在什么条件」——渲染成「⛔ machine」对人是噪音，宁可留空走 next。
  const OWNER_ONLY = new Set(['human', 'machine', 'authorization', 'policy', 'none']);
  const stallText = (() => {
    const stall = row.stall;
    if (stall && typeof stall === 'object') return textOf(stall.note);
    const plainStall = textOf(stall);
    return OWNER_ONLY.has(plainStall.toLowerCase()) ? '' : plainStall;
  })();
  const artifacts = Array.isArray(row.artifacts) ? row.artifacts : [];
  return {
    id: row.id,
    title: String(row.title || '').slice(0, 40),
    status: row.status,
    origin: textOf(row.origin) || '',
    progress: planProgress(row.plan),
    next: textOf(row.next).replace(/\s+/g, ' ').trim().slice(0, 120),
    stall: stallText.slice(0, 40),
    stallNote: textOf(row.stallNote).replace(/\s+/g, ' ').trim().slice(0, 120),
    lastConclusion: textOf(row.conclusion).replace(/\s+/g, ' ').trim().slice(0, 80),
    hasArtifact: artifacts.length > 0 || Boolean(textOf(row.artifact)),
  };
}

/** Point the plan at the step this entry is about, by exact or partial title. */
function markStep(item, stepRef) {
  const wanted = textOf(stepRef);
  if (!wanted || !Array.isArray(item.plan)) return;
  let hit = false;
  for (const step of item.plan) {
    if (!hit && (step.title === wanted || step.title.includes(wanted))) {
      step.state = 'doing';
      hit = true;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 拓扑（links）：一件事与另一件事可能有先后 / 阻塞 / 从属关系。条目上   */
/* 记指向别人的边，面板据此画全局关系图，并给每条算出「被谁指着」。      */
/* ------------------------------------------------------------------ */

const LINK_KINDS = new Set(['blocks', 'relates', 'parent']);

function normalizeLinks(raw, selfId) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw.slice(0, 8)) {
    const source = typeof entry === 'string' ? { to: entry } : entry && typeof entry === 'object' ? entry : null;
    if (!source) continue;
    const to = textOf(source.to);
    if (!/^f-\d+$/.test(to) || to === selfId) continue;
    const given = textOf(source.kind);
    const kind = LINK_KINDS.has(given) ? given : 'relates';
    const key = `${to}:${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ to, kind, note: textOf(source.note).slice(0, 120) });
  }
  return out;
}

/** Every edge whose BOTH ends are open items, plus the inbound list per item. */
function linkGraph(open) {
  const byId = new Map(open.map((item) => [item.id, item]));
  const edges = [];
  for (const item of open) {
    for (const link of Array.isArray(item.links) ? item.links : []) {
      if (!byId.has(link.to)) continue;
      edges.push({ from: item.id, to: link.to, kind: link.kind });
    }
  }
  const inbound = {};
  for (const edge of edges) {
    (inbound[edge.to] = inbound[edge.to] || []).push({ from: edge.from, kind: edge.kind });
  }
  return { edges, inbound };
}

const LESSON_MAX = 300;
const LESSON_DIGEST = 8;
const LESSON_STATUS = new Set(['active', 'retired', 'draft']);

function lessonSkillsDir() {
  return path.join(homeDir(), 'skills');
}

function normalizeLesson(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    id: textOf(src.id),
    title: textOf(src.title).slice(0, 120),
    body: textOf(src.body).slice(0, 4000),
    tags: shortList(src.tags).slice(0, 8),
    evidence: textOf(src.evidence).slice(0, 400),
    status: LESSON_STATUS.has(textOf(src.status)) ? textOf(src.status) : 'active',
    source: textOf(src.source).slice(0, 20) || 'human',
    sourceItemId: textOf(src.sourceItemId),
    sessionId: textOf(src.sessionId),
    createdAt: Number(src.createdAt || 0),
    updatedAt: Number(src.updatedAt || 0),
    promoted: src.promoted && typeof src.promoted === 'object' ? src.promoted : null,
    hits: Number(src.hits || 0),
    // 「同一个坑第几次」与「在注入里露过几次面」是两件事：前者靠 add 判重累加，后者靠每次注入
    // 的 Top-N 计数。分开记，升级规则才不用同一个数去猜两件事。（f-371）
    repeated: Number(src.repeated || 0),
    injected: Number(src.injected || 0),
    notes: Array.isArray(src.notes) ? src.notes.filter((row) => row && row.text).slice(-10) : [],
    escalatedAt: Number(src.escalatedAt || 0),
  };
}

function normalizeLessons(raw) {
  if (!Array.isArray(raw)) return [];
  const valid = raw.filter((entry) => entry && typeof entry.id === 'string');
  return trimLessons(valid).kept.map(normalizeLesson);
}

/**
 * f-488：经验库到上限时，淘汰谁？
 * 原来 normalizeLessons 用 `.slice(-LESSON_MAX)` = 保留最后 300 条，纯 FIFO：新经验进来挤掉**最老那条**，
 * 完全不看它被引用过几次、有没有升级成机制。结果是噪声活下来、资产被删（自我进化被自己的噪声吃掉）。
 * 现在的尺子（越小越先淘汰）：
 *   ① retired 最先走（它已经「不再注入」，留着只是备查）；
 *   ② 用得越少越先走：hits + injected×2（injected 是「它真的进过注入」的硬证据，权重更高）；
 *   ③ 同分更老先走（updatedAt 升序），再同分按原顺序。
 * 返回值保留原始顺序，避免每次载入把列表洗牌。
 */
function lessonValueScore(lesson) {
  if (textOf(lesson && lesson.status) === 'retired') return -1;
  return Number((lesson && lesson.hits) || 0) + Number((lesson && lesson.injected) || 0) * 2;
}

// f-570：刚写入的那条经验必须免于淘汰 —— 刚学的教训 hits/injected 天然是 0，按分数排必然先死
// （实测：lesson add 刚沉淀 l-640，同一次调用就把它按「价值分 0」淘汰掉了，等于白写）。

/**
 * 淘汰时先挑噪声：retired → 自检链式条目 → 从未被引用的 → 其余的按价值分。
 * 这样「价值分 0 但刚写」不会排在「价值分 0 的 200 条自检噪声」前面。
 */
function lessonNoiseRank(lesson) {
  const status = textOf(lesson && lesson.status);
  if (status === 'retired') return 0;
  const title = textOf(lesson && lesson.title);
  if (/^自检[：:]/.test(title)) return 1;
  const hits = Number((lesson && lesson.hits) || 0);
  const injected = Number((lesson && lesson.injected) || 0);
  if (!hits && !injected) return 2;
  return 3;
}

function trimLessons(list, max = LESSON_MAX, opts = {}) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.length <= max) return { kept: arr, evicted: [] };
  // 只保护「这一次刚写进去的」那一条：72 小时窗口会把整库都算成新的（实测：刚 add 的 l-640
  // 因为价值分 0 被自己淘汰；但如果按「3 天内都保护」，库满时反而会退化成按时间淘汰）。
  const protectId = textOf(opts && opts.protectId);
  const isFresh = (lesson) => protectId && textOf(lesson && lesson.id) === protectId;
  const rows = arr.map((lesson, index) => ({
    lesson,
    index,
    fresh: isFresh(lesson),
    rank: lessonNoiseRank(lesson),
    score: lessonValueScore(lesson),
    at: Number((lesson && lesson.updatedAt) || 0),
  }));
  const byVictimOrder = (a, b) => a.rank - b.rank || a.score - b.score || a.at - b.at || a.index - b.index;
  // 保护期内的条目排在候选队尾：只有在「非保护的都不够淘汰数」时才动它们，且最老的先走。
  const candidates = [
    ...rows.filter((row) => !row.fresh).sort(byVictimOrder),
    ...rows.filter((row) => row.fresh).sort((a, b) => a.at - b.at || a.index - b.index),
  ];
  const dropCount = arr.length - max;
  const victims = candidates.slice(0, dropCount);
  const dropIdx = new Set(victims.map((row) => row.index));
  return {
    kept: arr.filter((_, index) => !dropIdx.has(index)),
    evicted: victims.map((row) => row.lesson),
  };
}

/** 标题归一：去掉空白与标点，用于判断「同一个坑」。 */
function normalizePit(text) {
  return textOf(text)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 同一个坑：归一后相等，或互相包含且短的一侧 ≥8 字。
 * 为什么不用「前 12 个字相同」：那种口径会把「自检：f-108…」和「自检：f-171…」判成同一条（历史上真发生过）。
 */
function samePit(a, b) {
  const x = normalizePit(a);
  const y = normalizePit(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const min = Math.min(x.length, y.length);
  return min >= 8 && (x.includes(y) || y.includes(x));
}

/** 每步注入的一小段：只给 id + 标题，细节让它去 lesson list 查（省 token）。 */
function lessonDigest(board) {
  const rows = normalizeLessons(board && board.lessons).filter((lesson) => lesson.status === 'active');
  if (!rows.length) return '';
  // 用得多的排前面：命中次数高的先注入；同样没被读过的按最近更新排。
  const ranked = rows
    .slice()
    .sort(
      (a, b) =>
        Number(b.hits || 0) - Number(a.hits || 0) ||
        Number(a.injected || 0) - Number(b.injected || 0) ||
        Number(b.updatedAt || 0) - Number(a.updatedAt || 0),
    );
  const shown = ranked.slice(0, LESSON_DIGEST);
  const lines = shown.map((lesson) => {
    const marks = [];
    if (Number(lesson.hits || 0) > 0) marks.push(`读过${lesson.hits}次`);
    if (Number(lesson.repeated || 0) > 0) marks.push(`同坑${Number(lesson.repeated) + 1}次`);
    const suffix = marks.length ? ` · ${marks.join(' · ')}` : '';
    return `- ${lesson.id} ${lesson.title}${lesson.tags.length ? `（${lesson.tags.join('/')}）` : ''}${suffix}`;
  });
  const more = rows.length > shown.length ? `\n- …另有 ${rows.length - shown.length} 条，用 lesson list 查` : '';
  return `[经验] 已沉淀 ${rows.length} 条。动手前先扫一眼标题，命中就先 lesson list 读全文再干；同一个坑再出现会自动并进同一条并计「同坑第几次」（≥2 次要升级成机制）；常用的一条可以用 lesson promote 手动升级成 skill。\n${lines.join('\n')}${more}`;
}

function lessonLine(lesson) {
  const tag = lesson.status === 'draft' ? '草稿' : lesson.status;
  return `${lesson.id} [${tag}] ${lesson.title}${lesson.tags.length ? `（${lesson.tags.join('/')}）` : ''}${
    lesson.promoted && lesson.promoted.path ? ` → skill ${lesson.promoted.name}` : ''
  }`;
}

function lessonListText(board, args) {
  const query = textOf(args && args.query).toLowerCase();
  const tag = textOf(args && args.tag).toLowerCase();
  const includeRetired = Boolean(args && args.all);
  const limit = Math.max(1, Math.min(50, Number((args && args.limit) || 12)));
  // 全量留一份：下面的 rows 只用于「显示哪些」，落盘必须写回全量（含退役的）。
  // 写回 rows 会把退役经验一次 list 顺手删掉，写回未定义的 `lessons` 则直接抛错（f-51）。
  const all = normalizeLessons(board.lessons);
  let rows = all;
  // 默认给「在用 + 草稿」：草稿是自动从收尾焦点里收来的，采纳后才算数。
  if (!includeRetired) rows = rows.filter((lesson) => lesson.status !== 'retired');
  if (tag) rows = rows.filter((lesson) => lesson.tags.some((entry) => entry.toLowerCase() === tag));
  if (query) {
    rows = rows.filter((lesson) =>
      `${lesson.title}\n${lesson.body}\n${lesson.tags.join(' ')}`.toLowerCase().includes(query),
    );
  }
  const shown = rows.slice(-limit).reverse();
  if (!shown.length) return '经验库里没有匹配的条目。';
  // 被查过 = 被用过：命中次数累加，攒够自动升级成 skill（见 autoMaintain）。
  for (const lesson of shown) lesson.hits = Number(lesson.hits || 0) + 1;
  board.lessons = all;
  const lines = shown.map((lesson) => `${lessonLine(lesson)}：${lesson.body.replace(/\s+/g, ' ').slice(0, 100)}`);
  return `经验 ${rows.length} 条（显示 ${shown.length} 条，最近的在前）：\n${lines.join('\n')}`;
}

function slugify(name, fallback) {
  const cleaned = textOf(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

/** 把一条经验写成真正的 skill：~/.dsh/skills/<name>/SKILL.md。 */
function promoteLesson(lesson, wanted) {
  const name = slugify(wanted, `lesson-${lesson.id}`);
  const dir = path.join(lessonSkillsDir(), name);
  fs.mkdirSync(dir, { recursive: true });
  const trigger = lesson.tags.length ? lesson.tags.join('、') : lesson.title;
  const description = `${lesson.title}。Use when 遇到${trigger}这类问题，或需要复现这条经验里的判断依据。`;
  const body = [
    '---',
    `name: ${name}`,
    `description: ${description.replace(/\n/g, ' ')}`,
    '---',
    '',
    `# ${lesson.title}`,
    '',
    `> 沉淀自焦点台经验 ${lesson.id}（${new Date(lesson.createdAt || Date.now()).toLocaleDateString('zh-CN')}）。`,
    lesson.evidence ? `> 证据：${lesson.evidence}` : '',
    lesson.sourceItemId ? `> 出处：${lesson.sourceItemId}` : '',
    '',
    lesson.body || '（还没有正文）',
    '',
  ]
    .filter((line, index, all) => !(line === '' && all[index - 1] === ''))
    .join('\n');
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, body, 'utf8');
  return { name, path: file };
}

function lessonAction(board, args, sessionId, now) {
  const action = textOf(args && args.action) || 'list';
  const lessons = normalizeLessons(board.lessons);
  if (action === 'list') return { ok: true, text: lessonListText(board, args) };
  if (action === 'add') {
    const title = textOf(args.title);
    if (!title) return { ok: false, text: 'add 需要 title（一句话说清这条经验）。' };
    // 同一个坑再出现：不建第二条，给旧条目记 repeated + 把新证据补进 notes。
    // 判据是「标题归一后相等 / 互相包含」（samePit），不是前 N 个字相同 —— 后者会把
    // 「自检：f-108…」和「自检：f-171…」判成一条，历史上真发生过。
    const samePitLesson = lessons.find((lesson) => lesson.status === 'active' && samePit(lesson.title, title));
    if (samePitLesson) {
      samePitLesson.repeated = Number(samePitLesson.repeated || 0) + 1;
      samePitLesson.updatedAt = now;
      samePitLesson.notes = Array.isArray(samePitLesson.notes) ? samePitLesson.notes : [];
      const extra = [
        textOf(args.body) ? `再次遇到：${textOf(args.body).slice(0, 300)}` : '',
        textOf(args.evidence) ? `证据：${textOf(args.evidence).slice(0, 300)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      if (extra) samePitLesson.notes.push({ at: now, text: extra });
      board.lessons = lessons;
      return {
        ok: true,
        id: samePitLesson.id,
        text: `同一个坑第 ${samePitLesson.repeated + 1} 次：并入 ${samePitLesson.id}「${samePitLesson.title}」，repeated=${samePitLesson.repeated}，没有重复建条目。repeated ≥2 会被 autoMaintain 自动标成「该升级成机制」。`,
      };
    }
    const duplicate = lessons.find((lesson) => lesson.status === 'active' && lesson.title === title);
    if (duplicate) return { ok: true, id: duplicate.id, text: `已有同名经验 ${duplicate.id}，没重复建。用 lesson update 补正文。` };
    board.lessonSeq = Number(board.lessonSeq || 0) + 1;
    const lesson = normalizeLesson({
      id: `l-${board.lessonSeq}`,
      title,
      body: textOf(args.body),
      tags: args.tags,
      evidence: textOf(args.evidence),
      sourceItemId: textOf(args.source),
      sessionId,
      createdAt: now,
      updatedAt: now,
      status: 'active',
    });
    lessons.push(lesson);
    const trimmed = trimLessons(lessons, LESSON_MAX, { protectId: lesson.id });
    board.lessons = trimmed.kept;
    // f-488：淘汰必须留痕，不许静默丢 —— 否则「哪条经验被挤掉了」永远查不出来。
    if (trimmed.evicted.length) {
      logAction(board, 'lesson', 'lesson-evicted', {
        entered: lesson.id,
        count: trimmed.evicted.length,
        evicted: trimmed.evicted.map((row) => ({
          id: textOf(row.id),
          title: textOf(row.title).slice(0, 40),
          score: lessonValueScore(row),
          status: textOf(row.status),
        })),
        why: '按价值淘汰（f-570 口径）：刚写入的这条受保护 → 其余先挑噪声（retired → 自检链式 → 从未引用 → hits+injected×2 升序）→ 更老先走',
      });
    }
    return {
      ok: true,
      id: lesson.id,
      text: `已沉淀经验 ${lesson.id}：${lesson.title}${trimmed.evicted.length ? `（库满，按价值淘汰了 ${trimmed.evicted.map((row) => textOf(row.id)).join('/')}，已留痕 lesson-evicted）` : ''}`,
    };
  }
  const lesson = lessons.find((entry) => entry.id === textOf(args.id));
  if (!lesson) return { ok: false, text: `找不到经验 ${textOf(args.id)}，先用 lesson list 看现有 id。` };
  if (action === 'update') {
    if (args.title !== undefined) lesson.title = textOf(args.title).slice(0, 120) || lesson.title;
    if (args.body !== undefined) lesson.body = textOf(args.body).slice(0, 4000);
    if (args.tags !== undefined) lesson.tags = shortList(args.tags).slice(0, 8);
    if (args.evidence !== undefined) lesson.evidence = textOf(args.evidence).slice(0, 400);
    if (args.status !== undefined && LESSON_STATUS.has(textOf(args.status))) lesson.status = textOf(args.status);
    lesson.updatedAt = now;
    board.lessons = lessons;
    return { ok: true, id: lesson.id, text: `已更新经验 ${lessonLine(lesson)}` };
  }
  if (action === 'retire' || action === 'drop') {
    lesson.status = 'retired';
    lesson.updatedAt = now;
    board.lessons = lessons;
    return { ok: true, id: lesson.id, text: `经验 ${lesson.id} 已退役（还查得到，不再注入）。` };
  }
  if (action === 'promote') {
    if (lesson.status !== 'active') return { ok: false, text: '退役的经验不升级成 skill，先 lesson update 改回 active。' };
    const written = promoteLesson(lesson, args.name);
    lesson.promoted = { at: now, name: written.name, path: written.path };
    lesson.updatedAt = now;
    board.lessons = lessons;
    return {
      ok: true,
      id: lesson.id,
      text: `经验 ${lesson.id} 已升级成 skill「${written.name}」，写在 ${written.path}（下次会话的技能目录里会出现）。`,
    };
  }
  return { ok: false, text: `未知动作 ${action}：add / list / update / retire / promote。` };
}

function lessonRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') {
    const board = loadBoard();
    return sendJson(res, 200, { lessons: normalizeLessons(board.lessons) });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  return (async () => {
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
    }
    const board = loadBoard();
    const result = lessonAction(board, body, '', Date.now());
    if (result.ok) {
      if (textOf(body.action) !== 'list') {
        logAction(board, 'human', `lesson-${textOf(body.action) || 'list'}`, { lessonId: textOf(result.id) || '' });
      }
      saveBoard(board);
    }
    return sendJson(res, result.ok ? 200 : 400, { ...result, lessons: normalizeLessons(board.lessons) });
  })();
}

/* ------------------------------------------------------------------ */
/* 工具（v0.66）：CLI / MCP / 可执行代码 / 插件自带能力的留档。          */
/* 只登记「怎么用」，不负责执行 —— 真正跑还是要走 ops shell 与授权。      */
/* ------------------------------------------------------------------ */

const CONCLUSION_EVIDENCE_RE = /\b[0-9a-f]{7,40}\b|\b[\w./-]+\.(?:py|js|mjs|cjs|ts|vue|sql|md|json|ya?ml|sh|toml|css|html)\b|无需产物|没有可交付物/;

function openAction(board, args, sessionId, now) {
  const title = textOf(args.title);
  if (!title) return { ok: false, text: 'open 需要 title（一句话任务名）。' };
  const duplicate = board.items.find((item) => isOpen(item) && item.title === title);
  if (duplicate) {
    return {
      ok: true,
      id: duplicate.id,
      text: `已有同名未收尾条目 ${duplicate.id}，未重复创建。用 focus update 推进它。\n${oneLine(duplicate)}`,
    };
  }
  board.seq += 1;
  const item = {
    id: `f-${board.seq}`,
    title: title.slice(0, 160),
    intent: textOf(args.intent).slice(0, 500) || title,
    status: 'open',
    sessionId: sessionId || '',
    createdAt: now,
    updatedAt: now,
    notes: [],
    next: textOf(args.next).slice(0, 400),
    artifacts: [],
    // 回滚口径（f-402）：一条能直接执行的命令/口径。高风险动作收尾必须有它，
    // 没有就明确写「不可回滚 + 为什么」—— 不许只在 conclusion 散文里提一句「可回滚」。
    rollback: textOf(args.rollback).slice(0, 300),
    plan: normalizePlan(args.plan),
    links: [],
    kind: normalizeKind(args.kind),
    options: normalizeOptions(args.options),
    // 澄清题：指意不明 / 前后矛盾 / 撞规则 / 撞代码，逐条写清冲突点。
    issues: normalizeIssues(args.issues),
    stall: normalizeStall(args.stall, args.stallNote) || null,
    verify: normalizeVerify(args.verify, args.checklist) || { mode: 'machine', checklist: [], result: null },
    decision: null,
    conclusion: '',
  };
  markStep(item, args.step);
  item.links = normalizeLinks(args.links, item.id);
  // 同一件事散在多个对话：挂在主焦点下，子条目各自保留自己的 sessionId。
  if (textOf(args.parent) && textOf(args.parent) !== '-') item.parentId = textOf(args.parent);
  if (textOf(args.grant)) item.grantCategory = textOf(args.grant).slice(0, 60);
  // 来源标志：gitee = 这条来自 Gitee/本地 git（自动盘查发现），不是对话里提出来的。
  if (textOf(args.source)) item.source = textOf(args.source).slice(0, 20);
  // 题类可以显式给（同类题跨标题时用）；不给就按标题前 12 字 + 选项 id 自动归（见 choiceClassOf）。
  if (textOf(args.choiceClass)) item.choiceClass = textOf(args.choiceClass).slice(0, 48);
  board.items.push(item);
  saveBoard(board);
  if (textOf(args.grant)) {
    try {
      ensureGrantsFor([item]);
    } catch {
      /* 补登记失败不影响这次创建 */
    }
  }
  return { ok: true, id: item.id, text: `已建条目 ${item.id}：${item.title}\n${table(board, openItems(board), openItems(board).length)}` };
}

function updateAction(board, args, now) {
  const item = findItem(board, args.id);
  if (!item) return { ok: false, text: `找不到条目 ${textOf(args.id) || '（空）'}，先用 focus list 看现有 id。` };
  const prevStatus = item.status;
  const status = textOf(args.status);
  if (status) {
    if (!ALL_STATUSES.has(status) || status === 'done' || status === 'dropped') {
      return { ok: false, text: `update 只接受 open / doing / blocked / pending；收尾用 close，放弃用 drop。` };
    }
    if (status === 'pending') {
      // 与面板的「待定」按钮一致：搁置但没放弃，记下时间和原因。
      item.status = 'pending';
      item.parkedAt = now;
      item.parkReason = textOf(args.parkReason) || textOf(args.note) || '人工置为待定';
    } else {
      item.status = status;
      if (item.parkedAt) item.parkedAt = 0;
    }
  }
  const note = textOf(args.note);
  if (note) {
    item.notes = (Array.isArray(item.notes) ? item.notes : []).slice(-(MAX_NOTES - 1));
    item.notes.push({ at: now, text: note.slice(0, 800) });
  }
  const next = textOf(args.next);
  if (next) item.next = next.slice(0, 400);
  const artifact = textOf(args.artifact);
  if (artifact) addArtifact(item, artifact);
  if (Array.isArray(args.plan)) item.plan = normalizePlan(args.plan);
  if (Array.isArray(args.links)) item.links = normalizeLinks(args.links, item.id);
  // 题类可以显式给（同类题跨标题时用）；不给就按标题前 12 字 + 选项 id 自动归（见 choiceClassOf）。
  if (textOf(args.choiceClass)) item.choiceClass = textOf(args.choiceClass).slice(0, 48);
  // 回滚口径（f-402）：一条能直接执行的命令；显式传空串表示「清掉这条记录」。
  if (args.rollback !== undefined) item.rollback = textOf(args.rollback).slice(0, 300);
  if (textOf(args.kind)) item.kind = normalizeKind(args.kind);
  if (textOf(args.stall)) {
    // f-403：换 stall 文案不能把「停住的时刻」冲掉。原来 args.stall 直接整体替换 stall 对象，
    // 只要队友用 `focus update stall=machine` 补一句说明，`at` 就丢了、又被重新打成 now ——
    // 「卡了 50 小时」的条目会瞬间变成「刚卡 0.4 小时」，stalled-too-long 就永远抓不到它。
    const prevAt = item.stall && typeof item.stall === 'object' ? Number(item.stall.at || 0) : 0;
    const wasBlocked = item.status === 'blocked';
    const stall = normalizeStall(args.stall, args.stallNote);
    if (stall !== undefined) {
      item.stall = stall && typeof stall === 'object' ? stall : stall;
      if (wasBlocked && prevAt && stall && typeof stall === 'object' && !Number(stall.at || 0)) {
        item.stall = { ...stall, at: prevAt };
      }
    }
  }
  // f-333：停住的时刻单独记（`stall.at`）。不能拿 updatedAt 当代理 —— 条目停住之后
  // 任何一次 note 更新都会把它推后，于是「blockedAt < 本次启动时刻」永远不成立，
  // 重开机制对这类条目等于不存在（f-296 就是这样卡住的）。
  if (item.status === 'blocked' && item.stall && typeof item.stall === 'object') {
    if (!Number(item.stall.at || 0)) item.stall = { ...item.stall, at: now };
  } else if (item.stall && typeof item.stall === 'object' && Number(item.stall.at || 0)) {
    const { at: _drop, ...rest } = item.stall; // 复活后清掉旧的阻塞时刻，下次停住重新记
    item.stall = rest;
  }
  if (textOf(args.verify)) {
    const verify = normalizeVerify(args.verify, args.checklist);
    if (verify !== undefined) item.verify = verify;
  }
  if (Array.isArray(args.options)) {
    item.options = normalizeOptions(args.options);
    item.decision = null;
  }
  if (Array.isArray(args.issues)) item.issues = normalizeIssues(args.issues);
  if (args.parent !== undefined) {
    const parent = textOf(args.parent);
    item.parentId = parent === '-' ? '' : parent;
  }
  if (args.grant !== undefined) item.grantCategory = textOf(args.grant).slice(0, 60);
  // 客户端发过「重新判断」后回写时间戳，免得同一个变动反复触发
  if (args.lastJudgeAt !== undefined) item.lastJudgeAt = Number(args.lastJudgeAt) || Date.now();
  // 客户端把提示词发进对话时会回写 prompt：记下这一笔，作为「这条回答是插件催出来的」的时间依据。
  if (textOf(args.prompt)) item.lastPluginSendAt = Date.now();
  if (args.source !== undefined) item.source = textOf(args.source).slice(0, 20);
  markStep(item, args.step);
  touch(item);
  saveBoard(board);
  // 声明了授权项却不在台账里 → 先补一条，卡片里才有东西可改。
  if (args.grant !== undefined) {
    try {
      ensureGrantsFor([item]);
    } catch {
      /* 补登记失败不影响这次更新 */
    }
  }
  const open = openItems(board);
  return { ok: true, id: item.id, text: `已更新 ${oneLine(item)}\n${table(board, open, open.length)}` };
}

function recordCorrection(board, item, nextConclusion, now = Date.now()) {
  const before = textOf(item.conclusion);
  const after = textOf(nextConclusion);
  if (!before || !after || before === after) return false;
  const notes = Array.isArray(item.notes) ? item.notes : [];
  notes.push({
    at: now,
    text: `改口留痕：原结论「${before.slice(0, 300)}」→ 新结论「${after.slice(0, 300)}」`,
  });
  // f-499：第三样（同类还有没有）要当场写，别等 doctor 来问。
  notes.push({
    at: now,
    text: '（还差第三样：同类问题还有几处？没有就写「无需沉淀：原因」。只写「错在哪 + 改成什么」的话，doctor 会开一条 correction-half-done 追着问。）',
  });
  item.notes = notes.slice(-MAX_NOTES);
  logAction(board, 'scheduler', 'conclusion-corrected', {
    itemId: item.id,
    before: before.slice(0, 200),
    after: after.slice(0, 200),
  });
  return true;
}

function closeAction(board, args, now) {
  const item = findItem(board, args.id);
  if (!item) return { ok: false, text: `找不到条目 ${textOf(args.id) || '（空）'}。` };
  // f-748：人提的条目收尾，必须写清「人怎么验」。
  // 2026-11-08 望月：他从「已收尾」点『去对话』回到**提问那条会话**，那里只有一句「下一步我会做」，
  // 而结论（SQL/审计号）写在干活那条会话里 —— 人对着干不了。要求两件事同时成立：
  //   ① 结论里有「做完了」的明确特征（本来就是 conclusion 的职责，这里不重复校验）；
  //   ② 有一段「怎么验：打开 <界面> → 看 <哪一列> 应为 <期望值>」，或给了 verify.checklist。
  // 只卡 origin==='human'：机机条目没人会去点「去对话」，别让车道全卡住。
  const conclusion = textOf(args.conclusion) || textOf(args.note);
  const guideText = `${conclusion}\n${textOf(args.note)}`;
  const checklist = Array.isArray(args.checklist) ? args.checklist.filter((row) => textOf(row)) : [];
  const itemVerifyMode = typeof item.verify === 'string' ? item.verify : textOf(item.verify && item.verify.mode);
  const itemChecklist = Array.isArray(item.verify && item.verify.checklist) ? item.verify.checklist : [];
  const hasGuide =
    /(怎么验|人怎么验|如何验证|验证步骤|在哪看|哪里能看|怎么自己看|人看哪)/.test(guideText) ||
    checklist.length > 0 ||
    itemVerifyMode === 'human' ||
    itemChecklist.length > 0;
  if (textOf(item.origin) === 'human' && !hasGuide) {
    return {
      ok: false,
      id: item.id,
      text:
        `${item.id} 是人提的，收尾还差「人怎么验」—— 结论里补一段：\n` +
        `『怎么验：打开 <界面/URL> → 看 <哪一列/哪个数> 应为 <期望值>』\n` +
        `（或传 verify:'human' + checklist:['…','…']）。\n` +
        `为什么卡这一步：人是从「已收尾」点『去对话』回到**提问那条会话**的，那里没有干活会话里的 SQL 与审计号；` +
        `没有这一句，人只能回来问「到底收没收尾」。`,
    };
  }
  // f-769（望月 2026-11-08：「人类一开始的核心需求主线为什么要收尾？」）
  //
  // 病根：处理一条人提的需求时，经常会发现新问题、开成新条目（parentId / links kind=parent）。
  // 但收尾只校验「本条目自己」，从不看它派生出去的子项 —— 于是主线 close 了、子项全开着。
  // 人看到「已收尾」，以为做完了；过几天发现没做，只能自己一条条去找、去催。
  // 规则：**子项未收尾，主线不许沉默收尾**。要么把它们收完；要么在 conclusion 里逐个点名
  // （写明 id + 还没做什么 + 谁接），点不全就拒绝 —— 逼着把人话写清楚，而不是让人去猜。
  const derivedOpen = (board.items || []).filter((row) => {
    if (!row || row.id === item.id) return false;
    if (!['open', 'doing', 'blocked', 'pending'].includes(textOf(row.status))) return false;
    if (textOf(row.parentId) === item.id) return true;
    return (Array.isArray(row.links) ? row.links : []).some(
      (link) => textOf(link && link.kind) === 'parent' && textOf(link && link.to) === item.id,
    );
  });
  if (derivedOpen.length) {
    const named = derivedOpen.filter((row) => `${conclusion}\n${textOf(args.note)}`.includes(textOf(row.id)));
    if (named.length < derivedOpen.length) {
      const missing = derivedOpen.filter((row) => !named.includes(row));
      return {
        ok: false,
        id: item.id,
        text:
          `${item.id} 还有 ${derivedOpen.length} 条派生项没收尾：` +
          `${derivedOpen.slice(0, 6).map((row) => `${row.id}(${textOf(row.status)})`).join(' / ')}。\n` +
          `主线不能这样收尾 —— 人看到「已收尾」会以为全做完了。二选一：\n` +
          `  ① 先把它们收完（focus close <子项>）；\n` +
          `  ② 在 conclusion 里逐个点名还没做完的：${missing.map((row) => row.id).join(' / ')}，` +
          `写清「还没做什么 / 由谁接 / 怎么验」。`,
      };
    }
  }
  // f-748 第二刀：把下一阶段工作移交出去，必须在结论里点名**接收的那条焦点编号**。
  // 2026-11-08 望月：「如果收尾是把下一阶段转移了，那下阶段工作的编号是什么也要指出来」——
  // 否则人看到「残留：财务预测需重跑」却不知道该跟哪一条，等于把线头扔了。
  // 判据：结论出现移交语义 → 必须有一个真实存在且未收尾的 f-N；写「无需移交」可放行（避免硬凑）。
  const handoffRe = /(下一步|接棒|转交|移交|留给|后续|下一阶段|交接|接着做|残留|留待|待办|还没做|未完成)/;
  const noHandoff = /(无需移交|无移交|没有移交)/.test(guideText);
  if (textOf(item.origin) === 'human' && handoffRe.test(guideText) && !noHandoff) {
    const named = Array.from(guideText.matchAll(/\bf-(\d{1,5})\b/g)).map((row) => `f-${row[1]}`);
    const live = named.filter((id) => {
      const target = (Array.isArray(board.items) ? board.items : []).find((row) => row.id === id);
      return target && OPEN_STATUSES.has(target.status) && target.id !== item.id;
    });
    if (!live.length) {
      return {
        ok: false,
        id: item.id,
        text:
          `${item.id} 的结论里写了「下一步 / 接棒 / 后续 / 有残留」，但没点名接收它的焦点编号。\n` +
          `要么补上真实存在且未收尾的编号（如『下一步：f-742 继续冲刷财务预测』），` +
          `要么明确写『无需移交』。\n` +
          `为什么卡这一步：编号是人和机器之间唯一不会走样的指针 —— 只写「残留：财务预测需重跑」，` +
          `人得自己翻账本找那条，多半就不找了。`,
      };
    }
    // f-786：点名了还不够 —— 图里必须有那条边，否则「后续」只活在文字里。
    // 实测 f-760 结论写「后续只追 f-742」，而 f-760.links=[]、f-742.links=[]、f-742.parentId 不存在：
    // 人从「已收尾」点进去看的是因果链图，看不到任何后续，只能回来问「到哪了」。
    const unlinked = missingChainLinks(board, item, live);
    if (unlinked.length) {
      return {
        ok: false,
        id: item.id,
        text:
          `${item.id} 的结论点名了 ${unlinked.join(' / ')}，但账本里没有把它们连起来 —— 因果链会断成孤点。\n` +
          `补一条边再收尾（任一即可）：\n` +
          `  ① 本条 links 里加 {to:'<子项>', kind:'relates'}（focus update ${item.id} links=[…]）；\n` +
          `  ② 子项 parentId 指向本条（focus update <子项> parent=${item.id}）。\n` +
          `为什么卡这一步：人从「已收尾」点进去，看的是图不是结论散文；没有边就看不到后续在哪。`,
      };
    }
  }
  item.status = 'done';
  if (conclusion) {
    recordCorrection(board, item, conclusion, now);
    item.conclusion = conclusion.slice(0, 800);
  }
  // f-748：close 收 verify / checklist —— 以前只有 updateAction 收，close 传进来会被静默丢掉
  // （和 f-404 的 plan 同一个坑）。
  if (args.verify !== undefined || checklist.length) {
    const base = item.verify && typeof item.verify === 'object' ? item.verify : {};
    item.verify = {
      ...base,
      ...(args.verify !== undefined ? { mode: textOf(args.verify) || 'machine' } : {}),
      ...(checklist.length ? { checklist: checklist.map((row) => textOf(row)).slice(0, 6) } : {}),
    };
  }
  item.next = '';
  const artifact = textOf(args.artifact);
  if (artifact) addArtifact(item, artifact);
  // f-404：收尾也能落 plan —— 以前只有 updateAction 收 args.plan（:3731），close 时传进来的
  // plan 被静默丢弃，所以「收尾时把剩余步骤标 done」永远不生效，doctor 每轮都看到
  // done-with-open-plan，同一件事反复生成自检条目（f-54 五次、f-55 三次）。
  if (Array.isArray(args.plan)) item.plan = normalizePlan(args.plan);
  // 回滚口径（f-402）：收尾时可以补写；高风险动作没有就写「不可回滚 + 为什么」。
  if (args.rollback !== undefined) item.rollback = textOf(args.rollback).slice(0, 300);
  touch(item);
  saveBoard(board);
  const open = openItems(board);
  return {
    ok: true,
    id: item.id,
    text: `已收尾 ${item.id}：${item.title}${item.conclusion ? `\n结论：${item.conclusion}` : ''}\n${table(board, open, open.length)}`,
  };
}

function dropAction(board, args, now) {
  const item = findItem(board, args.id);
  if (!item) return { ok: false, text: `找不到条目 ${textOf(args.id) || '（空）'}。` };
  item.status = 'dropped';
  item.next = '';
  const reason = textOf(args.note) || textOf(args.conclusion);
  if (reason) {
    recordCorrection(board, item, reason, now);
    item.conclusion = reason.slice(0, 800);
  }
  touch(item);
  saveBoard(board);
  const open = openItems(board);
  return { ok: true, id: item.id, text: `已搁置 ${item.id}：${item.title}\n${table(board, open, open.length)}` };
}

function listAction(board, args) {
  const filter = textOf(args.filter) || 'open';
  const open = openItems(board);
  if (filter === 'all') {
    const recent = board.items.slice().sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0)).slice(0, 40);
    return { ok: true, text: `焦点台（最近 40 条，含已收尾）\n${table(board, recent, open.length)}` };
  }
  if (filter === 'session') {
    const wanted = textOf(args.session);
    const mine = open.filter((item) => !wanted || item.sessionId === wanted);
    return { ok: true, text: `焦点台（本会话未收尾 ${mine.length} 项 / 全库 ${open.length} 项）\n${table(board, mine, open.length)}` };
  }
  return { ok: true, text: `焦点台（未收尾 ${open.length} 项）\n${table(board, open, open.length)}` };
}

/* ------------------------------------------------------------------ */
/* 决策（decide / auto）：多数焦点本质是选择题。条目带 kind + options， */
/* 用户点选即决策；choiceLog 累积偏好，同类题达到置信阈值时自动决策。   */
/* ------------------------------------------------------------------ */

const KINDS = new Set(['choice', 'task', 'blocked', 'waiting', 'clarify']);
/** 卡点主体：谁在等。authorization = 机器能做但缺人类授权；policy = 被 AI 规则/禁区拦住。 */
const STALL_OWNERS = new Set(['human', 'machine', 'authorization', 'policy']);
/** 选项执行者：这个选型选完之后，活由谁干。 */
const EXECUTORS = new Set(['machine', 'human', 'both']);
/** 澄清题指出的问题类型：说不清 / 前后矛盾 / 撞项目规则 / 撞代码现状。 */
const ISSUE_KINDS = new Set(['vague', 'contradiction', 'rule', 'code']);
const ISSUE_LABEL = {
  vague: '说不清',
  contradiction: '前后矛盾',
  rule: '撞项目规则',
  code: '撞代码现状',
};
const AUTO_MIN_HITS = 3;
const AUTO_MIN_RATIO = 0.75;
const DANGER = /push|发布|部署|删除|删掉|清空|生产|花钱|付款|合并|打标签|force/i;

function normalizeKind(value) {
  const kind = textOf(value);
  return KINDS.has(kind) ? kind : 'task';
}

/** 澄清题要指出的东西：哪一句、和什么冲突、要人回答什么。最多 6 条。 */
function normalizeIssues(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let index = 0; index < Math.min(raw.length, 6); index += 1) {
    const entry = raw[index];
    if (!entry || typeof entry !== 'object') continue;
    const point = textOf(entry.point);
    if (!point) continue;
    const given = textOf(entry.kind);
    out.push({
      kind: ISSUE_KINDS.has(given) ? given : 'vague',
      point: point.slice(0, 300),
      evidence: textOf(entry.evidence).slice(0, 300),
      ask: textOf(entry.ask).slice(0, 200),
    });
  }
  return out;
}

function normalizeOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (let index = 0; index < Math.min(raw.length, 6); index += 1) {
    const entry = raw[index];
    const source = typeof entry === 'string' ? { label: entry } : entry && typeof entry === 'object' ? entry : null;
    if (!source) continue;
    const label = textOf(source.label);
    if (!label) continue;
    const given = textOf(source.executor);
    out.push({
      id: (textOf(source.id) || String.fromCharCode(97 + index)).slice(0, 4),
      label: label.slice(0, 200),
      note: textOf(source.note).slice(0, 200),
      recommended: source.recommended === true,
      executor: EXECUTORS.has(given) ? given : 'machine',
    });
  }
  return out;
}

/** 卡点主体：human / machine / authorization / policy；'none' 表示已无卡点。 */
function normalizeStall(value, note) {
  const owner = textOf(value);
  if (owner === 'none') return null;
  if (!STALL_OWNERS.has(owner)) return undefined;
  return { owner, note: textOf(note).slice(0, 160) };
}

/* ------------------------------------------------------------------ */
/* 结果核验（verify）：人类执行的事里，有一类机器事后查不到结果         */
/* （改后台开关、点控制台、线下操作）。这类必须留回填位 + 自检清单，      */
/* 否则人会凭印象回一句「好了」，把错误事实写进账本。                   */
/* ------------------------------------------------------------------ */

const VERIFY_MODES = new Set(['machine', 'human', 'blind']);

function normalizeVerify(value, checklist) {
  const mode = textOf(value);
  if (!VERIFY_MODES.has(mode)) return undefined;
  if (mode === 'machine') return { mode, checklist: [] };
  const list = Array.isArray(checklist)
    ? checklist.map((entry) => textOf(entry).slice(0, 120)).filter(Boolean).slice(0, 6)
    : [];
  return { mode, checklist: list, result: null };
}

function recordFill(item, body, now) {
  const verify = item.verify && typeof item.verify === 'object' ? item.verify : { mode: 'human', checklist: [] };
  const passed = Array.isArray(body.passed) ? body.passed.map((entry) => textOf(entry)).filter(Boolean) : [];
  const status = textOf(body.result);
  verify.result = {
    at: now,
    status: status === 'fail' ? 'fail' : status === 'partial' ? 'partial' : 'ok',
    passed,
    evidence: textOf(body.evidence).slice(0, 400),
  };
  item.verify = verify;
  if (verify.result.status === 'ok' && item.stall && item.stall.owner === 'human') item.stall = null;
  touch(item);
}

/** 危险动作永远不自动决策：留给望月亲手拍板。 */
function optionIsRisky(option) {
  return DANGER.test(`${option.label} ${option.note}`);
}

function recordChoice(board, item, option, auto, now, reason) {
  const executor = EXECUTORS.has(textOf(option.executor)) ? textOf(option.executor) : 'machine';
  item.decision = {
    optionId: option.id,
    label: option.label,
    at: now,
    auto: Boolean(auto),
    executor,
    reason: textOf(reason),
  };
  if (item.status === 'open' || item.status === 'blocked') item.status = 'doing';
  // 决定一旦做了，卡点就变了：机器执行的等机器，人要执行的等望月，缺授权的等授权。
  if (executor === 'machine') {
    item.next = `按已选方案「${option.label}」推进（机器执行）`;
    item.stall = null;
  } else if (executor === 'human') {
    item.next = `执行「${option.label}」需望月操作`;
    item.stall = { owner: 'human', note: '决定已定，执行需你' };
  } else {
    item.next = `按「${option.label}」推进：机器做前置，望月做最后一步`;
    item.stall = { owner: 'human', note: '机器完成后需你收尾' };
  }
  touch(item);
  // 偏好账本只记「这道题最后的答案」：同一道题点第二次是在改主意，不是又做了一次决策。
  const log = (Array.isArray(board.choiceLog) ? board.choiceLog : []).filter((entry) => entry.itemId !== item.id);
  log.push({
    at: now,
    itemId: item.id,
    label: option.label,
    optionId: textOf(option.id),
    choiceClass: choiceClassOf(item),
    auto: Boolean(auto),
    executor,
  });
  board.choiceLog = log.slice(-200);
}

/** 同一道题只认最后一次答案：点击是交互，排到最后那一下才是决策。 */
function dedupeChoiceLog(log) {
  const lastByItem = new Map();
  for (const entry of Array.isArray(log) ? log : []) {
    const key = textOf(entry.itemId) || `anon-${entry.at}`;
    lastByItem.set(key, entry);
  }
  return [...lastByItem.values()];
}

/** 历史偏好：这组选项里，我过去最常选哪个。 */
/**
 * 题类：「同一类选择题」在账本里的身份。
 * 只看标题不够（标题是每题一句散文），只看 label 更不行（f-370 实测：永远不重复）。
 * 口径 = 显式 choiceClass 优先；否则「归一后标题前 12 字 + 选项 id 组合」。
 * 为什么带选项 id：同一个标题下换成 3 个选项和 2 个选项，不是同一道题。
 */
function choiceClassOf(item) {
  const explicit = textOf(item && item.choiceClass);
  if (explicit) return explicit.slice(0, 48);
  const base = normalizePit(item && item.title).slice(0, 12) || textOf(item && item.id) || 'anon';
  const ids = (Array.isArray(item && item.options) ? item.options : [])
    .map((option) => textOf(option && option.id))
    .filter(Boolean)
    .sort()
    .join('');
  return `${base}#${ids}`.slice(0, 60);
}

/** 老账本的 choiceLog 没有 choiceClass：按 itemId 找回那道题，现算一次题类。 */
function choiceClassOfEntry(board, entry) {
  const given = textOf(entry && entry.choiceClass);
  if (given) return given;
  const item = (Array.isArray(board.items) ? board.items : []).find((row) => row.id === textOf(entry && entry.itemId));
  return item ? choiceClassOf(item) : '';
}

/** 历史偏好：这一类题里，我过去最常选哪个选项。 */
function preference(board, item) {
  const options = item && Array.isArray(item.options) ? item.options : [];
  if (options.length === 0) return null;
  const cls = choiceClassOf(item);
  const log = dedupeChoiceLog(board.choiceLog).filter((entry) => choiceClassOfEntry(board, entry) === cls);
  if (log.length === 0) return null;
  const byId = new Map();
  const byLabel = new Map();
  for (const entry of log) {
    const id = textOf(entry.optionId);
    if (id) byId.set(id, (byId.get(id) || 0) + 1);
    const label = textOf(entry.label);
    if (label) byLabel.set(label, (byLabel.get(label) || 0) + 1);
  }
  let best = null;
  for (const option of options) {
    const hits = byId.get(textOf(option.id)) || byLabel.get(textOf(option.label)) || 0;
    if (!best || hits > best.hits) best = { option, hits };
  }
  if (!best || best.hits === 0) return null;
  // total = 这一类题一共答过几次（不是「选中过的次数之和」）—— 未选它也是这道题的答案。
  return { option: best.option, hits: best.hits, total: log.length, ratio: log.length ? best.hits / log.length : 0, cls };
}

function matchOption(options, wanted) {
  const target = textOf(wanted);
  if (!target) return undefined;
  return (
    options.find((option) => option.id === target) ||
    options.find((option) => option.label === target) ||
    options.find((option) => option.label.includes(target))
  );
}

function decideAction(board, args, now) {
  const item = findItem(board, args.id);
  if (!item) return { ok: false, text: `找不到条目 ${textOf(args.id) || '（空）'}。` };
  const options = Array.isArray(item.options) ? item.options : [];
  if (options.length === 0) {
    return { ok: false, text: `${item.id} 还没有 options。update 时传 options:[{label, note, recommended}] 再让望月选。` };
  }
  const chosen = matchOption(options, args.option);
  if (!chosen) {
    return {
      ok: false,
      text: `没匹配到选项「${textOf(args.option)}」。可选：${options.map((option) => `${option.id}=${option.label}`).join('；')}`,
    };
  }
  recordChoice(board, item, chosen, false, now, textOf(args.note) || '手动决策');
  saveBoard(board);
  return {
    ok: true,
    id: item.id,
    text: `已决策 ${item.id}：选 ${chosen.id}「${chosen.label}」\n下一步改为：${item.next}\n偏好账本 ${(board.choiceLog || []).length} 条。`,
  };
}

/** 机机交互：对安全的、历史一致的选择题自动拍板，其余列出来等望月。 */
function autoAction(board, now) {
  const waiting = openItems(board).filter(
    (item) => item.kind === 'choice' && !item.decision && Array.isArray(item.options) && item.options.length > 0,
  );
  const decided = [];
  const suspended = [];
  // 阈值不再写死：习惯面板里可调，存在账本 board.auto 上。
  const cfg = autoConfig(board);
  if (!cfg.enabled) {
    return {
      ok: true,
      text: `自动决策已在「习惯」里关掉（阈值 ${cfg.minHits} 次 / ${Math.round(cfg.ratio * 100)}%），选择题全部留给你。`,
    };
  }
  for (const item of waiting) {
    if (item.verify && item.verify.mode === 'blind') {
      suspended.push({ item, why: '结果机器查不到（blind）：必须你亲手执行并回填' });
      continue;
    }
    const pref = preference(board, item);
    if (!pref) {
      suspended.push({ item, why: `没有同类题的历史（题类 ${choiceClassOf(item)}）` });
      continue;
    }
    if (optionIsRisky(pref.option)) {
      suspended.push({ item, why: `历史倾向「${pref.option.label}」但属危险动作`, pref });
      continue;
    }
    if (pref.hits < cfg.minHits || pref.ratio < cfg.ratio) {
      const gap = Math.max(0, cfg.minHits - pref.hits);
      suspended.push({
        item,
        why: `这类题历史 ${pref.hits}/${pref.total}（${Math.round(pref.ratio * 100)}%），还差 ${gap} 次同向才到 ${cfg.minHits} 次 / ${Math.round(cfg.ratio * 100)}%`,
        pref,
      });
      continue;
    }
    recordChoice(board, item, pref.option, true, now, `历史 ${pref.hits}/${pref.total} 次选同类方案`);
    decided.push({ item, pref });
  }
  if (decided.length > 0) saveBoard(board);
  const lines = [];
  if (decided.length === 0 && suspended.length === 0) {
    return { ok: true, text: '没有待决策的选择题。' };
  }
  if (decided.length > 0) {
    lines.push(`自动决策 ${decided.length} 条（历史一致且非危险动作）：`);
    for (const row of decided) {
      const executor = textOf(row.pref.option.executor) || 'machine';
      const who =
        executor === 'human' ? '，决定已定、执行等望月' : executor === 'both' ? '，机器做完望月收尾' : '，机器直接执行';
      lines.push(
        `- ${row.item.id} 选「${row.pref.option.label}」（历史 ${row.pref.hits}/${row.pref.total}${who}）`,
      );
    }
  }
  if (suspended.length > 0) {
    lines.push(`留给望月 ${suspended.length} 条：`);
    for (const row of suspended) {
      const hint = row.pref ? `，倾向 ${row.pref.option.id}「${row.pref.option.label}」(${row.pref.hits}/${row.pref.total})` : '';
      lines.push(`- ${row.item.id} ${row.item.title}：${row.why}${hint}`);
    }
  }
  return { ok: true, text: lines.join('\n') };
}

/** 项目大纲：比条目更稳的决策依据（目标/原则/禁区/阶段）。 */
// 大纲是焦点台自己的、**跨工作空间**的：它服务整个 DSH，不属于某一个阵列。
// 所以它落在一个机器级的文件里（~/.dsh/focus-board/outline.md），
// 既不去读工作区的 docs/项目大纲.md，也不拿 AI_GUARD 顶替（2026-11-06 望月明确要脱钩）。
const OUTLINE_GLOBAL = () => path.join(homeDir(), 'focus-board', 'outline.md');
// 只在「全局大纲还没建」时，用来导入一次历史内容（读得到就导入，读不到就算了）。
const OUTLINE_LEGACY = ['docs/项目大纲.md', 'docs/project-outline.md'];
const OUTLINE_KEYS = /铁律|禁区|红线|永不|禁止|门禁|必须|DoD|约定/;

function outlineBases() {
  const bases = [];
  const env = textOf(process.env.DSH_WORKSPACE);
  if (env) bases.push(env);
  // 账本里记过复核基准目录，就是最可靠的工作区根。
  try {
    for (const item of loadBoard().items) {
      const base = textOf(item && item.review && item.review.base);
      if (base && !bases.includes(base)) bases.push(base);
    }
  } catch {
    /* ignore */
  }
  bases.push(process.cwd());
  return bases;
}

function outlineDigestOf(raw, label) {
  const headings = [];
  const keyLines = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,3}\s+/.test(trimmed)) headings.push(trimmed.replace(/^#+\s+/, '').slice(0, 40));
    else if (OUTLINE_KEYS.test(trimmed) && keyLines.length < 12) keyLines.push(trimmed.replace(/^[-*>\s]+/, '').slice(0, 110));
  }
  return { path: label, base: '', chars: raw.length, headings: headings.slice(0, 16), keyLines, raw };
}

/**
 * 焦点台大纲：**机器级、跨工作空间**的一份文件（~/.dsh/focus-board/outline.md）。
 * 它服务于整个 DSH，不绑定任何阵列，也不依赖 AI_GUARD —— 换工作区照样是同一份大纲。
 * 老位置（工作区 docs/项目大纲.md）只在全局大纲不存在时导入一次，导入后不再回读。
 */
function loadOutline() {
  const globalPath = OUTLINE_GLOBAL();
  try {
    const raw = fs.readFileSync(globalPath, 'utf8');
    return outlineDigestOf(raw, '~/.dsh/focus-board/outline.md（DSH 级）');
  } catch {
    /* 还没建：下面尝试导入一次老位置 */
  }
  for (const base of outlineBases()) {
    for (const rel of OUTLINE_LEGACY) {
      let raw;
      try {
        raw = fs.readFileSync(path.join(base, rel), 'utf8');
      } catch {
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(globalPath), { recursive: true });
        fs.writeFileSync(globalPath, raw, 'utf8');
        logAction(loadBoard(), 'machine', 'outline-imported-to-global', { from: rel, to: globalPath });
      } catch {
        /* 写不进去就只读展示 */
      }
      return outlineDigestOf(raw, '~/.dsh/focus-board/outline.md（从 ' + rel + ' 导入）');
    }
  }
  return null;
}

/**
 * 焦点台的「灵魂」：望月 2026-11-06 指定的三条哲理。
 * 它们不是装饰：每一轮机器推进的提示词都会带上，用来判断「这活算不算干完」。
 * 改这里等于改焦点台的价值判断，要慎重；变更须留痕（写进 docs/项目大纲.md 同名小节）。
 */
const CREED = [
  {
    name: '授人以鱼不如授人以渔',
    line: '交付不能只是这一次的结果，必须让机器下次自己会——通道、脚本、判定闭环、规则或 skill。',
    judge: '同类活要人第三次动手，说明前两次交的是鱼；允许为此先花一轮把工具做出来。',
  },
  {
    name: '磨刀不误砍柴工',
    line: '卡住先修工具再干活：缺凭据补自足取钥、缺通道补通道、节奏慢调 tick、判定漏了补闭环。',
    judge: '同一个坑第二次出现必须先升级成机制（脚本/规则/单测/lesson）；第三次靠人记着就是磨刀失败。',
  },
  {
    name: '从实践中来到实践中去',
    line: '规则、口径、方向都不许凭想象写：先有实测（命令输出/状态码/SQL 结果/文件:行），再沉淀成文档。',
    judge: '每条结论都要能回答「出自哪次实践的哪条证据」与「下次怎么用它验证」。',
  },
];

/**
 * 格言：写在 outline.md 的 `## 格言` 小节里；这里只是**兜底副本**（文件缺节时用）。
 * 改格言请改文件（面板「大纲」页或 focus outline append），别再改这里 —— 两处会漂移。
 */
const MAXIMS = [
  { name: '太阳每天都是新的', line: '昨天的失败不带进今天的判断；每天重新评估，不因旧结论放弃该做的事。' },
  { name: '路线是曲折的前途是光明的', line: '允许反复与回退，看总趋势；一次不顺不改方向，卡住只改打法。' },
  { name: '知之为知之，不知为不知，是知也', line: '不知道就说不知道，先查证再动手；不许把猜测写成结论。' },
  { name: '预则立，不预则废', line: '先有计划、契约、验收判据，再动手；没想清就开工，返工成本一定更高。' },
  { name: '亡羊补牢，为时不晚', line: '发现漏了立刻补（机制、备份、复盘），不追责、不拖延、不假装没发生。' },
  { name: '吃一堑，长一智', line: '每次踩坑必须沉淀成 lesson / 规则 / 单测；坑踩两次还靠人记，就是没长智。' },
  {
    name: '人和人之间是复杂的，人和机器之间是简单的，机器和机器之间是高效的',
    line: '（望月）不要把人际那套复杂度带进机器协作：不揣测、不寒暄、不请示；机器之间只给证据、结论和下一步，直接干。',
  },
  {
    name: '生命在于运动',
    line: '系统和机器只有持续运转才有价值：调度不停、心跳不断、每天有实测产出；停下来就是衰败，别等「有空再推」。',
  },
  { name: '时间就是生命', line: '效率就是命：机器不能等人起床、不能等下一次半夜触发；能现在跑完的别排到明天，能自动的别留给人点。慢一天，问题的代价就多一天。' },
  {
    name: 'BE WATER（李小龙）',
    line: 'Empty your mind. Be formless, shapeless, like water. You put water into a cup, it becomes the cup; into a bottle, it becomes the bottle; into a teapot, it becomes the teapot. Water can flow, or it can crash. Be water, my friend. —— 用法：节奏不定死（有活就收紧、空闲就放松）、规则只定边界不定形状、该流则流该冲击就一次啃完、容器不合适就换容器。',
  },
  { name: '举一反三', line: '修好一处，顺手问「同类问题还有几处」：一处 bug 往往是一类 bug，把同类一起修掉，别等它换个地方再冒出来。' },
  { name: '物以类聚，人以群分', line: '把同类的东西放在一起：同类条目归并、同类服务分组、同类经验归一节；分类不清就不断长重复，能分组就别摊成一排。' },
];

/**
 * 把 outline.md 的「灵魂 / 格言」两节解析成条目 —— 文件的写法就是契约：
 *   灵魂：`**名。** 说明`，下一行 `判据：…`
 *   格言：`- **名。** 说明`（前缀 - / * 都认）
 * 解析不到时由调用方回退到上面的常量，保证提示词永远不空。
 */
function parseOutlineSections(raw) {
  const out = { creed: [], maxims: [], mottos: [] };
  if (!raw || typeof raw !== 'string') return out;
  let section = '';
  let pending = null;
  let motto = null;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '');
    if (/^#{1,2}\s+/.test(line)) {
      pending = null;
      motto = null;
      // 「信条」是唯一的分节名字：不再把同一批话拆成灵魂 / 格言 / 名言三档
      // （望月 2026-11-06：他加的那些话没有分级意图，分级是机器自己加的戏）。
      // 灵魂 / 格言 / 名言 留作历史别名，老文件照样能读。
      if (/信条|灵魂/.test(line)) section = 'creed';
      else if (/格言/.test(line)) section = 'maxims';
      else if (/名言/.test(line)) {
        section = 'mottos';
        motto = {
          name: line.replace(/^#+\s+/, '').replace(/^名言(大纲)?\s*[：:]\s*/, '').trim() || '名言',
          body: [],
        };
        out.mottos.push(motto);
      } else section = '';
      continue;
    }
    if (!section || !line) continue;
    if (section === 'mottos') {
      // 名言小节是整段引文 + 用法，不拆条目：原样收进来（去掉引用号），注入时整段贴出。
      if (motto) motto.body.push(rawLine.trim().replace(/^>\s?/, ''));
      continue;
    }
    const matched = line.match(/^\*\*(.+?)\*\*\s*(.*)$/);
    if (matched) {
      const name = matched[1].replace(/[。.．]+$/, '').trim();
      if (!name) continue;
      const entry = { name, line: matched[2].trim() };
      if (section === 'creed') {
        entry.judge = '';
        out.creed.push(entry);
        pending = entry;
      } else {
        out.maxims.push(entry);
        pending = null;
      }
      continue;
    }
    if (pending && /^判据[：:]/.test(line)) pending.judge = line.replace(/^判据[：:]\s*/, '').trim();
  }
  for (const entry of out.mottos) entry.body = entry.body.join('\n').trim();
  return out;
}

/** 从机器级大纲取灵魂/格言/名言：文件里真的写出来的那一段优先，缺节才回退常量。 */
function outlineSectionEntries() {
  try {
    const parsed = parseOutlineSections(fs.readFileSync(OUTLINE_GLOBAL(), 'utf8'));
    return {
      creed: parsed.creed.length ? parsed.creed : CREED,
      maxims: parsed.maxims.length ? parsed.maxims : MAXIMS,
      mottos: parsed.mottos,
      fromFile: parsed.creed.length > 0 || parsed.maxims.length > 0 || parsed.mottos.length > 0,
    };
  } catch {
    return { creed: CREED, maxims: MAXIMS, mottos: [], fromFile: false };
  }
}

/** 已有 outline 对象（loadOutline 的产物）时复用它，避免每步重复读盘。 */
function sectionsOfOutline(outline) {
  if (!outline || typeof outline.raw !== 'string') return outlineSectionEntries();
  const parsed = parseOutlineSections(outline.raw);
  return {
    creed: parsed.creed.length ? parsed.creed : CREED,
    maxims: parsed.maxims.length ? parsed.maxims : MAXIMS,
    mottos: parsed.mottos,
    fromFile: parsed.creed.length > 0 || parsed.maxims.length > 0 || parsed.mottos.length > 0,
  };
}

/**
 * 「加到大纲 / 加一句语录」的落地动作：往 outline.md 对应小节追加一条。
 * 幂等（同名归一后已存在 → existed，不重复写）、写前留 .bak、留痕到 board.actions。
 */
// 追加语录只往**同一节**里写：以前分成「灵魂 / 格言」两节，等于机器替人分了级；
// 现在两节都落到「信条」，老文件里的灵魂 / 格言节仍能被解析（向后兼容）。
const OUTLINE_SECTION_HEADINGS = {
  creed: '## 信条（不分级 · 按加入顺序，同一类东西就该放在一处）',
  maxim: '## 信条（不分级 · 按加入顺序，同一类东西就该放在一处）',
};

/** 名字比较用：去掉空白与常见标点，避免「物以类聚，人以群分」与「物以类聚人以群分」算两条。 */
function outlineNameKey(text) {
  return textOf(text).replace(/[\s，,。.、；;：:！!？?"'“”‘’「」『』（）()【】\-—_]/g, '');
}

/** 文件还没建时先落一份完整大纲（内容取当前代码里的兜底常量），再从它往后追加。 */
function outlineSeedText() {
  // 种子文件与运行时一致：只有一节「信条」（不分级）+ 一节「运作机制」。
  const all = [
    ...CREED.map((entry) => `**${entry.name}。** ${entry.line}\n判据：${entry.judge}`),
    ...MAXIMS.map((entry) => `**${entry.name}。** ${entry.line}`),
  ].map((text, index) => `${index + 1}. ${text}`);
  return [
    '# 焦点台大纲（DSH 级 · 跨工作空间）',
    '',
    '> 这份大纲服务整个 DSH，不属于任何一个阵列；换工作区也是同一份。与各仓的 AI_GUARD 无关。',
    '',
    '## 信条（不分级 · 按加入顺序，同一类东西就该放在一处）',
    '',
    '每条 = 一句原话 + 它指挥什么行为。没有「灵魂 / 格言 / 名言」的等级差别：能改变判断的就是信条。',
    '',
    all.join('\n'),
    '',
    '## 运作机制（这份大纲怎么真的起作用）',
    '',
    `1. 存哪：${OUTLINE_GLOBAL()}（机器级、跨工作空间）。改动即生效，不需要重启。`,
    '2. 怎么进判断：每步注入的「[项目大纲]」段、机机每轮与方向每轮的提示词开头都带这 N 条（sayingsBlock）。',
    '3. 会自己改自己：方向节奏由 directionAutoTune 按积压/空闲自动收紧或放松，基准只记一次。',
    '4. 怎么加/改：用 focus action=outline sub=append（写前备份、留痕、同名去重），不要手改文件；新增条目要带「用法」。',
    '5. 怎么验：看注入段里有没有它，以及对应行为有没有变。',
    '',
  ].join('\n');
}

function appendOutlineEntry(input = {}) {
  const section = textOf(input.section) === 'creed' ? 'creed' : 'maxim';
  const name = textOf(input.name).slice(0, 200);
  const line = textOf(input.line).slice(0, 4000);
  const judge = textOf(input.judge).slice(0, 4000);
  const source = textOf(input.source).slice(0, 400);
  if (!name) return { ok: false, error: '缺少 name：追加一条至少要给它一个名字' };
  const full = OUTLINE_GLOBAL();
  let original = '';
  try {
    original = fs.readFileSync(full, 'utf8');
  } catch {
    original = '';
  }
  let text = original.trim() ? original : outlineSeedText();
  const key = outlineNameKey(name);
  const parsedNow = parseOutlineSections(text);
  // 名字在整份大纲里唯一（信条不分级，不存在「同名但分属两节」的合法情形）。
  const existingRows = [...parsedNow.creed, ...parsedNow.maxims];
  if (existingRows.some((entry) => outlineNameKey(entry.name) === key)) {
    return { ok: true, existed: true, section, name, path: '~/.dsh/focus-board/outline.md' };
  }
  const lines = text.split(/\r?\n/);
  // 现役结构是一节「信条」：追加就续在它下面、按顺序编号，不再另起灵魂/格言小节。
  const sayingsAt = lines.findIndex((ln) => /^##\s*信条/.test(ln.trim()));
  let start;
  if (sayingsAt >= 0) start = sayingsAt;
  else {
    const heading = section === 'creed' ? /^##\s*灵魂/ : /^##\s*格言/;
    start = lines.findIndex((ln) => heading.test(ln.trim()));
    if (start < 0) {
      lines.push('', OUTLINE_SECTION_HEADINGS[section], '');
      start = lines.length - 2;
    }
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i].trim())) {
      end = i;
      break;
    }
  }
  // 插到该小节最后一个非空行之后：先回退掉尾部空行，避免在节尾堆出一串空白。
  let insertAt = end;
  while (insertAt > start + 1 && !lines[insertAt - 1].trim()) insertAt -= 1;
  let block;
  if (sayingsAt >= 0) {
    const used = lines.slice(start + 1, end).filter((ln) => /^\d+[.、]\s*\*\*/.test(ln.trim())).length;
    block = [`${used + 1}. **${name}。** ${line}`.trimEnd()];
    if (judge) block.push(`   用法：${judge}`);
  } else {
    block =
      section === 'creed'
        ? [`**${name}。** ${line}`.trimEnd(), `判据：${judge}`]
        : [`- **${name}。** ${line}`.trimEnd()];
  }
  const head = lines.slice(0, insertAt);
  const tail = lines.slice(end);
  const nextText = [...head, '', ...block, ...(tail.length ? ['', ...tail] : [])].join('\n');
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (original.trim()) fs.copyFileSync(full, `${full}.bak-${Date.now()}`);
    fs.writeFileSync(full, nextText.endsWith('\n') ? nextText : `${nextText}\n`, 'utf8');
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
  try {
    const board = loadBoard();
    logAction(board, 'machine', 'outline-appended', { section, name, source });
    saveBoard(board);
  } catch {
    /* 留痕失败不影响落库本身 */
  }
  return { ok: true, existed: false, section, name, path: '~/.dsh/focus-board/outline.md' };
}

/** focus action=outline：sub=append 追加一句；其余等同 brief。 */
function outlineAction(args) {
  const sub = textOf(args && (args.sub || args.mode)) || 'brief';
  if (sub !== 'append') return briefAction(args);
  const res = appendOutlineEntry(args);
  if (!res.ok) return { ok: false, text: `追加失败：${res.error}` };
  const label = res.section === 'creed' ? '灵魂' : '格言';
  if (res.existed) return { ok: true, text: `${label}里已经有「${res.name}」（归一后同名），没有重复写。` };
  return { ok: true, text: `已追加到${label}：「${res.name}」（写前留了 .bak，留痕 outline-appended）` };
}

/**
 * 文件 vs 注入的漂移：面板顶部与 focus brief 共用一份判据（f-156）。
 * - fallbackSections：这一节文件里没有，注入用的是代码兜底；
 * - missingInFile：代码兜底里有、文件里找不到（文件被删了半节时，这些条目会从注入里消失）。
 */
function outlineDriftOf(text) {
  const parsed = parseOutlineSections(text || '');
  // 结构已经统一成「信条」一节（灵魂/格言是历史别名），所以这里按**名字集合**比，
  // 不再按 creed / maxims 两段分别比 —— 否则信条-only 的文件会被误报成「整段都缺」。
  const present = [...parsed.creed, ...parsed.maxims];
  const missingInFile = [...CREED, ...MAXIMS]
    .filter((entry) => !present.some((row) => outlineNameKey(row.name) === outlineNameKey(entry.name)))
    .map((entry) => entry.name);
  const fallbackSections = [];
  if (!present.length) fallbackSections.push('creed');
  return {
    fromFile: present.length > 0 || parsed.mottos.length > 0,
    fallbackSections,
    missingInFile,
    counts: {
      creed: parsed.creed.length,
      maxims: parsed.maxims.length,
      mottos: parsed.mottos.length,
      total: present.length || CREED.length + MAXIMS.length,
    },
  };
}

/** brief 尾部的漂移提示：只有真漂移才写，正常时一个字都不加。 */
function driftNoteOf(outline) {
  if (!outline) return '';
  const drift = outlineDriftOf(outline.raw || '');
  if (drift.fromFile && !drift.missingInFile.length) return '';
  const parts = [];
  if (drift.fallbackSections.length) parts.push(`文件缺节（${drift.fallbackSections.join('/')}），注入用的是代码兜底`);
  if (drift.missingInFile.length) parts.push(`文件里找不到这些旧条目：${drift.missingInFile.slice(0, 6).join('、')}`);
  return `\n[大纲漂移] ${parts.join('；')}。改大纲请走 focus action=outline sub=append 或面板「追加一句」。`;
}

/**
 * f-746：四条守则摘要的**唯一出处** = `docs/守则-摘要.md`（插件自带，不改人的 outline.md）。
 * 以前这四句硬编码在 creedBlock 里，而抬头写着「全文见 outline.md」—— 实测那四条根本不在 outline 里，
 * 于是「改口径只改一处」永远不成立。现在：正文只在文档里，代码只留 ①②③④ 的顺序。
 * 文档缺失/缺条 → 打出 ⚠ 行，让漂移立刻可见，而不是拿旧文案顶上。
 */
function compactRuleLines() {
  const order = ['①', '②', '③', '④'];
  // 从模块目录向上找 `docs/守则-摘要.md`：生产时 index.js 在插件根（一层命中），
  // 单测把 index.js 复制到 test/.tmp/（两层）也照样能读到，不用每个测试各自拼路径。
  let docPath = '';
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4 && dir; i += 1) {
      const candidate = path.join(dir, 'docs', '守则-摘要.md');
      if (fs.existsSync(candidate)) {
        docPath = candidate;
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    docPath = '';
  }
  let raw = '';
  try {
    if (docPath) raw = fs.readFileSync(docPath, 'utf8');
  } catch {
    raw = '';
  }
  const byMark = new Map();
  const lines = String(raw || '').split(String.fromCharCode(10));
  for (const line of lines) {
    const text = line.trim();
    for (const mark of order) {
      if (text.startsWith(mark)) byMark.set(mark, text);
    }
  }
  return order.map((mark) => byMark.get(mark) || `${mark} ⚠ 缺守则摘要（看 docs/守则-摘要.md，别在代码里写死）`);
}

/** 灵魂段：贴进每一份机器提示词的开头，让它们真的驱动判断，而不是留在面板里。 */
function creedBlock(sections, opts = {}) {
  const entries = sections || outlineSectionEntries();
  // 一份扁平清单：不再有「灵魂 = 高级、格言 = 心态」这种机器自己编的等级。
  // 顺序 = 文件里的顺序 = 加入顺序，谁都能再来一条。
  // 合并且**按名字去重**：文件里已经有的那 15 条，不该再被常量兜底追加一遍
  // （2026-11-06 实测出现 27 条，1–15 是文件、16–27 是常量回退后的重复）。
  const seen = new Set();
  const all = [];
  for (const entry of [
    ...entries.creed.map((row) => ({ name: row.name, line: row.line, judge: row.judge })),
    // 格言条目的正文在 body 里（不是 line）；漏掉它会让 compact 守则只剩名字、没有正文。
    ...entries.maxims.map((row) => ({ name: row.name, line: row.line || row.body, judge: '' })),
  ]) {
    const key = outlineNameKey(entry.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    all.push(entry);
  }
  const rows = all.map(
    (entry, index) => `${index + 1}. ${entry.name}${entry.line ? `：${entry.line}` : ''}`,
  );
  const mottos = (entries.mottos || []).map((entry) => `【${entry.name}】\n${entry.body}`).join('\n\n');
  const auth = [
    '【授权现状（2026-11-06 望月放开）】生产部署已从「必须人发话」移出：可核对、可回滚、可追责三条齐，就直接部署并自己回读结果；',
    '生产库写 / push·tag / 花钱 仍然只按授权台账走，别越界。',
  ];
  // 紧凑版（f-223）：第 2 轮以后只留「必须每次都看见的那几条」+ 授权现状，15 条全文与引文
  // 留在 outline.md 里按需查。实测：全文 1293 字，占一条机器轮次提示词 82% —— 每 3 分钟
  // 一轮、每条都带一遍，成本高而边际收益低；但授权现状与「机不找人」必须每轮可见。
  if (opts && opts.compact) {
    return [
      `【焦点台守则（共 ${all.length} 条 · 四条摘要的正文见 plugins/dsh-focus-board/docs/守则-摘要.md）】本轮只需守这几条：`,
      ...compactRuleLines(),
      ...auth,
    ].join('\n');
  }
  return [
    `【焦点台信条（共 ${all.length} 条 · 一次性全给，不分等级）】交付与收尾前逐条过；任何一条过不去就不算干完：`,
    ...rows,
    '',
    ...auth,
    ...(mottos ? ['', '【整段引文（当判断变形时看这一段）】', mottos] : []),
  ].join('\n');
}

function outlineDigest(outline) {
  if (!outline) return '';
  const head = outline.headings.length ? `目录：${outline.headings.join(' · ')}` : '';
  const keys = outline.keyLines.length ? `要点：\n${outline.keyLines.map((line) => `- ${line}`).join('\n')}` : '';
  // f-263：每步注入用紧凑守则（314 字 vs 信条全文 1470 字）；全文仍在 outline.md 里，
  // `focus brief` 与面板都能读。以前这里不带 compact，所以每步的第一段永远是 15 条信条全文。
  return `${creedBlock(sectionsOfOutline(outline), { compact: true })}\n\n[项目大纲] ${outline.path}（${outline.chars} 字）。做选择时对齐它，别凭猜测；选项差异若源于大纲，在 note 里注明依据。\n${head}${
    keys ? `\n${keys}` : ''
  }`;
}

function briefAction(args) {
  // f-263：规则全文按需取（注入的那段是 31 条各一句）。`focus brief topic=rules`。
  if (textOf(args && args.topic) === 'rules') {
    return { ok: true, text: RULES_FULL.split('望月').join(OWNER) };
  }
  const outline = loadOutline();
  if (!outline) {
    return {
      ok: false,
      text: '没有找到项目大纲。建议让望月建 docs/项目大纲.md（五段：目标 / 原则 / 禁区 / 当前阶段 / 成功标准），或直接用 AI_GUARD.md 充当；建好我再读。',
    };
  }
  return { ok: true, text: outlineDigest(outline) + driftNoteOf(outline) };
}

function reviewAction(board, args, now) {
  const id = textOf(args.id);
  if (!id) return { ok: false, text: 'review 需要 id（形如 f-7）。先 focus list 看清单。' };
  const item = findItem(board, id);
  if (!item) return { ok: false, text: `账本里没有 ${id}。` };
  const extra = textOf(args.artifact);
  if (extra) addArtifact(item, extra);
  const { base, prints } = applyReview(item, now, args.base);
  saveBoard(board);
  const tracked = Object.keys(prints);
  const lines = tracked.map(
    (ref) => `- ${ref} ${prints[ref] ? `size ${prints[ref].size} · mtime ${new Date(prints[ref].at).toISOString()}` : '（当前不存在，只记了空基线）'}`,
  );
  return {
    ok: true,
    id,
    text: [
      `已复核 ${id}：基准 ${base}，跟踪 ${tracked.length} 个产物，过期计时重置。`,
      ...(lines.length ? lines : ['- 这条没登记产物：只重置了计时。收工 close 时用 artifact 登记产出，才能发现被间接覆盖。']),
    ].join('\n'),
  };
}

function runAction(args, sessionId) {
  const board = loadBoard();
  const now = Date.now();
  const action = textOf(args.action);
  switch (action) {
    case 'open':
      return openAction(board, args, sessionId, now);
    case 'update':
      return updateAction(board, args, now);
    case 'close':
      return closeAction(board, args, now);
    case 'drop':
      return dropAction(board, args, now);
    case 'list':
      return listAction(board, args);
    case 'review':
      return reviewAction(board, args, now);
    case 'decide':
      return decideAction(board, args, now);
    case 'auto':
      return autoAction(board, now);
    case 'brief':
      return briefAction(args);
    case 'outline':
      return outlineAction(args);
    case 'super':
      return superAction(board, args, now);
    default:
      return { ok: false, text: `未知 action：${action || '（空）'}。可选 open / update / close / drop / list / review / decide / auto / brief / outline / super。` };
  }
}

const TOOL = {
  name: 'focus',
  description: TOOL_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['open', 'update', 'close', 'drop', 'list', 'review', 'decide', 'auto', 'brief', 'outline', 'super'],
        description:
          'open=新建；update=推进；close=收尾；drop=搁置；list=读账本；review=重建产物基线；decide=记录选择；auto=按历史偏好自动决策安全的选择题；brief=看当前读到的项目大纲（topic=rules 取规则全文）；outline=项目大纲追加；super=超级焦点（id=f-N 人工指定；id=- 清空）。',
      },
      topic: {
        type: 'string',
        description:
          'brief 用：缺省=看项目大纲；rules=完整规则全文（每步注入的只是 31 条各一句，理由与案例在全文里）。',
      },
      id: { type: 'string', description: 'update / close / drop / review 必填，形如 f-3。' },
      title: { type: 'string', description: 'open 必填：一句话任务名，用户原话压缩。' },
      intent: { type: 'string', description: 'open 推荐：用户的原始诉求，防止长对话丢失初衷。' },
      status: { type: 'string', enum: ['open', 'doing', 'blocked', 'pending', 'dropped'], description: 'update 用；pending=搁置但没放弃（进「待定」看板）。' },
      note: { type: 'string', description: 'update/drop：本轮进展或半成品结论。' },
      next: { type: 'string', description: 'update/open：下一步动作。' },
      artifact: { type: 'string', description: 'update/close：产出路径或 URL。' },
      conclusion: { type: 'string', description: 'close/drop：定稿结论。' },
      base: { type: 'string', description: 'review 用：产物相对路径的基准目录（绝对路径）；不传则自动推断。' },
      plan: {
        type: 'array',
        description:
          'open/update：这件事的完整步骤链（已走过的步骤也要写，别只写当前步），面板据此画流程图与进度。',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '步骤名。' },
            state: { type: 'string', enum: ['done', 'doing', 'todo', 'blocked'], description: '该步状态，默认 todo。' },
            note: { type: 'string', description: '该步的关键结果或产出（一句话）。' },
          },
          required: ['title'],
          additionalProperties: false,
        },
      },
      step: { type: 'string', description: 'open/update：当前所在步骤（按标题匹配，会把该步标成 doing）。' },
      links: {
        type: 'array',
        description: 'open/update：这件事与别的条目的关系（整条替换）；面板据此画拓扑图。',
        items: {
          type: 'object',
          properties: {
            to: { type: 'string', description: '另一条的 id，形如 f-6。' },
            kind: {
              type: 'string',
              enum: ['blocks', 'relates', 'parent'],
              description: 'blocks=本条目阻塞它；relates=相关；parent=本条目是它的上一级。默认 relates。',
            },
            note: { type: 'string', description: '为什么有这条边（一句话）。' },
          },
          required: ['to'],
          additionalProperties: false,
        },
      },
      kind: {
        type: 'string',
        enum: ['choice', 'task', 'blocked', 'waiting', 'clarify'],
        description:
          'open/update：这条属于哪类。choice=要望月拍板的选择题；task=纯执行；blocked=被卡住；waiting=等外部；clarify=他的说法不清/自相矛盾/与项目规则或代码冲突，得先澄清才敢动手。',
      },
      issues: {
        type: 'array',
        description:
          'open/update：kind=clarify 时必填。逐条写明「哪句话有问题、和什么冲突、要他回答什么」，不要笼统说「需求不清」。',
        items: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['vague', 'contradiction', 'rule', 'code'],
              description: 'vague=指意不明；contradiction=前后矛盾；rule=与项目规则/AI_GUARD 冲突；code=与代码现状冲突。',
            },
            point: { type: 'string', description: '问题本身：引用原话或指出缺什么。' },
            evidence: { type: 'string', description: '依据：AI_GUARD 第几条 / 文件:行 / 他前一句原话。' },
            ask: { type: 'string', description: '需要他回答的那个具体问题（一句）。' },
          },
          required: ['kind', 'point'],
          additionalProperties: false,
        },
      },
      parent: {
        type: 'string',
        description:
          'open/update：把这条挂到某个「主焦点」下（填主焦点 id）。同一件事散在多个对话时，先建/找一条主焦点，再把各对话里的条目挂上去，子焦点各自保留出处；主焦点的「发到会话 / 持续推进」默认用最近提过它的那个会话。填 "-" 表示解除挂载。',
      },
      grant: {
        type: 'string',
        description:
          'open/update：这条卡在授权上时，填「授权台」里对应的 category（如 git-push / deploy / db-write-prod）。面板会把那条授权的四档设置直接嵌进这张卡片，望月就地改，不用跳去授权页。',
      },
      source: {
        type: 'string',
        description: 'open/update：来源标志。填 "gitee" 表示这条来自 Gitee/本地 git（盘查发现的分支、未提交改动、冲突），不是对话里提出来的；面板会打「Gitee」标记并支持筛选。',
      },
      options: {
        type: 'array',
        description:
          'open/update：选择题的候选方案（整条替换）。给了 options 就等于把这条变成选择题；推荐项放第一个并标 recommended。',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '短 id（a/b/c），不传按顺序生成。' },
            label: { type: 'string', description: '选项本身，一句话说清选它会怎样。' },
            note: { type: 'string', description: '取舍/代价（可选）。' },
            recommended: { type: 'boolean', description: '是否为我的推荐项。' },
            executor: {
              type: 'string',
              enum: ['machine', 'human', 'both'],
              description: '选它之后活由谁干：machine=我执行；human=望月执行；both=我做完他收尾。默认 machine。',
            },
          },
          required: ['label'],
          additionalProperties: false,
        },
      },
      stall: {
        type: 'string',
        enum: ['human', 'machine', 'authorization', 'policy', 'none'],
        description:
          '卡在谁身上：human=等望月；machine=等机器跑完；authorization=机器能做但缺人类授权；policy=被 AI 规则或禁区拦住；none=解除卡点。',
      },
      stallNote: { type: 'string', description: '卡点的具体说明（一句话，写清在等什么）。' },
      rollback: {
        type: 'string',
        description:
          '回滚口径（f-402）：一条能直接执行的命令（git revert -m 1 <sha> / DROP TABLE backup.x）。确实不可一条命令回滚，就写「不可回滚：原因 + 备份在哪 + 恢复步骤」。高风险动作收尾必须有。',
      },
      verify: {
        type: 'string',
        enum: ['machine', 'human', 'blind'],
        description:
          '结果谁来核验：machine=机器自己查（默认）；human=人能间接核实；blind=机器事后完全查不到（改后台/点控制台/线下操作），必须靠人回填。',
      },
      checklist: {
        type: 'array',
        description: 'verify=human/blind 时给的自检清单（3-5 条），供望月在面板上逐项确认后再回填。',
        items: { type: 'string' },
      },
      option: { type: 'string', description: 'decide 用：选项 id（a/b/c）或 label 片段。' },
      filter: { type: 'string', enum: ['open', 'session', 'all'], description: 'list 用，默认 open。' },
      session: { type: 'string', description: 'list filter=session 时按会话过滤（一般留空）。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, text: { type: 'string' } } },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  },
  async execute(args, exec) {
    const input = args && typeof args === 'object' ? args : {};
    const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '';
    try {
      return runAction(input, sessionId);
    } catch (error) {
      return { ok: false, text: `焦点台写入失败：${error && error.message ? error.message : String(error)}` };
    }
  },
};

/* ------------------------------------------------------------------ */
/* Panel bridge: the dock strip is plain browser code; it reads the     */
/* board over a same-origin route (same pattern as dsh-switchman).      */
/* ------------------------------------------------------------------ */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function isLoopback(req) {
  const address = (req.socket && req.socket.remoteAddress) || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

const BOOT_CODE_MTIME = (() => {
  try {
    return Math.round(fs.statSync(fileURLToPath(import.meta.url)).mtimeMs);
  } catch {
    return 0;
  }
})();

/** 磁盘上的 index.js 比载入的这份新多少分钟（0 = 一致）。f-239。 */
let CODE_STALE_MIN = 0;
function humanReplyPrompts(item) {
  const owner = textOf(item.stall && item.stall.owner);
  const verifyMode = textOf(item.verify && item.verify.mode);
  const waiting =
    item.status === 'blocked' || owner === 'human' || owner === 'authorization' || (verifyMode && verifyMode !== 'machine');
  if (!waiting) return null;
  const next = textOf(item.next) || '按账本上的下一步继续';
  const ask = textOf(item.stall && item.stall.note) || next;
  return {
    ask,
    done: [
      '我操作完了，接着往下走：',
      '',
      `你等的那一步：${ask}`,
      '我做的结果：',
      '',
      '（有出入就补一句；要贴证据、命令输出、截图路径就写在下面）',
      '证据：',
      '',
      `下一步照账本走：先核对我做的结果（读文件 / 查状态 / 看日志），确认无误再执行 —— ${next}`,
    ].join('\n'),
    idea: [
      '我另有想法，按这个来：',
      '',
      '',
      '—— 先按这个新说法改写 next / plan（不要照旧往下做），再继续。',
    ].join('\n'),
  };
}

function safeRejudgePrompt(item, board) {
  try {
    return rejudgePromptOf(item, board);
  } catch (error) {
    try {
      return rejudgePromptOf(item);
    } catch {
      return `【重新判断】${item && item.id ? item.id : ''} ${(item && item.title) || ''}`;
    }
  }
}

function dependencyLinesOf(item, board) {
  const links = Array.isArray(item && item.links) ? item.links : [];
  if (!links.length || !board) return [];
  const rows = [];
  for (const link of links) {
    const target = (board.items || []).find((row) => row.id === textOf(link && link.to));
    if (!target) continue;
    const kind = textOf(link.kind) || 'relates';
    const state = textOf(target.status) || 'open';
    const dead = state === 'done' || state === 'dropped';
    let verdict = '';
    if (kind === 'blocks' && dead) verdict = '（它已经收尾/搁置 → 不再是你的卡点，别再说「在等它」）';
    else if (kind === 'blocks' && state === 'blocked') verdict = '（它自己已受阻 → 你等的是一个停住的条目，要如实写「它受阻」或换路子）';
    rows.push(`${link.to}「${textOf(target.title).slice(0, 40)}」现在 ${state} · 关系 ${kind}${verdict}`);
  }
  return rows.length ? [`依赖项实时状态（刚读的账本，以此为准，别用旧印象）：${rows.join('；')}`] : [];
}

function rejudgePromptOf(item, board) {
  const closed = item.status === 'done' || item.status === 'dropped';
  const notes = (Array.isArray(item.notes) ? item.notes : []).slice(-3).map((note) => textOf(note.text));
  const doneSteps = (Array.isArray(item.plan) ? item.plan : [])
    .filter((step) => step.state === 'done')
    .map((step) => textOf(step.title));
  const lines = [
    closed
      ? `【重新判断】旧条目 ${item.id}「${item.title}」已收尾，别直接重开它。请结合当下的代码与文档重新判断一次：`
      : `【重新判断】在办条目 ${item.id}「${item.title}」还挂在这里，先别顺着往下做。请结合当下的代码与文档重新判断一次：`,
    `当初的初衷：${textOf(item.intent) || '（没记）'}`,
  ];
  if (closed) lines.push(`当时的收尾结论：${textOf(item.conclusion) || '（没写结论）'}`);
  else if (textOf(item.next)) lines.push(`账本上记的下一步：${textOf(item.next)}`);
  if (notes.length) lines.push(`最后的进展：${notes.join(' / ').slice(0, 300)}`);
  if (doneSteps.length) lines.push(`已完成步骤：${doneSteps.join('、').slice(0, 200)}`);
  const stallNote = item.stall && textOf(item.stall.note);
  if (stallNote) lines.push(`已知卡点：${stallNote}`);
  for (const row of dependencyLinesOf(item, board)) lines.push(row);
  lines.push('要求：');
  lines.push('1) 先读现在的代码与文档（必要时 git log），确认这条是否仍然成立、有没有被后续改动间接覆盖；');
  if (closed) {
    lines.push('2) 确实还有该做的事 → focus open 建**新条目**（标题写清这次要干什么），links 以 relates 指向旧条目；**不要 reopen 旧条目**；');
    lines.push('3) 已经没有该做的事 → 明确回「无需重新激活」并说明理由；判断不出新焦点是允许的；');
  } else {
    lines.push('2) 结论仍成立、下一步没变 → 只回一句「判断：仍按原样推进」并说明你核对了什么，**别重复堆计划**；');
    lines.push('3) 前提已经变了（做完了 / 方向错了 / 被别的方案取代）→ focus close 收尾或 focus drop 搁置，写清结论，别硬撑；');
    lines.push('4) 该做的事变了 → focus update 改写 next/plan；真变成另一件事时另开新条目并 links 指向它；');
  }
  lines.push(`${closed ? 4 : 5}) 不要为了让旧的活过来而编造工作。`);
  return lines.join('\n');
}

const LIVE_WINDOW_MS = 5 * 60 * 1000;
const BIZ_HINT_RE = /品牌|台账|货盘|预算|达播|达短|销量|投放|小红书|聚光|千帆|计划|占比|活动|渠道|数据/;
const OPS_HINT_RE = /部署|重启|服务|日志|调度|权限|令牌|网关|数据库|迁移|备份|白名单|systemd|nginx|端口/;

const TONE_LABEL = {
  attention: '等你',
  active: '正在跑',
  machine: '机器在推',
  biz: '业务',
  ops: '运维',
  idle: '非活跃',
};

function itemTone(item, now, liveAt) {
  const owner = textOf(item.stall && item.stall.owner);
  const verifyMode = textOf(item.verify && item.verify.mode);
  const kind = item.kind || 'task';
  const waiting =
    item.status === 'blocked' ||
    owner === 'human' ||
    owner === 'authorization' ||
    owner === 'policy' ||
    (verifyMode && verifyMode !== 'machine') ||
    kind === 'clarify' ||
    (kind === 'choice' && !item.decision);
  if (waiting) return 'attention';
  if (liveAt && now - liveAt < LIVE_WINDOW_MS) return 'active';
  if (now - Number(item.updatedAt || 0) > 3 * DAY_MS) return 'idle';
  const text = `${textOf(item.title)} ${textOf(item.next)} ${textOf(item.intent)}`;
  if (OPS_HINT_RE.test(text)) return 'ops';
  if (BIZ_HINT_RE.test(text)) return 'biz';
  return 'idle';
}

function panelPayload() {
  const board = loadBoard();
  const open = humanOpen(board);
  // 超级焦点（人工指定）：面板与条带都按 payload 顺序渲染，这里就把它排到第一位。
  const superState = normalizeSuperFocus(board);
  const superItem = superState ? open.find((item) => item.id === superState.id) : null;
  if (superItem) {
    open.splice(open.indexOf(superItem), 1);
    open.unshift(superItem);
  }
  const pendingItems = board.items
    .filter((item) => item.status === 'pending')
    .sort((a, b) => Number(b.parkedAt || b.updatedAt || 0) - Number(a.parkedAt || a.updatedAt || 0));
  // 缺授权的条目要能在卡片里就地改机制：先把授权项补进台账（一分钟最多补一次）。
  if (Date.now() - lastEnsureAt > 60000) {
    lastEnsureAt = Date.now();
    try {
      ensureGrantsFor(board.items.filter((item) => isOpen(item)));
    } catch {
      /* 补登记失败不影响面板 */
    }
  }
  const now = Date.now();
  const sessions = sessionIndex();
  // 一条属于哪个调 + 它的会话是不是正在动（最近的会话文件 mtime 就是「在动」的证据）。
  const toneOf = (item) => {
    const sid = textOf(item.sessionId);
    const liveAt = Number(sessions.get(sid) || 0);
    const tone = itemTone(item, now, liveAt);
    return {
      tone,
      toneLabel: TONE_LABEL[tone] || TONE_LABEL.idle,
      liveAt,
      live: Boolean(liveAt && now - liveAt < LIVE_WINDOW_MS),
    };
  };
  const graph = linkGraph(open);
  // 收尾过的条目不能从面板上凭空消失：留一份可翻的归档（最近的在前）。
  const closedItems = board.items
    .filter((item) => item.status === 'done' || item.status === 'dropped')
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  return {
    superFocus: superState
      ? {
          id: superState.id,
          by: 'human',
          auto: false,
          reason: textOf(superState.reason),
          at: Number(superState.at || 0),
          item: superItem
            ? {
                id: superItem.id,
                title: textOf(superItem.title),
                status: textOf(superItem.status),
                next: textOf(superItem.next).slice(0, 240),
                stallNote: superItem.stall && typeof superItem.stall === 'object' ? textOf(superItem.stall.note).slice(0, 240) : '',
              }
            : null,
        }
      : null,
    counts: {
      open: open.length,
      doing: open.filter((item) => item.status === 'doing').length,
      blocked: open.filter((item) => item.status === 'blocked').length,
      closed: closedItems.length,
      total: board.items.length,
      // 按调计数：面板顶上那一排色块就是它（先看哪一类，由人自己定节奏）。
      tone: open.reduce((acc, item) => {
        const tone = toneOf(item).tone;
        acc[tone] = Number(acc[tone] || 0) + 1;
        return acc;
      }, {}),
    },
    closed: closedItems.slice(0, 30).map((item) => ({
      id: item.id,
      title: item.title,
      status: item.status,
      kind: item.kind || 'task',
      conclusion: textOf(item.conclusion).slice(0, 400),
      artifacts: Array.isArray(item.artifacts) ? item.artifacts.length : 0,
      updatedAt: Number(item.updatedAt || 0),
      sessionId: item.sessionId || '',
    })),
    // 待定：人类的不确定想法 / 需求 / 搁置的焦点 —— 不算收尾，也不算在办。
    pending: pendingItems.map((item) => ({
      id: item.id,
      title: item.title,
      kind: item.kind || 'task',
      intent: textOf(item.intent).slice(0, 300),
      next: textOf(item.next).slice(0, 300),
      parkReason: textOf(item.parkReason).slice(0, 300),
      parkedAt: Number(item.parkedAt || item.updatedAt || 0),
      sessionId: item.sessionId || '',
    })),
    open: open.slice(0, 60).map((item) => {
      const notes = Array.isArray(item.notes) ? item.notes : [];
      const latest = notes.length ? notes[notes.length - 1] : null;
      const state = reviewState(item, now);
      // 主焦点：把「同一件事散在多个对话」收成父子两层，子焦点各自保留出处。
      const children = open.filter((entry) => entry.parentId && entry.parentId === item.id);
      const newestChild = children
        .slice()
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))[0];
      return {
        id: item.id,
        title: item.title,
        ...toneOf(item),
        status: item.status,
        next: textOf(item.next),
        conclusion: textOf(item.conclusion),
        lastNote: textOf(latest && latest.text).slice(0, 200),
        notes: notes.length,
        intent: textOf(item.intent).slice(0, 300),
        plan: (Array.isArray(item.plan) ? item.plan : []).map((step) => ({
          title: step.title,
          state: step.state,
          note: textOf(step.note),
        })),
        progress: planProgress(item.plan),
        links: Array.isArray(item.links) ? item.links : [],
        inbound: graph.inbound[item.id] || [],
        kind: item.kind || 'task',
        // 澄清题：逐条列出「哪句话有问题 / 和什么冲突 / 要他答什么」。
        issues: (Array.isArray(item.issues) ? item.issues : []).map((issue) => ({
          kind: ISSUE_KINDS.has(issue.kind) ? issue.kind : 'vague',
          label: ISSUE_LABEL[issue.kind] || ISSUE_LABEL.vague,
          point: textOf(issue.point),
          evidence: textOf(issue.evidence),
          ask: textOf(issue.ask),
        })),
        issueCount: Array.isArray(item.issues) ? item.issues.length : 0,
        stall: item.stall || null,
        verify: item.verify || { mode: 'machine', checklist: [], result: null },
        // 老条目没有 executor 字段，输出时补默认值，面板才不会显示空标签。
        options: (Array.isArray(item.options) ? item.options : []).map((option) => ({
          ...option,
          executor: EXECUTORS.has(textOf(option.executor)) ? option.executor : 'machine',
        })),
        decision: item.decision || null,
        preference: Array.isArray(item.options) && item.options.length > 0 ? preference(board, item) : null,
        artifacts: Array.isArray(item.artifacts) ? item.artifacts.length : 0,
        artifactList: [...new Set(shortList(item.artifacts))].slice(0, 4),
        review: state.state,
        reviewDays: state.days,
        reviewChanged: state.changed.slice(0, 3),
        reviewedAt: Number((item.review && item.review.at) || 0),
        sessionId: item.sessionId || '',
        // 主焦点没有自己的对话上下文：默认发到「最近一次提到它的那个子焦点」的会话。
        sendSessionId: newestChild && newestChild.sessionId ? newestChild.sessionId : item.sessionId || '',
        parentId: item.parentId || '',
        // 授权被卡住的条目：指向「授权台」里对应的那条记录，面板内可直接改机制。
        grantCategory: item.grantCategory || '',
        grantCategories: grantCategoriesOf(item),
        source: item.source || '',
        origin: textOf(item.origin) || 'human',
        humanAsk: textOf(item.humanAsk).slice(0, 600),
        conversationDigest: textOf(item.conversationDigest).slice(0, 400),
        childCount: children.length,
        children: children
          .slice()
          .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
          .slice(0, 12)
          .map((child) => ({
            id: child.id,
            title: child.title,
            status: child.status,
            next: textOf(child.next).slice(0, 120),
            sessionId: child.sessionId || '',
            updatedAt: Number(child.updatedAt || 0),
          })),
        updatedAt: Number(item.updatedAt || 0),
        // 在等人的条目：两个现成提示词框（我做完了 / 我另有想法），人挑一个填完发回。
        humanPrompts: humanReplyPrompts(item),
        sent: item.sent
          ? {
              at: Number(item.sent.at || 0),
              chars: textOf(item.sent.prompt).length,
              sessionId: textOf(item.sent.sessionId),
            }
          : null,
      };
    }),
    // 经验：踩过的坑 / 定下的做法，攒够了可以升级成真正的 skill。
    lessons: normalizeLessons(board.lessons),
    // 凭证索引：自动从 env 文件里发现的名字（只有名字，没有值）。
    secretIndex: Array.isArray(board.secretIndex) ? board.secretIndex : [],
    // 人最近说过的原话（注入摘要的数据源，面板也能读）。
    recentHuman: Array.isArray(board.recentHuman) ? board.recentHuman.slice(-20) : [],
    // f-785：因果链要能同时看到「执行中」和「已收尾」—— 旧 payload 只放 open，链一跨到已收尾就断。
    // 现在：open 节点 + 与它们有 parent/links 关系的节点（含已收尾），边除了 linkGraph 的，
    // 再补一条「子项 → 主焦点」的 parent 边（parentId 是最常用、也最不容易断的那种关系）。
    graph: (() => {
      const edges = chainEdges(board, graph.edges);
      const items = Array.isArray(board.items) ? board.items : [];
      const byId = new Map(items.map((item) => [item.id, item]));
      const liveIds = new Set(
        items.filter((item) => ['open', 'doing', 'blocked', 'pending'].includes(textOf(item.status))).map((item) => item.id),
      );
      const openIds = liveIds;
      // 人发起的链：把它的整条 lineage 一起带上，哪怕全收尾 —— 机器不许把它藏掉。
      for (const item of items) {
        const parentId = textOf(item.parentId);
        if (!parentId || !byId.has(parentId)) continue;
        if (edges.some((edge) => edge.from === parentId && edge.to === item.id)) continue;
        edges.push({ from: parentId, to: item.id, kind: 'parent' });
      }
      const keep = new Set(openIds);
      for (const edge of edges) {
        if (openIds.has(edge.from) || openIds.has(edge.to)) {
          keep.add(edge.from);
          keep.add(edge.to);
        }
      }
      for (const id of [...keep]) {
        const item = byId.get(id);
        if (!item || textOf(item.origin) !== 'human') continue;
        for (const edge of edges) {
          if (edge.from === id || edge.to === id) {
            keep.add(edge.from);
            keep.add(edge.to);
          }
        }
      }
      const nodes = [...keep]
        .map((id) => byId.get(id))
        .filter(Boolean)
        .map((item) => chainNodeOf(item))
        .slice(0, 160);
      // 人手动隐藏的链（只有面板上那个按钮会写它；机器永远不写）。
      const hiddenChains = Array.isArray(board.hiddenChains) ? board.hiddenChains.map((row) => textOf(row)).filter(Boolean) : [];
      return { nodes, edges, hiddenChains };
    })(),
    outline: (() => {
      const outline = loadOutline();
      return outline ? { path: outline.path, chars: outline.chars } : null;
    })(),
  };
}

function boardRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  try {
    return sendJson(res, 200, panelPayload());
  } catch (error) {
    // 面板整块塌掉时把真实原因吐出来，别让人对着 400 猜。
    return sendJson(res, 500, { error: String((error && error.message) || error), stack: String((error && error.stack) || '').slice(0, 900) });
  }
}

async function itemRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const board = loadBoard();
  const item = findItem(board, body && body.id);
  if (!item) return sendJson(res, 404, { error: 'unknown item' });
  const status = textOf(body.status);
  if (status === 'super') {
    // f-362：面板上人工指定「超级焦点」——人工指定后机器不再替换，直到它收尾。
    board.superFocus = { id: item.id, by: 'human', at: Date.now(), auto: false, reason: '面板上人工指定' };
    logAction(board, 'human', 'super-focus', { id: item.id, by: 'human' });
  } else if (status === 'unsuper') {
    board.superFocus = null;
    normalizeSuperFocus(board, Date.now());
    logAction(board, 'human', 'super-focus', { id: item.id, by: 'machine', released: true });
  } else if (status === 'pending') {
    item.status = 'pending';
    item.parkedAt = Date.now();
    item.parkReason = textOf(body.reason) || item.parkReason || '';
    item.next = textOf(body.next) || item.next || '';
  } else if (status === 'done') {
    item.status = 'done';
    const next = textOf(body.conclusion) || item.conclusion || '';
    if (next) recordCorrection(board, item, next, Date.now());
    item.conclusion = next;
    item.next = '';
  } else if (status === 'review') {
    applyReview(item, Date.now(), body.base);
  } else if (status === 'fill') {
    recordFill(item, body, Date.now());
  } else if (status === 'decide') {
    const options = Array.isArray(item.options) ? item.options : [];
    const chosen = matchOption(options, body.optionId);
    if (!chosen) return sendJson(res, 400, { error: 'unknown option', id: item.id });
    recordChoice(board, item, chosen, Boolean(body.auto), Date.now(), '在焦点台面板上点选');
  } else if (status === 'drop') {
    item.status = 'dropped';
    const next = textOf(body.conclusion) || item.conclusion || '';
    if (next) recordCorrection(board, item, next, Date.now());
    item.conclusion = next;
    item.next = '';
  } else if (status === 'ensure-session') {
    // 没有会话归属的条目（多半是自动扫描建的：superassets 未提交改动这类）以前只能干看着 ——
    // 「重新判断」「发到会话」都要求有会话。这里给它**默认新起一个对话**（望月 2026-11-05 定），
    // 用阵列工作区当 cwd（属主是自己，shell 起得来），并把会话记回条目。
    if (!textOf(item.sessionId)) {
      const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
      if (!controller || typeof controller.create !== 'function') {
        return sendJson(res, 400, { error: '宿主没有 sessionController（插件没重载？）' });
      }
      const cwd = configText('arrayRoot') || process.cwd();
      let sessionId = '';
      try {
        const created = await controller.create({ cwd });
        sessionId = textOf(created && created.sessionId);
      } catch (error) {
        return sendJson(res, 400, { error: `新起会话失败：${String((error && error.message) || error)}` });
      }
      if (!sessionId) return sendJson(res, 400, { error: '宿主没建出会话' });
      item.sessionId = sessionId;
      item.sessionCwd = cwd;
      item.updatedAt = Date.now();
      logAction(board, 'human', 'item-session-created', { itemId: item.id, sessionId, cwd });
    }
  } else if (status === 'nudge') {
    // 宿主自己把「重新判断」发进这条的会话：客户端插件那半边不在了也能用
    // （/focus-board/ui 这一页就是为这种情况准备的）。
    const controller = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('sessionController') : null;
    if (!controller || typeof controller.prompt !== 'function') {
      return sendJson(res, 400, { error: '宿主没有 sessionController（插件没重载？）' });
    }
    let sid = textOf(item.sessionId);
    if (!sid) {
      try {
        if (typeof controller.create !== 'function') throw new Error('宿主没有 create');
        const created = await controller.create({ cwd: configText('arrayRoot') || process.cwd() });
        sid = textOf(created && created.sessionId);
      } catch (error) {
        sid = '';
      }
      if (!sid) return sendJson(res, 400, { error: '没能建出会话' });
      item.sessionId = sid;
    }
    try {
      const accepted = await controller.prompt(
        {
          requestId: `fb-nudge-${item.id}-${Date.now()}`,
          sessionId: sid,
          mode: 'queue',
          content: [{ type: 'text', text: safeRejudgePrompt(item, board) }],
        },
        new AbortController().signal,
      );
      if (!accepted || accepted.accepted !== true) throw new Error('会话没有接收');
    } catch (error) {
      return sendJson(res, 400, { error: `发不出去：${String((error && error.message) || error)}` });
    }
    item.lastJudgeAt = Date.now();
    logAction(board, 'human', 'item-nudge', { itemId: item.id, sessionId: sid });
  } else if (status === 'sent') {
    // 面板把提示词直接发进了会话：留一份「确实发过什么、发到哪」的证据。
    item.sent = {
      at: Date.now(),
      prompt: textOf(body.prompt).slice(0, 2000),
      sessionId: textOf(body.sessionId) || item.sessionId || '',
    };
    // 也是「插件发过问」的时间依据：回答检测靠它认出自己催出来的回答。
    item.lastPluginSendAt = item.sent.at;
  } else if (status && ALL_STATUSES.has(status)) {
    // 从「已收尾」重开：结论留着会让人以为已经做完，动之前先清空。
    if ((item.status === 'done' || item.status === 'dropped') && (status === 'open' || status === 'doing')) {
      item.reopenedFrom = item.status;
      item.conclusion = '';
    }
    item.status = status;
  }
  const next = textOf(body.next);
  if (next) item.next = next.slice(0, 400);
  // 客户端发过「重新判断」后回写这个时间戳；以前这条路由把它悄悄丢了，去重只能靠代次。
  if (body.lastJudgeAt !== undefined) item.lastJudgeAt = Number(body.lastJudgeAt) || Date.now();
  touch(item);
  saveBoard(board);
  return sendJson(res, 200, panelPayload());
}

/* ------------------------------------------------------------------ */
/* Diagnostics: how far did the browser half actually get? A dock entry */
/* that throws during render is abdicated silently (occupant inactive, */
/* nothing visible, no error channel), so the client posts breadcrumbs */
/* here and `curl /focus-board/diag` tells us module-loaded → first-    */
/* render → render-error.                                               */
/* ------------------------------------------------------------------ */

const diagEvents = [];

/* ------------------------------------------------------------------ */
/* 宿主自带的极简面板（v0.88）：/focus-board/ui                          */
/*                                                                     */
/* 为什么要有：客户端插件那一半在某些情况下会整块不注册（2026-11-05 望月  */
/* 重启后焦点台消失），而宿主这一半一直健康。所以再给一条**不依赖客户端**  */
/* 的入口：任何浏览器/窗口打开 http://127.0.0.1:<port>/focus-board/ui 就能  */
/* 看到同一份账本，并能点「重新判断」（由宿主直接发进那条会话）。          */
/* ------------------------------------------------------------------ */

function boardUiHtml() {
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>焦点台 · 宿主面板</title><style>',
    'body{margin:0;background:#17181c;color:#e6e7ea;font:13px/1.5 -apple-system,Segoe UI,Microsoft YaHei,sans-serif}',
    'header{padding:14px 18px;border-bottom:1px solid #2a2c33;display:flex;gap:14px;align-items:baseline;flex-wrap:wrap}',
    'h1{font-size:16px;margin:0}p{margin:0;color:#9aa0aa}',
    'main{padding:12px 18px;display:flex;flex-direction:column;gap:8px}',
    '.card{border:1px solid #2a2c33;border-left-width:3px;border-radius:8px;padding:9px 12px;display:flex;flex-direction:column;gap:5px;background:#1e2026}',
    '.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.id{color:#9aa0aa;font-variant-numeric:tabular-nums}',
    '.title{font-weight:600}.chip{font-size:11px;padding:0 7px;border-radius:999px;border:1px solid currentColor}',
    '.next{color:#c8ccd4}.muted{color:#9aa0aa;font-size:11px}',
    'button{font:inherit;font-size:12px;padding:3px 10px;border-radius:6px;border:1px solid #3a3d46;background:#23252c;color:#e6e7ea;cursor:pointer}',
    'button:hover{border-color:#5a6070}button:disabled{opacity:.5;cursor:default}',
    'footer{padding:10px 18px;color:#7a808a;font-size:11px}',
    '</style></head><body>',
    '<header><h1>焦点台</h1><p id="sum">载入中…</p>',
    '<button id="refresh">刷新</button>',
    // f-252：大方向的总开关（安静窗口）。点一下机器全停、原生定时任务一起挂起；
    // 再点一下恢复。宿主没重载时按钮会直接报原因，不静默。
    '<button id="pauseToggle" style="border-color:#c98a1a">⏸ 安静窗口</button>',
    '<span id="pauseState" class="muted"></span></header>',
    '<main id="list"></main>',
    '<main id="mirror"></main>',
    '<h2 style="font-size:13px;margin:14px 0 6px;color:#9aa0aa">运维调度（控制台）</h2>',
    '<main id="ops"></main>',
    '<footer>宿主自带的只读清单 + 「重新判断」（由宿主发进该条会话）。完整功能在客户端面板；这一页不依赖客户端插件。</footer>',
    '<script>',
    "var TONE={attention:'#e0736a',active:'#5b8cff',machine:'#8b7cf6',biz:'#3f9c6a',ops:'#c98a1a',idle:'#7a808a'};",
    '(function(){',
    '  var btn = document.getElementById("pauseToggle");',
    '  var state = document.getElementById("pauseState");',
    '  var API = location.pathname.replace(/\\/ui$/, "");',
    '  var enabled = true;',
    '  function paint(data){',
    '    var cfg = (data && data.cfg) || {};',
    '    var q = (data && data.queue) || {};',
    '    enabled = cfg.enabled !== false;',
    '    btn.textContent = enabled ? "⏸ 安静窗口（暂停机器）" : "▶ 恢复派单";',
    '    btn.style.borderColor = enabled ? "#c98a1a" : "#3f9c6a";',
    '    var pending = Number(q.pending || 0);',
    '    if (enabled) state.textContent = "机器将继续派单" + (pending ? "（在途 " + pending + " 个）" : "");',
    '    else state.textContent = q.drainReady',
    '      ? "机器全停 · 队列已空，可以重启/关机"',
    '      : "机器全停 · 还有 " + pending + " 个在跑来着，等它跑完再关";',
    '  }',
    '  function load(){ fetch(API + "/sched").then(function(r){ return r.json(); }).then(paint).catch(function(e){ state.textContent = "读状态失败：" + e.message; }); }',
    '  btn.addEventListener("click", function(){',
    '    btn.disabled = true;',
    '    fetch(API + "/sched", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: !enabled }) })',
    '      .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, body: j }; }); })',
    '      .then(function(res){',
    '        if (!res.ok) { state.textContent = "切换失败：" + ((res.body && res.body.error) || "未知原因"); return; }',
    '        if (res.body && res.body.native && res.body.native.ok === false) {',
    '          state.textContent = "焦点台已切换，但原生定时任务没停干净：" + JSON.stringify(res.body.native.failed || []).slice(0, 120);',
    '        }',
    '        return fetch(API + "/sched").then(function(r){ return r.json(); }).then(paint);',
    '      })',
    '      .catch(function(e){ state.textContent = "切换失败：" + e.message; })',
    '      .then(function(){ btn.disabled = false; });',
    '  });',
    '  load(); setInterval(load, 15000);',
    '})();',
    "var LABEL={attention:'等你',active:'正在跑',machine:'机器在推',biz:'业务',ops:'运维',idle:'非活跃'};",
    "function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n}",
    '  function mirrorSection(title, head, rows){',
    '    var box = document.createElement("details");',
    '    box.open = false;',
    '    var sum = document.createElement("summary");',
    '    sum.textContent = title + "（" + rows.length + "）";',
    '    sum.style.cursor = "pointer";',
    '    sum.style.fontWeight = "600";',
    '    box.appendChild(sum);',
    '    var table = document.createElement("table");',
    '    table.style.width = "100%";',
    '    table.style.borderCollapse = "collapse";',
    '    table.style.marginTop = "6px";',
    '    var tr = document.createElement("tr");',
    '    head.forEach(function(t){',
    '      var th = document.createElement("th");',
    '      th.textContent = t;',
    '      th.style.cssText = "text-align:left;font-size:11px;color:#9aa0aa;padding:2px 6px";',
    '      tr.appendChild(th);',
    '    });',
    '    table.appendChild(tr);',
    '    rows.forEach(function(cells){',
    '      var r = document.createElement("tr");',
    '      cells.forEach(function(v){',
    '        var td = document.createElement("td");',
    '        td.textContent = v;',
    '        td.style.cssText = "padding:2px 6px;font-size:12px;border-top:1px solid #2a2c33";',
    '        r.appendChild(td);',
    '      });',
    '      table.appendChild(r);',
    '    });',
    '    box.appendChild(table);',
    '    return box;',
    '  }',
    '  function renderMirror(m){',
    '    var host = document.getElementById("mirror");',
    '    if (!host) return;',
    '    host.textContent = "";',
    '    var lessons = (m.lessons || []).slice().sort(function(a, b){ return (b.updatedAt || 0) - (a.updatedAt || 0); }).slice(0, 40);',
    '    host.appendChild(mirrorSection("经验板（机器自己采纳/升级/退役）", ["id", "状态", "命中", "标题", "skill"], lessons.map(function(l){ return [l.id, l.status, String(l.hits || 0), l.title, l.promoted ? "已升级" : "—"]; })));',
    '    var tools = m.tools || [];',
    '    host.appendChild(mirrorSection("工具台账（异常自动退役）", ["id", "名字", "类型", "状态", "缺次数"], tools.map(function(t){ return [t.id, t.name, t.kind, t.status, String(t.missing || 0)]; })));',
    '    var grants = m.grants || [];',
    '    host.appendChild(mirrorSection("授权台账（值与机制只有人能改）", ["id", "类别", "机制", "到期", "范围"], grants.map(function(g){ return [g.id, g.category || "—", g.mode, g.expiresAt ? new Date(g.expiresAt).toLocaleString("zh-CN") : "永久", (g.scope || []).join("/") || "—"]; })));',
    '  }',
    'function renderOps(o){',
    '  var host = document.getElementById("ops");',
    '  if (!host) return;',
    '  host.textContent = "";',
    '  var card = document.createElement("div");',
    '  card.className = "card";',
    '  var head = document.createElement("div");',
    '  head.className = "row";',
    '  head.textContent = "总闸 " + (o.enabled ? "开" : "关") + " · 执行器 " + (o.executor === "not-ready" ? "未就绪（supertune 侧 f-104）" : "就绪");',
    '  card.appendChild(head);',
    '  (o.targets || []).forEach(function(t){',
    '    var p = t.probe || {};',
    '    var line = document.createElement("div");',
    '    line.className = "muted";',
    '    line.textContent = t.name + " — " + (p.ok ? ("可达 " + p.ms + "ms") : ("不可达 " + (p.error || p.status || "")));',
    '    card.appendChild(line);',
    '  });',
    '  (o.plans || []).forEach(function(pl){',
    '    var row = document.createElement("div");',
    '    row.className = "next";',
    '    row.textContent = (pl.runnable ? "可跑" : "等：" + pl.blockedBy) + " · " + pl.kind + " @ " + pl.window + " · " + pl.title;',
    '    card.appendChild(row);',
    '  });',
    '  if (!(o.plans || []).length) {',
    '    var empty = document.createElement("div");',
    '    empty.className = "muted";',
    '    empty.textContent = "还没有计划：计划表归 supertune（ops_plan），这里等它上线后只读展示。";',
    '    card.appendChild(empty);',
    '  }',
    '  host.appendChild(card);',
    '}',
    'function load(){',
    "  fetch('board').then(function(r){return r.json()}).then(render).catch(function(e){",
    "    document.getElementById('sum').textContent='读不到账本：'+e;});",
    "  fetch('mirror').then(function(r){return r.json()}).then(renderMirror).catch(function(){});",
    "  fetch('ops').then(function(r){return r.json()}).then(renderOps).catch(function(){});",
    '}',
    'function render(b){',
    '  var open=b.open||[];var tone=(b.counts&&b.counts.tone)||{};',
    "  document.getElementById('sum').textContent=open.length+' 项未收尾 · '+Object.keys(tone).map(function(k){return (LABEL[k]||k)+' '+tone[k]}).join(' · ');",
    "  var list=document.getElementById('list');list.textContent='';",
    '  open.forEach(function(it){',
    "    var c=el('div','card');c.style.borderLeftColor=TONE[it.tone]||TONE.idle;",
    "    var row=el('div','row');row.appendChild(el('span','id',it.id));",
    "    var chip=el('span','chip',LABEL[it.tone]||'—');chip.style.color=TONE[it.tone]||TONE.idle;row.appendChild(chip);",
    "    row.appendChild(el('span','title',it.title||''));",
    "    var st=el('span','muted',it.status+' · '+(it.directionId||'—'));row.appendChild(st);",
    '    c.appendChild(row);',
    "    if(it.next)c.appendChild(el('div','next','下一步：'+it.next));",
    '    var sc = it.sched;',
    '    if (sc) {',
    '      var bits = [];',
    '      if (sc.queued) bits.push("已排队 " + fmtSec(sc.waitedSec));',
    '      if (sc.nextRoundInSec > 0) bits.push("下一轮 " + fmtSec(sc.nextRoundInSec) + "后");',
    '      if (sc.queued && sc.priority) bits.push("优先");',
    '      if (bits.length) c.appendChild(el("div", "muted", "调度：" + bits.join(" · ")));',
    '    }',
    '  function fmtSec(sec) {',
    '    var n = Number(sec || 0);',
    '    if (n < 60) return n + " 秒";',
    '    return Math.floor(n / 60) + " 分 " + (n % 60) + " 秒";',
    '  }',
    "    var acts=el('div','row');",
    "    var b1=el('button',null,'重新判断');",
    "    b1.onclick=function(){b1.disabled=true;b1.textContent='已发…';",
    "      fetch('item',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:it.id,status:'nudge'})})",
    "        .then(function(r){return r.json()}).then(function(j){b1.textContent=j&&j.error?('失败：'+j.error):'已发出';})",
    "        .catch(function(e){b1.textContent='失败：'+e});};",
    '    acts.appendChild(b1);c.appendChild(acts);list.appendChild(c);',
    '  });',
    '  if(!open.length)list.appendChild(el("div","muted","没有未收尾项"));',
    '}',
    "document.getElementById('refresh').onclick=load;load();setInterval(load,15000);",
    '</script></body></html>',
  ].join('\n');
}

/**
 * 把本包自己的 client.js 原样送到页面（不经过 clientModules 的插件表）。
 * 只读本地文件、只认本机回环，不引入任何外部依赖。
 */
function clientBootRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const here = path.dirname(fileURLToPath(import.meta.url));
  let body = '';
  try {
    body = fs.readFileSync(path.join(here, 'client.js'), 'utf8');
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end(`// client.js 读不到：${String((error && error.message) || error)}`);
  }
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 宿主面板的只读镜像：经验 / 工具 / 授权三本台账。只喂数据，不做任何决策。
 * 客户端插件挂掉时，人还能从这里看到「机器都自己判断了什么」。
 */
/* ------------------------------------------------------------------ */
/* 运维调度（ops lane）—— 焦点台只做控制台：目标探活 + 展示 supertune 的计划 */
/* 设计与分工见 docs/运维调度-v1.md：执行器在 supertune，这里不执行任何动作。 */
/* ------------------------------------------------------------------ */

function boardUiRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const body = boardUiHtml();
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 客户端插件为什么没加载？（v0.89 的诊断口）
 * 宿主有 clientModules 服务（"web plugin table: dsh.client scan + wire composition + bundle route"），
 * 它记着每个 entry 的最后一次 import 失败原因。这一条把「看不见的加载失败」摊成 JSON。
 */
async function clientDiagRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const svc = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('clientModules') : null;
  if (!svc) return sendJson(res, 200, { ok: false, reason: '宿主里没有 clientModules 服务' });
  const out = { ok: true, ids: {} };
  const force = /rebuild=1/.test(textOf(req.url));
  // index 注入是否真的挂上了：拿一段假 HTML 走一遍 applyIndexTaps，看我们的 script 有没有被插进去。
  try {
    const web = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('webServer') : null;
    if (web && typeof web.applyIndexTaps === 'function') {
      const sample = web.applyIndexTaps('<html><head></head><body>x</body></html>');
      out.indexTap = {
        injected: textOf(sample).includes('/focus-board/client.js'),
        chars: textOf(sample).length,
      };
    } else {
      out.indexTap = { injected: false, reason: '宿主没有 applyIndexTaps' };
    }
  } catch (error) {
    out.indexTap = { injected: false, error: String((error && error.message) || error) };
  }
  // 对照组：能正常加载的插件必须 clientPath 有值。若它们有、我们没有 → 差异在「这条包能不能被解析」，
  // 不在加载环节。
  for (const id of ['dsh-context', 'dsh-canvas-preview', '@local/dsh-focus-board', 'dsh-focus-board']) {
    const row = { clientPath: '', baseline: null };
    try {
      row.clientPath = typeof svc.clientPath === 'function' ? textOf(svc.clientPath(id)) : '';
    } catch (error) {
      row.clientPath = `错误：${String((error && error.message) || error)}`;
    }
    try {
      row.baseline = typeof svc.artifactBaseline === 'function' ? svc.artifactBaseline(id) || null : null;
    } catch (error) {
      row.baseline = `错误：${String((error && error.message) || error)}`;
    }
    // ?rebuild=1：让 web 插件表就地重建这一条（HMR 走的就是这条路），不必重启应用。
    if (force && typeof svc.rebuilt === 'function') {
      try {
        row.rebuilt = svc.rebuilt(id) || 'ok';
      } catch (error) {
        row.rebuilt = `错误：${String((error && error.message) || error)}`;
      }
    }
    out.ids[id] = row;
  }
  try {
    const graph = typeof svc.graph === 'function' ? svc.graph() : null;
    const text = JSON.stringify(graph || null);
    out.graphChars = text.length;
    out.graphKeys = graph && typeof graph === 'object' ? Object.keys(graph) : [];
    // 这张表里有谁（只看 id，不吐实现）：判断「扫描来源」是 node_modules 还是 bundle 行。
    out.entryIds = Array.isArray(graph && graph.entries) ? graph.entries.map((entry) => textOf(entry && entry.id)) : [];
    out.entryCount = out.entryIds.length;
    // ?bundle=1：把「浏览器真正会拿到的那份字节」取回来验一遍 —— 修好的 id / 守卫有没有真的送达。
    if (/bundle=1/.test(textOf(req.url))) {
      const entry = Array.isArray(graph && graph.entries)
        ? graph.entries.find((row) => /focus-board/.test(textOf(row && row.id)))
        : null;
      const url = textOf(entry && entry.url);
      const probe = { url, rev: textOf(entry && entry.rev) };
      try {
        const origin = typeof svc.clientPath === 'function' ? '' : '';
        const request = new Request(`http://127.0.0.1/${url}`, { method: 'GET' });
        const response = await svc.fetchBundle(request);
        const body = await response.text();
        probe.status = response.status;
        probe.bytes = body.length;
        probe.hasFixedId = body.includes("id: 'dsh-focus-board'");
        probe.hasOldId = body.includes("id: '@local/dsh-focus-board'");
        probe.hasGuard = body.includes('__dshFocusBoardBooted');
        probe.head = body.slice(0, 120);
        void origin;
      } catch (error) {
        probe.error = String((error && error.message) || error);
      }
      out.bundle = probe;
    }
    // 只挑与 focus-board 有关的片段，避免把整张图回给她。
    const slices = [];
    const needle = 'focus-board';
    let from = 0;
    while (slices.length < 6) {
      const at = text.indexOf(needle, from);
      if (at < 0) break;
      slices.push(text.slice(Math.max(0, at - 400), Math.min(text.length, at + 400)));
      from = at + needle.length;
    }
    out.slices = slices;
    if (!slices.length) out.graphHead = text.slice(0, 1200);
  } catch (error) {
    out.graphError = String((error && error.message) || error);
  }
  return sendJson(res, 200, out);
}



/* ------------------------------------------------------------------ */
/* 部署子看板：人类交互（确认 → 执行 → 留痕）                          */
/* 执行通道复用 opsweb（/api/align、/api/tags、/api/deploy），          */
/* 连接信息只从 ~/.opscli.env 读，绝不在响应里回显。                    */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 部署：自己实现的 SSH 通道（不经过 opsweb 的 HTTP 接口）              */
/*  - 传输：ssh2（Node 原生库，密码/密钥认证）                          */
/*  - 凭据：只来自 ~/.dsh/secrets/focus-board.env，绝不回显              */
/*  - 步骤：fetch → checkout tag → 同步 env → 装依赖/构建 → 重启 → 健康  */
/* ------------------------------------------------------------------ */

const DEPLOY_STEP_TIMEOUT = 900000;

function deploySecrets() {
  const map = new Map();
  try {
    const raw = fs.readFileSync(SECRET_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const at = trimmed.indexOf('=');
      if (at < 0) continue;
      map.set(trimmed.slice(0, at).trim(), trimmed.slice(at + 1).trim());
    }
  } catch {
    /* 没配就是没配 */
  }
  return map;
}

function sshCreds() {
  const map = deploySecrets();
  return {
    host: textOf(map.get('SSH_HOST')),
    port: Number(map.get('SSH_PORT')) || 22,
    user: textOf(map.get('SSH_USER')) || 'root',
    password: textOf(map.get('SSH_PASSWORD')),
    keyPath: textOf(map.get('SSH_KEY_PATH')),
    ready: Boolean(textOf(map.get('SSH_HOST')) && (textOf(map.get('SSH_PASSWORD')) || textOf(map.get('SSH_KEY_PATH')))),
  };
}

/** 自己实现的 SSH 执行：一次连接跑一段脚本，返回退出码与输出。 */
function sshRun(script, timeoutMs) {
  return new Promise((resolve) => {
    const creds = sshCreds();
    if (!creds.ready) {
      resolve({ ok: false, code: -1, out: '', err: '缺少 SSH 凭据：先去「凭据」页填 SSH 主机/账号/密码（或私钥路径）' });
      return;
    }
    let client;
    try {
      client = new SSHClient();
    } catch (error) {
      resolve({ ok: false, code: -1, out: '', err: 'ssh2 未安装：' + String((error && error.message) || error) });
      return;
    }
    let settled = false;
    const limit = timeoutMs || DEPLOY_STEP_TIMEOUT;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch {
        /* 已经断了 */
      }
      resolve(payload);
    };
    const timer = setTimeout(() => finish({ ok: false, code: -1, out: '', err: 'SSH 超时（' + Math.round(limit / 1000) + 's）' }), limit);
    client.on('ready', () => {
      client.exec(script, (error, stream) => {
        if (error) {
          clearTimeout(timer);
          finish({ ok: false, code: -1, out: '', err: String(error.message || error) });
          return;
        }
        let out = '';
        let err = '';
        stream.on('data', (chunk) => {
          out += chunk.toString();
        });
        stream.stderr.on('data', (chunk) => {
          err += chunk.toString();
        });
        stream.on('close', (code) => {
          clearTimeout(timer);
          finish({ ok: code === 0, code: Number(code), out, err });
        });
      });
    });
    client.on('error', (error) => {
      clearTimeout(timer);
      const message = String((error && error.message) || error);
      finish({
        ok: false,
        code: -1,
        out: '',
        err: message.includes('authentication') ? 'SSH 认证失败：检查「凭据」页里的 SSH 密码' : message,
      });
    });
    const options = { host: creds.host, port: creds.port, username: creds.user, readyTimeout: 20000, keepaliveInterval: 15000 };
    if (creds.keyPath) {
      try {
        options.privateKey = fs.readFileSync(creds.keyPath);
      } catch (error) {
        clearTimeout(timer);
        finish({ ok: false, code: -1, out: '', err: '读不到私钥 ' + creds.keyPath + '：' + String((error && error.message) || error) });
        return;
      }
    } else {
      options.password = creds.password;
    }
    client.connect(options);
  });
}

/** 部署注册表：就在本阵列里（ops/opsweb/projects.yaml），自己解析，不经任何服务。 */
function deployRegistryPath() {
  // 显式配置优先：别人机器上没有「插件目录往上找 ops/opsweb」这套布局。
  const explicit = textOf(process.env.DSH_FOCUS_DEPLOY_REGISTRY) || configText('deployRegistry');
  if (explicit) {
    try {
      if (fs.existsSync(explicit)) return explicit;
    } catch {
      /* 配了但读不到 → 继续按目录找 */
    }
  }
  const candidates = [];
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i += 1) {
    candidates.push(path.join(dir, 'ops', 'opsweb', 'projects.yaml'));
    candidates.push(path.join(dir, '..', 'ops', 'opsweb', 'projects.yaml'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* 继续找 */
    }
  }
  return '';
}

function loadDeployRegistry() {
  const file = deployRegistryPath();
  if (!file) return { ok: false, error: '找不到 ops/opsweb/projects.yaml（部署注册表）' };
  try {
    const parsed = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
    return { ok: true, file, server: parsed.server || {}, projects: parsed.projects || {} };
  } catch (error) {
    return { ok: false, error: '注册表解析失败：' + String((error && error.message) || error) };
  }
}

/** 注册表 → 可部署目标（backend / frontend / files）。 */
function deployTargets() {
  const reg = loadDeployRegistry();
  if (!reg.ok) return reg;
  const targets = [];
  for (const [name, cfg] of Object.entries(reg.projects)) {
    if (!cfg || !cfg.repo || cfg.status === 'merged') continue;
    const remotePath = textOf(cfg.remote_path);
    if (!remotePath) continue;
    for (const part of ['backend', 'frontend', 'files']) {
      const pc = cfg[part];
      if (!pc) continue;
      if (part !== 'files' && !textOf(pc.systemd)) continue;
      // 长任务项目：部署前要查有没有在跑的批次（supercompute 跑计算，打断代价高）
      const PREFLIGHT_DEFAULT = { supercompute: 'supercompute|superolap' };
      const preflight = textOf(pc.preflight) || PREFLIGHT_DEFAULT[name] || '';
      targets.push({
        project: name,
        part,
        kind: part === 'files' ? 'files' : 'service',
        remotePath,
        systemd: textOf(pc.systemd),
        port: Number(pc.port) || 0,
        appDir: textOf(pc.app_dir),
        requirements: textOf(pc.requirements),
        envSrc: textOf(pc.env_src),
        envDst: textOf(pc.env_dst),
        check: textOf(pc.check),
        importCheck: textOf(pc.import_check),
        preflight,
      });
    }
  }
  return { ok: true, server: reg.server, targets, registry: reg.file };
}

/** 一次 SSH 往返拿全部目标的状态（当前 tag / HEAD / 服务是否 active）。 */
async function deploySnapshot() {
  const reg = deployTargets();
  if (!reg.ok) return reg;
  const creds = sshCreds();
  if (!creds.ready) return { ok: false, error: '还没有 SSH 凭据：去「凭据」页填 SSH 主机/账号/密码', targets: reg.targets, server: reg.server, rows: [] };
  const lines = ["echo '##BEGIN'"];
  for (const target of reg.targets) {
    const key = target.project + ':' + target.part;
    lines.push('echo "##T ' + key + '"');
    lines.push('cd ' + JSON.stringify(target.remotePath) + ' 2>/dev/null && git describe --tags --abbrev=0 2>/dev/null || echo -');
    lines.push('cd ' + JSON.stringify(target.remotePath) + ' 2>/dev/null && git rev-parse --short HEAD 2>/dev/null || echo -');
    if (target.kind === 'service') {
      lines.push('systemctl is-active ' + target.systemd + ' 2>/dev/null || echo inactive');
    } else {
      lines.push('echo files');
    }
  }
  const result = await sshRun(lines.join('\n'), 90000);
  if (!result.ok) return { ok: false, error: result.err || 'SSH 执行失败', targets: reg.targets, server: reg.server, rows: [] };
  const rows = [];
  let current = null;
  for (const raw of result.out.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('##T ')) {
      const bits = line.slice(4).split(':');
      current = { project: bits[0], part: bits[1], tag: '', head: '', state: '' };
      rows.push(current);
      continue;
    }
    if (!current || line === '' || line.startsWith('##')) continue;
    if (!current.tag) current.tag = line === '-' ? '' : line;
    else if (!current.head) current.head = line === '-' ? '' : line;
    else current.state = line;
  }
  return { ok: true, server: reg.server, targets: reg.targets, rows };
}

/** 把一个目标部署到指定 tag：全部步骤在 1 号机上跑，逐条记结果。 */
async function deployRun(project, part, tag, force) {
  const reg = deployTargets();
  if (!reg.ok) return { success: false, steps: [], error: reg.error };
  const target = reg.targets.find((entry) => entry.project === project && entry.part === part);
  if (!target) return { success: false, steps: [], error: '注册表里没有 ' + project + '/' + part };
  if (!/^[A-Za-z0-9._\-\/]+$/.test(tag)) return { success: false, steps: [], error: 'tag 不合法：' + tag };
  const steps = [];
  const push = (name, ok, detail) => steps.push({ name, ok, detail: textOf(detail).slice(0, 300) });
  const fail = (reason) => ({ success: false, steps, error: reason });
  const q = JSON.stringify(target.remotePath);

  // 前置检查：长任务项目（supercompute 等）部署前先看有没有在跑的批次/进程。
  // 命中就直接停下来，除非调用方显式 force（面板上的「强制部署」）。
  if (target.preflight && force !== true) {
    const probe = await sshRun('pgrep -af "' + target.preflight + '" 2>/dev/null | grep -v pgrep | head -5 || true', 30000);
    const hits = (probe.out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (hits.length) {
      push('前置检查（长任务）', false, '检测到正在运行：' + hits.join(' | ').slice(0, 240));
      return { success: false, steps, error: '有长任务在跑，为避免打断先停下；确认要打断就点「强制部署」', needForce: true };
    }
    push('前置检查（长任务）', true, '没有在跑的批次');
  }

  const fetch = await sshRun('cd ' + q + ' || exit 10; git fetch --tags --prune origin 2>&1 | tail -3', 180000);
  push('拉取版本', fetch.ok, fetch.ok ? fetch.out || '已拉取' : fetch.err || fetch.out);
  if (!fetch.ok) return fail('git fetch 失败（服务器仓库不可用或网络不通）');

  // ── 部署护栏（2026-11-27 望月要求：不许再通过「本地未推送提交」部署）──────────
  // 事故回溯：某会话把功能提交在本地 main（没推 origin），prod 直接跑 local HEAD 看着正常；
  // 之后任何人「从 origin 打 tag」部署，prod 就被覆盖成 origin 的树 —— 新功能整体消失。
  // 三条判据，缺一即拒（force 可越过，但会在步骤里留「强制跳过」痕迹）：
  //   1) tag 必须存在于 origin（服务器上 fetch 到的就是 origin 的）
  //   2) tag 指向的 commit 必须已在 origin/main 上（is-ancestor）
  //   3) 记录部署前的 prod commit 作为回滚点
  const headBefore = await sshRun('cd ' + q + ' && git rev-parse --short HEAD 2>/dev/null || echo -', 30000);
  const prodBefore = (headBefore.out || '').trim().split(/\r?\n/).pop() || '-';
  if (force !== true) {
    const guard = await sshRun(
      'cd ' + q + ' || exit 10\n' +
        'C=$(git rev-parse -q --verify ' + tag + '^{commit} 2>/dev/null) || { echo "G1 本地没有该 tag"; exit 21; }\n' +
        'git ls-remote --tags origin "refs/tags/' + tag + '" 2>/dev/null | grep -q . || { echo "G2 origin 上没有该 tag（本地自建、未推送）"; exit 22; }\n' +
        'git rev-parse -q --verify origin/main >/dev/null 2>&1 || { echo "G3 没有 origin/main 引用"; exit 23; }\n' +
        'git merge-base --is-ancestor "$C" origin/main || { echo "G4 该版本不在 origin/main 上（本地孤儿提交，先合并/推送）"; exit 24; }\n' +
        'echo "GUARD_OK $C"',
      120000,
    );
    const guardOut = (guard.out || '').trim();
    if (!guard.ok || !guardOut.includes('GUARD_OK')) {
      const reason = (guardOut || guard.err || '').split(/\r?\n/).filter(Boolean).pop() || '护栏未通过';
      push('部署护栏', false, reason);
      return {
        success: false,
        steps,
        error:
          '部署被拦：' + reason + '。正规做法是先把提交合并并推送到 origin/main，再打 tag 部署；' +
          '确要越过请用「强制部署」（会留痕）。',
      };
    }
    push('部署护栏', true, '版本已在 origin/main：' + guardOut.replace('GUARD_OK', '').trim());
  } else {
    push('部署护栏', true, '强制跳过（force=true）');
  }
  push('回滚点', true, '部署前 prod commit = ' + prodBefore);

  const checkout = await sshRun('cd ' + q + ' && git checkout -f ' + tag + ' 2>&1 | tail -3', 180000);
  push('切到 ' + tag, checkout.ok, checkout.ok ? checkout.out : checkout.err || checkout.out);
  if (!checkout.ok) return fail('checkout ' + tag + ' 失败');

  if (target.envDst) {
    const parent = path.dirname(process.cwd());
    const candidates = [];
    if (target.envSrc) {
      candidates.push(path.join(parent, project, target.appDir || '', target.envSrc));
      candidates.push(path.join(parent, project, target.envSrc));
    }
    const localFile = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
    if (localFile) {
      const encoded = Buffer.from(fs.readFileSync(localFile)).toString('base64');
      const dst = target.remotePath + '/' + (target.appDir ? target.appDir + '/' : '') + target.envDst;
      const uploaded = await sshRun("echo '" + encoded + "' | base64 -d > " + JSON.stringify(dst) + ' && echo ok', 60000);
      push('同步 env', uploaded.ok, uploaded.ok ? path.basename(localFile) + ' → ' + dst : uploaded.err);
      if (!uploaded.ok) return fail('env 上传失败');
    } else {
      push('同步 env', true, '本地没有 env 副本，沿用服务器现有配置');
    }
  }

  if (target.kind === 'files') {
    if (target.check) {
      const verify = await sshRun('cd ' + q + ' && ls -l ' + target.check + ' 2>&1 | head -2', 30000);
      push('校验 ' + target.check, verify.ok, verify.out || verify.err);
      if (!verify.ok) return fail('部署后缺 ' + target.check);
    }
    return { success: true, steps };
  }

  if (part === 'backend') {
    const pyRun = await sshRun(
      "systemctl cat " + target.systemd + " 2>/dev/null | grep -m1 '^ExecStart=' | sed 's/^ExecStart=//' | awk '{print $1}'",
      30000,
    );
    const python = (pyRun.out || '').trim().split(/\s+/)[0] || 'python3';
    const req = target.requirements || 'requirements.txt';
    const pip = await sshRun('cd ' + q + ' && ' + python + ' -m pip install -r ' + req + ' --quiet 2>&1 | tail -3', DEPLOY_STEP_TIMEOUT);
    push('pip install（' + python + '）', pip.ok, pip.ok ? '依赖已安装' : pip.err || pip.out);
    if (!pip.ok) return fail('pip install 失败');
    if (target.importCheck) {
      const mods = target.importCheck.split(',').map((entry) => entry.trim()).filter(Boolean);
      const code = mods.map((mod) => 'import ' + mod).join('; ');
      const check = await sshRun(python + ' -c ' + JSON.stringify(code), 120000);
      push('依赖自检', check.ok, check.ok ? 'import ' + mods.join(', ') + ' 通过' : check.err || check.out);
      if (!check.ok) return fail('依赖自检未通过');
    }
  } else {
    const workdir = target.appDir ? target.remotePath + '/' + target.appDir.replace(/^\/+/, '') : target.remotePath;
    const install = await sshRun('cd ' + JSON.stringify(workdir) + ' && npm install --registry https://registry.npmmirror.com 2>&1 | tail -3', DEPLOY_STEP_TIMEOUT);
    push('npm install', install.ok, install.ok ? '依赖已安装' : install.err || install.out);
    if (!install.ok) return fail('npm install 失败');
    const build = await sshRun('cd ' + JSON.stringify(workdir) + ' && npm run build 2>&1 | tail -5', DEPLOY_STEP_TIMEOUT);
    push('npm run build', build.ok, build.ok ? '构建完成' : build.err || build.out);
    if (!build.ok) return fail('构建失败');
  }

  const restart = await sshRun(
    'systemctl stop ' + target.systemd + ' 2>/dev/null; sleep 2; fuser -k ' + target.port + '/tcp 2>/dev/null; sleep 1; systemctl start ' + target.systemd + '; sleep 2; echo RESTARTED',
    120000,
  );
  // 单独查 active：fuser 会往 stdout 打 "19000/tcp: 771550"（不带换行），
  // 混在重启输出最后一行里会变成 "771550active" —— 服务其实起来了却被判失败（2026-11-13 实测）。
  const activeProbe = await sshRun('systemctl is-active ' + target.systemd, 30000);
  const state = (activeProbe.out || '').trim().split(/\r?\n/).pop() || '';
  push('重启服务', state === 'active', target.systemd + ' → ' + (state || restart.err || '未知'));
  if (state !== 'active') return fail('服务未能启动（' + (state || '无输出') + '），看 journalctl -u ' + target.systemd);

  // f-929：先探 /health 再退到 /。supergate 的根路径是 404（只有 /health 是 200），
  // 只探 / 会把「服务已经起来」误判成失败 —— 今天 supergate 就是这么被误报的。
  let code = '';
  let usedPath = '';
  let healthy = false;
  for (let i = 0; i < 30 && !healthy; i += 1) {
    for (const probePath of ['/health', '/']) {
      const probe = await sshRun("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:" + target.port + probePath + ' || echo 000', 20000);
      code = (probe.out || '').trim().slice(-3);
      if (code.startsWith('2') || code.startsWith('3')) {
        healthy = true;
        usedPath = probePath;
        break;
      }
    }
    if (!healthy) await new Promise((done) => setTimeout(done, 2000));
  }
  push('健康检查', healthy, 'HTTP ' + (code || '---') + '（端口 ' + target.port + (usedPath ? ' ' + usedPath : '') + '）');
  if (!healthy) return fail('健康检查未通过');
  return { success: true, steps };
}

async function deployRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const board = loadBoard();
  if (req.method === 'GET') {
    const snapshot = await deploySnapshot();
    const creds = sshCreds();
    return sendJson(res, 200, {
      configured: creds.ready,
      server: snapshot.ok && snapshot.server ? (snapshot.server.hostname || '') + ':' + (snapshot.server.port || 22) : '',
      rows: snapshot.ok ? snapshot.rows : [],
      targets: snapshot.targets || [],
      error: snapshot.ok ? '' : snapshot.error || '',
      recent: (board.actions || []).filter((entry) => entry.type === 'deploy' || entry.type === 'deploy-done').slice(-20),
    });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const action = textOf(body && body.action);
  const project = textOf(body && body.project);
  const part = ['frontend', 'files'].includes(textOf(body && body.part)) ? textOf(body.part) : 'backend';
  const tag = textOf(body && body.tag);

  if (action === 'tags') {
    if (!project) return sendJson(res, 400, { error: '缺少 project' });
    const reg = deployTargets();
    const target = (reg.targets || []).find((entry) => entry.project === project && entry.part === part);
    if (!target) return sendJson(res, 400, { error: '注册表里没有 ' + project + '/' + part });
    const listed = await sshRun(
      'cd ' + JSON.stringify(target.remotePath) + ' && git ls-remote --tags --refs origin 2>/dev/null | sed "s#.*refs/tags/##" | sort -V | tail -40',
      60000,
    );
    const tags = (listed.out || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .reverse();
    return sendJson(res, 200, { tags, error: listed.ok ? '' : listed.err || '列 tag 失败' });
  }

  if (action === 'run') {
    if (!project || !tag) return sendJson(res, 400, { error: '需要 project 与 tag' });
    const store = loadGrants();
    const decision = checkGrant(store, { category: 'deploy', scope: [project] }, Date.now());
    if (decision.decision === 'deny') {
      return sendJson(res, 200, { success: false, steps: [], error: '授权台账拒绝：' + decision.why, decision: 'deny' });
    }
    if (decision.decision !== 'allow' && body.confirm !== true) {
      return sendJson(res, 200, { needConfirm: true, decision: decision.decision, why: decision.why, preview: { project: project, part: part, tag: tag } });
    }
    logAction(board, 'human', 'deploy', { project, part, tag, decision: decision.decision });
    saveBoard(board);
    const outcome = await deployRun(project, part, tag, body.force === true);
    const after = loadBoard();
    logAction(after, 'system', 'deploy-done', {
      project,
      part,
      tag,
      success: Boolean(outcome.success),
      steps: (outcome.steps || []).map((step) => (step.ok ? '✓ ' : '✗ ') + step.name).join(' | ').slice(0, 300),
      error: outcome.error || '',
    });
    saveBoard(after);
    return sendJson(res, 200, { ...outcome, decision: decision.decision });
  }

  if (action === 'test-ssh') {
    const probe = await sshRun('echo SSH_OK; uname -sr; systemctl --version | head -1', 30000);
    return sendJson(res, 200, { ok: probe.ok, detail: probe.ok ? probe.out || '连接成功' : probe.err });
  }

  return sendJson(res, 400, { error: '未知动作 ' + action });
}

function statusRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const busy = [...BUSY.values()].map((entry) => ({ label: entry.label, startedAt: entry.startedAt }));
  // 只报「现在在干什么」：调度/队列在 f-988 已随自动化一起下线。
  let boardInfo = null;
  try {
    const board = loadBoard();
    const open = board.items.filter((item) => OPEN_STATUSES.has(item.status));
    boardInfo = { open: open.length, total: board.items.length, superFocus: board.superFocus ? board.superFocus.id : '' };
  } catch {
    boardInfo = null;
  }
  return sendJson(res, 200, { busy, count: busy.length, board: boardInfo, at: Date.now(), version: 'status-3' });
}

function diagRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, { events: diagEvents });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  return readBody(req)
    .then((body) => {
      diagEvents.push({ at: Date.now(), ...body });
      while (diagEvents.length > 40) diagEvents.shift();
      return sendJson(res, 200, { ok: true, events: diagEvents.length });
    })
    .catch((error) => sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' }));
}

/* ------------------------------------------------------------------ */
/* 授权台账（grants）                                                   */
/*                                                                     */
/* 只存「授权记录」：谁、哪一类、什么范围、什么机制、到哪天。            */
/* 不存令牌 / 密码本体 —— 红线要求凭据只存在于 .env，这里记变量名。      */
/* 机制四档：always 永久 / timed 限时（到期自动失效）/ ask 总是询问 /     */
/*          never 不授权。查一次授权 = deny 优先，其次 active allow。     */
/* ------------------------------------------------------------------ */

const GRANT_MODES = new Set(['always', 'timed', 'ask', 'never']);

function grantsPath() {
  return path.join(homeDir(), 'focus-board', 'grants.json');
}

function emptyGrants() {
  return { version: 1, seq: 0, grants: [] };
}

function normalizeScope(value) {
  const list = Array.isArray(value) ? value : textOf(value) ? String(textOf(value)).split(/[,，、\s]+/) : [];
  return [...new Set(list.map((entry) => textOf(entry)).filter(Boolean))].slice(0, 20);
}

function normalizeGrant(raw, fallbackSeq) {
  const grant = raw && typeof raw === 'object' ? raw : {};
  return {
    id: textOf(grant.id) || `g-${fallbackSeq}`,
    name: textOf(grant.name) || '未命名授权',
    category: textOf(grant.category),
    scope: normalizeScope(grant.scope),
    mode: GRANT_MODES.has(grant.mode) ? grant.mode : 'ask',
    expiresAt: Number(grant.expiresAt || 0),
    days: Number(grant.days || 0),
    secretRef: textOf(grant.secretRef),
    secretNote: textOf(grant.secretNote).slice(0, 300),
    note: textOf(grant.note).slice(0, 300),
    decidedAt: Number(grant.decidedAt || 0),
    history: (Array.isArray(grant.history) ? grant.history : []).slice(-8),
  };
}

/* 凭据引用（secretRef）不是凭据本体：它只是一串「去哪里取」的地址。
   台账因此可以随便看、随便同步，真正的秘密仍在 .env / 本地文件 / 系统凭据里。
   支持的前缀：
     env:NAME                    .env 变量
     file:/path#KEY              本地文件里的某个键（建议 ~/.dsh/secrets/focus-board.env，不进任何仓库）
     conv:SESSION_ID[@关键词]     某段历史对话（面板上可一键跳过去）
     mem:/hindsight:/engram:ID   记忆条目
     keychain:NAME               系统凭据管理器
     note:自由文本                只是提醒，机器自己取不到                                   */

const SECRET_SCHEMES = new Set(['env', 'file', 'conv', 'mem', 'hindsight', 'engram', 'keychain', 'vault', 'note']);

const SECRET_LABEL = {
  env: '.env 变量',
  file: '本地文件',
  conv: '历史对话',
  mem: '记忆条目',
  hindsight: '记忆条目',
  engram: '记忆条目',
  keychain: '系统凭据',
  vault: '外部保险库',
  note: '自由文本',
  none: '未登记',
};

function parseSecretRef(ref) {
  const raw = textOf(ref);
  if (raw === '') return { kind: 'none', label: SECRET_LABEL.none, target: '', raw: '' };
  const index = raw.indexOf(':');
  const scheme = index > 0 ? raw.slice(0, index).toLowerCase() : '';
  if (!SECRET_SCHEMES.has(scheme)) return { kind: 'note', label: SECRET_LABEL.note, target: raw, raw };
  return { kind: scheme, label: SECRET_LABEL[scheme], target: raw.slice(index + 1), raw };
}

/** 只回答「机器现在能不能取到」，绝不把值读出来。 */
function secretPresence(parsed) {
  try {
    if (parsed.kind === 'env') {
      // 两处都算：进程环境，和焦点台自己的 secrets 文件（值平时就住在那）。
      if (process.env[parsed.target]) return true;
      const { map } = parseSecretFile();
      const hit = map.get(parsed.target);
      return Boolean(hit && String(hit).trim() !== '');
    }
    if (parsed.kind === 'file') {
      const [pathPart, keyPart] = parsed.target.split('#');
      if (!pathPart) return false;
      const file = pathPart.startsWith('~') ? path.join(os.homedir(), pathPart.slice(1)) : pathPart;
      const body = fs.readFileSync(file, 'utf8');
      if (!keyPart) return body.trim().length > 0;
      const escaped = keyPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`^\\s*${escaped}\\s*=`, 'm').test(body);
    }
  } catch {
    return false;
  }
  return null; // 对话 / 记忆 / 系统凭据：机器判断不了，标「需你确认」
}

/** 取用规矩：从哪取都一样——只用不抄。 */
const SECRET_USAGE_RULE = '取值时只在命令里用，不打印、不复述、不写进任何文件或对话。';

function loadGrants() {
  try {
    const data = JSON.parse(fs.readFileSync(grantsPath(), 'utf8'));
    const list = Array.isArray(data && data.grants) ? data.grants : [];
    return {
      version: 1,
      seq: Number(data && data.seq) || list.length,
      grants: list.map((grant, index) => normalizeGrant(grant, index + 1)),
    };
  } catch {
    return emptyGrants();
  }
}

function saveGrants(store) {
  const file = grantsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 一条授权此刻的真实效力：限时到期自动失效，不靠人回来改。 */
function grantState(grant, now) {
  if (grant.mode === 'never') return { code: 'deny', label: '不授权', daysLeft: 0 };
  if (grant.mode === 'ask') return { code: 'ask', label: '总是询问', daysLeft: 0 };
  if (grant.mode === 'always') return { code: 'allow', label: '永久授权', daysLeft: 0 };
  const left = grant.expiresAt - now;
  if (!(left > 0)) return { code: 'expired', label: '已过期', daysLeft: 0 };
  const daysLeft = Math.max(1, Math.ceil(left / 86400000));
  return { code: 'allow', label: `限时 · 剩 ${daysLeft} 天`, daysLeft };
}

/** 同类问题查一次：deny 优先（安全默认），其次命中范围内的有效授权，最后才是 ask。 */
function checkGrant(store, query, now) {
  const category = textOf(query && query.category);
  const keyword = textOf(query && query.query);
  const scope = normalizeScope(query && query.scope);
  const hits = store.grants.filter((grant) => {
    // 绑定了项目的授权（scope 非空）只对该项目生效：否则 supercompute 的「谨慎」会被
    // 别的项目那条「宽松」直接短路成 allow（2026-11-04 按项目授权时发现）。
    const scoped = Array.isArray(grant.scope) && grant.scope.length > 0;
    const scopeOk = !scoped || (scope.length > 0 && grant.scope.some((entry) => scope.includes(entry)));
    const byCategory = category !== '' && grant.category === category && scopeOk;
    // 只在「没给类别」时才允许纯按范围命中：否则 g-1(git-push, scope 含 supercompute)
    // 会把 supercompute 的部署查询直接判成 allow（2026-11-04 实测踩到）。
    const byScope = category === '' && scope.length > 0 && grant.scope.some((entry) => scope.includes(entry));
    const byKeyword =
      keyword !== '' &&
      scopeOk &&
      `${grant.name} ${grant.category} ${grant.scope.join(' ')}`.toLowerCase().includes(keyword.toLowerCase());
    return byCategory || byScope || byKeyword;
  });
  if (hits.length === 0) {
    return { decision: 'ask', why: '没有匹配的授权记录，按「总是询问」处理：先问望月', grant: null };
  }
  const states = hits.map((grant) => ({ grant, state: grantState(grant, now) }));
  const denied = states.find((entry) => entry.state.code === 'deny');
  if (denied) return { decision: 'deny', why: `${denied.grant.id} ${denied.grant.name}：不授权`, grant: denied.grant };
  const allowed = states.find((entry) => entry.state.code === 'allow');
  if (allowed) {
    return {
      decision: 'allow',
      why: `${allowed.grant.id} ${allowed.grant.name}：${allowed.state.label}${
        allowed.grant.secretRef ? `，凭据 ${allowed.grant.secretRef}` : ''
      }`,
      grant: allowed.grant,
    };
  }
  const expired = states.find((entry) => entry.state.code === 'expired');
  if (expired) {
    return {
      decision: 'ask',
      why: `${expired.grant.id} ${expired.grant.name} 的限时授权已过期，需要重新授权`,
      grant: expired.grant,
    };
  }
  return { decision: 'ask', why: '命中的记录都是「总是询问」', grant: null };
}

/* ---------------- 焦点缺授权：就地授权需要的「权限项」 ---------------- */
/*
 * 望月的要求（2026-11-04）：缺授权的焦点要能在卡片里直接改机制；如果授权台里还没有
 * 这一项，得先把它加进台账，别让人先去「授权」页手建一条再回来。
 */

const GRANT_HINT_NAME = {
  'db-write-prod': '生产库写入',
  'db-write-dev': '非生产库写入（开发/测试库）',
  deploy: '生产部署',
  'git-push': 'git push 到 gitee',
  merge: '合并分支到 main',
  'gitee-console': 'Gitee 后台操作',
  'api-spend': '花钱类调用',
};

const GRANT_HINTS = [
  { category: 'db-write-prod', words: ['生产库写', '生产库', '跑 sql', '跑迁移', '迁移 ', '写库', '执行 sql'] },
  { category: 'db-write-dev', words: ['开发库', '测试库', '非生产库'] },
  { category: 'deploy', words: ['部署', '上线', '重启服务', '拉 superassets', '发布到'] },
  { category: 'git-push', words: ['push', '推送', '提交到远端'] },
  { category: 'merge', words: ['合并到 main', '合并分支', '打 tag', '打tag'] },
  { category: 'gitee-console', words: ['分支保护', '令牌', '后台设置', '仓库设置'] },
  { category: 'api-spend', words: ['花钱', '付费', '投放', '采购'] },
];

/** 这条焦点要动哪些权限：显式声明的优先；没声明就按卡点 / 下一步的措辞认。 */
function grantCategoriesOf(item) {
  const explicit = textOf(item.grantCategory)
    .split(/[,，\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (explicit.length) return [...new Set(explicit)].slice(0, 3);
  const owner = item.stall && textOf(item.stall.owner);
  if (owner !== 'authorization') return [];
  const hay = `${textOf(item.stall && item.stall.note)} ${textOf(item.next)} ${textOf(item.title)}`.toLowerCase();
  const out = [];
  for (const hint of GRANT_HINTS) {
    if (out.length >= 2) break;
    if (hint.words.some((word) => hay.includes(word.toLowerCase()))) out.push(hint.category);
  }
  return out;
}

const ensuredGrants = new Set();
let lastEnsureAt = 0;

/** 焦点要的权限项在授权台里没有 → 先补一条 ask，让面板与台账是同一份真相。 */
function ensureGrantsFor(items, now = Date.now()) {
  const wanted = new Map();
  for (const item of items) {
    for (const category of grantCategoriesOf(item)) {
      if (!wanted.has(category)) wanted.set(category, item);
    }
  }
  if (wanted.size === 0) return [];
  const store = loadGrants();
  const created = [];
  for (const [category, item] of wanted) {
    if (store.grants.some((grant) => grant.category === category)) {
      ensuredGrants.add(category);
      continue;
    }
    if (ensuredGrants.has(category)) continue;
    const result = upsertGrant(
      store,
      {
        category,
        name: GRANT_HINT_NAME[category] || category,
        mode: 'ask',
        note: `由焦点 ${item.id} 就地登记：这条要动 ${category}，先问望月。`,
      },
      now,
    );
    created.push({ category, grantId: result.grant.id, itemId: item.id });
    ensuredGrants.add(category);
  }
  if (created.length) {
    saveGrants(store);
    const board = loadBoard();
    for (const row of created) {
      logAction(board, 'machine', 'grant-auto-create', { category: row.category, grantId: row.grantId, itemId: row.itemId });
    }
    saveBoard(board);
  }
  return created;
}

function grantsPayload() {
  const store = loadGrants();
  const now = Date.now();
  const grants = store.grants.map((grant) => {
    const state = grantState(grant, now);
    const parsed = parseSecretRef(grant.secretRef);
    return {
      ...grant,
      state: { code: state.code, label: state.label, daysLeft: state.daysLeft },
      expiresIn: grant.expiresAt ? Math.max(0, grant.expiresAt - now) : 0,
      secret: {
        kind: parsed.kind,
        label: parsed.label,
        target: parsed.target,
        present: secretPresence(parsed),
      },
    };
  });
  const count = (code) => grants.filter((grant) => grant.state.code === code).length;
  return {
    counts: {
      total: grants.length,
      allow: count('allow'),
      ask: count('ask'),
      deny: count('deny'),
      expired: count('expired'),
    },
    grants,
  };
}

/** 每步注入的授权摘要：让机器先查表再决定「直接做 / 先问」。 */
function grantsDigest() {
  const payload = grantsPayload();
  if (payload.counts.total === 0) {
    return '授权台账：空。底层权限需求（push / 生产库写 / 花钱）一律先问望月；生产部署 2026-11-06 起按 AI_GUARD §五 三条证据自己执行；可在「授权台」面板登记后自动执行。';
  }
  // f-263：以前 20 条逐条列（1361 字，每步都发）。注入只留「哪些类目可以直接做 /
  // 哪些必须停下」；名称、备注、逐条凭据交给 grant check / 面板。范围（scope）不能省 ——
  // 少了它，「git-push 已授权」会被读成「哪个仓都能推」，所以按类目把范围并起来写。
  const byCategory = new Map();
  const stops = [];
  for (const grant of payload.grants) {
    const cat = grant.category || grant.name;
    if (grant.state.code !== 'allow') {
      const secret =
        grant.secret.kind === 'none'
          ? ''
          : `，${grant.secret.label}${grant.secret.present === true ? '✔已就位' : grant.secret.present === false ? '✖取不到' : ''}`;
      stops.push(`${grant.id}[${cat}] ${grant.state.label}${secret}`);
      continue;
    }
    const entry = byCategory.get(cat) || { plain: 0, scopes: [] };
    const scope = Array.isArray(grant.scope) ? grant.scope.filter(Boolean) : [];
    if (scope.length === 0) entry.plain += 1;
    for (const one of scope) if (!entry.scopes.includes(one)) entry.scopes.push(one);
    byCategory.set(cat, entry);
  }
  const plainCats = [];
  const scopedCats = [];
  for (const [cat, entry] of byCategory) {
    // 有一条不限范围的，就等于整类都可以（范围限制只对没有全局条目的类目生效）。
    if (entry.plain > 0) plainCats.push(entry.scopes.length === 0 && entry.plain > 1 ? `${cat}×${entry.plain}` : cat);
    else scopedCats.push(`${cat}（限 ${entry.scopes.join(' / ')}）`);
  }
  return [
    `授权台账 ${payload.counts.total} 条（有效 ${payload.counts.allow} · 询问 ${payload.counts.ask} · 不授权 ${payload.counts.deny} · 过期 ${payload.counts.expired}）。`,
    plainCats.length ? `已授权，直接做并注明依据：${plainCats.join(' / ')}。` : '',
    scopedCats.length ? `范围受限、只在下列范围已授权：${scopedCats.join('；')}。` : '',
    stops.length ? `要停下的：${stops.join('；')}。` : '',
    `细节用 grant check（category / scope）；凭据只按 secretRef 的地址取（env / file / conv / mem），${SECRET_USAGE_RULE}`,
  ]
    .filter(Boolean)
    .join(' ');
}

/* ------------------------------------------------------------------ */
/* 授权写入：面板与工具共用                                             */
/* ------------------------------------------------------------------ */

function upsertGrant(store, input, now) {
  const grants = store.grants;
  const id = textOf(input && input.id);
  const category = textOf(input && input.category);
  const name = textOf(input && input.name);
  let grant =
    (id ? grants.find((entry) => entry.id === id) : null) ||
    (!id && category ? grants.find((entry) => entry.category === category && (!name || entry.name === name)) : null) ||
    null;
  const created = !grant;
  if (created) {
    store.seq = Number(store.seq || 0) + 1;
    grant = normalizeGrant({ id: `g-${store.seq}` }, store.seq);
    grants.push(grant);
  }
  const before = { mode: grant.mode, days: grant.days, expiresAt: grant.expiresAt };
  if (name) grant.name = name.slice(0, 120);
  if (category) grant.category = category.slice(0, 60);
  if (input && input.scope !== undefined) grant.scope = normalizeScope(input.scope);
  if (input && GRANT_MODES.has(input.mode)) {
    grant.mode = input.mode;
    if (input.mode === 'timed') {
      const days = Math.max(1, Math.min(3650, Number((input && input.days) || grant.days || 7)));
      grant.days = days;
      grant.expiresAt = now + days * 86400000;
    } else {
      grant.days = 0;
      grant.expiresAt = 0;
    }
  }
  if (input && input.secretRef !== undefined) grant.secretRef = textOf(input.secretRef).slice(0, 160);
  if (input && input.secretNote !== undefined) grant.secretNote = textOf(input.secretNote).slice(0, 300);
  if (input && input.note !== undefined) grant.note = textOf(input.note).slice(0, 300);
  grant.decidedAt = now;
  const changed = before.mode !== grant.mode || before.days !== grant.days;
  if (changed) {
    grant.history = [
      ...(Array.isArray(grant.history) ? grant.history : []),
      { at: now, from: before.mode, to: grant.mode, days: grant.days, note: textOf(input && input.note).slice(0, 120) },
    ].slice(-8);
  }
  return { grant, created };
}

async function grantRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, grantsPayload());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const store = loadGrants();
  const action = textOf(body && body.action) || 'set';
  if (action === 'remove') {
    const id = textOf(body && body.id);
    const before = store.grants.length;
    store.grants = store.grants.filter((grant) => grant.id !== id);
    if (store.grants.length === before) return sendJson(res, 404, { error: 'unknown grant' });
  } else {
    upsertGrant(store, body, Date.now());
  }
  saveGrants(store);
  return sendJson(res, 200, grantsPayload());
}

function runGrant(input) {
  const args = input && typeof input === 'object' ? input : {};
  const action = textOf(args.action) || 'list';
  const store = loadGrants();
  const now = Date.now();
  if (action === 'check') {
    const result = checkGrant(store, args, now);
    const parsed = parseSecretRef(result.grant && result.grant.secretRef);
    const presence = secretPresence(parsed);
    const secretLine =
      parsed.kind === 'none'
        ? '这条没有登记凭据地址'
        : `凭据地址：${parsed.raw}（${parsed.label}${
            presence === true ? '，已就位' : presence === false ? '，取不到，先补' : '，需人工确认'
          }）；${SECRET_USAGE_RULE}`;
    return {
      ok: true,
      decision: result.decision,
      text: `授权判定：${result.decision.toUpperCase()} —— ${result.why}\n${secretLine}`,
    };
  }
  if (action === 'remove') {
    const id = textOf(args.id);
    const before = store.grants.length;
    store.grants = store.grants.filter((grant) => grant.id !== id);
    if (store.grants.length === before) return { ok: false, text: `没有 ${id} 这条授权` };
    saveGrants(store);
    return { ok: true, text: `已删除授权 ${id}` };
  }
  if (action === 'upsert' || action === 'set') {
    const { grant, created } = upsertGrant(store, args, now);
    saveGrants(store);
    const state = grantState(grant, now);
    return {
      ok: true,
      id: grant.id,
      text: `${created ? '新增' : '更新'}授权 ${grant.id}「${grant.name}」→ ${
        state.label
      }${grant.secretRef ? `（凭据 ${grant.secretRef}）` : ''}`,
    };
  }
  const payload = grantsPayload();
  if (payload.counts.total === 0) return { ok: true, text: '授权台账是空的。要登记就用 grant upsert（name / category / mode / days）。' };
  return {
    ok: true,
    text: [
      `授权台账 ${payload.counts.total} 条：有效 ${payload.counts.allow} · 询问 ${payload.counts.ask} · 不授权 ${payload.counts.deny} · 过期 ${payload.counts.expired}`,
      ...payload.grants.map(
        (grant) =>
          `${grant.id}${grant.category ? `[${grant.category}]` : ''} ${grant.name} → ${grant.state.label}${
            grant.scope.length ? ` · 范围 ${grant.scope.join('/')}` : ''
          }${
            grant.secret.kind === 'none'
              ? ''
              : ` · 凭据 ${grant.secretRef}（${
                  grant.secret.present === true ? '已就位' : grant.secret.present === false ? '取不到' : '需确认'
                }）`
          }`,
      ),
    ].join('\n'),
  };
}

const GRANT_TOOL = {
  name: 'grant',
  description:
    '授权台账：回答「这类操作望月是否已授权」。只记录授权（谁 / 哪一类 / 范围 / 机制 / 到期）与凭据的 .env 变量名，绝不存令牌或密码本体。相同 category 只需登记一次，之后同类问题直接按记录执行：allow 直接做、deny 不做、ask 先问。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'check', 'upsert', 'remove'],
        description: 'list 看全部；check 查这类是否已授权；upsert 新增或改机制（同 id 或同 category 即更新）；remove 删除。',
      },
      id: { type: 'string', description: 'upsert/remove 用：授权 id（g-1）。' },
      name: { type: 'string', description: 'upsert 用：这是什么操作（一句话，别写秘密）。' },
      category: {
        type: 'string',
        description: '同类归并键：git-push / deploy / db-write / gitee-console / api-spend 等。同类问题共用一条记录。',
      },
      scope: { type: 'array', items: { type: 'string' }, description: '影响范围：仓库名 / 服务名 / 主机名。' },
      mode: {
        type: 'string',
        enum: ['always', 'timed', 'ask', 'never'],
        description: 'always=永久授权；timed=限时（配 days，到期自动失效）；ask=总是询问；never=不授权。',
      },
      days: { type: 'number', description: 'mode=timed 时的天数（默认 7）。' },
      secretRef: {
        type: 'string',
        description:
          '凭据「地址」而非凭据本体：env:NAME（.env 变量）/ file:/path#KEY（本地文件某键，建议 ~/.dsh/secrets/focus-board.env）/ conv:SESSION_ID（历史对话，面板可跳过去）/ mem:|hindsight:|engram:ID（记忆条目）/ keychain:NAME（系统凭据）。永不填令牌或密码的值。',
      },
      secretNote: { type: 'string', description: '取用说明：这个凭据从哪来、谁能取、注意事项（不写值）。' },
      note: { type: 'string', description: '备注（为什么授权、谁同意的）。' },
      query: { type: 'string', description: 'check 用：按名称/类别/范围模糊匹配。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: { ok: { type: 'boolean' }, decision: { type: 'string' }, text: { type: 'string' } },
    },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  },
  async execute(args) {
    try {
      return runGrant(args);
    } catch (error) {
      return { ok: false, text: `授权台账写入失败：${error && error.message ? error.message : String(error)}` };
    }
  },
};


const LESSON_TOOL = {
  name: 'lesson',
  description:
    '焦点台的经验库：踩过一次的坑、定下来的做法沉淀在这里（每步只注入标题，细节随取）。同一个坑第二次出现就 add 一条；攒够了 promote 成真正的 skill（写 ~/.dsh/skills/<name>/SKILL.md，下次会话就能被选中）。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['add', 'list', 'update', 'retire', 'promote'],
        description: 'add=沉淀一条；list=查；update=改进；retire=退役（保留可查、不再注入）；promote=升级成 skill。',
      },
      id: { type: 'string', description: 'update / retire / promote 必填，形如 l-3。' },
      title: { type: 'string', description: 'add 必填：一句话说清这条经验（会被注入到每一步）。' },
      body: {
        type: 'string',
        description: '正文：什么时候会遇到、怎么判断、正确做法、为什么。写给人，也写给下一个 agent。',
      },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: '便于检索的标签（如 dsh-plugin / git / postgres）。',
      },
      evidence: {
        type: 'string',
        description: '证据：文件:行、commit、命令输出 —— 没证据的经验容易变成迷信。',
      },
      source: { type: 'string', description: '出处焦点 id（f-12）。' },
      query: { type: 'string', description: 'list 用：全文模糊匹配。' },
      tag: { type: 'string', description: 'list 用：按标签精确过滤。' },
      all: { type: 'boolean', description: 'list 用：连退役的一起列。' },
      limit: { type: 'number', description: 'list 用：最多几条（默认 12）。' },
      name: { type: 'string', description: 'promote 用：skill 名（小写字母 / 数字 / 短横线）；不传就是 lesson-<id>。' },
      status: { type: 'string', enum: ['active', 'retired'], description: 'update 用：恢复或退役。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' }, text: { type: 'string' } } },
    render: (_args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
  },
  async execute(args, exec) {
    const input = args && typeof args === 'object' ? args : {};
    const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : '';
    try {
      const board = loadBoard();
      const result = lessonAction(board, input, sessionId, Date.now());
      // list 也会抬高「用过几次」，所以 list 也要落盘（经验自动升级靠这个计数）。
      if (result.ok) {
        if (textOf(input.action) !== 'list') {
          logAction(board, 'ai', `lesson-${textOf(input.action)}`, { lessonId: textOf(result.id) });
        }
        saveBoard(board);
      }
      return result;
    } catch (error) {
      return { ok: false, text: `经验库写入失败：${error && error.message ? error.message : String(error)}` };
    }
  },
};

function autoConfig(board) {
  const raw = board && board.auto && typeof board.auto === 'object' ? board.auto : {};
  return {
    enabled: raw.enabled !== false,
    minHits: Math.max(1, Math.min(20, Number(raw.minHits) || AUTO_MIN_HITS)),
    ratio: Math.max(0.5, Math.min(1, Number(raw.ratio) || AUTO_MIN_RATIO)),
  };
}

/** 把 choiceLog 里学到的东西摊开给人看，而不是藏在代码里。 */
function habitsPayload() {
  const board = loadBoard();
  const raw = Array.isArray(board.choiceLog) ? board.choiceLog : [];
  // 老账本里混着「同题多次点击」的记录，按 itemId 只保留最后一次；读的时候不再污染。
  const lastByItem = new Map();
  for (const entry of raw) {
    const key = textOf(entry.itemId) || `anon-${entry.at}`;
    lastByItem.set(key, entry);
  }
  const log = [...lastByItem.values()];
  const map = new Map();
  for (const entry of log) {
    const label = textOf(entry.label);
    if (!label) continue;
    const row = map.get(label) || { label, count: 0, auto: 0, lastAt: 0 };
    row.count += 1;
    if (entry.auto) row.auto += 1;
    row.lastAt = Math.max(row.lastAt, Number(entry.at || 0));
    map.set(label, row);
  }
  const rows = [...map.values()].sort((a, b) => b.count - a.count).slice(0, 20);
  return {
    auto: autoConfig(board),
    total: log.length,
    rawTotal: raw.length,
    rows,
    recent: log.slice(-8).reverse(),
  };
}

async function habitRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, habitsPayload());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const board = loadBoard();
  if (body && body.clearLog === true) board.choiceLog = [];
  if (body && body.dedupe === true) board.choiceLog = dedupeChoiceLog(board.choiceLog).slice(-200);
  const cfg = autoConfig(board);
  board.auto = {
    enabled: body && body.enabled !== undefined ? Boolean(body.enabled) : cfg.enabled,
    minHits: body && body.minHits !== undefined ? Math.max(1, Math.min(20, Number(body.minHits) || cfg.minHits)) : cfg.minHits,
    ratio: body && body.ratio !== undefined ? Math.max(0.5, Math.min(1, Number(body.ratio) || cfg.ratio)) : cfg.ratio,
  };
  saveBoard(board);
  return sendJson(res, 200, habitsPayload());
}

/** 大纲：内置机制，可在面板里直接改；AI_GUARD 只作为「还没建自己的大纲」时的兼容来源。 */
function outlinePayload() {
  const globalPath = OUTLINE_GLOBAL();
  let text = '';
  try {
    text = fs.readFileSync(globalPath, 'utf8');
  } catch {
    text = '';
  }
  const parsed = parseOutlineSections(text);
  // 「信条」一节就是全部：解析到它时不要再把 maxims 用常量兜底补一遍，
  // 否则面板顶部会「15 条信条 + 12 条旧格言」重复展示（2026-11-06 实测 payload creed=15/maxims=12）。
  const creed = parsed.creed.length ? parsed.creed : parsed.maxims.length ? [] : CREED;
  const maxims = parsed.maxims.length ? parsed.maxims : parsed.creed.length ? [] : MAXIMS;
  return {
    base: homeDir(),
    path: '~/.dsh/focus-board/outline.md',
    absPath: globalPath,
    chars: text.length,
    text,
    // 机器级的文件，永远可编辑：换工作区也是同一份。
    editable: true,
    // 焦点台的灵魂 + 格言：**从文件解析**（面板与每步注入同源），缺节才回退常量。
    creed,
    maxims,
    mottos: parsed.mottos,
    sectionsFromFile: parsed.creed.length > 0 || parsed.maxims.length > 0 || parsed.mottos.length > 0,
    drift: outlineDriftOf(text),
    source: '焦点台大纲（DSH 级 · 跨工作空间 · 不依赖 AI_GUARD）',
  };
}

async function outlineRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, outlinePayload());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const text = textOf(body && body.text);
  // 永远写机器级那一份（~/.dsh/focus-board/outline.md），不再落到某个工作区里。
  const full = OUTLINE_GLOBAL();
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text, 'utf8');
  } catch (error) {
    return sendJson(res, 500, { error: String((error && error.message) || error) });
  }
  return sendJson(res, 200, outlinePayload());
}

/** POST /focus-board/outline/append：追加一句（幂等、写前备份、留痕）。 */
async function outlineAppendRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const out = appendOutlineEntry(body || {});
  if (!out.ok) return sendJson(res, 400, { error: out.error || 'append failed' });
  return sendJson(res, 200, { ...outlinePayload(), append: out });
}

/* ------------------------------------------------------------------ */
/* Gitee 维护：数据来源是 Gitee / 本地 git，不依赖对话                    */
/* 复用 opsgui 的 python 引擎（engine/opslib/gitee.py），不重复造轮子     */
/* ------------------------------------------------------------------ */

/* Gitee / 多仓维护这部分依赖「本机有一棵代码仓库根目录 + 一个 python 引擎」。
 * 这两样是可选集成，不是插件本体：不配置时整个 Gitee 子看板与部署子看板降级为
 * 「未配置」，账本 / 条带 / 调度 / 授权照常工作。配置来源见 pluginConfig()。 */

const GITEE_ENGINE_DIR = textOf(process.env.DSH_FOCUS_GITEE_ENGINE) || configText('giteeEngine');
const GITEE_PY = textOf(process.env.OPSCTL_PYTHON) || configText('python') || 'python';
const ARRAY_ROOT = textOf(process.env.DSH_FOCUS_ARRAY_ROOT) || configText('arrayRoot');
/** 主人名：注入给模型的规则里用它指代「人」。别人的机器上不该看见我的名字。 */
const OWNER = textOf(process.env.DSH_FOCUS_OWNER) || configText('owner') || '用户';

/**
 * 引擎里的 GITEE_TOKEN 可能已过期（实测 ls-remote 报 Incorrect username or password），
 * 所以只要涉及网络的 git 动作，一律用本机 git（走系统凭据管理器），不经过引擎的凭据注入。
 */
/**
 * 长期授权令牌的**地址**（不是值）：只在子进程环境里用，不打印、不复述、不写进任何文件或对话。
 * 令牌换新只改这一处；文件不存在就退回到系统凭据管理器。
 */
let cachedGitToken = null;
function secretToken() {
  if (cachedGitToken !== null) return cachedGitToken;
  cachedGitToken = '';
  const file = path.join(os.homedir(), '.dsh', 'secrets', 'focus-board.env');
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const matched = line.match(/^\s*GITEE_TOKEN\s*=\s*(.+?)\s*$/);
      if (matched) {
        cachedGitToken = matched[1].replace(/^["']|["']$/g, '').trim();
        break;
      }
    }
  } catch {
    /* 没有就不注入 */
  }
  return cachedGitToken;
}

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const token = secretToken();
  if (token) {
    // 令牌只活在这次子进程里：清空继承的 helper，再塞一个只回显环境变量的 helper。
    env.GITEE_TOKEN = token;
    env.GIT_CONFIG_COUNT = '2';
    env.GIT_CONFIG_KEY_0 = 'credential.helper';
    env.GIT_CONFIG_VALUE_0 = '';
    env.GIT_CONFIG_KEY_1 = 'credential.helper';
    env.GIT_CONFIG_VALUE_1 = '!f() { echo "username=geraldyip"; echo "password=$GITEE_TOKEN"; }; f';
  }
  return env;
}

/* 后台动作登账：让界面能显示「插件正在忙」。全部是模块级，跨请求共享。 */
const BUSY = new Map();

function withBusy(label, fn) {
  const id = `${label}-${Date.now()}`;
  BUSY.set(id, { label, startedAt: Date.now() });
  const done = () => BUSY.delete(id);
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return result.finally(done);
    done();
    return result;
  } catch (error) {
    done();
    throw error;
  }
}

function runGiteeEngineAsync(args, timeout = 180000) {
  return new Promise((resolve) => {
    if (!GITEE_ENGINE_DIR) {
      resolve(null);
      return;
    }
    let child;
    try {
      child = spawn(GITEE_PY, ['ops.py', ...args], {
        cwd: GITEE_ENGINE_DIR,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* 已结束 */
      }
      resolve(null);
    }, timeout);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on('data', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const lines = String(out || '').split(/\r?\n/);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index].trim();
        if (!line.startsWith('[') && !line.startsWith('{')) continue;
        try {
          resolve(JSON.parse(line));
          return;
        } catch {
          /* 继续往前找 */
        }
      }
      resolve(null);
    });
  });
}

function gitIn(dir, args, timeout = 120000) {
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024 * 1024,
      env: gitEnv(),
    });
    return { ok: true, out: String(out || '') };
  } catch (error) {
    const stderr = String((error && error.stderr) || (error && error.message) || error);
    // 令牌不该出现在任何返回里：出参前先抹掉
    const token = secretToken();
    const masked = token ? stderr.split(token).join('***') : stderr;
    return {
      ok: false,
      out: String((error && error.stdout) || ''),
      err: masked.slice(0, 400),
      code: error && typeof error.status === 'number' ? error.status : 1,
    };
  }
}

/** 项目名 → 本地仓库目录（新阵列 / 旧阵列 / ops 三处找）。没配 arrayRoot 就当没有。 */
function repoDirOf(project) {
  if (!ARRAY_ROOT || !textOf(project)) return '';
  const candidates = [
    path.join(ARRAY_ROOT, 'array', project),
    path.join(ARRAY_ROOT, project),
    path.join(ARRAY_ROOT, 'ops', project),
  ];
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
    } catch {
      /* ignore */
    }
  }
  return '';
}

function parseLsRemote(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length === 2 && parts[1].startsWith('refs/heads/')) {
      rows.push({ branch: parts[1].slice('refs/heads/'.length), sha: parts[0] });
    }
  }
  return rows;
}

/** 跑引擎命令，取输出里最后一行可解析的 JSON。没配引擎就返回空。 */
function runGiteeEngine(args, timeout = 180000) {
  if (!GITEE_ENGINE_DIR) return [];
  const out = execFileSync(GITEE_PY, ['ops.py', ...args], {
    cwd: GITEE_ENGINE_DIR,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  const lines = String(out || '').split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('[') && !line.startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {
      /* 继续往前找 */
    }
  }
  return null;
}

async function giteeStatus(fresh) {
  // 缓存 120 秒：状态页不再每次都跑引擎（它曾让 /gitee 慢到 15s 并卡住宿主）。
  const cached = giteeStatusCache;
  if (!fresh && cached && Date.now() - cached.at < 120000) return cached.payload;
  const rows = (await withBusy('Gitee 状态', () => runGiteeEngineAsync(['gitee', 'status', '--no-fetch', '--json']))) || [];
  const list = (Array.isArray(rows) ? rows : []).map((row) => ({
    ...row,
    dirtyCount: Array.isArray(row.changes) ? row.changes.length : 0,
    dirExists: Boolean(repoDirOf(row.project)),
  }));
  const payload = { rows: list, at: Date.now() };
  giteeStatusCache = payload;
  return payload;
}

let giteeStatusCache = null;

/** 主分支名：优先远端 HEAD，取不到就 main。 */
function mainBranchOf(dir) {
  const head = gitIn(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const name = head.ok ? head.out.trim().replace(/^origin\//, '') : '';
  return name || 'main';
}

/**
 * 分支一览：远端分支 + 与主分支的领先/落后 + 冲突判定（merge-tree）+ 作者/时间/主题。
 * 全程用本机 git 与 commit sha（不改工作区），不再走引擎的凭据注入。
 */
function giteeBranches(project, opts = {}) {
  const dir = repoDirOf(project);
  if (!dir) return { project, rows: [], error: '本地没有这个仓库的 .git' };
  if (opts.fetch) gitIn(dir, ['fetch', '--quiet', 'origin', '+refs/heads/*:refs/remotes/origin/*'], 240000);

  const authError = (message) => ({
    project,
    rows: [],
    error: String(message || '').slice(0, 300),
    auth: true,
  });

  const ls = gitIn(dir, ['ls-remote', '--heads', 'origin'], 120000);
  let heads = ls.ok ? parseLsRemote(ls.out) : [];
  if (!ls.ok) {
    if (/Authentication failed|Incorrect username/i.test(ls.err || '')) {
      return authError(`Gitee 认证失败（本机凭据无效）：${ls.err}`);
    }
    heads = [];
  }
  if (heads.length === 0) {
    // 兜底：远端读不到就用本地分支，但明确标出来
    const local = gitIn(dir, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads/']);
    heads = local.ok
      ? local.out
          .split(/\r?\n/)
          .map((line) => line.trim().split(/\s+/))
          .filter((parts) => parts.length === 2)
          .map((parts) => ({ sha: parts[0], branch: parts[1] }))
      : [];
  }

  const mainBranch = mainBranchOf(dir);
  const mainSha = (heads.find((row) => row.branch === mainBranch) || {}).sha || '';
  const current = (gitIn(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).out || '').trim();
  const hasObject = (sha) => gitIn(dir, ['cat-file', '-e', `${sha}^{commit}`]).ok;

  const rows = heads.map((row) => {
    const isMain = row.branch === mainBranch;
    const out = {
      branch: row.branch,
      sha: row.sha,
      is_main: isMain,
      current: row.branch === current,
      ahead: 0,
      behind: 0,
      conflict: null,
      conflicts: [],
      files: 0,
      author: '',
      at: 0,
      subject: '',
      missing: false,
    };
    if (!hasObject(row.sha)) {
      out.missing = true;
      return out;
    }
    const meta = gitIn(dir, ['log', '-1', '--format=%an|%at|%s', row.sha]);
    if (meta.ok) {
      const [author, at, ...rest] = meta.out.trim().split('|');
      out.author = author || '';
      out.at = Number(at || 0) * 1000;
      out.subject = rest.join('|').slice(0, 120);
    }
    if (isMain || !mainSha) return out;
    const counts = gitIn(dir, ['rev-list', '--left-right', '--count', `${mainSha}...${row.sha}`]);
    if (counts.ok) {
      const [ahead, behind] = counts.out.trim().split(/\s+/);
      out.ahead = Number(ahead || 0);
      out.behind = Number(behind || 0);
    }
    const files = gitIn(dir, ['diff', '--name-only', `${mainSha}...${row.sha}`]);
    if (files.ok) out.files = files.out.split(/\r?\n/).filter(Boolean).length;
    // 领先若干提交、但内容与主分支完全一致 = 只是历史不同（常见于 squash/rebase 后），不是"待合并的改动"。
    out.identical = out.ahead > 0 && out.files === 0;
    const tree = gitIn(dir, ['merge-tree', '--write-tree', '--name-only', mainSha, row.sha]);
    if (tree.ok) {
      out.conflict = false;
    } else if (/CONFLICT/i.test(`${tree.out}${tree.err}`)) {
      out.conflict = true;
      out.conflicts = Array.from(
        new Set(
          `${tree.out}\n${tree.err}`
            .split(/\r?\n/)
            .map((line) => (line.match(/Merge conflict in (.+)$/) || line.match(/CONFLICT \([^)]+\): (.+)$/) || [])[1])
            .filter(Boolean)
            .map((name) => name.trim()),
        ),
      );
    }
    return out;
  });

  rows.sort((a, b) => (a.is_main === b.is_main ? a.branch.localeCompare(b.branch) : a.is_main ? -1 : 1));
  return { project, dir, main: mainBranch, rows, at: Date.now() };
}

/** 冲突包：把「这为什么冲突、两边各改了什么」写成一段可以直接发的任务。 */
function conflictPackage(repo, mainBranch, row) {
  const files = Array.isArray(row.conflicts) ? row.conflicts : [];
  return [
    `【Gitee 冲突判断】${repo} 的 ${row.branch} 合入 ${mainBranch} 有冲突，需要你判断怎么合。`,
    `分支状态：领先 ${row.ahead} 个提交 / 落后 ${row.behind} 个提交。`,
    `冲突文件（${files.length}）：${files.length ? files.join('、') : '（引擎没给出文件清单）'}`,
    '按《智能合并流程》（plugins/dsh-focus-board/docs/智能合并流程.md）处理：',
    `1) 在 ${repo} 里跑 \`git diff ${mainBranch}...${row.branch} -- <每个冲突文件>\` 看两边各自改了什么；`,
    '2) 按 AI_GUARD 的约定给出合并方案（保留谁 / 怎么拼），能确定就直接改并本地提交；',
    '3) UI 适配只做最小改动（真 token / 字号 ≥12 / transition 写明 / 组件收口），不改布局与信息结构；',
    '   协作者创作的页面在文件顶部加「✍ 协作者 <名字> 创作」署名与改动留痕（作者本人除外）；',
    '4) 主动迁移：分支里的 migrations/*.sql 归位到 app/api/<module>/migrations/ 并登记 superassets/migrations.yaml；',
    '   先查生产是否已有实体表：有则改名 *.local.sql + 运行时守卫、不进 manifest，生产不执行；',
    '5) 权限埋点（核心）：行级 RowScopeResolver(row:<schema>.<table>:<field>:)，列级 blocked_columns_of_user + 响应层裁剪；',
    '   未建 perm_row_level_configs 配置时行为必须不变；筛选选项也要按行级范围收敛；',
    '6) 验证：build / check:ui / audit:all --tier static / 部署后 /health + 接口探测；',
    '7) 合完把结果写回这条焦点（note + next）：改了哪些 UI、迁移怎么处置、权限埋点落在哪。',
    '拿不准且会改变现有可见性的（例如市场数据的行级维度）先取可关闭的保守默认并写清取舍，别硬收紧。',
  ].join('\n');
}

function createGiteeJudgeItem(repo, mainBranch, row, sessionId) {
  const board = loadBoard();
  const title = `Gitee 冲突判断：${repo} ${row.branch} → ${mainBranch}`;
  const existing = board.items.find((item) => isOpen(item) && item.title === title);
  if (existing) return { ok: true, id: existing.id, reused: true };
  board.seq += 1;
  const now = Date.now();
  const item = {
    id: `f-${board.seq}`,
    title: title.slice(0, 160),
    intent: `分支 ${row.branch} 与主分支 ${mainBranch} 冲突（${(row.conflicts || []).length} 个文件），由 DSH 判断合并方案。`,
    status: 'open',
    sessionId: textOf(sessionId),
    createdAt: now,
    updatedAt: now,
    notes: [],
    next: '按《智能合并流程》逐文件给方案：能定的直接改；UI 只做最小适配并加协作者署名；迁移归位并先查生产是否已有实体表；补行级+列级权限埋点（未建配置不改行为）。',
    artifacts: [],
    plan: [],
    links: [],
    kind: 'task',
    options: [],
    issues: [],
    stall: { owner: 'machine', note: '机器可读代码、可改；有异议的列给望月' },
    verify: { mode: 'machine', checklist: [], result: null },
    decision: null,
    conclusion: '',
    promptOverride: conflictPackage(repo, mainBranch, row),
    gitee: { repo, branch: row.branch, main: mainBranch, conflicts: row.conflicts || [] },
    source: 'gitee',
  };
  board.items.push(item);
  saveBoard(board);
  return { ok: true, id: item.id, reused: false };
}

function giteeMerge(project, branch, sha) {
  const dir = repoDirOf(project);
  const steps = [];
  if (!dir) return { success: false, message: '本地没有这个仓库的 .git', steps };
  const dirty = gitIn(dir, ['status', '--porcelain', '-uno']);
  const dirtyLines = String(dirty.out || '').split(/\r?\n/).filter(Boolean);
  if (dirtyLines.length) {
    // f-929：自动合并前只把「已跟踪文件的改动」当拦路虎。未跟踪文件（截图/docs 产物）不参与 merge，
    // 以前把它们也算 dirty，superassets/supergate 这种工作区常带 untracked 的仓库就永远合不进去。
    return { success: false, reason: 'dirty', message: `工作区有 ${dirtyLines.length} 处已跟踪文件的未提交改动，先提交或清理`, steps };
  }
  const original = String(gitIn(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).out || '').trim();
  const main = mainBranchOf(dir);
  steps.push(`当前分支 ${original}，主分支 ${main}`);
  const fetched = gitIn(dir, ['fetch', '--quiet', 'origin'], 240000);
  if (!fetched.ok) return { success: false, message: `fetch 失败：${fetched.err}`, steps };
  const co = gitIn(dir, ['checkout', main]);
  if (!co.ok) return { success: false, message: `切到 ${main} 失败：${co.err}`, steps };
  const align = gitIn(dir, ['merge', '--ff-only', `origin/${main}`]);
  if (!align.ok) {
    // f-929：落后远端时先不合并 —— 否则在旧 main 上做 merge commit，推送会被拒，
    // 本地会堆出「永远推不上去」的合并提交。
    const behind = Number(String(gitIn(dir, ['rev-list', '--count', `${main}..origin/${main}`]).out || '0').trim()) || 0;
    if (behind > 0) {
      gitIn(dir, ['checkout', original]);
      return { success: false, message: `本地 ${main} 落后 origin/${main} ${behind} 个提交，先对齐再合并`, steps };
    }
    steps.push(`本地 ${main} 领先 origin/${main}（未推提交），继续合并`);
  } else {
    steps.push(`本地 ${main} 已对齐 origin/${main}`);
  }
  const merged = gitIn(dir, ['merge', '--no-ff', '--no-edit', textOf(sha) || `origin/${branch}`], 180000);
  if (!merged.ok) {
    const conflicts = String(gitIn(dir, ['diff', '--name-only', '--diff-filter=U']).out || '')
      .split(/\r?\n/)
      .filter(Boolean);
    gitIn(dir, ['merge', '--abort']);
    gitIn(dir, ['checkout', original]);
    return {
      success: false,
      reason: 'conflict',
      message: `合并被拒（${conflicts.length} 个冲突文件）或提交钩子拦截`,
      conflicts,
      steps,
      detail: merged.err,
    };
  }
  steps.push(`已合并 ${branch} → ${main}`);

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const base = `v${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}`;
  const taken = new Set(String(gitIn(dir, ['tag', '--list', `${base}*`]).out || '').split(/\r?\n/).filter(Boolean));
  let tag = base;
  let index = 2;
  while (taken.has(tag)) {
    tag = `${base}.${index}`;
    index += 1;
  }
  const made = gitIn(dir, ['tag', '-a', tag, '-m', `${tag} @ ${now.toISOString().slice(0, 16).replace('T', ' ')} - merge ${branch}`]);
  if (!made.ok) {
    gitIn(dir, ['checkout', original]);
    return { success: false, message: `打 tag 失败：${made.err}`, steps };
  }
  steps.push(`已打 tag ${tag}`);
  const pushMain = gitIn(dir, ['push', 'origin', main], 300000);
  const pushTag = gitIn(dir, ['push', 'origin', tag], 300000);
  const back = gitIn(dir, ['checkout', original]);
  if (back.ok) steps.push(`已切回 ${original}`);
  return {
    success: pushMain.ok && pushTag.ok,
    tag,
    steps,
    message: pushMain.ok && pushTag.ok ? '' : `推送失败：${(pushMain.err || '') || (pushTag.err || '')}`,
    pushed: { main: pushMain.ok, tag: pushTag.ok },
  };
}

/**
 * f-929：合并成功后的部署闸 —— 先看注册表里有没有这个项目、再看授权台账。
 * 纯函数（不 SSH），面板/单测都能先问「会部署到哪、授权过没有」。
 */
function deployPlanFor(project) {
  const reg = deployTargets();
  if (!reg.ok) return { ok: false, error: reg.error, targets: [] };
  const targets = (reg.targets || []).filter((target) => target.project === project);
  if (!targets.length) return { ok: false, skipped: 'no-target', targets: [] };
  const decision = checkGrant(loadGrants(), { category: 'deploy', scope: [project] }, Date.now());
  if (decision.decision !== 'allow') {
    return { ok: false, skipped: `grant-${decision.decision}`, why: decision.why, targets };
  }
  return { ok: true, targets, why: decision.why };
}

async function giteeRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const url = new URL(req.url, 'http://127.0.0.1');
  const view = textOf(url.searchParams.get('view')) || 'status';
  try {
    if (req.method === 'GET') {
      if (view === 'branches') {
        const repo = textOf(url.searchParams.get('repo'));
        if (!repo) return sendJson(res, 400, { error: 'repo required' });
        return sendJson(res, 200, giteeBranches(repo, { fetch: url.searchParams.get('fetch') === '1' }));
      }
      return sendJson(res, 200, await giteeStatus(url.searchParams.get('fresh') === '1'));
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
    }
    const action = textOf(body && body.action);
    const repo = textOf(body && body.repo);
    if (action === 'branches') return sendJson(res, 200, giteeBranches(repo, { fetch: Boolean(body && body.fetch) }));
    if (action === 'judge') {
      const row = (body && body.row) || {};
      const mainBranch = textOf(body && body.main) || 'main';
      const created = createGiteeJudgeItem(repo, mainBranch, row, body && body.sessionId);
      return sendJson(res, 200, created);
    }
    if (action === 'unpushed') {
      const dir = repoDirOf(repo);
      if (!dir) return sendJson(res, 404, { error: 'no repo' });
      const log = gitIn(dir, ['log', '--oneline', `origin/${mainBranchOf(dir)}..HEAD`]);
      return sendJson(res, 200, { repo, commits: String(log.out || '').split(/\r?\n/).filter(Boolean) });
    }
    if (action === 'merge') {
      const branch = textOf(body && body.branch);
      if (!repo || !branch) return sendJson(res, 400, { error: 'repo/branch required' });
      if (body.confirm !== true) return sendJson(res, 400, { error: '需要 confirm:true（合并会打 tag 并推送）' });
      // 合并会 checkout → merge → 打 tag → push，属发版动作；只在望月点按钮时执行。
      return sendJson(res, 200, { result: giteeMerge(repo, branch) });
    }
    return sendJson(res, 400, { error: `unknown action ${action}` });
  } catch (error) {
    // 只回环可达的路由：带上栈，方便一次定位（不打凭据）。
    return sendJson(res, 500, {
      error: String((error && error.message) || error).slice(0, 400),
      stack: String((error && error.stack) || '').slice(0, 1600),
    });
  }
}

/* ------------------------------------------------------------------ */
/* 凭据管理：望月在面板里填一次，值只落在 ~/.dsh/secrets，AI 随取随用     */
/* 任何响应/错误里都不回显值；只回「有没有配、什么时候配的」。            */
/* ------------------------------------------------------------------ */

const SECRET_FILE = path.join(os.homedir(), '.dsh', 'secrets', 'focus-board.env');
const SECRET_META = path.join(os.homedir(), '.dsh', 'secrets', 'focus-board.meta.json');
const SECRET_KEYS = [
  { key: 'GITEE_TOKEN', label: 'Gitee 访问令牌', hint: '仓库读写、建仓、分支合并都用它；建议只勾 repo 权限', testable: true },
  { key: 'PYPI_TOKEN', label: 'PyPI 发布令牌', hint: 'twine 上传用；不填不影响其它功能', testable: false },
  { key: 'SSH_HOST', label: '部署目标主机', hint: '1 号机地址，如 172.20.28.29；填这条才会出现「部署」可用状态', testable: false, minLen: 3 },
  { key: 'SSH_PORT', label: 'SSH 端口', hint: '默认 22，可留空', testable: false, minLen: 1 },
  { key: 'SSH_USER', label: 'SSH 账号', hint: '默认 root', testable: false, minLen: 1 },
  { key: 'SSH_PASSWORD', label: 'SSH 密码', hint: '与私钥二选一；只写进 ~/.dsh/secrets/focus-board.env', testable: true, minLen: 4 },
  { key: 'SSH_KEY_PATH', label: 'SSH 私钥路径', hint: '可选，填了就用密钥登录（如 C:\\Users\\你\\.ssh\\id_rsa）', testable: true, minLen: 4 },
];

function readMeta() {
  try {
    return JSON.parse(fs.readFileSync(SECRET_META, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeMeta(meta) {
  try {
    fs.mkdirSync(path.dirname(SECRET_META), { recursive: true });
    fs.writeFileSync(SECRET_META, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  } catch {
    /* 元信息丢了不影响取值 */
  }
}

/** 解析 env 文件：保留注释与其它键，只关心 KEY=VALUE 行。 */
function parseSecretFile() {
  const map = new Map();
  let text = '';
  try {
    text = fs.readFileSync(SECRET_FILE, 'utf8');
  } catch {
    text = '';
  }
  for (const line of text.split(/\r?\n/)) {
    const matched = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (matched) map.set(matched[1], matched[2]);
  }
  return { map, text };
}

function writeSecret(key, value) {
  const { text } = parseSecretFile();
  const lines = text ? text.split(/\r?\n/) : [
    '# 焦点台凭据（不在任何 git 仓库里；值只在 git 子进程里用，不回显、不进对话）',
  ];
  const next = [];
  let replaced = false;
  for (const line of lines) {
    const matched = line.match(/^\s*([A-Z0-9_]+)\s*=\s*/);
    if (matched && matched[1] === key) {
      next.push(`${key}=${value}`);
      replaced = true;
    } else if (line.trim() !== '' || next.length > 0) {
      next.push(line);
    } else {
      next.push(line);
    }
  }
  if (!replaced) {
    while (next.length && next[next.length - 1].trim() === '') next.pop();
    next.push(`${key}=${value}`);
  }
  fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
  fs.writeFileSync(SECRET_FILE, `${next.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
  cachedGitToken = null;
  const meta = readMeta();
  meta[key] = { at: Date.now() };
  writeMeta(meta);
}

function clearSecret(key) {
  const { text } = parseSecretFile();
  const kept = text
    .split(/\r?\n/)
    .filter((line) => {
      const matched = line.match(/^\s*([A-Z0-9_]+)\s*=\s*/);
      return !(matched && matched[1] === key);
    })
    .join('\n')
    .replace(/\n+$/, '');
  fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
  fs.writeFileSync(SECRET_FILE, `${kept}\n`, 'utf8');
  cachedGitToken = null;
  const meta = readMeta();
  delete meta[key];
  writeMeta(meta);
}

/**
 * 自定义变量：与内置凭据同一份文件（~/.dsh/secrets/focus-board.env），
 * 但语义分开：内置那几条是「秘密，永不回显」；自定义这组默认是「配置，可看可改」，
 * 逐条勾「当秘密处理」后就跟内置一样只显示是否就位。
 * 来源：望月问「常用环境变量要不要单开一页」—— 不单开，以免两套页面各记一半。
 */
const CUSTOM_KEY_RE = /^[A-Z][A-Z0-9_]{1,60}$/;

function customVars() {
  const { map } = parseSecretFile();
  const meta = readMeta();
  const preset = new Set(SECRET_KEYS.map((entry) => entry.key));
  const rows = [];
  for (const [key, rawValue] of map) {
    if (preset.has(key) || !CUSTOM_KEY_RE.test(key)) continue;
    const secret = Boolean((meta[key] && meta[key].secret) === true);
    rows.push({
      key,
      secret,
      set: String(rawValue).trim() !== '',
      // 只有明确标成「非秘密」的才回显值：点一下就能复制去用。
      value: secret ? '' : String(rawValue),
      updatedAt: (meta[key] && meta[key].at) || 0,
    });
  }
  rows.sort((a, b) => a.key.localeCompare(b.key));
  return rows;
}

function secretsPayload() {
  const { map } = parseSecretFile();
  const meta = readMeta();
  const custom = customVars();
  const registered = new Set([...SECRET_KEYS.map((entry) => entry.key), ...custom.map((row) => row.key)]);
  // 哪条授权在引用这个变量名：机器补链接，人只补值。
  const byGrant = new Map();
  for (const grant of loadGrants().grants) {
    const parsed = parseSecretRef(grant.secretRef);
    if (parsed.kind !== 'env') continue;
    const key = parsed.target.toUpperCase();
    if (!byGrant.has(key)) byGrant.set(key, []);
    byGrant.get(key).push(grant.id);
  }
  return {
    file: '~/.dsh/secrets/focus-board.env',
    rows: SECRET_KEYS.map((entry) => ({
      key: entry.key,
      label: entry.label,
      hint: entry.hint,
      testable: Boolean(entry.testable),
      set: map.has(entry.key) && String(map.get(entry.key)).trim() !== '',
      updatedAt: (meta[entry.key] && meta[entry.key].at) || 0,
    })),
    custom,
    // 自动发现：从 env 文件里读到的变量名（值一律不读、不存、不回显）。
    auto: normalizeSecretIndex(loadBoard().secretIndex).map((row) => ({
      ...row,
      registered: registered.has(row.key),
      usedBy: byGrant.get(row.key) || [],
    })),
  };
}

function normalizeSecretIndex(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((row) => row && textOf(row.key))
    .slice(-200)
    .map((row) => ({
      key: textOf(row.key),
      source: textOf(row.source),
      at: Number(row.at || 0),
    }));
}

async function secretsRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method === 'GET') return sendJson(res, 200, secretsPayload());
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const key = textOf(body && body.key).toUpperCase();
  const allowed = SECRET_KEYS.map((entry) => entry.key);
  const isPreset = allowed.includes(key);
  // 自定义变量：名字像环境变量就收，值走同一套「写文件 + 不回显秘密」的逻辑。
  if (!isPreset && !CUSTOM_KEY_RE.test(key)) {
    return sendJson(res, 400, { error: `不认识的凭据 ${key || '（空）'}（自定义变量名要大写字母开头，只含 A-Z 0-9 _）` });
  }

  if (body && body.test === true) {
    if (key === 'SSH_PASSWORD' || key === 'SSH_KEY_PATH') {
      const probe = await sshRun('echo SSH_OK; uname -sr; systemctl --version 2>/dev/null | head -1', 30000);
      return sendJson(res, 200, { ok: probe.ok, detail: probe.ok ? probe.out || '连接成功' : probe.err });
    }
    if (key !== 'GITEE_TOKEN') return sendJson(res, 400, { error: '这条凭据没有连通性测试' });    cachedGitToken = null; // 测之前用最新的值
    const dir = repoDirOf('superportal');
    if (!dir) return sendJson(res, 200, { ok: false, detail: '本机找不到 superportal 仓库' });
    const ls = gitIn(dir, ['ls-remote', '--heads', 'origin'], 60000);
    if (!ls.ok) return sendJson(res, 200, { ok: false, detail: ls.err || 'ls-remote 失败' });
    const count = parseLsRemote(ls.out).length;
    return sendJson(res, 200, { ok: count > 0, detail: `能读到远端 ${count} 个分支` });
  }

  if (body && body.clear === true) {
    clearSecret(key);
    return sendJson(res, 200, secretsPayload());
  }

  const value = textOf(body && body.value);
  if (!value) return sendJson(res, 400, { error: '值是空的' });
  const preset = SECRET_KEYS.find((entry) => entry.key === key) || null;
  const minLen = preset ? Number(preset.minLen) || 8 : 1;
  if (value.length < minLen) return sendJson(res, 400, { error: `太短了（${key} 至少要 ${minLen} 个字符）` });
  writeSecret(key, value);
  if (!preset) {
    // 自定义变量：记一笔「是不是当秘密处理」，决定面板要不要回显值。
    const meta = readMeta();
    meta[key] = { at: Date.now(), custom: true, secret: Boolean(body && body.secret === true) };
    writeMeta(meta);
  }
  // 响应里只回元信息；秘密的值绝不回显
  return sendJson(res, 200, secretsPayload());
}

/* ---------------- Gitee 每 5 分钟盘查 + 自动合并（望月 2026-11-04 指令） ---------------- */
/* 规则：分支有更新（领先>0 且有文件差异）时——无冲突直接合并到 main；有冲突则建一条
   「整合」焦点交给 DSH 读代码处理，整合出语义矛盾再由它留一条请示人的焦点。 */

/* f-929（2026-11-13 望月）：固定每天三次（11:30 / 15:00 / 18:00）合并分支到 main + 部署。
   slots 为空数组 = 回到旧的「每 intervalMin 分钟盘查一次」；deploy=true 时合并推送成功后按 tag 部署。 */
// 会话文件索引缓存（30 秒）：面板按「会话最近有没有动」上色，用 mtime 而不是读全文。
let sessionIndexCache = { at: 0, map: new Map() };
// 会话文件列表的缓存（30 秒）：扫人话时按修改时间挑最近的会话，没必要每次都列目录。
let sessionFileCache = { at: 0, map: new Map() };

function sessionIndex() {
  if (Date.now() - sessionIndexCache.at < 30000) return sessionIndexCache.map;
  const map = new Map();
  const root = path.join(os.homedir(), '.dsh', 'sessions');
  try {
    for (const ws of fs.readdirSync(root)) {
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(root, ws), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(root, ws, entry.name);
        let fileName = '';
        try {
          fileName = fs.readdirSync(dir).find((name) => /^session.*\.jsonl\.zstd$/.test(name)) || '';
        } catch {
          continue;
        }
        if (!fileName) continue;
        try {
          map.set(entry.name, fs.statSync(path.join(dir, fileName)).mtimeMs);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* 没有会话目录就当作没有变动 */
  }
  sessionIndexCache = { at: Date.now(), map };
  return map;
}

/* ---------------- 新增 AI 回答检测：只认「回答」，不认提示词 ---------------- */
/*
 * v0.60 及以前：会话文件 mtime 一动就等于「对话变了」，于是整条对话的焦点全部排「重新判断」。
 * 人发提示词算、插件自己发包算、机器答一句也算 —— 太轻易，token 花在大量无关条目上
 * （2026-11-04 望月判定「机制太轻易」）。
 *
 * v0.61 起：只读 AI 的**成稿回答**（assistant/message 且不含 tool-call），拿回答正文去比对每条
 * 焦点自己的关键词信号，命中够分的才排「重新判断」。插件自己发的【重新判断】/【自动推进】不算。
 */

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ANSWER_TAIL_BYTES = 1024 * 1024; // 先只读文件尾部 1MB（实测：14MB 会话 ~30ms，够拿到最近 5 条回答）
const ANSWER_TAIL_MAX = 8 * 1024 * 1024; // 尾部找不到再退到 8MB，最后才读全文
const ANSWER_LIMIT = 3; // 每条焦点每次最多回看 3 条回答
const ANSWER_TEXT_MAX = 4000; // 只取回答开头（先结论后依据，开头就够判相关）
// 插件自己发的提示词标记：读会话时用它区分「人说的」与「插件发的」。
const PLUGIN_MARKS = [REJUDGE_PROMPT_MARK, AUTO_PROMPT_MARK];
const answerCache = new Map();

function sessionFiles() {
  if (Date.now() - sessionFileCache.at < 30000) return sessionFileCache.map;
  const map = new Map();
  const root = path.join(os.homedir(), '.dsh', 'sessions');
  try {
    for (const ws of fs.readdirSync(root)) {
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(root, ws), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(root, ws, entry.name);
        let fileName = '';
        try {
          fileName = fs.readdirSync(dir).find((name) => /^session.*\.jsonl\.zstd$/.test(name)) || '';
        } catch {
          continue;
        }
        if (fileName) map.set(entry.name, path.join(dir, fileName));
      }
    }
  } catch {
    /* 没有会话目录 */
  }
  sessionFileCache = { at: Date.now(), map };
  return map;
}

/** DSH 的会话文件是「多帧 zstd 追加」：只读尾部若干字节，按 magic 切帧解压（首帧可能被截断，跳过）。 */
function transcriptTailLines(file, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    if (len <= 0) return [];
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const whole = size <= maxBytes;
    const from = whole ? 0 : buf.indexOf(ZSTD_MAGIC, 0);
    if (from < 0) return [];
    const offsets = [];
    let at = buf.indexOf(ZSTD_MAGIC, from);
    while (at !== -1) {
      offsets.push(at);
      at = buf.indexOf(ZSTD_MAGIC, at + 4);
    }
    const parts = [];
    for (let i = 0; i < offsets.length; i += 1) {
      const slice = buf.subarray(offsets[i], i + 1 < offsets.length ? offsets[i + 1] : buf.length);
      try {
        parts.push(zlib.zstdDecompressSync(slice));
      } catch {
        /* 半帧（上一帧被截断）跳过 */
      }
    }
    return Buffer.concat(parts).toString('utf8').split('\n').slice(1);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function jsonObjectAt(text, from) {
  const open = text.lastIndexOf('{', from);
  if (open < 0) return '';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return '';
}

/**
 * 会话的沙箱模式：DSH 的 permissions.currentValue 由三条 whole-value 事件折叠
 * （permission/preset、sandbox/mode、approval/policy），这里只关心 sandbox/mode 的最后一次值。
 * 为什么需要它：workspace-write 在这台机器上起 bash 必崩 0xC0000142（l-69/l-79），
 * 而旧会话会一直挂着旧预设——机器每轮派活都落回它，永远等不到人点「批准」。
 * 为什么不用逐行 JSON.parse：会话文件是多帧 zstd 追加，帧边界会把几条记录粘在同一「行」里
 * （实测：session 头 + permission/preset + sandbox/mode 三连），逐行解析会把权限事件漏掉。
 */
function pickSandboxMode(lines) {
  const text = (Array.isArray(lines) ? lines : []).join('\n');
  if (!text || text.indexOf('sandbox/mode') === -1) return '';
  const re = /"type"\s*:\s*"sandbox\/mode"/g;
  let match = null;
  let hit = re.exec(text);
  while (hit) {
    match = hit;
    hit = re.exec(text);
  }
  if (!match) return '';
  try {
    const rec = JSON.parse(jsonObjectAt(text, match.index));
    return rec && rec.type === 'sandbox/mode' ? textOf(rec.data && rec.data.mode) : '';
  } catch {
    return '';
  }
}

function messageSpeech(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  const texts = [];
  let hasTool = false;
  for (const block of content) {
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    if (block.type === 'tool-call') hasTool = true;
  }
  return { text: texts.join('\n').trim(), hasTool };
}

/**
 * 只留「正文」：表格行一律丢掉。
 * 原因很实在——每条答复结尾都会附一张焦点台小表，表里逐行列着所有条目的 id / 标题 / 下一步；
 * 不剔掉它，任何一条回答都会「命中所有焦点」（v0.61 实测，5 条焦点被同一张表全部点亮）。
 */
function proseOnly(text) {
  return textOf(text)
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('|')) return false; // 表格行
      if (/^[-:|\s]+$/.test(trimmed)) return false; // 表格分隔行
      return true;
    })
    .join('\n')
    .slice(0, ANSWER_TEXT_MAX);
}

function transcriptTrace(sessionId, limit = 60, itemId = '') {
  const sid = textOf(sessionId);
  const wantItem = textOf(itemId);
  if (!sid) return { sessionId: '', events: [], file: '', item: wantItem };
  const file = sessionFiles().get(sid);
  if (!file) return { sessionId: sid, events: [], file: '', item: wantItem };
  const events = [];
  // 归属不能看「提示词到没到」：机机会一次往同一条会话里塞好几条（mode=queue），
  // 而 agent 是一轮一轮按顺序消费的 —— 日志顺序里那几条提示词紧挨着，工具调用却属于
  // 先入队的那一轮（2026-11-05 实测把 f-48 的活全算到 f-50 头上）。
  // 所以按「轮」归属：turn/start 时从队列里取一条最先进队的提示词，那一轮就归它。
  const queue = [];
  let current = '';
  let index = 0;
  // 轮次锚点：望月 2026-11-06 要「已收尾的条目点一下就回到那一轮」。
  // 日志里 agent/inbox/spliced 在 turn/start 之前，所以这条提示词属于**下一个**轮次 ⇒ turnNo + 1。
  let turnNo = 0;
  let matchTurn = 0;
  // 只有子代理回执命中时用的退化锚点：宁可给一个「噪音轮次」，也别让按钮什么都不说。
  let noisyTurn = 0;
  let noisyHead = '';
  let promptHead = '';
  const push = (event) => {
    if (wantItem && current !== wantItem) return;
    events.push(event);
  };
  for (const line of transcriptTailLines(file, 2 * 1024 * 1024)) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Number(rec.time || 0);
    if (rec.type === 'agent/inbox/spliced') {
      const inserted = rec.data && Array.isArray(rec.data.inserted) ? rec.data.inserted : [];
      const text = inserted
        .map((message) => messageSpeech(message).text)
        .filter(Boolean)
        .join('\n')
        .trim();
      if (!text) continue;
      // 归属只看「第一段」——后面那些是运行时上下文（里面带着全账本表格，什么 id 都有）。
      const head = inserted.length ? messageSpeech(inserted[0]).text : '';
      const matched = head.match(/【(?:焦点|大方向)\s*(f-\d+|d-\d+)】/) || head.match(/(f-\d+|d-\d+)/);
      const owner = matched ? matched[1] : '';
      if (owner) queue.push(owner);
      if (wantItem && owner === wantItem && !matchTurn) {
        // 2026-11-07 实测：f-221 的第一条「命中」其实是子代理回执被复制进对话的那段
        // （promptHead = "Agent 90f4… sent a message: s-f-221-1 完成"），于是「第 N 轮」
        // 会指到一条噪音消息上，人点「去对话」会落到跟这件事无关的位置。
        // 所以：干净的提示词优先；只有实在没有干净的，才退回噪音那条（有总比没有好）。
        if (!noisyTurn && isSubagentNotice(head)) {
          noisyTurn = turnNo + 1;
          noisyHead = head.replace(/\s+/g, ' ').trim().slice(0, 80);
        } else if (!isSubagentNotice(head)) {
          matchTurn = turnNo + 1;
          promptHead = head.replace(/\s+/g, ' ').trim().slice(0, 80);
        }
      }
      if (!wantItem || owner === wantItem) {
        events.push({ at, kind: 'prompt', text: text.slice(0, 1500), item: owner, seq: index++ });
      }
      continue;
    }
    if (rec.type === 'turn/start') {
      turnNo += 1;
      current = queue.shift() || current;
      continue;
    }
    if (rec.type === 'tool/call') {
      const data = rec.data || {};
      let args = '';
      try {
        args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments || {});
      } catch {
        args = '';
      }
      push({ at, kind: 'call', name: textOf(data.name) || 'tool', text: args.slice(0, 600), seq: index++ });
      continue;
    }
    if (rec.type === 'tool/result') {
      const message = (rec.data && rec.data.message) || {};
      const content = Array.isArray(message.content) ? message.content : [];
      const text = content
        .map((block) => (block && block.type === 'text' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
      if (!text) continue;
      push({ at, kind: 'result', text: text.slice(0, 900), seq: index++ });
      continue;
    }
    if (rec.type === 'turn/end') {
      const reason = (rec.data && rec.data.reason && (rec.data.reason.kind || '')) || '';
      push({ at, kind: 'end', text: reason, seq: index++ });
      continue;
    }
    if (rec.type !== 'assistant/message') continue;
    const content =
      rec.data && rec.data.message && Array.isArray(rec.data.message.content) ? rec.data.message.content : [];
    const texts = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (texts) push({ at, kind: 'answer', text: texts.slice(0, 1500), seq: index++ });
  }
  return {
    sessionId: sid,
    item: wantItem,
    events: events.slice(-limit),
    total: events.length,
    // 「去对话 · 第几轮」：这条焦点自己的那一轮（没点名条目时为 0）。
    // 干净命中优先；只有它没命中时才退回子代理回执那一条（f-221 实测的坑）。
    turn: matchTurn || noisyTurn,
    turns: turnNo,
    promptHead: promptHead || noisyHead,
    file: path.basename(path.dirname(file)),
  };
}

/** GET /focus-board/trace?session=ID&item=f-48&limit=60 —— 只读，给面板「看全貌」用。 */
function traceRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
  let sessionId = '';
  let item = '';
  let limit = 60;
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    sessionId = textOf(url.searchParams.get('session'));
    item = textOf(url.searchParams.get('item'));
    limit = Math.max(5, Math.min(200, Number(url.searchParams.get('limit')) || 60));
  } catch {
    /* 参数坏了就当空 */
  }
  if (!sessionId) return sendJson(res, 400, { error: 'need session' });
  const trace = transcriptTrace(sessionId, limit, item);
  return sendJson(res, 200, { ...trace, at: Date.now() });
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

const INTAKE_SESSION_MAX = 12;

/**
 * 一句人话里常有好几个需求，而且不一定每个都归同一方向。
 * 按句读与常见连接词拆开，逐个判断归属 —— 只有命中的那几段才进方向，
 * 剩下的既不收也不丢：记成「不归方向」放在截流日志里，面板能看出来。
 */
const DEMAND_SPLIT_RE = /[。！？!?\n]+|(?:另外|还有|顺便|同时|以及|并且|而且|其次|然后|再者|话说)[，,、]?/g;

const SYSTEM_ENVELOPE_RE = /^\[(SCHEDULE REMINDER|自动推进|机机|焦点台|系统|DSH)[^\]\n]*\]\s*/i;

function stripSystemEnvelope(text) {
  let t = textOf(text).trim();
  for (let i = 0; i < 3; i += 1) {
    const next = t.replace(SYSTEM_ENVELOPE_RE, '').trim();
    if (next === t) break;
    t = next;
  }
  return t;
}

/**
 * DSH 后台任务的通知不是人的诉求（f-168 实测：一小时内 5 条垃圾机机条目都长这样）：
 *   background job bash-1ac8af1005fe4ed3 (bash: cd /c/... && python x.py) finished
 *   [status: completed, exit code: 2]. Output: ...
 * 判据取「background job + 任务 id + 左括号」这个形状，别只认 background job 两个词 ——
 * 人真说「background job 那个功能挂了，帮我看看」不该被吞掉。
 */
const BACKGROUND_JOB_NOTICE_RES = [
  /^background job\s+\S+\s*\(/i,
  /^background job\s+\S+\s+(finished|completed|failed)\b/i,
];

function isBackgroundJobNotice(text) {
  const t = stripSystemEnvelope(text);
  if (!t) return false;
  return BACKGROUND_JOB_NOTICE_RES.some((re) => re.test(t));
}

/**
 * 子代理（subagent）的完成通知也不是人的诉求（f-224/f-227 实测被收成机机条目）：
 *   Agent 1789284b-… sent a message: … 结果 JSON 已写入 …/focus-board/subagents/s-f-201-4.json（status=done）
 *   产物：C:/Users/…/focus-board/subagents/s-f-221-1.json（status=done）
 * 判据收窄到「开头就是通知形状」或「开头是产物/结果 + 里面是 subagents 路径」，
 * 人在讨论这些文件（例如「这个产物是什么意思」）不会被吞。
 */
const SUBAGENT_NOTICE_RES = [
  /^Agent\s+[0-9a-f][0-9a-f-]{15,}\s+sent a message:/i,
  /^(结果 JSON 已写入|结果已写入|产物：|output:)\s*[^\n]*focus-board[\/\\]subagents[\/\\]/i,
  /^s-f-[0-9a-z-]+\s+(完成|done)/i,
];

function isSubagentNotice(text) {
  const t = stripSystemEnvelope(text);
  if (!t) return false;
  return SUBAGENT_NOTICE_RES.some((re) => re.test(t));
}

/** 是不是「人自己说的那句」：插件注入、运行时上下文、系统提示都不算。 */
function isHumanPromptText(text) {
  const t = stripSystemEnvelope(text);
  if (t.length < 6) return false;
  if (PLUGIN_MARKS.some((mark) => t.includes(mark))) return false;
  if (/^【(大方向|焦点台|机机|人工)/.test(t)) return false;
  if (/^The working directory changed/.test(t)) return false;
  if (isBackgroundJobNotice(t)) return false;
  if (isSubagentNotice(t)) return false;
  if (t.includes('## 焦点台') || t.includes('协作偏好')) return false;
  // DSH 原生「自动化任务」投递过来的提醒，长这样（f-113 实测被当成人的原话收进 unmatched，
  // 结果是 AI 拿自己发出的提醒当素材去归纳，越归纳越像自己）：
  //   This is a scheduled message from the user\nschedule_id_json: ...\noccurrence_at: ...\nreminder_prompt_json: "..."
  // 只查开头一段：万一人在讨论这段包装文本本身，也不至于把整段话丢掉。
  if (/This is a scheduled message from the user\b/i.test(t.slice(0, 400))) return false;
  if (/^(schedule_id_json|occurrence_at|reminder_prompt_json|prompt_json)\s*:/i.test(t)) return false;
  return true;
}

function humanPromptsOf(sessionId, sinceSeq) {
  const file = sessionFiles().get(sessionId);
  if (!file) return [];
  const out = [];
  for (const line of transcriptTailLines(file, 512 * 1024)) {
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== 'agent/inbox/spliced') continue;
    const seq = Number(rec.seq || 0);
    if (seq <= sinceSeq) continue;
    const inserted = rec.data && Array.isArray(rec.data.inserted) ? rec.data.inserted : [];
    if (!inserted.length) continue;
    // 只看第一段：后面的是运行时上下文（带着全账本表格，关键词全在里面，一命中就误收）。
    const head = textOf(messageSpeech(inserted[0]).text).trim();
    if (!isHumanPromptText(head)) continue;
    out.push({ seq, at: Number(rec.time || 0), text: head });
  }
  return out;
}

/**
 * 截流一轮：把「人在对话里提的、命中某条方向关键词」的话收成机机条目。
 * 五条防误收：只认人填的 tags / 显式 d-X / 标题整串；一句话只收一次（哈希去重）；
 * 只扫最近两天有动静的会话；插件注入与运行时上下文一律跳过；每条方向积压满额就不再收。
 */
/**
 * 扫一轮「人自己说的话」，只记账、不再自动建条目（f-988）。
 *
 * 为什么要它：注入摘要要以**人的原始提示词**为中心（而不是机器归纳过的标题），
 * 所以需要一份近期的真人原话。以前的实现（intakeScan）会按方向关键词把话拆成条目，
 * 实测既误收（f-804~f-807 是机器提示词被当成人话），又和「机器自动派活」绑在一起。
 * 现在只做一件事：把最近 2 天有动静的会话里、`isHumanPromptText` 认的原话收进
 * `board.recentHuman`（最多 40 条，按 seq 去重）。建不建条目仍由当轮的 agent 决定。
 *
 * 代价：每 5 分钟一轮，只读最近 12 个会话的尾部 512KB —— 与旧 intake 相同，
 * 但不再读 answers、不再写条目、不再匹配方向。
 */
const HUMAN_SCAN_MS = 5 * 60 * 1000;

function humanPromptScan(board, now = Date.now()) {
  const lastAt = Number(board.humanScanAt || 0);
  if (now - lastAt < HUMAN_SCAN_MS) return false;
  const cursor = board.humanCursor && typeof board.humanCursor === 'object' ? { ...board.humanCursor } : {};
  const machine = (board.sched && board.sched.machineSessions) || {};
  const recent = [];
  for (const [sid, file] of sessionFiles()) {
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs > 2 * DAY_MS) continue;
      recent.push({ sid, file, mtime: stat.mtimeMs });
    } catch {
      /* 读不到就跳过 */
    }
  }
  recent.sort((a, b) => b.mtime - a.mtime);
  const picked = [];
  for (const entry of recent.slice(0, INTAKE_SESSION_MAX)) {
    if (machine[entry.sid]) continue; // 机器自己开的会话里的话不是人的诉求
    const since = Number(cursor[entry.sid] || 0);
    let prompts = [];
    try {
      prompts = humanPromptsOf(entry.sid, since);
    } catch {
      continue;
    }
    if (!prompts.length) continue;
    cursor[entry.sid] = Math.max(since, ...prompts.map((prompt) => prompt.seq));
    for (const prompt of prompts) {
      picked.push({
        sessionId: entry.sid,
        seq: Number(prompt.seq || 0),
        at: Number(prompt.at || 0) || now,
        text: textOf(prompt.text).slice(0, 300),
      });
    }
  }
  const existing = Array.isArray(board.recentHuman) ? board.recentHuman : [];
  const seen = new Set(existing.map((row) => `${row && row.sessionId}:${row && row.seq}`));
  const merged = [...existing];
  for (const row of picked) {
    const key = `${row.sessionId}:${row.seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(row);
  }
  merged.sort((a, b) => Number((a && a.at) || 0) - Number((b && b.at) || 0));
  board.recentHuman = merged.slice(-40);
  board.humanCursor = cursor;
  board.humanScanAt = now;
  return picked.length > 0;
}
async function actionsRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const url = new URL(req.url, 'http://127.0.0.1');
  const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 80));
  const itemId = textOf(url.searchParams.get('item'));
  const actor = textOf(url.searchParams.get('actor'));
  const board = loadBoard();
  let rows = Array.isArray(board.actions) ? board.actions : [];
  if (itemId) rows = rows.filter((row) => row.itemId === itemId);
  if (actor) rows = rows.filter((row) => row.actor === actor);
  return sendJson(res, 200, { total: rows.length, rows: rows.slice(-limit).reverse() });
}

async function chainHideRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const root = textOf(body && body.root);
  if (!root) return sendJson(res, 400, { error: 'root 必填（链根条目 id）' });
  const hide = body.hide !== false;
  const board = loadBoard();
  const cur = Array.isArray(board.hiddenChains) ? board.hiddenChains.map((row) => textOf(row)).filter(Boolean) : [];
  board.hiddenChains = hide ? [...new Set([...cur, root])] : cur.filter((id) => id !== root);
  saveBoard(board);
  logAction(board, 'human', hide ? 'chain-hidden' : 'chain-shown', { root });
  saveBoard(board);
  return sendJson(res, 200, { ok: true, hiddenChains: board.hiddenChains });
}

// f-988：动作日志只用来解释「最近发生了什么」，8000 条（1.3MB）对排查没有额外价值；2000 条足够回溯。
const ACTION_LOG_MAX = 2000;

/** 记一条动作。actor: human | machine | scheduler。 */
function logAction(board, actor, type, detail = {}) {
  const log = Array.isArray(board.actions) ? board.actions : [];
  log.push({ at: Date.now(), actor: textOf(actor) || 'machine', type: textOf(type), ...detail });
  board.actions = log.slice(-ACTION_LOG_MAX);
  return board;
}

export const name = NS;
export const inject = ['tools', 'systemPrompt', 'webServer'];

/**
 * 会话标题的取词：**最新一条人类提示词**的首行（望月 2026-11-06 定）。
 *
 * 为什么不走 LLM：host 自带的两个标题 provider（first-prompt / all-prompts）都要每轮多一次
 * 模型调用，而望月要的语义很简单 —— 标题就是「人最后说的一件事」。本地截断零成本、可预期、
 * 也不会因为模型抽风把标题写成别的东西。
 */
function latestPromptTitle(text) {
  const raw = textOf(text);
  if (!raw) return '';
  const first = raw
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return '';
  const cleaned = first
    // 插件自己注入的标记前缀不属于人的正文（自动推进 / 重新判断 / 焦点 / 大方向）
    .replace(/^【(?:自动推进|重新判断|自动|焦点|大方向)[^】]*】\s*/, '')
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*+]\s+/, '')
    .replace(/`{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const cjk = /[\u3400-\u9fff]/.test(cleaned);
  const limit = cjk ? 24 : 42;
  const chars = Array.from(cleaned);
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : cleaned;
}

/**
 * 注册「最新人类提示词」标题 provider。
 *
 * DSH 默认只在会话第一条人类消息上落一次 fallback 标题，之后**再也不变** ——
 * 于是一个会话聊到第十件事，标题还停在第一件事上。这里把节奏改成 all-prompts：
 * 每条新的人类提示词都重算一次标题，取词就是上面那个纯函数。
 *
 * 只影响 `source.kind === 'user'` 的消息（宿主自己过滤）：插件/调度器注入的提示词
 * 不会被当成「人在说话」，机器会话仍由 machineSessionTitle 单独命名。
 */
function registerLatestPromptTitle(ctx) {
  try {
    const titles = typeof ctx.get === 'function' ? ctx.get('sessionTitle') : undefined;
    if (!titles || typeof titles.register !== 'function') return false;
    titles.register({
      id: 'latest-human-prompt',
      automatic: 'all-prompts',
      async generate(request) {
        const messages = Array.isArray(request && request.messages) ? request.messages : [];
        const last = messages[messages.length - 1];
        const title = latestPromptTitle(last && last.text);
        if (!title) throw new Error('latest-human-prompt: 没有可用的人类提示词');
        return { title, messageSeqs: [last.seq] };
      },
    });
    return true;
  } catch (error) {
    // 别人已经注册了 provider（一次只允许一个）——不抢，留痕后按宿主那套走。
    try {
      const board = loadBoard();
      logTitleProviderOutcome(board, error);
      saveBoard(board);
    } catch {
      /* 留痕失败不影响启动 */
    }
    return false;
  }
}

/**
 * f-328：标题 provider 注册失败的两种情形要分开记。
 *
 * 实测：`title-provider-skipped` 出现 7 次，reason 全是
 * `session-title provider "session-title-all-prompts-llm" is already registered` ——
 * 这不是失败，是热重载/二次 boot 时宿主里已经有一份在跑；按同一事件名记「跳过」会让人
 * 每次审计都去追一个假症状。把它记成 `title-provider-known`（无 action），只有真正的
 * 注册错误才记 `title-provider-skipped`。
 */
function logTitleProviderOutcome(board, error) {
  const reason = String((error && error.message) || error || '').slice(0, 200);
  const benign = /already registered/i.test(reason);
  logAction(board, 'scheduler', benign ? 'title-provider-known' : 'title-provider-skipped', { reason });
}

// 插件拿到的宿主 ctx（会话创建/提示词投递要用它）。apply 时挂上。
let pluginCtx = null;

export function apply(ctx) {
  pluginCtx = ctx;
  // 会话标题：以「最新一条人类提示词」为最高优先级（望月 2026-11-06）。
  // 用 ctx.inject 等 sessionTitle 服务就绪再注册 —— apply() 那一刻它可能还没挂载，
  // 直接 ctx.get 会拿到 undefined 然后**静默不注册**（标题就还是老样子）。
  // 别人已经注册过 provider 时不抢（一次只允许一个），只在 action 里留痕。
  ctx.effect(() => {
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['sessionTitle'], (scoped) => {
          registerLatestPromptTitle(scoped || ctx);
        });
      } else {
        registerLatestPromptTitle(ctx);
      }
    } catch (error) {
      // 注册标题 provider 失败不能拖垮整个插件：其余功能照常。
      try {
        const board = loadBoard();
        logTitleProviderOutcome(board, error);
        saveBoard(board);
      } catch {
        /* 留痕也失败就算了 */
      }
    }
    return () => {};
  });
  // 留一条「这一版代码是什么时候被载入的」：没有它，「宿主载入新代码没有」只能靠副作用反推。
  ctx.effect(() => {
    try {
      const board = loadBoard();
      const stat = fs.statSync(fileURLToPath(import.meta.url));
      logAction(board, 'scheduler', 'plugin-boot', {
        codeMtime: Math.round(stat.mtimeMs),
        codeSize: stat.size,
        pid: process.pid,
      });
      saveBoard(board);
    } catch {
      /* 留痕失败不影响插件 */
    }
  });
  ctx.effect(() => ctx.tools.register(TOOL));
  ctx.effect(() => ctx.tools.register(GRANT_TOOL));
  ctx.effect(() => ctx.tools.register(LESSON_TOOL));

  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: `${NS}:rules`,
      order: 1500,
      text: RULES_COMPACT.split('望月').join(OWNER),
    }),
  );

  // 注入：只回答「人最近说了什么、那些话走到哪了」（见 digest 注释）。
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:focus`,
      order: 120,
      text: () => digest(loadBoard()),
    }),
  );

  // 项目大纲：比条目更稳的决策依据。缺失时这一段为空，规则要求主动引导补建。
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:outline`,
      order: 110,
      text: () => outlineDigest(loadOutline()),
    }),
  );

  // 授权台账：底层权限问题先查表，查得到就按望月定的机制直接办。
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:grants`,
      order: 105,
      text: () => grantsDigest(),
    }),
  );

  // 经验库：只注入标题（细节用 lesson list 查），攒够了可以升级成真正的 skill。
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: `${NS}:lessons`,
      order: 100,
      text: () => lessonDigest(loadBoard()),
    }),
  );

  // 最近的人话：每 5 分钟扫一次会话尾部，只记账（不建条目、不发提示词）。
  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        const board = loadBoard();
        if (humanPromptScan(board, Date.now())) saveBoard(board);
      } catch {
        /* 单轮失败不影响下一轮 */
      }
    }, HUMAN_SCAN_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return () => clearInterval(timer);
  });

  // 两个前缀：`/api/...` 是面板同源用的；裸路径给本地探针。
  for (const prefix of ['/api/focus-board', '/focus-board']) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/board`, handler: boardRoute }));
    // 宿主自带面板：不依赖客户端插件注册（客户端那半边挂掉时的兜底入口）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/ui`, handler: boardUiRoute }));
    // 诊断口：客户端插件为什么没加载（读宿主 clientModules 的 boot graph）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/clientdiag`, handler: clientDiagRoute }));
    // 客户端半边的「自带装载通道」：插件表没收录本插件时由宿主把这个文件按 script 送到页面里。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/client.js`, handler: clientBootRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/item`, handler: itemRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/grants`, handler: grantRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/grant`, handler: grantRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/habit`, handler: habitRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/outline`, handler: outlineRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/outline/append`, handler: outlineAppendRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/gitee`, handler: giteeRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/secrets`, handler: secretsRoute }));
    // 因果链的人工隐藏（只有人点才会写；机器永不隐藏人发起的链）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/chain-hide`, handler: chainHideRoute }));
    // 经验库：面板上增删改 / 升级成 skill。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/lesson`, handler: lessonRoute }));
    // 看全貌：某条会话最近发生了什么（提示词 / 工具调用 / 回答）。
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/trace`, handler: traceRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/actions`, handler: actionsRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/diag`, handler: diagRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/status`, handler: statusRoute }));
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: `${prefix}/deploy`, handler: deployRoute }));
  }
}
// f-988 recompose：精简版（切大方向 / 机机自动 / 自检 / 工具台账，注入改「以人话为中心」）
