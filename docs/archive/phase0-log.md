# 阶段 0 执行日志（2026-12-11，worker task_9d674708243d）

环境：Windows 11 Pro 10.0.26300，WSL 3.0.5.0，内核 6.18.58.1-1。所有 `wsl` 命令都在 Windows 侧（Git Bash）执行。
每次调用 wsl.exe 时，stderr 都会输出一条警告：`wsl: 检测到 localhost 代理配置，但未镜像到 WSL。NAT 模式下的 WSL 不支持 localhost 代理。`
这条警告来自 Windows 的系统代理设置 `127.0.0.1:7890`，不影响使用：WSL 里不配代理也能直接访问所需的站点（见第 1 步的连通性探测）。下文节选输出时已经去掉这条警告。

## 第 1 步：安装发行版 —— 完成

```
$ wsl --status
默认版本: 2
$ wsl -l -v
适用于 Linux 的 Windows 子系统没有已安装的分发。
$ wsl --list --online      # 节选
Ubuntu-26.04                    Ubuntu 26.04 LTS
Ubuntu-24.04                    Ubuntu 24.04 LTS
$ wsl --install -d Ubuntu-24.04 --no-launch
正在下载: Ubuntu 24.04 LTS
正在安装: Ubuntu 24.04 LTS
已成功安装分发。可以通过“wsl.exe -d Ubuntu-24.04”启动它
```

选的是 **Ubuntu 24.04**，没有选 26.04。原因是任务书点名了 24.04，而且 Node 22 / NodeSource、Orca server（要求 glibc ≥ 2.28）、四家 CLI 在 24.04 上都已经有人验证过。

```
$ wsl -d Ubuntu-24.04 -u root -- bash -c 'cat /etc/os-release | head -1; cat /etc/wsl.conf; nproc; free -g'
PRETTY_NAME="Ubuntu 24.04.5 LTS"
[boot]
systemd=true          # 镜像自带
16
Mem: 31 ...           # WSL 默认分到一半内存
```

初始化没有走交互式首启：全部用 `wsl -d Ubuntu-24.04 -u root` 加 `setup/wsl-bootstrap.sh` 完成。脚本写入的 `/etc/wsl.conf` 如下：

```ini
[boot]
systemd=true
[user]
default=sc
[automount]
options="metadata,uid=1000,gid=1000,umask=077,fmask=077,dmask=077"   # /mnt/c 只有 sc 可见
[interop]
enabled=true
appendWindowsPath=false                                              # 不拼接 Windows PATH
```

`wsl --shutdown` 之前先用 `wsl -l --running` 确认过，当时只有本发行版在运行，没有其他发行版。执行结果：`shutdown=0`，之后 `Ubuntu-24.04  Stopped  2`。重启后 `systemctl is-system-running` 返回 `running`。

### 网络探测（WSL 内，root，curl 状态码）

```
http://archive.ubuntu.com/ubuntu/                  000   ← 不可达，所以 apt 改用清华镜像
http://security.ubuntu.com/ubuntu/                 000
https://mirrors.tuna.tsinghua.edu.cn/ubuntu/       200
https://mirrors.aliyun.com/ubuntu/                 200
https://deb.nodesource.com/                        200
https://api.anthropic.com/                         404   (可达)
https://chatgpt.com/                               200
https://api.openai.com/v1/models                   401   (可达)
https://api.x.ai/                                  421   (可达)
https://antigravity.google/                        200
https://github.com/                                200
https://nodejs.org/dist/                           200
```

## 第 2、3 步：用户、目录、工具链 —— 完成

都由 `setup/wsl-bootstrap.sh` 完成（以 root 运行，脚本幂等）。

```
$ wsl -d Ubuntu-24.04 -u root -- bash setup/wsl-bootstrap.sh
# 第 1 次：执行到 git system config 时失败（cwd 是 /mnt/c 下的 git worktree，.git 指向 Windows 路径）
fatal: not a git repository: /mnt/c/.../C:/Users/SC990785/projects/agent-kernel/.git/worktrees/phase0-wsl-setup
# 修复：脚本开头加 cd /。第 2 次运行（1m44s，exit 0）：
==> base packages      Setting up jq (1.7.1-3ubuntu0.24.04.3) / sqlite3 (3.45.1-1ubuntu2.12) / build-essential (12.10ubuntu1)
==> Node.js 22.x       node v22.24.0, npm 10.9.9
==> pnpm 10.34.10
==> git system config  git 2.43.0
==> users: sc (sudo), kernel, agent
==> auto-update off (system-wide)
    wrote /etc/profile.d/ai-cli.sh
    wrote /etc/claude-code/managed-settings.json
    wrote /etc/codex/config.toml
==> AI CLIs -> /opt/ai-cli (root-owned) + /usr/local/bin symlinks
==> agent user config
==> Orca server 1.4.304 -> /opt/orca-server/1.4.304
# 第 3、4 次（幂等性验证）：exit 0，用时 1.1s / 1.4s，没有任何改动
    claude already 2.1.335
    codex already 0.177.0
    orca-serve.service (systemd): live, pid 290 — active (running)   # 服务没有被重启
```

