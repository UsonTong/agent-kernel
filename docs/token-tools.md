# 本机巡检与派发

基线 cd39abf。只提供接入步骤，未编辑或运行线上自动化。Node 22.13+（22 系列），在受信任的固定安装目录运行 pnpm install --ignore-scripts 和 pnpm run build。当前测试工作树不可作为长期安装位置。

## 巡检

本机核对命令如下。只保留调度元数据，不导出提示词。

```powershell
$id = 'f78ac350-e023-4330-933d-abf706a30e5b'
(orca automations show $id --json | ConvertFrom-Json).result.automation | Select-Object enabled,rrule,workspaceMode,reuseSession,executionTargetType,@{n='hasPrecheck';e={$null -ne $_.precheck}}
orca automations edit --help
orca skills get orca-cli --full | Select-String 'precheck'
```

核对时启用、local、existing、每 15 分钟（*/15 * * * *）、不复用会话、无 precheck。Orca 定时运行仅在预检退出 0 时继续，非零、启动错误或超时均 skipped_precheck。手动 Run now 绕过预检。保持调度和原验收不变。仅由获授权的维护者按以下步骤启用。

1. 在固定安装根目录取得 $root，确认自动化账号的 PowerShell 可运行受信任脚本、node.exe 为 22 系列。先跑离线测试。独立运行 powershell.exe -NoProfile -NonInteractive -File .\scripts\token-precheck.ps1 会实际读取本机状态并写私有检查点，42 表示稳定，0 表示唤醒。首次必须唤醒。
2. 在原自动化说明末尾追加下段，替换 ROOT 为固定绝对目录，保留原说明和静默要求。未加确认步骤会持续唤醒。

> 巡检开始时执行 node "ROOT/dist/scripts/token-inspect.js" pending 并在当前会话保存其输出的 UUID，不在报告中转发。完成原巡检、必要的交接和风险处理后，只有确定安全且有该 UUID 才执行 node "ROOT/dist/scripts/token-inspect.js" ack <当时的UUID>。失败、未处理、不确定均不确认，不重取新 UUID 代签。禁止操作设备。

3. 在 PowerShell 7.3+ 的标准原生参数模式执行下列接入命令。先核对本机路径及引号，命令使用绝对路径，不改运行目录或计划。

```powershell
$root = (Get-Location).Path
$guard = 'powershell.exe -NoProfile -NonInteractive -File "' + $root + '\scripts\token-precheck.ps1"'
orca automations edit $id --precheck $guard --precheck-timeout 60
orca automations runs --id $id --json | ConvertFrom-Json | Select-Object -ExpandProperty result | Select-Object -ExpandProperty runs | Select-Object -First 5 status
```

4. 若漏跑、确认不可用或外层命令无法启动，立即用 Orca 界面移除预检并撤掉追加段，按原计划运行。CLI 回滚使用下列命令（Windows PowerShell 5.1 可能丢空参数，可用界面）。再用上方元数据命令验证。需要立即补检时由维护者 Run now。

```powershell
orca automations edit $id --precheck ""
```

内层采集 20 秒、外层 Node 进程 30 秒，只有 42 和 stable 同时成立才跳过。最外层 PowerShell 本身启动失败、执行策略拒绝或 Orca 超时无法由脚本补救。正常检查不调用模型、adb 或设备，不写内核。复用现有客户端鉴权，仅运行时在内存加载 ~/.config/agent-kernel/client.json，限 http://127.0.0.1:7420，不跟随重定向。仅 GET /health、/api/tasks?compact=true、/api/decisions?limit=1000 和 /api/events?limit=1000&afterSeq=…。只在内存处理响应，16 MiB 上限、卡数不符、缺字段、过期、无可信进度等都唤醒。#332 当前执行只允许 progressing 且租约未过期，忽略执行投影中的续租时间。旧基线活动任务保守唤醒。无执行时允许 #332 的空投影。保留 #301 契约审批及验收保护，未改启动恢复、超时、看门狗或账本写路径。

