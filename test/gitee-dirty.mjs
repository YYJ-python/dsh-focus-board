/**
 * f-133 单测：Gitee 盘查造出的「未提交改动」条目必须是机机条目，且同 repo 不因数量变化重复开。
 *
 * 跑法：node test/gitee-dirty.mjs
 * 约定（skill dsh-plugin-testing）：DSH_HOME 指临时目录，账本写进去，跑完即弃。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dirty-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-dirty-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  ensureDirtyItem as __dirty,
  loadBoard as __load,
};
`,
  'utf8',
);
const { __dirty, __load } = await import(copyPath.href);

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

// 1) 新条目：机机车道，不向人要点头
const r1 = __dirty('superassets', 10, 'main');
const b1 = __load();
const it1 = b1.items.find((x) => x.id === r1.id);
ok(r1.ok && !r1.reused && it1, '造出条目');
// f-341 起 `directionId` 留空（以前固定写 d-8 —— 那是个已退役方向，条目会被挂在死方向上）。
// 补挂交给 doctor 的 auto-item-orphan，且只补到 active 方向。
ok(it1.lane === 'auto' && it1.directionId === '', 'lane=auto + 方向留空（不落进已退役方向）');
ok(it1.stall && it1.stall.owner === 'machine', 'stall 归机器，不再「等人点头」');
ok(it1.verify && it1.verify.mode === 'machine', '结果由机器自己核');
ok(/映射/.test(it1.next) && /commit/.test(it1.next), 'next 写明：先判归属，独立才 commit');
ok(it1.source === 'gitee' && it1.gitee && it1.gitee.repo === 'superassets', '保留 gitee 标记与 repo');

// 2) 同一个 repo、数量变了：复用同一条，不重开
const r2 = __dirty('superassets', 7, 'main');
const b2 = __load();
ok(r2.ok && r2.reused && r2.id === r1.id, '同 repo 复用同一条（数量变化不重开）');
const it2 = b2.items.filter((x) => x.gitee && !x.gitee.branch && x.gitee.repo === 'superassets');
ok(it2.length === 1, '同 repo 只有一条');
ok(b2.items.find((x) => x.id === r1.id).noteDirtyCount === 7, 'dirtyCount 更新到最新');
ok(/7 处/.test(b2.items.find((x) => x.id === r1.id).title), '标题跟着数量更新');

// 3) 另一个 repo：另开一条
const r3 = __dirty('superingest', 3, 'main');
const b3 = __load();
ok(r3.ok && !r3.reused && r3.id !== r1.id, '不同 repo 另开一条');
ok(b3.items.length === 2, '账本里两条');

// 4) 已收尾的旧条目不再挡住新条目
const b4 = __load();
const old = b4.items.find((x) => x.id === r1.id);
old.status = 'done';
old.updatedAt = Date.now();
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(b4, null, 2), 'utf8');
const r4 = __dirty('superassets', 2, 'main');
const b5 = __load();
ok(r4.ok && !r4.reused && r4.id !== r1.id, '旧条目收尾后，同类改动重新开一条');
ok(
  b5.items.filter((x) => x.status !== 'done' && x.gitee && x.gitee.repo === 'superassets').length === 1,
  '收尾后只剩一条在办',
);

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
