// f-283：不重启宿主、让已链接插件的新代码生效 —— 触发一次 profile 重新组合。
//
// 依据（@deepseek-ai/dsh-hmr README.zh.md）：
//   「profile 监听和 Plugin Manager 执行的 profile 重新组合，还会替换 profile 目录下已加载文件
//    在磁盘上发生变化的插件。这包括 node_modules 之下的已安装包，以及已链接包的目标。因此，
//    文件被原地更改的包……会在下一次此类重新组合时生效，无需重启；不要求通过 root 监听源码。」
//   base 组合里 hmr 条目：`disabled: !!js "!ctx.get('profileContext')"`，Desktop 有 profileContext → 启用。
//
// 触发方式（2026-11-06 实测）：profile 的 patch 文件（cordis.patch.yml）被 HMR 监听，但
// **只改 mtime 不触发**（app-boot 对 patch 内容做 diff，没变化就跳过）。必须让内容变——
// 追加一行注释即可：recompose → 已链接包换成磁盘上的新文件，plugin-boot 刷新。
//
// 风险（写清楚，别让人以为它是白开水）：
//   - recompose 会停止并重启受影响的插件（几秒）；正在跑的会话可能短暂报错，重试即可。
//   - 若新代码启动失败，插件会以 failed 报错且旧代码不再运行 —— 文件还在，修好会再次导入。
//   所以：先跑 `--check` 看「代码能加载 / 测试过」，再 `--apply`。
//
// 用法：
//   node scripts/reload-plugin.mjs                 # 预演：只读，告诉你将改哪个文件、当前载入版本
//   node scripts/reload-plugin.mjs --check         # 额外跑 node --check 与关键测试
//   node scripts/reload-plugin.mjs --apply         # 真触发（touch patch），最多等 90s 看 plugin-boot
//   node scripts/reload-plugin.mjs --apply --profile <dir>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const CHECK = args.includes('--check');
// f-500：两种新模式 ——
//   --verify     只读判定「现在载入的是不是磁盘这份」，退出 0（一致）/ 2（落后）/ 1（没有留痕），
//                给别的条目当闸门用（别再靠人眼看「宿主代码」那一行）。
//   --wait <分>   不追加 trigger，只轮询 plugin-boot，等宿主自己重组合（实测它约每小时会来一次），
//                超时退出 3 并打印四个时间点。
const VERIFY = args.includes('--verify');
const waitFlag = args.indexOf('--wait');
const WAIT_MIN = waitFlag >= 0 ? Math.max(0, Number(args[waitFlag + 1] || 30)) : 0;
const profileFlag = args.indexOf('--profile');
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const profile = profileFlag >= 0 ? args[profileFlag + 1] : path.join(home, 'profiles', 'desktop');
const patchFile = path.join(profile, 'cordis.patch.yml');
const boardFile = path.join(home, 'focus-board', 'board.json');
const indexFile = path.join(here, '..', 'index.js');
// 计数落在旁路 jsonl，不写 board.actions：账本有 1.2 次/秒的整份回写，读改写它的 action
// 会跟那些写者互相覆盖（f-407 的教训）。jsonl 是追加写，不会互相踩。
const reloadLog = path.join(home, 'focus-board', 'reload-log.jsonl');

const fmt = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '—');

function logReload(entry) {
  try {
    fs.mkdirSync(path.dirname(reloadLog), { recursive: true });
    fs.appendFileSync(reloadLog, `${JSON.stringify({ at: Date.now(), ...entry })}\n`, 'utf8');
  } catch {
    // 记不上计数不该让重载本身失败
  }
}

function readBoard() {
  try {
    return JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  } catch {
    return null;
  }
}
function lastBoot(board) {
  const rows = (Array.isArray(board && board.actions) ? board.actions : []).filter((e) => e && e.type === 'plugin-boot');
  return rows.length ? rows[rows.length - 1] : null;
}

const failures = [];
const step = (ok, name, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(name);
};

// 1) 前置：patch 文件存在、插件是 link 进 profile 的
const patchExists = fs.existsSync(patchFile);
const pkg = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
})();
const deps = (pkg && pkg.dependencies) || {};
const linkDep = Object.entries(deps).find(([name, spec]) => /dsh-focus-board/.test(name) && String(spec).startsWith('link:'));
step(patchExists, 'profile patch 文件存在', patchFile);
step(Boolean(linkDep), 'dsh-focus-board 是 link: 进 profile 的', linkDep ? `${linkDep[0]} → ${linkDep[1]}` : '没找到 link 依赖');

