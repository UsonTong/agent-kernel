# 阶段 B 首批 Linux 私有仓接入记录

2026-12-14，上海时间。分支 `pilot-aigc-canvas-halo`。阶段 A 提交 `a7662cab7b5c89f044e4dd3cad19690e0737b960` 收口 12 个文件（+653 / −50）。沙箱审查仍待账号所有者处理 Antigravity 协议。

**三个项目基线均合格，三次真实只读探测全部回传并结案。** project-queue 有一项获批的已有失败，录制器因缺少平台缓存跳过三项。探测只验证派发、回收、跟踪文件计数与工作区清洁性，未进行业务修改或交付写入。

## 生产账本

| 项目 | 默认及集成分支 | 基线 HEAD | 注册 / 同步 / 基线 seq | SHA-256 数 | pilot-check / pilot-record-baseline |
| --- | --- | --- | --- | ---: | --- |
| yueniu-dk-recorder | main | `ae2139acc0d9e5639a3dec91c06deb9fae7c7794` | 1768 / 1769 / 1770 | 62 | 0 / 0 |
| project-queue | master | `5cd2306e23ed9c158321adce77d09b32851bd3f1` | 1745 / 1746 / 1747 | 10 | 0 / 0 |
| game1 | main | `a97778286c9eae6c5ba88ec14d7c979ca8eb4db4` | 1756 / 1757 / 1758 | 86 | 0 / 0 |

以 `POST /api/projects` 注册，`maxConcurrency=1`，`pilotSince=2026-12-14`，`allowNewTestsWithSourceChanges=true`。沿用现网软偏好，backend/test 为 Codex，frontend 为 Claude，不固定模型和推理强度。旧测试与验证配置受指纹保护。三份契约在 `/opt/kernel-pilot-runner/<项目>.json`，完整命令、参数与指纹在对应的 `pilot.baseline_checked` 事件。登记前逐一对照镜像文件重算 SHA-256，共 158 项。

以 `POST /api/tasks` 入队，spec 为 `{"kind":"read_only_probe","category":"test"}`。以 kernel 身份运行 `pilot-probe`，指定 wsl-local 的精确 worktree ID。下表依次记录入队、派工运行、回传、结案事件。三次均为 Codex，execution 为 completed，退出码 0，`passed=true`，回传率 100%。

| taskId | runId | dispatchId | receiptId | 事件 seq | 跟踪文件 | 状态 |
| --- | --- | --- | --- | --- | ---: | --- |
| probe-yueniu-dk-recorder-20261214 | run_8c4a82459978 | ctx_0eef09897ab6 | msg_0b7080068cca | 1771 / 1774 / 1777 / 1778 | 174 | done |
| probe-project-queue-20261214 | run_14faf6b5b03c | ctx_ef7d531fbb3d | msg_f6e49544838c | 1748 / 1751 / 1754 / 1755 | 19 | done |
| probe-game1-20261214 | run_5d4961b73f43 | ctx_4cf0fe2cb670 | msg_43460b9fdbd5 | 1759 / 1762 / 1765 / 1766 | 1634 | done |

## 干净验收

使用与线上相同的 dist，在 ext4 以 agent 执行 `pilot-check --config <契约>`。每次从集成提交导出至临时目录，隔离 HOME。工具目录 T 为 `/opt/kernel-pilot-runner/stage32`。三个项目均显式保护 CI、Agent 和编辑器配置、Git 配置文件、依赖清单及锁文件，另自动识别测试、夹具和辅助文件。

### yueniu-dk-recorder

遵循根目录及 `apps/recorder/AGENTS.md`。额外保护 tests、config、deploy、数据和输出路径、Compose、requirements 及 webapp 的 pnpm、Vite、PostCSS、Tailwind 配置。使用 Python 3.12.3 隔离 venv（without-pip），从随仓 wheels 离线解包 openpyxl 3.1.5 和 et-xmlfile 2.0.0。未接入线上服务、账户或数据。

| 工作目录 | 命令 | 退出码及结果 |
| --- | --- | --- |
| apps/recorder | Python 对 dkrec、tools、tests 下所有 .py 逐一 `compile(..., 'exec')` | 0，94 个文件 |
| apps/recorder | `unshare -Urn` 中仅开启 lo，运行 `python -m unittest discover -s tests -v` | 0，234 项，231 过，test_platform 缓存缺失跳过 3 项，含 fcntl 的 test_safe_io 全部 9 项通过 |
| apps/recorder | `node --check web/app.js`、`node --check web/market.js`、`bash -n tools/run_scan.sh` | 0 / 0 / 0 |
| docs/release | `sha256sum -c SHA256SUMS` | 0，2 个散列通过 |
| apps/recorder/webapp | `corepack pnpm@10.24.0 install --frozen-lockfile`、`corepack pnpm@10.24.0 run build` | 0 / 0，esbuild postinstall 通过，Vite 5.4.21 转换 2238 个模块 |

禁写 pyc，将 DKREC_DATA_DIR、DKREC_OUTPUT_DIR、DKREC_ALERT_DB、DKREC_ALERT_LOG 和 DKREC_ALERT_XLSX 设为本次临时路径，前端禁用 Corepack 自动写版本。首次 pilot-check 在依赖安装时退出 1，没有登记。相同契约重新导出诊断和正式重跑均通过，未放宽基线。

