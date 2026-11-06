/**
 * f-335 单测：机机推进提示词带「有效性令牌」——排队期间条目被改过/收尾时，收到即可判定过期。
 *
 * 跑法：node test/machine-prompt-token.mjs
 * 约定（经验 l-2）：进程级 DSH_HOME 指向临时目录，不碰真账本。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-token-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-copy-token-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { resumePromptOf as __resume, AUTO_PROMPT_MARK as __mark };
`,
  'utf8',
);
const { __resume, __mark } = await import(copyPath.href);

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

const item = (over = {}) => ({
  id: 'f-9',
  title: '测试条目',
  status: 'open',
  lane: 'auto',
  directionId: 'd-1',
  intent: '把这件事做完',
  next: '继续做',
  notes: [],
  plan: [],
  stall: { owner: 'machine', note: '' },
  verify: { mode: 'machine', checklist: [], result: null },
  updatedAt: 111,
  ...over,
});

const p1 = __resume(item());
ok(p1.startsWith(__mark), '仍以【自动推进】开头（新增回答检测依赖它）');
ok(p1.includes('令牌 f-9@111'), '令牌 = <id>@<updatedAt>');
ok(p1.includes('已过期，跳过'), '令牌后紧跟过期判定指令');
ok(p1.includes('继续推进') || p1.includes('把这件事做完'), '正文仍在（令牌不是替代品）');

// 条目被改过（收尾/更新）后，旧令牌的数字更小 —— 收到旧消息即可判定过期
const after = __resume(item({ updatedAt: 222, status: 'done' }));
ok(after.includes('令牌 f-9@222'), '更新后令牌数字跟着变');
ok(111 < 222 && p1.includes('@111') && after.includes('@222'), '新旧令牌可比较');

// 没有 updatedAt 的老条目也不崩：令牌用 0
const legacy = __resume(item({ updatedAt: undefined }));
ok(legacy.includes('令牌 f-9@0'), '缺 updatedAt 时令牌回落到 0');

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
