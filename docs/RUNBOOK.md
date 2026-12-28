# Windows V2 运维急救卡

## 前台掉线、派活卡住

1. 在本机运行 `Test-NetConnection 127.0.0.1 -Port 7420`，再通过 `project-queue` 调用 MCP `kernel_status`。端口可达而 MCP 失败时，核对 MCP Bridge 的环回地址及凭据配置。排障输出一律脱敏。
2. 若本机正常而厂商请求超时，检查 FlClash TUN 虚拟网卡状态、默认路由、DNS 和分流。用 `Resolve-DnsName` 和 `Test-NetConnection -Port 443` 检查受影响厂商的域名和端口。确保本机环回由本地处理，再区分代理连通性、厂商故障和身份验证问题。
3. 若环回不通，用 `Get-ScheduledTask -TaskName AgentKernelWinV2` 和 `Get-ScheduledTaskInfo -TaskName AgentKernelWinV2` 检查状态、上次结果和下次触发时间。启动脚本在进程退出后等待 3 秒再拉起。计划任务每 5 分钟执行保活巡检，两者均在生产部署侧。对照 `%LOCALAPPDATA%\agent-kernel\logs\kernel-win-v2.log` 和任务计划程序历史定位反复退出。
4. 若服务正常而队列不动，先看项目开关、依赖、路径锁、资源锁、并发配额和待决卡，再核对 provider 冷却及运行环境。手动停启生产服务属于授权维护操作。
5. 若排查受管 `ak-*` 工作树清理失败或周期调和报错，直接查看 `reconcile.cycle_completed` 事件中的 `terminatedOrphanProcesses` 与截断脱敏后的 `errorSamples`（最多前 5 条），核对是否有残留预览/构建进程占用目录句柄。
6. 若 Planner 提示项目文档目录或 `PROFILE.md` / `STATE.md` / `DECISIONS.md` 不可用：未显式配置 `KERNEL_PROJECT_DOCS_DIR` 时，项目文档根目录默认跟随 `KERNEL_DATA_DIR/projects`（否则跟随 `dirname(dbPath)/projects`，在 Windows 原生默认落到 `%LOCALAPPDATA%\agent-kernel\projects`），首次读写会自动创建缺失目录与极简三件套模板；若仍报错，优先排查目标路径是否存在符号链接、同名目录或异常权限。

### adhoc 临时目录与 Orca 注册（ADR-20）

1. 上线前将需长期保留的产物另存到沙箱外。已有 `KERNEL_TEMP_ROOT` 的部署无需改启动脚本，确认临时卷可写且有余量。可用 `KERNEL_SCRATCH_ROOT` 指定专用目录，避免与其他项目或验货根共用。保留期 `KERNEL_SCRATCH_RETENTION_MS` 默认 3600000，设为 0 会在下一轮对账回收符合条件的目录，启动也遵守该设置。
2. 授权维护窗口部署已验收构建，受控重启 `AgentKernelWinV2`，核对健康状态和新派发路径。按 `reconcile.cycle_completed` 查看 `prunedScratchDirs`、`scratchPruneErrors`、`scratchHideErrors` 与 `errorSamples`。目录被占用时排查文件句柄，后续对账会重试。
3. 先等新旧目录自动收口。对已无目录或隐藏失败的历史注册，用 `orca repo list --json` 核对完整路径、`kind=folder`、`hiddenAt` 和 ID，再确认账本已结案且没有活跃执行或工位。逐项执行 `orca repo hide --repo id:<repoId> --json`。隐藏仅改变侧栏可见性，清单仍带 `hiddenAt`。不要批量强删工作区或处理邮箱。

### 瞬断与孤儿工位（ADR-18）

- 按 dispatch 核对 `execution.network_retry_scheduled` 的 `attempt`、`nextRetryAt` 和 `execution.network_retry_sent`。默认依次等待 2、5、15 分钟，`KERNEL_NETWORK_RETRY_DELAYS_MS` 可指定 1 至 3 个逗号分隔的正整数毫秒值。等待期间避免手动重复轻推。认证、地区、额度、审批、业务提问和编译测试失败均不自动轻推。
- 核对 `reconcile.orphan_worker_cleaned` 与 `reconcile.worker_abandoned` 的执行编号，再查下轮 `reconcile.cycle_completed.errors`。放弃清理仅表示停止自动重试，`stop_unknown` 仍需人工确认进程是否退出。若错误数仍非零，按 `errorSamples` 排查其他故障。

## 变更面路由与复审止停（ADR-23）

