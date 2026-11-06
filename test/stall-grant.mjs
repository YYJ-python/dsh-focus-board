/**
 * f-313 单测：停等理由与授权台账对账。
 *
 * 实测背景：13 条 blocked 里 f-285/f-300 写「等望月在生产库建资源」，但 g-3（db-write-prod）
 * 是永久授权 —— 这些活机器本来能做；而 f-161/f-162/f-284 卡 g-23（ASK），停下是对的。
 * 判据：卡在某类动作 + 该类是 always → 记 stall-grant-mismatch。
 *
 * 跑法：node test/stall-grant.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-stallgrant-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-stallgrant-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { findStallGrantMismatch as __find, stallGrantCategory as __cat };\n`,
  'utf8',
);
const { __find, __cat } = await import(copy.href);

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

const item = (id, note, next = '', extra = {}) => ({ id, status: 'blocked', lane: 'auto', stall: { note }, next, ...extra });
const board = {
  items: [
    item('f-1', '等望月在生产库建 7 个 element 资源'),
    item('f-2', '等望月放开 g-23 后执行迁移', 'POST /ops/migrations/apply'),
    item('f-3', '等宿主重载后验三条', '重载后跑 sched-report'),
    item('f-4', '需要人工 push 到 gitee 才算完', 'git push 分支'),
    { id: 'f-5', status: 'open', lane: 'auto', stall: { note: '生产库写入' } },
    // 等的是时间/窗口，不是人 —— 即使文案里有「部署」也不该报
    item('f-6', '等 0–9 点窗口清空后一次性部署'),
    item('f-7', '等到 09:05 自动触发后再核对部署结果'),
  ],
};
const grants = [
  { category: 'db-write-prod', mode: 'always' },
  { category: 'db-migrate-prod', mode: 'ask' },
  { category: 'git-push', mode: 'always' },
  { category: 'deploy', mode: 'always' },
];

ok(__cat(board.items[0]) === 'db-write-prod', '识别「生产库建资源」→ db-write-prod');
ok(__cat(board.items[1]) === 'db-migrate-prod', '识别「迁移」→ db-migrate-prod');
ok(__cat(board.items[2]) === '', '等重载的条目判不出动作类别（不硬判）');

const hit = __find(board, grants);
const ids = hit.map((x) => x.id);
ok(ids.includes('f-1'), '生产写类 blocked + always 授权 → 报 mismatch');
ok(ids.includes('f-4'), '人工 push + always 授权 → 报 mismatch');
ok(!ids.includes('f-2'), '迁移类 + ask 授权 → 不报（停下是对的）');
ok(!ids.includes('f-3'), '判不出类别 → 不报');
ok(!ids.includes('f-5'), 'open 条目不算');
ok(!ids.includes('f-6'), '等窗口（不是等人）→ 不报');
ok(!ids.includes('f-7'), '等到具体时刻 → 不报');
ok(__find(board, []).length === 0, '读不到授权台账时不误报');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
