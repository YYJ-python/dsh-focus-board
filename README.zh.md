# dsh-focus-board · 焦点台（精简版）

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）用的**跨会话焦点账本**。

长对话会丢掉初衷，一个对话里的几件事会糊在一起，中途的结论会被后来的代码悄悄覆盖。
记忆类插件能检索文字，但它不持有「哪些还没收尾、下一步是什么」这份权威清单。

这个插件持有这份清单：磁盘上一份普通 JSON、agent 通过 `focus` 工具写、输入框上方一条条带
给人看 —— 人和机器看的是同一批行。

> **0.178.0 起是精简版（f-991）。** 实践下来「大方向 / 机机车道 / 宿主调度器 / 自检 / 工具台账」
> 增加的噪音与加载开销大于价值，已整体下线；焦点也从「求全盘点」改成「以人最近说过的话为中心」。
> 旧的完整版在 git 历史里（`0.177.0` 及以前）。

[English](README.md) | 中文

## 安装

```sh
dsh plugin --profile web add github:YYJ-python/dsh-focus-board
```

重启 `dsh web`（只有客户端半边改动时刷新页面即可）。入口出现在全局侧边栏：**焦点台**。

## 它做什么

- **一条请求一条焦点。** 新请求先 `focus open`（title + intent=人原话），推进用 `focus update`
  写 note / next / plan / stall，收工 `focus close` 写结论与产物，放弃 `focus drop` 写原因。
- **输入框上方一条带。** 只显示当前会话的焦点，一次展开一条；点「▶ 发到这条会话」直接把提示词
  送进这条会话，不跳转、不写 composer。
- **每步注入「人最近说了什么、走到哪了」（近 7 天，最多 4 条主线）。**
  起点是人自己的原话（按会话扫到的真人提示词），顺着 `parent` / `links` 找到那件事的整条链，
  只报四件事：进度（步骤 done/total）、下一步、卡在谁、前置未完成的条目。不再做全量盘点。
- **失效复核。** 每条焦点带复核时钟与产物指纹：`⟳过期Nd` / `⚠依据已变` / `⚠依据丢失`。
  见到标记先核对，再 `focus review` 重建基线。
- **选择题会学习。** `kind:'choice'` + `options` 渲染成可点候选；`focus auto` 只对安全的历史高频
  选择自动拍板，危险动作（push / 部署 / 删除 / 合并 / tag / 花钱 / force）永不自动。
- **授权台账（`grant`）。** push？部署？写生产？从表里查，不重复问。四档机制（always / timed /
  ask / never）+ 可选 scope + **凭据地址**（永远不是值）。卡在授权上的卡片里能就地改。
- **盲操作回填。** 只有人能操作、机器看不见结果的事，用 3–5 条自检清单回填，而不是听一句「好了」。
- **经验库（lesson）。** 一条坑一句话标题 + 正文 + 证据；查过 3 次可升级成真正的
  `~/.dsh/skills/<name>/SKILL.md`。注入只给标题，细节按需 `lesson list`。
- **项目大纲。** 读 `docs/项目大纲.md`（缺失时兼容 `AI_GUARD.md`），注入目录与要点；
  「加到大纲 / 加一句语录」走 `focus action=outline sub=append`（写前备份、同名幂等）。

## 工具

| 工具 | 用途 |
| --- | --- |
| `focus` | `open` / `update` / `close` / `drop` / `list` / `review` / `decide` / `auto` / `brief` / `outline` / `super` |
| `grant` | `list` / `check` / `upsert` / `remove` —— 回答「这类操作我可以做吗」 |
| `lesson` | `list` / `add` / `update` / `retire` / `promote` |

## 数据

```
~/.dsh/focus-board/board.json      # 账本（紧凑 JSON，读盘有进程内缓存）
~/.dsh/focus-board/grants.json     # 授权台账
~/.dsh/focus-board/outline.md      # DSH 级项目大纲
~/.dsh/focus-board/config.json     # 可选本机配置（owner / arrayRoot / giteeEngine）
~/.dsh/secrets/focus-board.env     # 可选凭据（Gitee / SSH），永不入库
```

## 面板

焦点 / 经验 / 待定 / 授权 / 大纲 / 习惯 / Gitee / 部署 / 凭据。Gitee 与部署两块对接本机阵列
（`config.json` 里配 `arrayRoot` / `giteeEngine`），不配也能用账本本身。

## 已知取舍

- 不再有后台自动推进：所有发送都由人或当轮 agent 发起（望月 2026-11-20 定）。
- 最近人话每 5 分钟扫一次会话尾部（最近 2 天、最多 12 个会话），只记账、不建条目、不发提示词。
- 服务端每步注入的固定段：规则 ~700 字 + 焦点摘要 + 大纲 + 授权 + 经验标题；实测每步 ~4ms。
