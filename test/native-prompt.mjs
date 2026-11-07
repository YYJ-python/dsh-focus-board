/**
 * f-277 单测：原生定时任务的 prompt 必须「紧凑 + 会刷新」。
 *
 * 为什么值得一条测试：宿主 schedule 把 prompt 存成快照，插件以前只在时间表变化时重建
 * —— 于是改守则 / 改文案永远看不出生效（2026-11-06 实测 d-13 / d-14 的 prompt 里还是
 * 15 条信条全文）。这里的断言就是「下次谁敢删掉刷新逻辑，测试会先炸」。
 *
 * 跑法：node test/native-prompt.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-native-prompt-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-native-prompt-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  composeDirectionPrompt as __compose,
  nativePromptNeedsRefresh as __needs,
  refreshNativePrompt as __refresh,
};
`,
  'utf8',
);
const { __compose, __needs, __refresh } = await import(copyPath.href);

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

const dir = {
  id: 'd-test',
  title: '提示词精简',
  prompt: '焦点图的提示词还是很长；规则不要每一条提示词都发；帮我优化的要能看出生效。',
  cwd: process.cwd(),
  runs: [],
  schedule: { type: 'interval', intervalMin: 30, time: '00:00', weekdays: [1] },
};

const compact = __compose(dir, Date.now(), { compact: true });
const first = __compose(dir, Date.now());

// 1) f-484：方向提示词不再带守则/授权两段（每步固定注入已经给了），只留一句指针
ok(!compact.includes('共 15 条 · 一次性全给'), 'compact 不带「共 15 条 · 一次性全给」');
ok(!compact.includes('本轮只需守这几条'), '方向提示词不带「守则 4 条」（每步注入已有）');
ok(!compact.includes('【授权现状（2026-11-06'), '方向提示词不带「授权现状」段（每步注入已有）');
ok(compact.includes('见每步固定注入'), '留一句指针说明规则/授权从哪来');
ok(compact.length === first.length, `首轮与 compact 等长（都不再贴守则）：${compact.length} / ${first.length}`);
// 2) 预算：目标 ≤1500 字（旧版实测约 3.1k）
console.log(`     字数：compact ${compact.length} / 首轮 ${first.length} / 目标 ≤1500`);
ok(compact.length <= 1500, `compact 预算 ≤1500 字（实际 ${compact.length}）`);
// 3) 硬边界不许在压缩里丢
for (const [needle, label] of [
  ['不改代码', '不改代码'],
  ['不提权', '不提权'],
  ['收口', '收口三选一'],
  ['create_goal', 'create_goal'],
  ['d-test', '方向 id'],
  ['origin=', '人提的条目优先'],
]) {
  ok(compact.includes(needle), `compact 保留「${label}」`);
}
// 4) f-484：首轮也不再贴守则全文 —— 每步固定注入恒定带 compact 守则，方向提示词里重复一份是纯浪费
ok(!first.includes('共 15 条 · 一次性全给'), '首轮也不再贴信条全文（由每步注入承担）');

// 5) 刷新判据
ok(
  __needs({ nativePromptChars: 100 }, { prompt: 'a'.repeat(100) }, 'a'.repeat(100)) === false,
  '内容一致 → 不刷',
);
ok(
  __needs({ nativePromptChars: 100 }, { prompt: 'a'.repeat(100) }, 'b'.repeat(100)) === true,
  '内容不一致 → 要刷',
);
ok(
  __needs({ nativePromptChars: 100 }, { prompt: '' }, 'a'.repeat(100)) === false,
  'catalog 不暴露 prompt 且字数已记录 → 不重复刷',
);
ok(
  __needs({ nativePromptChars: 0 }, { prompt: '' }, 'a'.repeat(100)) === true,
  'catalog 不暴露 prompt 且字数未记录 → 刷一次',
);

// 6) refreshNativePrompt 的调用形状与幂等
const calls = [];
const svc = {
  catalog: async () => [{ id: 's-1', prompt: 'old' }],
  edit: async (request, actor) => {
    calls.push({ request, actor });
    return { id: 's-1' };
  },
};
const one = await __refresh(svc, { nativeScheduleId: 's-1', hostSessionId: 'sess-1' }, 'new-prompt');
ok(one.ok === true && one.refreshed === true, 'refresh：内容不同 → 调 edit 并成功');
ok(calls.length === 1, 'refresh：只调一次 edit');
ok(
  calls[0].request.action === 'update' &&
    calls[0].request.patch &&
    calls[0].request.patch.prompt === 'new-prompt' &&
    calls[0].actor === 'sess-1',
  'refresh：形状 = {id, action:"update", patch:{prompt}} + actorSessionId',
);

const calls2 = [];
const svcSame = {
  catalog: async () => [{ id: 's-1', prompt: 'same' }],
  edit: async (request) => {
    calls2.push(request);
  },
};
const two = await __refresh(svcSame, { nativeScheduleId: 's-1' }, 'same');
ok(two.ok === true && two.skipped === 'same' && calls2.length === 0, 'refresh：内容一致 → 不调 edit（幂等）');

const calls3 = [];
const svcV1 = {
  catalog: async () => [{ id: 's-2', prompt: 'old' }],
  edit: async (request) => {
    calls3.push(request);
    if (request.action === 'update') throw Object.assign(new Error('unknown shape'), { code: 'invalid_request' });
    return { id: 's-2' };
  },
};
const three = await __refresh(svcV1, { nativeScheduleId: 's-2' }, 'new');
ok(three.ok === true && three.via === 'v1' && calls3.length === 2, 'refresh：v2 失败 → v1 兜底成功');

const calls4 = [];
const svcFail = {
  catalog: async () => [{ id: 's-3', prompt: 'old' }],
  edit: async (request) => {
    calls4.push(request);
    throw new Error('boom');
  },
};
const four = await __refresh(svcFail, { nativeScheduleId: 's-3' }, 'new');
ok(four.ok === false && calls4.length === 2, 'refresh：两种形状都失败 → 保留旧 prompt 并报错');

const five = await __refresh({ catalog: async () => [] }, { nativeScheduleId: 's-4' }, 'new');
ok(five.ok === false && five.reason === 'schedule-gone', 'refresh：任务已不在 → schedule-gone');

console.log(`\n${pass} passed`);
if (process.exitCode) {
  console.error('native-prompt: FAILED');
}
