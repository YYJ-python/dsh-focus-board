# 发布到 dsh 市场 —— 交接清单

> 代码侧已经全部就绪（v0.62.1，本机实测过）。剩下的三步都要用到你的账号，我这边没有
> npm / GitHub 的登录态，也不该替你对外发送。

## 渠道是怎么走的

这不是 DSH 官方的审核流程，而是一个社区目录：

```
github.com/awesome-dsh-plugin/awesome-dsh-plugin   ← 提 PR 加一行（唯一入口）
        ↓ 自动生成
awesome-dsh-plugin.com/plugins.json                ← 站点目录
        ↓ 被读取
dshmarket（你已装的插件市场） / 插件市场「发现」页 / plugin_market 工具
```

规则就三条：能用 `dsh plugin add` 装上；一行描述说的是实话；分类放对。通常一天内生效。
（来源：`dshmarket` README「提交你的插件」一节 + 该 awesome 仓库的 contributing。）

## 已经准备好的东西

| 项 | 状态 |
| --- | --- |
| 包名 | `dsh-focus-board`（无作用域，npm 上目前没被占） |
| 版本 | `0.62.1`（0.x = 早期版本，不吹稳定） |
| `dsh.bundle` 清单 | ✅ `cordis.patch.yml` + client 注入 |
| 去个人化 | 本机路径与主人名改走 `config.json` / 环境变量，代码里不再写死 |
| 文档 | `README.md`（英）/ `README.zh.md`（中）/ `LICENSE`（MIT） |
| git 仓库 | 已 `git init` + 两个提交（`95f25a8`、`78bb27c`），`.gitignore` 已排除 `node_modules`、`*.tgz` |
| 打包内容 | `npm pack --dry-run`：10 个文件 / 127 kB（不含 node_modules、不含草稿脚本） |

## 第一步：建 GitHub 仓库并推上去

在 GitHub 上新建空仓库 `dsh-focus-board`（不要勾 README / LICENSE），然后：

```sh
cd C:\Users\tieshou\supertrend_array\array\plugins\dsh-focus-board
git remote add origin https://github.com/geraldyip/dsh-focus-board.git
git push -u origin master:main
```

> 仓库名要和你 npm 包名一致，列表里那一行也用这个名字。`package.json` 里的 repository 已
> 指向 `github.com/geraldyip/dsh-focus-board`；换成别的账号/名字就一起改。

## 第二步：发到 npm（让「一键安装」成立）

```sh
npm login --registry https://registry.npmjs.org     # 或 npm adduser
cd C:\Users\tieshou\supertrend_array\array\plugins\dsh-focus-board
npm publish --registry https://registry.npmjs.org
```

注意两条：

- 你本机 `npm config get registry` 是 `https://registry.npmmirror.com`（只读镜像），
  发布必须显式带 `--registry https://registry.npmjs.org`。
- 首次发布一个 `dsh-*` 包名不需要审批，但 npm 会要求两步验证码/_TOKEN；`dsh-focus-board`
  这个名字目前是空的（我查过 npm 与镜像都 404）。

发完自查：`npm view dsh-focus-board version` 应回 `0.62.1`。

## 第三步：提 PR 加一行

Fork `awesome-dsh-plugin/awesome-dsh-plugin`，在 `README.md` 的 **Sessions & Messages**
（备选分类：Workflow & Automation）小节里按现有格式加一行：

```markdown
- [geraldyip/dsh-focus-board](https://github.com/geraldyip/dsh-focus-board) - A cross-session task ledger the agent writes and the human reads: one item per request with a step chain, an accordion strip above the composer, unfinished items injected into every step, staleness review with artifact fingerprints, clickable choices that learn repeated decisions, a grant ledger whose four-mode control sits inside every authorization-blocked card (missing entries are created first), blind-work backfill checklists, and a scheduler that re-judges an item only when a new assistant answer actually mentions it.
```

PR 标题：`Add dsh-focus-board (cross-session task ledger)`。

## 上线后自查

1. `dsh plugin --profile web add dsh-focus-board` 能装上（先卸掉本地 link 版再试，或换一个 profile 试）。
2. 市场里能搜到，点安装能装好，刷新页面能看到侧边栏入口。
3. 一天后看 `awesome-dsh-plugin.com/plugins.json` 里有没有这一条。

## 可选：发布前先私下试装一次

```sh
npm pack                        # 生成 dsh-focus-board-0.62.1.tgz
dsh plugin --profile <另一个 profile> add ./dsh-focus-board-0.62.1.tgz
```

这样能在不公开的情况下确认「别人机器上装得上」。
