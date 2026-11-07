/**
 * f-617 单测：机机子看板只读 —— 不许再长回「给人类派活」的元素。
 *
 * 为什么有这一条（望月第三次提同一类问题）：
 *   - 第一次：经验 / 工具子看板（l-421，commit 9e97b11）—— 去掉「编辑」「＋ 新增」与表单；
 *   - 第二次：大方向卡片（f-528）—— 只留「运行记录 / 看它跑过什么」，否决权收进默认收起的 ⚙；
 *   - 第三次：机机子看板（f-617，本条）—— 删「收回人工」（机器把活转给人类＝倒反天罡），
 *     「叫停」收进 ⚙，卡片上只留「看全貌」。
 * 口径：子看板上的按钮只允许三类 —— ①查阅；②⚙ 里的否决权（默认收起，不进日常路径）；
 *       ③只有人能给的输入（授权、大纲、选择题拍板、盲操作回填）。
 *
 * 跑法：node test/machine-readonly.mjs
 * 纯读 client.js 源码做结构断言：不启宿主、不读账本、不碰真 board.json。
 */
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');

let pass = 0;
const ok = (cond, name, extra) => {
  if (!cond) {
    console.error(`FAIL ${name}${extra ? ` —— ${extra}` : ''}`);
    process.exitCode = 1;
  } else {
    pass += 1;
    console.log(`ok   ${name}`);
  }
};

/** 按函数名截出函数体（含首尾大括号），用来把断言限死在某个子看板里。 */
function extractFn(source, name) {
  const start = source.indexOf(`function ${name}(props)`);
  if (start < 0) throw new Error(`client.js 里找不到 function ${name}(props)`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name}(props) 的大括号不平衡`);
}

/** 抽出 h('button', {...}, <label>) 里的标签：字面量直接取，三元表达式取其中所有字面量。 */
function buttonLabels(body) {
  const labels = [];
  const re = /h\(\s*'button',\s*/g;
  let m;
  while ((m = re.exec(body))) {
    let i = m.index + m[0].length;
    if (body[i] !== '{') continue;
    let depth = 0;
    for (; i < body.length; i += 1) {
      if (body[i] === '{') depth += 1;
      else if (body[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    // 取到这次 h(...) 的收尾：从选项对象后面一路到本行/本调用的右括号
    let j = i;
    let paren = 0;
    for (; j < body.length; j += 1) {
      const ch = body[j];
      if (ch === '(') paren += 1;
      else if (ch === ')') {
        if (paren === 0) break;
        paren -= 1;
      }
    }
    const tail = body.slice(i, j);
    for (const hit of tail.matchAll(/'([^'\n]*)'/g)) labels.push(hit[1]);
    for (const hit of tail.matchAll(/`([^`]*)`/g)) labels.push(hit[1]);
  }
  return labels;
}

const machine = extractFn(src, 'MachinePanel');
const machineLabels = buttonLabels(machine);

// ① 机机页按钮白名单：查阅（看全貌）+ ⚙（否决权容器）+ ⚙ 里的叫停。
//    新增任何别的按钮都会让这条失败 —— 那就先想清楚它是不是「给人类派活」。
const ALLOWED = new Set(['看全貌', '收起全貌', '⚙', '收起 ⚙', '⏸ 叫停这条']);
// 先证明提取器真的看见了按钮：否则下面这条白名单是空转（l-462 的教训）。
ok(
  machineLabels.length >= 6,
  `按钮提取器看到了机机页的全部按钮（${machineLabels.length} 个）`,
  '提取器失效时后面的白名单断言会假通过',
);
ok(
  machineLabels.includes('⏸ 叫停这条') && machineLabels.includes('⚙'),
  '提取器认出了「⚙」与「⏸ 叫停这条」这两个关键标签',
);
const unexpected = [...new Set(machineLabels)].filter((label) => !ALLOWED.has(label));
ok(
  unexpected.length === 0,
  '机机页按钮只有「看全貌 / ⚙ / ⏸ 叫停这条」三类',
  unexpected.length ? `多出来的：${unexpected.map((x) => JSON.stringify(x)).join(', ')}` : '',
);

// ② 「收回人工」= 机器把自己的活转给人类，已整体删除（含机机页里列出的「🙋 你提的」卡片）。
ok(!/['"`]收回人工['"`]/.test(src), '全仓 client.js 不再有「收回人工」按钮文案');
ok(!/lane:\s*'human'/.test(machine), '机机页不再写 lane: human（不把条目转进人工车道）');
ok(
  !/name:\s*'\[机机\]/.test(src) && !/收回人工车道/.test(machine),
  '机机页不再提示「已收回人工车道」',
);

// ③ 唯一的写动作（叫停）必须在 ⚙ 里：每个 act(item, ...) 之前最近的是 setVetoOf 而不是看全貌。
const actHits = [...machine.matchAll(/act\(item,/g)].map((hit) => hit.index);
ok(actHits.length > 0, '机机页仍有「叫停」这一处写动作（刹车没被误删）');
let gated = true;
let detail = '';
for (const at of actHits) {
  const before = machine.slice(0, at);
  const veto = before.lastIndexOf('setVetoOf(');
  const trace = before.lastIndexOf('setTraceOf(');
  const gap = at - Math.max(veto, trace);
  if (veto < 0 || veto < trace || gap > 1500) {
    gated = false;
    detail = `有一个 act(item,) 不在 ⚙ 块里（setVetoOf=${veto}, setTraceOf=${trace}, 距离=${gap}）`;
    break;
  }
}
ok(gated, '叫停只在 ⚙（默认收起）里出现，日常路径上不可点', detail);

// ④ 页头必须把「只读」说给人看，否则改了代码也没人知道这页是给谁看的。
ok(/这一页只读/.test(machine), '机机页页头写明「这一页只读」');

// ⑤ 同类回归：经验 / 工具 / 大方向三个已改只读的子看板，不许重新长出维护入口。
const maintenance = [/＋\s*沉淀一条经验/, /＋\s*留档一个工具/, /新增一条经验/, /收回人工/];
for (const name of ['LessonsPanel', 'ToolboxPanel', 'DirectionsPanel']) {
  const body = extractFn(src, name);
  const hit = maintenance.filter((re) => re.test(body));
  ok(hit.length === 0, `${name} 没有重新长出「让人维护」的入口`, hit.map(String).join(', '));
}

console.log(`\n${process.exitCode ? 'FAILED' : 'PASS'} · ${pass} 项通过`);
