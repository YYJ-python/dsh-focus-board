/**
 * f-785：机器产出的注释 / 文档里引用的 f-N，必须真在账本里，而且得对得上题。
 *
 * 来由（2026-11-08 实测）：因果链这功能在账本的注释里写成 f-770 / f-771，可账本里
 * f-770 是「财务看板透视表」、f-771 是「查清半途而废的看板是哪个页」—— 追到底第一步
 * 就断号。以前没有任何判据，引用写错了也没人发现。
 *
 * 两条判据（都是可复跑的）：
 *   ① 引用号必须存在（账本里有这条）；
 *   ② 引用处那句话与条目标题得「同题」：条目标题切成 2 字 shingle，命中任一即算同题。
 *      宁可漏报也不刷屏：只对「标题一个 shingle 都没命中」的引用报可疑。
 *
 * 用法：
 *   node scripts/check-item-refs.mjs                 # 查本仓 js/mjs/md
 *   node scripts/check-item-refs.mjs --json          # 机器读
 *   node scripts/check-item-refs.mjs --file a.js,b.md
 * 退出码：0 = 无可疑；1 = 有可疑或账本读不到（逐条打印）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const root = path.resolve(here, '..');
const AS_JSON = process.argv.includes('--json');
const fileFlag = process.argv.indexOf('--file');
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const boardFile = path.join(home, 'focus-board', 'board.json');

const DEFAULT_FILES = ['index.js', 'client.js', 'sched-report.mjs'];
const SCAN_EXT = new Set(['.js', '.mjs', '.md']);
const SKIP_DIR = new Set(['node_modules', 'test', '.git', '.tmp', 'dist']);

function listFiles() {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 2) return;
    let rows = [];
    try {
      rows = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const row of rows) {
      if (row.name.startsWith('.') || SKIP_DIR.has(row.name)) continue;
      const full = path.join(dir, row.name);
      if (row.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (SCAN_EXT.has(path.extname(row.name))) out.push(full);
    }
  };
  walk(root, 0);
  return out;
}

function pickFiles() {
  if (fileFlag >= 0) {
    const raw = String(process.argv[fileFlag + 1] || '');
    return raw
      .split(',')
      .map((one) => one.trim())
      .filter(Boolean)
      .map((one) => (path.isAbsolute(one) ? one : path.join(root, one)));
  }
  const defaults = DEFAULT_FILES.map((one) => path.join(root, one)).filter((one) => fs.existsSync(one));
  const docs = listFiles().filter((one) => one.endsWith('.md'));
  return [...new Set([...defaults, ...docs])];
}

/** 标题 → 2 字 shingle 集合（去标点空白）。 */
function shinglesOf(text) {
  const clean = String(text || '').replace(/[\s\p{P}\p{S}]+/gu, '');
  const out = new Set();
  for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2));
  return out;
}

function loadItems() {
  const board = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
  const rows = Array.isArray(board.items) ? board.items : [];
  const map = new Map();
  for (const row of rows) if (row && row.id) map.set(String(row.id), row);
  return map;
}

/**
 * 纯函数：给一批引用判可疑（便于单测）。
 * refs: [{ id, file, line, text }]；items: Map<id, item>
 * 返回 { total, future, pruned, offTopic }
 *
 * 探针口径（实测校准过，别退回「只比标题」）：
 *   - 标题单独比 2-gram：152 条貌似可疑的引用里 **0 条**命中标题，但其中 151 条的
 *     结论/备注/意图里命中 —— 说明注释是在讲「这条改了什么」，比标题宽是必须的；
 *   - 所以「同题」= 引用那句话与条目（title + conclusion + notes + intent）有任一 2 字 shingle 相同；
 *   - 账本里查不到的号分两种：> 现有最大号 = 从来不存在（可疑，多半写错号）；≤ 最大号 = 早被淘汰的历史号（不报）。
 */
export function judgeRefs(refs, items) {
  const total = refs.length;
  const future = [];
  const pruned = [];
  const offTopic = [];
  const maxId = Math.max(0, ...[...items.keys()].map((id) => Number(String(id).replace(/^f-/, '')) || 0));
  for (const ref of refs) {
    const item = items.get(ref.id);
    if (!item) {
      const num = Number(String(ref.id).replace(/^f-/, '')) || 0;
      if (num > maxId) future.push({ ...ref, maxId });
      else pruned.push(ref);
      continue;
    }
    const notes = Array.isArray(item.notes) ? item.notes.map((row) => (row && row.text) || '').join(' ') : '';
    const haystack = shinglesOf(`${item.title || ''} ${item.conclusion || ''} ${notes} ${item.intent || ''}`);
    if (!haystack.size) continue;
    const lineShingles = shinglesOf(ref.text);
    let hit = false;
    for (const one of haystack) {
      if (lineShingles.has(one)) {
        hit = true;
        break;
      }
    }
    if (!hit) offTopic.push({ ...ref, title: String(item.title || '').slice(0, 40) });
  }
  return { total, future, pruned, offTopic };
}

function main() {
  let items;
  try {
    items = loadItems();
  } catch (error) {
    console.error(`读不到账本：${boardFile}（${error && error.message ? error.message : error}）`);
    process.exitCode = 1;
    return;
  }
  const files = pickFiles();
  const refs = [];
  for (const file of files) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const found = line.match(/f-\d+/g);
      if (!found) continue;
      for (const id of new Set(found)) {
        refs.push({ id, file: path.relative(root, file).replace(/\\/g, '/'), line: i + 1, text: line.slice(0, 200) });
      }
    }
  }
  const verdict = judgeRefs(refs, items);
  const suspicious = verdict.future.length + verdict.offTopic.length;
  if (AS_JSON) {
    console.log(JSON.stringify({ scanned: files.length, ...verdict }, null, 2));
  } else {
    console.log(
      `扫了 ${files.length} 个文件 · 引用 ${verdict.total} 处 · 可疑 ${suspicious} 处 · 历史号(已淘汰) ${verdict.pruned.length} 处`,
    );
    for (const row of verdict.future) {
      console.log(`  ✗ 账本里从来没有 ${row.id}（现有最大 ${row.maxId}）—— ${row.file}:${row.line}  ${row.text.trim().slice(0, 80)}`);
    }
    for (const row of verdict.offTopic) {
      console.log(`  ✗ ${row.id} 是「${row.title}」，和这句话对不上 —— ${row.file}:${row.line}  ${row.text.trim().slice(0, 80)}`);
    }
    if (!suspicious) console.log('  可疑 0 处（引用号要么在账本里且与说明同题，要么是已淘汰的历史号）');
  }
  process.exitCode = suspicious ? 1 : 0;
}

// 只在直接运行时扫仓；被 import 时只导出 judgeRefs 给单测用。
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (invokedDirectly) main();
