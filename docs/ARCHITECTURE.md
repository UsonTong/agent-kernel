# Windows 原生 V2 现行架构

`bot:项目` 是唯一任务前台，`project-queue` 提供队列、进度和决策入口。MCP Bridge 连接本机计划任务 `AgentKernelWinV2`，监听 `127.0.0.1:7420`。产品使用自身配置和账本。

```mermaid
flowchart LR
    Bot["bot:项目 · project-queue"] --> Bridge["MCP Bridge"]
    Bridge --> Kernel["AgentKernelWinV2 · 127.0.0.1:7420"]
    Kernel --> Ledger["ledger.sqlite · v8 · 无价格表"]
    Ledger --> Relay["notification_outbox · 守护进程投递器"]
    Relay --> Home["环境配置的 Orca Bot"]
    Kernel --> Policy["policy.json"]
    Policy --> Adapter["OrcaAdapter"]
    Kernel --> Adapter
    Adapter --> Worktree["独立 Git Worktree"]
    Adapter --> Scratch["adhoc Scratch"]
    Worktree --> Verify["Verify Runner · 按档位独立审查"]
    Verify --> Usage["step_token_usage"]
    Worktree --> Usage
    Scratch --> Usage
    Usage --> Ledger
```

`TaskStateMachine` 在事务内核验租约与 fencing token，并写入状态、执行、判决和事件。代码任务从独立 worktree 交付验收过的分支。跨模型审查独立于作者执行。adhoc 直出工作目录按保留期回收。账本用真实计数计算 `tokenShare` 和 `cacheHitRate`，缺失用量记为 `unavailable`。

## ADR-20 adhoc 临时工作区

磁盘检查和新派发共用 `KERNEL_SCRATCH_ROOT`，未设置时用显式 `KERNEL_TEMP_ROOT` 下的 `scratch`，两者均未设置时兼容旧 `KERNEL_SCRATCH_DIR`，默认用数据目录下的 `scratch`。既有项目路径和历史执行记录不改写。先登记 `starting` 路径，再创建独立目录并注册 Orca folder。

启动、周期和唤醒对账扫描当前根和数据目录下的旧根。仅当同一路径所有执行均关联已结案的 adhoc 任务、没有活跃执行或受保护工位，且任务更新时间、执行结束时间和目录修改时间均超过 `KERNEL_SCRATCH_RETENTION_MS`（默认 3600000 毫秒）才可回收。无记录时只处理 UUID 或任务短名加 UUID 的过期直属目录。跳过邮箱和根层链接，Windows 使用扩展路径，嵌套重解析点只解链。目录删除成功后按完整路径匹配 Orca folder 并按 ID 隐藏，失败单独计数。

Orca 邮箱重建后，适配器按邮箱缓存 Run 绑定拒绝，直接从目标 Run 的协调者邮箱读取未读工作者消息。写信遇到明确的 Run 绑定拒绝时，临时终端接回目标 Run，完成发送或回复后关闭。

## 原生 SQLite Transactional Outbox（ADR-19、ADR-22）

业务状态、事件、失败回执与通知共享 `BEGIN IMMEDIATE` 事务。v9 迁移保留 v8 队列。规划失败、零任务直接答复、待澄清和低磁盘卡支持空任务 ID。独立单、合龙与急单即时报告完成。无合龙批次在最后一个分支终结时汇总，DAG 级联取消与暂停按源任务汇总。合约缺失、模型映射缺失、模型配置不可用和无可用提供方按任务和原因各告警一次。并发排队与资源锁等待只保留调度记录。

任务失败和开卡不受波次过滤。熔断按租约轮次去重，审查者独立事故按事件区分。答复无法解析时同卡最多再提醒三次。答复未生效且任务仍待决时补开可返工或结案的新卡。对账检查所有 `ready_to_merge`，核实已落地提交或交给合并协调器按项目合约验收，证据或合约缺失转返工。

最外层事务提交后唤醒投递器，回滚丢弃唤醒。守护进程每 5 秒兜底检查，先回收过期租约，再按实体挑最早未结束的通知。最多同时发送四个不同实体，退避中的队首阻止同实体后续通知。发送前复核请求、任务和卡片状态，已取消、已失效或已答的通知按规则跳过并记录原因。发送期间不持有数据库事务，回执须匹配领用时间和尝试次数。停止时等待在途投递。

投递采用至少一次语义。Orca 收到消息后，若进程在落账前退出，租约回收可能触发重复发送。下游按正文的稳定事件 ID 去重，重放沿用该 ID。开关和处理流程见[运维急救卡](RUNBOOK.md)。

## ADR-23 变更面路由与有界复审

