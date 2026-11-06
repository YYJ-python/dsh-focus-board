/**
 * f-328 单测：「已经注册过」不应记成失败。
 *
 * 实测：`title-provider-skipped` 出现 7 次，reason 全是
 * `session-title provider "session-title-all-prompts-llm" is already registered` ——
 * 热重载/二次 boot 时宿主里已有一份在跑，属正常；按「跳过」记会让人每轮审计去追假症状。
 *
 * 跑法：node test/title-provider-known.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-title-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-title-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { logTitleProviderOutcome as __log };\n`, 'utf8');
const { __log } = await import(copy.href);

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

const emptyBoard = () => ({ version: 1, seq: 1, items: [], actions: [] });

// 1) 「已经在册」→ known（不是 skipped）
const b1 = emptyBoard();
__log(b1, new Error('session-title provider "session-title-all-prompts-llm" is already registered'));
ok(b1.actions.length === 1 && b1.actions[0].type === 'title-provider-known', `已在册记成 known（${b1.actions[0] && b1.actions[0].type}）`);
ok(/already registered/.test(b1.actions[0].reason), 'reason 原文保留（便于以后核对）');

// 2) 真正的错误 → skipped
const b2 = emptyBoard();
__log(b2, new Error('sessionTitle service unavailable'));
ok(b2.actions[0].type === 'title-provider-skipped', '真错误仍记 skipped');

// 3) 大小写/前后缀不敏感
const b3 = emptyBoard();
__log(b3, 'Error: ALREADY REGISTERED provider');
ok(b3.actions[0].type === 'title-provider-known', '大小写不敏感');

// 4) 传 null 不炸
const b4 = emptyBoard();
__log(b4, null);
ok(b4.actions.length === 1 && b4.actions[0].type === 'title-provider-skipped', 'null 也不炸，按 skipped 记');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
