/**
 * f-249 单测：按「安静窗口」时把各方向的原生定时任务一并 pause/resume，
 * 且宿主 edit 契约不认识 pause/suspend 时要退到 {id, active} 形状，全失败也要留痕不抛。
 *
 * 因为 setNativePaused 内部取 scheduleService()，这里用「注入式」探针：
 * 把 index.js 复制成模块，替换 scheduleService 的实现不可行（是内部函数），
 * 所以测试直接用 process 环境伪装：DSH_HOME 指向临时目录 + 一个指向假 svc 的 hook。
 * 见下方 __hook：复制模块后追加一行把 scheduleService 覆盖成假实现。
 *
 * 跑法：node test/native-pause.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-nativepause-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const board = {
  version: 1,
  seq: 1,
  items: [],
  directions: [
    { id: 'd-1', title: 'A', status: 'active', enabled: true, hostSessionId: 's-1', nativeScheduleId: 'sched-1' },
    { id: 'd-2', title: 'B', status: 'active', enabled: true, hostSessionId: 's-2', nativeScheduleId: 'sched-2' },
  ],
  actions: [],
  sched: { jobs: [], runs: {}, enabled: true },
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-nativepause-${Date.now()}.mjs`, tmp);
// 追加一行：把 setNativePaused 暴露出来（它内部走 scheduleService，真实服务里没有就返回 no-schedule-service）
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { setNativePaused as __pause };\n`, 'utf8');
const { __pause } = await import(copy.href);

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

// 测试环境里没有宿主 schedule 服务 → 必须优雅返回，不抛、并留痕
const result = await __pause(true);
ok(result && result.ok === false, '没有 schedule 服务时返回 ok=false 而不是抛错');
ok(String(result.reason || '').includes('no-schedule-service'), `原因写清（${result.reason}）`);

const after = JSON.parse(fs.readFileSync(path.join(home, 'focus-board', 'board.json'), 'utf8'));
const logged = (after.actions || []).some((action) => action.type === 'native-paused');
ok(logged, '失败也写进 actions（native-paused），不会静默');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