`verifyCommit` 解析不可变基线与候选提交，合并 Git `--numstat -z --no-renames` 的路径和树对象差异，增删行相加。二进制文件计入文件数。敏感路径、受保护文件、附加测试逐文件证据和既有失败基线约束继续生效。路由器统一相对路径分隔符并去掉开头的 `./`，不调用模型。

| 裁定 | 确定性验收 | 审查 |
| --- | --- | --- |
| L2_full | 全部标准参数、全部作用域及守卫命令，使用重槽 | 独立异源完整审查 |
| L0_docs | 文档与非运行资产跳过构建和测试 | 默认旁路并记录原因 |
| L1_fast | 局部变更按路径选命令，有 `fastArgs` 即自动选用，缺失的命令保留原参数 | 独立单默认单模型精简审，有合龙的中间单默认旁路 |

全量条件优先。命中策略或契约风险路径、`alwaysFullPaths`、锁或构建配置（含 `constraints.txt`、`constraints-*.txt`、`Dockerfile.*`、`go.sum`、`gradle.properties`），超过 15 个文件或 600 行，守卫工作流、合龙、实际使用基线编辑授权或指定 `forceFullVerify: true` 均强制全验。ADR-17 的风险匹配边界保持不变。工作流仍决定零命令许可与信任升档。普通中间任务命中风险也须立即全验。调用方的 `verifyProfile` 留作审计，实际档位读 `effectiveVerifyProfile`。

审查会话只读，返回含 `verdict`、`summary` 和 `findings` 的 JSON。内核把风格、可选重构和细节建议封顶为 P2，保留原严重度和证据。统一枚举大小写和严重度别名后，非建议类 P0/P1 用非空摘要阻断，摘要为空时取证据。旧协议、结构异常或 `findings` 为空数组的拒绝均保持拒绝。无法确认的答复按不可用处理。

复审从同任务最近一次有效审查恢复未闭环项，即使中途命令失败或换工位也保留。复审仅核对阻断项及上次提交以来的新缺陷。仅当前次提交是候选提交的严格祖先时使用增量差异。同提交重审、历史改写导致祖先关系失效或前次提交不可读时标注回退并提供基线差异。先前拒绝未闭环时至少执行精简审。按类别、规范化相对路径和摘要比较整组 P1，连续两轮相同即由状态机记录 `review_oscillation_detected`，保持拒绝并转决策卡。含 P0 的集合不参与该止停，仍受任务返工上限约束。

## 工作流、扇出和并发

