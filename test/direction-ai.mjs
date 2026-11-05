/**
 * f-113 单测：AI 从人的提示词里归纳大方向（候选 / 自动采纳 / 去重 / 发现轮）。
 *
 * 跑法：node test/direction-ai.mjs
 * 约定（经验 l-2 / skill dsh-plugin-testing）：进程级 DSH_HOME 先指向临时目录，
 * 账本全落在里面，跑完即弃，一个字节都不碰真 board.json。
 * 内部函数没有导出，所以把 index.js 复制到 test/.tmp/ 再在末尾追加导出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dir-'));
process.env.DSH_HOME = home;
// 别让后台的原生任务创建真的跑起来（这里没有 pluginCtx，建也建不成）。
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-copy-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  directionAction as __direction,
  directionDiscovery as __discover,
  normalizeDirections as __norm,
  nativeTimingOf as __timing,
  isSystemishText as __systemish,
  isHumanPromptText as __human,
  isSentResult as __sent,
};
`,
  'utf8',
);
const { __direction, __discover, __norm, __timing, __systemish, __human, __sent } = await import(copyPath.href);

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

const now = Date.now();
const cwd = process.cwd();
const emptyBoard = () => ({ seq: 0, dirSeq: 0, items: [], directions: [], sched: {}, actions: [] });

// 1) propose：低置信度 → 候选、未启用、来源是 ai
const board = emptyBoard();
const r1 = __direction(
  board,
  { action: 'direction', mode: 'propose', title: '测试方向A', prompt: '把 A 这件事持续做好', tags: ['aaa', '测试A'], confidence: 0.5, cwd },
  'session-x',
  now,
);
ok(r1.ok && r1.id === 'd-1', 'propose 建出 d-1');
const d1 = board.directions[0];
ok(d1 && d1.status === 'proposed' && d1.enabled === false && d1.origin === 'ai', '低置信度留在候选且未启用');
ok(Array.isArray(d1.tags) && d1.tags.includes('aaa'), '关键词落库');
ok(d1.confidence === 0.5, '置信度落库');

// 2) 去重：同标题不再开第二条
const r2 = __direction(
  board,
  { action: 'direction', mode: 'propose', title: '测试方向A', prompt: '重复的', cwd },
  'session-x',
  now,
);
ok(r2.ok && r2.id === 'd-1' && board.directions.length === 1, '同标题不重复建');

// 3) accept：候选 → 生效
const r3 = __direction(board, { action: 'direction', mode: 'accept', id: 'd-1' }, 'session-x', now);
ok(r3.ok && board.directions[0].status === 'active' && board.directions[0].enabled === true, 'accept 后生效');

// 4) 高置信度 → 自动采纳（人只做刹车）
const board2 = emptyBoard();
const r4 = __direction(
  board2,
  { action: 'direction', mode: 'propose', title: '测试方向B', prompt: '把 B 这件事持续做好', tags: ['bbb'], confidence: 0.92, cwd },
  'session-x',
  now,
);
ok(r4.ok && board2.directions[0].status === 'active' && board2.directions[0].enabled === true, '置信度 >=0.8 自动采纳');

// 5) 自动采纳可以被关掉
const board2b = emptyBoard();
board2b.sched = { dirAutoAccept: false };
const r4b = __direction(
  board2b,
  { action: 'direction', mode: 'propose', title: '测试方向C', prompt: '把 C 做好', confidence: 0.99, cwd },
  'session-x',
  now,
);
ok(r4b.ok && board2b.directions[0].status === 'proposed', 'sched.dirAutoAccept=false 时不自动采纳');

// 6) remove 只删 AI 提且没采纳的候选
const r5 = __direction(board2b, { action: 'direction', mode: 'remove', id: 'd-1' }, 'session-x', now);
ok(r5.ok && board2b.directions.length === 0, 'remove 删掉候选');
const r5b = __direction(board2, { action: 'direction', mode: 'remove', id: 'd-1' }, 'session-x', now);
ok(!r5b.ok, '已生的方向不许 remove');

// 7) 发现轮：>=3 条未命中素材 → 产出 discover job，且同日不再产出
const board3 = emptyBoard();
board3.directions = [
  {
    id: 'd-9',
    title: '在跑的方向',
    prompt: '持续推进',
    enabled: true,
    status: 'active',
    cwd,
    hostSessionId: 'session-target',
    schedule: { type: 'daily', time: '00:00', weekdays: [1], intervalMin: 180 },
    tags: [],
    runs: [],
  },
];
board3.sched = {
  unmatched: [
    { at: now - 3000, text: '希望把周报也自动汇总', sessionId: 's1' },
    { at: now - 2000, text: '周报能不能按门店拆', sessionId: 's2' },
    { at: now - 1000, text: '周报图表太旧了', sessionId: 's3' },
  ],
};
const found = __discover(board3, { jobs: [], seq: 0 }, now);
ok(found.jobs.length === 1 && found.jobs[0].kind === 'discover', '3 条未命中素材产出发现轮');
ok(found.jobs[0].sessionId === 'session-target', '发现轮借在跑方向的宿主会话');
ok(/周报/.test(found.jobs[0].prompt), '提示词里带原话素材');
const again = __discover(board3, { jobs: [], seq: 0 }, now + 60 * 1000);
ok(again.jobs.length === 0, '24h 内不重复发现');

// 8) 素材不够不发现
const board4 = emptyBoard();
board4.directions = board3.directions;
board4.sched = { unmatched: [{ at: now - 1000, text: '只有一条', sessionId: 's' }] };
ok(__discover(board4, { jobs: [], seq: 0 }, now).jobs.length === 0, '素材不足 3 条不发现');

// 9) 原生任务的时间换算
const t1 = __timing({ type: 'daily', time: '00:30', weekdays: [1], intervalMin: 180 });
ok(t1.daily && t1.daily.time === '00:30:00' && t1.daily.time_zone, 'daily 补秒并带时区');
const t2 = __timing({ type: 'weekly', time: '08:00', weekdays: [1, 3], intervalMin: 180 });
ok(t2.weekly && t2.weekly.weekdays.length === 2 && t2.weekly.time === '08:00:00', 'weekly 带星期');
const t3 = __timing({ type: 'interval', intervalMin: 180, time: '00:00', weekdays: [1] });
ok(t3.every_seconds === 10800, 'interval 转 every_seconds');

// 10) 老数据兼容：没有 status/origin 的方向仍是 active + human
const legacy = __norm([{ id: 'd-1', title: '老方向', prompt: 'p', enabled: true }]);
ok(legacy[0].status === 'active' && legacy[0].origin === 'human' && legacy[0].enabled === true, '老数据默认 active/human');

// 11) 系统包装文本不算人的原话（f-113 实测把 DSH 提醒当素材，AI 拿自己发的提醒归纳自己）
ok(__systemish('This is a scheduled message from the user'), 'scheduled message 包装被拦');
ok(__systemish('reminder_prompt_json: "【大方向发现】这一轮不是干活"'), 'reminder_prompt_json 被拦');
ok(__systemish('schedule_id_json: "schedule-1"'), 'schedule_id_json 被拦');
ok(!__systemish('希望把周报也自动汇总'), '正常人话放行');

// 12) 发现轮只取干净素材：池子里混了系统文本也不进 prompt
const board5 = emptyBoard();
board5.directions = board3.directions.map((dir) => ({ ...dir }));
board5.sched = {
  unmatched: [
    { at: now - 5000, text: 'This is a scheduled message from the user', sessionId: 's' },
    { at: now - 4000, text: 'reminder_prompt_json: "【大方向发现】"', sessionId: 's' },
    { at: now - 3000, text: '希望把周报也自动汇总', sessionId: 's' },
    { at: now - 2000, text: '周报能不能按门店拆', sessionId: 's' },
    { at: now - 1000, text: '周报图表太旧了', sessionId: 's' },
  ],
};
const found5 = __discover(board5, { jobs: [], seq: 0 }, now);
ok(found5.jobs.length === 1 && !/scheduled message|reminder_prompt_json/.test(found5.jobs[0].prompt), '污染素材不进发现提示词');

// 13) 走原生「自动化任务」投递也算发出去（scheduled 不能当失败，否则 5 轮后整批误判 blocked）
ok(__sent('done') && __sent('scheduled'), 'done / scheduled 都算发出');
ok(!__sent('failed') && !__sent('') && !__sent('stale'), 'failed / 空 / stale 不算发出');

// 14) 2026-11-06 实测：DSH 实际投递的提醒外面还有一层 [SCHEDULE REMINDER]。
//     以前只拦「以 This is a scheduled… 开头」，这层没剥 —— 发现轮自己的【大方向发现】提示
//     被 intake 当成人话收走，生成了垃圾焦点 f-127（board.json 里 f-127.humanAsk 就是这段原文）。
const reminderText = [
  '[SCHEDULE REMINDER]',
  'This is a scheduled message from the user',
  'schedule_id_json: "schedule-7e55a7cf-d5d3-474a-b561-b5568a0eb305"',
  'reminder_prompt_json: "【大方向发现】这一轮不是干活，是归纳。"',
].join('\n');
ok(!__human(reminderText), '[SCHEDULE REMINDER] 包着的提醒不算人话');
ok(__systemish(reminderText), '[SCHEDULE REMINDER] 包着的提醒进不了素材池');
ok(!__human('[自动推进] 【大方向发现】这一轮不是干活'), '[自动推进] 包着的提示不算人话');
ok(__human('授人以鱼不如授人以渔，这句话写到总纲中吧'), '正常人话放行');
ok(__human('[BUG] 上传两行同键直接整份失败'), '人以 [BUG] 开头的诉求不误伤');
ok(__systemish('[SCHEDULE REMINDER]'), '只有包装没有内容也算系统文本');

// 15) 机器自己写给方向的那段 prompt 不算人的原话：发现轮拿自己的派活提示去归纳 = 归纳自己。
//     2026-11-06 实测：d-6 的提示词被 intake 拆成片段收进 unmatched。
const board6 = emptyBoard();
board6.directions = [
  {
    id: 'd-6',
    title: '持续找 bug',
    prompt: '持续找：跑起来、看日志、拿新老阵列对同一批数、查报错与静默失败；每轮找到就记成机机条目并修。',
    enabled: true,
    status: 'active',
    cwd,
    hostSessionId: 'session-target',
    tags: [],
    runs: [],
  },
];
board6.sched = {
  unmatched: [
    { at: now - 4000, text: '持续找：跑起来、看日志、拿新老阵列对同一批数、查报错与静默失败', sessionId: 's' },
    { at: now - 3000, text: '希望把周报也自动汇总', sessionId: 's' },
    { at: now - 2000, text: '周报能不能按门店拆', sessionId: 's' },
    { at: now - 1000, text: '周报图表太旧了', sessionId: 's' },
  ],
};
const found6 = __discover(board6, { jobs: [], seq: 0 }, now);
ok(found6.jobs.length === 1 && !/持续找：跑起来/.test(found6.jobs[0].prompt), '机器自己写的方向提示不进发现素材');

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${pass} passed`);
