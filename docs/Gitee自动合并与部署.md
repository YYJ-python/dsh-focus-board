# Gitee 每天三次「合并分支到 main + 部署」

> 2026-11-13（f-929，望月指令）。焦点台内置，不依赖会话、不消耗模型轮次。
> 入口：Gitee 页顶部的「自动合并」条；后端 `index.js` 的 `giteeAutoTick / giteeSlotDue / deployProject`。

## 跑什么

每天 **11:30 / 15:00 / 18:00**（本地时区）各一轮，对 `gitee status` 能读到的全部本地仓库：

1. `git fetch` + 列出远端分支，只处理白名单（默认 `dev/*`、`hotfix/*`、`fix/*`）。
2. 跳过 `ahead=0` 或改动文件数为 0 的分支（已合过 / 内容相同）。
3. 用 `git merge-tree` 判冲突：
   - 无冲突 → 合并到 main（`--no-ff`）→ 打 CalVer tag → push main + tag；
   - 有冲突 → 建一条「Gitee 冲突判断」焦点（同题复用），交给 DSH 读代码判，机器不猜。
4. 合并并推送成功后，按 tag 部署该项目（注册表 `ops/opsweb/projects.yaml`，backend/frontend/files 依次）。

## 闸门（不会绕过）

| 闸 | 规则 |
|---|---|
| 工作区 | 只把**已跟踪文件**的未提交改动当拦路虎；untracked 产物不挡合并 |
| 推送 | 先查授权台账 `git-push` + scope；不是 `allow` 就只登记 `push-hold`，不合并 |
| 部署 | 先查 `deploy` + scope；不是 `allow` 就记 `部署跳过（grant-ask）`，服务不动 |
| 长任务 | supercompute 前置检查发现批次在跑 → 不部署（不强制打断） |
| 本地落后 | main 落后 origin/main 时先不合并，避免堆出推不上去的合并提交 |

## 失败怎么留痕

- 每轮逐条动作写 `board.gitee.log`（面板最近 5 条）与 `board.gitee.slotLog`（每天每时刻一行：合并数 / 冲突任务 / 待授权 / 部署成功失败跳过）。
- 部署失败 → 自动建一条 `Gitee 自动部署失败：<项目>` 焦点（同项目只留一条 open），附失败部分与恢复判据。
- 动作同时进 `board.actions`（`type=gitee-slot`），部署进 `type=deploy-done`。

## 改时刻 / 关掉

- 面板：Gitee 页「每天的执行时刻」输入 `11:30, 15:00, 18:00` 后点「保存时刻」；留空 = 回到旧的按间隔盘查。
- API：`POST /focus-board/gitee-auto`，body `{ "slots": ["11:30","15:00","18:00"], "deploy": true, "whitelist": ["dev/*","hotfix/*"] }`。
- `slots: []` 显式关闭固定时刻（不是回默认）；`autoMerge: false` 整轮不动。

## 脏工作区：隔离合并（2026-11-13 补）

协作方的分支等不及别人把工作区清干净。现在 `giteeMerge` 遇到 dirty 不再整仓跳过，而是走
`giteeMergeIsolated`：`git worktree add --detach <tmp> origin/main` → 在临时 worktree 里
`merge --no-ff` → 打 tag → `push HEAD:refs/heads/main` + tag → `worktree remove`。
**本地工作区与未提交改动一律不动**，只把合并结果推出去；隔离里也冲突才建判断条目。

代价：本地 main 不会自动跟上远端（工作区脏时不能 ff），下次 `git pull` 前需先处理未提交改动。

## 部署重启的解析坑（2026-11-13 实测）

重启步骤里的 `fuser -k <port>/tcp` 会往 stdout 打 `19000/tcp: 771550`（不带换行），
拼在 `systemctl is-active` 前面变成 `771550active`，服务其实已 active 却被判失败。
现在把 `is-active` 拆成独立一次 SSH 调用再判，不再和 fuser 输出混在一起。

## 补跑语义

进程 15:20 才启动：只补跑**最近一个**已过时刻，并把 11:30/15:00 记进该条 `missed`，不连跑三次（避免一次重启叠三次部署）。
`lastSlot` 形如 `2026-11-13 15:00`，每个时刻一天只跑一次。

## 验过什么（2026-11-13 实测）

- 单测 `test/gitee-slots.mjs`：28 项全过（时刻解析/去重、11:30·15:00·18:00 到点、同刻只跑一次、睡过头只补一次、跨天、部署授权闸与 no-target）。
- `scripts/reload-plugin.mjs --check --apply` 全绿（语法 + 5 套门禁 + 引用对账 0 可疑），载入版本 = 磁盘。
- 真跑（16:29 补跑 15:00 槽，missed=`11:30,15:00`）：supergate `dev/yeyezi` → main `83f9e0f`、tag `v2026.11.13` 已推送；部署六步全 ✓，`健康检查 HTTP 200（端口 19001 /health）`；生产回读 `tag=v2026.11.13 head=83f9e0f state=active`。
- 冲突路径：superportal `dev/yeyezi` 判冲突 → 复用焦点 f-921，未自动合并。
- 脏工作区：superassets/superportal 有已跟踪改动 → 跳过合并并留 dirty 条目，服务未动。
- 部署失败告警：首轮因“只探 `/`”误报，建了 f-931；改探针后重部署成功并收尾 f-931（lesson l-1058）。
- 面板：`GET /focus-board/gitee-auto` 回读 `slots=['11:30','15:00','18:00'] / deploy=true / lastSlot=2026-11-13 15:00 / whitelist=['dev/*','hotfix/*','fix/*']`。
