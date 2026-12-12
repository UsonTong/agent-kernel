# Orca 接入 WSL（阶段 0.4）

## 结论

- WSL 里已经用官方的 server-only tarball 装好 Orca 1.4.304 无头运行时（`/opt/orca-server/1.4.304`，sha256 已校验）。它以 **agent 用户的 systemd user 服务**运行（`orca serve --supervise --no-pairing`），监听 `127.0.0.1:6790`。
- Windows 端的 Orca CLI **已完成配对**，环境名是 `wsl-kernel`（`orca environment add`），可以用 `--environment wsl-kernel` 或 `--on wsl-kernel` 操作 WSL 主机。整个过程不需要在桌面端点击任何确认。
- 需要主人做的只有两件事：在桌面端确认能看到这台主机（可选），以及决定 WSL 怎么常驻（必须，见第 4 节）。

## 1. 官方方式（出处）

- 服务器版 tarball 的安装方法见 [orca.dev/docs/remote-servers](https://orca.dev/docs/remote-servers)：`https://github.com/stablyai/orca/releases/download/v<ver>/orca-server-linux-x64.tar.gz`，校验文件是 `orca-server-sha256sums.txt`。在 Linux 上命令名叫 `orca-ide`。
- `orca serve service install` 会生成 systemd user unit；要让服务在用户退出登录后继续运行，需要执行 `loginctl enable-linger`。服务模式不会打印配对链接，需要另外用 `orca pair` 生成。
- 桌面端的 "Add WSL distro" 托管模式见 [orca.dev/docs/wsl-hosts](https://orca.dev/docs/wsl-hosts)：由桌面端往发行版里部署 server，以**发行版默认用户**（这里是 sc）身份运行。我们**没有采用**这种方式，原因是 AI CLI 必须以低权限的 agent 用户运行，并且要用 agent 用户的登录态。

## 2. 已执行的步骤（都已写进 `setup/wsl-bootstrap.sh`，可以重复执行）

```bash
# WSL 内，root 执行
tar -xzf orca-server-linux-x64.tar.gz -C /opt/orca-server/1.4.304 --strip-components=1
ln -sfn /opt/orca-server/1.4.304 /opt/orca-server/current
loginctl enable-linger agent
# 以 agent 身份执行
orca-ide serve service install --port 6790 --bind 127.0.0.1 --pairing-address 127.0.0.1 \
  --command /opt/orca-server/current/bin/orca-ide
# drop-in 文件：~/.config/systemd/user/orca-serve.service.d/agent-kernel.conf
#   EnvironmentFile=/etc/environment              （关闭自动更新的环境变量）
#   EnvironmentFile=-%h/.config/agent-env         （主人填写的 CLI 凭证）
```

**为什么用 6790 端口**：Windows 端的 Orca 桌面占用了 `0.0.0.0:6768`（`Orca.exe`），WSL 的 localhost 转发（`wslrelay.exe`）也监听 `127.0.0.1:6768`。两者同时存在时，连到 127.0.0.1:6768 的请求会落到哪一边不确定。

配对（在 Windows 端执行，配对码通过管道直接传递，没有落盘，也没有打印）：

```bash
CODE=$(wsl -d Ubuntu-24.04 -u root -- runuser -l agent -c \
  'orca-ide pair --address 127.0.0.1 --json | jq -r .result.pairingUrl' | grep '^orca://')
orca environment add --name wsl-kernel --pairing-code "$CODE" --json
unset CODE
```

## 3. 证据

`orca environment add` 的输出（节选）：

```json
{"ok": true, "result": {"environment": {"id": "9e78ff98-1c54-4c2f-9675-b51e491c26c6", "name": "wsl-kernel",
  "pairedDeviceId": "9fd99c03-fd3c-4901-92dd-beaae086df7b",
  "endpoints": [{"kind": "websocket", "endpoint": "ws://127.0.0.1:6790"}]}}}
```

`orca host list`：

```
local       this machine (sc)  win32    ->  --host local
orca server wsl-kernel  platform unknown    ->  --environment wsl-kernel
```

`orca environment list`：

```
9e78ff98-1c54-4c2f-9675-b51e491c26c6  wsl-kernel  ws://127.0.0.1:6790
```

`orca status --environment wsl-kernel --json`（节选）：

```json
"runtime": {"state": "ready", "reachable": true, "connectionState": "connected",
            "runtimeId": "71e25266-c723-41d9-ae42-cc39eede1d42", "appVersion": "1.4.304",
            "remoteUpdateSupport": {"installMode": "unsupported-headless-serve", "automatic": false}}
```

`remoteUpdateSupport.automatic=false` 表示 WSL 里的 Orca 不会自己更新，版本保持锁定。

## 4. 需要主人操作 / 确认的事项

1. **（必须）让 WSL 常驻。** 已验证：所有 `wsl.exe` 会话结束大约 60 秒后，发行版会被自动停掉，`orca serve` 也随之退出。systemd 服务和 linger 都**不能**让发行版保持运行。可选方案：
   - **方案 A（推荐）**：在 Windows 里建一个登录时启动的计划任务，后台挂一个 wsl 进程：
     ```powershell
     schtasks /Create /TN "agent-kernel WSL keepalive" /SC ONLOGON /RL LIMITED /F `
       /TR "powershell.exe -NoProfile -WindowStyle Hidden -Command wsl.exe -d Ubuntu-24.04 -u root --cd / --exec sleep infinity"
     schtasks /Run /TN "agent-kernel WSL keepalive"
     ```
     这是 Windows 端的持久化改动，所以我**没有执行**，需要主人确认。
   - 方案 B：在 `%USERPROFILE%\.wslconfig` 的 `[wsl2]` 里调整 `vmIdleTimeout`。这只影响虚拟机空闲多久后关机，发行版本身照样会停，所以单独用不够。
   - 本次验证期间，我用一个临时的后台 `wsl.exe ... sleep` 进程维持发行版运行（会话结束后就失效）。
2. **（可选）在桌面端确认能看到 WSL 主机。** 配对是通过 CLI 写入桌面端运行时的，桌面端应该在 Settings → Remote Orca Servers 里显示 `wsl-kernel`；如果显示 Disconnected，点 **Connect**。不需要点 "Add WSL distro"，那会以 sc 身份再部署一套 server。
3. **（以后）内核在 WSL 内直接调用 Orca 时**，需要让 kernel 用户也能访问这台 server。做法是以 agent 身份执行 `orca-ide pair --address 127.0.0.1` 生成配对码，再以 kernel 身份执行 `orca-ide environment add --name wsl-local ...`。阶段 0 没有做这一步，留给阶段 1.4 的 Orca 适配层。

## 5. 运维命令

```bash
# 以 agent 身份执行（wsl -d Ubuntu-24.04 -u root --cd / -- su - agent）
orca-ide serve service status
systemctl --user restart orca-serve
journalctl --user -u orca-serve -n 50
orca-ide pair devices            # 查看已配对的设备
orca-ide pair revoke <id>        # 吊销某个设备
```

## 6. 将 WSL worker 用量同步到 Windows 的 CC Switch

在 Ubuntu 24.04 的系统级 systemd 中运行 `agent-kernel-session-sync.timer`。timer 每分钟整点触发一次，WSL 恢复运行时可补跑。CC Switch v4.0.52 启动时扫描一次，后台每 10 分钟扫描一次。本机打开用量页时立即扫描，随后按当前设置每 60 秒扫描。两者各自调度，会话在下一轮扫描时入账。

| 应用 | WSL 源目录（相对于 `/home/agent`） | Windows 目标目录（相对于 `C:\Users\SC990785`） | 会话文件 |
| --- | --- | --- | --- |
| Claude Code | `.claude/projects` | `.claude\projects` | 项目目录加 `wsl-kernel-` 前缀，保留 UUID 主会话和 `subagents` 目录中的会话层级 |
| Codex | `.codex/sessions` | `.codex\sessions` | 保留 `YYYY/MM/DD/rollout-*.jsonl` |
| Grok Build | `.grok/sessions` | `.grok\sessions` | 保留 `<百分号编码的工作目录>/<会话 UUID>/updates.jsonl` |
| Antigravity CLI | `.gemini/antigravity-cli/brain` | `.gemini\antigravity-cli\brain` | 保留 `<会话 UUID>/.system_generated/logs/transcript_full.jsonl` |

脚本将新增日志或已有镜像的追加内容写到同目录的临时文件，保留到最后一个换行符。首次发布用原子硬链接避免覆盖 Windows 上的同名文件，因为 WSL 的 DrvFs 不支持带 `RENAME_NOREPLACE` 的改名。更新时会核对当前镜像身份和内容，以及源文件原有前缀，再原子改名。文件大小、校验值和同步时间记录在 `/var/lib/agent-kernel-session-sync/state.json`。Windows 原有文件和被编辑过的镜像由脚本跳过。

Windows 版 Claude Code 和 Codex 的历史列表可见这些会话。Antigravity 用量来自文本导出中已有的计数；只存在于原生会话数据库中的计数不在本同步范围内。会话缺少用量事件时，CC Switch 可以记录扫描游标而没有对应的用量行。

在仓库根目录中，以 WSL root 安装和验证。其他 Windows 账户可在安装前修改本 unit 的 `WINDOWS_HOME`。

```bash
install -d -m 0755 /usr/local/lib/agent-kernel-session-sync
install -m 0644 ops/session-sync/sync.py /usr/local/lib/agent-kernel-session-sync/sync.py
install -m 0644 ops/session-sync/agent-kernel-session-sync.{service,timer} /etc/systemd/system/
systemctl daemon-reload
python3 /usr/local/lib/agent-kernel-session-sync/sync.py --windows-home /mnt/c/Users/SC990785 --dry-run
systemctl start agent-kernel-session-sync.service
systemctl enable --now agent-kernel-session-sync.timer
systemctl list-timers --all agent-kernel-session-sync.timer
journalctl -u agent-kernel-session-sync.service -n 40 --no-pager
```
