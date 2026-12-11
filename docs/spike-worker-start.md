# 关键验证 0.5：在 Orca 会话之外用 `worker-start` 派活

日期：2026-12-11。Orca CLI 和 server 版本都是 1.4.304。原始输出见 `docs/spike-raw/`。

## 结论

| 链路 | 拿到 dispatch id | `check --wait --peek` 收到 worker_done | `worker-read` 读到结果 | 结论 |
|---|---|---|---|---|
| **Windows 本机**（普通 shell，无 ORCA_*） | ✅ `ctx_f17b8d560348` | ✅ 8.4 秒后收到 | ✅ transcript 来源 | **通过** |
| **WSL 主机**，`--on wsl-kernel`（Run 在 Windows，worker 在 WSL） | ✅ `ctx_a7aa68c9d029` | ⛔ 未测：worker 停在 codex 登录界面 | ❌ `worker_identity_changed` | **未验证（受阻：agent 用户尚未登录）** |
| **WSL 主机**，`--environment wsl-kernel`（Run 和 worker 都在 WSL） | ✅ `ctx_ea18c42bc540` | ⛔ 同上 | ❌ 同上 | **未验证（同上）** |

**闸门判断**：派活、完工通知、读取结果这三项在 Orca 会话外都能跑通（Windows 本机验证）。所以 0.5 **在 Windows 本机通过**，暂不需要启用"内核直接调 CLI"的后备方案。WSL 主机这条链路要等主人完成 agent 用户的登录（`setup/login-guide.md`）后再跑 `bash setup/spike-worker-start.sh` 复核。`worker-read` 在 WSL 上报 `worker_identity_changed`，这一点需要在复核时重点看（见下文"待复核"）。

## 关键发现（给阶段 1.4 Orca 适配层）

1. **会话外调用 `worker-start` 必须带 `--from <handle>`。** 不带时报错：
   `no_active_sender_terminal: Could not determine the calling terminal ... Pass --from with your own terminal's handle`。
   可行做法：内核先用 `orca terminal create --worktree <sel> --title kernel-mailbox --json` 开一个自己的 **mailbox 终端**，把它的 handle 当作协调者身份，传给 `--from`、`check --terminal`。Run 会自动创建并绑定到这个 handle（`runCreated: true`）。
2. **`check` 不接受 `--from`**，要用 `--terminal <mailbox handle> --run <run_id>`。
3. **`--peek` 不标记已读**，所以 `--peek --wait` 遇到旧的未读 worker_done 会**立即返回**（WSL 那次就是这样，返回的是 Windows 那次的 worker_done）。观察脚本必须**按 `payload.dispatchId` 过滤**，没有匹配就继续等。
4. worker 卡在需要人操作的界面（例如未登录）时，`worker-start` 仍然返回 `ok:true`，但带 `state:"starting"`、`blockedReason:"agent-interactive-prompt"` 和当前屏幕内容；Run 的收件箱里还会收到一条 `type:"escalation"`、`payload.stopReason:"start-blocked"` 的消息。到了 `readyBy` 时间还没就绪，Orca 会判定启动失败。**这正好对应失败分类里的"认证失效"**：内核应该直接熔断并通知主人，而不是重试。
5. Windows 本机的 worker 是 `mode:"structured"`，有 transcript；WSL 上的 worker 是 `mode:"terminal"`，没有 transcript。这可能和 `worker-read` 报 `worker_identity_changed` 有关。
6. 在 Git Bash 里把 Linux 路径传给 `orca`，必须设置 `MSYS_NO_PATHCONV=1`，否则 `/home/agent/...` 会被改写成 `C:/Program Files/Git/home/...`（报错 `Project path must be an absolute path`）。

## 复现命令（Windows 本机，已通过）

普通 shell：先去掉当前环境里所有 `ORCA_*` 变量（含 `ORCA_TERMINAL_HANDLE`），再执行下面的命令。

