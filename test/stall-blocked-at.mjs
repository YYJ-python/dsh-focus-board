/**
 * f-333 单测：停住的时刻要单独记，不能拿 updatedAt 当代理。
 *
 * 实测背景：f-296 里 f-236/f-225 一直不重开 —— 条目停住之后每一轮都写 note，
 * updatedAt 一路推后；重开判据「blockedAt < 本次启动时刻」于是永远不成立，
 * 重开机制对这类条目等于不存在。
 *
 * 跑法：node test/stall-blocked-at.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-stallat-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-stallat-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { reviveReloadBlocked as __revive };\n`, 'utf8');
const { __revive } = await import(copy.href);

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
const MIN = 60 * 1000;
const boot = NOW; // 本次进程启动时刻

const base = (id, extra = {}) => ({
  id,
  title: id,
  status: 'blocked',
  lane: 'auto',
  stall: { owner: 'machine', note: '等宿主重载：载入 22:39 / 磁盘 23:16' },
  next: '重载后验三条',
  ...extra,
});

const mk = (item) => ({ items: [item], actions: [], sched: { jobs: [], runs: {} } });

// 1) 有 stall.at（停住早于启动），但 updatedAt 因为后来写 note 被推到启动之后
{
  const b = mk(base('f-a', { stall: { owner: 'machine', note: '等宿主重载', at: NOW - 120 * MIN }, updatedAt: NOW + 5 * MIN }));
  const revived = __revive(b, boot, NOW);
  ok(revived.includes('f-a'), 'stall.at 早于启动 → 重开（updatedAt 被推后不影响）');
  ok(!b.items[0].stall.at, '复活后清掉旧的阻塞时刻');
}

// 2) 没有 stall.at 的旧条目 → 退回 updatedAt 判断
{
  const b = mk(base('f-b', { updatedAt: NOW - 60 * MIN }));
  ok(__revive(b, boot, NOW).includes('f-b'), '没有 stall.at 时按 updatedAt 判（旧数据兼容）');
}

// 3) 本次启动之后才停住的 → 不重开（还没经历重载）
{
  const b = mk(base('f-c', { stall: { owner: 'machine', note: '等宿主重载', at: NOW + 10 * MIN }, updatedAt: NOW + 10 * MIN }));
  ok(!__revive(b, boot, NOW).includes('f-c'), '启动之后才停住的不重开');
}

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
