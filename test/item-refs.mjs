/**
 * f-785 单测：注释/文档里引用的 f-N 必须真在账本里，而且对得上题。
 *
 * 来由：因果链这块的实现被注释记成 f-770 / f-771，而账本里那两条是「财务看板透视表」
 * 与「查清半途而废的看板是哪个页」—— 追到底第一步就断号，以前没有任何判据。
 *
 * 探针口径的校准过程也写在这里（别退回「只比标题」）：
 *   只用标题做 2-gram 比对 → 152 条「可疑」里 0 条命中标题，但其中 151 条的结论/备注/意图
 *   命中；说明注释讲的是「这条改了什么」，要比 title + conclusion + notes + intent 才准。
 *
 * 跑法：node test/item-refs.mjs
 */
import { judgeRefs } from '../scripts/check-item-refs.mjs';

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

const items = new Map([
  ['f-770', { id: 'f-770', title: '半途而废的财务看板是哪一页', conclusion: '透视表看板首屏不查询，补 fetchPivot', notes: [] }],
  ['f-785', { id: 'f-785', title: '因果链节点只有标题和状态', conclusion: '链节点补下一步/卡点/结论；注释里 f-770/f-771 是错号', notes: [] }],
  ['f-236', { id: 'f-236', title: '今天焦点台的自动化 token 用量大增', conclusion: '两个只增不减的计数会互相覆盖', notes: [{ text: '只增不减' }] }],
]);

// 1) 号在账本里、且这句说明与条目的结论/备注同题 → 不算可疑
const good = judgeRefs([{ id: 'f-236', file: 'index.js', line: 286, text: '// f-236：两个「只增不减」的计数也必须从磁盘并回来' }], items);
ok(good.offTopic.length === 0, '比结论/备注也算同题（光看标题会误报）');
ok(good.future.length === 0 && good.pruned.length === 0, '存在且同题：不进任何可疑桶');

// 2) 号在账本里、但说明与这颗条目完全不是一回事 → 可疑（就是 f-770 被当成因果链那种）
const wrong = judgeRefs([{ id: 'f-770', file: 'index.js', line: 9, text: '* f-770：因果链的「人工隐藏」入口，只有人点才会写。' }], items);
ok(wrong.offTopic.length === 1, '错号（拿财务看板当因果链）被判可疑', JSON.stringify(wrong.offTopic));

// 3) 同一句改成真号 → 不再可疑
const fixed = judgeRefs([{ id: 'f-785', file: 'index.js', line: 9, text: '* f-785：因果链的「人工隐藏」入口，只有人点才会写。' }], items);
ok(fixed.offTopic.length === 0, '换成真号后放行');

// 4) 账本里从来没有的号（比现有最大号还大）→ 可疑
const future = judgeRefs([{ id: 'f-9999', file: 'index.js', line: 1, text: '// f-9999：未来才会有的条目' }], items);
ok(future.future.length === 1 && future.future[0].maxId === 785, '写大了的号被判「从来没有」');

// 5) 早被淘汰的历史号（≤ 最大号但账本里没了）→ 不报，只计数
const pruned = judgeRefs([{ id: 'f-60', file: 'index.js', line: 607, text: '// seen：同 id 取 seq 大的（f-60 的口径）' }], items);
ok(pruned.pruned.length === 1 && pruned.future.length === 0 && pruned.offTopic.length === 0, '淘汰的历史号单独计数，不当错误');

// 6) 混在一起：三类各归各位
const mixed = judgeRefs(
  [
    { id: 'f-236', file: 'a.js', line: 1, text: '// f-236：只增不减的计数' },
    { id: 'f-770', file: 'a.js', line: 2, text: '// f-770：因果链节点' },
    { id: 'f-9999', file: 'a.js', line: 3, text: '// f-9999：还没建的条目' },
    { id: 'f-60', file: 'a.js', line: 4, text: '// f-60：seq 口径' },
  ],
  items,
);
ok(mixed.total === 4, `引用总数 4（实际 ${mixed.total}）`);
ok(mixed.offTopic.length === 1 && mixed.future.length === 1 && mixed.pruned.length === 1, '四类各归各位（1 同题未报 3 进各自桶）');

// 7) 条目正文是全空（半截数据）→ 不误报，也不能抛错
const blank = judgeRefs([{ id: 'f-770', file: 'a.js', line: 1, text: '// 随便一句话' }], new Map([['f-770', { id: 'f-770', title: '' }]]));
ok(blank.offTopic.length === 0, '条目正文全空时跳过比对（不拿空标题刷报警）');

console.log(`\n${pass} passed`);
