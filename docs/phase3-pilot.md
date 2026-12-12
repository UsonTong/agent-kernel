# 阶段 3.1 试点记录

试点从 2026-12-12 开始，按北京时间统计。AIGC 的默认分支为 `main`，日常集成走 `dev` 和 PR。Halo 的默认及集成分支为 `main`。预跑使用独立检出。

## 2026-12-12 基线预跑

| 项目与提交 | 命令 | 结果 |
| --- | --- | --- |
| AIGC `origin/dev` · `d1d26d2b673c07df49c12a195da894cc01b7bcb0` | `pnpm install --frozen-lockfile --ignore-scripts`、`npm --prefix apps/director-desk ci --ignore-scripts`、用 `.github/workflows/quality-gate.yml` 的公开 Vite 环境配置运行 `pnpm run build` | WSL2 ext4，均退出 0。用唯一临时 HOME 避免 Director Desk 的隐私检查把运行账号名识别为本机私有词。 |
| 同上 | `pnpm test` | 退出 1，web 套件 2037 通过、2 失败、1 跳过。根脚本提前退出，API 与 agents 套件未运行。日志在 WSL2 `/tmp/aigc-kernel-pilot-ci-test.log`。 |
| Halo `main` · `aa76d453dc517e00d4afc9b705f3c6f72ca1e23b` | `gradlew.bat testDebugUnitTest --rerun-tasks --offline`、`gradlew.bat assembleDebug --offline`、`node control-server/test_server.js` | Windows 独立检出，均退出 0。Android 9 个测试类、59 项测试，失败、错误和跳过均为 0。 |
| 同上 | `gradlew.bat lintDebug --offline` | 排除在契约之外。补测退出 1，与仓库 `AGENTS.md` 已记录的环境问题一致，`:app:generateDebugAndroidTestLintModel` 所需 `androidx.arch.core:core-runtime:2.1.0` 缺少离线缓存。 |

## Halo 的 WSL 验收与 Windows 补验

WSL 内核的契约运行 Node 服务端源码和测试文件的语法检查、浏览器内联脚本的语法检查、Gradle 启动脚本的 Bash 语法检查，以及控制服务的本机回环测试。项目经理在 Windows 的独立检出上补跑 Android 调试构建、原有 59 个单测和任何新增单测，并安排真机验收。验收报告分别记录提交号、退出码、JUnit 用例统计、APK 产物和真机结果。

原契约中的两条 Windows Gradle 命令均以 `powershell.exe -NoLogo -NoProfile -NonInteractive -Command` 从 `apps/android-client` 执行，超时均为 600 秒。原命令正文如下，两条命令各自设置同样的三个环境变量并传回 Gradle 退出码。

```powershell
$env:JAVA_HOME='C:/Program Files/Eclipse Adoptium/jdk-21.0.13.10002-hotspot'
$env:ANDROID_HOME='C:/Users/SC990785/AppData/Local/Android/Sdk'
$env:GRADLE_USER_HOME='C:/Users/SC990785/.gradle'
& .\gradlew.bat testDebugUnitTest --rerun-tasks --offline --no-daemon '-Pkotlin.compiler.execution.strategy=in-process'
exit $LASTEXITCODE
```

```powershell
$env:JAVA_HOME='C:/Program Files/Eclipse Adoptium/jdk-21.0.13.10002-hotspot'
$env:ANDROID_HOME='C:/Users/SC990785/AppData/Local/Android/Sdk'
$env:GRADLE_USER_HOME='C:/Users/SC990785/.gradle'
& .\gradlew.bat assembleDebug --offline --no-daemon '-Pkotlin.compiler.execution.strategy=in-process'
exit $LASTEXITCODE
```

原 Node 回环测试也用 PowerShell 启动，超时 30 秒。

```powershell
powershell.exe -NoLogo -NoProfile -NonInteractive -Command '$env:HOST=''127.0.0.1''; node control-server/test_server.js; exit $LASTEXITCODE'
```

