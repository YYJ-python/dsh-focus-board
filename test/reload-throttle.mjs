/**
 * f-632 单测：自动重载的节流必须「写得进、留得住、第二次拦住」。
 *
 * 背景（2026-11-07 23:08–23:12）：`reload-auto` 在 4 分钟里连发 4 次，四次记录的
 * diskMtime/loadedMtime 完全相同 —— 同一个陈旧状态被反复重载，自己制造抖动。
 *
 * 跑法：node test/reload-throttle.mjs（FOCUS_BOARD_NO_SPAWN=1，不真的换掉宿主插件）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-reload-'));
process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-reload-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { autoReloadIfStale as __reload, loadBoard as __load };
`,
  'utf8',
);
const { __reload, __load } = await import(copy.href);
const raw = fs.readFileSync(src, 'utf8');

let pass = 0;
const ok = (cond, name, detail) => {
  if (!cond) {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

// 造一份「载入版本很旧」的账本：plugin-boot.codeMtime 取 1 小时前，磁盘 mtime 取当前 —— 必然陈旧。
const NOW = Date.now();
const board = {
  version: 1,
  seq: 1,
  items: [],
  lessons: [],
  directions: [],
  actions: [{ at: NOW - 60 * 60 * 1000, actor: 'plugin', type: 'plugin-boot', codeMtime: NOW - 60 * 60 * 1000 }],
  sched: { jobs: [], runs: {}, enabled: true },
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 1), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'secrets.json'), '{}', 'utf8');

// ① 第一次：应触发并落盘节流键
__reload(board, NOW);
const after1 = __load();
const reload1 = (after1.actions || []).filter((a) => a.type === 'reload-auto');
ok(reload1.length === 1, '陈旧时触发一次 reload-auto', `实际 ${reload1.length}`);
ok(Number(after1.sched.autoReloadAt || 0) === NOW, 'sched.autoReloadAt 落盘', String(after1.sched.autoReloadAt));
ok(Number(after1.sched.autoReloadCount || 0) === 1, '小时计数 +1 并落盘', String(after1.sched.autoReloadCount));
ok(
  Number(after1.sched.autoReloadPairDisk || 0) > 0 && Number(after1.sched.autoReloadPairLoaded || 0) > 0,
  'pair（磁盘版本@载入版本）落盘',
  `${after1.sched.autoReloadPairDisk}@${after1.sched.autoReloadPairLoaded}`,
);

// ② 立刻第二次：进程内 15 分钟节流应拦住
__reload(__load(), NOW + 5 * 1000);
const after2 = __load();
ok((after2.actions || []).filter((a) => a.type === 'reload-auto').length === 1, '5 秒后不再触发（节流生效）');

// ③ 静态断言：same-pair 30 分钟窗口、每小时 3 次熔断、熔断要留痕并提示
ok(/PAIR_INTERVAL_MS = 30 \* 60 \* 1000/.test(raw), '同 pair 30 分钟窗口在源码里');
ok(/hourBase >= 3/.test(raw), '每小时 3 次熔断在源码里');
ok(/reload-blocked/.test(raw) && /--apply/.test(raw), '熔断留痕并提示手工跑 reload-plugin.mjs --apply');
ok(/'autoReloadAt', 'autoReloadFails', 'autoReloadCount'/.test(raw), '节流键进了单调保护名单');

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
