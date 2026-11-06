// f-278：提示词预算一条命令看全 —— 固定注入各段字数、各方向的派活 prompt（实际 vs 期望）、
// 过期判定（旧特征 / 字数不符）、以及「同一句话被注入两遍」的重复清单。
//
// 为什么要有这个：d-13 的要求是「优化了要能看出生效」。以前只有 injection-size.mjs 报固定段，
// 派活 prompt 的字数从未被测量 —— 改前改后没有并列数字，人只能听机器说。
//
// 用法：
//   node scripts/prompt-budget.mjs           人读两栏
//   node scripts/prompt-budget.mjs --json    机器读（面板 / 巡航脚本）
//
// 只读：用临时 DSH_HOME + 真账本副本跑真实构造函数；schedule 的 prompt 从 durable 存储只读
// （~/.dsh/storages/schedule.json 的 tables.tasks[id].record.prompt），不调用宿主服务、不写任何真文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SRC = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : new URL('../index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const AS_JSON = process.argv.includes('--json');
const REAL = path.join(os.homedir(), '.dsh/focus-board');
const REAL_STORE = path.join(os.homedir(), '.dsh/storages/schedule.json');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-budget-'));
process.env.DSH_HOME = path.join(tmp, 'dsh');
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(process.env.DSH_HOME, 'focus-board'), { recursive: true });
for (const f of fs.existsSync(REAL) ? fs.readdirSync(REAL) : []) {
  if (/\.(json|md)$/.test(f)) fs.copyFileSync(path.join(REAL, f), path.join(process.env.DSH_HOME, 'focus-board', f));
}

const tmpDir = path.join(path.dirname(SRC), 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copy = path.join(tmpDir, `index-budget-${Date.now()}.mjs`);
fs.writeFileSync(
  copy,
  fs.readFileSync(SRC, 'utf8') +
    '\nexport { RULES_COMPACT as RULES, digest, outlineDigest, grantsDigest, lessonDigest, toolDigest, loadBoard, loadOutline, creedBlock, composeDirectionPrompt, nativePromptNeedsRefresh, normalizeDirections };\n',
);
const m = await import('file://' + copy.replace(/\\/g, '/').replace(/^\//, ''));

const board = m.loadBoard();
const outline = m.loadOutline();
const segments = [
  ['RULES', '规则段（每步）', m.RULES],
  ['outline', '大纲 + 信条', m.outlineDigest(outline)],
  ['open-items', '未收尾清单', m.digest(board)],
  ['grants', '授权摘要', m.grantsDigest()],
  ['lessons', '经验标题', m.lessonDigest(board)],
  ['tools', '工具留档', m.toolDigest(board)],
].map(([key, label, text]) => ({ key, label, chars: String(text || '').length, text: String(text || '') }));
const injectionTotal = segments.reduce((sum, seg) => sum + seg.chars, 0);

// 派活 prompt：实际值从 durable 存储读（不依赖宿主 catalog），期望值用当前 compose 现算。
let store = null;
try {
  store = JSON.parse(fs.readFileSync(REAL_STORE, 'utf8'));
} catch {
  store = null;
}
const promptOf = (scheduleId) => {
  const id = String(scheduleId || '');
  const entry = store && store.tables && store.tables.tasks ? store.tables.tasks[id] : null;
  return entry && entry.record ? String(entry.record.prompt || '') : '';
};
const dirs = m.normalizeDirections(board.directions).filter((dir) => dir && dir.id);
const directions = dirs.map((dir) => {
  const want = m.composeDirectionPrompt(dir, Date.now(), { compact: true });
  const brief = String(dir.prompt || '').replace(/\s+/g, ' ').trim();
  const have = promptOf(dir.nativeScheduleId);
  const legacy = have.includes('共 15 条 · 一次性全给');
  const stale = Boolean(dir.nativeScheduleId) && m.nativePromptNeedsRefresh(dir, { prompt: have }, want);
  return {
    id: dir.id,
    title: dir.title,
    status: dir.status,
    enabled: dir.enabled !== false,
    nativeScheduleId: dir.nativeScheduleId || '',
    haveChars: have.length,
    wantChars: want.length,
    // 方向原话是人的留档，长度不可控；预算只对「常量部分」（守则 + 步骤 + 工作空间说明）有约束。
    briefChars: brief.length,
    fixedChars: Math.max(0, want.length - brief.length),
    legacy,
    stale,
  };
});

// 跨段重复：同一句话（≥12 字，按行 / 句号 / 分号切）出现在两段以上的固定注入里。
const sentenceOf = (text) =>
  String(text || '')
    .split(/[\n。；]/)
    .map((s) =>
      s
        .replace(/\s+/g, '')
        .replace(/^[#>*\-\d.、）)]+/, '')
        .trim(),
    )
    .filter((s) => s.length >= 12);
const owners = new Map();
for (const seg of segments) {
  for (const sentence of new Set(sentenceOf(seg.text))) {
    if (!owners.has(sentence)) owners.set(sentence, new Set());
    owners.get(sentence).add(seg.key);
  }
}
const duplicates = [...owners.entries()]
  .filter(([, where]) => where.size >= 2)
  .map(([text, where]) => ({ text, where: [...where], chars: text.length }))
  .sort((a, b) => b.chars - a.chars)
  .slice(0, 20);

const payload = {
  at: new Date().toISOString(),
  src: SRC,
  injection: { total: injectionTotal, segments },
  directions,
  duplicates: { count: [...owners.values()].filter((where) => where.size >= 2).length, top: duplicates },
};

fs.rmSync(copy, { force: true });
fs.rmSync(tmp, { recursive: true, force: true });

if (AS_JSON) {
  console.log(JSON.stringify(payload, null, 1));
} else {
  const pad = (n) => String(n).padStart(6);
  console.log('提示词预算 · ' + payload.at);
  console.log('\nA. 每步固定注入（不含工具 schema 与用户正文）');
  for (const seg of segments) console.log(`${pad(seg.chars)}  ${seg.label}（${seg.key}）`);
  console.log(`${pad(injectionTotal)}  合计`);
  console.log('\nB. 派活 prompt（实际 = durable store 里那条原生任务的 prompt；期望 = 现在 compose 的紧凑版）');
  console.log('  方向   状态      实际    期望  常量  过期  旧特征');
  for (const dir of directions) {
    const actual = dir.nativeScheduleId ? pad(dir.haveChars) : '     —';
    console.log(
      `  ${dir.id.padEnd(5)} ${String(dir.status).padEnd(8)} ${actual} ${pad(dir.wantChars)} ${pad(dir.fixedChars)}  ` +
        `${dir.stale ? '是' : '否'}    ${dir.legacy ? '有' : '无'}`,
    );
  }
  const stale = directions.filter((dir) => dir.stale);
  console.log(`\n  过期 ${stale.length} 条${stale.length ? '：' + stale.map((dir) => dir.id).join(' / ') : ''}`);
  console.log('\nC. 跨段重复句（同一句话被注入两遍；≥12 字，最多列 20 条）');
  if (!payload.duplicates.top.length) console.log('  （无）');
  for (const row of payload.duplicates.top) {
    console.log(`  ${String(row.chars).padStart(4)} 字 [${row.where.join(' / ')}] ${row.text.slice(0, 60)}`);
  }
  console.log(`  共 ${payload.duplicates.count} 条；src: ${SRC}`);
}