// 2) 当前载入版本
const board = readBoard();
const boot = lastBoot(board);
let diskMtime = 0;
try {
  diskMtime = fs.statSync(indexFile).mtimeMs;
} catch {
  diskMtime = 0;
}
const bootMtime = Number((boot && boot.codeMtime) || 0);
step(Boolean(bootMtime), '有 plugin-boot 留痕（能判断载入版本）', boot ? `载入 ${fmt(bootMtime)}（action ${fmt(boot.at)}）` : '没有 plugin-boot');
const staleMin = bootMtime && diskMtime > bootMtime ? Math.max(1, Math.round((diskMtime - bootMtime) / 60000)) : 0;
console.log(`     磁盘 ${fmt(diskMtime)} · ${staleMin ? `落后 ${staleMin} 分钟，需要一次 recompose` : '已是磁盘这份'}`);

// --verify / --wait 的裁决码：有它就以它为准，别被后面「预演」那段覆盖掉。
let verdict = null;

// 2.5) --verify：只读闸门，别的脚本/条目直接看退出码
if (VERIFY) {
  const lastBootAt = Number((boot && boot.at) || 0);
  if (!bootMtime) {
    console.log(`VERDICT no-boot · 没有 plugin-boot 留痕，无法判断载入版本`);
    verdict = 1;
  } else if (staleMin > 0) {
    console.log(`VERDICT stale · 载入 ${fmt(bootMtime)} / 磁盘 ${fmt(diskMtime)} / 上次 boot ${lastBootAt ? fmt(lastBootAt) : '—'}`);
    verdict = 2;
  } else {
    console.log(`VERDICT fresh · 载入 ${fmt(bootMtime)} 与磁盘一致（上次 boot ${lastBootAt ? fmt(lastBootAt) : '—'}）`);
    verdict = 0;
  }
}

// 2.6) --wait：不触发，只等宿主自己重组合（实测约每小时一次）
if (WAIT_MIN > 0 && verdict !== 2 && !APPLY) {
  const startedAt = Date.now();
  const deadline = startedAt + WAIT_MIN * 60 * 1000;
  logReload({ type: 'reload-wait-started', minutes: WAIT_MIN, loaded: bootMtime, disk: diskMtime });
  let fresh = null;
  while (Date.now() < deadline) {
    const now = readBoard();
    const last = lastBoot(now);
    const codeMtime = Number((last && last.codeMtime) || 0);
    if (codeMtime >= diskMtime && diskMtime > 0) {
      fresh = last;
      break;
    }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], { timeout: 25000 });
  }
  const waitedMs = Date.now() - startedAt;
  if (fresh) {
    logReload({ type: 'reload-wait-succeeded', ms: waitedMs, loaded: Number(fresh.codeMtime || 0), disk: diskMtime });
    console.log(`\n等到了：载入 ${fmt(Number(fresh.codeMtime || 0))}（等了 ${Math.round(waitedMs / 1000)} 秒）`);
    verdict = 0;
  } else {
    logReload({ type: 'reload-wait-timeout', ms: waitedMs, loaded: bootMtime, disk: diskMtime });
    console.log(`\n${WAIT_MIN} 分钟内没有重组合。四个时间点：载入 ${fmt(bootMtime)} / 磁盘 ${fmt(diskMtime)} / 上次 boot ${fmt(Number((boot && boot.at) || 0))} / 已等 ${Math.round(waitedMs / 1000)} 秒`);
    verdict = 3;
  }
}

// 3) 代码能加载 + 关键测试（--check）
if (CHECK) {
  const syntax = spawnSync(process.execPath, ['--check', indexFile], { encoding: 'utf8', timeout: 60000 });
  step(syntax.status === 0, 'index.js 语法检查', (syntax.stderr || '').slice(0, 200));
  // machine-readonly（f-617）：机机页只读 —— 每次重载都顺手确认没长回「给人类派活」的按钮。
  // item-refs（f-785）：注释里引用的 f-N 要么在账本里且同题、要么是淘汰的历史号 ——
  // 这条只有对着真账本才判得准，所以放这里跑（每次重载一次，成本 <1s）。
  for (const t of ['native-prompt', 'injection-size', 'machine-prompt', 'machine-readonly', 'item-refs']) {
    const testFile = path.join(here, '..', 'test', `${t}.mjs`);
    if (!fs.existsSync(testFile)) continue;
    const run = spawnSync(process.execPath, [testFile], { encoding: 'utf8', timeout: 180000 });
    step(run.status === 0, `测试 test/${t}.mjs`, run.status === 0 ? '通过' : String(run.stderr || run.stdout || '').slice(0, 200));
  }
  // 引用对账（f-785）：真扫本仓 index.js / client.js / docs，引用的 f-N 要么在账本里且同题、
  // 要么是已淘汰的历史号。单测只验判据逻辑，这一步才验「此刻这棵树里有没有错号」。
  const refsFile = path.join(here, 'check-item-refs.mjs');
  if (fs.existsSync(refsFile)) {
    const refsRun = spawnSync(process.execPath, [refsFile], { encoding: 'utf8', timeout: 120000 });
    const firstLine = String(refsRun.stdout || refsRun.stderr || '').trim().split('\n')[0] || '';
    step(refsRun.status === 0, '引用对账 check-item-refs', firstLine.slice(0, 200));
  }
}

