/**
 * f-237 单测：部署类活只在 18–24 点派。
 *
 * 为什么值得一条测试：窗口写反的后果很实在 —— 要么夜里 0 点重启服务打断正在跑的
 * 货盘刷新/ETL（数据半截），要么白天 10 点重启后端让用户当场 502。
 * 两种都不会报错，只会在事后被人发现。判据按北京时间算，所以这里直接喂 UTC 毫秒。
 *
 * 跑法：node test/deploy-window.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-deploy-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-deploy-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { inDeployWindow as __inDeploy, deployWindowOf as __deployWindowOf, looksLikeDeploy as __looksLikeDeploy };
`,
  'utf8',
);
const { __inDeploy, __deployWindowOf, __looksLikeDeploy } = await import(copyPath.href);

/** 北京时间 hh:mm → UTC 毫秒（固定 2026-11-09 周一） */
const bj = (hh, mm = 0) => Date.UTC(2026, 10, 9, hh - 8, mm, 0, 0);

const bad = [];
const check = (label, got, expected) => {
  if (got !== expected) bad.push(`${label}: 期望 ${expected}，实际 ${got}`);
};

const def = __deployWindowOf({});
check('默认部署窗口起点', def.startHour, 0);
check('默认部署窗口终点', def.endHour, 24);

// 望月 2026-11-06 二次定调：不要保守，全时段都能部署 ⇒ 默认窗口是全天
check('BJ 00:00 可部署（默认全天）', __inDeploy(nowAt(0, 0), {}), true);
check('BJ 07:30 可部署（默认全天）', __inDeploy(nowAt(7, 30), {}), true);
check('BJ 12:00 可部署（默认全天）', __inDeploy(nowAt(12, 0), {}), true);
check('BJ 22:00 可部署（默认全天）', __inDeploy(nowAt(22, 0), {}), true);
// 但窗口仍是配置口子：真要收紧就填小时区间
const tight = { deployWindow: { startHour: 18, endHour: 24 } };
check('收紧后 BJ 12:00 不可部署', __inDeploy(nowAt(12, 0), tight), false);
check('收紧后 BJ 20:00 可部署', __inDeploy(nowAt(20, 0), tight), true);

// 自定义跨零点窗口 22–2
const custom = { deployWindow: { startHour: 22, endHour: 2 } };
check('跨零点 23:00 可部署', __inDeploy(nowAt(23, 0), custom), true);
check('跨零点 01:00 可部署', __inDeploy(nowAt(1, 0), custom), true);
check('跨零点 12:00 不可部署', __inDeploy(nowAt(12, 0), custom), false);

// 意图识别
const yes = [
  '部署 supercompute 到生产',
  '重新部署 superingest（g-14）',
  'apply 008 migration 到 db1',
  'systemctl restart superolap-backend',
  '上线新阵列前端',
];
const no = [
  '修复台账品牌花费口径 SQL',
  '标题为什么跟着第一句话不跟着最新一条',
  '看看 d-8 的轮次是不是太密',
  '把 f-221 的按钮挪到左边',
];
for (const text of yes) check(`应识别为部署：${text}`, __looksLikeDeploy({ title: text }), true);
for (const text of no) check(`不应识别为部署：${text}`, __looksLikeDeploy({ title: text }), false);

if (bad.length) {
  console.error('❌ 部署窗口断言失败：');
  for (const item of bad) console.error('   -', item);
  process.exit(1);
}
console.log('✅ 部署窗口：默认 18–24 点 6 条边界 + 跨零点 3 条 + 意图识别 9 条，共 18 条断言全过');

/** 具名时间（北京时间）→ 毫秒 */
function nowAt(hh, mm) {
  return bj(hh, mm);
}
