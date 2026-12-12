# 阶段 3.1 试点记录

试点从 2026-12-12 开始，按北京时间统计。AIGC 的默认分支为 `main`，日常集成走 `dev` 和 PR。Halo 的默认及集成分支为 `main`。预跑使用独立检出。

## 2026-12-12 基线预跑

| 项目与提交 | 命令 | 结果 |
| --- | --- | --- |
| AIGC `origin/dev` · `d1d26d2b673c07df49c12a195da894cc01b7bcb0` | `pnpm install --frozen-lockfile --ignore-scripts`、`npm --prefix apps/director-desk ci --ignore-scripts`、用 `.github/workflows/quality-gate.yml` 的公开 Vite 环境配置运行 `pnpm run build` | WSL2 ext4，均退出 0。用唯一临时 HOME 避免 Director Desk 的隐私检查把运行账号名识别为本机私有词。 |
| 同上 | `pnpm test` | 退出 1，web 套件 2037 通过、2 失败、1 跳过。根脚本提前退出，API 与 agents 套件未运行。日志在 WSL2 `/tmp/aigc-kernel-pilot-ci-test.log`。 |
| Halo `main` · `aa76d453dc517e00d4afc9b705f3c6f72ca1e23b` | `gradlew.bat testDebugUnitTest --rerun-tasks --offline`、`gradlew.bat assembleDebug --offline`、`node control-server/test_server.js` | Windows 独立检出，均退出 0。Android 9 个测试类、59 项测试，失败、错误和跳过均为 0。 |
| 同上 | `gradlew.bat lintDebug --offline` | 排除在契约之外。补测退出 1，与仓库 `AGENTS.md` 已记录的环境问题一致，`:app:generateDebugAndroidTestLintModel` 所需 `androidx.arch.core:core-runtime:2.1.0` 缺少离线缓存。 |

AIGC 只允许以下两个 Vitest 失败，标识由仓库相对路径和完整测试名组成。

| 路径 | 完整测试名 |
| --- | --- |
| `apps/web/src/canvas/videoWorkflowCanvasTemplate.test.ts` | `author nodes receive their Skill guidance every author artifact type is declared in artifact-preload of one of its required Skills` |
| `apps/web/src/ui/AddNodePanel.test.tsx` | `AddNodePanel admin workflow catalog merges creation and media nodes into one creation category` |

首条失败来自 `chapter-sequence-agent` 产物类型缺少对应 Skill 的 `artifact-preload` 声明。第二条失败来自找不到名称匹配 `创作 9` 的按钮。AIGC 契约逐个运行 `pnpm test` 定义的 Web、API、agents 三个子脚本，以便 Web 退出 1 时仍执行其余两个套件。忽略安装脚本后，API 用仓库的 `prisma:generate` 命令生成客户端。

内核用 Vitest 完成报告比较失败集合。已知测试必须实际运行，套件错误、缺报告和新增失败均阻断验收。登记集成分支检查或发布经过验收的集成时，通过的已知测试自动移出清单，变更写入 `project.test_baseline_shrunk`。只读探测单独验证 Orca 的派发、回传和结案，验收结果始终保留原始命令退出码。

## 操作入口

- 用 `POST /api/projects` 注册 `contract`、`routes`、`pilotSince` 和 `maxConcurrency: 1`。`spec.category` 为 `backend`、`test` 或 `frontend`。两个试点都将后端和测试路由到 Codex `gpt-6.2-sol` / `high`，前端路由到 Claude。
- 用 `pilot-check --config <项目配置>` 在无账本访问权的账号下生成基线报告，再用内核账号执行 `pilot-record-baseline --project <项目 ID> --report <报告>`。Halo 使用已有的 Windows 离线 Android 工具链，Windows 检出和 WSL2 镜像使用同一 Git 提交。
- 用 `POST /api/tasks` 排入 `spec.kind=read_only_probe` 的任务，再执行 `pilot-probe --task <任务 ID> --worktree <Orca 镜像检出 ID>`。工位返回跟踪文件数，内核核对 Git 后持久化回执。两个 Orca 镜像均在 WSL2 的 `/opt/kernel-pilots`，由 root 持有。

试点统计由 `weekly-report` 从账本按天生成。回传率按派发日期归属，同一派发收到 `worker_done` 后计入。丢单使用对账确认的 `reconciled_lost`，误删使用 `pilot-incident` 登记，假完成复用现有 `falsified` 判定。零派发日显示无样本。部署后的定时简报路径为 `/srv/kernel/reports/weekly-latest.md`。
