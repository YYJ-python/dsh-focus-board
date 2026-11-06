/**
 * f-203 回归：宿主「载入的是哪一版代码」要能直接算出来，而不是靠副作用猜。
 *
 * 这里测的是 scripts/freshness.mjs 的两个纯函数（不读盘、不碰真账本）：
 *   - codeFreshness(boot, diskMtime)：fresh / stale / unknown 三态
 *   - freshnessLine(result)：报告里那一行文字
 *
 * 真实数据来自插件载入时写的 `plugin-boot` action（codeMtime = 载入那一刻的 index.js mtime）。
 *
 * 跑法：node test/code-freshness.mjs
 */
import { codeFreshness, freshnessLine, FRESH_TOLERANCE_MS } from '../scripts/freshness.mjs';

const T = 1_790_000_000_000; // 固定时刻
const MIN = 60 * 1000;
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

// 1) 一致：载入的 mtime 就是磁盘现在的 mtime
const fresh = codeFreshness({ codeMtime: T, at: T }, T);
ok(fresh.state === 'fresh' && fresh.behindMin === 0, '同一份代码 → fresh', JSON.stringify(fresh));
ok(freshnessLine(fresh).includes('与磁盘一致'), 'fresh 的报告行说「一致」', freshnessLine(fresh));

// 2) 容忍窗口内的几秒差不算落后（写盘与载入常有偏差）
const near = codeFreshness({ codeMtime: T, at: T }, T + FRESH_TOLERANCE_MS - 1000);
ok(near.state === 'fresh', '容忍窗口内（<60s）仍判 fresh', JSON.stringify(near));

// 3) 落后：磁盘比载入的新 40 分钟 → 要重载
const stale = codeFreshness({ codeMtime: T, at: T }, T + 40 * MIN);
ok(stale.state === 'stale' && stale.behindMin === 40, '磁盘更新 40 分钟 → stale/40', JSON.stringify(stale));
ok(freshnessLine(stale).includes('需要重载'), 'stale 的报告行说「需要重载」', freshnessLine(stale));
ok(freshnessLine(stale).includes('40'), 'stale 的报告行带上落后分钟数', freshnessLine(stale));

// 4) 没有留痕：宿主跑的是比这个功能更旧的版本
const unknown = codeFreshness(null, T + 40 * MIN);
ok(unknown.state === 'unknown', '没有 plugin-boot → unknown', JSON.stringify(unknown));
ok(freshnessLine(unknown).includes('无 plugin-boot 留痕'), 'unknown 的报告行明说没有留痕', freshnessLine(unknown));

console.log(`\n${pass} passed`);
