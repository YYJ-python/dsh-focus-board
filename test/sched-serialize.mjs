/**
 * f-483 单测：同目标串行（两个 agent 不许同时改同一个文件）。
 *
 * 跑法：node test/sched-serialize.mjs
 * 约定：DSH_HOME 指临时目录，不碰真账本；只测纯函数 + 派发循环的静态落点。
 *
 * 背景：2026-11-07 一天里 `plugins/dsh-focus-board/index.js` 被 10 次提交改动（55 分钟），
 * 造成 3 次实际事故（改动被别人的 git add -A 带走 / 测试被他人改动弄红 / 重载永远追不上磁盘）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-serialize-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const src = fs.readFileSync(srcPath, 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-serialize.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${src}\nexport { targetKeysOf as __keys, firstClashingTarget as __clash };\n`,
  'utf8',
);
const { __keys, __clash } = await import(copyPath.href);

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

const item = (id, extra = {}) => ({ id, title: `活 ${id}`, next: '做掉', status: 'open', ...extra });

/* 1) 目标键：同仓同文件 → 同键；不同文件 → 不同键；没路径 → 空 */
const a = item('f-a', { title: '改 plugins/dsh-focus-board/index.js 的保存逻辑' });
const b = item('f-b', { next: '在 dsh-focus-board 里再改一次 index.js（补测试）' });
const c = item('f-c', { title: '改 superportal/src/App.vue 的侧栏宽度' });
const d = item('f-d', { title: '梳理一下文档，不改代码' });

const ka = __keys(a);
const kb = __keys(b);
const kc = __keys(c);
const kd = __keys(d);
ok(ka.includes('dsh-focus-board:index.js'), 'index.js 归一到 dsh-focus-board:index.js');
ok(kb.includes('dsh-focus-board:index.js'), '同仓的另一条也是同一个键');
ok(ka.some((k) => kb.includes(k)), '两条会改同一文件 → 键相同（会被串行）');
ok(kc.includes('superportal:app.vue'), 'App.vue → superportal:app.vue');
ok(!kc.some((k) => ka.includes(k)), '不同文件 → 键不同（不互相挡）');
ok(kd.length === 0, '没有文件路径 → 空键（不加锁，不误伤）');

/* 2) 冲突判定：占住 → 撞；同一条目 → 不撞；空 busy → 不撞 */
ok(__clash(b, new Map([['dsh-focus-board:index.js', 'f-a']])).clash === 'dsh-focus-board:index.js', '被 f-a 占着 → f-b 撞上');
ok(__clash(a, new Map([['dsh-focus-board:index.js', 'f-a']])).clash === '', '同一个条目自己占的不算撞');
ok(__clash(b, new Map()).clash === '', '没有在途 → 不撞');
ok(__clash(c, new Map([['dsh-focus-board:index.js', 'f-a']])).clash === '', '不同文件互不影响');

/* 3) 模拟一次派发：同文件两条只派一条；下一轮（在途清空）另一条照常派 */
const busy = new Map();
const dispatched = [];
for (const candidate of [a, b]) {
  const { keys, clash } = __clash(candidate, busy);
  if (clash) continue;
  dispatched.push(candidate.id);
  for (const key of keys) busy.set(key, candidate.id);
}
ok(dispatched.length === 1 && dispatched[0] === 'f-a', `同一 tick 只派第一条（实派 ${dispatched.join(',')}）`);
const nextTick = [];
for (const candidate of [a, b]) {
  const { keys, clash } = __clash(candidate, new Map());
  if (clash) continue;
  nextTick.push(candidate.id);
  for (const key of keys) new Map().set(key, candidate.id);
}
ok(nextTick.includes('f-b'), '下一轮在途清空后，被跳过的 f-b 仍会被派（不丢活）');

/* 4) 静态落点：派发循环真的用了这套，并且会留痕 */
ok(/firstClashingTarget\(item, busyTargets\)/.test(src), '派发循环调用 firstClashingTarget');
ok(/logAction\(board, 'scheduler', 'auto-serialized'/.test(src), '被串行跳过会留痕 auto-serialized');
ok(/serializedSkipped/.test(src), '跳过计数落进 sched（供报告读）');
ok(/const busyTargets = new Map\(\)/.test(src), '在途目标表从队列里预热');

console.log(`\n${pass} passed`);
