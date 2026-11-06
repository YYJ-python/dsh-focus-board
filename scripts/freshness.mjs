/**
 * f-203：判断「宿主现在跑的是不是磁盘上这份 index.js」的纯函数。
 *
 * 为什么要它：插件的一次改动要靠宿主重载才生效，而重载是外部事件。没有这一层，
 * 「载入没有」只能靠副作用反推（动作数变多、tick 速率变慢……），每次验证都要猜一轮
 * （2026-11-06 f-147/f-169/f-180/f-194/f-198 全是这么卡住的）。
 *
 * 数据来源：插件加载时写的 `plugin-boot` action（codeMtime = 载入那一刻文件的 mtime），
 * 与此刻磁盘上同一个文件的 mtime 比较。
 *
 * 纯函数，不读盘：单测直接喂数。
 */

/** 容忍窗口：写盘与载入常常相差几秒，别把它判成「落后」。 */
export const FRESH_TOLERANCE_MS = 60 * 1000;

/**
 * @param {{codeMtime?: number, at?: number}|null|undefined} boot 最近一条 plugin-boot
 * @param {number} diskMtime 磁盘上 index.js 现在的 mtime（epoch ms）
 * @returns {{state: 'fresh'|'stale'|'unknown', behindMin: number, bootMtime: number, diskMtime: number, bootAt: number}}
 *   state=unknown 表示还没有 plugin-boot 留痕（宿主跑的是比这个功能更旧的代码）
 */
export function codeFreshness(boot, diskMtime) {
  const bootMtime = Number((boot && boot.codeMtime) || 0) || 0;
  const disk = Number(diskMtime) || 0;
  const bootAt = Number((boot && boot.at) || 0) || 0;
  if (!bootMtime) return { state: 'unknown', behindMin: 0, bootMtime: 0, diskMtime: disk, bootAt };
  const behindMs = disk - bootMtime;
  if (behindMs > FRESH_TOLERANCE_MS) {
    return { state: 'stale', behindMin: Math.round(behindMs / 60000), bootMtime, diskMtime: disk, bootAt };
  }
  return { state: 'fresh', behindMin: 0, bootMtime, diskMtime: disk, bootAt };
}

/** 报告里那一行（纯字符串，便于单测直接断言）。 */
export function freshnessLine(result, clock = (ms) => new Date(ms).toLocaleString('zh-CN', { hour12: false })) {
  if (!result || result.state === 'unknown') return '宿主代码：无 plugin-boot 留痕（宿主跑的是比此功能更旧的版本）';
  if (result.state === 'stale') {
    return `宿主代码：载入的那份比磁盘旧 ${result.behindMin} 分钟（载入 ${clock(result.bootMtime)}，磁盘 ${clock(result.diskMtime)}）→ 需要重载才生效`;
  }
  return `宿主代码：与磁盘一致（${clock(result.diskMtime)} 那份已生效）`;
}
