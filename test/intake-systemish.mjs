/**
 * f-168 回归：DSH 后台任务的通知不能被当成人的诉求（否则截流会生成垃圾机机条目）。
 *
 * 线上形状（2026-11-06 一小时内 5 条，全部被 drop）：
 *   background job bash-1ac8af1005fe4ed3 (bash: cd /c/Users/... && python x.py) finished
 *   [status: completed, exit code: 2]. Output: ...
 *
 * 反方向也要钉住：人真的说「background job 那个功能挂了，帮我看看」不能被吞掉。
 *
 * 跑法：node test/intake-systemish.mjs
 */
import fs from 'node:fs';

const src = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copy = new URL('./index-copy.mjs', tmpDir);
fs.writeFileSync(
  copy,
  `${fs.readFileSync(src, 'utf8')}\nexport { isSystemishText as __systemish, isHumanPromptText as __human };\n`,
  'utf8',
);
const { __systemish, __human } = await import(copy.href);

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

const jobNotice = (tail) => `background job bash-1ac8af1005fe4ed3 (bash: cd /c/Users/tieshou && python x.py) ${tail}`;

// 1) 线上真实形状：系统通知 → 两道闸都要拦
ok(__systemish(jobNotice('finished [status: completed, exit code: 2]. Output: ok')), '后台任务完成通知判为系统语料');
ok(!__human(jobNotice('finished [status: completed]')), '后台任务通知不当作人的原话');

// 2) 同族写法：没有括号、后缀是 failed
ok(__systemish('background job bash-deadbeef failed'), 'background job … failed 也拦');
ok(__systemish('background job bash-deadbeef (bash: make) completed'), '带括号的 completed 也拦');

// 3) 不能误伤真人的话：以 background job 开头但不是在描述任务通知
const real = 'background job 那个功能又挂了，帮我看看是不是没重试';
ok(!__systemish(real), '真人提到 background job 的诉求不拦');
ok(__human(real), '真人诉求仍判为人的原话');

// 4) 其它系统语料继续拦（回归）：线上真实包装是【自动推进】/【重新判断】这种中文括号
ok(__systemish('【自动推进】继续推进 f-168'), '自动推进包装仍拦');
ok(__systemish('【重新判断】f-9：结合当下代码重新判一遍'), '重新判断包装仍拦');
ok(__systemish('This is a scheduled message from the user\nschedule_id_json: x'), 'scheduled message 仍拦');

// 5) 普通真人需求不拦
ok(!__systemish('帮我把这块修一下，频道标签没打上'), '普通需求不误伤');
ok(!__systemish('Output: 只是结果片段，不是通知'), '单独的结果片段不误判为通知');

try {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
} catch {
  /* Windows 上偶发删不掉，无妨 */
}
console.log(`\n${pass} passed`);