用户和目录：

| 用户 | uid | 用途 | 权限要点 |
|---|---|---|---|
| sc | 1000 | 主人日常使用 | 在 sudo 组；密码为空，需要主人自己设（见 login-guide §0）；/mnt/c 只有它可见 |
| kernel | 1001 | 运行内核 | 拥有 `/srv/kernel`（700）；不能 sudo；读不到 /home/agent 和 /mnt/c |
| agent | 1002 | 运行 AI CLI 和 orca serve | 拥有 `/home/agent/wt`；**读不到 /srv/kernel**；读不到 /mnt/c；不能 sudo；开启了 linger |

验证（以 agent 身份）：

```
$ runuser -u agent -- ls /srv/kernel
ls: cannot open directory '/srv/kernel': Permission denied
$ runuser -u agent -- ls /mnt/c
ls: cannot open directory '/mnt/c': Permission denied
```

git：在 system 级别设置了 `core.longpaths=true`（对所有用户生效）。

## 第 4 步：四家 CLI —— 安装和锁版本已完成，登录待主人操作

安装方式是 root 拥有的固定版本（agent 用户只能执行，不能改写，所以 CLI 自己更新不了）：

| CLI | 版本 | 来源 | 校验 | 关闭自动更新 |
|---|---|---|---|---|
| claude | 2.1.335 | npm `@anthropic-ai/claude-code` → /opt/ai-cli/claude | npm 完整性校验 | `/etc/claude-code/managed-settings.json` 的 env 设 `DISABLE_AUTOUPDATER=1`、`DISABLE_UPDATES=1`；版本上下限都锁在 2.1.335；环境变量里也设了一遍 |
| codex | 0.177.0 | npm `@openai/codex` → /opt/ai-cli/codex | npm 完整性校验 | `/etc/codex/config.toml` 和 `~agent/.codex/config.toml` 都设 `check_for_update_on_startup = false` |
| agy | 1.5.28 | GitHub release `agy_cli_linux_x64.tar.gz` | GitHub 给出的 sha256 digest | `AGY_CLI_DISABLE_AUTO_UPDATE=true`（官方文档要求用 `true`，不能用 `1`） |
| grok | 1.0.106 | `https://x.ai/cli/grok-1.0.106-linux-x86_64` | sha256 是首次下载时记下的（官方不发布 .sha256） | `GROK_DISABLE_AUTOUPDATER=1`（已在二进制里核实）；`~agent/.grok/config.toml` 设 `[cli] auto_update=false` |

- 环境变量写在 `/etc/profile.d/ai-cli.sh` 和 `/etc/environment` 两处，login shell、非 login shell 和 systemd 服务都能拿到。
- `claude doctor`（以 agent 身份运行）显示 `Auto-updates: disabled (set by env: DISABLE_UPDATES)`。去掉这两个环境变量再跑一次，仍然显示 disabled，说明 managed settings 本身也生效了。
- **版本偏差**：任务书写的 agy 版本是 1.5.25，但 Windows 端的 `agy --version` 实际输出 **1.5.28**。Windows 端的 agy 已经自己更新过（`AppData/Local/agy/bin` 下有 `agy.exe.*.old`）。WSL 这边跟随实际版本 1.5.28。

```
$ runuser -l agent -c 'for c in claude codex agy grok orca-ide; do $c --version | head -1; done'
2.1.335 (Claude Code)
codex-cli 0.177.0
1.5.28
grok 1.0.106 (f5c6f2a85b5a)
1.4.304
```

登录状态：`agy login --status` 返回 `Error: not signed in`；`codex login status` 返回 `Not logged in`。按约束，我没有尝试登录，也没有复制任何凭证。Claude 的方式根据协调者的通知改为 API key 中转，由主人本人写入 `/home/agent/.config/agent-env`（600）。详见 `setup/login-guide.md`。

