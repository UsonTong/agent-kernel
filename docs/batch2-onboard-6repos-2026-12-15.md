# 第二批六个业务仓接入与验收（离线阶段）

**六仓离线准备已完成，生产切换待空窗。** 46/46 条契约命令退出 0，2319 项指纹复核一致，18 份档案就绪。艾豆格式与慧印后端存在已批准的失败基线，详见分仓记录。AIGC 队列有 7 项非终态，本批尚未注册和启用，真实探测 0/6，HTTP/MCP 一致性待验。

2026-12-15，上海时间。内核分支 `pilot-aigc-canvas-halo`，起点 `ff5dc04`。六个业务仓均使用 WSL2 ext4 和 `wsl-local`。校验未接入甲方服务器、供应商、微信或外部账号。

**酒店版本差异**。本地 main `74a7e87` 落后缓存 origin/main `1f1c62e28074a8539fcde1264d3b893bc18ad316` 共 32 个提交。按 `msg_f83e585312b3` 仅接入本地 main。待主人批准并快进原仓后重新 sync-baseline、验收与登记。艾豆原仓检出 main `e50138afc7c971c80492c582187f33959c365298`，没有本地 dev，故默认和集成均为 dev，精确回退 `refs/remotes/origin/dev`。

## 离线基线总表

| 项目 | 执行端 | 默认与集成 | 提交 | 命令退出 0 | 指纹 | 跟踪项 |
| --- | --- | --- | --- | ---: | ---: | ---: |
| hotel-booking | wsl-local | main | `74a7e8769bd6bb96d0db70c1b48f343b9a6c5340` | 7/7 | 121 | 442 |
| aidou-ev-platform | wsl-local | dev（origin/dev） | `1cea29da7715943401257d64bce2923d1b8c3a6e` | 17/17 | 1030 | 1374 |
| zhuiji | wsl-local | main | `bcd0cba8aec3f392e40725ae7164828ade83c096` | 6/6 | 635 | 1021 |
| huiyinwanjia | wsl-local | main | `f89344403198157ff6cdc6b6a8290026bcd2c3c1` | 9/9 | 122 | 10516 |
| huiyinwanjia-design | wsl-local | main | `fab71f019d8e89357f9242917e4264238887b75c` | 2/2 | 399 | 420 |
| psd-signage-preview | wsl-local | main | `bde9e93c7473338fefb423f66615c1071bb13f37` | 5/5 | 12 | 52 |

每份 `/srv/kernel/batch2/{id}.sha256` 按路径排序，每行是 SHA-256、两个空格、相对路径和 LF。下面列出清单文件本身的 SHA-256。fp.log 另列每份契约文件的摘要。

| 项目 | 指纹清单 SHA-256 |
| --- | --- |
| hotel-booking | `43eb2adbb3b17abec0998ebb9b6584eaecd72c792e4281bbca18496959a4bdba` |
| aidou-ev-platform | `181dbca9b8d562dcb68b89a6636d21e5f9d1ab79d00fd1e1816973b99d08d638` |
| zhuiji | `62671f262972b2b7a24e63a28add42f030d6b6de25ca1941d80ef3ef37d55411` |
| huiyinwanjia | `4070f8a4c595d73187718233eadc1bd215baa1557f9c6ab73d889c784b5b47ad` |
| huiyinwanjia-design | `30ff5dfa9e7b364b56b61169bec8e43e99a1f6d37ca393b64b06588ce1378362` |
| psd-signage-preview | `2b448a2009b35137788c2e79fdf544a0f24452481394a873caab61dbc0612522` |

## 隔离和验证边界

在 /opt/kernel-pilots/{id} 用 git init 和一次本地 fetch 建独立单分支镜像，不取标签，不递归子模块，不留远端。仅镜像 .git 对 agent、kernel 设置继承 ACL。由 Orca wsl-local 的 repo add 登记精确镜像路径。以 kernel 读取映射并用 git ls-remote 核对来源，初始分支与上表一致。空窗执行 sync-baseline 后会另建 kernel-baseline/<完整提交>。

