/**
 * f-701 单测：自动重载「跳过」必须留下归因，且全放行时真的发 reload-auto。
 *
 * 现场（2026-11-08 06:40）：载入比磁盘旧 55 分钟、05:07 之后 92 分钟没有一条 reload-auto，
 * tick 明明在跑（lastTick 每 10 秒一跳）。六道闸按账面全放行，可一个字段都不留 —— 只能靠猜。
 *
 * 判据：
 *   ① 每个 early-return 命中时都写 `reload-skip{reason}`，reason 与命中的闸一一对应；
 *   ② 同一 reason 10 分钟内不重复写（tick 10 秒一次，不节流会吃光动作环）；
 *   ③ 全放行时出现 `reload-auto`，而不是 skip（证明留痕没有把正常路径也堵上）；
 *   ④ 报告能读出「上次尝试 / 上次跳过」。
 *
 * 跑法：node test/reload-skip.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const src = new URL('../index.js', import.meta.url);
const tmp = path.join(process.cwd(), 'test', '.tmp');
fs.mkdirSync(tmp, { recursive: true });
const copy = path.join(tmp, `idx-reloadskip-${process.pid}.mjs`);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { autoReloadIfStale as __reload, loadBoard as __load };
`,
);

let seq = 0;
const freshModule = () => import(`${pathToFileURL(copy).href}?v=${(seq += 1)}`);

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  }
};

const now = Date.now();
const boot = (codeMtime) => ({ at: now - 3600000, actor: 'scheduler', type: 'plugin-boot', codeMtime });

/** 建一个临时账本，返回 {home, run}；run() 用一份**新**模块实例跑一次 autoReloadIfStale。 */
const harness = (schedExtra = {}, actions = [boot(now - 3600000)], diskOffsetMs = 0) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-reloadskip-'));
  process.env.DSH_HOME = home;
  process.env.FOCUS_BOARD_NO_SPAWN = '1';
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  const board = {
    version: 1,
    seq: 1,
    items: [],
    directions: [],
    lessons: [],
    actions,
    sched: { runs: {}, ...schedExtra },
  };
  fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
  const run = async (delayMs = 0) => {
    if (diskOffsetMs || delayMs) {
      const t = (now + delayMs) / 1000;
      fs.utimesSync(copy, t, t);
    }
    const m = await freshModule();
    const b = m.__load();
    m.__reload(b, now + delayMs);
    const after = JSON.parse(fs.readFileSync(path.join(home, 'focus-board', 'board.json'), 'utf8'));
    return {
      after,
      skips: (after.actions || []).filter((a) => a.type === 'reload-skip'),
      autos: (after.actions || []).filter((a) => a.type === 'reload-auto'),
      sched: after.sched || {},
    };
  };
  return { home, run, board };
};

// ③ 全放行 → reload-auto（基准情形：载入比磁盘旧 60 分钟）
{
  const disk = fs.statSync(copy).mtimeMs;
  const h = harness({}, [boot(disk - 60 * 60000)]);
  const r = await h.run();
  ok(r.autos.length === 1, '③ 全放行 → 写 reload-auto', `auto=${r.autos.length} skip=${r.skips.map((s) => s.reason)}`);
  ok(r.skips.length === 0, '③ 没有多余的 reload-skip');
  ok(r.sched.autoReloadPairDisk > 0 && r.sched.autoReloadPairLoaded > 0, '③ 尝试时记下 pair（f-701 白名单补键）');
  fs.rmSync(h.home, { recursive: true, force: true });
}

// ① 每道闸各自的 reason
const cases = [
  ['off', { autoReloadOff: true }, [boot(now - 60 * 60000)]],
  ['fails', { autoReloadFails: 2 }, [boot(now - 60 * 60000)]],
  ['throttle-board', { autoReloadAt: now - 5 * 60000 }, [boot(now - 60 * 60000)]],
  ['hour-cap', { autoReloadAt: now - 20 * 60000, autoReloadHourAt: now - 10 * 60000, autoReloadCount: 3 }, [boot(now - 60 * 60000)]],
  ['no-loaded-mtime', {}, []],
];
for (const [reason, sched, actions] of cases) {
  const h = harness(sched, actions);
  const r = await h.run();
  ok(r.skips.length === 1 && r.skips[0].reason === reason, `① 闸 ${reason} 命中时留下同 name 的归因`,
    `skips=${JSON.stringify(r.skips.map((s) => s.reason))}`);
  ok(r.autos.length === 0, `① 闸 ${reason} 命中时不能触发 reload-auto`);
  ok(r.sched.reloadSkipReason === reason, `① sched.reloadSkipReason 记成 ${reason}`, String(r.sched.reloadSkipReason));
  fs.rmSync(h.home, { recursive: true, force: true });
}

// 规模很小的一档：磁盘只新 1 分钟 → not-stale
{
  const disk = fs.statSync(copy).mtimeMs;
  const h = harness({}, [boot(disk - 60000)]);
  const r = await h.run();
  ok(r.skips.some((s) => s.reason === 'not-stale'), '① 不够陈旧 → not-stale', JSON.stringify(r.skips.map((s) => s.reason)));
  fs.rmSync(h.home, { recursive: true, force: true });
}

