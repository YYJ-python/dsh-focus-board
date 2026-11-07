// f-620 真账本副本回算：把 f-560 的 run 伪造成「派给旧会话」，看新口径是否记 session-switched 而不是 no-scan。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-f560-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const realPath = path.join(os.homedir(), '.dsh', 'focus-board', 'board.json');
const real = JSON.parse(fs.readFileSync(realPath, 'utf8'));
real.items = real.items.filter((x) => x.id === 'f-560');
const sched = real.sched;
sched.enabled = true;
sched.jobs = [];
sched.waste = { rounds: 0, noop: 0, recent: [] };
sched.lastTick = 0;
sched.runs = {
  'f-560': {
    ...((sched.runs || {})['f-560'] || {}),
    autoRounds: 3,
    autoIdle: 2,
    autoGeneration: 8133,
    autoSessionId: 'session-OLD-DIFFERENT',
    autoSentAt: Date.now() - 1800000,
    autoNextAt: 0,
  },
};
sched.seen = { 'f-560': { seq: 377, at: Date.now() - 3600000 } };
sched.superFocus = { id: 'f-human', by: 'human' };
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(real));

const tmpDir = path.join(process.cwd(), 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copy = path.join(tmpDir, `probe-f620-${process.pid}.mjs`);
fs.writeFileSync(copy, `${fs.readFileSync('index.js', 'utf8')}\nexport { schedTick as __tick };\n`, 'utf8');
const { __tick } = await import(`${pathToFileURL(copy).href}?t=${Date.now()}`);
__tick(Date.now());

const after = JSON.parse(fs.readFileSync(path.join(home, 'focus-board', 'board.json'), 'utf8'));
const rows = (after.sched.waste && after.sched.waste.recent) || [];
const mine = rows.filter((r) => r.itemId === 'f-560');
console.log('f-560 样本:', JSON.stringify(mine.map((r) => ({ kind: r.kind, why: r.why, idle: r.idle }))));
const run = after.sched.runs['f-560'] || {};
console.log('run:', JSON.stringify({ gen: run.autoGeneration, sid: String(run.autoSessionId || '').slice(0, 24), idle: run.autoIdle }));
const logged = (after.actions || []).filter((a) => String(a.type || '').includes('auto-session-switched'));
console.log('留痕:', logged.length, '条');
fs.rmSync(copy, { force: true });
