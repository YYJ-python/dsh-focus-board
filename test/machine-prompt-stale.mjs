/**
 * f-239 单测：宿主还没载入新代码时，机机提示词要说清「现在验不出结果」。
 *
 * 来由（2026-11-06 实测）：一天里 6 个提交躺在磁盘上没被载入，机机每轮仍在「验证修复效果」，
 * 读到的全是旧行为（例如 21 条/小时，其实新闸门根本没生效），一轮轮空转。
 *
 * 跑法：node test/machine-prompt-stale.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-staleenv-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-stale-${Date.now()}.mjs`, tmp);
// 副本比原文件 mtime 新 → BOOT_CODE_MTIME 之后把副本 mtime 往后拨，制造「落后」
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { machinePrompt as __mp, refreshCodeStale as __refresh };\n`, 'utf8');
const { __mp, __refresh } = await import(copy.href);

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

const item = { id: 'f-1', title: '测试条目', intent: '验证', rounds: 1, plan: [{ title: '做点事', state: 'doing' }] };

// 1）一致时：不该出现「旧代码」警示
const fresh = __mp(item);
ok(!fresh.includes('宿主载入的还是旧代码'), '代码一致时不加环境警示');

// 2）把副本 mtime 往后拨 30 分钟 → 制造落后，刷新后提示词必须带警示
const future = new Date(Date.now() + 30 * 60 * 1000);
fs.utimesSync(copy, future, future);
const staleMin = __refresh();
const stale = __mp(item);
ok(staleMin >= 29 && staleMin <= 31, `落后分钟数算得对（${staleMin}）`);
ok(stale.includes('宿主载入的还是旧代码'), '落后时提示词出现环境警示');
ok(stale.includes('只能写成「代码已提交、待重载」'), '警示里给了正确写法');
ok(stale.length > fresh.length, '警示是加在提示词里，而不是替换掉原内容');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed`);
