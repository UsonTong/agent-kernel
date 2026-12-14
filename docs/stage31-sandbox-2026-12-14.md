# 阶段 3.1 修复与沙箱实测（2026-12-14，上海时间）

**实际触发了 Claude 429 并自动换家，跨模型审查受阻，尚未达成 verified。**

## 内核改动

- 按 execution 记录 Orca 输出摘要指纹、状态和活动变化。默认无进展阈值为 20 分钟，可通过 `KERNEL_AUTOPILOT_WORKER_STALL_MS` 调节。待人工答复时暂停判定，停止前复核消息、租约和活动，确认停止后才放行重派。
- 模型设置、项目路由均为软偏好，只有 `spec.provider` 固定提供方。初派、自动重试和卡片返工共用候选顺序。明确的认证拒绝允许自动换家，交互式启动阻塞沿用原决策卡流程。
- 追踪最多 8 跳的 `handedOnTo`，校验 run 和父派工身份。状态机在同一事务中核验租约、切换派工并写事件，历史派工仍能匹配原消息，按消息 ID 去重。复用现有事件表，无需迁移。

## 构建和上线

分支 `pilot-aigc-canvas-halo`，`git rev-parse HEAD` 为 `2208b5f284b9ec8b361364954db2ec0e556b64c0`。修复保留在工作区，未提交、合并或推送。

WSL2 ext4 全新目录 `/tmp/agent-kernel-31.3aLIWO8R`，以 kernel 运行 Node.js v22.24.0 和 pnpm 10.34.10。

| 命令 | 退出码 | 关键输出 |
| --- | --- | --- |
| `pnpm install --frozen-lockfile --ignore-scripts` | 0 | Lockfile is up to date, reused 4, downloaded 0, added 4 |
| `pnpm run typecheck` | 0 | tsc --noEmit |
| `pnpm run build` | 0 | tsc |
| `pnpm test` | 0 | tests 121, pass 121, fail 0, cancelled 0, skipped 0, todo 0, duration_ms 8205.437081。原 108，新增 13 |
| `systemctl is-active agent-kernel.service` | 0 | active |
| `node dist/src/cli.js smoke --orca --node-version 22.24.0` | 0 | ok true，8/8 |

两次上线均先确认非终态或持租约任务数为 0，再用 `VACUUM INTO` 备份，均通过 `PRAGMA integrity_check`。首次上线后完成真实换家试验，第二次上线补充对 Orca 相对时间和终端历史输出的防误判。最终 `/srv/kernel/app/src` 和 `tests` 与工作区一致。

- `/srv/kernel/backups/ledger-stage31-20261214-183903.sqlite`（1689 个事件）
- `/srv/kernel/backups/ledger-stage31-20261214-184549.sqlite`（1692 个事件）

冒烟通过项包括 `ledger.integrity`、`ledger.wal`、`ledger.backup_restore`（恢复后完整性和表计数一致）、`http.health`、`mcp.initialize`、`mcp.tools_list`、`orca.capabilities`（1.4.304 ready）、`cli.node.version`（22.24.0）。

## 沙箱证据

常驻模型设置的两个作者角色分别为 Codex 和 Antigravity。为保持全局配置及生产冷却记录不变，使用已部署代码启动独立内核实例，单独注册 `proj-e2e-sandbox`，沿用其实际仓库与契约。独立配置将 frontend 软偏好设为 Claude Opus 5.5，轮询 5 秒、静默阈值 180 秒、审查超时 300 秒。经内核 HTTP API 入队，未指定 `spec.provider`，未预设冷却。账本位于 `/srv/kernel/backups/stage31-sandbox-p3B4uH/ledger.sqlite`。

首笔任务 `e52e07d7-9f37-4224-a9e9-9b9be6881e8a` 的事件如下。

| seq | 事件与证据 |
| --- | --- |
| 2、9 | task.enqueued → task.dispatched，claude / claude-opus-5-5，ctx_676bbc16cf83 |
| 10–13 | escalation 含真实 429，routing.cooldown_set 原因为 rate_limited，execution 失败，任务转 rework_queued |
| 16、19 | routing.provider_switched，from claude，to codex，reason rate_limited，routeSource model_settings。task.dispatched 使用 gpt-6.3-astra，ctx_7b257f196e77 |
| 24、26 | worker_done → task.verification_started，提交 bfef177f07d930519a2e3b7a0a1c9a7b8d55f5d0 |
| 27 | verify.review_dispatched，Antigravity / gemini-4-neon，ctx_dd3989dc65fb。首次配色界面阻塞，获准后已停止该审查派工 |

独立终端 `stage31-agy-color` 仅按一次 Enter 选择默认 terminal 配色，随后出现 Terms of Service & Data Use，数据收集选项默认勾选。未切换、未确认、未接受条款。偏好目录 `/home/agent/.gemini/antigravity-cli/` 的 `settings.json` 和 `jetski_state.pbtxt` 已提前备份至 `/srv/kernel/backups/agy-before-color-20261214-184305/`，复核两个文件与备份逐字节一致。

第二笔任务未入队，无 taskId 和事件。需要账号所有者先处理协议和数据选择。未修改 `/srv/kernel/env`、全局 Codex 配置或 bot 模型配置。

## 收尾

沙箱运行器退出码 1。seq 29–32 记录 `task.verdict_recorded`、执行结束、转入 `needs_decision` 并开卡。干净副本 `node --test tests/app.test.mjs` 退出 0，`new_commit`、`sensitive_paths`、`protected_files`、`source_test_refs`、`clean_commands` 均通过。审查超时，`review.status=unavailable`、`cross_model_review=unverified`。通过 KernelApiService 取消沙箱任务，退出 0，seq 33–35 记录 `decision.superseded`、状态变更和 `task.cancelled`。最终 `cancelled / unverified`，无租约、无打开的决策卡。沙箱 main 仍为 `0ea6a897c4dce4da5a6465b0dfbca2ae36d14b27`，主目录和两份本轮任务工作区 `git status --porcelain` 均为空。

## git diff --stat

```text
 README.md                          |   9 +-
 docs/stage31-sandbox-2026-12-14.md |  71 +++++++++++
 src/autopilot/autopilot.ts         | 178 +++++++++++++++++++++-----
 src/autopilot/config.ts            |   2 +
 src/autopilot/reviewer.ts          |  28 +++--
 src/cli.ts                         |   2 +-
 src/orca/observation.ts            |  64 ++++++++++
 src/reconcile/orca.ts              |  10 +-
 src/reconcile/reconciler.ts        |  22 +++-
 src/state/state-machine.ts         |  48 +++++++
 tests/autopilot.test.ts            | 248 +++++++++++++++++++++++++++++++++++++
 tests/reconcile.test.ts            |  21 ++++
 12 files changed, 653 insertions(+), 50 deletions(-)
```
