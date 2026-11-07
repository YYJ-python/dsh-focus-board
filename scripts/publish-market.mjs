/**
 * 把 dsh-focus-board 发到 npm（= DSH 插件市场的来源），并在发完回读 dist-tags。
 *
 * 为什么需要这个脚本：手敲 `npm publish` 有三处会踩：
 *   ① 这台机器默认 registry 是 npmmirror（镜像），发上去市场看不到 —— 必须显式指向 npmjs；
 *   ② token 不能写进仓库、也不能落在全局 .npmrc 里（会被别的项目读到），所以临时 userconfig；
 *   ③ 发完不看 dist-tags 等于没验 —— 市场读的是 npmjs 的 latest。
 *
 * 凭据：`<DSH_HOME>/secrets/focus-board.env` 里的 `NPM_TOKEN=...`（或环境变量 NPM_TOKEN）。
 * 绝不打印 token；临时 .npmrc 写完即删（finally）。
 *
 * 用法：
 *   node scripts/publish-market.mjs            # 预演：检查包内容、npmjs 上名字是否可用、是否已登录
 *   node scripts/publish-market.mjs --apply    # 真发（需要 NPM_TOKEN + 已被授权 npm-publish）
 *   node scripts/publish-market.mjs --tag next # 用非 latest 的 tag 发（预发）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const tagIdx = args.indexOf('--tag');
const TAG = tagIdx >= 0 ? String(args[tagIdx + 1] || 'latest') : 'latest';
const REGISTRY = 'https://registry.npmjs.org';
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

const pkg = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8'));
const name = pkg.name;
const version = pkg.version;

const failures = [];
const step = (ok, label, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
};

/** 从 focus-board.env 读某个键（不打印值）。 */
function readSecret(key) {
  if (process.env[key]) return process.env[key].trim();
  const file = path.join(home, 'secrets', 'focus-board.env');
  if (!fs.existsSync(file)) return '';
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(new RegExp(`^${key}=(.*)$`));
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

console.log(`包：${name}@${version}（tag=${TAG}）`);

// 1) 包本身可发：名字/版本/许可证/文件清单
step(Boolean(name && version), '有 name + version', `${name}@${version}`);
step(!pkg.private, '不是 private 包', pkg.private ? 'package.json 里 private=true' : '');
step(Boolean(pkg.license), '有 license 字段', pkg.license || '缺失');
step(Boolean(pkg.description), '有 description（市场列表会显示）', pkg.description ? '有' : '缺失');

const pack = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: here, encoding: 'utf8', shell: true, timeout: 120000 });
let fileCount = 0;
let unpacked = 0;
try {
  const raw = String(pack.stdout || '');
  const start = raw.indexOf('[');
  const rows = JSON.parse(start >= 0 ? raw.slice(start) : '[]');
  fileCount = Number(rows[0] && (rows[0].entryCount || (Array.isArray(rows[0].files) ? rows[0].files.length : 0))) || 0;
  unpacked = Number(rows[0] && rows[0].unpackedSize) || 0;
} catch {
  // npm pack 偶尔混入提示行；拿不到就退回文本判断
  fileCount = pack.status === 0 ? 1 : 0;
}
step(pack.status === 0, 'npm pack 能打出包', `files=${fileCount}, unpacked=${Math.round(unpacked / 1024)}kB`);

// 2) npmjs 上这个名字现在是什么状态（可用 / 已存在 / 版本已占用）
const viewName = spawnSync('npm', ['view', name, 'version', `--registry=${REGISTRY}`], { cwd: here, encoding: 'utf8', shell: true, timeout: 120000 });
const viewOut = `${viewName.stdout || ''}${viewName.stderr || ''}`;
const nameFree = /E404/.test(viewOut);
step(true, 'npmjs 上的名字状态', nameFree ? `${name} 未被占用（404）` : (viewName.stdout || '').trim() || '未知');
if (!nameFree && /(^|\s)\d+\.\d+\.\d+/.test(viewName.stdout || '') && String(viewName.stdout).trim() === version) {
  step(false, `版本 ${version} 在 npmjs 上已存在`, '先升 version 再发，否则会 403/409');
}

// 3) 凭据：本机是否已登录 / 有没有 NPM_TOKEN
const token = readSecret('NPM_TOKEN');
const who = spawnSync('npm', ['whoami', `--registry=${REGISTRY}`], { cwd: here, encoding: 'utf8', shell: true, timeout: 60000 });
const loggedIn = who.status === 0;
step(true, '凭据状态', loggedIn ? '本机已 npm 登录' : token ? '未登录，但 focus-board.env 里有 NPM_TOKEN' : '未登录且没有 NPM_TOKEN');
if (!loggedIn && !token) {
  console.log('     要能发出去，把 npm 的 automation token 写进 <DSH_HOME>/secrets/focus-board.env 的 NPM_TOKEN=…（只写地址，不进仓库）');
}

if (!APPLY) {
  console.log('\n预演：没有发任何东西。真发跑 `node scripts/publish-market.mjs --apply`（需要 npm-publish 授权 + 上面的凭据）。');
  process.exitCode = failures.length ? 1 : 0;
} else {
  if (!loggedIn && !token) {
    console.log('\n停：没有 npm 凭据，发不出去（这不是脚本问题）。');
    process.exitCode = 2;
  } else {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-npm-'));
    const npmrc = path.join(dir, '.npmrc');
    const cleanup = () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // 忽略
      }
    };
    try {
      if (token) fs.writeFileSync(npmrc, `//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 });
      const env = { ...process.env };
      if (token) env.npm_config_userconfig = npmrc;
      env.npm_config_registry = REGISTRY;
      const started = Date.now();
      const pub = spawnSync('npm', ['publish', `--registry=${REGISTRY}`, '--access', 'public', '--tag', TAG], {
        cwd: here,
        encoding: 'utf8',
        shell: true,
        timeout: 600000,
        env,
      });
      const ms = Date.now() - started;
      const out = `${pub.stdout || ''}${pub.stderr || ''}`;
      step(pub.status === 0, `npm publish（${Math.round(ms / 1000)} 秒）`, pub.status === 0 ? '成功' : out.slice(0, 400));
      const back = spawnSync('npm', ['view', name, 'dist-tags', '--json', `--registry=${REGISTRY}`], { cwd: here, encoding: 'utf8', shell: true, timeout: 120000 });
      let tags = null;
      try {
        tags = JSON.parse(back.stdout || 'null');
      } catch {
        tags = null;
      }
      step(Boolean(tags && tags[TAG]), `回读 dist-tags.${TAG}`, tags ? JSON.stringify(tags) : (back.stderr || '').slice(0, 200));
      if (tags && tags.latest === version) console.log(`     latest 已指向 ${version}：市场里搜 ${name} 就能装到这一版`);
      console.log(`\n${failures.length ? `${failures.length} 项不过` : '发完了，且已回读'}`);
      process.exitCode = failures.length ? 1 : 0;
    } finally {
      cleanup();
    }
  }
}
