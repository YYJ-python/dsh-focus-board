/**
 * f-380 单测：结论里已有证据的收尾条目，doctor 不该再开「没登记产物」自检条目。
 *
 * 实测：doctor 一次落下 f-378/f-380/f-381/f-382/f-383 五条「已收尾但没登记产物」，
 * 多数是回答/评估类条目 —— 结论里已写明 commit / 文件，只是 artifact 字段空着。
 *
 * 跑法：node test/doctor-conclusion-evidence.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-docev-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-docev-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { conclusionHasEvidence as __ev };\n`, 'utf8');
const { __ev } = await import(copy.href);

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

ok(__ev({ conclusion: '已落（commit bb4325d）：把窗口 30 分钟改到 10 分钟。' }), '结论里有 commit sha → 算有证据');
ok(__ev({ conclusion: '改动在 plugins/dsh-focus-board/index.js:118 那一段。' }), '结论里有文件路径 → 算有证据');
ok(__ev({ conclusion: '这条没有可交付物：只是把两条重复的评估合并回答。' }), '明确写了「没有可交付物」→ 算有证据');
ok(!__ev({ conclusion: '已处理完毕，效果良好。' }), '空泛结论（无 commit/文件/声明）→ 仍要报');
ok(!__ev({ conclusion: '' }), '空结论 → 仍要报');
ok(!__ev({}), '无 conclusion 字段也不炸');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
