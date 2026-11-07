/**
 * f-341 单测：同一批未提交改动不该每轮刷新条目。
 *
 * 实测：superassets 的 3 处改动先后被 f-320、f-341 两条「有未提交改动」条目接手，
 * 每次盘查都刷新 updatedAt / 标题，条目永远不进 idle，同一段「映射归属」被重复派活。
 * 修法：board.dirtyAcks[repo] 记文件数，数量一致时只回 reused（不动 updatedAt）。
 * 另外 directionId 不再写死已退役的 d-8。
 *
 * 跑法：node test/dirty-ack.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dirtyack-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-dirty-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { ensureDirtyItem as __ensure };\n`, 'utf8');
const { __ensure } = await import(copy.href);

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

const read = () => JSON.parse(fs.readFileSync(path.join(home, 'focus-board', 'board.json'), 'utf8'));

// 1) 第一次：建条目、记 ack
const first = __ensure('superassets', 3, 'main');
ok(first.reused === false && first.id, `首次建条目（${first.id}）`);
let board = read();
const item = board.items.find((x) => x.id === first.id);
ok(item && item.directionId === '', '新条目不再挂已退役的 d-8');
ok(board.dirtyAcks && board.dirtyAcks.superassets && board.dirtyAcks.superassets.count === 3, '记下确认（count=3）');
const firstUpdated = item.updatedAt;

// 2) 同一数量再扫：不再刷新
const second = __ensure('superassets', 3, 'main');
ok(second.reused === true && second.acked === true, '同数量 → reused + acked');
board = read();
const again = board.items.find((x) => x.id === first.id);
ok(again.updatedAt === firstUpdated, 'updatedAt 没被推后（条目不进空转）');

// 3) 数量变了：重新激活
const third = __ensure('superassets', 5, 'main');
ok(third.reused === false || third.acked !== true, '数量变化 → 重新建/激活');
board = read();
ok(board.dirtyAcks.superassets.count === 5, 'ack 更新为新数量');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
