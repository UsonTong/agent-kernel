# 阶段 C2 无头 Planner 验收记录

2026-12-14，上海时间，分支 `pilot-aigc-canvas-halo`，基于 C1 `6b8831e`。生产服务已切换。150 项测试和 9 项 smoke 全通过。真实沙箱完成一句话交付、Grill 澄清和额外的纯查证请求。

**真实 Claude 返回 HTTP 502，满足“或不可用”条件。** 两次独立启动都没有观测到真实 429。专门的自动化测试覆盖 429 文本和结构化系统消息。没有手工写入冷却，也没有模拟提供方参与端到端链路。

## 运行方式与边界

- API 服务和 Autopilot 在启动时用 SQLite 写事务幂等安装 `plan_requests`、唯一在途索引、`project_notes` 及已验证分支交付触发器。独立 v2 账本客户端仍可只打开基础六表，原迁移历史 [1, 2] 保持不变。
- 请求由 `POST /api/requests` 或 `submit_request` 接收，参数 projectId、prompt、mode（auto 或 grill）、maxRounds（默认 5）。列表与详情分别为 `GET /api/requests`、`GET /api/requests/:id` 和 `list_requests`、`get_request`。未结案可用 `POST /api/requests/:id/cancel` 或 `cancel_request`，MCP 单条操作传 requestId。已入队的任务仍由任务接口管理。状态计数见 `kernel_status.planRequests`，请求事件按 entityId 在 `poll_events` 查询。
- 仅自动调度已启用的项目。同项目一次一个 Planner。按热配置的项目 planner、全局 planner、frontend、后备提供方选路，支持扁平及 roles 嵌套覆写。允许 codex、claude、antigravity，排除 Grok。使用编码侧的 chooseRoute、预算、冷却、卡死采样与 handedOnTo 身份链校验。所有候选冷却时保留 queued。过期租约回收，旧 token 不能发布结果。
- 简报包含三份文档、用户原话和本轮之前的问答，指定只读，在同步的完整 OID 上创建独立 Orca 工作区，跳过 setup。结果使用 BEGIN_PLAN_RESULT_JSON 和 END_PLAN_RESULT_JSON 边界。回收时核对 HEAD 与基线、Git porcelain 含全部普通未跟踪文件。改动、额外提交、格式错误或轮次耗尽均拒收。检查针对回收时的工作区，无法证明进程从未写后还原文件，也不提供操作系统级隔离。
- clarify 只为 plan_clarification 开卡，推荐序号从 1 开始，展示选项文本。通过原 answer_decision 接受选项、序号、“推荐”或自由回答。答卡与轮次推进在同一事务，普通熔断卡继续沿用原严格解析。answer 不建任务。enqueue 验证整批后调用 TaskStateMachine 写任务，任务事件、请求状态与任务 ID 同一事务提交，不允许 Planner 指定 provider/model。
- 规划入队、答复和 verified 交付先在账本保存待追加行。投影按事件顺序持有 SQLite 写锁，使用同目录临时文件和 rename，事件 ID 防止崩溃重放产生重复行。下轮启动前重试未完成写入。未验证的交付和只读探测不会生成 verified 记录。

## 五个项目的外置档案

只读参考 bot-3 的四份 memory、project-groups、project-queue 的 README、阶段 3.2/C1 记录和生产账本最近成功的 pilot.baseline_checked。根目录 `/srv/kernel/projects` 和各子目录 kernel:kernel 0700，15 份文件 kernel:kernel 0600。环境中显式设置 KERNEL_PROJECT_DOCS_DIR。每个项目分别调用已认证的 `GET /api/projects/:id/memory` 和 `get_project_memory`，结果与磁盘逐字相同，三份文件均有时间戳。末列为 PROFILE、STATE、DECISIONS 顺序拼接后 SHA-256 的前 16 位。