旧策略无需补字段。以下为 `policy.json` 的可选配置及默认值，可通过策略更新接口按块局部修改。

```json
{
  "blastRadius": { "enabled": true, "maxFastFiles": 15, "maxFastLines": 600 },
  "reviewPolicy": {
    "nonBlockingCategories": ["style", "refactor", "nitpick"],
    "maxOscillationRepeats": 2,
    "standaloneDepth": "light",
    "intermediateDepth": "bypass"
  }
}
```

1. 两个深度字段仅作用于 L1，可选 `light`、`bypass` 或 `full`。阈值为包含边界的非负整数，重复轮数至少为 2。非阻断列表整体替换。清空列表取消按类别降级。
2. 强制全验在任务 API、`enqueue_task`、`submit_request`、`fanout_tasks` 或 `spawn_subtasks` 传布尔值 `forceFullVerify: true`。批次和规划请求传给所有子单与合龙。局部显式 `false` 不能覆盖上游的 `true`。普通 `standard` 请求仍可自动走快验。未配置快速参数的命令保留原参数。
3. 逐单查 `get_task.verdictEvidence` 的 `tier`、`effectiveVerifyProfile`、`reasons`、`reviewDepth` 与 `reviewBypassReason`。核对 `rawVerdict`、`effectiveVerdict`、`blockingCount`、`advisoryCount` 和 `ceilingDowngradedCount`。旁路没有模型判决，两项判决均为 null。明细见 `review.findings` 的 `downgradedFrom` 和 `ceilingApplied`。
4. 按 14 天窗口统计每次 `task.verdict_recorded` 中的 `evidence`，按任务查最近结果可读 `list_tasks` 的 `verdictSummary`。步骤记录的 `meta_json` 含相同路由字段。耗时按 verify 和 review 分开计算，审查故障切换按实际调用计数。检查全量率、快验命中率、拒绝转通过数和漏检反馈。
5. 出现 `review_oscillation_detected` 时核对两轮提交、`review.diffBaseCommit`、`review.repeats` 与阻断证据。按卡片选重审、明确指导返工或结案失败。旧文本拒绝仍阻断，缺少签名时沿用任务返工上限。
6. 回滚自动选档将 `blastRadius.enabled` 设为 `false`，恢复旧档位及中间单延迟风险检查行为。强制全验、合龙、急诊风险和授权编辑仍有保护。完整撤回按 ADR-23 回退提交，无需变更账本。

## 既有测试触发 protected_files（ADR-21）

1. 核对判决中的基线和候选提交，逐文件确认断言与覆盖没有弱化。仅在 `queued`、`rework_queued`、`paused` 或 `needs_decision` 时授权。
2. 通过已鉴权的 `POST /api/tasks/:id/allow-protected-files` 提交 `{"allowedProtectedFiles":["tests/example.test.ts"],"reason":"已复核新增枚举对应的穷举断言"}`，或调用 MCP `allow_protected_files` 并附加 `taskId`。每次整体替换，空数组撤销，理由必填。入队规格不接受直接授权。
3. 最多 20 个基线已有的常规命名测试文件或夹具目录内的普通文件。使用仓库相对路径，去首尾空白并统一为 `/`，拒绝重复、穿越、通配、隐藏路径、敏感项、构建及校验配置、固定依赖、只追加路径与 `contract.protectedPaths`。删除、改名和模式变化仍会被拦截。
4. 更新不会自动重启任务。对验收失败的待决卡调用 `answer_decision`，传入 `decisionId` 和 `answer` 为 `重跑审查`，复用原提交且不增加返工次数。核对 `task.protected_files_updated` 和新判决的 `verdictEvidence.exemptedProtectedFiles`。

## 通知积压与死信重放（ADR-19、ADR-22）

计划任务通过 `--from` 显式指定发送端，默认 `agent-kernel`，可用 `KERNEL_NOTIFY_FROM` 覆盖。遇 `NO_ACTIVE_SENDER_TERMINAL` 时检查发送端配置，修复后重放死信。非零退出时，`lastError` 和错误日志保留脱敏后的首行摘要，优先读取标准错误，最多 240 字符。

