# 第一批五仓接入与生产验收

2026-12-15，上海时间。内核工作区 `nudibranch`，分支 `pilot-aigc-canvas-halo`，起点 `f51f9294ce981859727bb2ca160d2a41dce45602`。

**五个项目全部在 wsl-local 启用。** 干净导出共 32 条命令通过，已登记并独立重算 350 项 SHA-256。真实只读探测 5/5 回传并结案。Threads 使用批准的限定 Node 套件，未通过的全量诊断单列如下。未执行任何业务交付、外部登录、线上探活或部署。

## 集成提交与账本

五个 Windows 原仓均在本地 `main`，镜像、登记及探测均逐仓匹配该分支。前三仓核对了上游默认分支、AGENTS.md 和 Bot 只读档案。ERP 另有根 README。X、Threads 根目录无 README。两个语气仓均有 README、pyproject.toml、uv.lock 与测试，无根 AGENTS.md。echotone 有 origin/main，my-tone-api 只有本地 main。二者提交相同，独立建镜像、映射、档案和任务。

| 项目 | main HEAD | 执行端 | 命令通过 | SHA-256 | 注册 / 同步 / 基线 seq |
| --- | --- | --- | ---: | ---: | --- |
| erp-ai-assistant | `19f898f9da6e362c330a1faa3677eaa340066c9f` | wsl-local | 9/9 | 147 | 2001 / 2006 / 2007 |
| x-follow-assistant | `1dbc5ef94d52b3edc2abb21a7a73669196277006` | wsl-local | 8/8 | 21 | 2002 / 2008 / 2009 |
| threads-follow-assistant | `e8b41649cac46751171d29ebf56b7e4e575929f1` | wsl-local | 7/7 | 152 | 2003 / 2010 / 2011 |
| echotone | `d055628810e88ea4e521051ba6de7365070729dd` | wsl-local | 4/4 | 15 | 2004 / 2012 / 2013 |
| my-tone-api | `d055628810e88ea4e521051ba6de7365070729dd` | wsl-local | 4/4 | 15 | 2005 / 2014 / 2015 |

WSL2 Ubuntu 24.04，ext4。以 `git clone --no-local --single-branch --no-tags -b main` 建立 root 持有的 `/opt/kernel-pilots/<id>`，移除 origin，给 kernel、agent 设置 .git ACL 及继承权限。Orca 登记 wsl-local 精确路径。原仓只有 .git 通过 drvfs 映射到 `/var/lib/agent-kernel/origins/<id>`，仅 kernel 可读写，已验证 agent 读不到 HEAD。沿用交付所需 uid/gid 1001、umask 077。持久配置在 `/etc/systemd/system/agent-kernel-project-origins.service.d/batch1.conf`，原五组挂载和 KERNEL_PROJECT_ORIGINS 保留。本批 ERP 在用户目录 projects 下，其他四仓在 orca 下。

由 `POST /api/projects` 注册，maxConcurrency=1、allowNewTestsWithSourceChanges=true、pilotSince=2026-12-15。沿用 backend/test 偏好 Codex、frontend 偏好 Claude，无固定模型或强度。五次 `sync-baseline` 均以本地 refs/heads/main 同步到 kernel-baseline/<HEAD>。五次 `pilot-check` 与 `pilot-record-baseline` 均退出 0，生产 `pilot.baseline_checked` 事件的命令、指纹和成功状态逐项核对。保护旧测试、夹具、工具与配置。新测试仍须提供内核可识别的逐文件通过证据，隔离包装器内的通用命令退出 0 本身不能证明新文件已执行。

## 离线验收

工具目录 `/opt/kernel-pilot-runner/batch1`。准备阶段从锁文件缓存 npm、pnpm 依赖，禁安装脚本。补齐 uv 0.13.15、PowerShell 7.6.9、imageio-ffmpeg 0.8.2 中的 FFmpeg 9.0.2，以及 Python 3.12.3 隔离环境 xenv、tenv、eenv，包含对应 pytest、Hatchling 1.33.0 或 PyYAML 6.0.5。工具及缓存由 root 持有。Node 22.24.0、pnpm 10.34.10。以 agent 运行同版内核，导出 Git 对象到临时目录，独立 HOME，每条命令用 `unshare -Urn` 仅启用回环。只读模拟业务交互，仅依赖准备联网下载工具和包。

完整契约在 `/opt/kernel-pilot-runner/<id>.json`。证据在 `/srv/kernel/batch1/<id>.json`、`<id>.detail`、`<id>.probe`，分别对应 CLI 基线、独立复验输出尾部和真实回执。可按下列方式在 ext4 工具目录复跑单仓，无需生产令牌。

```sh
cd /opt/kernel-pilot-runner/batch1
runuser -u agent -- env -i PATH=/usr/bin:/usr/sbin:/bin HOME=/home/agent LANG=C.UTF-8 \
  node dist/src/cli.js pilot-check --config ../erp-ai-assistant.json
```

