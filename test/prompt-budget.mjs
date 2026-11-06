/**
 * f-278 单测：提示词预算脚本的结构与判据自洽。
 *
 * 为什么值得一条测试：这个脚本是「优化生效没有」的唯一数字来源；字段一漂移，
 * 面板 / 巡航就会拿错数。断言只查「结构与自洽」，不写死具体字数（账本会变）。
 *
 * 跑法：node test/prompt-budget.mjs
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'scripts', 'prompt-budget.mjs');
const run = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8', timeout: 120000 });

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

ok(run.status === 0, `脚本退出码 0（实际 ${run.status}）`);
if (run.status !== 0) {
  console.error(String(run.stderr || '').slice(0, 600));
  process.exit(1);
}

let payload = null;
try {
  payload = JSON.parse(run.stdout);
} catch (error) {
  console.error('FAIL --json 输出不是合法 JSON');
  console.error(String(run.stdout).slice(0, 600));
  process.exit(1);
}

ok(Boolean(payload.at) && !Number.isNaN(Date.parse(payload.at)), '有 ISO 时间戳');
ok(Array.isArray(payload.injection.segments) && payload.injection.segments.length === 6, '固定注入 6 段');
const sum = payload.injection.segments.reduce((acc, seg) => acc + Number(seg.chars || 0), 0);
ok(Number(payload.injection.total) === sum, `合计 = 各段之和（${payload.injection.total} = ${sum}）`);
for (const seg of payload.injection.segments) {
  ok(seg.key && seg.label && Number(seg.chars) >= 0, `段 ${seg.key} 有 key/label/chars`);
}

ok(Array.isArray(payload.directions) && payload.directions.length > 0, '方向列表非空');
let fixedMax = 0;
for (const dir of payload.directions) {
  ok(Number(dir.wantChars) > 0, `${dir.id} 期望字数 > 0`);
  ok(Number(dir.fixedChars) > 0, `${dir.id} 常量部分 > 0`);
  ok(Number(dir.fixedChars) <= Number(dir.wantChars), `${dir.id} 常量 ≤ 期望（${dir.fixedChars} ≤ ${dir.wantChars}）`);
  fixedMax = Math.max(fixedMax, Number(dir.fixedChars));
  if (dir.nativeScheduleId) {
    ok(dir.legacy ? dir.stale === true : true, `${dir.id} 旧特征 ⇒ 过期`);
  }
  if (dir.stale) ok(Number(dir.haveChars) !== Number(dir.wantChars), `${dir.id} 过期时实际 ≠ 期望`);
}
ok(fixedMax <= 2500, `常量预算 ≤2500 字（最宽 ${fixedMax}）`);

ok(Number(payload.duplicates.count) >= 0, '重复句计数存在');
ok(Array.isArray(payload.duplicates.top), '重复句列表是数组');
for (const row of payload.duplicates.top) {
  ok(Number(row.chars) >= 12 && Array.isArray(row.where) && row.where.length >= 2, `重复句 ≥2 段：${String(row.text).slice(0, 24)}`);
}

console.log(`\n${pass} passed`);
if (process.exitCode) console.error('prompt-budget: FAILED');
