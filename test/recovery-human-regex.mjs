/**
 * f-705 单测：报告与审计必须同一份判据；「等…上传」夹字写法也要被认出来。
 *
 * 现场（2026-11-08 07:58）：报告写「blocked 复查 5 条 = 可立即复查 1 条（f-6）」，同一刻审计结果是
 * 「已到点 1 条 · 本轮无解锁」—— f-6 的 next 写的是「等一次「品牌推广 → 小红书」真实上传」，
 * 旧正则只有连写的 `等上传`，夹字就漏判 → 它既不算「等人」也不算「机器可核」，
 * 成了「已到点但不会解锁」的灰区，而报告还把它算成「可立即复查」。
 *
 * 判据：
 *   ① `等…上传`（夹字）被判成 human；连写 `等上传` 仍然 human；`不需要人` 不误判；
 *   ② 机器可核的文本（`fastapi.batch` / `python superassets/tools/...`）不会被误判成 human；
 *   ③ 三处实现（index.js / scripts/blocked-audit.mjs / scripts/sched-report.mjs）都用同一条放宽后的正则；
 *   ④ 报告那行优先读 `sched.blockedAudit`，审计过期才回落并注明。
 *
 * 跑法：node test/recovery-human-regex.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { classifyRecovery } from '../scripts/blocked-audit.mjs';

let pass = 0;
const ok = (cond, name, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`);
    process.exitCode = 1;
  }
};

const kinds = (text) => classifyRecovery(text, {}, new Date()).kinds;

// ① 夹字 / 连写 / 反例
ok(kinds('等一次「品牌推广 → 小红书」真实上传（superportal 页）').includes('human'), '① 「等…真实上传」（夹字）→ human',
  JSON.stringify(kinds('等一次「品牌推广 → 小红书」真实上传（superportal 页）')));
ok(kinds('等上传后就跑').includes('human'), '① 连写「等上传」仍判 human');
ok(!kinds('不需要人处理，机器自己跑').includes('human'), '① 「不需要人」不误判成 human');

// ② 机器可核文本不误判
{
  const t = 'select status from fastapi.batch where batch_id=1；跑 python superassets/tools/check_morning_chain.py';
  const k = kinds(t);
  ok(k.includes('machine-check') && !k.includes('human'), '② 机器可核文本 → machine-check，不判 human', JSON.stringify(k));
}

// ③ 三处实现同一口径
{
  const idx = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const audit = fs.readFileSync(new URL('../scripts/blocked-audit.mjs', import.meta.url), 'utf8');
  const rep = fs.readFileSync(new URL('../scripts/sched-report.mjs', import.meta.url), 'utf8');
  ok(idx.includes('等[^。；]{0,30}上传'), '③ index.js 的 RECOVERY_HUMAN_RE 已放宽');
  ok(audit.includes('等[^。；]{0,30}上传'), '③ blocked-audit.mjs 同口径');
  ok(rep.includes('等[^。；]{0,30}上传'), '③ sched-report.mjs 的 HUMAN_TEXT_RE 同口径');
}

// ④ 报告优先读审计；过期才回落
{
  const run = (sched) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-f705-'));
    fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });
    const now = Date.now();
    const board = {
      version: 1,
      seq: 1,
      items: [
        {
          id: 'f-6',
          title: 'f-6',
          status: 'blocked',
          lane: 'auto',
          stall: { owner: 'machine', note: '' },
          next: '等一次「品牌推广 → 小红书」真实上传（superportal 页）',
          updatedAt: now - 60000,
        },
      ],
      directions: [],
      lessons: [],
      actions: [],
      sched,
    };
    fs.writeFileSync(path.join(home, 'focus-board', 'board.json'), JSON.stringify(board), 'utf8');
    try {
      const out = execFileSync(process.execPath, [path.join(process.cwd(), 'scripts', 'sched-report.mjs')], {
        env: { ...process.env, DSH_HOME: home },
        encoding: 'utf8',
      });
      return out.split('\n').find((l) => l.includes('blocked 复查')) || '';
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  };

  const fresh = run({
    runs: {},
    blockedAudit: {
      checkedAt: Date.now() - 2 * 60000,
      blocked: 1,
      due: [{ id: 'f-6', dueLocal: '11-08 07:00', passed: true, owner: 'machine' }],
      machineCheck: [],
      human: ['f-6'],
      unlocked: [],
      unknown: [],
    },
  });
  ok(/审计 2 分钟前/.test(fresh), '④ 审计新鲜时行首标「审计 N 分钟前」', fresh);
  ok(/已到点但不会自动解锁 1 条/.test(fresh) && /f-6/.test(fresh), '④ 点名「已到点但不会解锁」的 f-6', fresh);
  ok(/等人\/等上传/.test(fresh), '④ 原因写清是「等人/等上传」', fresh);
  ok(!/可立即复查 1 条/.test(fresh), '④ 不再把 f-6 算成「可立即复查」', fresh);

  const stale = run({ runs: {} });
  ok(/审计过期|审计还没跑过/.test(stale), '④ 审计缺失/过期时明说', stale);
  ok(/近似判据/.test(fs.readFileSync(new URL('../scripts/sched-report.mjs', import.meta.url), 'utf8')),
    '④ 回落到 classifyRecovery 时注明「近似判据」');
}

console.log(`\n${pass} passed`);
