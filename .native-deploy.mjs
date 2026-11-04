import fs from 'node:fs';

const file = 'index.js';
const lines = fs.readFileSync(file, 'utf8').split('\n');
const start = lines.findIndex((line) => line.startsWith('function opscliConf()'));
const end = lines.findIndex((line) => line.startsWith('function diagRoute(req, res)'));
if (start < 0 || end < 0) throw new Error('找不到替换区间');

const native = String.raw`/* ------------------------------------------------------------------ */
/* 部署：自己实现的 SSH 通道（不经过 opsweb 的 HTTP 接口）              */
/*  - 传输：ssh2（Node 原生库，密码/密钥认证）                          */
/*  - 凭据：只来自 ~/.dsh/secrets/focus-board.env，绝不回显              */
/*  - 步骤：fetch → checkout tag → 同步 env → 装依赖/构建 → 重启 → 健康  */
/* ------------------------------------------------------------------ */

const DEPLOY_STEP_TIMEOUT = 900000;

function deploySecrets() {
  const map = new Map();
  try {
    const raw = fs.readFileSync(SECRETS_FILE, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const at = trimmed.indexOf('=');
      if (at < 0) continue;
      map.set(trimmed.slice(0, at).trim(), trimmed.slice(at + 1).trim());
    }
  } catch {
    /* 没配就是没配 */
  }
  return map;
}

function sshCreds() {
  const map = deploySecrets();
  return {
    host: textOf(map.get('SSH_HOST')),
    port: Number(map.get('SSH_PORT')) || 22,
    user: textOf(map.get('SSH_USER')) || 'root',
    password: textOf(map.get('SSH_PASSWORD')),
    keyPath: textOf(map.get('SSH_KEY_PATH')),
    ready: Boolean(textOf(map.get('SSH_HOST')) && (textOf(map.get('SSH_PASSWORD')) || textOf(map.get('SSH_KEY_PATH')))),
  };
}

/** 自己实现的 SSH 执行：一次连接跑一段脚本，返回退出码与输出。 */
function sshRun(script, timeoutMs) {
  return new Promise((resolve) => {
    const creds = sshCreds();
    if (!creds.ready) {
      resolve({ ok: false, code: -1, out: '', err: '缺少 SSH 凭据：先去「凭据」页填 SSH 主机/账号/密码（或私钥路径）' });
      return;
    }
    let client;
    try {
      client = new SSHClient();
    } catch (error) {
      resolve({ ok: false, code: -1, out: '', err: 'ssh2 未安装：' + String((error && error.message) || error) });
      return;
    }
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch {
        /* 已经断了 */
      }
      resolve(payload);
    };
    const timer = setTimeout(() => finish({ ok: false, code: -1, out: '', err: `超时 ${Math.round((timeoutMs || DEPLOY_STEP_TIMEOUT) / 1000)}s` }), timeoutMs || DEPLOY_STEP_TIMEOUT);
    client.on('ready', () => {
      client.exec(script, (error, stream) => {
        if (error) {
          clearTimeout(timer);
          finish({ ok: false, code: -1, out: '', err: String(error.message || error) });
          return;
        }
        let out = '';
        let err = '';
        stream.on('data', (chunk) => {
          out += chunk.toString();
        });
        stream.stderr.on('data', (chunk) => {
          err += chunk.toString();
        });
        stream.on('close', (code) => {
          clearTimeout(timer);
          finish({ ok: code === 0, code: Number(code), out, err });
        });
      });
    });
    client.on('error', (error) => {
      clearTimeout(timer);
      const message = String((error && error.message) || error);
      finish({ ok: false, code: -1, out: '', err: message.includes('authentication') ? 'SSH 认证失败：检查「凭据」页里的 SSH 密码' : message });
    });
    const options = { host: creds.host, port: creds.port, username: creds.user, readyTimeout: 20000, keepaliveInterval: 15000 };
    if (creds.keyPath) {
      try {
        options.privateKey = fs.readFileSync(creds.keyPath);
      } catch (error) {
        clearTimeout(timer);
        finish({ ok: false, code: -1, out: '', err: `读不到私钥 ${creds.keyPath}：${String((error && error.message) || error)}` });
        return;
      }
    } else {
      options.password = creds.password;
    }
    client.connect(options);
  });
}

/** 部署注册表：就在本阵列里（ops/opsweb/projects.yaml），自己解析，不经任何服务。 */
function deployRegistryPath() {
  const candidates = [];
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i += 1) {
    candidates.push(path.join(dir, 'ops', 'opsweb', 'projects.yaml'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(path.join(process.cwd(), '..', 'ops', 'opsweb', 'projects.yaml'));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* 继续找 */
    }
  }
  return '';
}

function loadDeployRegistry() {
  const file = deployRegistryPath();
  if (!file) return { ok: false, error: '找不到 ops/opsweb/projects.yaml（部署注册表）' };
  try {
    const parsed = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
    return { ok: true, file, server: parsed.server || {}, projects: parsed.projects || {} };
  } catch (error) {
    return { ok: false, error: `注册表解析失败：${String((error && error.message) || error)}` };
  }
}

/** 注册表 → 可部署目标（backend / frontend / files）。 */
function deployTargets() {
  const reg = loadDeployRegistry();
  if (!reg.ok) return reg;
  const targets = [];
  for (const [name, cfg] of Object.entries(reg.projects)) {
    if (!cfg || !cfg.repo || cfg.status === 'merged') continue;
    const remotePath = textOf(cfg.remote_path);
    if (!remotePath) continue;
    for (const part of ['backend', 'frontend', 'files']) {
      const pc = cfg[part];
      if (!pc) continue;
      if (part !== 'files' && !textOf(pc.systemd)) continue;
      targets.push({
        project: name,
        part,
        kind: part === 'files' ? 'files' : 'service',
        remotePath,
        systemd: textOf(pc.systemd),
        port: Number(pc.port) || 0,
        appDir: textOf(pc.app_dir),
        requirements: textOf(pc.requirements),
        envSrc: textOf(pc.env_src),
        envDst: textOf(pc.env_dst),
        check: textOf(pc.check),
        importCheck: textOf(pc.import_check),
      });
    }
  }
  return { ok: true, server: reg.server, targets, registry: reg.file };
}

/** 一次 SSH 往返拿全部目标的状态（当前 tag / 服务是否 active）。 */
async function deploySnapshot() {
  const reg = deployTargets();
  if (!reg.ok) return reg;
  if (!sshCreds().ready) return { ok: false, error: '还没有 SSH 凭据', targets: reg.targets, server: reg.server, rows: [] };
  const lines = ["echo '##BEGIN'"];
  for (const target of reg.targets) {
    const key = `${target.project}:${target.part}`;
    lines.push(`echo "##T ${key}"`);
    lines.push(`cd ${JSON.stringify(target.remotePath)} 2>/dev/null && git describe --tags --abbrev=0 2>/dev/null || echo -`);
    lines.push(`cd ${JSON.stringify(target.remotePath)} 2>/dev/null && git rev-parse --short HEAD 2>/dev/null || echo -`);
    if (target.kind === 'service') {
      lines.push(`systemctl is-active ${target.systemd} 2>/dev/null || echo inactive`);
    } else {
      lines.push(`echo files`);
    }
  }
  const result = await sshRun(lines.join('\n'), 90000);
  if (!result.ok) return { ok: false, error: result.err || 'SSH 执行失败', targets: reg.targets, server: reg.server, rows: [] };
  const rows = [];
  let current = null;
  for (const raw of result.out.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('##T ')) {
      const [project, part] = line.slice(4).split(':');
      current = { project, part, tag: '', head: '', state: '' };
      rows.push(current);
      continue;
    }
    if (!current || line === '' || line.startsWith('##')) continue;
    if (!current.tag) current.tag = line === '-' ? '' : line;
    else if (!current.head) current.head = line === '-' ? '' : line;
    else current.state = line;
  }
  return { ok: true, server: reg.server, targets: reg.targets, rows };
}

/** 把一个目标部署到指定 tag：全部步骤在 1 号机上跑，逐条记结果。 */
async function deployRun(project, part, tag) {
  const reg = deployTargets();
  if (!reg.ok) return { success: false, steps: [], error: reg.error };
  const target = reg.targets.find((entry) => entry.project === project && entry.part === part);
  if (!target) return { success: false, steps: [], error: `注册表里没有 ${project}/${part}` };
  if (!/^[A-Za-z0-9._\-\/]+$/.test(tag)) return { success: false, steps: [], error: `tag 不合法：${tag}` };
  const steps = [];
  const push = (name, ok, detail) => steps.push({ name, ok, detail: textOf(detail).slice(0, 300) });
  const fail = (reason) => ({ success: false, steps, error: reason });
  const p = target.remotePath;
  const q = JSON.stringify(p);

  // 1. 拉取 tag
  const fetch = await sshRun(`cd ${q} || exit 10; git fetch --tags --prune origin 2>&1 | tail -3`, 180000);
  push('拉取版本', fetch.ok, fetch.ok ? (fetch.out || '已拉取') : fetch.err || fetch.out);
  if (!fetch.ok) return fail('git fetch 失败（服务器仓库不可用或网络不通）');

  // 2. 切到该 tag
  const checkout = await sshRun(`cd ${q} && git checkout -f ${tag} 2>&1 | tail -3`, 180000);
  push(`切到 ${tag}`, checkout.ok, checkout.ok ? checkout.out : checkout.err || checkout.out);
  if (!checkout.ok) return fail(`checkout ${tag} 失败`);

  // 3. 同步 env（本地副本 → 服务器落点；本地没有就沿用服务器现配置）
  if (target.envDst) {
    const localRoot = path.join(path.dirname(process.cwd()), project);
    const candidates = [
      target.envSrc ? path.join(localRoot, target.appDir || '', target.envSrc) : '',
      target.envSrc ? path.join(localRoot, target.envSrc) : '',
    ].filter(Boolean);
    const localFile = candidates.find((candidate) => {
      try {
        return fs.existsSync(candidate);
      } catch {
        return false;
      }
    });
    if (localFile) {
      const encoded = Buffer.from(fs.readFileSync(localFile)).toString('base64');
      const dst = `${p}/${target.appDir ? `${target.appDir}/` : ''}${target.envDst}`;
      const uploaded = await sshRun(`echo '${encoded}' | base64 -d > ${JSON.stringify(dst)} && echo ok`, 60000);
      push('同步 env', uploaded.ok, uploaded.ok ? `${path.basename(localFile)} → ${dst}` : uploaded.err);
      if (!uploaded.ok) return fail('env 上传失败');
    } else {
      push('同步 env', true, '本地没有 env 副本，沿用服务器现有配置');
    }
  }

  if (target.kind === 'files') {
    if (target.check) {
      const verify = await sshRun(`cd ${q} && ls -l ${target.check} 2>&1 | head -2`, 30000);
      push(`校验 ${target.check}`, verify.ok, verify.out || verify.err);
      if (!verify.ok) return fail(`部署后缺 ${target.check}`);
    }
    return { success: true, steps };
  }

  // 4. 依赖 / 构建
  if (part === 'backend') {
    const py = await sshRun(`systemctl cat ${target.systemd} 2>/dev/null | grep -m1 '^ExecStart=' | sed 's/^ExecStart=//' | awk '{print $1}'`, 30000);
    const python = (py.out || '').trim().split(/\s+/)[0] || 'python3';
    const req = target.requirements || 'requirements.txt';
    const pip = await sshRun(`cd ${q} && ${python} -m pip install -r ${req} --quiet 2>&1 | tail -3`, DEPLOY_STEP_TIMEOUT);
    push(`pip install（${python}）`, pip.ok, pip.ok ? '依赖已安装' : pip.err || pip.out);
    if (!pip.ok) return fail('pip install 失败');
    if (target.importCheck) {
      const mods = target.importCheck.split(',').map((entry) => entry.trim()).filter(Boolean);
      const code = mods.map((mod) => `import ${mod}`).join('; ');
      const check = await sshRun(`${python} -c ${JSON.stringify(code)}`, 120000);
      push('依赖自检', check.ok, check.ok ? `import ${mods.join(', ')} 通过` : check.err || check.out);
      if (!check.ok) return fail('依赖自检未通过');
    }
  } else {
    const workdir = target.appDir ? `${p}/${target.appDir.replace(/^\/+/, '')}` : p;
    const install = await sshRun(`cd ${JSON.stringify(workdir)} && npm install --registry https://registry.npmmirror.com 2>&1 | tail -3`, DEPLOY_STEP_TIMEOUT);
    push('npm install', install.ok, install.ok ? '依赖已安装' : install.err || install.out);
    if (!install.ok) return fail('npm install 失败');
    const build = await sshRun(`cd ${JSON.stringify(workdir)} && npm run build 2>&1 | tail -5`, DEPLOY_STEP_TIMEOUT);
    push('npm run build', build.ok, build.ok ? '构建完成' : build.err || build.out);
    if (!build.ok) return fail('构建失败');
  }

  // 5. 重启（必须精确比对 active，"inactive" 里也含 "active"）
  const restart = await sshRun(
    `systemctl stop ${target.systemd} 2>/dev/null; sleep 2; fuser -k ${target.port}/tcp 2>/dev/null; sleep 1; systemctl start ${target.systemd}; sleep 2; systemctl is-active ${target.systemd}`,
    120000,
  );
  const state = (restart.out || '').trim().split(/\r?\n/).pop() || '';
  push('重启服务', state === 'active', `${target.systemd} → ${state || restart.err || '未知'}`);
  if (state !== 'active') return fail(`服务未能启动（${state || '无输出'}），看 journalctl -u ${target.systemd}`);

  // 6. 健康检查（最多 30 次 × 2s）
  let code = '';
  for (let i = 0; i < 30; i += 1) {
    const probe = await sshRun(`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${target.port}/ || echo 000`, 20000);
    code = (probe.out || '').trim().slice(-3);
    if (code.startsWith('2') || code.startsWith('3')) break;
    await new Promise((done) => setTimeout(done, 2000));
  }
  const healthy = code.startsWith('2') || code.startsWith('3');
  push('健康检查', healthy, `HTTP ${code || '---'}（端口 ${target.port}）`);
  if (!healthy) return fail('健康检查未通过');
  return { success: true, steps };
}

