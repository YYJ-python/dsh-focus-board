// f-263：量「每步固定注入」的字数 —— 用临时 DSH_HOME + 真账本的副本，跑焦点台真实的注入构造函数。
// 用法：node scripts/injection-size.mjs [index.js 路径]（缺省用本仓 index.js）
// 输出各段字数与合计，用来做改前 / 改后对比；不碰真账本，也不留临时文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SRC = path.resolve(process.argv[2] || new URL('../index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REAL = path.join(os.homedir(), '.dsh/focus-board');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-measure-'));
process.env.DSH_HOME = path.join(tmp, 'dsh');
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(process.env.DSH_HOME, 'focus-board'), { recursive: true });
for (const f of fs.readdirSync(REAL)) {
  if (/\.(json|md)$/.test(f)) fs.copyFileSync(path.join(REAL, f), path.join(process.env.DSH_HOME, 'focus-board', f));
}

// 副本必须放在插件目录里（同 node_modules 解析域），放 test/.tmp 下，跑完删掉。
const tmpDir = path.join(path.dirname(SRC), 'test', '.tmp');
fs.mkdirSync(tmpDir, { recursive: true });
const copy = path.join(tmpDir, `index-size-${Date.now()}.mjs`);
fs.writeFileSync(
  copy,
  fs.readFileSync(SRC, 'utf8') +
    '\nexport { RULES_COMPACT as RULES, RULES_FULL, digest, outlineDigest, grantsDigest, lessonDigest, toolDigest, loadBoard, loadOutline, creedBlock };\n',
);
const m = await import('file://' + copy.replace(/\\/g, '/').replace(/^\//, ''));
const board = m.loadBoard();
const outline = m.loadOutline();
const parts = [
  ['RULES（规则段，每步）', m.RULES],
  ['outline（信条 + 大纲）', m.outlineDigest(outline)],
  ['open-items（未收尾清单）', m.digest(board)],
  ['grants（授权摘要）', m.grantsDigest()],
  ['lessons（经验标题）', m.lessonDigest(board)],
  ['tools（工具留档）', m.toolDigest(board)],
];
let total = 0;
for (const [name, text] of parts) {
  const n = String(text || '').length;
  total += n;
  console.log(String(n).padStart(6), name);
}
console.log(String(total).padStart(6), '合计（每步固定注入，不含工具 schema 与用户正文）');
console.log(String(m.creedBlock(undefined, { compact: true }).length).padStart(6), '  creedBlock(compact) 单看');
console.log('src:', SRC);
fs.rmSync(copy, { force: true });
fs.rmSync(tmp, { recursive: true, force: true });