Windows 根为 `C:/Users/SC990785`。前三仓来源为 orca/{id}/.git。后三仓的 gitfile 经 rev-parse --git-dir 验证，单独挂载 workspaces/.git/modules/{id}，不挂整个父仓。新增 `/etc/systemd/system/agent-kernel-project-origins.service.d/batch2.conf`，与前 10 个原挂载并存。实际挂载点 /var/lib/agent-kernel/origins/{id}，drvfs uid/gid 1001、umask 077，逐仓验证 kernel:kernel 0700、kernel 可写、agent 无法读取 HEAD。未写原仓、切分支、拉远端或改子模块指针。

执行工具和离线缓存位于 `/opt/kernel-pilot-runner/batch2`，正式契约在上一级 {id}.json。依赖准备只下载公开工具及包，禁安装脚本。以 agent 执行同版内核，从 Git 对象独立导出干净目录，使用临时 HOME、`unshare -Urn` 和单独回环接口。艾豆与慧印的临时挂载仅在私有 mount namespace 中生效。Node 22.24.0、Python 3.12.3。只读校验运行记录、逐命令输出尾部保存在 `/srv/kernel/batch2`，详见 {id}.detail、{id}.json。酒店、追迹、设计、PSD 另跑 CLI pilot-check，设计仓最终以 155/155 构建产物复跑，输出字节一致。艾豆和慧印采用与 CLI 相同的 checkProjectBaseline 和 acceptanceContract，保留带输出的完整原始报告，供 pilot-record-baseline 登记。核对镜像提交与洁净状态后，以文件原始字节和 readlink 结果逐项重算。

## 核心安全修复和回归

设计仓的链接 `tools/archive/psd-mockup/viewer3d/node_modules` 指向 `../../3d-preview-demo/node_modules`。目标父目录没有跟踪，原版 VerificationGit.exportTree 在 realpath 处报 ENOENT。按 `msg_c21c9b7fb3a3` 引入可信契约字段 pinnedDependencyLinks，钉住精确路径和目标字节。绑定 120000 blob，SHA-256 为 `c6b324897b49580de9e5186eac71873dd51b1ab9955779ff01efa7bc73a5dc89`。仅允许从链接目录向上回到根内的真实祖先，再下行一个命名目录和 node_modules。预建时检查 realpath、冲突和占用情况，先校验再建空目录，最后创建链接并复核实际路径。未钉住的缺父链接仍拒绝。基线、候选提交和交付复验均强制保护路径及指纹。

新增两项真实 Git 回归，覆盖精确命中、删除、改指、改类型、越界、缺祖父、符号链接祖父、路径占用及未授权链接复用。原断言不变。第一轮新增正例夹具漏建真实祖父，被正确拒绝，补齐夹具后该项通过。另一次全量并发打开 SQLite 的测试报 database is locked。未改并发测试或数据库实现。在 `/srv/kernel/batch2/build` 使用 kernel、Node 22.24.0 和 pnpm 10.34.10，完整重跑 `pnpm install --ignore-scripts` 和 `pnpm run typecheck && pnpm run build && pnpm test`，全部退出 0，155/155，零失败、跳过或取消，见 full.log。

## 分仓离线验收

### hotel-booking

Python 编译、npm run check（50 JS、26 JSON）、冻结离线 npm ci、小程序 119/119、PC Vite 构建、API pytest 和内存库 smoke-layout 八项 HTTP 检查。初跑在 PC 构建前有 4 个静态页测试失败、3 个跳过。改为先 build:pc 并补 openpyxl 后，直接由 tools/run-api.py test 调用 pytest 9.2.0，**787 passed，47 subtests passed，142 warnings**，无跳过。用 pipefail 和通过数核验防止空跑假绿。关闭外网与真实交易。汇智 TMC 禁预热、缓存、预拉，幂等反查 → 下单总闸 → 校验 → 实时验价/试单 → 只提交一次，超时或重复只反查。

### aidou-ev-platform

使用 pnpm 12.14.0。准备时对 1556 项完成供应链策略校验。离线环境逐次要求 pnpm-lock.yaml SHA-256 等于 `49b10ec5ba410163c9a5547e81297a9909e73e3a442cabb1b11f044076257a00`，再执行 --offline --ignore-scripts --frozen-lockfile --trust-lockfile --frozen-store，仅消费已核准锁文件及只读包库。Prisma 6.19.3 的 validate/generate 使用 127.0.0.1:1 占位，不连接实库。全仓 lint、typecheck。Role A 只负责统筹和买家三端，隔离 B/C 目录、后端和共享定义，附件四八项要求写入 PROFILE 和 verifyCommand。