| 项目 | 调度基线及 seq | 目标 | Windows 原仓核对 | 档案摘要 |
| --- | --- | --- | --- | --- |
| aigc-canvas-studio | origin/dev c15be35 · 736 | wsl-local | main ec610c7 | eca96b1423de37f6 |
| yueniu-dk-recorder | main ae2139a · 1770 | wsl-local | main ae2139a | 8bc85805d5ae6568 |
| project-queue | master 5cd2306 · 1747 | wsl-local | master 5cd2306 | 8fb5f7b7ee2ceef9 |
| game1 | main a977782 · 1758 | wsl-local | main a977782 | 1c3b5850dd6d69d3 |
| halo-sfc | main 0fb8823 · 1791 | win-local | main 0fb8823 | de850bee1eaf6fa4 |

AIGC 合同的已知失败已收缩到 13 项。project-queue 仅保留 1 项批准失败。录制器缺少平台缓存的 3 项保持跳过说明。game1 写入“禁自动微信上传/提审”。halo-sfc 写入“绝不接单、禁碰真机/哈啰服务器”，明确 main 的 64 项和另一个修复分支的 136 项不同。五个原仓最终逐一运行 git --no-optional-locks status --porcelain，全部无输出。没有访问设备或真实业务服务器，没有修改 Bot 文件及全局 Codex 配置。

## 独立 Windows 沙箱

临时仓 `%TEMP%/ak-c2-524980cd`，Orca repo `486e594d-d2ed-4ea8-9cac-b7e9d1cc283c`。main 基线 `e361e0d11377528598bdaa404321affbabe83c88`，仅 math.js 和 add.test.js。WSL 以 kernel 运行，临时挂载该仓 .git，独立镜像、项目档案、model settings、邮箱和账本。真实 MCP tools/call 进入 createMcpHandler 与 KernelApiService，循环调用 Autopilot.tick/idle，实际使用 win-local、OrcaAdapter、WindowsRunner。以下 seq 均为沙箱本地序号。

### 场景一 · 一句话到分支交付

请求 `027e61bb-48b4-4864-845a-2a80eb1eb044`，内容为“给微型仓的 math.js 加一个 subtract(a,b) 减法函数并补独立单测。” Run `run_862cd9959598`。

| seq | 证据 |
| --- | --- |
| 2–5 | request.submitted → planning_started → dispatched，claude / claude-opus-5-5，ctx_127285618244。Orca worker-read 第 9、10 次重试及最终 API Error 均为 502 |
| 6–10 | routing.cooldown_set → request.retry → routing.provider_switched → planning_started → dispatched，Codex gpt-6.3-astra，ctx_78a876492682。首次记录 reason=unknown，后续补齐系统消息诊断，复测见下 |
| 11–17 | task.enqueued 与 request.planned 同事务，STATE 有入队记录。task.claimed → execution.recorded → task.dispatched，Codex ctx_a27cf4ae265b |
| 18–32 | 进展采样、worker_done、task.verification_started、verify.review_dispatched。Antigravity gemini-4-neon，ctx_8d02c029fe76，REVIEW_DECISION=APPROVE |
| 33–36 | task.verdict_recorded verified → execution.recorded completed → task.transitioned done → task.completed。STATE 记录 verified、分支及完整 OID |

交付 `kernel/0117b87e-3f52-4622-a77e-19a33302d811`，Windows 原仓 rev-parse 与交付回执均为 `d50b46e251ece6a5272c35b45fa4889745ed21a0`。math.js +1，subtract.test.js +8，main 与工作树干净不变。旧 add.test.js SHA-256 为 `84a8257db2d4951e9d25f51d6bfbb93eef1069c4520421339503dde5b909d7e4`，锁定检查通过。干净导出 node --test 退出 0，执行 5 项，失败 0，新测试文件有通过证据。祖先关系、敏感路径、保护文件、源码测试特判、干净命令和跨模型审查共 6 项全过。

### 场景二 · Grill me

同一独立账本，第二个请求 `f5d6810b-a38c-4d03-8a59-77e3b8da00d7`。mode=grill，需求为“给这个库加个取整函数，取整方向还没定。”

