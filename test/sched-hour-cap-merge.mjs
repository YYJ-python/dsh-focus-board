/**
 * f-225 单测：machineSent 在并发写盘下必须「只增不减」。
 *
 * 实测背景：21:03/21:04 派了两轮机机活，盘上 `sched.machineSent` 仍是空数组 ——
 * 因为 HTTP 路由 / focus 工具 / 清扫闭包各自 loadBoard→saveBoard，把本轮 push 的时间戳盖回旧值。
 * 修法：mergeSchedFromDisk 对 machineSent 取并集（并收敛到最近一小时）。
 *
 * 跑法：node test/sched-hour-cap-merge.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-msmerge-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = Date.now();
const MIN = 60 * 1000;
const OLD = NOW - 3 * 60 * MIN; // 三小时前，应被裁掉

// 盘上的账本：已有一条 10 分钟前的发送时刻 + 一条很旧的
fs.writeFileSync(
  path.join(home, 'focus-board', 'board.json'),
  JSON.stringify(
    {
      version: 1,
      seq: 1,
      items: [],
      directions: [],
      actions: [],
      sched: { jobs: [], runs: {}, seen: {}, machineSent: [NOW - 10 * MIN, OLD] },
    },
    null,
    2,
  ),
  'utf8',
);

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-msmerge-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { mergeSchedFromDisk as __merge };\n`, 'utf8');
const { __merge } = await import(copy.href);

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

// 本地这一轮刚 push 了一条 1 分钟前的时间戳
const out = __merge({ seen: {}, autoDay: null, lastDirectionAt: 0, machineSent: [NOW - 1 * MIN] });
ok(Array.isArray(out.machineSent), 'merge 结果里有 machineSent 数组');
ok(out.machineSent.length === 2, `本地与盘上的一小时内的合并（实际 ${out.machineSent.length} 条）`);
ok(out.machineSent.includes(NOW - 1 * MIN), '本地刚 push 的那条没被盘上的旧快照盖掉');
ok(out.machineSent.includes(NOW - 10 * MIN), '盘上已有的那条也被保留（不丢）');
ok(!out.machineSent.includes(OLD), '三小时前的那条被裁掉（不占额度）');
ok(out.machineSent.every((t, i, arr) => i === 0 || arr[i - 1] <= t), '结果按时间升序');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
