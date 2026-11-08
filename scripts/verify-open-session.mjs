/**
 * f-748 只读探针：验证「去对话 / 提问处」两个入口真的落地了。
 *
 * 为什么不用「人点一下」当唯一验收：能机器核的三件事先核死，人只需最后确认观感。
 *   ① 运行中的宿主**确实在发**带这段逻辑的前端包（拉 client.js 看有没有「提问处」与 workSessionOf）；
 *   ② 账本里存在 `fromSessionId !== sessionId` 的已收尾条目（f-762/f-763 这类），
 *      且按客户端同一套规则算出来的「干活处 / 提问处」是两个不同会话；
 *   ③ 源码里 `openAtTurn` 的目标取的是 `workSessionOf`，不是 `sendSessionId`。
 *
 * 用法：node scripts/verify-open-session.mjs [GUI 地址]
 * 退出码：0 三道都过；1 有不过的（逐条打印）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const gui = (process.argv[2] || process.env.FOCUS_GUI_URL || 'http://127.0.0.1:64430').replace(/\/$/, '');
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
let failed = 0;
const ok = (cond, name, extra = '') => {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed += 1;
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
};

// ① 运行中的宿主在发哪个前端包
let bundle = '';
try {
  const res = await fetch(`${gui}/focus-board/client.js`);
  bundle = await res.text();
  ok(res.status === 200, `前端包可取（${gui}/focus-board/client.js）`, `status=${res.status}`);
} catch (error) {
  ok(false, '前端包可取', String(error && error.message));
}
if (bundle) {
  ok(bundle.includes('提问处'), '包里有「提问处」按钮');
  ok(bundle.includes('workSessionOf'), '包里有 workSessionOf（干活处口径）');
  ok(bundle.includes('askSessionOf'), '包里有 askSessionOf（提问处口径）');
}

// ② 账本里真有「干活处 ≠ 提问处」的已收尾条目，并复算两个目标
const boardPath = path.join(home, 'focus-board', 'board.json');
const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
const items = Array.isArray(board.items) ? board.items : [];
const workOf = (item) => {
  const doneish = item.status === 'done' || item.status === 'dropped';
  if (doneish) return item.sessionId || item.sendSessionId || '';
  return item.sendSessionId || item.sessionId || '';
};
const askOf = (item) => {
  const ask = item.fromSessionId || '';
  return ask && ask !== workOf(item) ? ask : '';
};
const samples = items.filter((it) => it && askOf(it)).slice(0, 5);
ok(samples.length > 0, '账本里存在「干活处 ≠ 提问处」的条目', `实 ${samples.length} 条`);
for (const it of samples.slice(0, 3)) {
  const work = workOf(it);
  const ask = askOf(it);
  ok(Boolean(work && ask && work !== ask), `${it.id}：干活处 ≠ 提问处`, `work=${work.slice(0, 20)} ask=${ask.slice(0, 20)}`);
  console.log(`     ${it.id} → 去对话 ${work.slice(0, 26)} · 提问处 ${ask.slice(0, 26)}`);
}

// ③ 源码：openAtTurn 的目标必须是 workSessionOf
//    注意它是 `const openAtTurn = async (entry) => {`，不是 `function openAtTurn(...)` ——
//    第一版按 function 找，切片为空、断言假失败（本条因此留了个坑）。
const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const at = src.search(/(?:function\s+openAtTurn|const\s+openAtTurn\s*=)/);
ok(at >= 0, 'client.js 里能定位 openAtTurn');
const openAt = at >= 0 ? src.slice(at, at + 1400) : '';
ok(/workSessionOf\(/.test(openAt), 'openAtTurn 的落点用 workSessionOf', openAt.split('\n').find((l) => /target\s*=/.test(l)) || '(未找到 target 赋值)');
ok(!/const\s+target\s*=\s*sessionOf\(/.test(openAt), 'openAtTurn 没有退回 sendSessionId 口径', '');

console.log(failed ? `\n${failed} 项未过` : '\n全部通过');
process.exit(failed ? 1 : 0);
