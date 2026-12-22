# 阶段 C1 一脑多端执行层验收

2026-12-14，上海时间。内核分支 `pilot-aigc-canvas-halo`，基于 `e80224d`。WSL2 上保留一个调度器和一份生产账本。Windows 端执行了真实编码、离线验收和跨模型审查。业务仓只做基线验证和只读探测，写码与分支回写使用独立临时仓。

## 目标配置与运行边界

- 在原迁移事务中按列检查，幂等补齐 `projects.execution_environment`、`projects.orca_repo` 和 `executions.execution_environment`。保留 v2 的迁移历史，旧项目和旧执行默认 `wsl-local`。首次写入执行时保存实际环境，后续同一执行的更新不覆盖它。复验沿用旧执行的环境。任务、执行、判定和交付仍由 TaskStateMachine 校验租约后写入。
- `POST /api/projects` 与 MCP `register_project` 可指定目标。切换时使用 `PUT /api/projects/<id>/target`，例如 `{"execution_environment":"win-local","orca_repo":"id:568bacaa-3d70-4571-b5de-34441e4514da"}`。MCP `update_project_target` 另传 projectId。项目列表、健康接口和 `kernel_status` 返回各项目目标。切回 WSL 时仅传 `{"execution_environment":"wsl-local"}` 清除 Windows 选择器。
- 远端选择器支持 id 和 name。内核用配置中的 Windows 原仓路径核对 Orca repo，名称按 displayName 解析，最终传精确 ID。派活前从原仓 .git 同步本地集成分支，Windows 用该提交的完整 OID 创建 new-top-level 工作区，跳过 setup。读取实际工作区分支，兼容 Orca 的用户名前缀。各端独立保存邮箱，按执行快照查 worker、追踪 handedOnTo、收信、回复、返工、检查卡死、停止及释放。
- WSL 从原仓 .git 读取任务分支并按 OID 导入镜像。先检查祖先关系、敏感文件、旧测试 SHA-256 和测试特判，再在 Windows 将同一提交的 Git blob 导出到临时目录。允许新增随源码交付且有运行证据的测试，不允许修改旧测试。审查仅用 claude、antigravity、codex，按此顺序排除作者与不可用候选。审查不通过不能交付。复查分支头后，在租约内仅创建 `kernel/<taskId>`，已有异名提交冲突时拒绝覆盖。无合并、无推送。
- 适用范围是 WSL 与同一 Windows 宿主机。新 Windows 目标需要独立的 Orca 配对、原仓 .git 映射、可用邮箱和受信任的验收工具链。干净导出隔离了工作区，执行进程仍使用 Windows 账号权限。只为可信项目配置验收命令。

## 配对与部署复现

Windows 在默认 NAT 网关地址生成 Orca 配对，配对信息仅经内存管道交给 WSL 的 kernel 用户，未授权桌面控制。WSL CLI 1.4.304，`win-local` 运行时 1.4.309，端点为网关 172.19.240.1 的 TCP 6768。配对后及部署后 `orca-ide status --environment win-local --json` 均为 ready、reachable=true，repo list 可见本机仓库。未调整防火墙或全局网络设置。宿主重启后若 `orca.win-local` 报错，先比较 WSL 默认网关与已保存端点，再核对 Orca 状态和端口。该诊断独立于 `orca.capabilities` 的 WSL 检查。

`/srv/kernel/env` 中 `KERNEL_WINDOWS_TARGETS` 按环境名映射 WindowsConfig。Windows 在 `%LOCALAPPDATA%\agent-kernel-c1` 使用相同编译产物、package.json、锁文件和 `pnpm install --prod --frozen-lockfile --ignore-scripts`。entry 指向 dist/src/verify/windows-entry.js，mailboxWorktree 使用 agent-kernel 本机主工作区的精确 ID。distro 为 Ubuntu-24.04，exchange 为 `/var/lib/agent-kernel/win-jobs`，kernel 持有，专用目录 ACL 允许默认 WSL 用户 sc 通过 UNC 访问本次作业。每次只将入口与作业目录参数传给 Orca 终端，命令契约和返回值使用独立 JSON 文件，结果原子改名，结束后关闭终端、删除交换目录与 Windows 导出。未向服务账号开放整块 C 盘。

