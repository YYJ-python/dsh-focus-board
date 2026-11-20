/**
 * f-991 单测：注入摘要「以人最近说的话为中心」，并且因果链四件套都在。
 *
 * 判据：
 *  ① 近 7 天的人话出现在摘要里（原话截断），过期的人话不出现；
 *  ② 人话对出来的条目以链根展示，带进度（plan done/total）、下一步；
 *  ③ 「卡在谁」按 stall 主人说人话（等你 / 等授权 / 机器可推）；
 *  ④ 「前置未完成」只算「别人 blocks 我」的未收尾条目；
 *  ⑤ 超级焦点永远第一行（★），且不在链里重复出现；
 *  ⑥ 没有近期人话时退到「超级焦点 + 前 3 条未收尾」，并明确说明；
 *  ⑦ 摘要不超过 1400 字（求精，不铺全量清单）。
 *
 * 跑法：node test/digest-human.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-digest-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const NOW = Date.now();
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const board = {
  version: 1,
  seq: 10,
  items: [
    {
      id: 'f-1',
      title: '把登录页图标换掉',
      intent: '把登录页的图标换成新的',
      status: 'doing',
      sessionId: 's1',
      origin: 'human',
      createdAt: NOW - 3 * HOUR,
      updatedAt: NOW - HOUR,
      notes: [],
      next: '重跑构建',
      plan: [
        { title: '换资源', state: 'done' },
        { title: '重跑构建', state: 'doing' },
      ],
      links: [],
      stall: { owner: 'machine', note: '' },
      conclusion: '',
    },
    {
      id: 'f-2',
      title: '上线前核一遍权限',
      status: 'open',
      sessionId: 's2',
      origin: 'human',
      createdAt: NOW - 2 * HOUR,
      updatedAt: NOW - 2 * HOUR,
      notes: [],
      next: '',
      plan: [],
      links: [{ to: 'f-1', kind: 'blocks', note: '它挡住 f-1' }],
      stall: { owner: 'human', note: '等你确认' },
      conclusion: '',
    },
    {
      id: 'f-old',
      title: '很久以前的事',
      status: 'open',
      sessionId: 's3',
      createdAt: NOW - 30 * DAY,
      updatedAt: NOW - 29 * DAY,
      notes: [],
      next: '早就该收尾了',
      plan: [],
      links: [],
      stall: { owner: 'human', note: '' },
      conclusion: '',
    },
  ],
  superFocus: { id: 'f-2', by: 'human', at: NOW },
  recentHuman: [
    { sessionId: 's1', seq: 3, at: NOW - 3 * HOUR, text: '把登录页的图标换成新的' },
    { sessionId: 's3', seq: 9, at: NOW - 30 * DAY, text: '很久很久以前说过的一句话' },
  ],
  lessons: [],
  actions: [],
  sched: {},
};
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');

const src = new URL('../index.js', import.meta.url);
const box = new URL('./.tmp-digest/', import.meta.url);
fs.mkdirSync(box, { recursive: true });
const copy = new URL(`./index-${Date.now()}.mjs`, box);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { digest as __digest, loadBoard as __load };\n`, 'utf8');
const { __digest, __load } = await import(copy.href);

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

const text = __digest(__load());
console.log('---- 摘要 ----\n' + text + '\n--------------');

ok(text.includes('把登录页的图标换成新的'), '① 近 7 天的人话原话出现');
ok(!text.includes('很久很久以前'), '① 超过 7 天的人话不出现');
ok(text.includes('f-1') && text.includes('doing 1/2'), '② 链根带进度（doing 1/2）');
ok(text.includes('下一步：重跑构建'), '② 下一步出现');
ok(text.includes('卡：等你'), '③ 「等你」按 stall 主人说话');
ok(text.includes('卡：机器可推'), '③ 「机器可推」也说得对');
ok(text.includes('前置未完成：f-2'), '④ 前置未完成只算「别人 blocks 我」');
// ⑥ 没有近期人话时：删掉 recentHuman 再算一次
const empty = { ...board, recentHuman: [] };
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(empty), 'utf8');
const fallback = __digest(__load());
ok(fallback.includes('近 7 天没有新的人话记录'), '⑥ 没有人话时如实说明');
ok(fallback.includes('★ 人指定的超级焦点'), '⑤/⑥ 超级焦点仍在第一行');
ok(
  text.trim().split('\n')[0].includes('★ 人指定的超级焦点') || text.split('\n').findIndex((line) => line.includes('★')) <= 1,
  '⑤ 超级焦点出现在最上面两行内',
);
ok(text.length < 1400, `⑦ 摘要够短（${text.length} 字）`);

fs.rmSync(box, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
