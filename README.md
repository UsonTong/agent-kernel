# agent-kernel

Windows 原生无头多 Agent 编排内核 V2。内核用 SQLite 记账，由 Orca 执行任务。

## 文档导航

- [AGENTS.md](AGENTS.md) 接手地图、源码入口与提交前验货
- [ARCHITECTURE.md](docs/ARCHITECTURE.md) Windows V2 现行架构
- [DECISIONS.md](docs/DECISIONS.md) 核心决策及回滚方式
- [RUNBOOK.md](docs/RUNBOOK.md) 排障、备份与基线对账

下文章节保留接口说明和兼容实现细节。涉及 WSL 试点的部署示例供历史回溯，现行操作见运维急救卡。

## 无头规划与项目档案

为启用的项目准备 `KERNEL_PROJECT_DOCS_DIR/<projectId>/{PROFILE,STATE,DECISIONS}.md`。默认根目录为 `/srv/kernel/projects`，仅服务账号可写。分别写明项目定位、红线与验收基线，当前进度与阻塞，以及按时间追加的决策。缺档时规划失败，避免在缺少约束时派活。HTTP 和 MCP 仅提供读取接口。

| HTTP | MCP | 参数 |
| --- | --- | --- |
| GET /api/projects/:id/memory | get_project_memory | projectId |
| POST /api/requests | submit_request | projectId、prompt，可选 mode（auto 或 grill）、maxRounds（默认 5） |
| GET /api/requests | list_requests | 可按 projectId、status 过滤，limit 默认 100 |
| GET /api/requests/:id | get_request | requestId |
| POST /api/requests/:id/cancel | cancel_request | requestId，仅限未结案请求 |

`kernel_status.planRequests` 按状态计数。`poll_events` 中的 `request.*` 使用请求 ID 作为 entityId。Autopilot 从启用项目中按项目串行派发短命只读工位。优先读取项目覆写的 planner，再读 roles.planner、frontend 和后备提供方。仅允许 codex、claude、antigravity。无健康候选时等待冷却结束。

grill 首轮必须澄清。用 `list_decisions` 查询 `plan_clarification`，向 `answer_decision` 提交 decisionId 和 answer。可填“推荐”、从 1 开始的选项序号、完整选项或自由答复。答案写入 DECISIONS 后自动进入下一轮。只读答复直接 answered，变更计划原子入队并返回 planned 与 enqueuedTaskIds。规划及已验证分支交付自动追加 STATE。已入队任务沿用现有任务接口管理。

## 在线调整项目并发

向 `PATCH /api/projects/:id` 提交 `{"maxConcurrency":6}`，也可同时提交 `autopilotEnabled` 更新项目的持久开关。已有的 `POST /api/projects/:id/concurrency` 和 MCP `set_project_concurrency` 仍可用。CLI 通过同一服务调整，使用 MCP 客户端配置。

```sh
AGENT_KERNEL_CLIENT_CONFIG=/srv/kernel/client.json node dist/src/cli.js set-project-concurrency --project aigc-canvas-studio --max-concurrency 1
```

项目上限可设为 1 至 8 的整数。更新会写入 `project.concurrency_updated` 并唤醒调度器，保留既有租约和验收基线。调低上限后，调度器等待在途任务释放名额。实际派发仍受全局、provider 和待审积压限制。

## 动态拆单

向 `POST /api/tasks/:id/spawn-subtasks` 提交下列结构，或调用 MCP `spawn_subtasks` 并额外传入 `taskId`。

```json
{
  "tasks": [
    {"title": "整理访谈记录", "ownedPaths": ["reports/interviews.md"]},
    {"title": "整理浏览器资料", "ownedPaths": ["reports/sources.md"], "resourceLock": "browser:jimeng"}
  ],
  "joinTask": {"title": "汇总两份报告"}
}
```

拥有有效租约的运行中根任务可在同项目原子提交一批 1 至 8 个子任务。可选的 `joinTask` 等待全部子任务成功。返回 `taskIds`、`joinTaskId`、`edges` 和父任务谱系。子任务与汇总任务的 `fanoutDepth` 都为 1，再拆单返回 HTTP 400。根任务已有拆单批次时返回 HTTP 409。

`ownedPaths` 接受相对路径，同项目的相同路径或父子目录会互斥。`resourceLock` 使用 `namespace:name`，同名资源跨项目互斥。通过父任务的取消接口可一并取消尚未结案的子任务与汇总任务。

