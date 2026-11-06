/**
 * f-155 单测：「加一句语录」的落地通道 = outline append（幂等 + 备份 + 留痕）。
 *
 * 跑法：node test/outline-append.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：DSH_HOME 先指临时目录，账本与大纲都写进去，跑完即弃。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-outline-append-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
const fbDir = path.join(home, 'focus-board');
fs.mkdirSync(fbDir, { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-outline-append-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  appendOutlineEntry as __append,
  parseOutlineSections as __parse,
  outlinePayload as __payload,
  loadBoard as __load,
  OUTLINE_APPEND_RE as __re,
};
`,
  'utf8',
);
const { __append, __parse, __payload, __load, __re } = await import(copyPath.href);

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
const fixture = `# 焦点台大纲（测试）

## 灵魂（三条哲理）

**甲。** 说明甲。
判据：判据甲。

## 格言（随身带着）

- **乙。** 说明乙。
- **丙。** 说明丙。

## 目标

（测试用）
`;
fs.writeFileSync(outlinePath, fixture, 'utf8');

// 1) 追加一条格言：落到格言节、解析能读到
const first = __append({ section: 'maxim', name: '测试格言', line: '这是测试用的说明。', source: 'test' });
ok(first.ok && first.existed === false, '首次追加成功且不是 existed');
const text1 = fs.readFileSync(outlinePath, 'utf8');
ok(text1.includes('- **测试格言。** 这是测试用的说明。'), '文件里出现标准格式的格言条目');
ok(__parse(text1).maxims.length === 3, '解析出的格言从 2 变 3');

// 2) 同名再来一次（带句号与空格）：不重复写，文件字节不变
const second = __append({ section: 'maxim', name: ' 测试格言。 ', line: '换一种说法也不该写进去', source: 'test' });
ok(second.ok && second.existed === true, '同名归一后返回 existed');
ok(fs.readFileSync(outlinePath, 'utf8') === text1, '幂等：重复追加不改变文件');

// 3) 追加灵魂：带判据，解析能读到判据
const third = __append({ section: 'creed', name: '测试灵魂', line: '说明灵魂。', judge: '判据灵魂。', source: 'test' });
ok(third.ok && third.existed === false, '追加灵魂成功');
const parsed3 = __parse(fs.readFileSync(outlinePath, 'utf8'));
ok(parsed3.creed.length === 2 && parsed3.creed[1].judge === '判据灵魂。', '灵魂条目与判据都落进文件');

// 4) 写前备份：两次真实写入 → 至少两个 .bak
const baks = fs.readdirSync(fbDir).filter((f) => f.startsWith('outline.md.bak-'));
ok(baks.length >= 2, `写前留了备份（${baks.length} 个 .bak）`);

// 5) 留痕：board.actions 有 outline-appended
const actions = (__load().actions || []).filter((a) => a.type === 'outline-appended');
ok(actions.length === 2 && actions[0].section === 'maxim' && actions[1].section === 'creed', 'board.actions 留痕两条（节名正确）');

// 6) 缺 name：拒绝而不是写脏数据
const bad = __append({ section: 'maxim', line: '没有名字' });
ok(bad.ok === false, '缺 name 被拒绝');

// 7) 文件不存在：先用兜底常量落一份完整大纲，再追加（不丢灵魂三条）
const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-outline-seed-'));
process.env.DSH_HOME = home2;
const seeded = __append({ section: 'maxim', name: '种子后的新句', line: '说明。' });
ok(seeded.ok && seeded.existed === false, '没有大纲文件时也能追加');
const seededPayload = __payload();
ok(seededPayload.creed.length === 3, '种子文件保留灵魂三条');
ok(seededPayload.maxims.length === 13, '种子文件 = 12 条兜底格言（含 BE WATER）+ 新加的 1 条');
ok(seededPayload.sectionsFromFile === true, 'payload 读的是种子文件');

// 8) 语料路由：命中「加到大纲/加一句语录」，不误伤「再加一条规则」
const shouldHit = [
  '你帮我在焦点台大纲中新增如下：举一反三',
  '加到大纲：时间就是生命',
  '加一句语录：欲速则不达',
  '大纲里再加一条格言',
];
const shouldMiss = ['再加一条规则：所有 SQL 必须带 WHERE', '把这条经验加到 lessons 里', '大纲页的样式再调一下'];
ok(shouldHit.every((s) => __re.test(s)), '四种「加到大纲」说法都命中');
ok(shouldMiss.every((s) => !__re.test(s)), '普通需求不被劫走');

console.log(pass > 0 ? `\n全部通过（${pass} 断言）` : '\n没有断言');