默认上次确认两小时后到期。三个项目必须启用，按各项目四个任务 ID 前缀唯一核对全部 12 个目标。C 或 D 可用不足 10 GiB、进程名或开放卡出现 adb、scrcpy、接单等信号、TCP 5037 监听或任一端连接均持续唤醒。用 .NET 读取本机 TCP 表，不发网络探测。任务标题和静态说明只参与变化检测，忽略采样时刻、任务 updatedAt、租约到期与心跳时间。新事件按序号与摘要跟踪，跳过普通续租，其他事件均要求确认。初次分页读取，后续复核上次事件再增量读取。序列缺口、历史丢失或采集失败都唤醒。仅覆盖可见信号，不探测真实设备、外部业务系统、历史未采样的瞬时变化或任意命令行。关键词可能误报。进程获取失败和缺盘也唤醒。状态只含摘要、事件序号、时间和待确认 UUID，按账号和自动化隔离，以互斥目录和同目录原子替换防止并发覆盖。持续风险使旧确认失效且不推进事件游标，恢复后也需确认，变化或交接到期在确认前反复唤醒。损坏状态或遗留 lock 会持续唤醒，确认无进程使用后将该自动化的状态目录改名留存，下一轮重新建立。

## 共用工具

内核 buildWorkerBrief 和 buildReworkMessage 自动加入短说明，沿原有 worker-start --spec 派发。保持原启动恢复、验收、进度和 COMMIT 协议。跨主机不可见路径时在目标安装工具或用本地重定向。Orca 直接派发可用以下 PowerShell 7 UTF-8 模板，先确认上游成功和说明完整，再由有权限的协调者派发。以下命令未实际派发。

```powershell
$spec = '目标与范围 …。验收命令 …。红线 …。证据与交付 …。'
$brief = $spec | node scripts/token-brief.mjs
if ($LASTEXITCODE -ne 0 -or !$brief) { throw 'brief failed' }
$brief | orca orchestration worker-start --from $mailbox --agent $agent --worktree $worktree --spec-file - --json
```

长命令一次等待至超时并预留清理时间，禁止短轮询或伪造心跳。仅包装可信、无密钥、无原始用户内容、非交互的可执行文件。参数直接传给程序，不解析 shell。Windows 的 cmd 脚本需使用受信任的固定命令。示例在项目根目录执行。

```powershell
node dist/scripts/token-run.js 600000 -- node --test dist/tests/token-tools.test.js dist/tests/token-entry.test.js
$code = $LASTEXITCODE
```

摘要只允许状态、退出码、信号、耗时、大小、运行编号或交接提示，零原文。完整合并日志在 ~/.agent-kernel-logs/<run>/output.log，使用账号私有目录并在 Windows 核对 ACL，按本机留存要求清理。正常透传退出码，超时 124、工具失败 125、启动失败 127、SIGINT 130、SIGTERM 143。支持 KERNEL_CANCEL_STDIN=1 时向 stdin 一次写入 cancel 主动取消。POSIX 杀进程组，Windows taskkill /T /F，外部强杀包装器或脱离的子进程无法保证清理。未替换内核验收器。

只有可信会话计数才给子进程传入 KERNEL_SESSION_TOKENS，未知时省略，禁止根据字符数推算。50K/80K/120K 摘要上限 500/250/120 字符。80K 起同目录生成 handoff.json，含阶段、完成情况、证据、风险、下一步。任务级交接由协调者补充已验证提交、剩余验收和责任人。120K 起仅在协调者明确传 KERNEL_SAFE_POINT=1（无在途写入、租约交接已安排、证据已落盘）且命令成功时建议换会话。无自动换会话或强停。回滚直接派发时移除模板包装，内核按原发布流程撤销本次提交并重建。

## 离线回放

标准 pnpm test 通过 tests/api.test.ts 导入两组回归。可单独运行 pnpm run build 后的 node --test dist/tests/token-tools.test.js dist/tests/token-entry.test.js。21 个模拟时点原计划唤醒 21 次，实测 14 次，7 次稳定跳过。合成成功日志 70,003 字符，摘要 114 字符（耗时位数可变）。入口覆盖缺构建、假 42、真稳定、异常和真实 20 秒超时。仅为离线测量，不代表线上消耗或准确率。
