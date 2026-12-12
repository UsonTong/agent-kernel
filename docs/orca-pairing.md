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

### Orca 工位的 Windows 盘隔离

agent 用户服务加载 `~agent/.config/systemd/user/orca-serve.service.d/agent-kernel-windows-isolation.conf`。

```ini
[Service]
TemporaryFileSystem=/mnt/c:ro,nosuid,nodev,noexec
```

服务和在该命名空间内启动的终端守护进程看到空的只读 `/mnt/c`，WSL 主命名空间仍使用原来的 DrvFs 挂载。当前 Windows 主机没有配置 Claude Code 的 Windows 托管策略。Claude 查询这些路径时得到文件不存在的结果，可以继续加载 Linux 托管配置；此前受保护的 DrvFs 路径返回 `EACCES`，会打开 `SettingsError` 确认界面。内核通过自己的 `/var/lib/agent-kernel/origins` 元数据挂载交付 Git 分支。

Orca 服务通过 `systemd-run --user --scope` 启动 `orca-agents` 终端守护进程。新进程进入独立 scope 并继承服务的挂载命名空间，后续工位继承同一挂载。由于旧守护进程可跨服务重启继续运行，首次应用隔离时还要确认现有工位已经退出或获得停机批准，再停止 Orca 服务和旧终端 scope，启动服务以创建新守护进程。用 `nsenter -t <实际工位进程 PID> -m -- stat -f -c %T /mnt/c` 核对实际挂载为 `tmpfs`，再以 agent 身份运行 `ls -A /mnt/c` 确认为空。回退时也按相同顺序重建守护进程。

在现有部署应用配置时，先用内核 API 暂停 sandbox 中等待派活的任务，再以 agent 用户执行 `systemctl --user daemon-reload` 和 `systemctl --user restart orca-serve.service`。回退时将上述独立的 drop-in 文件移出 `orca-serve.service.d`，按同一顺序重载和重启。原有 `agent-kernel.conf` 独立管理凭据和环境，重载后可分别验证 Codex、Claude、Grok 和 `smoke --orca`。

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
