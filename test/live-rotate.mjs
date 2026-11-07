/**
 * f-616 端到端（不碰真账本）：用真实 board.json 的副本 + 真实会话文件体积，跑 ensureSuperSession。
 * 期望：旧超焦会话 3.2MB > 2.5MB 上限 → 新建接管 + 留痕 super-session-rotated + 记进 superRetired。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = process.env.FB_TEST_HOME;
if (!home) throw new Error('需要 FB_TEST_HOME（指向 board.json 副本所在目录）');
process.env.DSH_HOME = home;
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
const tmpPath = path.join(process.cwd(), 'test', '.tmp', `idx-rot-${process.pid}.mjs`);
fs.writeFileSync(tmpPath, `${src}\nexport { ensureSuperSession as __ensure, sessionBytesOf as __bytes };\n`, 'utf8');
const m = await import(pathToFileURL(tmpPath).href);

const boardFile = path.join(home, 'focus-board', 'board.json');
const board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
const old = board.sched.superSessionId;
console.log(`旧 superSessionId = ${old} | 真实体积 = ${(m.__bytes(old) / 1048576).toFixed(2)} MB`);

const calls = [];
const controller = { async create() { calls.push(1); return { sessionId: `session-rotated-${calls.length}` }; } };
const item = (board.items || []).find((entry) => entry.id === (board.superFocus && board.superFocus.id)) || { id: 'f-x', directionId: '' };
const got = await m.__ensure(controller, board, item);

const after = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
console.log(`返回 = ${got} | create 次数 = ${calls.length}`);
console.log(`新 sched.superSessionId = ${after.sched.superSessionId}`);
console.log(`superRetired = ${JSON.stringify(after.sched.superRetired)}`);
const rot = (after.actions || []).filter((a) => a.type === 'super-session-rotated').pop();
console.log(`rotated 留痕 = ${JSON.stringify(rot && { from: rot.from, to: rot.to, fromMB: rot.fromMB, limit: rot.limit })}`);

const ok = got !== old && after.sched.superSessionId === got && rot && rot.from === old && Number(rot.fromMB) > 2.5;
console.log(ok ? 'PASS 超焦会话已轮换且留痕完整' : 'FAIL 未按预期轮换');
process.exitCode = ok ? 0 : 1;
