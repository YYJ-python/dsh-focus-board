/**
 * f-404 单测：close 落 plan、doctor 去重按 (被检查条目, 判据)、主体修好自检自动收尾。
 *
 * 背景：closeAction 静默丢弃 args.plan →「收尾时把剩下的步骤标 done」永远不生效，
 * doctor 就每轮看到 done-with-open-plan；而去重按标题（截断 40 字）让同一件事
 * 连开 5 条、3 条。这三条一起把「用条目治条目」的循环打开。
 *
 * 全部在临时 DSH_HOME 里跑，不碰真账本。
 * 跑法：node test/doctor-dedupe.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dedupe-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = new Date('2026-11-07T14:00:00+08:00').getTime();
const DAY = 86400000;
const board = {
  version: 1,
  seq: 200,
  items: [
    // 主体：已收尾，但 plan 还剩一步 → doctor 会报 done-with-open-plan
    {
      id: 'f-1',
      title: '主体条目',
      status: 'done',
      lane: 'auto',
      directionId: 'd-1',
      createdAt: NOW - 2 * DAY,
      updatedAt: NOW - DAY,
      artifacts: ['docs/x.md'],
      conclusion: '做完了，见 docs/x.md',
      plan: [
        { title: '第一步', state: 'done' },
        { title: '第二步', state: 'todo' },
      ],
      links: [],
    },
    // 普通条目（非 doctor 落的），不该被自动收尾
    {
      id: 'f-2',
      title: '一个人留的 open 条目',
      status: 'open',
      lane: 'auto',
      directionId: 'd-1',
      createdAt: NOW - DAY,
      updatedAt: NOW - DAY,
      links: [],
      plan: [],
    },
  ],
  directions: [
    {
      id: 'd-1',
      title: '方向一',
      enabled: true,
      cwd: process.cwd(),
      schedule: { type: 'daily', time: '09:00' },
      runs: [{ at: NOW - 3600 * 1000, kind: 'done' }],
      createdAt: NOW - 10 * DAY,
    },
  ],
  sched: { jobs: [], runs: {} },
  actions: [],
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board, null, 2), 'utf8');
fs.writeFileSync(
  path.join(home, 'focus-board', 'grants.json'),
  JSON.stringify({ version: 1, seq: 1, grants: [] }, null, 2),
  'utf8',
);
fs.writeFileSync(path.join(home, 'focus-board', 'secrets.json'), '{}', 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-dedupe-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { doctorScan as __scan, doctorApply as __apply, closeAction as __close, loadBoard as __load, saveBoard as __save };
`,
  'utf8',
);
const { __scan, __apply, __close, __load, __save } = await import(copy.href);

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

// ① close 带 plan 要真的落库（f-404 根因）
{
  const live = __load();
  const target = live.items.find((item) => item.id === 'f-1');
  target.status = 'open';
  __save(live);
  const closed = __close(live, {
    id: 'f-1',
    conclusion: '收尾，见 docs/x.md',
    artifact: 'docs/x.md',
    plan: [
      { title: '第一步', state: 'done' },
      { title: '第二步', state: 'done' },
    ],
  }, NOW);
  ok(closed && closed.ok === true, 'close 返回 ok');
  const after = __load().items.find((item) => item.id === 'f-1');
  ok(
    Array.isArray(after.plan) && after.plan.length === 2 && after.plan.every((step) => step.state === 'done'),
    'close 传进来的 plan 被写进账本（不再静默丢弃）',
  );
}

// ② 同主体同判据连扫两轮：只落一条自检条目，第二轮只追加 note
{
  // 造回「已收尾但 plan 还剩一步」的主体（① 已经把它标成全 done 了）
  const seed = __load();
  const target = seed.items.find((item) => item.id === 'f-1');
  target.status = 'done';
  target.plan = [
    { title: '第一步', state: 'done' },
    { title: '第二步', state: 'todo' },
  ];
  __save(seed);
  const live = __load();
  const findings = __scan(live, NOW).filter((row) => row.kind === 'done-with-open-plan');
  ok(findings.length >= 1, '先扫出 done-with-open-plan');
  const first = __apply(live, findings, NOW, { apply: true });
  __save(live);
  const openedFirst = first.opened.length;
  ok(openedFirst === 1, `第一轮只落 1 条（实际 ${openedFirst}）`);

  const live2 = __load();
  const findings2 = __scan(live2, NOW).filter((row) => row.kind === 'done-with-open-plan');
  ok(findings2.length >= 1, '第二轮同一问题仍被扫出');
  const second = __apply(live2, findings2, NOW, { apply: true });
  __save(live2);
  ok(second.opened.length === 0, '第二轮不再新建条目');
  ok(second.skipped.some((row) => /已在办/.test(row.why || '')), '第二轮记为「已在办」跳过');
  const again = __load().items.filter((item) => item.source === 'doctor' && item.sourceItemId === 'f-1');
  ok(again.length === 1, `同主体同判据只有 1 条（实际 ${again.length}）`);
  ok((again[0].notes || []).some((note) => /自检又报同一问题/.test(note.text || '')), '重复出现时追加了 note 证据');
}

// ③ 标题不同但 (sourceItemId, checkKind) 相同 → 仍算同一条
{
  const live = __load();
  const base = live.items.find((item) => item.source === 'doctor' && item.sourceItemId === 'f-1');
  ok(!!base, '前置：自检条目在');
  const fake = [
    {
      kind: 'done-with-open-plan',
      severity: 'item',
      sourceItemId: 'f-1',
      detail: '同一个主体，详情文字换了（还剩 2 步）',
      next: '继续做',
    },
  ];
  const res = __apply(live, fake, NOW + 1000, { apply: true });
  ok(res.opened.length === 0, '详情文字不同也不新建（按主体+判据判重）');
}

// ④ 主体修好后：自检条目自动收尾；非 doctor 条目不动
{
  const live = __load();
  const res = __apply(live, [], NOW + 2000, { apply: true });
  __save(live);
  const after = __load();
  const doctorItem = after.items.find((item) => item.source === 'doctor' && item.sourceItemId === 'f-1');
  ok(doctorItem.status === 'done', '主体不再报 → 自检条目自动收尾');
  ok(/主体已修好/.test(doctorItem.conclusion || ''), '自动收尾写了原因');
  ok(res.closed.length === 1, `结果里记了 closed（实际 ${res.closed.length}）`);
  const human = after.items.find((item) => item.id === 'f-2');
  ok(human.status === 'open', '人留的 open 条目不被自动收尾');
}

// ⑤ dry-run 不许改账本
{
  const live = __load();
  const before = JSON.stringify(live.items);
  __apply(live, [], NOW + 3000, { apply: false });
  ok(JSON.stringify(live.items) === before, 'dry-run 不动内存里的条目');
}

console.log(`\n${pass} passed`);
if (process.exitCode) process.exit(process.exitCode);
