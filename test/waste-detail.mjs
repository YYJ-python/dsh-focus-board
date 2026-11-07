/**
 * f-489 单测：空转明细环（谁在空转、哪一类、只留 20 条、写盘边界按并集并回）。
 *
 * 跑法：node test/waste-detail.mjs（DSH_HOME 指临时目录，不碰真账本）
 *
 * 背景：判据①要求有效轮次率 ≥80%，实测 62%（13/21）；而 waste 只有 rounds/noop 两个数，
 * 说清「这 8 次是谁」只能猜。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const src = fs.readFileSync(srcPath, 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-waste.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${src}\nexport { pushWasteNoop as __push, mergeWasteRecent as __merge, WASTE_RECENT_MAX as __max };\n`,
  'utf8',
);
const { __push, __merge, __max } = await import(copyPath.href);

let pass = 0;
const ok = (cond, name, detail) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  }
};

/* 1) 单条：noop 自增、lastNoopAt 跟着、明细带上 itemId 与 kind */
let waste = __push(undefined, {
  itemId: 'f-a', at: 1000, kind: 'no-write', idle: 1, sentAgoMin: 30, noteAgoMin: 45,
});
ok(waste.noop === 1 && waste.lastNoopAt === 1000, '首条：noop=1、lastNoopAt=at', JSON.stringify(waste));
ok(waste.recent.length === 1 && waste.recent[0].itemId === 'f-a', '明细记下是谁');
ok(waste.recent[0].kind === 'no-write', '明细记下哪一类', waste.recent[0].kind);

/* 2) 两类 kind 都能被记下来（no-scan 来自「扫描序号没跟上」） */
waste = __push(waste, { itemId: 'f-b', at: 2000, kind: 'no-scan', idle: 2 });
ok(waste.noop === 2, '第二条 noop=2');
ok(waste.recent.map((r) => r.kind).join(',') === 'no-write,no-scan', '两类 kind 并存', waste.recent.map((r) => r.kind).join(','));

/* 3) 环上限：25 条只留最后 20，且顺序按时间 */
for (let i = 0; i < 25; i += 1) {
  waste = __push(waste, { itemId: `f-x${i}`, at: 3000 + i, kind: 'no-write' });
}
ok(waste.recent.length === __max, `只留 ${__max} 条（实际 ${waste.recent.length}）`);
ok(waste.recent[waste.recent.length - 1].itemId === 'f-x24', '保留的是最新的那条');
ok(waste.recent[0].at > 2000, '最老的被挤掉了', String(waste.recent[0].at));

/* 4) 写盘边界：磁盘与内存两份明细按并集并回，重复样本只留一份 */
const merged = __merge(
  [{ itemId: 'f-a', at: 1000, kind: 'no-write' }, { itemId: 'f-c', at: 1500, kind: 'no-scan' }],
  [{ itemId: 'f-a', at: 1000, kind: 'no-write' }, { itemId: 'f-d', at: 1200, kind: 'no-write' }],
);
ok(merged.length === 3, '并集去重后 3 条（f-a 只留一份）', String(merged.length));
ok(merged.map((r) => r.itemId).join(',') === 'f-a,f-d,f-c', '按时间排序', merged.map((r) => r.itemId).join(','));
ok(__merge(undefined, undefined).length === 0, '两边都没有 → 空数组（不写垃圾）');
ok(__merge([{ itemId: '' }], []).length === 0, '没有 itemId 的样本被丢掉');

/* 5) 静态落点：noop 分支真的用了它，报告真的读它 */
ok(/pushWasteNoop\(board\.sched\.waste, \{/.test(src), 'noop 分支调用 pushWasteNoop');
// f-621：这条原本钉的是两分类旧表达式，f-563（note-only）与 f-620（换会话不判 no-scan）之后
// 表达式合法地变了，旧断言就永远红 —— 静态断言要钉「语义」而不是某一次写法的字面。
// 语义三条：① 序号没前进才判 no-scan；② 只改 note 是 note-only（不许洗白成有进展）；
// ③ 换了会话时序号回落不算 no-scan（f-620）。
ok(/generation < lastGeneration \? 'no-scan'/.test(src), 'kind：序号没前进才判 no-scan');
ok(/'note-only'/.test(src), 'kind：只写 note 记为 note-only');
ok(/!sessionSwitched && generation < lastGeneration/.test(src), 'kind：换过会话时不判 no-scan（f-620）');
const report = fs.readFileSync(new URL('../scripts/sched-report.mjs', import.meta.url), 'utf8');
ok(/空转明细/.test(report), 'sched-report 打出空转明细');

console.log(`\n${pass} passed`);
