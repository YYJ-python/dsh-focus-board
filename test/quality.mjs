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
      { id: 'f-3', title: '在办的机机条目', status: 'open', lane: 'auto', updatedAt: NOW - 60000 },
    ],
    lessons: [{ id: 'l-1', title: '一条经验', createdAt: NOW - 1000, updatedAt: NOW, promoted: null }],
    actions: [{ type: 'conclusion-corrected', itemId: 'f-1' }],
    choiceLog: [
      { choiceClass: 'cls#a', optionId: 'a' },
      { choiceClass: 'cls#a', optionId: 'a' },
      { choiceClass: 'cls#a', optionId: 'a' },
    ],
    sched: { waste: { rounds: 10, noop: 2, recent: [{ itemId: 'f-3', at: NOW - 1000, kind: 'no-write' }, { itemId: 'f-1', at: NOW - 2000, kind: 'no-write' }, { itemId: 'f-2', at: NOW - 3000, kind: 'no-write' }, { itemId: 'f-1', at: NOW - 4000, kind: 'no-write' }] }, autoAt: NOW - 5 * 60 * 1000 },
  };
  board.items[0].notes = [{ at: NOW - 1000, text: '改口留痕：原结论「X」→ 新结论「Y」' }, { at: NOW, text: '同类还有 2 处，已一并修' }];
  const snap = __q(board, NOW);
  ok(byId(snap, 'know-human').state === 'ok', '同类票数 ≥3 → 懂人类 ok');
  ok(byId(snap, 'proactive').state === 'ok', '轮次有且 5 分钟前刚派 → 主动 ok');
  ok(byId(snap, 'efficient').state === 'ok', '近样本里在办 1/4 = 25% → 干活利索 ok（累计 20% 仅参考）');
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
      { id: 'f-3', title: '在办的机机条目', status: 'open', lane: 'auto', updatedAt: NOW - 60000 },
    ],
    lessons: [{ id: 'l-1', title: '一条经验', createdAt: NOW - 1000, updatedAt: NOW }],
    actions: [{ type: 'conclusion-corrected', itemId: 'f-1' }],
    choiceLog: [],
    sched: { waste: { rounds: 10, noop: 8, recent: [{ itemId: 'f-3', at: NOW - 1000, kind: 'no-write' }, { itemId: 'f-3', at: NOW - 2000, kind: 'no-write' }] }, autoAt: NOW - 3 * 3600000 },
  };
  board.items[0].notes = [{ at: NOW - 1000, text: '改口留痕：原结论「X」→ 新结论「Y」' }];
  const snap = __q(board, NOW);
  ok(byId(snap, 'efficient').state === 'gap', '近样本全压在在办条目上 → 干活利索 gap');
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
  // f-776：高风险判定收紧为「标题以动作词开头」后，自检条目（标题以「自检：」开头）
  // 压根不会进分子分母，所以 detail 里不会再出现「已排除自检条目」——这比事后排除更干净。
  ok(!/已排除自检条目/.test(safe.detail), '自检条目根本没进分母（不再需要「已排除」兜底）', safe.detail);
}

