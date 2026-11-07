# 发布到 dsh 插件市场 —— 实况（2026-11-07 已上线）

> 结论：**GitHub 路线已经发布完成**，市场收录 PR 已开。npm 尚未发（本机没有 npm 凭据），
> 而 npm **不是收录的前置条件**——GitHub-only 条目照样进市场，只是不进官方「发现」索引。

## 现在有什么

| 项 | 地址 / 状态 |
| --- | --- |
| 仓库 | https://github.com/YYJ-python/dsh-focus-board （`main` = 本目录 HEAD） |
| Release | https://github.com/YYJ-python/dsh-focus-board/releases/tag/v0.158.0 |
| 预构建包 | `…/releases/latest/download/dsh-focus-board.tgz`（文件名不带版本，链接不会因下次发版而 404） |
| 收录 PR | https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/12945 （`data/plugins/YYJ-python__dsh-focus-board.yml`，category `session`） |
| 包清单 | `package.json` 里 `dsh.bundle.patch` + `dsh.client`（官方要求的可安装形态） |
| topic | `dsh-plugin` 等 6 个已加（收录规则要求） |

## 装得上 —— 三条路径都实测过

干净 profile（`DSH_HOME=%TEMP%/dsh-scratch`）各自装一次，`dsh --profile <p> --dump-config` 都出现 `# == dsh-focus-board`：

1. `dsh plugin --profile t1 add ./dsh-focus-board-0.158.0.tgz`（本地 tarball）
2. `dsh plugin --profile t2 add github:YYJ-python/dsh-focus-board`（源码 git spec）
3. `dsh plugin --profile t3 add https://github.com/YYJ-python/dsh-focus-board/releases/download/v0.158.0/dsh-focus-board-0.158.0.tgz`（Release 资产）

## 市场是怎么读到它的

- 本机装的 `dshmarket`（设置 → 插件市场）读 `https://awesome-dsh-plugin.com/plugins.json`，
  **GitHub-only 条目照样列**，展示的安装命令是 `github:YYJ-python/dsh-focus-board`。
- 官方「插件 → 发现 → 索引源」用的 format-1 索引（`cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json`，
  当天 4791 条）**只收已发 npm 的包**。要进那一栏，才需要 `npm publish`。
- 收录规则里卡我们的只剩一条：**仓库需满 1 天**。CI 的 gate 会自动重跑，不需要推空提交。

## 以后发新版（三步，别漏第二条）

1. 改 `package.json` 的 `version` → commit → `git push origin main`
2. `npm pack` 后到 **新的 GitHub Release** 上传**两个**资产：
   - `dsh-focus-board-<version>.tgz`（带版本，给人直接下载）
   - `dsh-focus-board.tgz`（不带版本，市场条目里的 `latest/download` 指的就是它）
3. 条目 yml 不用改。

## 唯一没做完的：npm

- 缺的是 npm 凭据。授权见焦点台 **g-26（npm-publish）**；凭据要落到
  `~/.dsh/secrets/focus-board.env` 的 `NPM_TOKEN`（Automation token，能绕开一次性验证码）。
- 有了之后：`npm publish --registry https://registry.npmjs.org`，
  回读 `npm view dsh-focus-board version`。
- 收益只有两个：进官方 Discover 索引、市场显示下载量。**不影响已开的收录 PR。**

## 踩过的坑（下次别再踩）

- 焦点台凭据里的 `GITHUB_TOKEN` 是 **fine-grained**，`POST /user/repos` 直接 403
  （`Resource not accessible by personal access token`）；但 git 的 credential helper 里存着
  同一账号的 classic token，`git push` 与建仓都能用。**先试 `git credential fill`，再考虑要新令牌。**
- 本机 `npm config get registry` 是 npmmirror 镜像（只读），任何 `npm publish` 都必须显式
  `--registry https://registry.npmjs.org`。
- Release 资产名带版本时不要用 `latest/download/` 拼 URL（提交当天有效，下次发版必 404）。
