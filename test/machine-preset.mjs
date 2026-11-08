/**
 * f-772 单测：机机会话的 preset 口径（machinePresetOf）+ 四条建会话路径都接上它。
 *
 * 背景：2026-11-06 望月点过「针对焦点台的优化该在更强自省的模式里跑」，当天加了
 * `dir.agentPreset`，但只有 `ensureDirectionSession` 一条路径生效；超焦会话 / 活方向会话重建 /
 * 条目兜底建会话 / nudge 兜底 都静默回落标准模式。2026-11-08 他又问了一次同一个问题。
 *
 * 判据：
 *   ① machinePresetOf 优先级：条目 > 传进来的 dir > 按 item.directionId 查到的方向 > 空；
 *   ② 源码级：除了「preset 建失败后的兜底那一处」，所有 `controller.create(` 调用都带了 agentPreset；
 *   ③ 真账本：d-18 / d-19 / d-26 / d-27 这四条自我优化方向已带 agentPreset=cordis。
 *
 * 跑法：node test/machine-preset.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-machine-preset-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const srcText = fs.readFileSync(srcPath, 'utf8');
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-machine-preset-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(copyPath, `${srcText}\nexport { machinePresetOf as __preset };\n`, 'utf8');
const { __preset } = await import(`${copyPath.href}?t=${Date.now()}`);

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  }
};

const board = {
  directions: [
    { id: 'd-18', hostSessionId: 's1', agentPreset: 'cordis' },
    { id: 'd-2', hostSessionId: 's2' },
  ],
};

// ① 优先级：条目 > dir 参数 > 按 directionId 查 > 空
ok(__preset(board, { agentPreset: 'item-preset', directionId: 'd-18' }) === 'item-preset', '条目自带 preset 优先');
ok(__preset(board, {}, { agentPreset: 'dir-arg' }) === 'dir-arg', '显式传入的 dir 次之');
ok(__preset(board, { directionId: 'd-18' }) === 'cordis', '按 item.directionId 查到 d-18 的 cordis');
ok(__preset(board, { directionId: 'd-2' }) === '', '方向没配 preset → 空（沿用 profile 默认）');
ok(__preset(board, {}) === '', '什么都没有 → 空');

// ② 源码级：所有 controller.create( 调用都应带 agentPreset，除了 catch 里的兜底
{
  const calls = srcText.split('controller.create(').slice(1);
  let withPreset = 0;
  let bare = 0;
  for (const call of calls) {
    const head = call.slice(0, 200);
    if (/agentPreset/.test(head)) withPreset += 1;
    else bare += 1;
  }
  ok(withPreset >= 4, `至少四处 controller.create 带 agentPreset（实 ${withPreset}）`, `withPreset=${withPreset}`);
  ok(bare === 1, '只剩「preset 建失败后的兜底」一处是裸的', `bare=${bare}`);
}

// ③ 真账本：四条自我优化方向已带 cordis
{
  const real = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'focus-board', 'board.json'), 'utf8'));
  const selfDirs = (real.directions || []).filter((d) => ['d-18', 'd-19', 'd-26', 'd-27'].includes(d.id));
  ok(selfDirs.length === 4, '账本里四条自我优化方向都在', `实 ${selfDirs.length}`);
  const missing = selfDirs.filter((d) => d.agentPreset !== 'cordis').map((d) => d.id);
  ok(missing.length === 0, '四条都带 agentPreset=cordis', `缺：${missing.join(',')}`);
}

console.log(`\n${pass} passed`);