1. 升级前按下节备份并确认完整性为 `ok`。v9 保留 v8 的队列、尝试次数和租约，不补发历史缺行。切换时停用旧轮询转发器，避免重复通知。服务环境中设置 `KERNEL_NOTIFY_TARGET`（示例 `bot:demo`）。目标为空或 `KERNEL_OUTBOX_ENABLED=false` 时暂停入队和发送，已有记录保留。重新启用后继续处理积压，既有记录沿用入队目标。
2. 通过已鉴权客户端检查 `GET /api/health` 或 `GET /health` 的 `outbox`。核对 `enabled`、`pendingCount`、`sendingCount`、`deadCount`、`lastSuccessAt`。若 `oldestPendingAgeMs` 持续增长，查 `GET /api/outbox?status=pending,sending,dead&limit=50`（默认 50，最多 200），按 `entityKey` 找最早未完成的 ID。
3. `pending` 等待首发或退避，`sending` 持有租约。默认超过 90 秒（`KERNEL_OUTBOX_LEASE_MS`）按 `LEASE_TIMEOUT` 回收，未耗尽尝试次数时立即重排。成功为 `sent`，发前判定过时为 `superseded`，通过 `GET /api/outbox?status=superseded` 查看 `supersededReason`。可重试故障依次等待 10 秒、30 秒、2 分钟、5 分钟，此后保持 5 分钟，均有上下 20% 抖动。第 6 次失败或配置错误进入 `dead`。
4. 对照 `lastErrorCode`、`lastError` 和 `notification_outbox` 的 `error` 日志。遇 `ENOENT_BINARY` 核实服务环境中的 `KERNEL_ORCA_BIN`、`ORCA_BIN`、`ORCA_CLI_COMMAND` 和本地安装目录下的 `orca.exe` 或 `orca.cmd`。遇 `ENOENT_CWD` 检查服务临时目录是否存在且可写。超时或拒连时核实 Orca 可用性。遇 `INVALID_TARGET` 或 `CONFIG_ERROR` 先核对目标、命令参数和客户端版本，确认当前生效的通知目标有效再重放。
5. 修复后用已鉴权的 `POST /api/outbox/42/replay` 重放示例 ID。不存在返回 404，非死信返回 409。批量使用 `POST /api/outbox/replay`（兼容 `POST /api/outbox/replay-dead`），可附 JSON `{"ids":[42,43],"limit":2}`，省略请求体会重放全部死信。核对响应的 `replayed` 和 `ids`，再确认状态及最后成功时间。单条及批量重放默认使用当前启用的通知目标，未启用时保留原目标。可传 `{"useCurrentTarget":true}` 明确要求改投，传 `false` 则保留原目标。改投目标无效时返回 400 和 `INVALID_TARGET`，整批死信保持原状。重放保留事件 ID 和去重键，收件端按事件 ID 去重。

派活受阻时按告警检查合约、模型映射和提供方，同一任务同一原因仅告警一次。并发和资源锁等待不推送。流水线中断时按摘要检查失败源和暂停分支。若待合并任务转返工，查 `reconcile.merge_requeued`、`merge.conflict` 或 `merge.rolled_back`。回退 v9 时停写保留现场，按下节恢复升级前 v8 快照并逐项核对增量。

## SQLite 备份、恢复和补采

生产账本默认位于 `%LOCALAPPDATA%\agent-kernel\ledger.sqlite`。变更 schema 前先用 SQLite 一致性快照备份。运行中的账本使用 WAL，直接复制主文件可能漏掉已提交事务。构建后从仓库根目录执行，先为备份和恢复目标准备独立目录。

```powershell
$ledger = Join-Path $env:LOCALAPPDATA 'agent-kernel\ledger.sqlite'
$snapshot = 'D:/backups/agent-kernel/ledger-before-change.sqlite'
$restored = 'D:/backups/agent-kernel/restore-check.sqlite'
@'
import { restoreFromBackup, verifyBackup } from './dist/src/index.js';
const [, , ledger, snapshot, restored] = process.argv;
console.log(restoreFromBackup(ledger, snapshot));
const result = verifyBackup(snapshot);
if (result.integrityCheck.join(',') !== 'ok') throw new Error('Backup integrity check failed');
console.log(restoreFromBackup(snapshot, restored));
'@ | node --input-type=module - "$ledger" "$snapshot" "$restored"
```

备份和恢复命令均要求目标文件尚不存在，并对产物做 `PRAGMA integrity_check`。验证结果应只有 `ok`。只读基线可用于复核恢复副本。实际切换安排在授权维护窗口，先停止写入并保留故障库及其 WAL/SHM，再切换到验证后的账本，复核健康和任务状态。

需补采时用能读取本机 Orca 与厂商会话记录的 Windows 用户执行。命令会更新匹配到真实记录的 `unavailable` 行，先备份再运行。CC Switch 导入延迟时可在导入后重跑。