if (!APPLY) {
  if (!VERIFY && !WAIT_MIN) console.log('\n预演：没有改任何文件。真要生效跑 `--check --apply`（会 recompose，插件停启几秒）。');
  process.exitCode = verdict !== null ? verdict : failures.length ? 1 : 0;
} else {
  // 3.5) f-503 现场发现：profile 里的是**拷贝**（不是 link），仓库改完必须先同步过去，
  // 否则 recompose 成功也只是把**旧的**安装副本重新载入一遍 —— 今天一整天「提交了但不生效」
  // 的真正原因就是这个（载入 17:09:30 的副本里没有 ensureSuperSession，仓库 17:23:01 已有）。
  {
    const installed = path.join(profile, 'node_modules', 'dsh-focus-board');
    if (fs.existsSync(installed)) {
      for (const name of ['index.js', 'client.js', 'package.json']) {
        const from = path.join(here, '..', name);
        const to = path.join(installed, name);
        if (!fs.existsSync(from)) continue;
        const same = fs.existsSync(to) && fs.readFileSync(from, 'utf8') === fs.readFileSync(to, 'utf8');
        if (same) continue;
        if (fs.existsSync(to)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          fs.copyFileSync(to, `${to}.bak-sync-${stamp}`);
        }
        fs.copyFileSync(from, to);
        console.log(`     已同步 ${name} → profile（旧的一份留 .bak-sync-*）`);
      }
    }
  }

  // 4) 触发：**必须让 patch 内容变**。2026-11-06 实测：只改 mtime（utimes）不触发 recompose
  //（app-boot 对 patch 内容做 diff，没变化就跳过）；追加一行注释即可，无副作用、可回滚。
  const requestAt = Date.now();
  logReload({ type: 'reload-requested', loaded: bootMtime, disk: diskMtime, staleMin });
  const before = fs.readFileSync(patchFile, 'utf8');
  const marker = `# dsh-focus-board recompose trigger ${new Date().toISOString()}`;
  fs.appendFileSync(patchFile, `\n${marker}\n`, 'utf8');
  const after = fs.readFileSync(patchFile, 'utf8');
  step(after.startsWith(before), 'patch 原有内容未被改动（只追加一行注释）', '');
  console.log(`     已追加 trigger 注释到 ${patchFile}，等待新的 plugin-boot（最多 90s）…`);

  // 5) 等新的 plugin-boot（at 晚于触发时刻）
  const triggerAt = Date.now();
  let fresh = null;
  for (let i = 0; i < 45; i += 1) {
    const b = readBoard();
    const last = lastBoot(b);
    if (last && Number(last.at || 0) > triggerAt) {
      fresh = last;
      break;
    }
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},2000)'], { timeout: 5000 });
  }
  step(Boolean(fresh), '出现新的 plugin-boot（recompose 发生了）', fresh ? `载入 ${fmt(fresh.codeMtime)}（action ${fmt(fresh.at)}）` : '90s 内没有新 plugin-boot —— 可能 hmr 未启用，或 patch 监听没触发');
  if (fresh) {
    const behind = Number(fresh.codeMtime) && diskMtime > Number(fresh.codeMtime) ? Math.round((diskMtime - Number(fresh.codeMtime)) / 60000) : 0;
    step(behind === 0, '新载入的版本 = 磁盘这份', behind ? `仍落后 ${behind} 分钟` : '一致');
  }
  console.log(failures.length ? `\n${failures.length} 项不过：看上面 FAIL 行` : '\n全部通过：新代码已在不重启宿主的情况下生效');
  logReload({
    type: failures.length ? 'reload-failed' : 'reload-succeeded',
    ms: Date.now() - requestAt,
    loaded: Number((fresh && fresh.codeMtime) || bootMtime),
    disk: diskMtime,
    behind: fresh ? Math.max(0, Math.round((diskMtime - Number(fresh.codeMtime || 0)) / 60000)) : null,
  });
  process.exitCode = failures.length ? 1 : 0;
}
