/**
 * f-601 兜底单测：sched 的「节流标记」必须进单调保护名单，探针不许读会被抹掉的字段。
 *
 * 背景（2026-11-07）：真账本 `sched.autoAt` / `sched.scanAt` 恒为 null，而代码在 tick 里写了它们；
 * 用真账本副本往后推 2 小时跑一次 tick，两字段都能写进去 —— 说明落盘链路本身没坏，
 * 是「旧快照回写」把不在保护名单里的键抹掉了（同类坑 l-466 / f-407 已是第三次）。
 * 这类坑不能只靠人记：这里用静态断言把它钉住，谁把键从名单里删掉就立刻红。
 *
 * 跑法：node test/sched-schema.mjs
 */
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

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

// ① 单调键保护名单必须包含四个节流标记
const m = src.match(/for \(const key of \[([^\]]+)\]\)/g) || [];
const monotonic = m.find((line) => line.includes('doctorAt')) || '';
ok(Boolean(monotonic), '找到 mergeBoardSidecar 里的单调键保护循环');
for (const key of ['doctorAt', 'machineQuietAt', 'autoAt', 'scanAt']) {
  ok(monotonic.includes(`'${key}'`), `单调保护名单含 ${key}`, monotonic.slice(0, 120));
}

// ② 「主动」探针不许把 autoAt 当唯一来源（它是 1 小时一次的节流标记，不是心跳）
const start = Math.max(0, src.indexOf('// 2 主动'));
const proactive = src.slice(start, src.indexOf("add('proactive', '主动'", start) + 400);
ok(/sched\.lastTick|lastTick \|\|/.test(proactive) || /lastTick/.test(proactive), '主动探针读了 lastTick（每 tick 都写的信号）');
ok(/lastNoopAt/.test(proactive), '主动探针读了 waste.lastNoopAt（最近一次空转记账）');

// ③ 反向：如果写成「只读 autoAt」，这条断言会红（防止有人改回去）
ok(!/const last = Number\(sched\.autoAt \|\| sched\.lastPluginSendAt/.test(src), '主动探针不再以 autoAt 打头回落 lastPluginSendAt');

console.log(`\n${pass} passed`);
