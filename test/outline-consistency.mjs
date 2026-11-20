/**
 * f-156 单测：大纲「文件 vs 注入」漂移能自己报出来，面板与 brief 用同一判据。
 *
 * 跑法：node test/outline-consistency.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：DSH_HOME 先指临时目录，跑完即弃。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-outline-drift-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-outline-drift-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  outlinePayload as __payload,
  outlineDriftOf as __drift,
  outlineSeedText as __seed,
  briefAction as __brief,
  CREED as __CREED,
  MAXIMS as __MAXIMS,
};
`,
  'utf8',
);
const { __payload, __drift, __seed, __brief, __CREED, __MAXIMS } = await import(copyPath.href);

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

const outlinePath = path.join(fbDir, 'outline.md');
const seed = __seed();
fs.writeFileSync(outlinePath, seed, 'utf8');

// 1) 正常：文件就是注入来源，没有漂移，brief 不加噪音
const full = __payload();
ok(full.drift.fromFile === true, '文件完整时 fromFile=true');
ok(full.drift.missingInFile.length === 0, '文件完整时没有「文件里找不到」的条目');
ok(full.drift.fallbackSections.length === 0, '文件完整时没有缺节兜底');
ok((full.maxims || []).length === 0 && (full.creed || []).length > 0, '信条-only 时 payload 不再用旧格言常量补一遍（面板不重复）');
ok(__brief().text.includes('[大纲漂移]') === false, '正常时 brief 不出现漂移提示');

// 2) 删掉一条：这一条会从注入里消失 → 漂移必须点名（信条是 N. 编号格式）
const missingName = __MAXIMS[0].name;
const withoutOne = seed
  .split(/\r?\n/)
  .filter((line) => !line.includes(missingName))
  .join('\n');
fs.writeFileSync(outlinePath, withoutOne, 'utf8');
const partial = __payload();
ok(partial.drift.missingInFile.length === 1, '少一条 → missingInFile 恰好 1 条');
ok(partial.drift.missingInFile[0].includes(missingName), `missingInFile 点名了「${missingName}」`);
ok(__brief().text.includes('[大纲漂移]') && __brief().text.includes(missingName), 'brief 带漂移提示且点名缺的那条');
ok(partial.drift.counts.total === __CREED.length + __MAXIMS.length - 1, '注入也确实少了这一条（不是假报警）');

// 3) 一条都没解析到：注入回退常量，但要明确说是兜底
fs.writeFileSync(outlinePath, '# 焦点台大纲\n\n## 目标\n\n只有目标\n', 'utf8');
const fallback = __payload();
ok(fallback.drift.fromFile === false, '缺节时 fromFile=false');
ok(fallback.drift.fallbackSections.join(',') === 'creed', '没有可解析条目时标成 fallback');
ok(fallback.creed.length === __CREED.length && fallback.maxims.length === __MAXIMS.length, '兜底时注入仍是完整的常量');
ok(__brief().text.includes('文件缺节'), 'brief 说明是代码兜底');

// 4) 纯函数直接喂文本，结论一致
ok(__drift(seed).missingInFile.length === 0, '__drift(完整文本) 无漂移');
ok(__drift('## 格言\n- **只有一条。** 说明\n').fallbackSections.length === 0, '有一条可解析就不算缺节');
ok(__drift('## 格言\n- **只有一条。** 说明\n').missingInFile.length === __CREED.length + __MAXIMS.length, '常量里那些条目全部会被漂移点名');

console.log(process.exitCode ? `\n有失败（${pass} 通过）` : pass > 0 ? `\n全部通过（${pass} 断言）` : '\n没有断言');
