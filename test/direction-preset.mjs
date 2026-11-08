/**
 * f-773 单测：机机会话的 agent preset 口径 = 「条目 > 方向 > profile 默认」，并且面板看得到。
 *
 * 背景（f-772/f-773）：望月两次问「焦点台自己优化自己，会不会因为跑在标准模式而不是创造模式，
 * 所以一直实现困难」。2026-11-08 实测：d-16（大方向生命周期）/ d-6 / d-23 的 agentPreset 是空的，
 * 而 d-2/d-18/d-19/d-26/d-27 是 cordis —— 担心是真的。
 *
 * 跑法：node test/direction-preset.mjs（临时 DSH_HOME，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-preset-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-preset-${process.pid}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')}\nexport { machinePresetOf as __preset, publicDirections as __pub };\n`,
  'utf8',
);
const { __preset, __pub } = await import(copy.href);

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

const board = {
  directions: [
    { id: 'd-a', title: 'A', agentPreset: 'cordis', status: 'active' },
    { id: 'd-b', title: 'B', agentPreset: '', status: 'active' },
  ],
  items: [],
  sched: {},
};

// ① 条目自己的 preset 最优先
ok(
  __preset(board, { agentPreset: 'item-preset', directionId: 'd-a' }, { id: 'd-a', agentPreset: 'cordis' }) === 'item-preset',
  '条目 > 方向：条目有就用条目的',
);
// ② 条目没有就用方向（显式传 dir 与靠 directionId 查都应命中）
ok(
  __preset(board, { directionId: 'd-a' }, { id: 'd-a', agentPreset: 'cordis' }) === 'cordis',
  '条目没有 → 用显式传入的方向预设',
);
ok(__preset(board, { directionId: 'd-a' }) === 'cordis', '条目没有 → 按 directionId 查到方向的 cordis');
// ③ 都没有就返回空（= profile 默认），别硬塞一个值
ok(__preset(board, { directionId: 'd-b' }) === '', '方向预设为空 → 返回空（沿用 profile 默认）');
ok(__preset(board, {}, null) === '', '条目和方向都没有 → 空');

// ④ 面板/接口必须看得到 agentPreset（f-773 之前 publicDirections 根本不返回它，
//    curl 回读全是 null，人无法核对「这条方向吃哪个预设」）
{
  const pub = __pub(board, Date.now());
  const a = pub.find((row) => row.id === 'd-a');
  const b = pub.find((row) => row.id === 'd-b');
  ok(a && a.agentPreset === 'cordis', 'publicDirections 暴露 agentPreset（cordis）', JSON.stringify(a && a.agentPreset));
  ok(b && b.agentPreset === '', '空预设原样暴露为空（不是 undefined/null）', JSON.stringify(b && b.agentPreset));
}

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
