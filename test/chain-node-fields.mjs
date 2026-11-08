/**
 * f-785 单测：因果链节点必须能看出「处理到哪一步」。
 *
 * 来由（望月 2026-11-08）：「因果链的第一个焦点往往就是人类发起的需求……人类可以清晰地
 * 知道自己关心的处理到什么程度了」。原来节点只有 id/title/status/lane/origin/progress，
 * 人点开链还得逐条翻条目才知道差什么。
 *
 * 判据：node 带 next / stall / stallNote / lastConclusion / hasArtifact，且都从条目现成
 * 字段取（不推断）；没有就是空，不编造。
 *
 * 跑法：node test/chain-node-fields.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-chainnode-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-chainnode-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { chainNodeOf as __node };
`,
  'utf8',
);
const { __node } = await import(copyPath.href);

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

// 1) 一个「正在办、有下一步、没产物」的条目
const doing = __node({
  id: 'f-1',
  title: '把某个页面修到绿',
  status: 'doing',
  lane: 'auto',
  origin: 'human',
  next: '先跑 audit:all，再把失败项逐个修',
  plan: [
    { title: 'a', state: 'done' },
    { title: 'b', state: 'todo' },
  ],
});
ok(doing.next.includes('audit'), 'next 带上（人一眼能看出这一步要做什么）');
ok(doing.stall === '' && doing.stallNote === '', '没有卡点就留空，不编造');
ok(doing.lastConclusion === '', '还没收尾就没有结论');
ok(doing.hasArtifact === false, '没有产物 hasArtifact=false');
ok(doing.progress.done === 1 && doing.progress.total === 2, '进度仍然保留（1/2）');

// 2) 卡住的条目：stall 是对象 {owner, note} —— 不能渲染成 [object Object]
const blocked = __node({
  id: 'f-2',
  title: '生产写要人签字',
  status: 'blocked',
  stall: { owner: 'human', note: '等一次授权' },
  stallNote: '等 g-3 授权落地',
  next: '授权到了就执行 update',
});
ok(blocked.stall === '等一次授权', 'stall 对象取 note（不是 [object Object]）', blocked.stall);
ok(blocked.stallNote === '等 g-3 授权落地', 'stallNote 原样带上');
ok(blocked.next.includes('授权到了'), '卡住也保留 next（人知道解锁后干什么）');

// 3) 收尾条目：带结论 + 有产物
const done = __node({
  id: 'f-3',
  title: '修完了',
  status: 'done',
  conclusion: '  修完并回读：\n  12/12 通过，commit abc1234  ',
  artifacts: [{ path: 'docs/x.md' }],
});
ok(done.lastConclusion.startsWith('修完并回读'), '结论去空白后带前 80 字', done.lastConclusion);
ok(!done.lastConclusion.includes('\n'), '结论单行化（面板一行显示）');
ok(done.hasArtifact === true, 'artifacts 非空 → hasArtifact=true');

// 4) artifact 单字段也算有产物
ok(__node({ id: 'f-4', artifact: 'docs/y.md' }).hasArtifact === true, 'artifact 字段也认');
ok(__node({ id: 'f-5', artifacts: [] }).hasArtifact === false, '空数组不算有产物');

// 5) 长文本截断（面板一行，不刷屏）
const long = __node({
  id: 'f-6',
  title: 'x'.repeat(200),
  next: '下一步'.repeat(100),
  conclusion: '结论'.repeat(200),
  stallNote: '卡点'.repeat(100),
});
ok(long.title.length <= 40, `标题截到 40 字（${long.title.length}）`);
ok(long.next.length <= 120, `next 截到 120 字（${long.next.length}）`);
ok(long.lastConclusion.length <= 80, `结论截到 80 字（${long.lastConclusion.length}）`);
ok(long.stallNote.length <= 120, `stallNote 截到 120 字（${long.stallNote.length}）`);

// 6) 空条目不许抛错（图里可能有半截数据）
const empty = __node({});
ok(empty && empty.next === '' && empty.hasArtifact === false, '空对象也能安全成节点');

// 7) 源码级断言：graph 的节点映射真的走 chainNodeOf（别只在单测里好使）
const src = fs.readFileSync(srcPath, 'utf8');
ok(/\.map\(\(item\) => chainNodeOf\(item\)\)/.test(src), 'graph 节点映射用的是 chainNodeOf');

// 8) 面板侧：链节点那行真的把「下一步/卡点/产物」画出来，而且说明文案与规则一致
const clientSrc = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
ok(/chainStepText\(row\)/.test(clientSrc), '面板链节点渲染 chainStepText');
ok(/row\.hasArtifact/.test(clientSrc), '面板用 hasArtifact 画「有产物」');
ok(!/全收尾的链不占版面/.test(clientSrc), '说明文案不再说「全收尾不占版面」（人发起的链一直留着）');

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed`);
