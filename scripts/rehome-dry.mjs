#!/usr/bin/env node
/**
 * f-130 体检：拿真账本跑一遍「这一发要不要换会话」的判定，但不派发、不写盘。
 *
 * 为什么有这个：换会话的判定要拿真会话文件的时间才看得准（会话活了多久 / 文件长没长），
 * 单测只能覆盖三种组合的固定样本。这个脚本把真账本拷到临时 DSH_HOME，对每条 lane=auto 的条目
 * 算出 sessionHealth / sessionFresh / shouldRehome，并打印「换过去会是哪条会话、它自己活不活」。
 * 真账本一个字节都不碰（只读副本 + 不 saveBoard）。
 *
 * 用法：
 *   node scripts/rehome-dry.mjs          # 全部 lane=auto 条目
 *   node scripts/rehome-dry.mjs --open   # 只看未收尾（会真的被派发的那些）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const onlyOpen = args.includes('--open');
const OPEN = new Set(['open', 'doing', 'blocked', 'pending']);

const sourceHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const sourceBoardFile = path.join(sourceHome, 'focus-board', 'board.json');

let sourceBoard;
try {
  sourceBoard = JSON.parse(fs.readFileSync(sourceBoardFile, 'utf8'));
} catch (error) {
  console.error(`读不到账本：${sourceBoardFile}\n${error && error.message ? error.message : error}`);
  process.exit(2);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rehomedry-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(sourceBoard), 'utf8');

// 副本必须放仓内（test/.tmp/）：index.js 会 import 'ssh2' 等依赖。
const copyDir = fileURLToPath(new URL('../test/.tmp/rehomedry/', import.meta.url));
fs.mkdirSync(copyDir, { recursive: true });
const copyIndex = path.join(copyDir, 'index-copy.mjs');
fs.writeFileSync(
  copyIndex,
  `${fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')}\nexport { shouldRehome as __decide, sessionFresh as __fresh };\n`,
  'utf8',
);

const { __decide, __fresh } = await import(pathToFileURL(copyIndex).href);

const now = Date.now();
const directions = Array.isArray(sourceBoard.directions) ? sourceBoard.directions : [];
const dirOf = (item) => directions.find((entry) => entry && entry.id === String(item.directionId || ''));
const items = (sourceBoard.items || []).filter(
  (item) => item && item.lane === 'auto' && (!onlyOpen || OPEN.has(String(item.status))),
);

const rows = [];
let counts = { rehome: 0, keep: 0, skip: 0 };
for (const item of items) {
  const sid = String(item.sessionId || '');
  const dir = dirOf(item);
  const target = String((dir && dir.hostSessionId) || '');
  const targetFresh = target ? __fresh(target, now) : { ok: false, why: '方向还没有会话' };
  const verdict = sid ? __decide(sourceBoard, item, sid, now) : { rehome: false, health: { ok: false, why: '没有会话归属' }, fresh: null };
  const action = verdict.rehome ? (targetFresh.ok ? '换到方向会话' : '换（方向会话也死 → 会新建）') : sid ? '不换' : '交给派发前落会话';
  if (verdict.rehome) counts.rehome += 1;
  else if (sid) counts.keep += 1;
  else counts.skip += 1;
  const age = (ms) => (ms ? `${Math.round(ms / 60000)} 分钟` : '—');
  rows.push({
    id: String(item.id || ''),
    status: String(item.status || ''),
    dir: String(item.directionId || ''),
    session: sid ? sid.slice(0, 20) : '（空）',
    health: verdict.health.ok ? 'ok' : verdict.health.why,
    fresh: verdict.fresh ? (verdict.fresh.ok ? 'ok' : verdict.fresh.why) : '—',
    dirFileAge: targetFresh.ok ? `活（${age(targetFresh.ageMs)}前还在长）` : targetFresh.why,
    action,
  });
}

const lines = [];
lines.push(`换会话判定体检（只读，不派发）· 账本 ${sourceBoardFile}`);
lines.push(
  `lane=auto 条目 ${items.length} 条 → 会换 ${counts.rehome}、不换 ${counts.keep}、没有会话归属（交给派发前落会话）${counts.skip}`,
);
for (const row of rows) {
  lines.push(
    `- ${row.id} [${row.status}] ${row.dir || '无方向'} 会话 ${row.session}` +
      `｜回答：${row.health}｜会话文件：${row.fresh}｜方向会话：${row.dirFileAge} → ${row.action}`,
  );
}
console.log(lines.join('\n'));

for (const dir of [home, copyDir]) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    /* 临时目录残留无害 */
  }
}
