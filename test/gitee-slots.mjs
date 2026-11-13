/**
 * f-929 单测：Gitee 每天三次（11:30 / 15:00 / 18:00）合并 + 合并成功后部署。
 *
 * 为什么值得一条测试：时刻算错的后果都不报错 ——
 *   · 每个时刻跑两次 → 同一分支反复打 tag / 反复部署；
 *   · 进程睡过头连跑三次 → 一次重启把三次部署叠在一起；
 *   · 授权没核就部署 → 越过授权台账直接动生产。
 * 三条都只在事后被人发现，所以这里把「到点、跨天、补跑、授权」钉成断言。
 *
 * 跑法：node test/gitee-slots.mjs
 * 约定（skill dsh-plugin-testing）：DSH_HOME 指临时目录，账本/注册表都写进去，跑完即弃。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-gitee-slots-'));
process.env.DSH_HOME = home;
process.env.FB_USE_SCHEDULES = '0';
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

// 部署注册表：只给两个项目，验证「有目标 / 无目标」两种分支。
const registry = path.join(home, 'projects.yaml');
fs.writeFileSync(
  registry,
  [
    'projects:',
    '  supercompute:',
    '    repo: https://gitee.com/geraldyip/supercompute.git',
    '    remote_path: /root/supercompute',
    '    backend:',
    '      systemd: supercompute-backend',
    '      port: 19005',
    '  superportal:',
    '    repo: https://gitee.com/geraldyip/superportal.git',
    '    remote_path: /root/superportal',
    '    frontend:',
    '      systemd: superportal',
    '      port: 19000',
    '',
  ].join('\n'),
  'utf8',
);
process.env.DSH_FOCUS_DEPLOY_REGISTRY = registry;

// 授权台账：只授权 supercompute 的部署；superportal 故意留空（应判 ask）。
fs.writeFileSync(
  path.join(home, 'focus-board', 'grants.json'),
  JSON.stringify({
    version: 1,
    seq: 1,
    grants: [{ id: 'g-11', name: '部署 supercompute', category: 'deploy', scope: ['supercompute'], mode: 'always', expiresAt: 0, days: 0 }],
  }),
  'utf8',
);

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL(`./index-slots-${Date.now()}.mjs`, tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}
export {
  normalizeSlots as __slots,
  giteeSlotDue as __due,
  giteeCfg as __cfg,
  deployPlanFor as __plan,
};
`,
  'utf8',
);
const { __slots, __due, __cfg, __plan } = await import(copyPath.href);

let pass = 0;
const bad = [];
const ok = (cond, name, extra) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    bad.push(`${name}${extra ? `：${extra}` : ''}`);
    console.error(`FAIL ${name}${extra ? `：${extra}` : ''}`);
  }
};
const eq = (label, got, expected) => ok(JSON.stringify(got) === JSON.stringify(expected), label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(got)}`);

/* 1) 时刻解析：去非法、去重、升序、补零 */
eq('normalizeSlots 解析文本并升序', __slots('15:00, 9:05，11:30'), ['09:05', '11:30', '15:00']);
eq('normalizeSlots 去重', __slots(['11:30', '11:30']), ['11:30']);
eq('normalizeSlots 丢掉非法值', __slots(['25:00', '11:70', 'abc', '18:00']), ['18:00']);
eq('normalizeSlots 空数组 = 关掉固定时刻', __slots([]), []);

/* 2) 默认配置：三次 + 部署开 */
const def = __cfg({});
eq('默认每天三次', def.slots, ['11:30', '15:00', '18:00']);
ok(def.deploy === true && def.autoMerge === true, '默认自动合并 + 部署都开');
eq('显式 slots:[] 不再回落默认', __cfg({ gitee: { slots: [] } }).slots, []);
ok(__cfg({ gitee: { deploy: false } }).deploy === false, 'deploy:false 生效');

/* 3) 到点判定（本地时区；服务器就是 +08） */
const at = (h, m, d = 13) => new Date(2026, 10, d, h, m, 0, 0).getTime();
const base = { slots: ['11:30', '15:00', '18:00'], lastSlot: '' };
ok(__due(base, at(9, 0)) === null, '09:00 未到第一次，不跑');
ok(__due(base, at(11, 29)) === null, '11:29 不跑');
const first = __due(base, at(11, 30));
ok(first && first.slot === '11:30', '11:30 命中第一次', JSON.stringify(first));
eq('11:30 的 missed 只含自己', first && first.missed, ['11:30']);
ok(first && first.catchUp === false, '准点不算补跑');

const afterFirst = { ...base, lastSlot: '2026-11-13 11:30' };
ok(__due(afterFirst, at(11, 31)) === null, '同一时刻当天只跑一次');
ok(__due(afterFirst, at(14, 59)) === null, '14:59 不跑');
ok(__due(afterFirst, at(15, 0)).slot === '15:00', '15:00 命中第二次');

const afterSecond = { ...base, lastSlot: '2026-11-13 15:00' };
ok(__due(afterSecond, at(18, 0)).slot === '18:00', '18:00 命中第三次');
ok(__due({ ...base, lastSlot: '2026-11-13 18:00' }, at(18, 1)) === null, '18:00 跑过就不再跑');

/* 4) 睡过头 / 重启：只补跑一次，把漏掉的时刻记进 missed */
const late = __due({ ...base, lastSlot: '' }, at(18, 5));
eq('18:05 补跑落到最近一次 18:00', late && late.slot, '18:00');
eq('18:05 的 missed 记下三次', late && late.missed, ['11:30', '15:00', '18:00']);
ok(late && late.catchUp === true, '补跑标记 catchUp');

/* 5) 跨天：昨天跑过不影响今天 */
const nextDay = { ...base, lastSlot: '2026-11-12 18:00' };
ok(__due(nextDay, at(11, 30, 13)).slot === '11:30', '跨天后第一次照跑');

/* 6) 部署闸：授权 + 目标都必须过 */
const planCompute = __plan('supercompute');
ok(planCompute.ok === true, 'supercompute：注册表有目标且已授权 → 可部署', JSON.stringify(planCompute.skipped || planCompute.error));
eq('supercompute 目标只有一个后端', planCompute.targets.map((t) => t.part), ['backend']);

const planPortal = __plan('superportal');
ok(planPortal.ok === false && planPortal.skipped === 'grant-ask', 'superportal：没授权 → 不部署（ask）', JSON.stringify(planPortal));

ok(__plan('opsgui').skipped === 'no-target', 'opsgui：注册表没有 → no-target');
ok(__plan('不存在的项目').skipped === 'no-target', '未知项目：no-target');

/* 7) 授权后 superportal 可部署（证明闸是读台账而不是写死名单） */
const store = JSON.parse(fs.readFileSync(path.join(home, 'focus-board', 'grants.json'), 'utf8'));
store.grants.push({ id: 'g-12', name: '部署 superportal', category: 'deploy', scope: ['superportal'], mode: 'always', expiresAt: 0, days: 0 });
fs.writeFileSync(path.join(home, 'focus-board', 'grants.json'), JSON.stringify(store), 'utf8');
const planPortal2 = __plan('superportal');
ok(planPortal2.ok === true, '补一条授权后 superportal 可部署', JSON.stringify(planPortal2.skipped || planPortal2.error));

console.log(`\n${pass} 项通过，${bad.length} 项失败`);
if (bad.length) {
  console.error(bad.join('\n'));
  process.exitCode = 1;
}