Halo 本机 Node 测试直接调用同一测试文件。测试使用随机本地端口，Node 服务默认只绑定 `127.0.0.1`。内核验收证据同时记录 WSL 自动检查的结果和 `externalVerification` 待补验清单。
本机 JVM 测试源码根 `apps/android-client/app/src/test/java` 和 `apps/android-client/app/src/test/kotlin` 登记在 `externalTestDirectories`。这些目录下新增的测试由审查员先检查源码，由项目经理在 Windows 运行。经决策卡批准交付时，事件会列出待运行的测试文件。

## AIGC 一次性批准的基线

2026-12-12 在同一提交上复核。Windows 使用独立 Git 副本、Node 22.23.5 和 pnpm 10.8.1。安装锁定依赖后执行 `pnpm --filter @tapcanvas/api prisma:generate`、`pnpm run build:agents`、`pnpm run test:agents` 和 `pnpm run test:api --pool=forks --minWorkers=1 --maxWorkers=2`。Windows 默认 Vitest 提前退出的问题见项目 `AGENTS.md`。WSL2 仍用默认的测试并发和超时设置。

Windows 和 WSL2 都复现了 2 项部署顺序、2 项负载均衡配置、5 项视频拓扑、3 项缺少真实 `profiles.json` 的 API 失败，以及 1 项 agents Skill 预加载断言失败。固定提交中没有 `apps/agents-cli/skills/tapcanvas-video-workflow/profiles/profiles.json`，没有补造数据。Windows 符号链接权限错误与临时文件 I/O 超时均不列入基线。仅 API 启用 `vitestTmpfs`，每次运行在 WSL2 的 `/dev/shm` 下独立创建临时目录。

首次批准 Web 2 项，复核后批准 API 12 项和 agents 1 项。下表记录初始上限，当前有效清单以账本项目契约为准。每项由仓库相对路径和完整测试名共同确定。

| 路径 | 完整测试名 |
| --- | --- |
| `apps/web/src/canvas/videoWorkflowCanvasTemplate.test.ts` | `author nodes receive their Skill guidance every author artifact type is declared in artifact-preload of one of its required Skills` |
| `apps/web/src/ui/AddNodePanel.test.tsx` | `AddNodePanel admin workflow catalog merges creation and media nodes into one creation category` |
| `apps/hono-api/src/modules/internal/inprocess-worker-topology.test.ts` | `background worker deployment ownership deployment waits for queue readiness and every standard startup removes the retired profile container` |
| `apps/hono-api/src/modules/internal/inprocess-worker-topology.test.ts` | `background worker deployment ownership waits for the previous workflow owner before starting the replacement worker` |
| `apps/hono-api/src/modules/storyboard/profile-library.service.test.ts` | `profile-library 真实 profiles.json 守护 每档 styleTone 必须 ∈ 合法枚举(防 toProfileDto 静默接受非法 tone)` |
| `apps/hono-api/src/modules/storyboard/profile-library.service.test.ts` | `profile-library 真实 profiles.json 守护 default 档保持 styleTone='' (未命中→等价现状的零回归根因，绝不可设具体 tone)` |
| `apps/hono-api/src/modules/storyboard/profile-library.service.test.ts` | `profile-library 真实 profiles.json 守护 fashion 档已加入且字段完整(P0-4)` |
| `apps/hono-api/src/modules/task/agents-bridge-lb-config.test.ts` | `agents bridge load-balancer contract gives every agents bridge replica a stable internal TapCanvas callback base` |
| `apps/hono-api/src/modules/task/agents-bridge-lb-config.test.ts` | `agents bridge load-balancer contract persists the canonical Agent runtime database across container replacement and replicas` |
| `apps/hono-api/src/modules/task/video-atomic-workflow-projection.test.ts` | `video atomic workflow projection projects the canonical fifteen operations with independent prompt-only outputs` |
| `apps/hono-api/src/modules/task/video-atomic-workflow-projection.test.ts` | `video atomic workflow projection keeps submission receipts separate from video result assets` |
| `apps/hono-api/src/modules/task/video-atomic-workflow-projection.test.ts` | `video atomic workflow projection projects a missing asset frontier as waiting without fabricating generated media` |
| `apps/hono-api/src/modules/task/video-atomic-workflow-projection.test.ts` | `video atomic workflow projection projects media readiness evidence instead of treating a persisted result as complete` |
| `apps/hono-api/src/modules/task/video-atomic-workflow-projection.test.ts` | `video atomic workflow projection surfaces corrupt persisted payloads as node errors without hiding the artifact` |
| `apps/agents-cli/dist/bridge/skill-preload.test.js` | `bundled v135 Skills load complete contracts for the chapter and Clip artifacts` |

