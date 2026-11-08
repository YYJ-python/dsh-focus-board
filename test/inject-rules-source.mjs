/**
 * f-746 单测：四条守则摘要的**唯一出处**是 docs/守则-摘要.md。
 *
 * 背景：紧凑注入（每步都贴的四条）以前硬编码在 creedBlock 里，而抬头写「全文见 outline.md」；
 * 实测那四条根本不在 outline 里 —— 改 outline 不会让注入跟着变，「改口径只改一处」不成立。
 *
 * 跑法：node test/inject-rules-source.mjs（临时 DSH_HOME，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rules-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-rules-${process.pid}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')}\nexport { creedBlock as __creed };\n`, 'utf8');
const { __creed } = await import(copy.href);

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

const docPath = fileURLToPath(new URL('../docs/守则-摘要.md', import.meta.url));

// ① 文档存在且四条齐全
{
  const raw = fs.readFileSync(docPath, 'utf8');
  for (const mark of ['①', '②', '③', '④']) ok(new RegExp(`^${mark} `, 'm').test(raw), `docs/守则-摘要.md 里有 ${mark} 条`);
}

// ② 注入正文逐字来自文档（不是硬编码）：取文档里 ① 那一行，应原样出现在注入里
{
  const raw = fs.readFileSync(docPath, 'utf8');
  const line1 = raw.split('\n').map((l) => l.trim()).find((l) => l.startsWith('①'));
  const text = __creed(null, { compact: true });
  ok(text.includes(line1), '紧凑注入里 ① 与文档逐字一致', line1);
  ok(!/⚠/.test(text), '没有缺条告警（四条都读到了）');
}

// ③ 改文档 → 注入跟着变（这才是「改口径只改一处」的实证）
{
  const backup = fs.readFileSync(docPath, 'utf8');
  try {
    fs.writeFileSync(docPath, backup.replace(/^① .*$/m, '① 机不找人：这是测试改写的一句话。'), 'utf8');
    const text = __creed(null, { compact: true });
    ok(/这是测试改写的一句话/.test(text), '改文档后注入立刻跟着变');
    ok(!/不请示、不建选择题/.test(text.split('\n').slice(0, 8).join('\n')), '旧正文不再出现在注入里');
  } finally {
    fs.writeFileSync(docPath, backup, 'utf8');
  }
}

console.log(`\n${pass} passed`);
try {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* 清理失败不影响结论 */
}
