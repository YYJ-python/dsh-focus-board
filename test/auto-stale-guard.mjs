/**
 * f-335 单测：排队过期的机机轮不再发送 —— job.itemUpdatedAt 是排队那一刻的条目版本，
 * 发车前条目 updatedAt 变大（被改过/收尾/搁置）就判过期。
 *
 * 跑法：node test/auto-stale-guard.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-stale-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-copy-stale-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { autoRoundStale as __stale };\n`,
  'utf8',
);
const { __stale } = await import(copyPath.href);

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

const job = (over = {}) => ({ id: 'j-1', itemId: 'f-1', kind: 'auto', itemUpdatedAt: 100, ...over });
const item = (over = {}) => ({ id: 'f-1', status: 'open', updatedAt: 100, ...over });

ok(__stale(job(), item()) === false, '版本一致 → 不过期');
ok(__stale(job(), item({ updatedAt: 101 })) === true, '条目变大 → 过期（收尾/改过）');
ok(__stale(job(), item({ updatedAt: 99 })) === false, '条目更旧 → 不过期');
ok(__stale(job({ itemUpdatedAt: 0 }), item({ updatedAt: 999 })) === false, '老 job 没有版本字段 → 不误杀');
ok(__stale(job({ itemUpdatedAt: undefined }), item({ updatedAt: 999 })) === false, '缺字段同样不误杀');
ok(__stale(job(), null) === false, '条目不存在时不在这里判（由 exists 检查负责）');

console.log(`\n${pass} 项通过${process.exitCode ? '（有失败）' : ''}`);
