/**
 * f-231 单测：大方向只在「0 点起、高峰时段之外」派活。
 *
 * 为什么要一条测试：窗口算错不会报错，只会让机器在白天的贵时段继续烧 token，
 * 或者相反 —— 整晚不派活，方向全停（第二天才发现）。
 * 判据按**北京时间**算，不依赖机器时区，所以这里直接喂 UTC 毫秒。
 *
 * 官方价目表（api-docs.deepseek.com）：北京时间周一至周五 9:00–12:00、14:00–18:00 高峰，
 * 其余（夜间/午休/周末/节假日）空闲 = 半价。默认窗口 00:00–09:00。
 *
 * 跑法：node test/direction-window.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-window-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-window-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { inDirectionWindow as __inWindow, directionWindowOf as __windowOf };
`,
  'utf8',
);
const { __inWindow, __windowOf } = await import(copyPath.href);

/** 北京时间 hh:mm → UTC 毫秒（用固定的 2026-11-09 周一，避免周末干扰） */
const bj = (hh, mm = 0) => Date.UTC(2026, 10, 9, hh - 8, mm, 0, 0);

const bad = [];
const check = (label, got, expected) => {
  if (got !== expected) bad.push(`${label}: 期望 ${expected}，实际 ${got}`);
};

const def = __windowOf({});
check('默认窗口起点', def.startHour, 0);
check('默认窗口终点', def.endHour, 9);

// 默认窗口 00:00–09:00
check('BJ 00:00 应在窗内', __inWindow(bj(0, 0), {}), true);
check('BJ 08:59 应在窗内', __inWindow(bj(8, 59), {}), true);
check('BJ 09:00 应出窗口', __inWindow(bj(9, 0), {}), false);
check('BJ 10:30（高峰）应出窗口', __inWindow(bj(10, 30), {}), false);
check('BJ 15:00（高峰）应出窗口', __inWindow(bj(15, 0), {}), false);
check('BJ 23:00 应出窗口（0 点才开始）', __inWindow(bj(23, 0), {}), false);

// 跨零点窗口 22:00–06:00
check('跨零点 23:00 应在窗内', __inWindow(bj(23, 0), { directionWindow: { startHour: 22, endHour: 6 } }), true);
check('跨零点 03:00 应在窗内', __inWindow(bj(3, 0), { directionWindow: { startHour: 22, endHour: 6 } }), true);
check('跨零点 12:00 应出窗口', __inWindow(bj(12, 0), { directionWindow: { startHour: 22, endHour: 6 } }), false);

if (bad.length) {
  console.error('❌ 大方向窗口断言失败：');
  for (const item of bad) console.error('   -', item);
  process.exit(1);
}
console.log('✅ 大方向窗口：默认 0–9 点（北京时）7 条边界 + 跨零点 3 条，共 12 条断言全过');
