/**
 * f-225 单测：历史自动化任务尸体清扫的「选择器」。
 *
 * 为什么要有：清理是**真删**宿主的定时任务，选错就是删人的活。
 * 所以只认插件自己命名的四种标题 + 只删 inactive + 只删停了 6 小时以上的。
 *
 * 跑法：node test/native-sweep.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-sweep-'));
process.env.DSH_HOME = home;
fs.mkdirSync(path.join(home, 'focus-board'), { recursive: true });

const srcPath = new URL('../index.js', import.meta.url);
const tmpDir = new URL('./.tmp/', import.meta.url);
fs.mkdirSync(tmpDir, { recursive: true });
const copyPath = new URL('./index-sweep-copy.mjs', tmpDir);
fs.writeFileSync(
  copyPath,
  `${fs.readFileSync(srcPath, 'utf8')}\nexport { selectStaleItemTasks as __select };\n`,
);

const { __select } = await import(copyPath.href);

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name} ${extra}`);
  }
};

const OLD = Date.now() - 48 * 60 * 60 * 1000; // 两天前
const FRESH = Date.now() - 5 * 60 * 1000; // 五分钟前

const task = (title, status, scheduledAt) => ({
  status,
  sessionId: 'session-x',
  record: { title },
  lastDelivery: scheduledAt ? { scheduledAt: new Date(scheduledAt).toISOString() } : undefined,
});

const store = (rows) => ({ tables: { tasks: Object.fromEntries(rows.map((row, i) => [`schedule-${i}`, row])) } });

// ① 四种插件命名 + inactive + 够旧 → 全部选中
{
  const r = __select(
    store([
      task('焦点 f-49：运维页九律化', 'inactive', OLD),
      task('方向 d-1：UI 持续升级', 'inactive', OLD),
      task('大方向发现：从对话里找新方向', 'inactive', OLD),
      task('焦点台·临时提醒', 'inactive', OLD),
    ]),
    Date.now(),
    { limit: 20 },
  );
  ok('四种插件命名都被选中', r.length === 4, JSON.stringify(r.map((x) => x.title)));
}

// ② 人自己建的任务（任何别的标题）永远不碰
{
  const r = __select(
    store([
      task('重启 superolap 并复核 10-01~11-04 重刷', 'inactive', OLD),
      task('方向：不是 d-N 形状的标题', 'inactive', OLD),
      task('我的周报提醒', 'inactive', OLD),
    ]),
    Date.now(),
    { limit: 20 },
  );
  ok('非插件命名的 inactive 任务一条都不选', r.length === 0, JSON.stringify(r.map((x) => x.title)));
}

// ③ active 的一条都不删（哪怕标题像插件的）
{
  const r = __select(store([task('方向 d-8：焦点台全自动化', 'active', OLD)]), Date.now(), { limit: 20 });
  ok('active 任务不选', r.length === 0);
}

// ④ 刚停掉的留观察期（6 小时）
{
  const r = __select(store([task('焦点 f-7：刚停的', 'inactive', FRESH)]), Date.now(), { limit: 20 });
  ok('停了不到 6 小时的不删', r.length === 0);
}

// ⑤ 没有时间戳的照删（历史遗留本来就没有）
{
  const r = __select(store([task('焦点台·远古任务', 'inactive', 0)]), Date.now(), { limit: 20 });
  ok('没有时间戳的尸体照删', r.length === 1);
}

// ⑥ 单轮限量
{
  const rows = Array.from({ length: 30 }, (_, i) => task(`焦点 f-${i}：尸体`, 'inactive', OLD));
  const r = __select(store(rows), Date.now(), { limit: 20 });
  ok('单轮最多 20 条', r.length === 20, String(r.length));
}

// ⑦ 脏输入不抛
{
  ok('空 store 返回空', __select(null, Date.now(), {}).length === 0);
  ok('无 tables 返回空', __select({}, Date.now(), {}).length === 0);
  ok('tasks 不是对象返回空', __select({ tables: { tasks: [] } }, Date.now(), {}).length === 0);
}

// ⑧ 缺 status 字段的条目跳过（宁可留着，也不误删）
{
  const row = task('焦点 f-3：不知道状态', undefined, OLD);
  ok('没有 status 的跳过', __select(store([row]), Date.now(), { limit: 20 }).length === 0);
}

// ⑨ 返回里带 sessionId（删除要用它）
{
  const r = __select(store([task('方向 d-2：调度', 'inactive', OLD)]), Date.now(), { limit: 20 });
  ok('返回里带 sessionId', r.length === 1 && r[0].sessionId === 'session-x');
}

console.log(`\nnative-sweep: ${pass} 通过 / ${fail} 失败`);
fs.rmSync(home, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
