# 阶段 0.3：四家 CLI 在 WSL 里登录（由主人本人操作）

这些步骤只能由主人自己做。凭证只存放在 WSL 里的 `agent` 用户名下，不要从 Windows 复制任何凭证文件或 token。
CLI 已经安装好并锁定了版本（见 `setup/versions.lock`），自动更新已关闭。

## 0. 准备（只需做一次）

在 Windows 的 PowerShell 或终端里：

```powershell
# 给日常用户 sc 设一个密码（sc 需要密码才能用 sudo）
wsl -d Ubuntu-24.04 -u root passwd sc

# 以 agent 身份进入 WSL（后面所有步骤都在这个 shell 里做）
wsl -d Ubuntu-24.04 -u root --cd / -- su - agent
```

进去之后提示符应为 `agent@...:~$`，用 `whoami` 确认输出是 `agent`。

## 1. Claude Code（走 API key 中转，不需要 claude.ai 订阅登录）

主人已确认 `43.142.38.41:18327` 中转转发的是官方 API key。凭证写进 `~/.config/agent-env`。这个文件已经建好，属主 agent，权限 600，交互 shell、无头调用和 `orca serve` 服务都会加载它。

文件格式是 systemd 的 EnvironmentFile：每行一个 `KEY=VALUE`，**不加 `export`，也不加引号**。用下面的方法写入，token 不会留在 shell 历史里：

```bash
umask 077
read -rsp 'ANTHROPIC_AUTH_TOKEN: ' T; echo
cat > ~/.config/agent-env <<EOF
ANTHROPIC_BASE_URL=https://43.142.38.41:18327
ANTHROPIC_AUTH_TOKEN=$T
EOF
unset T
chmod 600 ~/.config/agent-env
ls -l ~/.config/agent-env      # 应为 -rw------- agent agent

# 重新进入 login shell 让变量生效，再重启 orca serve，让 Orca 拉起的 claude worker 也能拿到这两个变量
exit
```

回到 Windows 端，再执行一次 `wsl -d Ubuntu-24.04 -u root --cd / -- su - agent`，然后：

```bash
systemctl --user restart orca-serve
cd ~/wt && claude -p "Reply with exactly: OK"
```

**验证**：输出 `OK`。

如果报 TLS 或证书错误（中转用的是 IP 加 https），先看 Windows 端是怎么信任这张证书的。不要直接关掉证书校验；需要时把 CA 证书放进 `/usr/local/share/ca-certificates/` 并执行 `sudo update-ca-certificates`（这一步要在 sc 用户下用 sudo），或者在 agent-env 里加一行 `NODE_EXTRA_CA_CERTS=/path/ca.pem`。

> 失败分类器的备注：这里 Claude 用的是 API key，限流时返回 HTTP 429 / `rate_limit_error`，不会出现订阅那种 "usage limit reached"。详见 [历史试点记录](../docs/archive/notes-for-kernel.md)。

## 2. Codex（ChatGPT 账号，设备码登录）

```bash
codex login --device-auth      # 打印网址和一次性代码，在任意浏览器里完成登录
codex login status             # 应显示已登录
cd ~/wt && codex exec --skip-git-repo-check "Reply with exactly: OK"
```

**验证**：最后一行输出 `OK`。

## 3. Antigravity（agy）

```bash
agy login --no-browser         # 打印登录网址；在浏览器里登录后，把授权码粘贴回来
agy login --status; echo rc=$? # rc=0 表示已登录
cd ~/wt && agy -p "Reply with exactly: OK"
```

**验证**：输出 `OK`。

**已知风险**：官方文档写明，agy 在 Linux 上通过 D-Bus 的 secret-service（GNOME Keyring 或 KWallet）保存会话 token。这个 WSL 里没有装 keyring。如果登录或调用时报 `secret keyring is locked` 或 D-Bus 相关错误，把报错原文发给 UT，由 UT 决定是装 `gnome-keyring` 并配置一个无头可解锁的 keyring，还是采用其他方案。不要自己去复制 Windows 端的凭证。

## 4. Grok

Windows 端的 grok 用的是 API key。下面两种方式选一种：

**A. API key**（和 Windows 端一致）：在 `~/.config/agent-env` 里追加一行 `XAI_API_KEY=...`，用法和上面 Claude 的 `read -rs` 一样，**用 `>>` 追加，不要覆盖已有内容**：

```bash
umask 077
read -rsp 'XAI_API_KEY: ' K; echo
printf 'XAI_API_KEY=%s\n' "$K" >> ~/.config/agent-env; unset K
exit   # 重新进入 login shell，并执行 systemctl --user restart orca-serve
```

**B. 账号登录**：执行 `grok login --device-auth`。

然后：

```bash
cd ~/wt && grok -p "Reply with exactly: OK"
```

**验证**：输出 `OK`。

## 5. 一次性核对（在 Windows 端执行）

```powershell
cd C:\Users\SC990785\projects\agent-kernel     # 或本分支所在的 worktree
wsl -d Ubuntu-24.04 -u root -- bash setup/wsl-check.sh --orca --login
```

`--login` 会以 agent 身份对四家 CLI 各跑一次无头 "reply OK"，全部通过时退出码为 0。

## 6. 登录完成后重跑关键验证（0.5）

```bash
# Windows 端的 Git Bash 里
bash setup/spike-worker-start.sh                 # 默认使用 codex
AGENT=claude bash setup/spike-worker-start.sh    # 也可以换成 claude
```

最后一行打印 `SPIKE PASS` 即为通过。原始输出保存在 `docs/spike-raw/rerun-*`。