- seq 37–40，Claude 仍在冷却，自动派 Codex ctx_c1c0585f1dfc。
- seq 41–42，decision.opened 和 request.clarification_requested，卡 `b67765b1-52d5-455c-8f61-62cc0190c7c6`。询问取最近整数还是向下或向上，推荐 Math.round。
- seq 43–44，脚本通过 answer_decision 自由答复“实现向下取整 floorNumber(x)，按 Math.floor 语义，输入有限数字，新增独立单测。”立即读取 DECISIONS 核实原问答。
- seq 45–49，第二轮 Codex ctx_28e06a824cc4 读到答复，task.enqueued → request.planned。round=2，队列新增 `c3ff834a-0c99-4384-8bb1-69a42b74abb3`，标题“新增 floorNumber 向下取整函数及独立单测”。在约定的入队验收点停止，未继续派发这条编码任务。两条请求 active_dispatch_id 均为空，project_notes 待写数为 0。

### 补测 · 结构化 502 与纯查证

另起空账本，run `run_c2b461739121`，请求 `7775b9e0-a04d-4813-bf5e-ade12c31268a`。seq 4 Claude ctx_dd6f7ab30cba，seq 6 冷却事件记录 role=planner、httpStatus=502、reason=provider_unavailable。seq 7–10 自动重试并切至 Codex ctx_eee022cad915。seq 11 request.workspace_checked 的 clean=true、head 等于 main。seq 12 request.answered 正确报告 main 只有 add，tasks 行数 0。两次端到端驱动均退出 0。

所有 Planner 工作区自动回收。编码工作区由 Orca worktree rm 确认 removed。setup-delete 后 repo list 和 project setups 均无对应条目。关闭沙箱邮箱，卸载 .git，移除 WSL 沙箱目录、两份账本、驱动脚本及临时档案，交换目录为空。Windows 直接删除受策略限制，复核路径、HEAD 和清洁性后将临时仓与空工作区根目录移至回收站，两个原路径均不存在。生产任务表无上述任务，生产项目表无沙箱注册。

## 构建与生产复核

Ubuntu 24.04 WSL2 ext4 干净目录 `/srv/kernel/c2-final-qfl5ya`，User=kernel，Node v22.24.0，pnpm 10.34.10。pnpm install --frozen-lockfile --ignore-scripts、pnpm run typecheck、pnpm run build、pnpm test 分别退出 0。原 128 项未改，新增 tests/planner.test.ts 22 项共 150/150，0 fail、0 skip、0 cancelled。覆盖迁移复开、档案重放、热路由及故障诊断、协议边界、三种越界写入、整批回滚、取消、过期租约、接棒、答卡、轮次上限、交付保鲜与 HTTP/MCP。

部署和重启前均检查非终态或持租约任务为 0，用 VACUUM INTO 生成以下备份，逐一 PRAGMA integrity_check=ok。

| 操作 | SQLite 备份 |
| --- | --- |
| 部署 | /srv/kernel/backups/c2-app-20261214-230333.sqlite |
| 重启 | /srv/kernel/backups/c2-restart-20261214-230334.sqlite |
| 同步本报告 | /srv/kernel/backups/c2-docs-20261214-230534.sqlite |

旧部署保留于 `/srv/kernel/backups/c2-previous-app-524980cd`。新 `/srv/kernel/app` 的 src、tests、dist、docs 与构建目录逐目录 diff 一致。重启 agent-kernel.service 后 systemctl is-active 为 active。生产 PRAGMA integrity_check=ok，foreign_key_check 无结果。与重启前备份比较，旧 tasks 和 events 经 EXCEPT 差异均为 0。HTTP 请求列表和 MCP list_requests 都是空数组，kernel_status 的七类请求计数均为 0。

以 kernel 加载服务环境并设置 AGENT_KERNEL_CLIENT_CONFIG=/srv/kernel/client.json，运行 `node dist/src/cli.js smoke --orca --node-version 22.24.0` 退出 0。ledger.integrity、ledger.wal、ledger.backup_restore、http.health、mcp.initialize、mcp.tools_list、orca.capabilities、orca.win-local、cli.node.version 全部通过。win-local ready and reachable。
