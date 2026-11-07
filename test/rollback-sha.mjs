/**
 * f-511 单测：回滚口径里的 revert 参数必须是 commit sha。
 *
 * 实测：f-182 的 rollback 写成 `git -C superassets revert --no-edit v2026.11.06.9`
 * （拿 tag 当参数），doctor 只看「有没有填 rollback」就放行了，真出事时执行不了。
 *
 * 跑法：node test/rollback-sha.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rbsha-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-rbsha-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { rollbackShaProblem as __p };\n`, 'utf8');
const { __p } = await import(copy.href);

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

ok(__p('git -C superassets revert --no-edit v2026.11.06.9') === 'v2026.11.06.9', 'tag 当参数 → 报出来');
ok(__p('git revert a2e8015') === '', '真 sha → 通过');
ok(__p('git revert --no-edit a2e8015') === '', '带 --no-edit 的真 sha → 通过');
ok(__p('git revert -m 1 0b4c75f') === '', '-m 1 合并回滚 → 通过');
ok(__p('DROP TABLE backup.x') === '', '非 revert 写法不误判');
ok(__p('') === '', '空值不报（另有 done-no-rollback 管）');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