**格式例外**。在两份导出复现 pnpm format:check 退出 1。按 `msg_d42205e6edf3` 锁定 232 个文件，清单 `/opt/kernel-pilot-runner/batch2/aidou-format.txt`，SHA-256 `758c9315dee6dc5e23ec1611c10911858a7f8ed64f8d68602753c7365b7de07e`。format.py 严格检查原命令的退出码、逐行结构、真实路径、数量、摘要和结束行，拒绝未知文件、重复行和异常输出。未执行格式写入。API 初跑 577/578，vehicle-distance-sort.test.ts 的窄筛选用例超时。复验限制 Vitest CPU 亲和性为 0–2，不改原断言、测试命令和超时。

最终六套测试共 1355 项全部通过，shared 96、buyer-uni 401、API 578、admin-pc 173、admin-h5 50、merchant-uni 57。API SWC 360 个文件、PC 后台和 H5 后台 Vite、商家 H5、买家微信小程序五项构建均通过。未执行 MySQL/Redis 集成、迁移、第三方接口或真实发布。

### zhuiji

仅接 orca/zhuiji。服务端、工具及后台静态检查 JS 38、JSON 6、Python 4、Shell 3。better-sqlite3 使用 Node 22 头文件离线编译。server 下 npm test 125/125、smoke:dev 临时 SQLite 通过，admin-web-vue 构建及本地小程序生成通过（touristappid）。tools/npm test 是恒失败占位，未算作测试。未上传、提审、部署、修改已有数据或添加审核期开关。

### huiyinwanjia

根工具初始化临时库。原始种子库出现 deleted_at 缺列，参照仓内 docs/deployment/launch-readiness.md 用独立进程导入 app 执行自带迁移。根目录 unittest 显式传 HW_TEST_SRC_DB，安装本地 Poppler 后 179/179，无跳过。tools/tests 下 Node 42/42。原种子库和漏传环境变量的诊断均不作正式结果。临时数据库副本位于私有命名空间的临时内存盘，源码、初始化库、导出与构建均在 WSL ext4。

**历史失败例外**。迁移后 apps/server/tools/tests/run_all.py 首次 137/240，103 项失败，涉及权限、定价、页面和配送等，已无 deleted_at 异常。按 `msg_c43d435dadf3` 在 `/opt/kernel-pilot-runner/batch2/hui-server.json` 锁定全部 240 个名称及 103 个允许失败的精确名称，SHA-256 `dedd94d1c366099012bf98d3941b135ac824a9692b898f187476df24df8801f7`。hui-server.py 核实逐个结果、失败汇总、退出码和全部用例覆盖，缺项、重复、额外失败、导入或工具异常均拒绝。这两份例外清单均采用固定上限，缩小清单须由受信维护者更新摘要。

完整契约复跑仍为 137 通过、103 已知失败、0 缺项、0 新增失败。根 unittest 和 Node 数量与首次有效运行一致。customer-web 11/11，客户 Vue、admin-web 和 admin1-frontend 构建通过。

### huiyinwanjia-design 与 psd-signage-preview

按 `msg_f83e585312b3` 确认两仓无自动化单测。各自唯一的 npm test 都只是占位，隔离复现退出 1。设计仓静态检查 Python 83、JS 51、CJS 25、JSON 50、Shell 3。归档仅静态验证。执行 `python3 tools/feature-lists/build.py "$HOME/out"` 输出 479 项、12 张分图及 1692×20868 长图。PSD 静态检查 Python 12、JS 15、CJS 4、Shell 2、JSON 2，冻结离线安装，tools/build-studio.sh、tools/build-widget.sh 成功。Playwright 打开本地 Studio 构建文件，等待页面 ready，生成 1440×900 截图，控制台错误与页面异常均为零。没有调用依赖缺失在线模板的脚本。三仓禁止访问 47.114.36.110 和 47.114.52.2:8792/psd2/。

## 外置档案

