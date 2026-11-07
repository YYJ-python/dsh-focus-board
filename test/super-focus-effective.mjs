/**
 * f-537 单测：调度侧取超焦必须走「同一个出口」（normalize + 落盘），不能读 raw。
 *
 * 真机故障（2026-11-07）：超焦条目一收尾，`board.superFocus.id` 的 raw 永远停在那个已收尾的 id 上，
 * 而 hostDispatch / schedTick 都直接读 raw → 派发匹配不到、人车道条目也不被提优先级；
 * 面板/注入因为各自 normalize 过，看起来一切正常（静默失效）。
 *
 * 跑法：node test/super-focus-effective.mjs（DSH_HOME 指临时目录，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-super-effective-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-effective-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(copyPath, `${src}\nexport { effectiveSuperFocus as __effective };\n`, 'utf8');
const { __effective } = await import(copyPath.href);

let pass = 0;
const ok = (cond, name, detail) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  }
};

const boardFile = path.join(home, 'focus-board', 'board.json');
const writeBoard = (extra = {}) => {
  const board = {
    items: [
      { id: 'f-closed', title: '已收尾的那条', status: 'done', lane: 'auto', updatedAt: Date.now() - 60_000 },
      { id: 'f-open', title: '还开着的那条', status: 'open', lane: 'auto', updatedAt: Date.now() - 30_000 },
      { id: 'f-idle', title: '另一条开着的', status: 'open', lane: 'auto', updatedAt: Date.now() - 90_000 },
    ],
    directions: [],
    actions: [],
    superFocus: null,
    sched: {},
    ...extra,
  };
  fs.writeFileSync(boardFile, JSON.stringify(board, null, 2), 'utf8');
  return board;
};
const readBoard = () => JSON.parse(fs.readFileSync(boardFile, 'utf8'));

/* 1) raw 指向已收尾条目 → 必须换人、留痕、落盘 */
{
  const board = writeBoard({ superFocus: { id: 'f-closed', by: 'human', at: Date.now() - 3600_000, auto: false, reason: '人工指定' } });
  const state = __effective(board, Date.now());
  ok(Boolean(state && state.id), '返回了一个有效的超焦', JSON.stringify(state));
  ok(state && state.id !== 'f-closed', `换掉了已收尾的那条（实得 ${state && state.id}）`);
  ok(board.superFocus && board.superFocus.id === state.id, '内存里的 board.superFocus 也被改写');
  const disk = readBoard();
  ok(disk.superFocus && disk.superFocus.id === state.id, '落盘了（不是只在内存里）');
  const logged = (disk.actions || []).filter((a) => a.type === 'super-focus-normalized');
  ok(logged.length === 1, `留痕 super-focus-normalized（实得 ${logged.length} 条）`);
  ok(logged[0] && logged[0].from === 'f-closed' && logged[0].to === state.id, '留痕里写明 from → to');
}

/* 2) raw 指向还开着的条目 → 原样不动、不写盘（别每轮都刷一次盘） */
{
  const board = writeBoard({ superFocus: { id: 'f-open', by: 'human', at: Date.now(), auto: false, reason: '人工指定' } });
  const before = fs.readFileSync(boardFile, 'utf8');
  const state = __effective(board, Date.now());
  ok(state && state.id === 'f-open', `开着的超焦原样返回（实得 ${state && state.id}）`);
  ok(board.superFocus && board.superFocus.id === 'f-open', '内存里没被换');
  ok(fs.readFileSync(boardFile, 'utf8') === before, '没换人就不写盘');
}

/* 3) 静态落点：派发/排序/收尾三条路径都不许再读 raw */
{
  const raw = /const superFocusId = textOf\(board\.superFocus && board\.superFocus\.id\)/;
  ok(!raw.test(src), '不再有 `superFocusId = textOf(board.superFocus …)` 直读 raw');
  const uses = (src.match(/effectiveSuperFocus\(/g) || []).length;
  ok(uses >= 3, `effectiveSuperFocus 至少用在三处（实得 ${uses} 次调用）`);
  ok(/const isSuperTarget = Boolean\(superId\) && freshItem\.id === superId;/.test(src), '派发分支仍在（isSuperTarget）');
}

console.log(`\n${pass} passed`);
