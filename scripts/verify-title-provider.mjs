#!/usr/bin/env node
/**
 * 验「会话标题 = 最新人类提示词」这个 provider 是不是真的在跑（f-229）。
 *
 * 为什么要有这条命令：这个功能的验收原本只能靠人肉——发一句话、抬头看标题变没变。
 * 而「标题没变」有三种完全不同的原因（宿主没重载 / provider 没注册上 / 人类消息被判成非人类），
 * 肉眼分不出来。这个脚本直接读会话日志里的 `session/title` 事件：
 *   source.kind === 'provider' && source.provider === 'latest-human-prompt'
 * 有这种事件 = provider 真的产生了标题；一条都没有 = 它没跑（再看 boot 时间判断是不是没重载）。
 *
 * 用法：
 *   node scripts/verify-title-provider.mjs                # 看最近 8 个会话
 *   node scripts/verify-title-provider.mjs --sessions 30  # 多扫一些
 *   node scripts/verify-title-provider.mjs --json
 *
 * 退出码：0 = 找到 provider 标题（通过）；1 = 没找到（未生效/未重载）；2 = 读不到会话目录。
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
for (const entry of files.slice(0, limit)) {
  const lines = readLines(entry.file);
  let titles = 0;
  for (const line of lines) {
    if (!line || !line.includes(PROVIDER_ID)) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== 'session/title') continue;
    const source = (rec.data && rec.data.source) || {};
    if (source.kind !== 'provider' || source.provider !== PROVIDER_ID) continue;
    titles += 1;
    hits.push({
      sessionId: entry.sid,
      at: rec.time,
      title: (rec.data && rec.data.title) || '',
      messageSeqs: (rec.data && rec.data.messageSeqs) || [],
    });
  }
  scanned.push({ sessionId: entry.sid, titles, at: entry.mtime });
}

const result = {
  provider: PROVIDER_ID,
  scanned: scanned.length,
  sessions: scanned,
  titles: hits.length,
  samples: hits.slice(-5),
};

if (asJson) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`扫描会话：${scanned.length} 个（最近 ${limit} 个会话文件）`);
  for (const s of scanned.filter((item) => item.titles > 0)) {
    console.log(`  ✓ ${s.sessionId.slice(0, 22)}… 产出 ${s.titles} 条 provider 标题`);
  }
  if (hits.length === 0) {
    console.log('');
    console.log('✗ 没有任何一项标题来自这个 provider —— 它没在跑。按顺序排三种可能：');
    console.log('  1) 宿主还没重载（看 board.actions 里最近一条 plugin-boot 的时间 vs 提交时间）；');
    console.log('  2) 注册被别的 provider 占了（看 board.actions 有没有 title-provider-skipped）；');
    console.log('  3) 注册上了但没有新的人类提示词（那就发一句话再看）。');
  } else {
    console.log('');
    for (const s of hits.slice(-3)) {
      console.log(`  标题：「${s.title}」  ← 会话 ${String(s.sessionId).slice(0, 22)}…`);
    }
    console.log('');
    console.log('✓ provider 在工作：上面这些标题由「最新人类提示词」生成，不是首条消息的 fallback。');
  }
}

process.exit(hits.length > 0 ? 0 : 1);