## 自动派活（autopilot）

常驻服务（`serve`）除 API 和对账循环外还启动自动派活循环：定时（默认 20 秒）跑一轮，`enqueue_task` / `POST /api/tasks` 入队和 `answer_decision` 答卡时立即再跑一轮。全程不需要手动命令，也绝不合并到默认分支。

每次唤醒都会续租并尝试领单。已有的 Orca 回收及收信仍可在后台运行：

1. **续租**：给本循环持有的 claimed / running / verifying 任务续租（租约默认 15 分钟，剩一半时续）。
2. **重启续跑**：上次进程中断在 verifying 的任务，按记录的分支和同一个 fencing token 重新验收；claimed 但没记下 dispatch 的任务退回 rework_queued。租约已过期的任务被回收并换新 token，旧 worker 由本循环停止、释放，执行记录记为 `reconciled_lost`。
3. **回收**：用内核 mailbox 终端 `orchestration check --peek` 读本 Run 的 worker 消息，按消息 ID 去重（`autopilot.message_received`），只处理当前 token 的执行：
   - `worker_done`（succeeded）→ 代码任务进入 verifying 并跑验收。采用 `v0_direct` 的 scratch 任务记入用量后直接完成，保留输出目录；
   - `question`（worker 的 `orchestration ask`），以及分类不出失败类型的 `escalation` → 开决策卡（`worker_question` / `worker_escalation`），任务保持 running 和租约；
   - `escalation` 或 `worker_done --outcome failed` → 按 `routing/failures.ts` 分类处理（见下）。
4. **答卡**：答过的 worker 提问卡用 `orchestration reply --id <原消息>` 把答复发回同一个 worker；答过的升级卡按答复转 rework_queued（新 worker 从上次任务分支继续，答复作为指导写进说明）或 failed（答复含「失败/放弃/fail」或选第二项）。
5. **派活**：新项目从 `policy.json` 的 `defaultProjectConcurrency` 继承上限，可在线调整。并行领单同时受 `KERNEL_AUTOPILOT_MAX_GLOBAL_CODING`（默认 32）、`KERNEL_AUTOPILOT_MAX_PER_PROVIDER`（默认 10，可设 1 至 64）和 `KERNEL_AUTOPILOT_MAX_PENDING_REVIEW`（默认 32）约束。验收和审查继续占用所在项目的名额。

### 任务 spec 字段约定

`enqueue_task` 的 `spec` 是 JSON 对象，autopilot 读取以下字段，其余字段原样存账本：

| 字段 | 说明 |
| --- | --- |
| `kind` | `backend`（默认）、`frontend`、`test`、`research`。旧字段 `category` 也认。`read_only_probe` 永远不会被自动派活。 |
| `goal` | 目标，一段文字。缺省用 `description`，再缺省用任务 title。 |
| `acceptance` | 验收标准，字符串或字符串数组。项目契约的验收命令总会附上。 |
| `constraints` | 约束，字符串或字符串数组。 |
| `provider` / `model` / `effort` | 可选覆写，优先于项目路由。值只允许 `[A-Za-z0-9][\w.:/@+-]*`（≤100 字符）。 |
| `verifyProfile` | 可选验收档位：`standard`（默认，全量确定性门禁 + 二审）或 `fast`（全量 5 项确定性门禁通过后免二审，非法值严格回退 `standard`）。支持在 `POST /api/tasks`、`enqueue_task` 顶层或 `spec.verifyProfile` 传入。 |

任务的 `maxRework`（入队参数，默认 2）是返工上限。

worker 收到的说明由 title、spec 和项目契约拼成，包含目标、验收标准、约束、验收命令、受保护路径（契约 `protectedPaths` 加 `.claude/`、`.vscode/`、`.mcp.json`）和允许的已知失败。worker 只在任务分支上提交，不切分支、不合并、不 rebase、不推送，完成后用 `worker_done --outcome succeeded` 并在正文带上 `COMMIT=<完整提交号>`。需要决定时用 `orchestration ask`。没有登记验收命令（`contract.commands`）的项目不派活，账本记 `autopilot.dispatch_blocked`（`project_contract_missing`）。

