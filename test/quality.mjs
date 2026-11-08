/**
 * f-535 单测：七品质注册表的探针。
 * 判据（d-18 第 7 条最后一句）：「本文件与七条判据本身也要能被 doctor 检查」。
 * 三态语义要守住：ok=达标 / gap=机制没兑现 / no-data=还没样本（不许把「没数据」当红灯）。
 *
 * 跑法：node test/quality.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-quality-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify({ version: 1, seq: 1, items: [], lessons: [], directions: [], sched: {}, actions: [] }), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify({ version: 1, seq: 0, grants: [] }), 'utf8');
fs.writeFileSync(path.join(home, 'focus-board', 'secrets.json'), '{}', 'utf8');

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-quality-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}
export { qualitySnapshot as __q, doctorScan as __scan };
`,
  'utf8',
);
const { __q, __scan } = await import(copy.href);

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

const NOW = new Date('2026-11-07T18:00:00+08:00').getTime();
const byId = (snap, id) => snap.find((row) => row.id === id) || {};

// ① 空账本：不许把「没数据」当红灯（gap），只能是 no-data
{
  const snap = __q({ items: [], lessons: [], actions: [], sched: {} }, NOW);
  ok(snap.length === 7, '七条品质一条不少');
  ok(byId(snap, 'know-human').state !== 'gap', '空 choiceLog → no-data 不是 gap');
  ok(byId(snap, 'proactive').state === 'gap', '没有任何机机轮次 → 主动这条是 gap');
  ok(byId(snap, 'evolve').state === 'gap', '经验库空 → 自我进化 gap');
}

// ② 达标组合
{
  const board = {
    items: [
      { id: 'f-1', title: '普通收尾', status: 'done', artifacts: ['docs/a.md'], lane: 'auto' },
      { id: 'f-2', title: '部署上线了', status: 'done', artifacts: ['docs/b.md'], rollback: 'git revert abc1234', lane: 'auto' },
    ],
    lessons: [{ id: 'l-1', title: '一条经验', createdAt: NOW - 1000, updatedAt: NOW, promoted: null }],
    actions: [{ type: 'conclusion-corrected', itemId: 'f-1' }],
    choiceLog: [
      { choiceClass: 'cls#a', optionId: 'a' },
      { choiceClass: 'cls#a', optionId: 'a' },
      { choiceClass: 'cls#a', optionId: 'a' },
    ],
    sched: { waste: { rounds: 10, noop: 2 }, autoAt: NOW - 5 * 60 * 1000 },
  };
  board.items[0].notes = [{ at: NOW - 1000, text: '改口留痕：原结论「X」→ 新结论「Y」' }, { at: NOW, text: '同类还有 2 处，已一并修' }];
  const snap = __q(board, NOW);
  ok(byId(snap, 'know-human').state === 'ok', '同类票数 ≥3 → 懂人类 ok');
  ok(byId(snap, 'proactive').state === 'ok', '轮次有且 5 分钟前刚派 → 主动 ok');
  ok(byId(snap, 'efficient').state === 'ok', '空转 2/10 = 20% → 干活利索 ok');
  ok(byId(snap, 'trace').state === 'ok', '两条 done 都有 artifact → 留痕 ok');
  ok(byId(snap, 'safe').state === 'ok' && /100%/.test(byId(snap, 'safe').detail), '高风险 1/1 有 rollback → 不怕犯错 ok');
  ok(byId(snap, 'self-correct').state === 'ok', '改口写了「同类还有 2 处」→ 知错就改 ok');
  ok(byId(snap, 'evolve').state === 'ok', '经验库有内容 → 自我进化 ok');
  const findings = __scan(board, NOW).filter((row) => row.kind === 'quality-unproven');
  ok(findings.length === 0, '全部兑现时不出 quality-unproven');
}

// ③ 不达标组合：空转 80%、rollback 覆盖 0/2、改口缺第三样
{
  const board = {
    items: [
      { id: 'f-1', title: '部署上线了', status: 'done', artifacts: ['docs/a.md'], lane: 'auto' },
      { id: 'f-2', title: '生产库写迁移', status: 'done', artifacts: ['docs/b.md'], lane: 'auto' },
    ],
    lessons: [{ id: 'l-1', title: '一条经验', createdAt: NOW - 1000, updatedAt: NOW }],
    actions: [{ type: 'conclusion-corrected', itemId: 'f-1' }],
    choiceLog: [],
    sched: { waste: { rounds: 10, noop: 8 }, autoAt: NOW - 3 * 3600000 },
  };
  board.items[0].notes = [{ at: NOW - 1000, text: '改口留痕：原结论「X」→ 新结论「Y」' }];
  const snap = __q(board, NOW);
  ok(byId(snap, 'efficient').state === 'gap', '空转 80% > 50% → 干活利索 gap');
  ok(byId(snap, 'safe').state === 'gap', '两条高风险都没 rollback → 不怕犯错 gap');
  ok(byId(snap, 'self-correct').state === 'gap', '改口没写同类 → 知错就改 gap');
  const findings = __scan(board, NOW).filter((row) => row.kind === 'quality-unproven');
  ok(findings.length === 1, '三个问题汇总成 1 条 finding（不是 3 条噪声）');
  ok(/干活利索/.test(findings[0].detail) && /不怕犯错/.test(findings[0].detail) && /知错就改/.test(findings[0].detail), 'finding 里点名了哪几条没兑现');
}

// ④ f-600：留痕/不怕犯错按「近 7 天」判，但存量债必须照样报出来
{
  const DAY = 24 * 3600 * 1000;
  const board = {
    items: [
      // 老账：30 天前收尾、没产物没证据（存量债）
      { id: 'f-old', title: '老条目', status: 'done', lane: 'auto', updatedAt: NOW - 30 * DAY },
      // 新账：近 7 天收尾，都带产物
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `f-new-${i}`,
        title: '新条目',
        status: 'done',
        lane: 'auto',
        artifacts: ['docs/x.md'],
        updatedAt: NOW - DAY,
      })),
    ],
    lessons: [],
    actions: [],
    sched: {},
  };
  const snap = __q(board, NOW);
  const trace = snap.find((row) => row.id === 'trace');
  ok(trace.state === 'ok', '近 7 天都带产物 → 留痕判 ok（不被 30 天前的老账拖红）', trace.detail);
  ok(/存量债 1\/21/.test(trace.detail), '存量债照样报出来（1/21）', trace.detail);
}
// ⑤ f-711：自检条目不算高风险动作 —— 别让它们充在分母里把覆盖率压红
{
  const DAY = 24 * 3600 * 1000;
  const board = {
    items: [
      // 真实高风险、有 rollback
      { id: 'f-a', title: '部署到生产并回读', status: 'done', artifacts: ['x'], rollback: 'git revert abc', updatedAt: NOW - DAY },
      // 真实高风险、没有 rollback
      { id: 'f-b', title: '生产库写迁移', status: 'done', artifacts: ['x'], updatedAt: NOW - DAY },
      // 自检条目：标题里带「部署/迁移」，但它本身不是高风险动作（不该进分母）
      { id: 'f-c', title: '自检：f-x「部署窗口」已收尾', status: 'done', artifacts: ['x'], updatedAt: NOW - DAY },
      { id: 'f-d', title: '自检：f-y「迁移」是高风', status: 'done', artifacts: ['x'], updatedAt: NOW - DAY },
    ],
    lessons: [], actions: [], sched: {},
  };
  const snap = __q(board, NOW);
  const safe = snap.find((row) => row.id === 'safe');
  ok(safe.state === 'gap', '真实高风险 1 缺 rollback / 2 → 仍判 gap（不被自检条目稀释成通过）', safe.detail);
  ok(/真实缺 rollback 1\/2/.test(safe.detail), '分母只剩真实高风险（2 条）', safe.detail);
  ok(/已排除自检条目 2 条/.test(safe.detail), 'detail 写明排除了几条自检条目', safe.detail);
}
console.log(`\n${pass} passed`);
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