```powershell
node dist/src/cli.js backfill-usage --db "$ledger"
node dist/src/cli.js usage-report --db "$ledger" --format json
```

PowerShell 使用 `npm.cmd`，避免命中受执行策略限制的 `npm.ps1`。依赖安装使用 `pnpm install --ignore-scripts`。

## 四项只读基线

```powershell
npm.cmd run baseline
npm.cmd run baseline -- --db "$restored" --limit 20 --json
```

默认读取本机生产账本最近 10 条已结束任务，按 `tasks.updated_at` 倒序，时间相同按 ID 倒序。样本包含 `done`、`failed` 和 `cancelled`。脚本打开只读连接并在同一读事务中取样。

1. 一次通过率以 `done` 且 `rework_count = 0` 的任务数除以已结束样本数。
2. 平均返工是全部样本的 `rework_count` 均值。失败率是 `failed` 占样本的比例，取消独立计数。
3. 耗时从任务最早的 `executions.started_at` 到终态 `tasks.updated_at`，包含执行之间的等待，排除首次派发前的排队。缺执行记录或时间无效时标为缺失，均值只用可用样本。
4. `coding`、`rework`、`verify`、`review` 分别对已采集且有 `total_tokens` 的步骤求均值。占比除以四环节的已知 Token 总量。逐环节核对可用、`unavailable` 和总量字段缺失的样本数。无分母的指标用 `null` 或“无可用数据”。

## 每两周只读瘦身审计

- 固定样本口径并保存四项快照，对比一次通过率、返工与失败、耗时、Token 占比和用量覆盖率。
- 检查新增规则是否关联真实事故和 ADR，记录受影响路径、实际触发与误伤。核对 Prose 是否先记录了适用边界、验收及回滚，再进入 Code。
- 检查已满 14 天的试用规则。按收益和误伤提出保留、缩小或回滚建议。
- 检查重复门禁、空转步骤、过期兼容配置和高耗低收益环节，列出证据与候选改动。审计仅产出报告，处置走独立变更。

## 增量验货契约上线

先用 `node scripts/optimize-v1-contracts.mjs --dry-run`（或指定 `--db <只读账本路径>`）只读检查契约裁剪与 24 路并发升级方案（所有活跃业务仓及 `adhoc` 调至 24，`proj-e2e-sandbox` 保持 2）。AIGC 的根 build 会经 Web prebuild 构建 Director Desk，因此把它和独立的 Director Desk 安装绑定到同一范围。Web 改动仍跑 Web Vitest，根或共享改动和守卫档仍覆盖完整 build。艾豆现有 API 契约只跑 typecheck/build，补丁为 `apps/api/test/*.test.ts` 配置按新增文件执行的 Vitest runner。

审批后从最新只读账本用 `--output <已存在的私有目录>` 生成契约请求体与 `concurrency-updates.json`，核对差异。为含已知失败基线的 AIGC 请求补齐 `approval.by` 和 `approval.reason`，再使用现有受认证的 `PUT /api/projects/<id>/contract` 与 `POST /api/projects/<id>/concurrency` 提交变更。应用前保留旧契约与旧并发值用于回退。

单次本地验货内的并行组由 `KERNEL_VERIFY_PARALLEL_MAX=2` 控制。可选设置 `KERNEL_VERIFY_PNPM_SNAPSHOT` 为由运维发布的只读目录。子目录按 `<platform>-<arch>-<Node版本>/<基线commit>` 命名，包含在同一平台对该基线执行冻结无脚本安装生成的根和各子包 `node_modules`，保留相对链接与工作区布局。仅发布完整、可迁移、不会嵌入基线工作区源码的安装快照。内核复制或写时复制到验货导出，依赖输入变化、快照缺失或无效时照常安装。

### ADR-14 配置、监测与维护窗口

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `KERNEL_VERIFY_MAX_CONCURRENT` | 4 | 快重合计全局上限，范围 1..16 |
| `KERNEL_VERIFY_MAX_PER_PROJECT_HEAVY` | 1 | 单仓重验槽，正整数。未设置时读取旧 `KERNEL_VERIFY_MAX_PER_PROJECT` |
| `KERNEL_VERIFY_MAX_PER_PROJECT_FAST` | 1 | 单仓快验槽，0 恢复共用重槽 |
| `KERNEL_EXPRESS_MAX_PER_PROJECT` | 1 | 同项目未结案急单名额 |
| `KERNEL_EXPRESS_MAX_GLOBAL` | 2 | 全局未结案急单名额，0 关闭急诊溢流、优先派发和冻结 |
| `KERNEL_EXPRESS_AUTO_PRIORITY` | 100 | 请求省略车道时自动尝试急诊的优先级门槛，0 关闭自动映射 |
| `KERNEL_AGING_BOOST_MINUTES` | 60 | 普通任务从创建起达到该时长进入老单优先组 |

