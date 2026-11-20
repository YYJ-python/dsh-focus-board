/**
 * f-154 单测：灵魂 / 格言以 ~/.dsh/focus-board/outline.md 为唯一真相。
 *
 * 跑法：node test/outline-sections.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：DSH_HOME 先指临时目录，账本与大纲都写进去，跑完即弃。
 *
 * 修的是「两处各改一遍」：注入块与面板 payload 原来都读 index.js 里的 CREED / MAXIMS 常量，
 * outline.md 只是另一份手抄；现在文件优先、常量只做缺节兜底。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-outline-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-outline-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  parseOutlineSections as __parse,
  creedBlock as __creedBlock,
  outlinePayload as __payload,
  MAXIMS as __MAXIMS,
};
`,
  'utf8',
);
const { __parse, __creedBlock, __payload, __MAXIMS } = await import(copyPath.href);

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

const fixture = `# 焦点台大纲（测试）

## 灵魂（三条哲理）

**甲。** 说明甲。
判据：判据甲。

**乙。** 说明乙。
判据：判据乙。

## 名言大纲：BE WATER（李小龙）

> "Be formless, shapeless, like water. **Be water, my friend.**"

**拿来当做法：** 随形而变，容器换了就换形状。

## 格言（随身带着）

- **丙。** 说明丙（望月）。
* **丁。** 说明丁。

## 目标

（测试用）
`;
const outlinePath = path.join(fbDir, 'outline.md');
fs.writeFileSync(outlinePath, fixture, 'utf8');

// 1) 解析：两节、名字去句号、判据归上一条、- 与 * 都认
const parsed = __parse(fixture);
ok(parsed.creed.length === 2, '灵魂解析出 2 条');
ok(parsed.creed[0].name === '甲', '灵魂 name 去掉结尾句号');
ok(parsed.creed[0].judge === '判据甲。' && parsed.creed[1].judge === '判据乙。', '判据行归到各自上一条');
ok(parsed.maxims.length === 2, '格言解析出 2 条（- 与 * 都认）');
ok(parsed.maxims[1].name === '丁' && parsed.maxims[0].line.includes('望月'), '格言 name/说明正确');
ok(parsed.mottos.length === 1, '名言小节解析出 1 段');
ok(parsed.mottos[0].name === 'BE WATER（李小龙）', '名言标题去掉「名言大纲：」前缀');
ok(parsed.mottos[0].body.includes('Be water') && parsed.mottos[0].body.includes('随形而变'), '名言正文整段保留、引用号已剥');
ok(!parsed.mottos[0].body.includes('>'), '名言正文不带「>」');

// 2) 面板 payload：来自文件而不是常量
const payload = __payload();
ok(payload.sectionsFromFile === true, 'payload 标记「来自文件」');
ok(payload.creed.length === 2 && payload.creed[0].name === '甲', 'payload.creed 来自文件');
ok(payload.maxims.length === 2 && payload.maxims[0].name === '丙', 'payload.maxims 来自文件');
ok(payload.mottos.length === 1 && payload.mottos[0].name.includes('BE WATER'), 'payload.mottos 来自文件');

// 3) 每步注入块：带文件条目、不再带常量副本
const block = __creedBlock();
ok(block.includes('说明甲') && block.includes('说明丙（望月）'), '注入块带文件里的灵魂与格言');
ok(block.includes('整段引文') && block.includes('Be water'), '注入块带名言段（不是只躺在文件里）');
ok(block.includes('【焦点台信条') && block.includes('共 '), '注入块抬头是「信条」单列表（不分级）');
ok(!block.includes('太阳每天都是新的'), '注入块不再含代码常量里的旧格言');

// 4) 文件缺节：回退常量，提示词不空
fs.writeFileSync(outlinePath, '# 焦点台大纲\n\n## 目标\n只有目标，没有灵魂与格言\n', 'utf8');
const fallback = __payload();
ok(fallback.sectionsFromFile === false, '缺节时标记 fallback');
ok(fallback.maxims.length === __MAXIMS.length, '缺节时格言回退到常量');
ok(__creedBlock().includes('授人以鱼不如授人以渔'), '缺节时注入块仍有灵魂三条');

// 5) 坏格式：不抛、不产出脏条目
const bad = __parse('## 格言\n- 没有加粗\n**。** 无从取名\n## 灵魂\n**丙。** 无判据\n');
ok(bad.maxims.length === 0, '坏格式的格言不计入');
ok(bad.creed.length === 1 && bad.creed[0].judge === '', '缺判据的灵魂条目保留，判据为空');

console.log(process.exitCode ? `\n有失败（${pass} 通过）` : pass > 0 ? `\n全部通过（${pass} 断言）` : '\n没有断言');