Windows Node 22.23.5，javaHome 使用 Eclipse Adoptium JDK 21.0.13.10002-hotspot，androidHome 为用户目录下 AppData/Local/Android/Sdk，gradleHome 为用户目录下 .gradle。验收进程使用临时 HOME、USERPROFILE、TEMP 和 TMP，HOST 固定 127.0.0.1。Gradle 9.3.1 使用本机缓存。未修改全局 Codex 或 Bot 模型配置。

## halo-sfc 基线与生产回传

本地 `main` 固定为 `0fb8823f5fed79f08a74817a8824aedc6accfd3b`。生产账本 seq 1788 改目标，1789 更新契约，1790 同步 main，1791 登记干净基线和 22 项 SHA-256。对照升级前备份，原 6 条 halo 任务及原账本全部事件的 EXCEPT 差异均为 0。未切换或合并其他分支。没有访问真机、ADB 或业务服务器。

先在 Windows 使用 checkProjectBaseline，再由 WSL 的 WindowsRunner 经 win-local 从生产契约复跑。两次均为独立干净导出，8 条命令全部退出 0。原始配置及证据保存在 `/srv/kernel/c1-pilot/{config,report,remote-result}.json`。

| 检查 | Windows 复跑证据 |
| --- | --- |
| apps/android-client 下 `gradlew.bat testDebugUnitTest --rerun-tasks --offline --no-daemon -Pkotlin.compiler.execution.strategy=in-process` | BUILD SUCCESSFUL，26/26 tasks executed |
| 同目录 `gradlew.bat assembleDebug --offline --no-daemon -Pkotlin.compiler.execution.strategy=in-process` | BUILD SUCCESSFUL，37 tasks，17 executed、20 up-to-date |
| Node 读取 JUnit XML 并检查调试 APK | 10 类，64 项通过，0 failures、0 errors、0 skipped，APK 非空。此数来自指定 main 的实际 XML |
| `node --check control-server/server.js` 及 `node --check control-server/test_server.js` | 0 / 0 |
| Node 解析页面内联脚本及 Git Bash 对 gradlew 做 -n 检查 | 0 / 0 |
| `node control-server/test_server.js` | ALL_CONTROL_SERVER_TESTS_PASSED |

生产任务 `probe-halo-win-c1-20261214` 使用 `read_only_probe`，Codex 在指定 Windows 主工作区仅计数。seq 1792 入队，1793 认领，1794–1796 记录执行及运行状态，1797–1799 记录 completed、回传、done。run `run_a6e15e8725d2`、dispatch `ctx_b628628614e1`、回执 `msg_5748a767e6c4`。前后 main、HEAD 和干净状态一致，66 个跟踪文件，passed=true，1/1 回传。

## 临时仓全自动闭环

Windows 临时仓 `%TEMP%\ak-win-e2e-6fc5a1cd` 仅含 add.js 和 add.test.js。独立 WSL 沙箱使用真实 Ledger、KernelApiService、Autopilot、OrcaAdapter、WindowsRunner 与原仓 .git 临时挂载。初次 c1-add-01 因 Orca 给分支添加用户名而触发提问，经决策卡答复后完成。修正派活说明，再用独立账本执行 c1-add-02。下表只列第二轮，决策卡数 0，无人工介入。

| 沙箱 seq | 证据 |
| --- | --- |
| 1–8 | 注册、入队、认领和派活，Codex，run `run_a78b49761eea`，dispatch `ctx_ca5c7beef86b` |
| 9–19 | 进展、worker_done 回收、开始验收，工作分支 `agent-kernel/ak-c1-add-02-1` |
| 20–21 | Claude `ctx_3a826344df76` 未返回可用判定，自动切换 Antigravity `ctx_b670fe8e93de`，只读回复 REVIEW_DECISION=APPROVE |
| 22–25 | verdict=verified，执行 completed，任务 done，task.completed 的 delivery 与 Windows 原仓分支一致 |