首条失败来自 `chapter-sequence-agent` 产物类型缺少对应 Skill 的 `artifact-preload` 声明。第二条失败来自找不到名称匹配 `创作 9` 的按钮。AIGC 契约逐个运行 `pnpm test` 定义的 Web、API、agents 三个子脚本，以便 Web 退出 1 时仍执行其余两个套件。忽略安装脚本后，API 用仓库的 `prisma:generate` 命令生成客户端。

内核用 Vitest 和 Node.js 的原生完成报告比较失败集合。agents 还核对 `apps/agents-cli/dist` 下每个 `*.test.js` 的执行记录。已知测试必须实际运行，套件错误、缺报告和新增失败均阻断验收。登记集成分支检查或发布经过验收的集成时，通过的已知测试自动移出清单，变更写入 `project.test_baseline_shrunk`。只读探测单独验证 Orca 的派发、回传和结案，验收结果始终保留原始命令退出码。

## 操作入口

- 用 `POST /api/projects` 注册 `contract`、`routes`、`pilotSince` 和 `maxConcurrency: 1`。`spec.category` 为 `backend`、`test` 或 `frontend`。两个试点都将后端和测试路由到 Codex `gpt-6.2-sol` / `high`，前端路由到 Claude。
- 仅在获得批准后，用本机 `pilot-initialize-suites --config <项目配置> --approval <批准记录>` 为尚无基线的套件一次性登记清单，写入 `project.test_baseline_initialized`。已初始化的清单即使缩减为空也不能由此命令重新登记。
- 对配置了原仓库的项目，先用 `sync-baseline --project <项目 ID>` 导入当前集成提交。输出的 `branch` 是精确指向该提交的 WSL 镜像引用，`seq` 对应 `project.baseline_synced`。把 `branch` 作为配置的 `defaultBranch`，使用登记的验收契约，以无账本访问权的账号执行 `pilot-check --config <项目配置>`。然后用内核账号和服务的 `KERNEL_PROJECT_ORIGINS` 执行 `pilot-record-baseline --project <项目 ID> --report <报告>`。登记时复核原仓库集成引用和镜像中的对应提交。所有验收命令和测试报告都通过才缩减清单，`project.test_baseline_shrunk` 列出移除项，`pilot.baseline_checked` 保留报告和实际退出码。Halo 的 Android 验收由项目经理在 Windows 补验。
- 用 `POST /api/tasks` 排入 `spec.kind=read_only_probe` 的任务，再执行 `pilot-probe --task <任务 ID> --worktree <Orca 镜像检出 ID>`。工位返回跟踪文件数，内核核对 Git 后持久化回执。两个 Orca 镜像均在 WSL2 的 `/opt/kernel-pilots`，由 root 持有。

试点统计由 `weekly-report` 从账本按天生成。回传率按派发日期归属，同一派发收到 `worker_done` 后计入。丢单使用对账确认的 `reconciled_lost`，误删使用 `pilot-incident` 登记，假完成复用现有 `falsified` 判定。零派发日显示无样本。部署后的定时简报路径为 `/srv/kernel/reports/weekly-latest.md`。

### 集成基线复查的自动化边界

如果这次只准备移除一个已知失败，给 `pilot-record-baseline` 同时传入 `--retire-file <仓库相对文件>` 和 `--retire-title <完整测试名>`。内核仍记录完整验收结果，并在缩减事件里列出其他已通过却按本次范围保留的条目。

同步只导入 Git 对象和固定提交引用。长期自动化宜将新集成提交排给独立的低权限验收进程，按项目和提交去重，并在结果入账前复核当前集成引用以及契约。记录端只移除已实际执行并通过的既有条目，保留缺报告、超时或新增失败时的原清单。AIGC 全套需要安装依赖并运行 Web、API 和 agents 测试，这类作业应在派活循环之外执行。当前仍用上述两步验收与登记流程，宿主需要为自动运行配置独立身份和报告传递。
