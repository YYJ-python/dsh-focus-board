# 机器会话 shell 起不来（0xC0000142）：一分钟修法

> 症状：机器会话（lane:auto / 大方向派活）里每条 shell 命令都是 `[exit code: 3221225794]`（0xC0000142 = STATUS_DLL_INIT_FAILED），
> 没有任何 stdout；同一会话的文件工具（glob / read / grep / write）全部正常。
> 2026-11-05 上午 d-2 的 f-60 / f-61 因此各空转 4 轮（详细复盘见经验 l-44 / l-68 与焦点 f-62）。

## 根因（l-68 的判断）

不是工作空间属主问题，也不是这台电脑坏了：

1. `3221225794` = 子进程在 DLL 初始化阶段就死了。权限不足会是 `5` / `WRITE_OWNER` / `127` + `windows-acl-run:` 前缀，不是这个码。
2. `~/.dsh/profiles/<profile>/cordis.patch.yml` 里**没有 `permission` 条目** → 退回 base bundle 默认值
   （`dsh-base/cordis.patch.yml:208-247`：`mode: process.env.DSH_PERMISSION_MODE ?? 'workspace-write'` + `approval: ask`）。
3. 机器会话**没有人点「批准」**，且受限令牌子进程在这种父进程形态下会 DLL 初始化失败
   （`dsh-sandbox-windows-acl/README.md:94,115`；`dsh-win32-process/lib/index.js:360,496`；`dsh-subprocess-local/lib/index.js:856`）。
   自证方式：`node ~/.dsh/diagnostics/sandbox-spawn-probe.mjs`，基线 0 / detached 3221225794 即复现。

## 修法（三选一，先试最轻的）

**A. 会话级（最快，只影响当前这条机器会话）**
在 GUI 里把这条会话的权限切到「完全权限」——l-68 实测切完立刻就好。适合：先让手上这轮跑起来。

**B. profile 级（让以后所有该 profile 的新会话都不再卡）**
在 `~/.dsh/profiles/web/cordis.patch.yml`（本机现在只有 `cordis.patch.yml.bak-20260905`，需要新建）追加：

```yaml
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only: {sandbox: read-only, approval: ask}
      workspace-write: {sandbox: workspace-write, approval: ask}
      danger-full-access: {sandbox: danger-full-access, approval: never}
    defaultPreset: danger-full-access
```

⚠️ `config` 是**整体替换不是深合并**，presets 表必须抄全，否则会丢档位。
自定义 profile（desktop / web）的 `patchReload` 默认 live，改完热生效，不用重启应用。

**C. 只给机器会话放开（最保守）**
保留人机会话 `approval: ask`，另建一个「机器」profile（或机器专用 preset）用 `danger-full-access`，让大方向派活时用它开会话
——对应 `index.js` 里 `controller.create({ cwd })` 的调用点，是另一处改动，需要单独一条焦点。

## 为什么机器自己不改这个文件

`~/.dsh/profiles/**` 在会话工作空间之外，`workspace-write` 沙箱不让写；而申请提权会让人点「批准」，
机器会话等不到那个批准（一轮就整轮卡死）。所以这一步**只能人或 GUI 来做**，或者改由上面 C 方案从插件侧指定。

## 验证

```bash
node --version          # 能打印版本号 = 通了
node --check index.js   # 然后才是 f-60 / f-61 的补丁与单测
node test/sched-merge.mjs
node test/sched-revive.mjs
```

恢复后按 `f-62` 的 next 依次收口 f-60 / f-61 / f-51。