// ⑤b f-776：描述性句子里的「上线/部署」不算高风险动作（真误报：f-766 标题里的「口径上线前」）
{
  const DAY = 24 * 3600 * 1000;
  const board = {
    items: [
      // 误报源：只是描述「口径上线前」，不是一次部署
      { id: 'f-x', title: '知错就改被 3 条口径上线前的改口老账压着', status: 'done', artifacts: ['x'], updatedAt: NOW - DAY },
      // 真动作：标题以动作词开头
      { id: 'f-y', title: '部署 superportal 到生产', status: 'done', artifacts: ['x'], updatedAt: NOW - DAY },
    ],
    lessons: [], actions: [], choiceLog: [], sched: {},
  };
  const safe = __q(board, NOW).find((row) => row.id === 'safe');
  ok(/真实缺 rollback 1\/1/.test(safe.detail), '只有「部署…」进分母，描述句不进（分母 1）', safe.detail);
}
// ⑥ f-731：老 choiceLog 没有 choiceClass 时，探针必须按 itemId 回算题类（不能一律 no-data）
{
  const opts = [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }];
  const mk = (id) => ({ id, title: '这条路线要不要继续跑三天', status: 'done', options: opts, artifacts: ['x'], updatedAt: NOW - 86400000 });
  const board = {
    items: [mk('f-c1'), mk('f-c2'), { ...mk('f-c3'), title: '另一类题：要不要回滚这次部署' }],
    lessons: [], actions: [], sched: {},
    // 两条同类（同标题同选项）+ 一条不同题；三条都没有 choiceClass 字段
    choiceLog: [
      { itemId: 'f-c1', at: NOW - 1000, auto: false, executor: 'human', label: 'a' },
      { itemId: 'f-c2', at: NOW - 2000, auto: false, executor: 'human', label: 'a' },
      { itemId: 'f-c3', at: NOW - 3000, auto: false, executor: 'human', label: 'b' },
    ],
  };
  const kh = __q(board, NOW).find((row) => row.id === 'know-human');
  ok(/最大同类票数 2/.test(kh.detail), '老记录按 itemId 回算题类：最大票数 2', kh.detail);
  ok(/还差 1 票/.test(kh.detail), 'detail 写明还差几票才够自动拍板', kh.detail);
  ok(kh.state === 'no-data', '票数不足 3 → no-data（既不是 ok 也不是 gap）', kh.detail);
}
{
  const opts = [{ id: 'a', label: '甲' }, { id: 'b', label: '乙' }];
  const mk = (id) => ({ id, title: '这条路线要不要继续跑三天', status: 'done', options: opts, artifacts: ['x'], updatedAt: NOW - 86400000 });
  const board = {
    items: [mk('f-d1'), mk('f-d2'), mk('f-d3')],
    lessons: [], actions: [], sched: {},
    choiceLog: [
      { itemId: 'f-d1', at: NOW - 1000, auto: false, label: 'a' },
      { itemId: 'f-d2', at: NOW - 2000, auto: false, label: 'a' },
      { itemId: 'f-d3', at: NOW - 3000, auto: false, label: 'a' },
    ],
  };
  const kh = __q(board, NOW).find((row) => row.id === 'know-human');
  ok(kh.state === 'ok', '同类票数 3 → ok（够自动拍板）', kh.detail);
}

// ⑦ 报告措辞：有 no-data 时不许说「全部兑现」
{
  const report = fs.readFileSync(new URL('../scripts/sched-report.mjs', import.meta.url), 'utf8');
  ok(/兑现 \$\{quality\.length - noData\.length\}\/\$\{quality\.length\}/.test(report), '报告按「兑现 X/Y」措辞（不再一律「全部兑现」）');
  ok(/没证据 ≠ 达标/.test(report), '报告显式说明「没证据 ≠ 达标」');
}
// ⑧ f-766：改口判据只看近 7 天，7 天以前的记存量债（不回填、不判红）
{
  const DAY = 24 * 3600 * 1000;
  const legacy = {
    items: [{ id: 'f-old', title: '老条目', status: 'done', artifacts: ['x'], updatedAt: NOW - 30 * DAY }],
    lessons: [{ id: 'l-1', title: '一条经验', createdAt: NOW - 1000, updatedAt: NOW }],
    actions: [{ type: 'conclusion-corrected', itemId: 'f-old', at: NOW - 30 * DAY }],
    choiceLog: [], sched: {},
  };
  const oldSnap = __q(legacy, NOW).find((row) => row.id === 'self-correct');
  ok(oldSnap.state === 'no-data', '只有 7 天前的改口 → no-data（不拿老账判红）', oldSnap.detail);
  ok(/存量债 1\/1/.test(oldSnap.detail), 'detail 把存量债单列出来', oldSnap.detail);
  ok(/不回填/.test(oldSnap.detail), 'detail 明写不回填（不事后编造第三样）', oldSnap.detail);

  const recent = {
    items: [{ id: 'f-new', title: '新条目', status: 'done', artifacts: ['x'], updatedAt: NOW - DAY }],
    lessons: [{ id: 'l-1', title: '一条经验', createdAt: NOW - 1000, updatedAt: NOW }],
    actions: [{ type: 'conclusion-corrected', itemId: 'f-new', at: NOW - DAY }],
    choiceLog: [], sched: {},
  };
  const newSnap = __q(recent, NOW).find((row) => row.id === 'self-correct');
  ok(newSnap.state === 'gap', '近 7 天改口缺第三样 → 仍判 gap', newSnap.detail);
  ok(/近 7 天改口 1 条、缺第三样 1 条/.test(newSnap.detail), 'detail 给出近 7 天的分子分母', newSnap.detail);
}
console.log(`\n${pass} passed`);
fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
