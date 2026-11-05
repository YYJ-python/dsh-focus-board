/**
 * f-131 单测：坏沙箱预设的宿主会话不再被永久复用。
 *
 * 跑法：node test/session-preset.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：DSH_HOME 指向临时目录，账本写进去也不碰真的。
 * sessionSandboxMode 依赖真实会话目录（homedir），所以这里只测纯函数 pickSandboxMode，
 * 并用 ensureDirectionSession 的 probe 注入来覆盖「复用 / 重建 / 停手」三条分支。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-preset-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-preset-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  pickSandboxMode as __pick,
  isBadSandboxMode as __bad,
  ensureDirectionSession as __ensure,
};
`,
  'utf8',
);
const { __pick, __bad, __ensure } = await import(copyPath.href);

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

const cwd = process.cwd();
const board = () => ({ seq: 0, dirSeq: 0, items: [], directions: [], sched: {}, actions: [] });
const dirOf = (over = {}) => ({
  id: 'd-9',
  title: '测试方向',
  prompt: '持续推进',
  enabled: true,
  status: 'active',
  cwd,
  hostSessionId: 's-old',
  hostSessionCwd: cwd,
  tags: [],
  runs: [],
  ...over,
});
const ev = (mode) => JSON.stringify({ type: 'sandbox/mode', data: { mode } });

// 1) 折叠权限：取 sandbox/mode 的最后一次值，只认这个事件
ok(__pick([]) === '', '没有事件 → 空');
ok(__pick([ev('workspace-write'), ev('danger-full-access')]) === 'danger-full-access', '取最后一次（转向健康）');
ok(__pick([ev('danger-full-access'), ev('workspace-write')]) === 'workspace-write', '取最后一次（后面变坏）');
ok(__pick(['{"type":"sandbox/mode"', ev('workspace-write')]) === 'workspace-write', '半行 JSON 跳过不炸');
// 实测：会话文件多帧 zstd 追加，第一帧结尾没换行，session 头 + permission/preset + sandbox/mode 粘在一行
ok(
  __pick([`{"type":"session","version":4}${ev('permission/preset')}${ev('danger-full-access')}`]) ===
    'danger-full-access',
  '同一行粘多条记录也能解析',
);
ok(__pick([`${ev('danger-full-access')}${ev('workspace-write')}`]) === 'workspace-write', '粘在一行时仍取最后一条');
ok(
  __pick([JSON.stringify({ type: 'permission/preset', data: { preset: 'danger-full-access' } })]) === '',
  'permission/preset 不冒充 sandbox/mode',
);
ok(__bad('workspace-write') && !__bad('danger-full-access') && !__bad(''), '只有 workspace-write 判坏');

// 2) 健康会话：直接复用，不新建
{
  const b = board();
  b.directions = [dirOf()];
  let calls = 0;
  const ctl = {
    create: async () => {
      calls += 1;
      return { sessionId: 's-new' };
    },
  };
  const got = await __ensure(ctl, b, b.directions[0], () => 'danger-full-access');
  ok(got === 's-old' && calls === 0, '健康会话直接复用');
}

// 3) 坏预设：建新会话、落盘、留痕、计数 +1
{
  const b = board();
  b.directions = [dirOf()];
  let calls = 0;
  const ctl = {
    create: async () => {
      calls += 1;
      return { sessionId: 's-new' };
    },
  };
  const got = await __ensure(ctl, b, b.directions[0], () => 'workspace-write');
  ok(got === 's-new' && calls === 1, '坏预设 → 建新会话');
  ok(b.directions[0].hostSessionId === 's-new' && b.directions[0].hostSessionCwd === cwd, '新会话落盘');
  ok(b.directions[0].sessionRebuilds === 1, '重建计数 +1');
  ok((b.actions || []).some((a) => a.type === 'direction-session-rebuild'), '重建有 action 留痕');
}

// 4) 换工作空间仍重建（老行为不回退）
{
  const b = board();
  b.directions = [dirOf({ hostSessionCwd: 'C:/elsewhere' })];
  let calls = 0;
  const ctl = {
    create: async () => {
      calls += 1;
      return { sessionId: 's-new2' };
    },
  };
  const got = await __ensure(ctl, b, b.directions[0], () => 'danger-full-access');
  ok(got === 's-new2' && calls === 1, '换工作空间仍重建');
}

// 5) 同一天重建两次仍坏：不是会话旧，是默认预设没改 —— 停下写清，不再空转
{
  const b = board();
  b.directions = [dirOf({ sessionRebuilds: 2, sessionRebuiltAt: Date.now() })];
  let threw = '';
  try {
    await __ensure({ create: async () => ({ sessionId: 's-x' }) }, b, b.directions[0], () => 'workspace-write');
  } catch (error) {
    threw = String((error && error.message) || error);
  }
  ok(/defaultPreset/.test(threw) && /danger-full-access/.test(threw), '重建两次仍坏 → 停下并写清 defaultPreset');
}

// 6) 没有会话：照旧建一个
{
  const b = board();
  b.directions = [dirOf({ hostSessionId: '', hostSessionCwd: '' })];
  let calls = 0;
  const ctl = {
    create: async () => {
      calls += 1;
      return { sessionId: 's-fresh' };
    },
  };
  const got = await __ensure(ctl, b, b.directions[0], () => '');
  ok(got === 's-fresh' && calls === 1, '没有会话就建一个');
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
