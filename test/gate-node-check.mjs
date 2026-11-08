/**
 * f-719 单测：提交前门禁（.githooks/pre-commit）必须真的拦住语法错误。
 *
 * 背景：`de536cc` 把 `scripts/sched-report.mjs` 写成未闭合模板串，直接进了 HEAD ——
 * 整条巡检链静默失效。这里不去断言「钩子文件存在」（那只是形式），而是在临时 git 仓库里
 * **真的跑一次 `git commit`**，看它拦不拦得住。
 *
 * 判据：
 *   ① 暂存一个语法错误的 .mjs → `git commit` 返回非 0，输出含「node --check 未通过」；
 *   ② 把它改对再提交 → 成功；
 *   ③ 只暂存非 js 文件（如 .md）→ 不被拦；
 *   ④ 本仓库的 `core.hooksPath` 指向 `.githooks`（否则钩子是摆设）。
 *
 * 跑法：node test/gate-node-check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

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

const repoRoot = process.cwd();
const hookSrc = path.join(repoRoot, '.githooks', 'pre-commit');

// ④ 本仓钩子已启用
{
  let hooksPath = '';
  try {
    hooksPath = execFileSync('git', ['config', 'core.hooksPath'], { encoding: 'utf8' }).trim();
  } catch {
    hooksPath = '';
  }
  ok(fs.existsSync(hookSrc), '钩子文件存在', hookSrc);
  ok(hooksPath === '.githooks', 'core.hooksPath 指向 .githooks', hooksPath || '(空)');
}

// 临时仓库里真跑 git commit
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-hook-'));
const git = (...args) =>
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: tmp,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });

execFileSync('git', ['init', '-q'], { cwd: tmp });
fs.mkdirSync(path.join(tmp, '.githooks'), { recursive: true });
fs.copyFileSync(hookSrc, path.join(tmp, '.githooks', 'pre-commit'));
execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: tmp });

// ① 语法错误必须被拒
fs.writeFileSync(path.join(tmp, 'bad.mjs'), 'export const x = `未闭合的模板串\n', 'utf8');
git('add', 'bad.mjs');
const bad = git('commit', '-m', 'should fail');
ok(bad.status !== 0, '语法错误：提交被拒', `status=${bad.status}`);
ok(/node --check 未通过/.test(`${bad.stderr}${bad.stdout}`), '语法错误：输出说清是 node --check 未过', `${bad.stderr}`.slice(0, 200));

// ② 修好后能提交
fs.writeFileSync(path.join(tmp, 'bad.mjs'), 'export const x = `ok`\n', 'utf8');
git('add', 'bad.mjs');
const good = git('commit', '-m', 'should pass');
ok(good.status === 0, '语法正确：提交通过', `${good.stderr}`.slice(0, 200));

// ③ 非 js 文件不被拦
fs.writeFileSync(path.join(tmp, 'note.md'), '# 只是文档\n', 'utf8');
git('add', 'note.md');
const doc = git('commit', '-m', 'doc only');
ok(doc.status === 0, '只暂存 .md：不被拦', `${doc.stderr}`.slice(0, 200));

console.log(`\n${pass} passed`);