- `/health.verifyLimits` 提供 `global`、`perProject`、`perProjectHeavy` 和 `perProjectFast`。兼容值 `perProject` 等于重验槽，旧键 `maxConcurrentVerify` 和 `maxConcurrentVerifyPerProject` 继续返回。
- `/health.expressLimits` 提供 `maxPerProject`、`maxGlobal`、`autoPriority`、`agingBoostMinutes`、`reserved`、`active` 和 `activeByProject`。占槽详情见冲突的 `activeExpressTasks`。确认替换时重发请求并设 `demoteActiveExpress: true`，核对旧工位仍在运行。
- 排查验证争用时对照 `verifyLane`、`verifyQueueWaitMs` 和全局额度。重验排队且无在途重验时，下一可用的最后一个全局槽保留给重验。急诊风险升档优先拿重槽，命令超时从启动时计算。
- 一键降级在维护窗口完成。等待在途派发和验货收敛，将服务环境设为 `KERNEL_EXPRESS_MAX_GLOBAL=0`、`KERNEL_VERIFY_MAX_PER_PROJECT_FAST=0`，必要时单独设 `KERNEL_EXPRESS_AUTO_PRIORITY=0`。获批后重启 `AgentKernelWinV2` 载入配置，访问 `/health` 核对 `maxGlobal=0` 和 `perProjectFast=0`。已有车道标签随账本留存。
- 完整回滚在维护窗口对 ADR-14 提交执行 `git revert`，重新构建部署并核对健康、队列和验货命令。SQLite 无需迁移。恢复功能时将开关恢复为维护前的数值，再按同一窗口流程载入并核对。

### ADR-13 云灵快速档灰度

先在隔离环境确认 `test:web` 和 `test:api` 是 Vitest 单次运行脚本，并能转发附加参数及显式文件路径。以下是 `aigc-canvas-studio` 的契约片段。把 `fastArgs` 合入两条现有命令，保留原有 `args`、超时、并行组、安装及其他命令。若原命令配置了 `knownVitestFailures`，两个参数数组都保留 `--reporter={kernel-vitest-reporter}`。

```json
{
  "commands": [
    {
      "file": "pnpm",
      "args": ["run", "test:web"],
      "fastArgs": ["run", "test:web", "--changed={baseCommit}", "--passWithNoTests"],
      "whenPaths": ["apps/web/"]
    },
    {
      "file": "pnpm",
      "args": ["run", "test:api"],
      "fastArgs": ["run", "test:api", "--changed={baseCommit}", "--passWithNoTests"],
      "whenPaths": ["apps/hono-api/"]
    }
  ]
}
```

1. 保存当前 `verifyCommand` 和完整契约为可直接提交的回滚请求体。按上文用受认证的 `PUT /api/projects/aigc-canvas-studio/contract` 应用灰度契约，含失败基线时为变更和回滚分别附审批记录。共享包能影响多个套件时，两条命令都配置对应的 `whenPaths` 或项目级 `alwaysFullPaths`。
2. 先用普通代码改动、样式改动以及独立新增测试各验一单。核对证据中的完整基线 ID、选测报告和新增文件逐项通过记录，再用标准档核对两个原全量脚本。需要整个守卫档覆盖时使用 `v2_guarded`。
3. Windows 原生快速档可从已发布快照或已登记的可信项目检出复用冻结安装。只有任务差异未改依赖输入、可信检出中的依赖清单与导出一致、且锁文件、安装元数据、依赖和链接校验通过时，才会出现 `Reused verified pnpm layout`。锁文件、任意包清单、工作区配置或 npm/pnpm 配置变化，以及不完整布局，均应看到完整的冻结安装。
4. 选测一键回滚使用同一个契约接口提交已保存的旧请求体。依赖复用独立回滚时在维护窗口设置 `KERNEL_VERIFY_PNPM_NATIVE_REUSE=0`，恢复原快照策略。关闭所有复用时一并撤回 `KERNEL_VERIFY_PNPM_SNAPSHOT`。整批代码可在维护窗口回退 ADR-13 提交。
