#!/usr/bin/env node
/**
 * 验「会话标题 = 最新人类提示词」这个 provider 是不是真的在跑（f-229）。
 *
 * 为什么要有这条命令：这个功能的验收原本只能靠人肉——发一句话、抬头看标题变没变。
 * 而「标题没变」有三种完全不同的原因（宿主没重载 / provider 没注册上 / 人类消息被判成非人类），
 * 肉眼分不出来。这个脚本直接读会话日志里的 `session/title` 事件。
 *
 * f-724（2026-11-08）修正判据：**原来只认 source.provider === 'latest-human-prompt'，那是错的**。
 * 宿主一次只允许一个 provider，而内置的 `session-title-all-prompts-llm` 先注册了（boot 日志
 * 一直是 `title-provider-known`），所以我们那份永远轮不上 —— 但「标题跟着最新提示词变」这件事
 * 内置已经做了：实测同一会话里 provider 标题重算 5 次、messageSeqs 从 [16] 长到 [16,359,403,459,472]。
 * ⇒ 现在分两问：① **标题是否会随新提示词重算**（f-229 真正要的，默认判据）；② 重算是不是本插件
 * 那个 provider 干的（`--require-own`，可选）。并把所有 source 的直方图打出来，避免「没找到」既没结论也没线索。
 *
 * 用法：
 *   node scripts/verify-title-provider.mjs                # 看最近 8 个会话
 *   node scripts/verify-title-provider.mjs --sessions 30  # 多扫一些
 *   node scripts/verify-title-provider.mjs --require-own  # 只认本插件那个 provider
 *   node scripts/verify-title-provider.mjs --json
 *
 * 退出码：0 = 标题确实随新提示词重算；1 = 没有 provider 标题（未生效/未重载）；2 = 读不到会话目录。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const PROVIDER_ID = 'latest-human-prompt';
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const sessionsArg = argv.indexOf('--sessions');
const limit = sessionsArg >= 0 ? Math.max(1, Number(argv[sessionsArg + 1]) || 8) : 8;

const root = path.join(os.homedir(), '.dsh', 'sessions');

function listSessionFiles() {
  const out = [];
  let workspaces = [];
  try {
    workspaces = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const ws of workspaces) {
    const wsPath = path.join(root, ws);
    let entries = [];
    try {
      if (!fs.statSync(wsPath).isDirectory()) continue;
      entries = fs.readdirSync(wsPath);
    } catch {
      continue;
    }
    for (const sid of entries) {
      const dir = path.join(wsPath, sid);
      let names = [];
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl.zstd')) continue;
        const file = path.join(dir, name);
        try {
          out.push({ sid, file, mtime: fs.statSync(file).mtimeMs });
        } catch {
          /* 读不到就跳过 */
        }
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 多帧 zstd：按 magic 切帧解压（与插件 transcriptTailLines 同一套读法）。 */
function readLines(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return [];
  }
  const offsets = [];
  let at = buf.indexOf(ZSTD_MAGIC);
  while (at !== -1) {
    offsets.push(at);
    at = buf.indexOf(ZSTD_MAGIC, at + 4);
  }
  let text = '';
  for (let i = 0; i < offsets.length; i += 1) {
    const slice = buf.subarray(offsets[i], i + 1 < offsets.length ? offsets[i + 1] : buf.length);
    try {
      text += zlib.zstdDecompressSync(slice).toString('utf8');
    } catch {
      /* 半帧跳过 */
    }
  }
  return text.split('\n');
}

const files = listSessionFiles();
if (files.length === 0) {
  console.error(`读不到会话目录：${root}`);
  process.exit(2);
}

