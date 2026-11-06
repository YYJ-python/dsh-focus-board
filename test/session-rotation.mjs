/**
 * f-241 单测：机机会话历史太长时要换新会话（否则每轮重发巨量上下文 = token 白烧）。
 *
 * 实测依据：d-6 那条机机会话解压 15.8MB / 3423 条记录；按 ~2.8x 压缩比，压缩后 5.6MB。
 * 阈值：压缩后 2.5MB（≈解压 7MB）。
 *
 * 跑法：node test/session-rotation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-rotate-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

// 造两条假会话：一条 3MB（超限）、一条 100KB（正常）
const sessRoot = path.join(home, 'sessions', 'ws');
const mkSession = (id, bytes) => {
  const dir = path.join(sessRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(bytes, 1));
};
mkSession('session-big', 3 * 1024 * 1024);
mkSession('session-small', 100 * 1024);

const src = new URL('../index.js', import.meta.url);
const tmp = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmp, { recursive: true });
const copy = new URL(`./index-rotate-${Date.now()}.mjs`, tmp);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { sessionBytesOf as __bytes, SESSION_MAX_BYTES as __max };\n`,
  'utf8',
);
const { __bytes, __max } = await import(copy.href);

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

ok(__max === Math.round(2.5 * 1024 * 1024), `阈值是压缩后 2.5MB（实际 ${__max}）`);
const big = __bytes('session-big');
const small = __bytes('session-small');
ok(big > __max, `3MB 的会话被判超限（${(big / 1048576).toFixed(1)}MB）`);
ok(small <= __max, `100KB 的会话不超限（${(small / 1024).toFixed(0)}KB）`);
ok(__bytes('session-not-exist') === 0, '找不到的会话返回 0（不误触发轮换）');
ok(__bytes('') === 0, '空 sessionId 返回 0');

fs.rmSync(tmp, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log(`\n${pass} passed`);
