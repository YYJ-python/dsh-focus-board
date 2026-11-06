/**
 * f-190 单测：每轮机机条目的续跑提示词必须带「收口三选一」。
 *
 * 为什么值得一条测试：这行是「不空转」的唯一约束，而提示词历史上被「减噪」删过一次
 * （2026-11-04 删掉 5 条复述规则）。没有断言，下次谁觉得提示词太长就可能又删掉。
 *
 * 跑法：node test/machine-prompt.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-prompt-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-prompt-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { machinePrompt as __machinePrompt };
`,
  'utf8',
);
const { __machinePrompt } = await import(copyPath.href);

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

const item = {
  id: 'f-1',
  title: '测试条目',
  intent: '验证收口三选一',
  status: 'open',
  lane: 'auto',
  directionId: 'd-1',
  next: '跑一个命令并回读',
  plan: [{ title: '第一步', state: 'doing' }],
  rounds: 1,
  notes: [],
};
const text = __machinePrompt(item);

ok(text.includes('继续推进焦点台条目 f-1'), '提示词仍带条目开头');
ok(text.includes('下一步：跑一个命令并回读'), '提示词仍带下一步');
ok(text.includes('收口（本轮结束前必须做到，三选一）'), '有收口三选一');
ok(text.includes('status=blocked'), '停下那一支写明 status=blocked');
ok(text.includes('focus close'), '收尾那一支写明 close');
ok(text.includes('只写 note 不改状态 = 空转'), '点明只写 note 不改状态是空转');
ok(text.includes('计入 idle'), '点明会计入 idle');
ok(text.indexOf('收口（') > text.indexOf('下一步：'), '收口在下一步之后（结论放最后）');

// 不带 plan / next 的极简条目也要有收口（不能因缺字段跳过整行）
const bare = __machinePrompt({ id: 'f-2', title: '极简' });
ok(bare.includes('收口（本轮结束前必须做到，三选一）'), '极简条目同样带收口');

// f-263：机机每一轮都用紧凑守则（不再首轮铺信条全文）—— 全文在 outline.md 与 `focus brief`。
const first = __machinePrompt({ ...item, rounds: 0 });
ok(!first.includes('【焦点台信条（共'), '首轮也不再铺信条全文');
ok(first.includes('【焦点台守则（共 15 条，全文见 ~/.dsh/focus-board/outline.md）】'), '首轮就是紧凑守则');
const later = __machinePrompt({ ...item, rounds: 3 });
ok(later.includes('【焦点台守则（共 15 条，全文见 ~/.dsh/focus-board/outline.md）】'), '第 2 轮起同样用紧凑守则');
ok(later.includes('机不找人') && later.includes('不猜凭据值'), '紧凑版保留「机不找人 / 不猜凭据」');
ok(later.includes('生产库写 / push·tag / 花钱 仍然只按授权台账走'), '紧凑版保留授权现状');
ok(Math.abs(first.length - later.length) < 200, `首轮与后续轮一样长（${first.length} / ${later.length}）`);
ok(first.length < 2500, `机机一轮提示词足够短（${first.length} < 2500）`);

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
