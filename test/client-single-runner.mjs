/**
 * f-52 回归：客户端队列执行器只许有一个，且必须①过滤宿主任务②有 stale 出队。
 *
 * 为什么用静态检查而不是跑浏览器：这条 bug 的形态是「有人在组件里又写了一个发现循环」——
 * 它不会让语法报错，只会让同一条提示词被双发、让宿主的 auto 任务被误报 dropped。
 * 所以钉住三条不变量，谁再把第二个执行器加回来，测试就红。
 *
 * 跑法：node test/client-single-runner.mjs
 */
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const count = (needle) => src.split(needle).length - 1;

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

// 1) 只有一个执行器实现 + 一个模块级 busy 开关
ok(count('function useJobRunner(') === 1, '执行器只定义一次', `实际 ${count('function useJobRunner(')}`);
ok(count('let RUNNER_BUSY = false') === 1, '模块级 RUNNER_BUSY 只有一个', `实际 ${count('let RUNNER_BUSY = false')}`);

// 2) 组件内不许再有第二条发现循环（老坑：schedBusyRef + 直接取 cfg.jobs[0]）
ok(!/schedBusyRef/.test(src), '没有组件内的第二条执行器（schedBusyRef 已删）');
ok(!/\(cfg\.jobs \|\| \[\]\)\[0\]/.test(src), '没有绕过执行器直接取 cfg.jobs[0] 的地方');

// 3) 取队首前必须过滤宿主任务（否则宿主的 auto/direction 会被面板误判 dropped）
ok(
  /filter\(\(entry\) => entry && entry\.executor !== 'host'\)/.test(src),
  '取队首前过滤 executor===host（不再误杀机机条目）',
);

// 4) 队首卡死必须有 stale 出队
// 2026-11-06 f-235 把 30 分钟收紧到 10 分钟（排队久了发出去也不合时宜），
// 断言改成「有这条常量、在 5–30 分钟之间」，别再钉死具体数字 —— 否则一调阈值测试就红。
const staleMs = (() => {
  const hit = /RUNNER_DEAD_JOB_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/.exec(src);
  return hit ? Number(hit[1]) : NaN;
})();
ok(
  Number.isFinite(staleMs) && staleMs >= 5 && staleMs <= 30,
  'stale 常量在 5–30 分钟之间',
  `实际 ${staleMs} 分钟`,
);
ok(/runner-stale/.test(src), 'stale 出队会留诊断日志');

// 5) 条带与面板两处都挂同一个 hook（而不是各写一套）
const mounts = (src.match(/useJobRunner\(props, items, setBoard, \w+\);/g) || []).length;
ok(mounts === 2, '条带与面板共用同一个执行器', `实际 ${mounts}`);

console.log(`\n${pass} passed`);