// 同 pair 保护
{
  const disk = Math.round(fs.statSync(copy).mtimeMs);
  const loaded = disk - 60 * 60000;
  const h = harness(
    { autoReloadAt: now - 20 * 60000, autoReloadPairDisk: disk, autoReloadPairLoaded: loaded },
    [boot(loaded)],
  );
  const r = await h.run();
  ok(r.skips.some((s) => s.reason === 'same-pair'), '① 同 pair 30 分钟内 → same-pair', JSON.stringify(r.skips.map((s) => s.reason)));
  fs.rmSync(h.home, { recursive: true, force: true });
}

// ② 节流：同一 reason 10 分钟内只写一条
{
  const h = harness({ autoReloadOff: true });
  const first = await h.run();
  const second = await h.run(1000);
  ok(first.skips.length === 1, '② 第一次跳过写一条', String(first.skips.length));
  ok(second.skips.length === 1, '② 1 秒后再判：节流生效，不重复写', String(second.skips.length));
  const third = await h.run(11 * 60000);
  ok(third.skips.length === 2, '② 过了 10 分钟窗口再写一条', String(third.skips.length));
  fs.rmSync(h.home, { recursive: true, force: true });
}

// ④ 报告能读出「上次尝试 / 上次跳过」
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-reloadskip-report-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  const board = {
    version: 1,
    seq: 1,
    items: [],
    directions: [],
    lessons: [],
    actions: [],
    sched: {
      runs: {},
      autoReloadAt: now - 40 * 60000,
      reloadSkipAt: now - 5 * 60000,
      reloadSkipReason: 'no-loaded-mtime',
      reloadSkipDetail: { actions: 5454 },
    },
  };
  fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
  const out = execFileSync(process.execPath, [path.join(process.cwd(), 'scripts', 'sched-report.mjs')], {
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
  });
  const line = out.split('\n').find((l) => l.includes('自动重载：')) || '';
  ok(/上次尝试 .*前/.test(line), '④ 报告打印「上次尝试」', line);
  ok(/上次跳过 .*no-loaded-mtime/.test(line), '④ 报告打印「上次跳过 + reason」', line);
  ok(/actions=5454/.test(line), '④ 报告带上关键数值', line);
  fs.rmSync(home, { recursive: true, force: true });
}

// ⑤ f-701 根因回归：宿主载入的是 profile 里的**副本**，闸必须比仓库源文件（link: 依赖），
//    否则「副本比副本自己」永远 not-stale —— 2026-11-08 06:44 实测的正是这条。
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-reloadsrc-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  const repoDir = path.join(home, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const repoIndex = path.join(repoDir, 'index.js');
  fs.writeFileSync(repoIndex, '// 源文件（比副本新 2 小时）\n', 'utf8');
  const repoMtime = (now - 120 * 60000) / 1000;
  fs.utimesSync(repoIndex, repoMtime, repoMtime);
  fs.mkdirSync(path.join(home, 'profiles', 'desktop'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'profiles', 'desktop', 'package.json'),
    JSON.stringify({ dependencies: { 'dsh-focus-board': `link:${repoDir.replace(/\\/g, '/')}` } }),
    'utf8',
  );
  // 载入的那份 = 副本（比源旧 2 小时）：副本自己永远「不陈旧」，只有比源才判得出来
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify({
      version: 1, seq: 1, items: [], directions: [], lessons: [],
      actions: [boot(now - 180 * 60000)],
      sched: { runs: {} },
    }),
    'utf8',
  );
  process.env.DSH_HOME = home;
  process.env.FOCUS_BOARD_NO_SPAWN = '1';
  const m = await freshModule();
  const b = m.__load();
  m.__reload(b, now);
  const after = JSON.parse(fs.readFileSync(path.join(home, 'focus-board', 'board.json'), 'utf8'));
  const autos = (after.actions || []).filter((a) => a.type === 'reload-auto');
  ok(autos.length === 1, '⑤ 比源文件（link: 依赖）→ 副本与源差 2 小时时触发重载', JSON.stringify((after.actions || []).slice(-2)));
  ok(autos[0] && autos[0].source === 'link-dep', '⑤ reload-auto 记下来源是 link-dep', String(autos[0] && autos[0].source));
  ok(autos[0] && autos[0].staleMin === 60, '⑤ staleMin 按源文件算（源比副本新 60 分钟）', String(autos[0] && autos[0].staleMin));
  // f-701：重载脚本也必须取源目录那份（副本旁边的 scripts/ 会把「磁盘」解析成副本自己）
  {
    const raw = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    ok(/const script = path\.join\(path\.dirname\(src\.file\), 'scripts', 'reload-plugin\.mjs'\)/.test(raw), '⑤ spawn 用源目录的 reload-plugin.mjs');
    ok(/cwd: path\.dirname\(src\.file\)/.test(raw), '⑤ spawn 的 cwd 也指源目录');
  }
  fs.rmSync(home, { recursive: true, force: true });
}

fs.rmSync(copy, { force: true });
console.log(`\n${pass} passed`);
