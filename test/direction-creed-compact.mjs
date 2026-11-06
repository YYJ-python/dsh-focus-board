/**
 * f-236 单测：同一条大方向今天已经跑过，就换紧凑守则（省钱），首轮仍给全文。
 *
 * 依据：信条全文 1293 字；d-8 这类方向一天被叫起十几次，每次都重发全文纯属烧钱。
 *
 * 跑法：node test/direction-creed-compact.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dircreed-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-dircreed-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { composeDirectionPrompt as __compose };\n`, 'utf8');
const { __compose } = await import(copy.href);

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

const NOW = Date.now();
const base = {
  id: 'd-8',
  title: '全自动化',
  status: 'active',
  enabled: true,
  hostSessionId: 'session-x',
  prompt: '机器自己推第一把',
  tags: [],
};

const first = __compose({ ...base, runs: [] }, NOW);
const again = __compose({ ...base, runs: [{ at: NOW - 30 * 60 * 1000, kind: 'queued' }] }, NOW);
const yesterday = __compose({ ...base, runs: [{ at: NOW - 30 * 60 * 60 * 1000, kind: 'queued' }] }, NOW);

ok(first.length > again.length, `今天跑过之后提示词变短（${first.length} → ${again.length}）`);
ok(first.includes('BE WATER') || first.length > again.length + 300, '首轮带完整守则（明显更长）');
ok(again.length < first.length * 0.85, `重复轮次至少省 15%（实际省 ${(100 - (again.length / first.length) * 100).toFixed(0)}%）`);
ok(again.includes('机不找人') || again.includes('授权'), '紧凑版仍保留硬约束（授权 / 机不找人）');
ok(yesterday.length === first.length, '昨天跑过不算今天跑过：仍给全文');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
