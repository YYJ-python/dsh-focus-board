/**
 * f-783 单测：方向不许是「空壳」—— 有原生定时任务、却一条提示词都没有。
 *
 * 来由（望月 2026-11-08 16:34 实录）：d-18 / d-19 / d-26 / d-27 四条生效方向 promptlen=0，
 * 却都带 nativeScheduleId。原生任务每小时唤醒一次，`composeDirectionPrompt` 拼出来的
 * 「留档原话（YYYY-MM-DD）：」后面是空白，机器读不到人到底要什么（d-26 那一轮就是这样醒的）。
 * 根因：save 路由 `dir.prompt = textOf(body.prompt)` 无条件覆盖 —— 只写 agentPreset 的
 * save（f-772 给四条方向写 cordis）把留档原话抹成了空串。
 *
 * 跑法：node test/direction-shell-prompt.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：DSH_HOME 先指向临时目录，真账本一个字节都不碰。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-shell-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-shell-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  directionAction as __direction,
  directionReport as __report,
  promptAfterSave as __pick,
  promptFromEvidence as __fromEvidence,
};
`,
  'utf8',
);
const { __direction, __report, __pick, __fromEvidence } = await import(copyPath.href);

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

const now = Date.now();
const cwd = process.cwd();
const emptyBoard = () => ({ seq: 0, dirSeq: 0, items: [], directions: [], sched: {}, actions: [] });

// ── 1. promptAfterSave：只改别的字段的 save 不许把留档原话抹掉 ────────────────
const p1 = __pick('原来的留档原话', { title: '只改标题', agentPreset: 'cordis' });
ok(p1.prompt === '原来的留档原话' && p1.ignored === false, '没带 prompt 字段 → 沿用旧值');

const p2 = __pick('原来的留档原话', { prompt: '   ' });
ok(p2.prompt === '原来的留档原话' && p2.ignored === true, 'prompt 只有空白 → 沿用旧值且报 ignored');

const p3 = __pick('原来的留档原话', { prompt: '新的要求' });
ok(p3.prompt === '新的要求' && p3.ignored === false, '带新值 → 覆盖');

const p4 = __pick('', { title: '新方向' });
ok(p4.prompt === '' && p4.ignored === false, '新方向没带 prompt → 空串（交给判据报空壳）');

// ── 2. promptFromEvidence：org 原话照录，不改写 ──────────────────────────────
const synth = __fromEvidence(['第一句原话', '  ', '第二句原话']);
ok(synth.includes('第一句原话') && synth.includes('第二句原话'), 'evidence 原话进 prompt');
ok(/自动从 evidence 原话合成/.test(synth), '合成文本标明来源');
ok(__fromEvidence([]) === '' && __fromEvidence(null) === '', '没有原话就返回空串');

// ── 3. propose：没有 prompt 但有 evidence → 用原话兜底，且能自动采纳 ─────────
const board = emptyBoard();
const r1 = __direction(
  board,
  {
    action: 'direction',
    mode: 'propose',
    title: '测试方向·证据兜底',
    evidence: ['人说的第一句', '人说的第二句'],
    confidence: 0.9,
    cwd,
  },
  'session-x',
  now,
);
ok(r1.ok === true, 'evidence 兜底后 propose 能建');
const d1 = board.directions[0];
ok(Boolean(d1 && d1.prompt && d1.prompt.includes('人说的第一句')), '落到 dir.prompt 的是原话');
ok(d1 && d1.status === 'active', '有提示词才允许自动采纳');

// ── 4. propose：prompt / intent / evidence 都没有 → 拒收 ────────────────────
const board2 = emptyBoard();
const r2 = __direction(
  board2,
  { action: 'direction', mode: 'propose', title: '测试方向·空壳', confidence: 0.9, cwd },
  'session-x',
  now,
);
ok(r2.ok === false, '既没 prompt 也没 evidence → 直接拒收');
ok((board2.directions || []).length === 0, '拒收时不落任何方向');

// ── 5. directionReport：空壳方向要出现在矛盾点与建议里 ──────────────────────
const shellBoard = {
  seq: 0,
  dirSeq: 2,
  items: [],
  sched: {},
  actions: [],
  directions: [
    {
      id: 'd-1',
      title: '空壳方向',
      prompt: '',
      status: 'active',
      enabled: true,
      cwd,
      schedule: { type: 'interval', intervalMin: 60 },
      runs: [],
      createdAt: now - 86400000 * 3,
      lastRunAt: now - 3600000,
    },
    {
      id: 'd-2',
      title: '正常方向',
      prompt: '有要求的',
      status: 'active',
      enabled: true,
      cwd,
      schedule: { type: 'interval', intervalMin: 60 },
      runs: [],
      createdAt: now - 86400000 * 3,
      lastRunAt: now - 3600000,
    },
  ],
};
const report = __report(shellBoard, now);
const row1 = (report.directions || []).find((row) => row.id === 'd-1');
const row2 = (report.directions || []).find((row) => row.id === 'd-2');
ok(row1 && row1.shell === true && row1.promptChars === 0, 'd-1 被标成空壳（shell=true / promptChars=0）');
ok(row2 && row2.shell === false && row2.promptChars > 0, 'd-2 正常（shell=false）');
ok(
  (report.contradictions || []).some((line) => line.includes('d-1 是空壳方向')),
  '矛盾点里点名空壳方向',
);
ok(
  !(report.contradictions || []).some((line) => line.includes('d-2 是空壳方向')),
  '正常方向不被误报',
);
ok(
  (report.advice || []).some((line) => /补提示词/.test(line.text || '') && /d-1/.test(line.text || '')),
  '建议里给出「补提示词」并点名 d-1',
);
ok(
  !(report.advice || []).some((line) => /补提示词/.test(line.text || '') && /d-2/.test(line.text || '')),
  '建议不点名正常方向',
);

// ── 6. 停用的方向不算空壳（只报还在生效、会被按点唤醒的）─────────────────────
const offBoard = {
  ...shellBoard,
  directions: [{ ...shellBoard.directions[0], enabled: false, status: 'proposed' }, shellBoard.directions[1]],
};
const offReport = __report(offBoard, now);
ok(
  !(offReport.contradictions || []).some((line) => line.includes('空壳方向')),
  '停用/候选方向不报空壳',
);

console.log(`\n${pass} passed`);
if (process.exitCode) console.error('有断言失败');
