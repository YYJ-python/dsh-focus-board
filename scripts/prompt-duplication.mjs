/**
 * f-484：量「方向轮提示词里有多少字是每步注入已经给过的」。
 *
 * 背景：方向的原生定时任务 prompt 是**创建时快照**（l-326），里面带着两段与每步注入重复的固定块：
 *   「【焦点台守则…】本轮只需守这几条：①…④…」+「【授权现状（2026-11-06 望月放开）】…」
 * d-19 每 30 分钟一轮 → 250 字/轮 ≈ 12,000 字/天纯重复。
 *
 * 用法：
 *   node scripts/prompt-duplication.mjs                 # 量全部「方向 d-XX」定时任务
 *   node scripts/prompt-duplication.mjs --json          # 机器可读
 *   node scripts/prompt-duplication.mjs --file <p>      # 量任意提示词文件
 *
 * 判据（d-19 第③条）：同一轮里重复内容占比 → 0。
 * 口径：① 两段已知固定块按原文匹配；② 其余「整行（≥12 字）在注入源 index.js 里也出现」的行
 *       按近似重复计（注入文本就是 index.js 里拼出来的，命中即说明这句两边都有）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const fileIdx = args.indexOf('--file');
const singleFile = fileIdx >= 0 ? args[fileIdx + 1] : '';

const scheduleFile = path.join(os.homedir(), '.dsh', 'storages', 'schedule.json');
const indexPath = new URL('../index.js', import.meta.url);

const BLOCK_HEADS = ['【焦点台守则', '【授权现状（2026-11-06'];

/**
 * 从注入源里取出「每步固定注入」的那几行（规则段 compact + 授权摘要）。
 *
 * 注意别拿整份 index.js 当语料：里面还有方向提示词自己的模板（工作空间/按序做…），
 * 那些是「生成一次」而不是「每步都注入」，算进去会把重复率虚报成 30%+。
 */
function loadInjectionCorpus() {
  const src = fs.readFileSync(indexPath, 'utf8');
  const set = new Set();
  for (const raw of src.split('\n')) {
    const line = raw.trim().replace(/^['"`]|['"`],?$/g, '').trim();
    if (line.length < 8) continue;
    const isInjected =
      /^[①②③④]/.test(line) ||
      line.startsWith('【焦点台守则') ||
      line.startsWith('【授权现状（2026-11-06') ||
      line.startsWith('生产库写 / push·tag');
    if (isInjected) set.add(line);
  }
  return set;
}

/** 两段固定块（从块头到第一个空行为止）。 */
function fixedBlocks(prompt) {
  const lines = prompt.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!BLOCK_HEADS.some((head) => lines[i].startsWith(head))) continue;
    let j = i;
    while (j < lines.length && lines[j].trim() !== '') j += 1;
    const text = lines.slice(i, j).join('\n');
    blocks.push({ at: i, lines: j - i, text, chars: text.length });
    i = j;
  }
  return blocks;
}

/** 近似重复：整行（≥12 字）在注入源里也出现。 */
function approxDuplicatedLines(prompt, corpus) {
  const hits = [];
  for (const raw of prompt.split('\n')) {
    const line = raw.trim();
    if (line.length < 12 || !corpus.has(line)) continue;
    hits.push({ line: line.slice(0, 60), chars: line.length });
  }
  return hits;
}

function measure(name, prompt) {
  const total = prompt.length;
  const blocks = fixedBlocks(prompt);
  const blockChars = blocks.reduce((sum, b) => sum + b.chars, 0);
  const approx = approxDuplicatedLines(prompt, corpus);
  const approxChars = approx.reduce((sum, h) => sum + h.chars, 0);
  const dup = Math.max(blockChars, approxChars);
  return {
    name,
    total,
    blockChars,
    blocks: blocks.map((b) => ({ lines: b.lines, chars: b.chars })),
    approxLines: approx.length,
    approxChars,
    dupChars: dup,
    dupRatio: total ? Math.round((dup / total) * 1000) / 10 : 0,
  };
}

const corpus = loadInjectionCorpus();
const rows = [];

if (singleFile) {
  rows.push(measure(path.basename(singleFile), fs.readFileSync(singleFile, 'utf8')));
} else {
  const store = JSON.parse(fs.readFileSync(scheduleFile, 'utf8'));
  // 存盘形状：{ tables: { tasks: { [scheduleId]: { sessionId, record: { title, prompt, ... } } } } }
  const tasks = store && store.tables && store.tables.tasks ? store.tables.tasks : {};
  const list = Object.values(tasks)
    .map((row) => (row && row.record ? row.record : row))
    .filter(Boolean);
  for (const s of list) {
    if (!s) continue;
    if (s.status && s.status !== 'active') continue;
    if (!/^方向 d-\d+/.test(String(s.title || ''))) continue;
    rows.push(measure(String(s.title || s.id).slice(0, 28), String(s.prompt || '')));
  }
}

if (asJson) {
  console.log(JSON.stringify({ at: new Date().toISOString(), rows }, null, 2));
} else {
  console.log(`注入源 ${indexPath.pathname.replace(/^\//, '')}`);
  console.log('方向定时任务 prompt 重复内容（块=守则/授权两段；近似=整行在注入源里也出现）\n');
  console.log('标题'.padEnd(30), '总字数', '固定块', '近似', '重复', '占比');
  for (const r of rows) {
    console.log(
      r.name.padEnd(30),
      String(r.total).padStart(6),
      String(r.blockChars).padStart(6),
      String(r.approxChars).padStart(5),
      String(r.dupChars).padStart(5),
      `${r.dupRatio}%`.padStart(6),
    );
  }
  const totalAll = rows.reduce((s, r) => s + r.total, 0);
  const dupAll = rows.reduce((s, r) => s + r.dupChars, 0);
  console.log(`\n合计：${rows.length} 条方向，重复 ${dupAll}/${totalAll} 字（${totalAll ? Math.round((dupAll / totalAll) * 1000) / 10 : 0}%）`);
}
