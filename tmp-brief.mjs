import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const p = 'index.js';
let s = fs.readFileSync(p, 'utf8');

const anchor = '/** Markdown table the model echoes at the end of a reply. */';
if (!s.includes(anchor)) throw new Error('anchor missing');

const block = `/**
 * 夜间晨报：主机每轮调度顺手刷新一份 markdown，望月早上打开就能看到「昨晚发生了什么、今天该先做哪一条」。
 * 只写事实（账本 + 动作日志 + 队列），不猜、不吹；没有夜间进展时它会明说「没跑」。
 */
function briefPath() {
  return path.join(homeDir(), 'focus-board', 'morning-brief.md');
}

function writeMorningBrief(board, now = Date.now()) {
  const open = openItems(board);
  const pending = board.items.filter((item) => item.status === 'pending');
  const actions = Array.isArray(board.actions) ? board.actions : [];
  const since = now - 12 * 60 * 60 * 1000;
  const night = actions.filter((entry) => Number(entry.at || 0) >= since);
  const cfg = schedCfg(board);
  const jobs = Array.isArray(cfg.jobs) ? cfg.jobs : [];
  const lines = [];
  lines.push(`# 焦点台晨报 · ${new Date(now).toLocaleString('zh-CN', { hour12: false })}`);
  lines.push('');
  lines.push('> 由主机自动刷新（每轮调度一次）。只写账本与动作日志里的事实；没发生的不会写。');
  lines.push('');
  lines.push(`## 一句话`);
  const human = open.filter((item) => item.stall && item.stall.owner === 'human').length;
  const auth = open.filter((item) => item.stall && item.stall.owner === 'authorization').length;
  const machine = open.filter((item) => !item.stall || item.stall.owner === 'machine').length;
  lines.push(
    `未收尾 ${open.length} 项：等你 ${human} · 等授权 ${auth} · 机器可动 ${machine}；待定 ${pending.length} 项；队列 ${jobs.length} 条${
      jobs.length > 0 ? '（**说明面板没在执行：浏览器标签没开或已关**）' : ''
    }。`,
  );
  lines.push('');
  lines.push('## 昨夜动作（近 12 小时）');
  if (night.length === 0) {
    lines.push('- 没有动作记录。如果浏览器/宿主整夜没开，这是正常的：队列会冻结，不会烧 token。');
  } else {
    for (const entry of night.slice(-12)) {
      lines.push(`- ${new Date(Number(entry.at || 0)).toLocaleTimeString('zh-CN', { hour12: false })} ${entry.actor || '?'}/${entry.type || '?'} ${entry.itemId || ''} ${String(entry.result || entry.note || '').slice(0, 60)}`);
    }
  }
  lines.push('');
  lines.push('## 每条焦点现在的下一步');
  for (const item of open) {
    const state = reviewState(item, now);
    const mark = reviewMark(state);
    const owner = item.stall && item.stall.owner ? item.stall.owner : 'machine';
    lines.push(`- **${item.id}** ${item.title}${mark ? ` （${mark}）` : ''}`);
    lines.push(`  - 卡在：${owner}${item.stall && item.stall.note ? ` — ${textOf(item.stall.note).slice(0, 80)}` : ''}`);
    lines.push(`  - 下一步：${textOf(item.next).slice(0, 160) || '（没写）'}`);
  }
  if (pending.length > 0) {
    lines.push('');
    lines.push('## 待定（搁置但没放弃）');
    for (const item of pending) lines.push(`- ${item.id} ${item.title}${item.parkReason ? ` — ${textOf(item.parkReason).slice(0, 60)}` : ''}`);
  }
  lines.push('');
  lines.push('## 今天建议先做三条');
  const ranked = [...open]
    .filter((item) => item.stall && (item.stall.owner === 'human' || item.stall.owner === 'authorization'))
    .sort((a, b) => Number(a.updatedAt || 0) - Number(b.updatedAt || 0))
    .slice(0, 3);
  if (ranked.length === 0) lines.push('- 没有等人的条目；直接让机器跑一轮即可。');
  else for (const item of ranked) lines.push(`- ${item.id}：${textOf(item.next).slice(0, 120) || item.title}`);
  const file = briefPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    return file;
  } catch {
    return '';
  }
}

${anchor}`;

s = s.replace(anchor, block);
fs.writeFileSync(p, s);
console.log('morning brief added');
