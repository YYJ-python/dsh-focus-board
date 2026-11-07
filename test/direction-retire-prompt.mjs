/**
 * f-334 单测：方向轮自评 + 退役交接清单 + 每小时候选留痕。
 *
 * 跑法：node test/direction-retire-prompt.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 先指向临时目录，
 * 账本全落在里面，跑完即弃，一个字节都不碰真 board.json。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-retire-prompt-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-copy-prompt-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  composeDirectionPrompt as __prompt,
  setDirectionRetired as __retire,
  logDirectionRetireCandidates as __cands,
};
`,
  'utf8',
);
const { __prompt, __retire, __cands } = await import(copyPath.href);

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

const now = Date.now();
const DAY = 86400000;
const cwd = process.cwd();
const dir = (over = {}) => ({
  id: 'd-1',
  title: '测试方向',
  prompt: '把 A 这件事持续做好',
  status: 'active',
  enabled: true,
  cwd,
  createdAt: now - 20 * DAY,
  runs: [],
  schedule: { type: 'interval', intervalMin: 60 },
  ...over,
});

// 1) 方向轮提示词里必须有自评步，且带可执行命令
const prompt = __prompt(dir(), now);
ok(/2\.5 自评/.test(prompt), '提示词含「2.5 自评」');
ok(/mode=retire id=d-1/.test(prompt), '自评步给出 mode=retire id=<方向>');
ok(/direction=<另一条>/.test(prompt) && /close\/drop/.test(prompt), '自评步给出收尾/转交话术');

// 1b) f-350：提示词必须有「推到完善」步 —— done 不等于做完
ok(/4\.5 推到完善/.test(prompt), '提示词含「4.5 推到完善」');
ok(/plan 还有 todo\/doing 就别 close/.test(prompt), '完善步要求 plan 未完成时不许 close');

// 2) 紧凑版（原生任务每轮用的那份）也必须带自评，否则常驻会话永远看不到
const compact = __prompt(dir(), now, { compact: true });
ok(/2\.5 自评/.test(compact) && /mode=retire id=d-1/.test(compact), 'compact 版也含自评步');
ok(/4\.5 推到完善/.test(compact), 'compact 版也含完善步');

// 3) 退役被挡时给完整交接清单：id + 各自的下一步
const board = {
  items: [
    { id: 'f-1', status: 'open', directionId: 'd-1', next: '等授权放开' },
    { id: 'f-2', status: 'blocked', directionId: 'd-1', next: '' },
    { id: 'f-3', status: 'done', directionId: 'd-1' },
  ],
  directions: [dir()],
  actions: [],
};
const refused = __retire(board, dir(), true, now);
ok(refused.ok === false, '有未收尾时拒绝退役');
ok(/f-1/.test(refused.text) && /f-2/.test(refused.text), '拒绝文本列出全部未收尾 id');
ok(/等授权放开/.test(refused.text), '拒绝文本带出条目自己的下一步');
ok(/direction=<另一条方向>/.test(refused.text), '拒绝文本给出转交命令');

// 4) 每小时候选留痕：候选记一次，10 分钟内不重复，过窗再记
const candDir = dir();
const candBoard = {
  directions: [candDir],
  items: Array.from({ length: 4 }, (_, i) => ({
    id: `f-${i + 1}`,
    status: 'done',
    directionId: 'd-1',
    createdAt: now - 11 * DAY,
    updatedAt: now - 10 * DAY,
  })),
  actions: [],
};
const first = __cands(candBoard, now);
ok(first.length === 1 && first[0] === 'd-1', '候选留痕记下 d-1');
ok(
  candBoard.actions.some((entry) => entry.type === 'direction-retire-candidate' && entry.directionId === 'd-1'),
  '动作日志出现 direction-retire-candidate',
);
const second = __cands(candBoard, now + 60 * 1000);
ok(second.length === 0, '10 分钟内不重复留痕');
const third = __cands(candBoard, now + 11 * 60 * 1000);
ok(third.length === 1, '过窗后重新留痕');

// 5) 非候选不记（有未收尾 / 太新）
const busyBoard = {
  directions: [dir()],
  items: [{ id: 'f-1', status: 'open', directionId: 'd-1', createdAt: now - DAY, updatedAt: now - DAY }],
  actions: [],
};
ok(__cands(busyBoard, now).length === 0, '非候选不写日志');
ok(
  !busyBoard.actions.some((entry) => entry.type === 'direction-retire-candidate'),
  '非候选时动作日志为空',
);

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
