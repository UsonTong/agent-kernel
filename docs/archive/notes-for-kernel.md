# 阶段 0 留给内核实现的备注

## 失败分类器（任务 1.5）
- **Claude 走的是 API key**（主人在 2026-12-11 确认：`43.142.38.41:18327` 中转转发的是官方 API key）。限流时返回 **HTTP 429 / `rate_limit_error`**（API 错误类型），**不会**出现订阅那种 "usage limit reached / resets at …" 文案。因此 Claude 这一家要按"限流"处理（可以退避重试），不能按"额度耗尽"处理。`usage-limit.ts` 里针对订阅文案的匹配规则对 Claude 不适用，需要补充 429 和 `rate_limit_error` 的匹配。
- Grok 在 Windows 端用的也是 API key（`XAI_API_KEY`），WSL 端采用哪种方式由主人登录时决定。
- worker 卡在登录界面时：`worker-start` 会返回 `blockedReason:"agent-interactive-prompt"`，Run 会收到一条 `escalation`，其 `payload.stopReason:"start-blocked"`。这种情况归为"认证失效"，应当直接熔断，不要重试（见 `docs/spike-worker-start.md`）。

## Orca 适配层（任务 1.4）
- 在 Orca 会话之外调用时，`worker-start` 必须带 `--from <handle>`。内核要用 `orca terminal create` 创建一个自己的 mailbox 终端作为身份；`check` 用 `--terminal <handle> --run <run>` 指定，它不接受 `--from`。
- 观察端使用 `check --peek --wait`，返回的消息要按 `payload.dispatchId` 过滤，因为 peek 不会把消息标为已读，旧的未读消息会让 `--wait` 立即返回。
- WSL 的 orca serve 监听 `127.0.0.1:6790`，Windows 端通过 `--environment wsl-kernel` 访问它。如果内核在 WSL 内由 kernel 用户直接调用，需要给 kernel 用户单独配对，见 `docs/orca-pairing.md` §4.3。
- WSL 里的 Orca 报告 `agent-cli-update.v1` 能力。四家 CLI 的二进制归 root 所有，agent 用户和 Orca 都改写不了，所以版本锁不会被它破坏。
- 在 Git Bash 里调用时要设置 `MSYS_NO_PATHCONV=1`。

## 运行环境
- 如果没有任何 `wsl.exe` 会话，WSL 发行版大约 60 秒后就会被停掉，systemd 服务和 linger 都拦不住。内核和 orca serve 要常驻，就必须有一个 Windows 端的保活进程（见 `docs/orca-pairing.md` §4.1）。对账循环里的"醒来恢复"（任务 1.9）也要把发行版被停这种情况考虑进去。
- `/mnt/c` 的挂载参数是 `uid=1000,umask=077`，只有 sc 用户能访问。kernel 和 agent 用户看不到 Windows 盘，也就读不到 Windows 端的凭证文件。
