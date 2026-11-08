/**
 * machine-lane.mjs —— 「这条是不是机机车厢的活」唯一口径（f-730）。
 *
 * 为什么单独一个文件：sched-report 里**三处**要判它（`machine` 过滤 / 有效轮次的 advanceable /
 * 「车道健康度」的 blocked 计数），以前各写各的 `lane === 'auto'`，于是同一份账本、同一刻能
 * 同时打出「车道健康度：blocked 0 条」和「blocked 复查 2 条」——两条老条目（f-229 / f-551）
 * 的 `lane` 是 undefined（写成 `lane==='auto'` 精确匹配就漏掉），而「复查」那行数的是全账本 blocked。
 *
 * 注意两个刻意的取舍：
 * 1. **不拿 `stall.owner === 'machine'` 当机机凭据**。f-229 就是反例：它 `stall.owner='machine'`，
 *    但正文写的是「等一次宿主重载」，`blocked 归属自检` 已经把它标成归属矛盾。用 owner 兜底
 *    会把这种条目算进机机车道，让「机机 blocked」重新变成一个谁都说不清的数。
 * 2. `lane` 显式写了 `human` 就**不再回落** —— 显式标注优先于任何事实推断。
 *
 * 与 index.js 的 parity：插件入口不能 import 本文件（98 个单测把 index.js 复制到 test/.tmp/ 再
 * import，相对子模块会解析失败，f-720 实测），所以 index.js 里有一份同名同规则的实现，
 * 由 test/machine-lane-parity.mjs 用同一张用例表钉住两边一致。
 */

/** 是不是机机车厢的活。入参可以是条目对象，也可以是 undefined/null。 */
export function isMachineLane(item) {
  if (!item || typeof item !== 'object') return false;
  const lane = String(item.lane || '').trim();
  if (lane === 'auto') return true;
  if (lane === 'human') return false;
  // lane 缺省（老条目 / 只由 doctor 开出来的条目）才走事实回落。
  if (String(item.origin || '') === 'machine') return true;
  if (String(item.source || '') === 'doctor') return true;
  return false;
}
