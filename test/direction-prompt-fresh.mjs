/**
 * f-235 单测：方向 job 的提示词在排队超过 10 分钟后必须按当下状态重写。
 *
 * 来由（望月 2026-11-06）：『我发现对话中自动化提示词存在很多排队等候的现象，
 * 这样很容易让我怀疑，不少提示词发出去的时候已经不合时宜』。
 * job.prompt 在入队那一刻写好，排久了里面的 current 步骤 / 失败次数 / 卡点全都过时。
 *
 * 跑法：node test/direction-prompt-fresh.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-dirfresh-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-dirfresh-${Date.now()}.mjs`, tmp);
fs.writeFileSync(copy, `${fs.readFileSync(src, 'utf8')}\nexport { directionPromptFor as __pick };\n`, 'utf8');
const { __pick } = await import(copy.href);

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

const NOW = Date.now();
const MIN = 60 * 1000;
const dir = {
  id: 'd-9',
  title: '大纲自治',
  status: 'active',
  enabled: true,
  hostSessionId: 'session-x',
  prompt: '方向提示',
  lastResult: 'queued',
  runs: [],
};

// 刚排上（1 分钟）：复用原文本
const freshPick = __pick({ at: NOW - MIN, prompt: '旧的机器提示词·新鲜' }, dir, NOW);
ok(freshPick.recomposed === false, '刚排上的 job 复用原文本');
ok(freshPick.text.includes('旧的机器提示词·新鲜'), '原文本原样发出');

// 排了 20 分钟：必须重写
const stalePick = __pick({ at: NOW - 20 * MIN, prompt: '旧的机器提示词·过时' }, dir, NOW);
ok(stalePick.recomposed === true, '排了 20 分钟的 job 被重写');
ok(!stalePick.text.includes('旧的机器提示词·过时'), '过时文本不再原样发出');
ok(stalePick.text.length > 0, '重写后仍有内容（按当下方向状态生成）');

// 边界：正好 10 分钟不重写（>10 才重写）
ok(__pick({ at: NOW - 10 * MIN, prompt: 'x' }, dir, NOW).recomposed === false, '10 分钟整不重写');
ok(__pick({ at: NOW - 11 * MIN, prompt: 'x' }, dir, NOW).recomposed === true, '11 分钟重写');

// 没有 prompt 字段也安全
ok(__pick({ at: NOW - MIN }, dir, NOW).text.length > 0, '没有 prompt 时按当下状态生成');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed`);
