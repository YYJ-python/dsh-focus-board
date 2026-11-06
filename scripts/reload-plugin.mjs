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
const profileFlag = args.indexOf('--profile');
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const profile = profileFlag >= 0 ? args[profileFlag + 1] : path.join(home, 'profiles', 'desktop');
const patchFile = path.join(profile, 'cordis.patch.yml');
const boardFile = path.join(home, 'focus-board', 'board.json');
const indexFile = path.join(here, '..', 'index.js');

const fmt = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '—');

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

// 3) 代码能加载 + 关键测试（--check）
if (CHECK) {
  const syntax = spawnSync(process.execPath, ['--check', indexFile], { encoding: 'utf8', timeout: 60000 });
  step(syntax.status === 0, 'index.js 语法检查', (syntax.stderr || '').slice(0, 200));
  for (const t of ['native-prompt', 'injection-size', 'machine-prompt']) {
    const testFile = path.join(here, '..', 'test', `${t}.mjs`);
    if (!fs.existsSync(testFile)) continue;
    const run = spawnSync(process.execPath, [testFile], { encoding: 'utf8', timeout: 180000 });
    step(run.status === 0, `测试 test/${t}.mjs`, run.status === 0 ? '通过' : String(run.stderr || run.stdout || '').slice(0, 200));
  }
}

if (!APPLY) {
  console.log('\n预演：没有改任何文件。真要生效跑 `--check --apply`（会 recompose，插件停启几秒）。');
  process.exitCode = failures.length ? 1 : 0;
} else {
  // 4) 触发：**必须让 patch 内容变**。2026-11-06 实测：只改 mtime（utimes）不触发 recompose
  //（app-boot 对 patch 内容做 diff，没变化就跳过）；追加一行注释即可，无副作用、可回滚。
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
  process.exitCode = failures.length ? 1 : 0;
}