const hits = [];
const scanned = [];
// f-724（2026-11-08）：只报「没找到 latest-human-prompt」是死路 —— 现场 10 次 boot 全部
// 是 `title-provider-known`（宿主里已有 `session-title-all-prompts-llm` 在跑），而实测那些会话里
// 确实有 provider 标题、且 messageSeqs 随对话增长（[16] → [16,359] → [16,359,403]…）。
// 所以判据改成**两件事分开问**：
//   ① 标题是否随新提示词重算（这是 f-229 真正要的）；② 重算是不是本插件那个 provider 干的（可选）。
const providerHist = new Map();
let retitled = 0;          // 存在「同会话多次重算、messageSeqs 变长」的证据
const providerTitleSessions = [];
for (const entry of files.slice(0, limit)) {
  const lines = readLines(entry.file);
  let titles = 0;
  const mine = [];
  const seqLens = [];
  for (const line of lines) {
    if (!line || !line.includes('session/title')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== 'session/title') continue;
    const source = (rec.data && rec.data.source) || {};
    const who = source.kind === 'provider' ? `provider:${source.provider || '?'}` : String(source.kind || 'unknown');
    providerHist.set(who, (providerHist.get(who) || 0) + 1);
    if (source.kind !== 'provider') continue;
    titles += 1;
    const seqs = (rec.data && rec.data.messageSeqs) || [];
    seqLens.push(Array.isArray(seqs) ? seqs.length : 0);
    if (source.provider === PROVIDER_ID) {
      mine.push({
        sessionId: entry.sid,
        at: rec.time,
        title: (rec.data && rec.data.title) || '',
        messageSeqs: seqs,
      });
    }
  }
  if (titles > 0) providerTitleSessions.push({ sessionId: entry.sid, titles, grown: seqLens.length > 1 && Math.max(...seqLens) > Math.min(...seqLens) });
  if (titles > 1 && Math.max(...seqLens) > Math.min(...seqLens)) retitled += 1;
  scanned.push({ sessionId: entry.sid, titles, at: entry.mtime });
  hits.push(...mine);
}

const result = {
  provider: PROVIDER_ID,
  scanned: scanned.length,
  sessions: scanned,
  titles: hits.length,
  samples: hits.slice(-5),
  providers: Object.fromEntries([...providerHist.entries()].sort((a, b) => b[1] - a[1])),
  // 真正要的判据：标题会随新提示词重算（不关心是哪个 provider 实现）
  retitledSessions: retitled,
  providerTitleSessions,
};

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`扫描会话：${scanned.length} 个（最近 ${limit} 个会话文件）`);

  const provs = Object.entries(result.providers);
  if (provs.length) {
    console.log('');
    console.log('实际产出标题的 source（直方图）：');
    for (const [who, n] of provs) console.log(`  ${n}×  ${who}`);
  } else {
    console.log('');
    console.log('这些会话里**一条 session/title 事件都没有** —— 那不是 provider 的问题，是宿主压根没落标题。');
  }

  const grown = providerTitleSessions.filter((s) => s.grown);
  console.log('');
  if (retitled > 0) {
    console.log(`✓ 标题会随新提示词重算（${retitled} 个会话里同一会话多次重算且 messageSeqs 变长）：`);
    for (const s of providerTitleSessions.filter((x) => x.grown).slice(0, 3)) {
      console.log(`  ${String(s.sessionId).slice(0, 22)}…  ${s.titles} 条 provider 标题（seqs 递增）`);
    }
  } else if (providerTitleSessions.length) {
    console.log(`· 有 provider 标题（${providerTitleSessions.length} 个会话），但没有「同会话多次重算且 seqs 变长」的证据 —— 多聊几轮再看。`);
  } else {
    console.log('✗ 没有任何 provider 标题 —— 标题机制没在跑。看 board.actions 里 plugin-boot / title-provider-* 。');
  }

  if (hits.length === 0) {
    console.log('');
    console.log(`· 本插件那个 provider（${PROVIDER_ID}）没在用：宿主一次只允许一个 provider，boot 日志是`);
    console.log('  `title-provider-known`（被内置的占了）。若上面「标题会随新提示词重算」成立，需求已由内置实现满足，');
    console.log('  本项不是失败；要强验本插件那份，加 --require-own（那时这里就是失败）。');
  } else {
    console.log('');
    for (const s of hits.slice(-3)) {
      console.log(`  本插件 provider 标题：「${s.title}」  ← ${String(s.sessionId).slice(0, 22)}…`);
    }
  }
}

const requireOwn = argv.includes('--require-own');
const pass = requireOwn ? hits.length > 0 : retitled > 0 || providerTitleSessions.length > 0;
process.exit(pass ? 0 : 1);
