/**
 * f-719：一条命令做完语法检查（`npm run check`）。
 *
 * 为什么需要：`de536cc` 把 `scripts/sched-report.mjs` 写成未闭合模板串直接进了 HEAD，
 * 整条巡检链静默失效。提交前门禁（.githooks/pre-commit）拦暂存文件，这里给「全仓一次过」的入口。
 *
 * 跑法：node scripts/check-syntax.mjs
 * 退出码：0 全过；1 有文件语法错误（逐条打印 node --check 的原始报错）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const targets = ['index.js', 'client.js'].filter((f) => fs.existsSync(path.join(root, f)));
for (const dir of ['scripts', 'test']) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) continue;
  for (const name of fs.readdirSync(abs)) {
    if (/\.(mjs|js)$/.test(name)) targets.push(path.join(dir, name));
  }
}

let failed = 0;
for (const rel of targets) {
  try {
    execFileSync(process.execPath, ['--check', rel], { cwd: root, stdio: 'pipe' });
  } catch (error) {
    failed += 1;
    console.error(`✖ ${rel}`);
    const msg = String(error && (error.stderr || error.message || '')).trim();
    if (msg) console.error(msg.split('\n').slice(0, 6).join('\n'));
  }
}

if (failed) {
  console.error(`\n语法检查未通过：${failed}/${targets.length} 个文件有问题`);
  process.exit(1);
}
console.log(`node --check ok: ${targets.length} files`);