- `v0_direct` 用于 `adhoc` Scratch 和低风险改动。文档、资源和无适用命令的改动可在 Git 与安全检查后直出，源码运行相关轻量检查，审查深度按 ADR-23 裁定。平衡模式下代码改动超过 3 个文件或 150 行会升到 `v1_standard`。
- `v1_standard` 默认按 `whenPaths` 或可识别的子包目录裁剪，保留轻量跨模型审查。根目录依赖及共享路径改动可扩大增量范围。命中风险路径时升到 `v2_guarded`，执行全量验收（含 `guardedOnly` 命令）与独立跨模型盲审。风险词元按路径段与标识符边界（含驼峰）精确匹配，并过滤旧保护路径中的测试目录与已通过校验的新增测试文件，避免 `author` 或新增测试被误升档，同时保持生产 `auth`/`payment`/`billing`/`migration`/`schema.prisma`/`.github/workflows` 等真实高危路径 100% 强制升档。匹配的可信 pnpm 依赖快照可供增量验收复制到隔离导出。配置见 [运维急救卡](RUNBOOK.md)。
- MCP `fanout_tasks` 单批原子建最多 24 个子任务并建立 DAG 依赖。运行中的根任务持有效租约，通过 `POST /api/tasks/:id/spawn-subtasks` 或 MCP `spawn_subtasks` 建最多 24 个同项目子任务，可指定 `joinTask` 等全部子任务成功再执行。根层深度 0，子任务和汇总层深度 1（`maxDepth=1`），各根任务仅可提交一批。
- 只读 `Planner` 支持 GSD 波次与 Phase 0 契约拆解：≤3 耦合文件的小活单任务直出；≥3 独立对象或跨模块大活按 Wave 0（可选共享契约前置）→ Wave 1（最多 24 路零重叠 `ownedPaths` 并行并标明 `workflowMode`）→ Wave 2（`joinTask` 合龙）自动拆单，确定性校验路径重叠/无环依赖/24 路上限后单事务落盘为 SQLite DAG 与 `fanout_parent_id` 扇出树。首派下游波次若恰好依赖 1 个已完成的非只读上游任务（典型 Wave 0 → Wave 1），自动继承该上游已验收的不可变 `headCommit` 作为工作树与验货基准，多上游合龙节点维持 `fanoutInputs` 汇聚机制。
- `submit_request`、`enqueue_task` 与 `fanout_tasks` 向后兼容可选字段 `attachments[]` 与 `ownerVerbatim`。规划落盘时确定性合并去重请求级与任务级附件路径并透传用户原文，工位简报以 `## Owner verbatim request` 和 `## Attached reference files` 区块原样呈现。
- 有合龙的波次默认中间任务用 `fast`，仍执行敏感路径和基线检查，确定性验收按 `whenPaths` 裁剪，共享路径与 `alwaysFullPaths` 可扩大检查范围。合龙按 ADR-23 强制重构建与独立审查。单兵任务沿用风险升档。原生 Android / iOS 强类型对接归 `backend`。
- 调研任务及显式只读的 `v0_direct` 任务在工作树干净且 HEAD 等于基线时可以零提交结案。新增测试需要真实的逐文件通过证据，Gradle 结果按独立模块归属。
- Windows 调和只轮询已配置的执行环境，并在清扫终态或被覆盖的受管 `ak-*` 工作树前（及删除遇 `EBUSY`/`EPERM` 重试前）按精确路径边界安全查杀残留孤儿进程树（硬拒绝主检出等非受管路径并排除本进程及父进程链），在 `reconcile.cycle_completed` 记录 `terminatedOrphanProcesses` 与截断脱敏的错误样本。长路径清理保护活动工作区与主检出并避开目录联接。磁盘余量低于 `KERNEL_MIN_FREE_DISK_GB`（默认 5 GiB）时按卷暂缓派单并去重告警，空间恢复后自动继续。
- `listTasks` 默认投影裁剪重字段并采用批量 DAG 评估与基于 SQLite `total_changes` + `data_version` 的空闲快照缓存，降低高频轮询 CPU 开销。
- `KERNEL_TEMP_ROOT` 可把内核验货和本地临时目录迁到其他卷，默认沿用系统临时目录。调和扫描两个根的受管直属目录，跳过链接和本进程活跃目录。启动时清理早于本次启动的遗留目录，周期或睡眠唤醒时默认保留最近 60 分钟内修改的目录。Windows 清理走扩展路径以支持验货目录中超过 260 字符的依赖路径。
- 项目并发、默认并发策略与单厂商默认上限放宽至 24（单厂商硬上限 64）。全局编码与待决积压默认各 48，项目名额覆盖验收与审查。调低项目配额后等待在途任务释放。同一项目内重叠的 `ownedPaths` 互斥，同名 `resourceLock`/`resourceLocks` 跨项目互斥。
- 工位简报列明验收条件和断言保护要求。工位只做受影响范围的精准自测，前端和 UI 优先在开发态通过 HMR 校验。内核在提交后执行适用的验货契约。
- ADR-21 仅通过专用入口设置 `task.spec.allowedProtectedFiles`。状态机在同一事务更新规格并写入 `task.protected_files_updated`。验收核对最新授权事件和当前契约，只对同路径、同模式的既有普通测试或夹具放行内容修改。实际使用授权时，`verdictEvidence.exemptedProtectedFiles` 和审查简报列出路径，所有档位均执行 `source_test_refs`、全量命令和异源审查。
- ADR-13 在契约命令中新增可选 `fastArgs`。快速档优先使用该数组，标准档、风险升档及项目基线检查使用原有 `args`。两组参数中的 `{baseCommit}` 都替换为本次验货解析出的完整 Git 提交 ID。
- Vitest 快速选测在私有导出中准备基线及候选 Git 数据，使用 `--changed={baseCommit}` 运行依赖图选中的测试。内核按两提交间的 Git diff、`whenPaths` 和 `cwd` 确定有变更的测试。首次报告缺少通过证据的文件用显式参数补跑。`--passWithNoTests` 正常退出时可接受合法空报告。若报告文件不存在，仅在输出明确提示未找到测试文件且命令范围内没有必跑文件时接受零项。变更测试仍须逐文件获得通过证据。选测报告不参与已知失败基线的收缩。
- Windows 原生快速验货在依赖清单相同且冻结安装通过健康检查时，可从发布快照或已登记的可信项目检出复制私有依赖布局。安装元数据、工作区依赖、可执行入口和链接边界均须通过检查。内核将 Windows junction 改写到私有导出，并记录跳过安装的原因。任何不一致或不完整都会回退到契约的冻结安装。灰度和回滚见 [运维急救卡](RUNBOOK.md)，后续阶段见 [三阶段迭代路线图](ITERATION-PLAN.md)。
- `POST /api/tasks` 和 MCP `enqueue_task` 可用 `supersedesTaskIds` 声明被新单替代的任务，响应返回实际取消的 `supersededTaskIds`。取消事件记录 `superseded_by:<newTaskId>`。规划请求可能仅答疑或生成多项交付任务，替代关系应由明确入队的任务声明。
- `enqueue_task`、`fanout_tasks` 和 `submit_request` 支持 `baseRef`。扇出和规划产生的子任务与合龙任务继承该值。内核在主仓解析分支、标签或提交，首派用完整提交 ID 创建工作树并记录为验货基准。后续尝试沿用已记录的基准。任务规格与规划提交事件保存 `baseRef`。
- 实时模型设置可选 `xhigh`。Orca 明确拒收该 effort 时，`OrcaAdapter` 降为 `high` 重试一次。
- 任务连续失联回收默认 3 次挂卡，继续重试须明确清零；Planner 同轮连续失败或卡顿默认 3 次结案。
- 代码和 Scratch worker 默认 20 分钟无进度即停止续租，核对 Orca 身份、回执和进度后执行 stall 止损。
- ADR-18 仅对明确仍开放的上游网络瞬断按 2、5、15 分钟轻推。Autopilot 从事件恢复计划，等待时续租，到期复核执行、租约和 dispatch。非空进度指纹变化取消待发消息并清零次数，耗尽后再断网或连续发送失败转 `worker_escalation`。
- 对账器只清理失去有效租约的旧工位。释放遇 `ready` 时先停止再释放一次。`stop_unknown` 或停止后仍无法释放时，状态机标记 `workerCleanupAbandoned`，将残留运行记录修正为 `reconciled_lost`，保留新执行和任务状态。