## 第 5 步：Orca 接入 WSL —— 完成（CLI 已配对；常驻方案待主人确认）

详见 `docs/orca-pairing.md`。要点：
- 用官方 server-only tarball 安装 1.4.304（sha256 与 `orca-server-sha256sums.txt` 一致），以 agent 用户的 systemd user 服务运行 `orca serve --supervise`，监听 127.0.0.1:**6790**（6768 已被 Windows 端的 Orca.exe 和 wslrelay 占用）。
- Windows 端执行 `orca environment add --name wsl-kernel` 配对成功，`orca status --environment wsl-kernel` 显示 `ready/reachable/connected`，`appVersion 1.4.304`。
- **发现**：没有任何 wsl.exe 会话时，发行版在 60 秒内就被停掉（实测 `Running` → sleep 60 → `Stopped`），orca serve 也跟着停。需要主人确认是否在 Windows 端建一个保活计划任务。

## 第 6 步：关键验证 spike —— Windows 本机通过；WSL 主机受阻（未登录）

详见 `docs/spike-worker-start.md`，原始 JSON 在 `docs/spike-raw/`。
- Windows 本机，普通 shell（已去掉全部 ORCA_* 变量）：拿到 dispatch id `ctx_f17b8d560348` ✅；`check --wait --peek --types worker_done` 8.4 秒后收到 worker_done ✅；`worker-read` 读到了 transcript ✅；`hello.txt` 的内容是 `hello`。之后已释放 worker，删除了 worktree 和分支。
- WSL 主机（`--on wsl-kernel`，以及 `--environment wsl-kernel` 两种方式）：都拿到了 dispatch id ✅；worker 卡在 codex 登录界面，Run 收到 escalation（`start-blocked`）；`worker-read` 报 `worker_identity_changed` ❌。登录后需要用 `setup/spike-worker-start.sh` 复核。
- 关键发现：会话外调用必须带 `--from <mailbox 终端 handle>`；`check` 要用 `--terminal`；peek 返回的结果要按 dispatchId 过滤。

## 第 7 步：最终检查

```
$ wsl -d Ubuntu-24.04 -u root -- bash setup/wsl-check.sh --orca
== system
PASS  Ubuntu 24.04
PASS  systemd is PID 1
PASS  systemd running (not degraded)
PASS  wsl.conf systemd=true
PASS  wsl.conf default user = sc
PASS  wsl.conf appendWindowsPath=false
== toolchain
PASS  node major = 22
PASS  git >= 2.43
PASS  git core.longpaths=true (system)
PASS  pnpm = 10.34.10
PASS  jq
PASS  sqlite3
PASS  gcc / make (build-essential)
== users and directories
PASS  user sc exists, uid 1000, in sudo
PASS  user kernel exists, not in sudo
PASS  user agent exists, not in sudo
PASS  /srv/kernel kernel:kernel 700
PASS  kernel can write /srv/kernel
PASS  agent CANNOT read /srv/kernel
PASS  /home/agent/wt owned by agent
PASS  agent can write /home/agent/wt
PASS  kernel CANNOT read /home/agent
PASS  agent CANNOT read /mnt/c
PASS  kernel CANNOT read /mnt/c
PASS  agent linger on (systemd --user survives logout)
PASS  agent-env exists, agent:agent 600
== AI CLIs (version-locked, run as agent)
PASS  claude = 2.1.335
PASS  codex = 0.177.0
PASS  agy = 1.5.28
PASS  grok = 1.0.106
PASS  claude binary not writable by agent
PASS  codex binary not writable by agent
PASS  agy binary not writable by agent
PASS  grok binary not writable by agent
PASS  agent env: DISABLE_AUTOUPDATER=1
PASS  agent env: AGY_CLI_DISABLE_AUTO_UPDATE=true
PASS  agent env: GROK_DISABLE_AUTOUPDATER=1
PASS  claude managed settings disable updates
PASS  claude doctor: auto-updates disabled
PASS  codex check_for_update_on_startup=false
PASS  grok [cli] auto_update=false
== Orca runtime
PASS  orca-ide = 1.4.304
PASS  orca serve user service active (agent)
PASS  orca runtime ready + reachable (agent)
PASS  orca serve listens on 127.0.0.1:6790
summary: 45 passed, 0 failed
exit=0
```