### 小灵 ERP

Python 32、JS/MJS 5、Shell 2、PowerShell 1 及 TOML 和锁文件静态通过。pnpm 离线冻结安装复用 348 个包，`pnpm run build` 构建 Web 与 Gateway，两个子项目各自 `tsc --noEmit`。使用 tsx loader、Node 测试并发 2，Web 122/122（含 Chromium 96 CSS 产物校验）、Gateway 83/83，均无跳过。voice 的 `uv lock --check --offline`、`bench/compare.py rep-baseline rep-final`、`bench/final_report.py` 只检查已有报告。未访问正式版、演示服务、真机、声纹、语音模型或客户数据。

初始工具目录试验因上级 package.json 不可读、缺 ffmpeg 和并发超时失败，未生成 CSS 时有一项跳过。改为内核独立临时导出、补齐工具并降低测试并发后全部通过。

### X 关注助手

Python 31、TOML 3、uv.lock、CJS、HTML 内嵌脚本、PowerShell 2 静态通过。`node --test apps/web/tests/test_batch_delete_ui.cjs` 3/3，`python -B -m pytest -p no:cacheprovider -q` 35/35，`apps/web/tests/acceptance.py` 11 场景 24/24。Web 与模拟 CLI 分别离线构建 sdist 和 wheel。只使用临时库和模拟数据。

### Threads 关注助手

按批准消息 `msg_b1a20af9b0ca`，检查全部 JS 146、Python 53、PowerShell 23、Shell 7。根和 frontend 离线 npm ci，禁安装脚本。Node 执行 tests 下 core、action-timings、follower-export 三个 .test.cjs，共 32/32。Python 执行 `unittest discover -s tests -p '*_test.py' -v`，25/25。用 `npm --prefix <目录> run build -- --outDir <临时目录>` 分别构建 frontend 与 deployment/windows-array/ui。首次通过根脚本转发丢失 --outDir，直接调用两个子项目后均通过。

**未纳入正式通过范围**。全量 Node 限时诊断报告 408 项，386 过、17 失败、3 取消、2 跳过，外层 timeout 返回 124。两份独立干净导出均确认 creator-location-evidence.test.cjs 第 3 行找不到 outputs/threads-creators-20261020/collect-locations.cjs，同目录的 collect-content.cjs 也未跟踪。windows-native-cli 和 windows-native-console 测试还缺 tmp/windows-native 下的 cli.cjs、phone-console.cjs 产物。其他报错含超时、共享账本及发现记录调用失败，未逐一认定为源码缺陷。保留诊断 `/srv/kernel/batch1/diagnostics/thn.log`。不执行浏览器、Docker 生命周期、部署安装、真实账号、客户机、代理池或设备操作。旧测试全部在指纹清单中，未放宽任何断言。

### echotone 与 my-tone-api

两个独立导出各自检查 Python 23、pyproject.toml 和 uv.lock。分别执行离线锁检查、`PYTHONPATH=src RETRIEVER_EMBED_BACKEND=tfidf python -B -m pytest -p no:cacheprovider -q` 和离线 uv build。每仓 52/52，均得到 echotone 0.1.0 的 sdist、wheel。未导入真实语料或调用在线模型。

## 内核安全修复与回归

- Threads 提交含 `deployment/windows-array/ui/node_modules → ../../../frontend/node_modules`。安装前原导出器 realpath 报 ENOENT。按 `msg_96efa34cffbb`，在创建任何链接前，仅为指向缺失 node_modules 的仓内相对链接预建空目录。父目录须已存在、为真实目录且 realpath 严格位于导出根下。保留原有词法和最终 realpath 检查。新增正反用例覆盖绝对路径、越界、缺父目录、其他悬空目标、导出根和外部链接父目录。
- ERP 的 librechat 为未初始化 gitlink，原导出器在 blob 读取时报错。按 `msg_5841a206f35f` 新增可信契约字段 pinnedGitlinks，仅本仓配置 `librechat` 对应完整 OID `4700c44eb77c142b4f9f8b87476924f22890eb39`。对齐精确路径、160000 类型和 40 位 OID 后仅建空目录，不联网拉取。拒绝未授权、新增、删除、替换、指针变更与 .gitmodules 修改。指针用小写 OID 的 ASCII 字节（无换行）计算 SHA-256，结果 `0fcbf1ffa4420a2f55eedf46333e6cbaef66c4511a94698fe9b31b998b873f0d`，.gitmodules 为 `a5e26432543a56e9d45391e64276b246cdb5f122441c9aa359aa4e98ea4ad037`。新增真实 Git 正反测试。未修改已有断言。
- 在 WSL ext4 `/srv/kernel/batch1/build` 以 kernel 执行 `pnpm install --ignore-scripts`，再执行 `pnpm run typecheck && pnpm run build && pnpm test`。两轮分别为 152/152 和 153/153，全部退出 0，无失败和跳过。部署后 src、tests、dist 与构建目录逐目录 diff 一致。