基线中的测试、共享夹具、辅助文件和验证配置按指纹保护，不能修改、删除或改名。受保护的测试目录允许新增测试文件，也允许它们和生产代码一起提交。内核只认验收命令在干净副本上生成的、能够对应到新增文件的通过记录。未被发现、跳过或缺少通过记录的新增测试不能通过验收。

可将服务环境变量 `KERNEL_VERIFY_PRISMA_CACHE` 设为受信任的只读 Prisma 缓存目录的绝对真实路径（目录下包含 `master/<引擎版本>/<平台>/`）。每次干净验收前，内核将其中的常规目录和文件复制到独立的 `$HOME/.cache/prisma`，保留执行位并允许属主写入副本。验收命令不继承该变量，副本随临时目录清理。路径无效、包含符号链接或特殊文件时终止本次验收。未设置或值为空时不创建缓存。

`KERNEL_VERIFY_PNPM_STORE` 和 `KERNEL_VERIFY_NPM_CACHE` 可分别指向服务账号独占的可写目录（绝对真实路径，权限 `0700`）。前者仅用于直接执行的 `pnpm install --frozen-lockfile --ignore-scripts`，校验包完整性、禁用 pnpmfile 钩子并使用独立副本。后者仅用于直接执行的 `npm ci --ignore-scripts`，支持在 `ci` 前指定 `--prefix <目录>` 和在其后添加 `--offline`。配置缓存后对应安装命令启用网络重试。其他命令（包括 `unshare` 包装命令）不继承这些设置。未配置时保留默认安装行为。

有新增测试时，内核可在 `unshare`、shell、pnpm 或 npm 包装下采集 Node、Vitest、pytest 和 unittest 的结构化结果。以框架提供的实际源文件路径相对于干净导出根目录进行精确匹配。命令文本和控制台输出不能证明某个文件通过。包装脚本需保留报告器的环境变量（Node 的 `NODE_OPTIONS`，Python 的 `PYTHONPATH` 和 `PYTEST_PLUGINS`）。已有的已知失败基线仍走专用报告器。Gradle 继续使用 `junitTestReport`，其 `directory` 和 `sourceDirectories` 相对仓库根目录，按 Java/Kotlin 包路径和测试类名匹配。

Linux 测试需要可用的 `unshare -Urn` 和 Python 3。将 Vitest CLI 和装有 pytest 的 `python` 放入 PATH 后，运行 `KERNEL_FRAMEWORK_TESTS=1 pnpm test` 可一并验证这两个框架的真实离线执行。

跨模型审查只在 `--spec` 发送短指令、提交号和文件路径。完整材料在审查收尾时清理。Linux 的 `kernel` 服务账号通过 `setfacl` 向 `agent`（可用 `KERNEL_REVIEW_READER` 指定）开放 `/dev/shm` 下单个临时文件的只读权限，兼容 systemd 的 `PrivateTmp`。Windows 目标复用 `KERNEL_WINDOWS_TARGETS` 中的交换目录及其默认 ACL，经 `\\wsl.localhost` 读取。

