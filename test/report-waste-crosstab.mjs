/**
 * f-745 单测：空转归因行必须带「归因 × 是否仍在办」交叉。
 *
 * 实证 12:00：`空转归因：落在人的对话里 13 / …` 与下一行「仍在 open|doing 4」分开，读者把
 * 13 读成「机器现在正往人的对话里塞活」；按 (why × item.status) 交叉后同一时刻是
 * 「仍在办 3 / 已收尾 10」。交叉后的数字与账本实际一致（本条就是拿真账本算出来的）。
 *
 * 判据（临时 DSH_HOME 真跑 sched-report.mjs，读「空转归因」那一行）：
 *   ① 四档都带 `（仍在办 X / 已收尾 Y）` 括号，且 X+Y=该档条数；
 *   ② 某一档「仍在办」占比 ≥ 0.5 才有 `← 这一档在烧当前轮次`；
 *   ③ 全收尾的 board：出现 0/4 且**不**出现「在烧当前轮次」；
 *   ④ 半开半关：出现 2/2 且出现「在烧当前轮次」。
 *
 * 跑法：node test/report-waste-crosstab.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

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

const script = path.join(process.cwd(), 'scripts', 'sched-report.mjs');
const now = Date.now();

const runReport = (items, recent) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-waste-crosstab-'));
  fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'focus-board', 'board.json'),
    JSON.stringify(
      {
        version: 1,
        seq: 100,
        items,
        directions: [],
        lessons: [],
        actions: [],
        sched: { runs: {}, waste: { recent } },
      },
      null,
      0,
    ),
    'utf8',
  );
  const out = execFileSync(process.execPath, [script], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8' });
  return out.split('\n').find((l) => l.includes('空转归因')) || '';
};

const item = (id, status) => ({ id, title: id, status, lane: 'auto', createdAt: now - 86400000, updatedAt: now - 60000 });
const sample = (id, why = 'human-chat') => ({ itemId: id, why, at: now - 120000, idle: 2 });

// ① 全收尾：4 条样本都指向 done 条目
{
  const items = ['a1', 'a2', 'a3', 'a4'].map((id) => item(id, 'done'));
  const line = runReport(items, ['a1', 'a2', 'a3', 'a4'].map((id) => sample(id)));
  ok(/落在人的对话里 4（仍在办 0 \/ 已收尾 4）/.test(line), '全收尾：括号是 0/4', line);
  ok(!/在烧当前轮次/.test(line), '全收尾：不出现「在烧当前轮次」', line);
}

// ② 半开半关：2 open + 2 done
{
  const items = [item('b1', 'open'), item('b2', 'doing'), item('b3', 'done'), item('b4', 'done')];
  const line = runReport(items, ['b1', 'b2', 'b3', 'b4'].map((id) => sample(id)));
  ok(/落在人的对话里 4（仍在办 2 \/ 已收尾 2）/.test(line), '半开半关：括号是 2/2', line);
  ok(/这一档在烧当前轮次/.test(line), '半开半关：出现「在烧当前轮次」', line);
}

// ③ 多档并存：每档各自算自己的括号，互不污染
{
  const items = [
    item('c1', 'open'),
    item('c2', 'done'),
    item('c3', 'done'),
    item('c4', 'done'),
    item('c5', 'done'),
  ];
  const recent = [sample('c1', 'human-chat'), sample('c2', 'human-chat'), sample('c3', 'machine-busy'), sample('c4', 'machine-busy'), sample('c5', 'direction-host')];
  const line = runReport(items, recent);
  ok(/落在人的对话里 2（仍在办 1 \/ 已收尾 1）/.test(line), '多档：human-chat 1/1', line);
  ok(/机机会话还在跑上一轮 2（仍在办 0 \/ 已收尾 2）/.test(line), '多档：machine-busy 0/2', line);
  ok(/落在方向宿主会话（机机车道） 1（仍在办 0 \/ 已收尾 1）/.test(line), '多档：direction-host 0/1', line);
}

console.log(`\n${pass} passed`);