## 档案与只读探测

`/srv/kernel/projects/<id>/{PROFILE,STATE,DECISIONS}.md` 共 15 份，归属 kernel:kernel，目录 0700、文件 0600。注册后和开启自动派活后均用 `GET /api/projects/:id/memory` 与 MCP `tools/call get_project_memory` 对照磁盘 UTF-8 字节。追加结案记录后复核 15/15 一致。

`POST /api/tasks` 使用 `{"kind":"read_only_probe","category":"test"}`，任务 ID 为 `probe-<项目 ID>-20261215`。以 kernel 执行 pilot-probe，传入 wsl-local 的精确镜像工作区 ID。每仓一次 Codex 派工，execution=completed、passed=true、任务 done 且无租约。跟踪数与 `git ls-files -z` 逐仓一致，镜像含忽略项的状态为空。下表事件依次为入队、运行记录、回执、结案。

| 项目 | run | dispatch | receipt | 事件 seq | 跟踪项 |
| --- | --- | --- | --- | --- | ---: |
| erp-ai-assistant | run_2a6c918bdfa8 | ctx_421e7a2764b0 | msg_8ded649e82f1 | 2016 / 2019 / 2022 / 2023 | 294 |
| x-follow-assistant | run_250e97c7fd7a | ctx_d3aa502ae44c | msg_712beba75474 | 2024 / 2027 / 2030 / 2031 | 64 |
| threads-follow-assistant | run_ccf4d5705ce3 | ctx_9e8215e61dab | msg_02fc8ab54dda | 2032 / 2035 / 2038 / 2039 | 347 |
| echotone | run_ab5b9ec3065d | ctx_037527731874 | msg_ad33d8501dbc | 2040 / 2043 / 2046 / 2047 | 31 |
| my-tone-api | run_f6904c57df48 | ctx_2722740fb9c4 | msg_ada905f4f3f3 | 2048 / 2051 / 2054 / 2055 | 31 |

## 切换与复核

project-queue 任务 `e0769b29-608d-486a-9fee-058123c026ac` 初查 verifying，09:00:00 自然 done 并释放租约，请求 `b9f61c72-ea01-4913-afb0-e68a5c6b8a62` 为 planned。镜像、离线验收、建档期间未重启。两次切换均用只读 SQLite 查询 tasks 中非 done/failed/cancelled 或仍有租约的行，及 plan_requests 中 queued/planning 或仍有租约的行。备份前后、改环境及重启前均为 0/0。备份由 kernel 执行 VACUUM INTO，两个文件 PRAGMA integrity_check 均为 ok。部署前备份的 events 与现账本按 EXCEPT 对比，原事件缺失或变更 0 条。

| 时间 | 操作 | 备份 | 最大 seq |
| --- | --- | --- | ---: |
| 09:12:02 | 同步批准的内核修复和 origins，保留 6 项派活 | `/srv/kernel/backups/batch1-deploy-20261215-091202.sqlite` | 1998 |
| 09:13:39 | 五次探测结案后扩至 11 项 | `/srv/kernel/backups/batch1-enable-20261215-091339.sqlite` | 2055 |

`KERNEL_AUTOPILOT_PROJECTS=proj-e2e-sandbox,aigc-canvas-studio,yueniu-dk-recorder,project-queue,game1,halo-sfc,erp-ai-assistant,x-follow-assistant,threads-follow-assistant,echotone,my-tone-api`。HTTP 项目列表中启用集合与该配置一致。服务 User=kernel，`systemctl is-active agent-kernel.service` 返回 active。以 kernel 载入服务环境和 /srv/kernel/client.json 运行 `node dist/src/cli.js smoke --orca --node-version 22.24.0`，退出 0。ledger.integrity、ledger.wal、ledger.backup_restore、http.health、mcp.initialize、mcp.tools_list、orca.capabilities、orca.win-local、cli.node.version 共 9/9 通过。

清理依赖准备目录后，五仓重新运行 pilot-check，输出与首次成功报告逐字节一致。本批五个 Windows 原仓及下列原有五仓均在操作前后执行 `git --no-optional-locks status --porcelain`，输出全空，分支与 HEAD 不变。

| 原有仓 | 分支 | HEAD |
| --- | --- | --- |
| halo-sfc | main | `0fb8823f5fed79f08a74817a8824aedc6accfd3b` |
| aigc-canvas-studio | main | `ec610c78de33689eebe0f4b4f8b8abaa2b9f3ca6` |
| yueniu-dk-recorder | main | `ae2139acc0d9e5639a3dec91c06deb9fae7c7794` |
| project-queue | master | `5cd2306e23ed9c158321adce77d09b32851bd3f1` |
| game1 | main | `a97778286c9eae6c5ba88ec14d7c979ca8eb4db4` |

未修改 Bot 档案、模型或全局配置。未合并、推送或修改业务原仓。
