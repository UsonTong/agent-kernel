# 自动派活闭环：实现与真实端到端记录（2026-12-12）

分支 `pilot-aigc-canvas-halo`，只在本地提交，未推送、未合并。halo-sfc、aigc-canvas-studio 未开自动派活，没有向它们派任务，也没有改动它们。

## 提交

| 提交 | 内容 |
| --- | --- |
| f207692 | 自动派活闭环：派活循环、spec 约定、路由、开工作区与启动、回收、验收关、返工与升级、结案事件、开关 |
| 25d5553 | 启动停在交互界面的 worker 记录并停掉、释放；没有可用审查员的未验证直接开卡，不占返工轮次 |
| 3c10aba | 文档：重启前先 pause queued 任务 |
| bbef6dd | `provider-cooldown clear`（带审计、仅本机运维）；审查员按候选顺序换家 |
| 6394148 | 审查员「接受启动后 start-blocked」按启动受阻处理；尝试结束时提问卡改 superseded；worker 提问未答又报失败直接开卡 |
| 3bc27eb | 只重跑审查：卡选项为 重跑审查 / 再派一轮返工 / 结案为失败，needs_decision→verifying 换新租约，不计返工 |
| d7211e8 | 每个审查员候选用独立的启动幂等键，测试替身按适配层规则校验 |

`git diff --stat 473244c HEAD`：18 个文件，+2218/−29。主要是 `src/autopilot/{autopilot,brief,config,reviewer,spec}.ts`、`src/routing/router.ts`、`src/state/state-machine.ts`、`src/routing/budget.ts`、`src/orca/adapter.ts`、`src/scheduler/scheduler.ts`、`src/cli.ts`、`src/api/{server,service}.ts`、`tests/autopilot.test.ts`、`README.md`。

## WSL2 ext4 门禁（最终构建 `/srv/kernel/autopilot-build-20261212135406`）

`pnpm install --ignore-scripts --frozen-lockfile` 0；`pnpm run typecheck` 0；`pnpm run build` 0；`pnpm test` 0，共 91 项、91 通过（新增 `tests/autopilot.test.ts` 19 项）。

## 部署与服务

每次部署前备份 `/srv/kernel/app` 和账本（`/srv/kernel/backups/`，完整性检查 ok）。`/srv/kernel/env` 增加 `KERNEL_AUTOPILOT_PROJECTS=proj-e2e-sandbox`、`KERNEL_AUTOPILOT_FALLBACK_PROVIDERS=codex,claude,grok,antigravity`、`KERNEL_AUTOPILOT_REVIEWERS=claude,grok,codex,antigravity`。经 API 为 proj-e2e-sandbox 登记契约（`node --test tests/app.test.mjs`，受保护 `tests`、`.claude`、`.vscode`、`.mcp.json`）。服务 active；`smoke --orca` 7/7 通过，退出 0（Orca 1.4.304 ready）。

原仓库交付部署将 WSL Codex CLI 从 0.177.0 对齐到 Windows 的 0.177.3。仅更新 Codex，沿用固定版本安装命令 `npm install -g --no-fund --no-audit --prefix /opt/ai-cli/codex @openai/codex@0.177.3`，版本记在 `setup/versions.lock`。继续使用现有登录和关闭自动更新的配置。

codex 冷却按主人指示解除：先以 agent 用户 `codex exec` 最小调用回复 OK（会话 01a268b3-b820-7281-8d7e-3f31e8497f4a），再用 `provider-cooldown clear` 写入 `routing.cooldown_cleared`（账本 seq 411）。

## 真实端到端（只用 POST /api/tasks 入队）

### 第一轮（provider 受阻，按规则处理，两张熔断卡经同意答成结案为失败）
- `e2e-auto-ok-20261212`：派给 codex → Orca 回报 codex 额度用尽（重置 2026-12-15T05:55Z）→ 冷却 codex 并换家 claude → claude 停在首次引导 → 熔断、开卡 → 答「结案为失败」→ failed。
- `e2e-auto-blocked-20261212`：改环境后重启时被立即派给 grok（我先重启后 pause 的失误）→ grok 停在目录信任 → 熔断、开卡 → 答「结案为失败」→ failed。

### 第二轮
- `e2e-auto-ok-r2-20261212`（seq 416–475）：enqueued → claimed(tok1) → dispatched codex `ctx_5b4f8fc91040`，分支 `ak-e2e-auto-ok-r2-20261212-1` → worker_done → verifying，提交 `d775d85c18c1b4549217dc32806c0f905538fa0e`（基线 0ea6a89）→ claude 审查停在 Bypass Permissions 确认 → 未验证、开卡（当时没换到 grok 是缺陷）→ 重跑审查（tok3）claude 仍停 → 修复幂等键后再次重跑审查（tok5）→ grok `ctx_5eab8dfef056` APPROVE → verified → done（tok6），`task.completed` 含分支、提交、`merged:false`，返工 0。
- `e2e-auto-blocked-r2-20261212`：codex 拒改受保护测试，先 escalation 后 worker_done failed；当时按模型失败返工 1 轮并留下旧提问卡（已修复）。已 pause；旧提问卡答「按受保护规则无法完成」（记为 skipped，worker 已不在）。paused 只能转 cancelled 且没有 API，**仍是 paused**。

### 第三轮（干净闭环，无人工派活）
- `e2e-auto-ok-r3-20261212`（seq 476–491）：enqueued 05:55:47 → claimed(tok1) → dispatched codex `ctx_532f742b9a00`，分支 `ak-e2e-auto-ok-r3-20261212-1` → 05:56:29 worker_done（COMMIT=09904aefaba13b0b428a5af6dcfe539f3f58d085）→ verifying → grok 审查 `ctx_819abde97b6d` → 05:59:00 verdict verified（new_commit / sensitive_paths / protected_files / source_test_refs / clean_commands / cross_model_review 全部 passed）→ done（tok2），`task.completed` 含分支、提交、审查员 grok、`merged:false`。
- `e2e-auto-blocked-r3-20261212`（seq 479、492–506）：claimed(tok1) → dispatched codex `ctx_8b4aa1367363`，分支 `ak-e2e-auto-blocked-r3-20261212-1` → escalation「Blocked: protected test assertion」→ 开 worker_escalation 卡 → worker_done failed → 旧提问卡 superseded → needs_decision（tok2），开 verification_failed 卡，**未自动返工** → 按指示经 answer_decision 答「结案为失败」→ failed。

所有 worker 已释放；默认分支 `main` 仍为 0ea6a89，两条任务分支各只在 `src/app.mjs` 加 4 行，未合并。

## 未做与风险
- claude 作为审查员在 `skipDangerousModePermissionPrompt=true` 之后尚未经真实任务验证（第三轮时 claude 仍在冷却，审查由 grok 完成）。
- `e2e-auto-blocked-r2-20261212` 停在 paused，需要加取消/结案入口才能收掉。
- 内核用户无法实时查额度（CLI 凭证在 agent 用户），额度靠冷却和可选预算；antigravity 额度预计明早 09:07 恢复。
- 内核只 peek 不消费 Orca 消息，Run 邮箱未读消息会持续增长；审查 worker 不计入每家并发上限。
- `startOutcomeUnknown` 时可能留下未登记的 worker，依赖租约到期和对账清理。