## ADR-14 双车道验货与急诊派发

快速档精准选测使用项目快槽，标准档、合龙和强制完整验货使用重槽。两车道共用全局额度。重验已排队且全局无在途重验时，保留最后一个全局槽。各车道先按急诊标签、再按数值优先级出队，同级按入队顺序。风险升档的急诊位于重验队首。等待时保持续租，验货命令启动后才开始计算命令超时。`step_token_usage.meta_json` 记录 `verifyLane` 和 `verifyQueueWaitMs`。快槽设为 0 时，快验命令使用同仓共享重槽，验货契约继续按实际档位执行。

1. `POST /api/tasks`、`POST /api/tasks/:id/reprioritize`、MCP `enqueue_task` 和 `reprioritize`（兼容 `reprioritize_task`）支持顶层 `lane` 和 `demoteActiveExpress`。急诊名额涵盖尚未结案的急单，包括排队、暂停和等待决策。显式急诊遇满返回 `409 express_slot_busy` 和 `activeExpressTasks`，提供占槽任务的 `id`、`projectId`、`title` 和 `status`。省略车道达到自动门槛时尝试入槽，遇满返回 `laneWarning: "express_slot_busy"` 并按普通高优保留。显式确认替换时，事务内优先降级同项目在途急单，并返回 `demotedExpressTaskIds`。旧工位和租约继续运行。
2. 急诊按项目、全局和厂商常规配额各最多溢出 1 个编码槽，入队即触发调度检查。存在有效租约的 `claimed`、`running` 或 `verifying` 急单时冻结同仓新的普通派发。已有普通工位自然结束。依赖、资源锁、路由、积压背压和租约继续约束派发。
3. 急诊继续执行 ADR-13 精准选测和 ADR-09 新增测试逐文件证据门禁。
4. ADR-02 的六条 `hardDeny`、八条 `riskPaths` 与项目风险配置对急诊生效。命中风险路径的急诊强制使用 `v2_guarded`，包括中间波次。
5. 常规任务达到老化门槛后进入普通队列前部，同为老单时先派最早创建者。项目急诊冻结解除并有可用配额后，老单优先于新普通任务。

急诊以新提交结案时在同一账本事务写入 `express_landed`，含 `projectId`、`taskId`、`headCommit` 和 `branch`。前台与后续任务可用该事件对齐 `baseRef`。任务标签位于 `spec_json.lane`，旧任务缺省按普通车道。健康字段、环境变量和降级步骤见 [运维急救卡](RUNBOOK.md)。

## 六条硬红线

生产 `policy.json` 的 `hardDeny` 与 [策略实现](../src/policy/policy.ts) 对应。受管命令入口用于策略判定，审批按策略登记及核验。

| 规则 | 操作边界 |
| --- | --- |
| `halo_order_accept` | Halo 真实订单接单 |
| `infra_chassis_43` | 受保护的 43 底座服务、端口与基础设施操作 |
| `external_irreversible_publish` | 不可逆的对外发布 |
| `outside_workspace_delete` | 递归删除工作区或 Scratch 以外的数据 |
| `destructive_db_drop` | 对生产或未验证目标执行 DROP、TRUNCATE 等破坏性 SQL |
| `credential_exfil` | 访问受保护凭据文件或通过网络工具传出凭据 |
