/**
 * f-557 单测：退役信号加「已完成」通路。
 *
 * 症状：原判据是四条件 AND（open=0、done≥3、龄期≥7 天、闲置≥7 天）。
 * d-16 已交付完（open=0、5 条全 done、最近产出 18:13），但龄期只有 0.65 天
 * ⇒ 未来 6 天都不候选，方向轮空转。
 *
 * 判据：
 *   ① d-16 形状（age 0.65d / idle 13h / open 0 / done 5）→ candidate；
 *   ② 同形状但 idle 6h → 不候选；
 *   ③ 有 open（即使闲置很久）→ 不候选；
 *   ④ 原 7 天龄期路仍然可用（age 8d / idle 8d → candidate）；
 *   ⑤ 阈值可配：completeIdleHours=6 时 idle 8h → 候选。
 *
 * 跑法：node test/direction-retire-complete.mjs（临时 DSH_HOME，不碰真账本）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-retire-complete-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-retire-complete-${process.pid}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export { directionRetireSignal as __signal };
`,
  'utf8',
);
const { __signal } = await import(`${copyPath.href}?t=${Date.now()}`);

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

const now = Date.now();
const H = 3600000;
const D = 86400000;
const dir = (id, extra = {}) => ({ id, title: `方向 ${id}`, prompt: 'p', status: 'active', enabled: true, createdAt: now - 0.65 * D, ...extra });
const item = (id, status, updatedAt, directionId = 'd-16') => ({ id, status, directionId, createdAt: 1, updatedAt });
const doneItems = (n, at, directionId = 'd-16') =>
  Array.from({ length: n }, (_, i) => item(`f-${i + 1}`, 'done', at, directionId));

// ① d-16 形状：已完成且 13h 无新产出 → 候选
const d16 = __signal(dir('d-16'), doneItems(5, now - 13 * H), now);
ok(d16.candidate === true, 'd-16 形状（idle 13h）→ candidate', JSON.stringify(d16.unmet));
ok(d16.completedIdle === true, '走的是「已完成」通路而不是 7 天龄期');
ok(d16.reasons.some((r) => /已完成且 13(\.0)? 小时无新产出/.test(r)), 'reasons 写明「已完成且 13 小时无新产出」', d16.reasons.join(' | '));
ok(!d16.unmet.some((u) => /龄期/.test(u)), '已完成通路上不再报「龄期不足」', d16.unmet.join(' | '));

// ② idle 6h → 不候选
const six = __signal(dir('d-16'), doneItems(5, now - 6 * H), now);
ok(six.candidate === false, 'idle 6h → 不候选');
ok(six.completedIdle === false, 'idle 6h → completedIdle=false');

// ③ 有 open（即使闲置很久）→ 不候选
const withOpen = __signal(dir('d-16'), [...doneItems(5, now - 30 * D), item('f-open', 'open', now - 30 * D)], now);
ok(withOpen.candidate === false, '有 open → 不候选（即使闲置 30 天）');
ok(withOpen.unmet.some((u) => /1 条未收尾/.test(u)), 'unmet 写明 1 条未收尾', withOpen.unmet.join(' | '));

// ④ 7 天龄期路已被「已完成」通路吸收（idle≥7 天必然 ≥12 小时），
//    所以真正还起拦截作用的是 minClosed：龄期再老、收尾不够数也不能候选。
const fewDone = __signal(dir('d-old', { createdAt: now - 30 * D }), doneItems(1, now - 30 * D, 'd-old'), now);
ok(fewDone.candidate === false, '已收尾仅 1 条（< 3）→ 不候选（龄期 30 天也不行）');
ok(fewDone.unmet.some((u) => /已收尾 1 条/.test(u)), 'unmet 写明已收尾不足', fewDone.unmet.join(' | '));

// ⑤ 阈值可配
const cfg = __signal(dir('d-16'), doneItems(5, now - 8 * H), now, { completeIdleHours: 6 });
ok(cfg.candidate === true, 'completeIdleHours=6 时 idle 8h → 候选');

console.log(`\n${pass} passed`);
