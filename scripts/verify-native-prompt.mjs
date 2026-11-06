// f-277 验收：原生定时任务的 prompt 是否真的被刷新成紧凑版。
//
// 为什么要有：这个修复要等宿主重载才生效，而「重载到了没有 / 刷没刷成 / 是不是每轮重复刷」
// 以前只能人肉查三处（sched-report、board.actions、schedule 存储）。现在一条命令四判据。
//
// 用法：node scripts/verify-native-prompt.mjs [--json]
// 退出码：0 = 四条全过；1 = 有不过的（逐条打印原因）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { codeFreshness } from './freshness.mjs';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const AS_JSON = process.argv.includes('--json');
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardFile = path.join(home, 'focus-board', 'board.json');
const indexPath = path.join(here, '..', 'index.js');

const checks = [];
const add = (id, name, pass, detail) => checks.push({ id, name, pass: Boolean(pass), detail: String(detail || '') });

// 1) 宿主载入的是不是磁盘这份
let board = null;
try {
  board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
} catch {
  board = null;
}
let diskMtime = 0;
try {
  diskMtime = fs.statSync(indexPath).mtimeMs;
} catch {
  diskMtime = 0;
}
const actions = Array.isArray(board && board.actions) ? board.actions : [];
const boots = actions.filter((entry) => entry && entry.type === 'plugin-boot');
const boot = boots.length ? boots[boots.length - 1] : null;
const fresh = codeFreshness(boot, diskMtime);
add(
  'C1',
  '宿主载入 = 磁盘这份代码',
  fresh.state === 'fresh',
  fresh.state === 'fresh'
    ? '与磁盘一致'
    : fresh.state === 'stale'
      ? `载入的比磁盘旧 ${fresh.behindMin} 分钟 → 还没重载，刷新逻辑尚未运行`
      : '无 plugin-boot 留痕（宿主代码比此功能更旧）',
);

// 2) 至少发生过一次 prompt 刷新
const refreshes = actions.filter((entry) => entry && entry.type === 'direction-native-prompt-refresh');
const lastRefresh = refreshes.length ? refreshes[refreshes.length - 1] : null;
add(
  'C2',
  '发生过 direction-native-prompt-refresh',
  refreshes.length > 0 && Boolean(lastRefresh && lastRefresh.ok !== false),
  lastRefresh
    ? `${refreshes.length} 次，最近一次 directionId=${lastRefresh.directionId || '?'} ok=${lastRefresh.ok !== false} chars=${lastRefresh.chars || '?'} via=${lastRefresh.via || '?'}`
    : '一次都没有（重载后等一轮对账，或查 catalog 是否暴露 prompt / edit 报错）',
);

// 3) 所有有原生任务的方向：prompt 不是旧的、也不再过期
const budget = spawnSync(process.execPath, [path.join(here, 'prompt-budget.mjs'), '--json'], {
  encoding: 'utf8',
  timeout: 120000,
});
let payload = null;
try {
  payload = JSON.parse(budget.stdout);
} catch {
  payload = null;
}
if (!payload) {
  add('C3', '派活 prompt 不再含旧信条 / 不再过期', false, 'prompt-budget --json 跑不出来');
} else {
  const native = (payload.directions || []).filter((dir) => dir.nativeScheduleId);
  const bad = native.filter((dir) => dir.legacy || dir.stale);
  add(
    'C3',
    '派活 prompt 不再含旧信条 / 不再过期',
    native.length > 0 && bad.length === 0,
    native.length === 0
      ? '没有任何方向挂原生任务'
      : bad.length === 0
        ? native.map((dir) => `${dir.id} ${dir.haveChars} 字`).join('；')
        : bad.map((dir) => `${dir.id} 实际 ${dir.haveChars} / 期望 ${dir.wantChars}${dir.legacy ? '（含旧信条全文）' : ''}`).join('；'),
  );
}

// 4) 幂等：同一条方向 30 分钟内不重复刷
const recent = refreshes.filter((entry) => Number(entry.at || 0) > Date.now() - 30 * 60 * 1000);
const byDir = new Map();
for (const entry of recent) {
  const id = String(entry.directionId || '');
  if (!id) continue;
  byDir.set(id, (byDir.get(id) || 0) + 1);
}
const dup = [...byDir.entries()].filter(([, count]) => count > 1);
add(
  'C4',
  '30 分钟内不重复刷同一条方向',
  dup.length === 0,
  refreshes.length < 2
    ? `样本不足（只有 ${refreshes.length} 次刷新，>=2 次后再看）`
    : dup.length === 0
      ? `近 30 分钟 ${recent.length} 次，无重复`
      : dup.map(([id, count]) => `${id}×${count}`).join('；'),
);

const failed = checks.filter((entry) => !entry.pass);
if (AS_JSON) {
  console.log(JSON.stringify({ at: new Date().toISOString(), checks, pass: failed.length === 0 }, null, 1));
} else {
  console.log(`原生 prompt 刷新验收 · ${new Date().toLocaleString('zh-CN', { hour12: false })}`);
  for (const entry of checks) {
    console.log(`${entry.pass ? 'PASS' : 'FAIL'} ${entry.id} ${entry.name} — ${entry.detail}`);
  }
  console.log(failed.length ? `\n${failed.length} 条不过：先看 FAIL 行的原因（C1 不过 = 还没重载）` : '\n四条全过 → f-277 可以 close');
}
process.exitCode = failed.length ? 1 : 0;
