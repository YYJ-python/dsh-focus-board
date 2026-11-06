/**
 * f-229 单测：会话标题取「最新一条人类提示词」的首行（不调 LLM、纯函数）。
 *
 * 为什么值得一条测试：标题取词是纯字符串规则，边界很多（插件注入前缀、Markdown、
 * 中英文长度、空行）——写错不会报错，只会让标题栏出现「【自动推进】…」或半句话，
 * 人只会觉得"标题怪"，不会想到是这里。
 *
 * 跑法：node test/title-latest-prompt.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-title-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-title-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { latestPromptTitle as __title };
`,
  'utf8',
);
const { __title } = await import(copyPath.href);

const cases = [
  ['把账本改成最新提示词优先', '把账本改成最新提示词优先'],
  ['【自动推进】继续推进焦点 f-1', '继续推进焦点 f-1'],
  ['【重新判断】f-201 再看一次', 'f-201 再看一次'],
  ['## 二级标题当标题', '二级标题当标题'],
  ['- 列表项也要去掉短横', '列表项也要去掉短横'],
  ['第一行\n第二行不该出现', '第一行'],
  ['\n\n  只有第三行有字  \n', '只有第三行有字'],
  ['', ''],
  ['   \n  \n', ''],
  ['`code` 内联反引号去掉', 'code 内联反引号去掉'],
];

const bad = [];
for (const [input, expected] of cases) {
  const got = __title(input);
  if (got !== expected) bad.push(`latestPromptTitle(${JSON.stringify(input)}) = ${JSON.stringify(got)}，期望 ${JSON.stringify(expected)}`);
}

// 中文按 24 字裁、英文按 42 字裁，都要带省略号
const cjkLong = '一'.repeat(40);
const cjkGot = __title(cjkLong);
if (!(cjkGot.endsWith('…') && Array.from(cjkGot).length === 25)) {
  bad.push(`中文超长应裁到 24 字 + 省略号，实际 ${JSON.stringify(cjkGot)}`);
}
const asciiLong = 'a'.repeat(80);
const asciiGot = __title(asciiLong);
if (!(asciiGot.endsWith('…') && Array.from(asciiGot).length === 43)) {
  bad.push(`英文超长应裁到 42 字 + 省略号，实际 ${JSON.stringify(asciiGot)}`);
}

if (bad.length) {
  console.error('❌ f-229 标题取词断言失败：');
  for (const item of bad) console.error('   -', item);
  process.exit(1);
}
console.log(`✅ f-229 标题取词：${cases.length} 组前缀/换行/空值 + 中英文截断共 ${cases.length + 2} 条断言全过`);