```bash
UNSET=$(env | grep -oE '^ORCA_[A-Z_]+' | sed 's/^/-u /' | tr '\n' ' ')
# 1) mailbox 终端
env $UNSET orca terminal create --worktree id:f0d5a85f-...::C:/Users/SC990785/projects/agent-kernel --title spike-kernel-mailbox --json
# 2) 派活
env $UNSET orca orchestration worker-start --json --from term_696cf02c-... \
  --spec "Spike test: create a file named hello.txt containing the single line: hello. Do nothing else. Then report worker_done." \
  --task-title "spike: hello.txt (windows local)" --repo id:f0d5a85f-... --worktree new-top-level --name spike-hello-win --agent codex --setup skip
# 3) 只观察、不消费
env $UNSET orca orchestration check --json --terminal term_696cf02c-... --run run_bc94637a0c86 --wait --peek --types worker_done --timeout-ms 600000
# 4) 读结果
env $UNSET orca orchestration worker-read --json --dispatch ctx_f17b8d560348 --limit 50
# 5) 清理
env $UNSET orca orchestration worker-release --json --dispatch ctx_f17b8d560348
env $UNSET orca worktree rm --json --worktree id:f0d5a85f-...::C:/Users/SC990785/orca/workspaces/agent-kernel/spike-hello-win --force --delete-branch
env $UNSET orca terminal close --terminal term_696cf02c-... --json
```

## 原始 JSON：Windows 本机（通过）

`win-01-worker-start.json`

```json
{"ok":true,"result":{"dispatchId":"ctx_f17b8d560348","taskId":"task_4d26c66d825c","runId":"run_bc94637a0c86","runCreated":true,"state":"ready","agent":"codex","mode":"structured","terminal":"structworker_4dbd1846-2a62-4ef3-b5f7-6bd0f2d82af9","workspace":"f0d5a85f-669e-4869-8326-f899f7f4b2ce::C:/Users/SC990785/orca/workspaces/agent-kernel/spike-hello-win","keptOpen":true,"next":"Orca wakes you when workers report; end your turn when you're done."}}
```

`win-02-check-wait.json`（`--wait --peek --types worker_done`，耗时 8.45 秒）

```json
{"ok":true,"result":{"messages":[{"id":"msg_fb6e5daad2ad","type":"worker_done","from":"structworker_4dbd1846-2a62-4ef3-b5f7-6bd0f2d82af9","subject":"Created hello.txt","body":"I created hello.txt in the workspace. I verified that its single line reads hello. The task is complete.","followUp":"To give this worker more work: orca orchestration send --to dispatch:ctx_f17b8d560348 --subject '...' --body '...'","payload":{"taskId":"task_4d26c66d825c","dispatchId":"ctx_f17b8d560348","outcome":"succeeded","filesModified":["hello.txt"]}}]}}
```

`win-03-worker-read.json`（节选，全文约 10 KB）

```json
{"ok":true,"result":{"dispatchId":"ctx_f17b8d560348","source":"transcript","sourceIdentity":"osDs7Ep3CA-jJWNvogoQlMbIo6sNo3x_","provider":"codex","transcript":{"messages":[{"role":"user","blocks":[{"type":"text","text":"You are working inside Orca, a multi-agent IDE. You are a dispatched worker. ..."}]},{"role":"assistant","blocks":[{"type":"text","text":"I’ll create `hello.txt`, verify its contents, and report completion using the Orca orchestration skill."}]}, "..."]}, "nextCursor":"owr1_eyJ2Ijox..."}}
```

`win-04-worker-show.json`

```json
{"ok":true,"result":{"dispatchId":"ctx_f17b8d560348","taskId":"task_4d26c66d825c","runId":"run_bc94637a0c86","state":"succeeded","stage":"settled","liveness":"live","activity":"idle","terminalState":"retained","workspace":"f0d5a85f-669e-4869-8326-f899f7f4b2ce::C:/Users/SC990785/orca/workspaces/agent-kernel/spike-hello-win","waitingOnHuman":"unknown"}}
```

