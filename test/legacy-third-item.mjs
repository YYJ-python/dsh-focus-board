/**
 * f-726：改口缺「第三样」必须聚合成一条，不许逐条开单。
 *
 * 现场：9 条改口缺第三样 → doctor 开 9 张单 → 9 轮上下文 / 9 次收尾，只为 9 句话。
 *
 * 判据（3 组）：
 *  ① 3 条缺口 → doctor 只产出 **1 条** `correction-half-done` 聚合发现，detail 里带全部 id；
 *  ② 0 条缺口 → 不产出该发现；
 *  ③ 聚合发现的 next 里列出全部 id（执行者一轮就能全处理）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-third-'));
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
process.env.DSH_HOME = home;
process.env.FOCUS_BOARD_NO_SPAWN = '1';

const src = fs.readFileSync(path.join(repo, 'index.js'), 'utf8');
const tmpDir = path.join(repo, 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = path.join(tmpDir, 'index-third.mjs');
fs.writeFileSync(copyPath, `${src}\nexport { doctorScan as __scan };\n`, 'utf8');
const { __scan } = await import(pathToFileURL(copyPath).href);

let pass = 0;
const ok = (cond, name, detail) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${detail ? `（${detail}）` : ''}`);
    process.exitCode = 1;
  }
};

const now = Date.now();
const corrected = (id) => ({
  id,
  title: `${id} 改过口的条目`,
  status: 'done',
  lane: 'auto',
  origin: 'machine',
  updatedAt: now,
  notes: [{ at: now, text: '改口留痕：错在哪 / 改成什么' }],
  conclusion: '错在哪 A，改成什么 B。',
  next: '',
  artifacts: ['plugins/dsh-focus-board/index.js'],
  plan: [],
  links: [],
});
const board = {
  items: [corrected('f-1'), corrected('f-2'), corrected('f-3')],
  directions: [],
  actions: [],
  sched: { enabled: false, jobs: [], runs: {}, seen: {} },
};

const findings = __scan(board, now) || [];
const list = Array.isArray(findings) ? findings : findings.findings || [];
const third = list.filter((f) => String(f.id || '').includes('correction-half-done'));
ok(third.length === 1, '3 条缺口 → 只 1 条聚合发现', `实际 ${third.length}`);
ok(third[0] && /f-1/.test(third[0].detail) && /f-3/.test(third[0].detail), 'detail 里带全部 id', String(third[0] && third[0].detail));
ok(third[0] && /f-2/.test(third[0].next), 'next 里列出全部 id（一轮处理完）', String(third[0] && third[0].next).slice(0, 80));

/* ② 缺口清零 → 不出该发现 */
{
  const clean = { ...board, items: board.items.map((it) => ({ ...it, conclusion: `${it.conclusion} 同类：无（已收尾 0 处）` })) };
  const f2 = __scan(clean, now) || [];
  const l2 = Array.isArray(f2) ? f2 : f2.findings || [];
  ok(l2.filter((f) => String(f.id || '').includes('correction-half-done')).length === 0, '缺口清零后不再产出该发现');
}

fs.rmSync(copyPath, { force: true });
console.log(`\n${pass} passed · 临时账本 ${home}`);
