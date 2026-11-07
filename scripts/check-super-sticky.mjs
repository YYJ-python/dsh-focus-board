// f-646：超焦「不回头」的机器判据 —— 把「★ 到处跳」从靠人盯 actions 变成一条命令。
//
// 规则（2026-11-08 落地于 index.js:recentSuperFocusIds / pickSuperFocus）：
//   · 机器自选时，刚被换下的条目在 SUPER_STICKY_MS（10 分钟）内不再被重选；
//   · 例外只有「候选池里全都在窗口内当过 ★」时回落，宁可重复也不让 ★ 空着。
// 判据（本脚本）：10 分钟窗口内不得出现 A→B 之后又 B→A —— 即 A 被换下后不到 10 分钟又回到 ★。
//
// 为什么要脚本而不靠人看：
//   ① 出事时是「五分钟连换三次」，肉眼从 4882 条 actions 里翻不出来（我这次就是靠翻日志才发现）；
//   ② 换人只在「候选池变了」时发生，人的抽查很容易恰好避开；
//   ③ 重载后要判「新代码有没有止住」，判据必须能在任何时刻一句话重跑。
//
// 语义（与本仓 check_d23 一致）：
//   退出码 0 = 窗口内没有违规；1 = 有违规（红）；3 = 窗口内还没有切换事件（未判，等真实切换）
//   默认窗口 = 最近一次 plugin-boot 之后（= 由**当前已载入代码**产生的事件）；
//   --all 看全历史（用于反向验证：必须能抓出 2026-11-08 01:31-01:36 那次 f-229 回头）；
//   --since <ms|ISO> 自定义起点；--window <分> 改窗口；--json 机器读。
//
// 只读：不写账本、不改任何文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardFile = val('--board') || path.join(home, 'focus-board', 'board.json');
const WINDOW_MS = Number(val('--window') || 10) * 60 * 1000;
const ALL = has('--all');
const JSON_OUT = has('--json');

const fmt = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false });
const min = (ms) => `${(ms / 60000).toFixed(1)} 分`;

let board;
try {
  board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
} catch (err) {
  console.error(`读不到账本：${boardFile}（${err.message}）`);
  process.exit(1);
}

const actions = Array.isArray(board.actions) ? board.actions : [];
const boots = actions.filter((a) => a && a.type === 'plugin-boot');
const lastBoot = boots.length ? boots[boots.length - 1] : null;

// 起点：默认最后一次 plugin-boot（当前载入代码的起点）；没有留痕就无法判定
let windowStart;
if (ALL) windowStart = 0;
else if (val('--since')) {
  const raw = val('--since');
  windowStart = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
} else if (lastBoot) windowStart = Number(lastBoot.at || 0);
else windowStart = 0;

// 切换事件：机器自选的换人都走这两个动作（index.js:effectiveSuperFocus / rotate 分支）
const switches = actions
  .filter((a) => a && (a.type === 'super-focus-normalized' || a.type === 'super-focus-switched'))
  .map((a) => ({ at: Number(a.at || 0), from: String(a.from || '').trim(), to: String(a.to || '').trim(), type: a.type }))
  .filter((e) => e.at > 0 && e.from && e.to && e.from !== e.to)
  .sort((x, y) => x.at - y.at);

// 判定：A 被换下（from=A）→ 之后 A 又回到 ★（to=A），间隔 ≤ 窗口 → 违规。
// 回看窗口外一个 WINDOW_MS：边界上的「换下」事件本身可能早于 windowStart，但它是这次回头的证据。
const away = new Map(); // id -> [{at}] 每次被换下的时间
const violations = [];
for (const e of switches) {
  // 先登记本事件的 from（它此刻被换下）
  // 再判本事件的 to 是否属于「刚被换下又回来」
  const history = away.get(e.to) || [];
  const hit = history.filter((at) => e.at >= at && e.at - at <= WINDOW_MS);
  const inWindow = e.at >= windowStart;
  if (hit.length && inWindow) {
    const last = hit[hit.length - 1];
    violations.push({ to: e.to, from: e.from, at: e.at, awayAt: last, gapMs: e.at - last });
  }
  if (!away.has(e.from)) away.set(e.from, []);
  away.get(e.from).push(e.at);
  void history;
}

const inWindowSwitches = switches.filter((e) => e.at >= windowStart);

if (JSON_OUT) {
  console.log(
    JSON.stringify(
      {
        windowStart,
        windowStartHuman: windowStart ? fmt(windowStart) : '—',
        windowMs: WINDOW_MS,
        totalSwitches: switches.length,
        switchesInWindow: inWindowSwitches.length,
        violations: violations.map((v) => ({ ...v, atHuman: fmt(v.at), awayHuman: fmt(v.awayAt) })),
        verdict: violations.length ? 'red' : inWindowSwitches.length ? 'green' : 'undecided',
      },
      null,
      2,
    ),
  );
  process.exit(violations.length ? 1 : inWindowSwitches.length ? 0 : 3);
}

console.log(`超焦「不回头」判据（f-646）：窗口 ${WINDOW_MS / 60000} 分钟内不得出现 A→B 之后又 B→A`);
console.log(
  `  起点 ${windowStart ? fmt(windowStart) : '全历史'}${lastBoot && !ALL ? `（最后一次 plugin-boot ${fmt(Number(lastBoot.at || 0))}，codeMtime ${lastBoot.codeMtime}）` : ''}`,
);
console.log(`  切换事件：全历史 ${switches.length} 条 / 窗口内 ${inWindowSwitches.length} 条`);

if (violations.length) {
  console.log(`\n❌ 违规 ${violations.length} 次（刚换下不到 ${WINDOW_MS / 60000} 分钟又被重选）：`);
  for (const v of violations) {
    console.log(
      `  ${fmt(v.at)}  ${v.to} 回到 ★ —— 它 ${fmt(v.awayAt)} 被换下（${v.from}），间隔 ${min(v.gapMs)}`,
    );
  }
  console.log('\n处理：说明 SUPER_STICKY_MS / recentSuperFocusIds 没生效（先确认载入版本 --verify），或候选池全被窗口占满在回落。');
  process.exit(1);
}

if (!inWindowSwitches.length) {
  console.log('\n⚠ 未判：窗口内还没有切换事件 —— 判据要等真实换人才能给出答案（不是通过）。');
  process.exit(3);
}

console.log('\n✅ 通过：窗口内 ' + inWindowSwitches.length + ' 次换人，没有「刚换下又回来」。');
process.exit(0);
