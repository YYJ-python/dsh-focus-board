/**
 * f-734 回归：人提了、却没被任何条目接住的诉求，必须在每步注入里现形。
 *
 * 线上形状（2026-11-08）：一句 6 段诉求，截流只给命中 d-23 的那 1 段建了 f-727，
 * 另外 5 段落进 board.sched.unmatched，intake.log 原话「不属于任何方向，没建条目」。
 * 面板不渲染、注入不提 → 人事后才发现需求丢了。
 *
 * 这里钉住四件事：
 *   1) 未命中方向的片段会被算进「未收编」，命中过的那段不算（已被条目承载）；
 *   2) 只报最近一批人话，别把 24h 全池算进来（2026-11-08 实测：全池算是 96 条，噪音）；
 *   3) 系统语料（DSH 提醒 / 后台任务通知）不算人话；
 *   4) 注入里不能出现字面量 \n —— 同一个函数里机机那行原来是 `\\n`，线上真的渲染成
 *      "…\n- 机机 1 条"，这次一起修掉，免得再退回去。
 *
 * 跑法：node test/unclaimed-unmatched.mjs
 */
import fs from 'node:fs';

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy-f734.mjs', tmpDir);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { unclaimedDemands as __unclaimed, digest as __digest, unmatchedPool as __pool };\n`,
  'utf8',
);
const { __unclaimed, __digest, __pool } = await import(copy.href);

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

const NOW = 1794107943256;
const HOUR = 60 * 60 * 1000;

// 线上真实那句（截断到 240 字是 intake 的存法，这里照原样）
const SEG = {
  routes: '不过，我在新阵列的http://172.20.28.29:8000/olap/routes看板中没有看到这个路线，是还没有从旧阵列中搬过来吗',
  toProducts: '我最终需要的是 品牌费用 的数据，出现在 public.货盘 ；现有的「品牌推广_小红书」路线、「运维_品牌费装载」路线是都不负责处理到这一步的吧',
  routesOnLedger: '处理品牌费到台账表的路线，目前是不是「品牌推广_小红书」、「运维_品牌费装载」这两条呢',
  missedAny: '我有没有漏掉',
  reconcile: '一个三方对账的任务，你帮我看看：plan.finance_report 中的「品牌费用」、public.货盘 中的「品牌费用」 这两个表中的按月按店铺的总数理论上一摸一样才对',
  tax: '因为负责人提供的excel表中的「金额(返点后)」这个表是和plan.finance_report 中的「品牌费用」中人工对齐过的',
};

const boardOf = (unmatched, items = []) => ({
  items,
  sched: { unmatched },
});

const rows = (at, texts) => texts.map((text) => ({ at, text, sessionId: 'session-x' }));

// 只被 routes 那一段承载的条目（线上 f-727 就是这样）
const carrier = {
  id: 'f-727',
  title: SEG.routes,
  intent: `${SEG.toProducts}\n${SEG.routes}\n${SEG.routesOnLedger}\n\n${SEG.reconcile}\n${SEG.tax}`,
  humanAsk: SEG.routes,
  status: 'open',
  lane: 'auto',
  origin: 'human',
  updatedAt: NOW - HOUR,
};

const allSegs = Object.values(SEG);
const board = boardOf([...rows(NOW - HOUR, allSegs)], [carrier]);

// 1) 五段没被接住的要算出来；routes 那段被 f-727 承载，不算
const unclaimed = __unclaimed(board, NOW);
ok(unclaimed.length === 5, '6 段里被承载 1 段 → 未收编 5 条', `实际 ${unclaimed.length}`);
ok(
  !unclaimed.some((row) => row.text === SEG.routes),
  '已被 f-727 承载的那段不再算未收编',
);
ok(
  unclaimed.some((row) => row.text === SEG.reconcile),
  '三方对账那段在未收编里（线上确实丢了）',
);

// 2) 24h 窗口：48 小时前的老片段不进注入
const oldBoard = boardOf([...rows(NOW - HOUR, [SEG.missedAny]), ...rows(NOW - 48 * HOUR, [SEG.tax])], []);
ok(__unclaimed(oldBoard, NOW).length === 1, '超过 24h 的老片段不进注入', `实际 ${__unclaimed(oldBoard, NOW).length}`);

// 2b) 只报最近一批：更早那批（哪怕 20 段）不算进来 —— 线上全池算成 96 条的那条回归
const manyOld = Array.from({ length: 20 }, (_, i) => `历史里没被接住的第 ${i} 段诉求，别算进这一行`);
const batchBoard = boardOf(
  [...rows(NOW - 8 * HOUR, manyOld), ...rows(NOW - HOUR, [SEG.reconcile, SEG.tax])],
  [],
);
ok(__unclaimed(batchBoard, NOW).length === 2, '只报最近一批（旧批 20 段不算进计数）', `实际 ${__unclaimed(batchBoard, NOW).length}`);

// 3) 系统语料不算人话
const sysBoard = boardOf(
  [
    ...rows(NOW - HOUR, [
      'background job bash-1ac8af1005fe4ed3 (bash: cd /c/x && python y.py) finished',
      'This is a scheduled message from the user\nschedule_id_json: {"a":1}',
      SEG.tax,
    ]),
  ],
  [],
);
ok(__unclaimed(sysBoard, NOW).length === 1, '后台任务通知 / 计划提醒不算未收编', `实际 ${__unclaimed(sysBoard, NOW).length}`);

// 4) 同一句重复落两次只报一次
const dupBoard = boardOf([...rows(NOW - HOUR, [SEG.tax]), ...rows(NOW - HOUR, [SEG.tax])], []);
ok(__unclaimed(dupBoard, NOW).length === 1, '同片段重复只算一条');

// 5) 注入里真的有这一行，且不带字面量 \n
const text = __digest(board, NOW);
ok(text.includes('上一句人话里 5 段没进任何条目'), '注入里出现「上一句人话里 5 段没进任何条目」', text.slice(0, 200));
ok(!text.includes('undefined'), '注入里没有 undefined（曾经把 oneLine 用在纯文本上）', JSON.stringify(text.slice(-140)));
ok(!text.includes('\\n'), '注入里没有字面量 \\n（机机那行原来有）', JSON.stringify(text.slice(-120)));
ok(text.includes('\n- 上一句人话里'), '未收编那行是真实换行开头');

// 6) 没有未收编时不出现这一行（不能变成每步都挂一句噪音）
const clean = __digest(boardOf([], [carrier]), NOW);
ok(!clean.includes('上一句人话里'), '池子为空时不出现未收编行');

// 7) 只读：算一遍不改账本
const snapshot = JSON.stringify(board);
__unclaimed(board, NOW);
ok(JSON.stringify(board) === snapshot, 'unclaimedDemands 不改账本（只读）');

// 8) 面板用整段池（/sched 的 unclaimed 段）：carried 标出来，别把「已承载」也标成没进条目
const pool = __pool(board, NOW);
ok(pool.length === 6, '池子给面板的是整段 24h（6 段都在）', `实际 ${pool.length}`);
ok(pool.filter((row) => row.carried).length === 1, '池子里只有被 f-727 承载的那 1 段标 carried');
ok(
  pool.every((row, index) => index === 0 || pool[index - 1].at <= row.at),
  '池子按时间升序（面板倒序取最近 20 条）',
);

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