文件内容核对：`cat .../spike-hello-win/hello.txt` 输出 `hello`。

清理：`win-05-worker-release.json` 为 `{"state":"released","processAction":"closed_agent_terminal","archive":"transcript [captured]"}`；`win-06-worktree-rm.json` 为 `{"removed":true,"branchDeleted":true}`；mailbox 终端已关闭。

## 原始 JSON：WSL 主机（受阻）

`wsl-01-worker-start.json`（`--on wsl-kernel`）

```json
{"ok":true,"result":{"dispatchId":"ctx_a7aa68c9d029","taskId":"task_d75ad803fbf3","runId":"run_bc94637a0c86","state":"starting","agent":"codex","mode":"terminal","terminal":"term_3495f512-66d1-455a-9c64-c048d3e5a15f","workspace":"36937a48-7278-4104-8c26-2c9e6230a4e8::/home/agent/orca/workspaces/spike-repo/spike-hello-wsl","keptOpen":true,"readyBy":"2026-12-11T04:43:12.409Z","blockedReason":"agent-interactive-prompt","screen":"  Welcome to Codex, OpenAI's command-line coding agent\n  Choose how you want to use Codex.\n> 1. Sign in with ChatGPT\n ..."}}
warning: agent_not_ready: worker ctx_a7aa68c9d029 is live; its agent isn't ready yet. Don't start this task again.
```

`wsl-02b-check-peek.json`（节选：Run 收到的 escalation）

```json
{"id":"msg_rest_987e950f2d184b912f9cab0d","type":"escalation","from":"term_3495f512-66d1-455a-9c64-c048d3e5a15f","subject":"Worker needs a person before it can start","priority":"high","payload":{"taskId":"task_d75ad803fbf3","dispatchId":"ctx_a7aa68c9d029","handle":"term_3495f512-66d1-455a-9c64-c048d3e5a15f","stopReason":"start-blocked"}}
```

`wsl-04-worker-read.json` / `wsl-04b-worker-read-env.json`（`--source auto|terminal|transcript` 都一样）

```json
{"ok":false,"error":{"code":"worker_identity_changed","message":"Worker Dispatch ctx_a7aa68c9d029 no longer resolves to its exact process.","data":{"server":"wsl-kernel"}}}
```

同一时刻 `orca terminal read --environment wsl-kernel --terminal term_3495...` 能正常读到登录界面（`wsl-05-terminal-read.json`）；在 WSL 里执行 `ps` 也能看到 codex 进程，以 agent 用户运行，启动时间 12:33:12，期间没有重启过。

变体 B（`--environment wsl-kernel`，Run 也在 WSL 上）：`wslB-01-worker-start.json` 拿到 `ctx_ea18c42bc540` / `run_c459f084c559`，结果和上面相同（escalation 和 `worker_identity_changed`）。

清理：两个 WSL dispatch 都已经 `worker-stop` → `worker-release`，`worktree rm` 的结果是 `removed:true, branchDeleted:true`，mailbox 终端已关闭。`orca worktree list --environment wsl-kernel` 只剩 `/home/agent/wt/spike-repo` 本身。`spike-repo` 仍然注册着，留给复核用。

`docs/spike-raw/wsl-script-precheck/` 是 `setup/spike-worker-start.sh` 的预跑记录：脚本流程能走通，因为未登录，按预期以 `SPIKE FAIL: no worker_done` 结束，清理正常。

## 待复核（主人登录后）

```bash
bash setup/spike-worker-start.sh            # Git Bash，默认 codex
```

- 如果 worker_done 收到了，但 `worker-read` 仍然报 `worker_identity_changed`，说明这是 Orca 在远程 terminal 模式下读取 worker 输出的问题。退路有两个：改用 `orca terminal read --environment ... --terminal <handle>` 读取输出；或者以 worker_done 的 body 加 git 提交作为结果依据（本来方案里就是"以 git 提交和测试结果为准"）。