验收命令无法启动或超时时，内核记录 `task.verification_environment_failed` 并开决策卡。修好环境后可选“重跑审查”，对原提交重跑验收和审查，返工次数保持原值。项目契约可用 `externalVerification` 列出由项目经理补验的项目，审查员能看到该清单。Halo 的分工和原 Windows 命令见 [试点记录](docs/archive/phase3-pilot.md#halo-的-wsl-验收与-windows-补验)。

契约可用 `externalTestDirectories` 指定只由项目经理补验的测试源码目录。WSL 检查、指纹校验和源码审查全部通过后，内核为新增但尚未执行的外部测试开卡。选择“交付到原仓库，标注待项目经理在 Windows 补验”后，`task.completed` 标注 `deliveryStatus=pending_external_verification` 并列出 `pendingExternalTests`。任务的验收判决仍为未验证。

操作类卡片接受选项原文、从 1 开始的选项编号，或以选项原文开头并附有说明的答复。结案和取消只接受选项原文或编号。无法识别或含糊的答复写入 `decision.unparsed`，卡片保持开启。

### 路由规则

生产内核设置了 `KERNEL_MODEL_SETTINGS_PATH` 时，每次派活和审查都读取插件「模型设置」的最新副本。后端、测试和研究使用 `roles.backend`，前端使用 `roles.frontend`。按项目 ID 查找 `projectOverrides`，覆盖相应角色。任务 spec 的显式字段优先。显式选择配置之外的 agent 时需同时指定 model。跨模型审查的候选为 `roles.council`（或项目覆写的 council）去掉 `KERNEL_AUTOPILOT_REVIEWER_EXCLUDE` 里的 provider，后面接上 `KERNEL_AUTOPILOT_REVIEWERS` 作为后备，按 provider 去重（council 条目保留其 model/effort）；再按顺序选第一个与作者不同且可用的。默认排除 grok：council 里的 grok 只用于模型议会，不做代码审查。模型配置缺失或无效时暂停对应派活，并记录 `autopilot.dispatch_blocked`。

模型设置和项目路由都是软偏好。只有任务显式给出 `spec.provider` 才固定提供方。初次派活、自动重试和决策卡返工均按当前冷却状态重新选家。换家时写 `routing.provider_switched`，记录 `from`、`to`、`reason` 和跳过的候选。目标在模型设置中有对应角色时使用该角色的模型和推理强度。

未接入模型设置时使用以下基础路由。

1. 基础路由：项目 `routes[kind]`；没有时 `test`/`research`/`frontend` 退到项目 `routes.backend`；项目没有路由时用默认路由 `backend→codex`、`test→codex`、`frontend→claude`、`research→claude`（`KERNEL_AUTOPILOT_DEFAULT_ROUTES` 可改，JSON，如 `{"research":{"provider":"antigravity"}}`）。项目路由可登记 `research` 键。
2. spec 显式覆写优先：给了 `provider` 时只沿用同一家的 model/effort；只给 `model`/`effort` 时套在基础路由的 provider 上。Orca 要求 `--effort` 必须配 `--model`，没有 model 时不传 effort。
3. 派活前查额度：provider 处于冷却（账本 `routing.cooldown_set`）就不派。配置了预算（`ProviderBudget`）时同时查日/周预算。被挡时按 `KERNEL_AUTOPILOT_FALLBACK_PROVIDERS`（默认 `codex,claude,antigravity`）换家，换家时不带原 model/effort，事件记 `fallbackFrom`；spec 显式指定 provider 的任务不换家，等冷却结束。
4. 失败处理（`failures.ts` 的动作）：
   - 认证失效或未知故障触发 `trip_circuit`，提供方冷却 1 小时，写 `circuit.tripped`。明确的认证拒绝可自动换家。交互式启动阻塞（`start-blocked`）或未知故障仍开卡，选择返工后重新路由。
   - 额度耗尽 → `handoff_or_cooldown`：冷却到报错给的重置时间（没有就 1 小时），任务退回 rework_queued（不计返工），下一轮自动换家，新 worker 从原任务分支继续。
   - 限流、卡死 → `retry_backoff`：冷却 5 分钟后重派。自动重试（不计返工）累计 3 次后开卡。
   - 模型失败 → `fail_or_rework`：未到返工上限就计一次返工、换新 worker 重派，否则开卡。

轮询先跟随 Orca 的 `handedOnTo`（单次最多 8 跳，拒绝环或跨 run 移交），通过 `execution.handed_on` 关联新旧派工并按消息 ID 去重。收到新输出、状态或活动时间变化时写入 `execution.progress` 指纹。等待人工、决策卡待答或观测失败时不会按静默超时终止。超时前复核邮件、活动和租约，确认停止后才释放并按 `stalled` 重试。

### 验收关与结案

worker_done 后在任务分支的最新提交上跑 `verifyCommit` 全套：有新提交、敏感路径（`.claude/`、`.vscode/`、`.mcp.json`，含历史提交）、受保护文件 SHA-256 指纹、源码与测试不得同改、源码里不得特判测试、在干净导出上重跑契约验收命令（已知失败只能在基线内）、另一家模型只读审查。

为消除高成本空等并保持防作弊底线，验收关支持四项可审计加速与自愈机制：
- **审查器指数退避冷却**：审查员遇到上游 5xx / 网关异常（502/503/504/529/`api_error` 等）或 `start-blocked` 时，按最近 3 小时内未被打断的连续失败次数执行指数退避冷却（15 分钟 → 30 分钟 → 60 分钟），成功后自动归零；额度耗尽仍按 `resetAt`（或默认 60 分钟）冷却。
- **纯文档快车道（`docs_only`）**：仅当 diff 非空且全部为非可执行纯文档（根目录/子目录 `.md`/`.mdx`/`.txt` 或 `docs/` 下文档与图片，且无代码/配置/脚本/受保护路径改动）时，跳过装包/构建/单测（记 `fastPath: 'docs_only'`，不缩减已知失败基线），仍按 `verifyProfile` 走审查。
- **Monorepo 子包裁剪与可控并行**：契约支持可选 `alwaysFullPaths` 与命令级 `whenPaths`、`parallelGroup`。未命中改动与新增测试范围的子包命令自动安全跳过（且绝不缩减其已知失败基线）；相邻同 `parallelGroup` 命令按 `KERNEL_VERIFY_PARALLEL_MAX`（默认 2，上限 8）受控并行并隔离报告器临时文件；根目录非文档文件或 `scripts/`/`packages/` 等共享目录改动强制全量。
- **分级验收（`verifyProfile`）**：默认 `standard` 跑满确定性门禁 + 二审；显式 `fast` 在 5 项确定性门禁全过后跳过 `cross_model_review`，并在 `task.verdict_recorded` 与 `task.completed` 中记录 `verifyProfile: 'fast'`。
- **原生工作区自动回收**：仅针对 `wsl-local` 下目录名严格匹配 `^ak-[0-9a-f-]{36}-\d+$` 的内核托管工作区，在任务完成交付、新 attempt 派发运行或 `Reconciler` 周期巡检时，清理终态或已被更高 fencing token 覆盖的旧工作区目录并执行 `git worktree prune`（写 `worktree.pruned` 审计事件），绝不删除 Git 分支、绝不触碰 `/opt/kernel-pilots/*`、`win-local` 或非终态任务的最新工作区。审查员按 `KERNEL_AUTOPILOT_REVIEWERS`（默认 `claude,codex`；接入模型设置时排在 council 之后作后备）选第一个与作者不同、不在排除名单（`KERNEL_AUTOPILOT_REVIEWER_EXCLUDE`，默认 `grok`）且不在冷却中的 provider，经 Orca 在同一个任务工作区里起一个只读 worker，正文首行必须是 `REVIEW_DECISION=APPROVE` 或 `REVIEW_DECISION=REJECT`；审查期间任务分支被改动则判未验证。结论（verified / falsified / unverified）和证据写进 `tasks.verdict_evidence_json` 和 `task.verdict_recorded`。

- 通过 → 已接入原仓库的项目先交付验证通过的提交，再转 done 并写 `task.completed`。事件保留任务分支、提交、基线、审查和检查信息，并在 `delivery` 里提供原仓库 `repoPath`、交付分支 `branch` 和完整 `commit`。交付失败进 needs_decision，并写 `task.delivery_failed`、开 `delivery_failed` 卡。主人可重试同一提交的交付，或结案为失败。
- 不通过且未到 `maxRework` → 有写代码名额时，把具体原因（失败检查、路径、命令输出尾部、审查意见）发回**同一个** worker（`orchestration send --to dispatch:<id> --type handoff`），任务回到 running，`rework_count+1`，写 `task.rework_requested`。名额已满时，释放原 worker，计一次返工并排入 rework_queued，由新 worker 继续原任务分支。
- 超过上限、提交改了敏感配置（直接拒收，不返工），或因为没有可用的跨模型审查员而未验证（worker 改不了，不占返工轮次）→ 任务转 needs_decision，开 `verification_failed` 决策卡，停掉并释放 worker。

所有环节都写账本事件，`poll_events` / WebSocket 能拉到：`task.dispatched`、`autopilot.message_received`、`task.verification_started`、`verify.review_dispatched`、`task.verdict_recorded`、`task.rework_requested`、`decision.opened`、`decision.applied`、`task.completed`、`circuit.tripped`、`routing.cooldown_set`、`autopilot.dispatch_blocked`。

### 开关

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `KERNEL_AUTOPILOT_PROJECTS` | `proj-e2e-sandbox,adhoc` | 逗号分隔的项目 ID，与项目持久开关取并集。`off`、`none` 或空值清空环境名单。 |
| `KERNEL_AUTOPILOT_INTERVAL_MS` | `20000` | 循环间隔。 |
| `KERNEL_AUTOPILOT_LEASE_MS` | `900000` | 自动派活任务的租约。 |
| `KERNEL_AUTOPILOT_WORKER_STALL_MS` | `1200000` | 编码 worker 无进展阈值，单位毫秒。 |
| `KERNEL_AUTOPILOT_REVIEW_TIMEOUT_MS` | `1200000` | 等审查员回复的上限，超时判未验证。 |
| `KERNEL_AUTOPILOT_REVIEWERS` | `claude,antigravity,codex` | 审查员候选顺序；接入模型设置时接在 council 之后作后备。 |
| `KERNEL_AUTOPILOT_REVIEWER_EXCLUDE` | `grok` | 永不担任审查员的 provider，逗号分隔，同时作用于 council 和后备列表；设为空值则不排除。 |
| `KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK` | `false` | 设为 `1` 或 `true` 时，仅在全部异构审查器不可用（冷却/熔断或本轮均失败）且作者属于 `claude`/`antigravity`/`codex` 且未被排除时，启用全新独立只读同源应急审查会话（`grok` 始终排除；6 项确定性门禁不变）。 |
| `KERNEL_AUTOPILOT_FALLBACK_PROVIDERS` | `codex,claude,antigravity` | 换家顺序。 |
| `KERNEL_AUTOPILOT_DEFAULT_ROUTES` | 见上 | 项目没有路由时的默认路由。 |
| `KERNEL_AUTOPILOT_MAX_PER_PROVIDER` | `10` | 每家同时领单和运行的 worker 上限（1 至 64）。 |
| `KERNEL_AUTOPILOT_MAX_GLOBAL_CODING` | `32` | 全局领单和运行上限（1 至 128）。 |
| `KERNEL_AUTOPILOT_MAX_PENDING_REVIEW` | `32` | 达到该待决数量时暂停领单（1 至 128）。 |
| `KERNEL_ORCA_MAILBOX_WORKTREE` | 第一个启用项目的 `path:<repo_path>` | 内核 mailbox 终端所在的 Orca 工作区。 |
| `KERNEL_PROJECT_ORIGINS` | 空 | 运维登记的原仓库 JSON 映射，按项目 ID 配置。 |
| `KERNEL_MODEL_SETTINGS_PATH` | 未设置 | WSL 内核账号可读的插件模型设置 JSON 路径。 |
| `KERNEL_VERIFY_PARALLEL_MAX` | `2` | 同 `parallelGroup` 验收命令的最大并发度（1 至 8）。 |

### 热开启自动驾驶与一键接入

生效的自动驾驶名单等于 `KERNEL_AUTOPILOT_PROJECTS` 与项目表 `autopilot_enabled` 开关的并集，调度器和规划器每一轮都重新读取，所以改名单不用重启内核。`POST /api/projects/:id/autopilot`，请求体 `{"enabled": true|false}`，对应 MCP 工具 `set_project_autopilot`。环境变量里列出的项目不能被数据库开关关掉，`/health` 的 `autopilotProjects` 反映合并后的名单。仅当内核启动时名单（环境变量加数据库开关）非空才会创建自动驾驶循环，名单为空启动的内核需要重启一次才能热开启。

`DELETE /api/projects/:id`（MCP 工具 `delete_project`）只允许删除没有任何任务、请求、决策卡和资源分配的项目，用于清理测试登记。

`node scripts/onboard-project.mjs <owner/repo | GitHub 链接 | 本地路径> [--id <id>] [--dry-run] [--json]` 一步完成克隆、Orca 登记、验货命令生成与实跑筛选、内核登记和热开启；`--remove <id>` 撤销一个没有任务的项目。

### Windows 原仓库与试点开关

Halo 和 AIGC 沿用账本登记的验收契约。正式启用某个试点时，先查该项目的 queued 和 rework_queued 队列、运行一次 `sync-baseline --project <项目 ID>`，再用项目持久开关启用派活。通过 MCP `kernel_status` 的 `autopilotProjects` 和 `list_projects` 每个项目的 `autopilotEnabled` 核对生效范围。

`KERNEL_PROJECT_ORIGINS` 在服务环境中使用以下单行 JSON，整个值用单引号包住。

```json
{"halo-sfc":{"repoPath":"C:/Users/SC990785/orca/halo-sfc","gitDir":"/var/lib/agent-kernel/origins/halo-sfc"},"aigc-canvas-studio":{"repoPath":"C:/Users/SC990785/orca/aigc-canvas-studio","gitDir":"/var/lib/agent-kernel/origins/aigc-canvas-studio","fallbackRef":"refs/remotes/origin/dev"}}
```

1. Windows 使用普通 Git 检出。WSL root 创建 `/var/lib/agent-kernel/origins`（`root:kernel`、0750），通过 `agent-kernel-project-origins.service` 将每个 Windows 仓库的 `.git` 单独挂进去，例如 `mount -t drvfs C:/Users/SC990785/orca/halo-sfc/.git /var/lib/agent-kernel/origins/halo-sfc -o uid=1001,gid=1001,umask=077`。UID/GID 对应 WSL 的 kernel 账号。依赖顺序使挂载先于内核服务。Windows 账号须能访问对应 Git 目录，worker 的 agent 账号仍读不到挂载和 Windows 盘。给 WSL 镜像各自的 `.git` 配置 kernel/agent 的读写和目录默认 ACL，并设 `core.sharedRepository=0664`，用于同步对象和 Orca 工作区。
2. 派活前读取 Windows 原仓库中登记的集成引用，Halo 为 `refs/heads/main`，AIGC 优先 `refs/heads/dev`，它缺失时读取原仓库已有的 `refs/remotes/origin/dev`。读取和传输走本机 Git。WSL 镜像创建按提交固定的 `kernel-baseline/<提交号>` 分支，Orca 从该分支切出任务工位。已有返工分支须包含该基线才能继续派活，基线读取失败或返工分支落后会开卡并记录 `task.baseline_sync_failed`。以 kernel 账号和服务环境运行 `node /srv/kernel/app/dist/src/cli.js sync-baseline --project halo-sfc` 可单独同步并输出来源引用、镜像分支和提交。
3. 交付从 Windows Git 目录一侧抓取验收过的完整提交号，只导入 Git 对象，再以仅创建方式写 `refs/heads/kernel/<任务ID>`。同名同提交可重试，同名不同提交触发交付失败。工作树、索引和已有引用保持原样。主人在 Windows 原仓库里就能查看该本地分支。

### 模型设置热更新

生产用 root 的 systemd 定时器每 5 秒运行 `setup/wsl-sync-model-settings.sh`，将 `/mnt/c/Users/SC990785/.orca/bots/bot-3/model-config.json` 原子复制到 `/var/lib/agent-kernel/model-settings/model-config.json`（文件 `root:kernel`、0440，目录 0750）。服务的 `KERNEL_MODEL_SETTINGS_PATH` 指向副本。原文件由插件页面维护，内核在下次派活或审查时读取新选择，运行中的 worker 沿用已有选择。

### 取消与失败结案

通过 `POST /api/tasks/<id>/cancel`、`POST /api/tasks/<id>/fail`，或 MCP `cancel_task`、`fail_task`，可将 queued、paused 和 needs_decision 任务结案。REST 正文为 `{"reason":"原因"}`，MCP 参数为 `taskId` 和 `reason`。账本写 `task.cancelled` 或 `task.failed`，包含原状态、目标状态和原因，并关闭仍打开的决策卡。

### Orca 接入要点

- 内核以 kernel 用户调用 WSL 内的 `orca-ide`（`KERNEL_ORCA_ENVIRONMENT=wsl-local`）。worker 由 agent 用户的 `orca serve` 启动，所以 AI CLI 以 agent 用户运行，看不到 `/srv/kernel`（700）里的账本和令牌。
- 每个任务开独立工作区和分支：`worker-start --repo id:<repoId> --worktree new-top-level --name ak-<task>-<token> --base-branch <默认分支或上次任务分支> --setup skip --keep-open --agent … [--model … [--effort …]] --spec <说明>`。Orca 用 `--name` 作分支名，工作区在 `/home/agent/orca/workspaces/<repo>/<name>`。`repoId` 由 `orca repo list` 按 `repo_path` 查得，项目仓库必须先在 Orca 登记。
- **现有检出的限制**：`--name`、`--repo`、`--base-branch`、`--display-name`、`--comment`、`--setup` 都是“新建工作区”参数，对 `--worktree id:…`/`current` 这类现有检出一律被拒（试点探测时 `--setup` 被拒就是这个原因）。所以写代码任务一律用 `new-top-level` 新建工作区；只读审查员在现有任务工作区里启动，只传 `--worktree id:<repo>::<path> --agent --spec`，不带任何创建参数。
- 返工用 `orchestration send --from <mailbox> --to dispatch:<id> --type handoff`；答复 worker 提问用 `orchestration reply --from <mailbox> --id <消息 ID>`。mailbox 终端句柄记在 `autopilot.mailbox_opened`，内核重启后先 `terminal show` 确认仍在再沿用，这样旧 Run 的消息还能读到；服务停止时不关闭 mailbox。
- 内核执行 git 一律经 `KernelGit` / `VerificationGit`：`core.hooksPath` 指向空目录、`core.fsmonitor=false`、清掉 `GIT_*` 环境变量。

### 运维注意事项

Windows 上可对已有账本执行历史 Token 补采，然后用同一账本查看分步统计。

```powershell
node dist/src/cli.js backfill-usage --db C:/path/to/ledger.sqlite
node dist/src/cli.js usage-report --db C:/path/to/ledger.sqlite --format json
```

补采仅更新能匹配真实计数的 `unavailable` 行，可以重复执行。请使用能读取对应 Orca 和 provider 日志的 Windows 用户运行。Codex 和 Antigravity 优先读取本机原生日志。使用 CC Switch 导入记录时，如实跑结束时尚未同步，可在导入后重跑。默认读取当前用户的 Orca 和 CC Switch 数据，也可通过 `KERNEL_ORCA_DATA_DIR` 和 `KERNEL_CC_SWITCH_DB_PATH` 指定来源。

- **改 autopilot 配置（`/srv/kernel/env` 里的 `KERNEL_AUTOPILOT_*`）或重启服务前，先 pause 不想被派出去的 queued 任务**（`POST /api/tasks/<id>/pause` 或 MCP `pause_task`），确认返回 200 后再重启。服务启动后的第一轮会立即按新配置派活。2026-12-12 的事例：给换家列表加上 grok 后先重启再 pause，队列里的 `e2e-auto-blocked-20261212` 在重启后几秒内就被派给 grok，pause 因任务已被领取返回 409。
- worker 停在 CLI 的交互界面（首次引导、API key 确认、工作区信任）时，内核按认证类失败熔断该 provider（冷却 1 小时），停掉并释放 worker，开 `circuit_tripped` 卡，卡片和 `execution.summary.screen` 里有界面末尾的原文。处理办法是主人以 agent 用户完成该提示，内核不改任何 CLI 配置。Grok 的信任按目录记录在 `~/.grok/trusted_folders.toml`。
- 手动解除冷却只能由本机运维以 kernel 账号执行（HTTP 和 MCP 都不提供）：先用该 provider 做一次真实的最小调用确认可用，再运行 `node dist/src/cli.js provider-cooldown clear --provider <id> --reason "<原因>" --evidence "<确认调用的结果>" [--operator <人>]`。命令写入 `routing.cooldown_cleared`（含被解除的冷却截止时间、原因、证据、操作人），在它之前记录的冷却不再生效，之后新记录的冷却照常生效；没有生效中的冷却时命令报错。
- 审查员候选里某家启动时停在交互界面，内核停掉并释放那个审查 worker，给该家熔断冷却（`circuit.tripped` 里 `role: reviewer`），再试下一家；全部受阻才判未验证并开卡。
- Orca 有时先接受启动，再发一条 `stopReason: start-blocked`（“needs a person before it can start”）的 escalation。审查员遇到这种情况和启动被拒同样处理：停掉、冷却、换下一家。2026-12-12 claude 审查员就是这样停在 “Bypass Permissions mode” 确认菜单上。
- 一次尝试结束（返工重派、开卡、结案）时，这次尝试里还没答的 worker 提问卡改为 `superseded`（写 `decision.superseded`），不再占待审积压。worker 先提问、在答复前又报告 `--outcome failed` 时不自动返工，直接开卡交给主人，卡里附上它的问题和完成报告。
- 验收开出的 `verification_failed` 卡有三个选项：`重跑审查`、`再派一轮返工`、`结案为失败`（自由文本里含「重跑审查」「失败/放弃」也认，其余自由文本按返工处理并作为指导写进说明）。`重跑审查` 用于作者没问题、只是审查没做成的情况：任务从 needs_decision 回到 verifying，换新租约和 fencing token（`task.reverification_requested`），新建一条 `reverifying` 执行记录沿用原分支、工作区和基线提交，在同一分支上重跑全套验收和跨模型审查，不计返工次数（`decision.applied` 的 `action: rereview`）。重跑后通过就结案；被推翻就计一次返工，由新 worker 从任务分支继续，因为原作者 worker 在开卡时已经释放。