/srv/kernel/projects/{id} 下 PROFILE、STATE、DECISIONS 三份 Markdown 均由 kernel 写入，六个目录 0700，18 份文件 0600，kernel:kernel。红线与校验要求同步写入外置 PROFILE 和各仓契约的 verifyCommand。已独立核验 18 份文件内容非空、权限和归属。

## 现场交接

**未切换生产。** 09:56:32 只读检查发现 aigc-canvas-studio 有 7 项非终态，1 项 running 并持租约、6 项 queued。运行中任务 `9aacc849-9b36-459a-837a-11019d0558dd`。活跃 plan_requests 为 0。按 `msg_3c5d855bbd4c` 保持服务连续，不处理这些任务。离线准备完成后 10:02:54 再查同一批任务仍为 1 running、6 queued、活跃计划 0，账本 integrity_check=ok，本批项目注册数 0。服务 active。原始记录见 /srv/kernel/batch2/final-gate.log。

* 已准备镜像、Orca 目录登记、16 组挂载和 systemd drop-in。六份契约及 18 份外置文档已落盘。未更改 /srv/kernel/app 或 /srv/kernel/env。本批未执行 VACUUM INTO、重启或本批生产写入，没有本批部署备份、生产基线 seq 或真实探测回执。
* 生产仍为原来的 11 项自动派活，目标 17 项尚未生效。不能把离线通过计作 HTTP/MCP 一致、真实探测或线上 smoke 通过。
* 交接目录为 `/srv/kernel/batch2`。准备的脚本仅用于本机受控切换，切换前先检查线上版本、环境、任务和原仓分支是否变化。若变化，先重新比对。禁止不经检查重放注册或任务命令。

### 空窗待办

1. 以 kernel 执行 gate.py，确认非终态或持租约 tasks 及活跃或持租约 plan_requests 均为零。用 VACUUM INTO 备份并验证 PRAGMA integrity_check=ok。部署前留存现有应用与环境，复核空闲后同步 build 中的 src、tests、dist。env.py origins 应保留原 10 组，增加 6 组 KERNEL_PROJECT_ORIGINS。重启前再次核对 0/0，重启后核对 active、User=kernel，保留 11 项启用状态。
2. 以 kernel 读取服务环境与 /srv/kernel/client.json，使用 api.mjs register 调 POST /api/projects，核对 maxConcurrency=1、allowNewTestsWithSourceChanges=true、backend/test 偏好 Codex、frontend 偏好 Claude，无模型或强度硬编码。逐项执行 sync-baseline 与 pilot-record-baseline --report 对应 .json。核对每项 sourceRef、提交、完整指纹、命令结果和事件。
3. api.mjs 对照 GET /api/projects/:id/memory、MCP get_project_memory 与三份磁盘文件，须 18/18 字节一致。按 probes.sh 中的精确工作区 ID 逐个入队 read_only_probe 并执行 pilot-probe，核对 6 个 execution=completed、passed=true、status=done、文件计数及镜像洁净。不要重复派发已入队任务。
4. 再做 0/0 检查与独立 SQLite 备份、校验。env.py enable 追加 6 项至 17 项。重启前复查，切换后核对启用集合、服务 active，执行 `node dist/src/cli.js smoke --orca --node-version 22.24.0`，要求 9/9。补记 STATE、复核 HTTP/MCP 与原仓，更新报告中的备份路径、真实事件及回执。


## 原仓复核

执行 `git --no-optional-locks status --porcelain`。六个接入仓与原有 halo-sfc、aigc-canvas-studio、yueniu-dk-recorder、project-queue、game1、erp-ai-assistant、x-follow-assistant、threads-follow-assistant、echotone、my-tone-api 均为空。16 仓检出分支及 HEAD 未变，艾豆原仓仍在 main，项目镜像固定 dev。

**另一个追迹工作区保留既有改动**。按 `msg_d42205e6edf3` 仅对 `C:\Users\SC990785\workspaces\zhuiji` 进行要求的只读状态核对，未清理、复制或接入。批准后及结束前两次状态原始输出均为 113 行、3787 字节，SHA-256 同为 `eb4c954e6e548b6598d7ab965e9ae308e157eae4cbe8b9ef841625bf9a96c3a6`。此摘要覆盖 Git 状态输出，不代表逐文件内容校验。

未改 Bot 记忆、路由、模型、SOUL 或全局配置。未切换业务仓分支，未合并或推送。