基线 main 保持 `c668295b15d2f1572206190c839185b98fb64cf1`。交付 `kernel/c1-add-02` 指向 `4dde6f88429f455de6cc5498e7dd85e0cb2d7edd`。仅 add.js 变更 +1/−1。原仓干净，基线与交付的 add.test.js Git blob SHA-256 均为 `0c44ca6c74eeaf8b0f885bcf0d254345ae2e4e30601e8e830ce90fbe5c9b032c`。Windows 干净目录 `node --test add.test.js` 退出 0，1/1，0 失败、0 跳过。六项验收检查均 passed。

清理时两个 worker 工作区分别经 Orca worktree rm 确认 removed，project setup-delete 移除注册，repo list 和 project setups 均无该条目。卸载沙箱 .git 映射，删除临时仓、工作区目录、沙箱账本及中间运行脚本。生产账本无 c1-add 任务，交换目录为空。

## 上线与最终检查

WSL2 ext4 干净目录 `/srv/kernel/c1-final-QSnpSs`，Node 22.24.0，pnpm 10.34.10。`pnpm install --frozen-lockfile --ignore-scripts`、`pnpm run typecheck`、`pnpm run build`、`pnpm test` 退出码均为 0。原 121 项，新增 7 项，共 128/128，0 fail、0 skip、0 cancelled。覆盖存量迁移、HTTP/MCP、按执行追踪接棒、远端交付与防篡改、断连诊断、真实 displayName 字段及分支前缀。未修改原断言。

每次部署和重启前确认非终态或持租约任务数 0。历史沙箱 task-e2e-1 有一条旧 running 执行，任务已 done、无租约，执行 fencing token 1 已落后于任务的 6，Orca 报 succeeded，保留原记录。每次用 VACUUM INTO 生成备份并核验 PRAGMA integrity_check=ok。

| 操作 | 备份路径 |
| --- | --- |
| 首次部署 | `/srv/kernel/backups/c1-app-20261214-223208.sqlite` |
| 首次重启 | `/srv/kernel/backups/c1-restart-20261214-223208.sqlite` |
| 补充名称解析和探测校验后部署 | `/srv/kernel/backups/c1-final-app-20261214-223639.sqlite` |
| 最终重启 | `/srv/kernel/backups/c1-final-restart-20261214-223640.sqlite` |
| 同步本记录 | `/srv/kernel/backups/c1-docs-20261214.sqlite` |

`/srv/kernel/app` 的 src、tests、dist 与干净构建逐目录 diff 一致。服务 agent-kernel.service 为 active。以 kernel 身份载入服务环境并指定 AGENT_KERNEL_CLIENT_CONFIG=/srv/kernel/client.json，`node dist/src/cli.js smoke --orca --node-version 22.24.0` 退出 0。ledger.integrity、ledger.wal、ledger.backup_restore、http.health、mcp.initialize、mcp.tools_list、orca.capabilities、orca.win-local 和 cli.node.version 全通过。MCP 两个查询均返回 5 个 wsl-local 及 1 个 win-local。

`KERNEL_AUTOPILOT_PROJECTS=proj-e2e-sandbox,aigc-canvas-studio,yueniu-dk-recorder,project-queue,game1,halo-sfc`。下列 Windows 原仓均使用 git --no-optional-locks status --porcelain 核查，输出为空。

| 原仓 | 分支 | HEAD |
| --- | --- | --- |
| halo-sfc | main | 0fb8823 |
| aigc-canvas-studio | main | ec610c7 |
| yueniu-dk-recorder | main | ae2139a |
| project-queue | master | 5cd2306 |
| game1 | main | a977782 |
