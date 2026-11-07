/**
 * f-640 单测：blocked 恢复判据的分类器（scripts/blocked-audit.mjs 的 classifyRecovery）。
 *
 * 为什么要有：这条探针的整个价值是「把 blocked 的下一步翻译成可判定条件」，
 * 判错一次就会把「等人」当「机器可查」（或反之），于是又回到没人复查。
 *
 * 跑法：node test/blocked-audit.mjs
 */
process.env.BLOCKED_AUDIT_LIB = '1';
const { classifyRecovery } = await import('../scripts/blocked-audit.mjs');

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

// 固定「现在」= 2026-11-08 01:00（本地时间构造，避免时区漂移）
const at = (h, m) => new Date(2026, 10, 8, h, m, 0, 0);
const now0100 = at(1, 0);
const now0500 = at(5, 0);

// ① machine-check：带 DB/接口/命令的恢复判据要被认出来，并摘出可照抄的一行
{
  const r = classifyRecovery(
    "恢复判据（可自动检测，不需要人）：`GET /api/v1/ops/deploy` 里 supertune 的 `dirty == 0` 且 `commit == 5f83338` → 立刻部署",
    {},
    now0100,
  );
  ok(r.kinds.includes('machine-check'), 'machine-check：提到 GET /api/ 与 dirty == 的判据', JSON.stringify(r.kinds));
  ok(/GET \/api\//.test(r.machineHint), 'machine-check：摘出一段能照抄执行的命令', r.machineHint);
}

// ② time-window：时刻解析 + 「到点没」是绝对语义（过了就是已到点，不顺延到明天）
{
  const text = '① 04:10 只读核验 fastapi.batch 里 yeyezi 的批次';
  const early = classifyRecovery(text, {}, now0100);
  ok(early.kinds.includes('time-window'), 'time-window：解析出 04:10', JSON.stringify(early.kinds));
  ok(early.duePassed === false, 'time-window：01:00 看 04:10 → 未到点', JSON.stringify(early));
  const late = classifyRecovery(text, {}, now0500);
  ok(late.duePassed === true, 'time-window：05:00 看 04:10 → 已到点（不顺延到明天）', JSON.stringify(late));
}

// ③ human 的反例：`不需要人` 不是等人；`需要人换口径` 才是
{
  const a = classifyRecovery('恢复判据（两件都能机器自检，不需要人）', {}, now0100);
  ok(!a.kinds.includes('human'), 'human：`不需要人` 不算等人', JSON.stringify(a.kinds));
  const b = classifyRecovery('需要人换口径或补信息，别再空转', {}, now0100);
  ok(b.kinds.includes('human'), 'human：`需要人换口径` 算等人', JSON.stringify(b.kinds));
  const c = classifyRecovery('随便写点什么', { owner: 'human' }, now0100);
  ok(c.kinds.includes('human'), 'human：stall.owner=human 直接判等人', JSON.stringify(c.kinds));
}

// ④ unknown：抽不出条件时要显形，不能悄悄归到某一类
{
  const r = classifyRecovery('机器连续 5 轮没推进（上一轮没带来新回答）', {}, now0100);
  ok(r.kinds.length === 1 && r.kinds[0] === 'unknown', 'unknown：抽不出可判定条件 → unknown', JSON.stringify(r.kinds));
}

// ⑤ 「明早」→ 次日 00:00；且此刻一定「未到点」
{
  const r = classifyRecovery('明早 07:30 后跑一次自检', {}, now0100);
  ok(r.kinds.includes('time-window'), 'time-window：`明早` 被识别', JSON.stringify(r.kinds));
  ok(r.duePassed === false, 'time-window：01:00 看「明早」→ 未到点', JSON.stringify(r));
}

console.log(`\n${pass} passed`);