### project-queue

根目录没有 AGENTS.md 或 package.json，按 README、tsconfig.json 和插件清单执行。额外保护 orca-plugin.json、tsconfig.json、src/test-fixture.ts 和生成测试入口目录。WSL server-only 缺少插件测试和类型资源，在 T 下单独复制 Orca 1.4.304 CLI 和本机 Orca 随附的插件运行时与类型文件，未修改系统 Orca。按批准消息 `msg_4b24b1087590`，仅在该隔离副本的 orca-testing.d.ts 增加 `doesNotMatch(value: string, pattern: RegExp, message?: string): void`。与原仓本机生成的类型目录比较，只有这一行差异，解决 26 处 TS2339。

| 命令 | 退出码及结果 |
| --- | --- |
| `node $T/1.4.304/orcad/out/cli/index.js plugin types . --json` | 0 |
| `node $T/typescript/bin/tsc --noEmit` | 0，TypeScript 5.9.3 |
| `/opt/orca-server/current/bin/orca-ide plugin validate . --json` | 0，v0.6.1 |
| `node -e` 递归枚举 src 下全部 .test.ts，为每个文件在干净副本的 kernel-entrypoints 生成单独的 .test.js 导入入口 | 0，5 个入口，供内核 Node 报告器核对文件覆盖 |
| `node --test --import $T/resources/plugins/declarative/orca-test-register.mjs 'kernel-entrypoints/*.test.js'` | 原始 1，61 项，60 过，1 项已知失败，0 新增，0 跳过，内核判定通过 |

两份独立导出用隔离 CLI 执行 `plugin test . --json` 均复现相同失败。唯一批准项为 `src/worker.test.ts` 的「Windows 下优先定位 resources/bin/orca.exe 且同步失败时底栏不误报已清空」。模拟 win32 时仍使用 Linux 的 dirname/join，返回 orca。按精确文件与完整标题登记 nodeTestBaseline，只减不增。未改代码或测试断言。

### game1

依照 AGENTS.md 和 docs/development/workspace.md，在根 npm workspace 用 Node 22.24.0、npm 10.9.9 执行。保护 apps/mini/tests、apps/godot/tests、mini 的构建脚本、tools、工程及混淆配置、Godot 工程与导出配置。

- `npm ci --ignore-scripts --no-audit --no-fund` 退出 0。
- `npm test` 退出 0，12551 项检查，0 失败，旧整理报告中的 podium 失败未复现。
- `npm run build` 退出 0，抖音和 Web 包生成成功。未调用微信开发者工具、登录、预览、上传或提审。

## 生产切换与复核

WSL2 ext4 的 `/opt/kernel-pilots/<项目>` 为 root 持有的独立单分支克隆，已移除克隆来源，按既有镜像授予 kernel 与 agent Git 元数据 ACL。原仓仅向 kernel 映射 .git，`/etc/systemd/system/agent-kernel-project-origins.service.d/stage32.conf` 增补三组 drvfs 挂载与卸载。保留旧映射，通过 `KERNEL_PROJECT_ORIGINS` 配置 `/var/lib/agent-kernel/origins/<项目>`，其中 project-queue 在 Windows 用户目录的 projects 下，其余在 orca 下。三次 `sync-baseline --project <项目>` 均退出 0，源为本地 refs/heads 下对应集成分支，镜像固定引用为 kernel-baseline/<HEAD>。

切换前核对非终态或持租约任务数为 0。以下备份均用 `VACUUM INTO` 生成，`PRAGMA integrity_check` 返回 ok。

| 时点 | /srv/kernel/backups/ 下的文件 | 最大 seq |
| --- | --- | ---: |
| 注册前 | ledger-stage32-pre-20261214-220713.sqlite | 1744 |
| 重启前 | ledger-stage32-restart-20261214-221026.sqlite | 1778 |
| 同步文档前 | ledger-stage32-docs-20261214-221046.sqlite | 1780 |

`KERNEL_AUTOPILOT_PROJECTS=proj-e2e-sandbox,aigc-canvas-studio,yueniu-dk-recorder,project-queue,game1`。重启后经 HTTP 复核上述五项启用，halo-sfc 为 false，项目和 6 条历史任务保留，待 C1 接入 win-local。

- 阶段 A 在 `/tmp/agent-kernel-32.Bsjphryx` 以 kernel 使用 Node v22.24.0、pnpm 10.34.10。依次运行 `pnpm install --frozen-lockfile --ignore-scripts`、`pnpm run typecheck`、`pnpm run build`、`pnpm test` 均退出 0，121 过，0 失败，0 跳过。src、tests 与构建 dist 和生产逐文件一致。
- `systemctl is-active agent-kernel.service` 为 active。加载服务环境和客户端配置后，`node dist/src/cli.js smoke --orca --node-version 22.24.0` 退出 0，账本完整性、WAL、备份恢复、HTTP、两项 MCP、Orca 和 Node 版本共 8/8 通过。
- 三个镜像含忽略项的状态为空。三个新仓及 aigc-canvas-studio、halo-sfc 的 Windows 原仓 `git status --porcelain` 前后均为空，分支和 HEAD 不变。未合并、推送或修改全局模型配置。