async function deployRoute(req, res) {
  if (!isLoopback(req)) return sendJson(res, 403, { error: 'forbidden' });
  const board = loadBoard();
  if (req.method === 'GET') {
    const snapshot = await deploySnapshot();
    const creds = sshCreds();
    return sendJson(res, 200, {
      configured: creds.ready,
      server: snapshot.ok && snapshot.server ? `${snapshot.server.hostname || ''}:${snapshot.server.port || 22}` : '',
      rows: snapshot.ok ? snapshot.rows : [],
      targets: snapshot.targets || [],
      error: snapshot.ok ? '' : snapshot.error || '',
      recent: (board.actions || []).filter((entry) => entry.type === 'deploy' || entry.type === 'deploy-done').slice(-20),
    });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error && error.message ? error.message : 'bad body' });
  }
  const action = textOf(body && body.action);
  const project = textOf(body && body.project);
  const part = ['frontend', 'files'].includes(textOf(body && body.part)) ? textOf(body.part) : 'backend';
  const tag = textOf(body && body.tag);

  if (action === 'tags') {
    if (!project) return sendJson(res, 400, { error: '缺少 project' });
    const reg = deployTargets();
    const target = (reg.targets || []).find((entry) => entry.project === project && entry.part === part);
    if (!target) return sendJson(res, 400, { error: `注册表里没有 ${project}/${part}` });
    const listed = await sshRun(`cd ${JSON.stringify(target.remotePath)} && git ls-remote --tags --refs origin 2>/dev/null | sed 's#.*refs/tags/##' | sort -V | tail -40`, 60000);
    const tags = (listed.out || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse();
    return sendJson(res, 200, { tags, error: listed.ok ? '' : listed.err || '列 tag 失败' });
  }

  if (action === 'run') {
    if (!project || !tag) return sendJson(res, 400, { error: '需要 project 与 tag' });
    const store = loadGrants();
    const decision = checkGrant(store, { category: 'deploy', scope: [project] }, Date.now());
    if (decision.decision === 'deny') {
      return sendJson(res, 200, { success: false, steps: [], error: `授权台账拒绝：${decision.why}`, decision: 'deny' });
    }
    if (decision.decision !== 'allow' && body.confirm !== true) {
      return sendJson(res, 200, { needConfirm: true, decision: decision.decision, why: decision.why, preview: { project, part, tag } });
    }
    logAction(board, 'human', 'deploy', { project, part, tag, decision: decision.decision });
    saveBoard(board);
    const outcome = await deployRun(project, part, tag);
    const after = loadBoard();
    logAction(after, 'system', 'deploy-done', {
      project,
      part,
      tag,
      success: Boolean(outcome.success),
      steps: (outcome.steps || []).map((step) => `${step.ok ? '✓' : '✗'} ${step.name}`).join(' | ').slice(0, 300),
      error: outcome.error || '',
    });
    saveBoard(after);
    return sendJson(res, 200, { ...outcome, decision: decision.decision });
  }

  if (action === 'test-ssh') {
    const probe = await sshRun('echo SSH_OK; uname -sr; systemctl --version | head -1', 30000);
    return sendJson(res, 200, { ok: probe.ok, detail: probe.ok ? (probe.out || '连接成功') : probe.err });
  }

  return sendJson(res, 400, { error: `未知动作 ${action}` });
}

`;

const out = [...lines.slice(0, start), ...native.split('\n'), ...lines.slice(end)];
fs.writeFileSync(file, out.join('\n'), 'utf8');
console.log(`替换 ${start + 1}..${end} 行为原生 SSH 部署实现（${native.split('\n').length} 行）`);
