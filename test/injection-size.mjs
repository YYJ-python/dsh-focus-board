/**
 * f-263 单测：每步固定注入必须短，而信息不许丢。
 *
 * 背景（2026-11-06 实测，真账本 + 真 outline.md）：
 *   RULES 7219 字、outline 1785、grants 1361、open-items 952、lessons 832、tools 674
 *   合计 12823 字，每一步请求都带一遍 —— 望月问「规则每一条提示词都发了」。
 * 做法：规则段改成 31 条各一句（RULES_COMPACT），全文留在 RULES_FULL 用 brief 按需取；
 *   outline 段用紧凑守则；授权段按类目归并、逐条只列要停下的。
 *
 * 跑法：node test/injection-size.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-size-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-size-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { RULES_COMPACT as __rules, RULES_FULL as __rulesFull, briefAction as __brief, creedBlock as __creed };
`,
  'utf8',
);
const { __rules, __rulesFull, __brief, __creed } = await import(copyPath.href);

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

// f-991：每步只发 10 条核心（不再有「按需编号」那一半，全文用 brief 取）。
// 判据：核心 10 条编号固定、不重复；全文比注入段长得多。
const numbered = __rules.split('\n').filter((line) => /^\d+\.\s/.test(line));
const core = numbered.map((line) => Number(String(line).match(/^(\d+)\./)[1]));
const EXPECT_CORE = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
ok(JSON.stringify(core) === JSON.stringify(EXPECT_CORE), `核心 ${EXPECT_CORE.length} 条且编号固定（实际 ${core.join(',')}）`);
ok(core.length === new Set(core).size && core.length >= 10, `核心 ${core.length} 条且不重复（实际 ${core.join(',')}）`);
ok(core.length === new Set(core).size && core.length >= 10, );
ok(__rules.length < 1000, `规则段压缩到 1000 字以内（实际 ${__rules.length}）`);
ok(__rulesFull.length > __rules.length * 2, `全文仍在（${__rulesFull.length} 字），只是不进每步注入`);
ok(__brief({ topic: 'rules' }).text === __rulesFull.split('望月').join('用户'), 'focus brief topic=rules 取到全文');

// 紧凑守则：每轮开头那段必须够短
const compact = __creed(undefined, { compact: true });
ok(compact.length < 500, `紧凑守则 < 500 字（实际 ${compact.length}）`);
ok(compact.includes('机不找人'), '紧凑守则保留「机不找人」');
ok(!compact.includes('授人以鱼不如授人以渔'), '紧凑守则不再重复信条全文');

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
