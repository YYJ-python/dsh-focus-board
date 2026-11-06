// f-265：重载前检查「等重载」的 blocked 条目会不会在下次载入时被 f-256 自动重开。
//
// 判据（index.js reviveReloadBlocked）：① stallNote/next 命中「等宿主重载/重载后/…」；
// ② 被 block 的时刻早于**下次进程启动的时刻**。下一次载入一定晚于此刻，所以只要 block 已经发生、
// 且条目是 lane=auto 或 origin=human，就会重开。真正会漏的是「人手动 block、既不是 auto 也没
// 标 origin=human」——这里把它点名，免得以为会自愈。
// 只读真实账本的副本（临时 DSH_HOME），不改 board.json。
// 用法：node scripts/reload-readiness.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const inst = path.join(os.homedir(), '.dsh/profiles/desktop/node_modules/dsh-focus-board/index.js');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-reload-'));
process.env.DSH_HOME = path.join(home, 'dsh');
fs.mkdirSync(path.join(process.env.DSH_HOME, 'focus-board'), { recursive: true });
for (const f of ['board.json', 'grants.json', 'outline.md']) {
  const from = path.join(os.homedir(), '.dsh/focus-board', f);
  if (fs.existsSync(from)) fs.copyFileSync(from, path.join(process.env.DSH_HOME, 'focus-board', f));
}

const copy = path.join(path.dirname(inst), '.reload-readiness-copy.mjs');
fs.writeFileSync(copy, fs.readFileSync(inst, 'utf8') + '\nexport { reviveReloadBlocked, loadBoard };\n');
const { reviveReloadBlocked, loadBoard } = await import('file://' + copy.replace(/\\/g, '/').replace(/^\//, ''));
const board = loadBoard();
const fmt = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '—');
const RELOAD_RE = /等宿主重载|重载后|需要重载|plugin-boot|codeMtime|与磁盘一致/;
const waiting = (board.items || []).filter((item) => {
  if (!item || item.status !== 'blocked') return false;
  return RELOAD_RE.test(`${(item.stall && item.stall.note) || ''} ${item.next || ''}`);
});

// 用真实函数跑一遍「下一次载入」（进程启动时刻取现在之后一点），确认它真会重开。
const revived = reviveReloadBlocked(board, Date.now() + 1000, Date.now());
console.log(`安装副本 mtime：${fmt(fs.statSync(inst).mtimeMs)}`);
console.log(`src: ${inst}`);
console.log(`等重载的 blocked：${waiting.length ? waiting.map((item) => item.id).join(', ') : '（无）'}`);
console.log(`下次载入会重开：${revived.length ? revived.join(', ') : '（无）'}`);
for (const item of waiting) {
  if (revived.includes(item.id)) continue;
  const why = item.lane !== 'auto' && item.origin !== 'human' ? '不是 lane=auto / origin=human' : '其它原因';
  console.log(`  不会重开 ${item.id}：${why} → 得手动 focus update status=open`);
}
fs.rmSync(copy, { force: true });
fs.rmSync(home, { recursive: true, force: true });
