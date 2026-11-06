/**
 * f-332 单测：大方向退役 —— 入口（retire/restore）、读盘往返、未收尾拒绝、列表文案。
 *
 * 跑法：node test/direction-retire.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 先指向临时目录，
 * 账本全落在里面，跑完即弃，一个字节都不碰真 board.json。
 * 内部函数没有导出，所以把 index.js 复制到 test/.tmp/ 再在末尾追加导出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-retire-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-copy-retire-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  directionAction as __direction,
  normalizeDirections as __norm,
  publicDirections as __pub,
};
`,
  'utf8',
);
const { __direction, __norm, __pub } = await import(copyPath.href);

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

const now = Date.now();
const cwd = process.cwd();
const boardOf = (dirs, items = []) => ({ seq: 0, dirSeq: 1, items, directions: dirs, sched: {}, actions: [] });

// 1) 读盘往返：retired 与 retiredAt 不再被归一化抹掉
const raw = [{ id: 'd-1', title: 'T', prompt: 'p', status: 'retired', enabled: true, retiredAt: 123, createdAt: 1 }];
const norm = __norm(raw);
ok(norm[0].status === 'retired', 'normalize 保留 retired');
ok(norm[0].retiredAt === 123, 'normalize 保留 retiredAt');
ok(norm[0].enabled === false, 'retired 恒不启用（即使旧账本 enabled=true）');

// 2) 有未收尾 → 拒绝，并把全部 id 列出来（原来只列前 3 个）
const board1 = boardOf([{ id: 'd-1', title: '方向一', prompt: 'p', status: 'active', enabled: true, cwd }], [
  { id: 'f-1', title: '活一', status: 'open', directionId: 'd-1' },
  { id: 'f-2', title: '活二', status: 'doing', directionId: 'd-1' },
]);
const r1 = __direction(board1, { action: 'direction', mode: 'retire', id: 'd-1' }, 'session-x', now);
ok(r1.ok === false, '有未收尾时拒绝退役');
ok(/f-1/.test(r1.text) && /f-2/.test(r1.text), '拒绝文本列出全部未收尾 id');
ok(board1.directions[0].status === 'active', '拒绝时不落库');

// 3) 收尾后退役成功
board1.items.forEach((it) => {
  it.status = 'done';
});
const r2 = __direction(board1, { action: 'direction', mode: 'retire', id: 'd-1' }, 'session-x', now);
ok(r2.ok === true, '收尾后可以退役');
ok(board1.directions[0].status === 'retired', 'status=retired');
ok(board1.directions[0].enabled === false, '退役后不启用');
ok(Number(board1.directions[0].retiredAt) > 0, 'retiredAt 落库');
ok((board1.actions || []).some((entry) => entry.type === 'direction-retired'), '留痕 direction-retired');

// 4) 模拟下一次 loadBoard：读回来仍是已退役
const again = __norm(board1.directions)[0];
ok(again.status === 'retired' && Number(again.retiredAt) > 0, '再次读盘仍是已退役');

// 5) 列表文案
const listed = __direction(board1, { action: 'direction', mode: 'list' }, 'session-x', now);
ok(/已退役/.test(listed.text), 'direction list 显示已退役');

// 6) 恢复
const r3 = __direction(board1, { action: 'direction', mode: 'restore', id: 'd-1' }, 'session-x', now);
ok(
  r3.ok === true &&
    board1.directions[0].status === 'active' &&
    board1.directions[0].enabled === true &&
    !board1.directions[0].retiredAt,
  'restore 恢复成生效',
);

// 7) 兼容旧调法：mode=update + status=retired 走同一实现
const board2 = boardOf([{ id: 'd-1', title: '方向二', prompt: 'p', status: 'active', enabled: true, cwd }]);
const r4 = __direction(board2, { action: 'direction', mode: 'update', status: 'retired', id: 'd-1' }, 'session-x', now);
ok(r4.ok === true && board2.directions[0].status === 'retired', '旧调法 update+status 也走同一实现');

// 8) publicDirections 透出 retiredAt（面板靠它显示退役时间）
const pub = __pub(board2, now);
ok(pub[0].status === 'retired' && Number(pub[0].retiredAt) > 0, 'publicDirections 透出 retiredAt');

// 9) 未知 mode 的报错文案要列全可选值（否则 agent 看不到 retire）
const bad = __direction(board2, { action: 'direction', mode: 'nope', id: 'd-1' }, 'session-x', now);
ok(/retire/.test(bad.text) && /restore/.test(bad.text), '未知 mode 文案包含 retire / restore');

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
