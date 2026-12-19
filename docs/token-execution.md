# 执行端批读、测试与增量交接

基于 84250b4a6883732f30105a408b5834bcb1ac86d4。使用 Node 22.13+ 的 22 系列，在可信、固定、执行者可读的内核目录运行 `pnpm install --ignore-scripts` 和 `pnpm run build`。保留 scripts 和 dist 两个目录。工具不修改任务状态，不能代替租约、验收、独立审查或心跳协议。

## 接入与撤回

* 重新构建的内核首次派发与重新派发经 buildWorkerBrief → startWorker → --spec，原会话返工经 buildReworkMessage → sendToDispatch。后者重新携带目标、约束、命令、验收条件、基线和被拒提交。两者都给出本机绝对工具路径。远端无法读到该路径时使用当地可信安装或原有定点命令。已有会话不会自动更新。
* Orca CLI 直接 --spec、--task、--spec-file 和绕开内核的调度不会自动添加指引。已核对 worker-start --help。直接派单前将已审阅的完整原文经脚本送入 --spec-file -，其余参数照旧。以下 PowerShell 7 在生成失败时停止，示例最后一行只供获准派单时执行，本次没有派单。直接派发的返工消息也要经同一脚本包装完整任务与反馈。已带指引的内容无需重复包装。

```powershell
$brief = Get-Content -Raw -Encoding utf8 -LiteralPath $reviewedSpec | node "$kernel/scripts/token-brief.mjs"
if ($LASTEXITCODE -ne 0 -or !$brief) { throw 'brief failed' }
$brief | orca orchestration worker-start --spec-file - @existingOptions
```

* 原始 --task 绑定重试保留原调用，不能改为新建 --spec。没有启用任何线上入口。回滚时恢复旧安装和原直接派单命令，或在独立分支撤回本次提交并重新构建。缓存可按任务 reset，日志按本地保留策略清理。

## 在受信工作树根目录执行

```powershell
'{"task":"demo-43","budget":2500,"requests":[{"file":"src/a.ts","start":10,"end":25},{"file":"src/b.ts","find":"startWorker"},{"file":"src/a.ts","against":"snapshots/a.ts"}]}' | node "$kernel/scripts/token-read.mjs"
node "$kernel/dist/scripts/token-run.js" 900000 -- node --test dist/tests/ops.test.js
```

只提供获准、预先脱敏的文件与命令。工作目录是授权边界，不接受 JSON 指定根目录。禁止不受信任的并发目录替换。读取前逐级拒绝链接、越界、硬链接、隐藏路径、设备、二进制和非白名单扩展，每个文件最多 2 MiB，最多 32 个请求。敏感名和常见凭据特征仅作补充拦截，无法识别任意个人原文。不要把秘密放进请求、文件或命令。日志目录需为用户独享。脚本不上传数据。

按请求顺序返回。行号从 1 开始，end 包含末行，find 为区分大小写的字面子串。budget 计编号正文及换行的 UTF-16 长度，范围 1–32000，状态与 JSON 转义另计。clipped 标示越界或预算不足，next 指向首个未返回行，后续用 start 续读。单行超长须提高预算或局部核查原文。against 返回两个指定快照的公共前后缀之间的变化范围，可能含中间未改行，换行差异可看摘要。普通读的 changedOrRemovedSeenLines 仅统计上版已看行在原位置的变化或删除。内容指纹变化即重新读；same 与 skipped 区分未变与已返回。错误返回 1 和相应条目的 error，批次无效返回 2。失败后修复再读。

~/.agent-kernel-reads 按工作树实路径和 task 隔离，仅存路径摘要、文件及行摘要和行号。每次重算内容哈希。任务 ID 必须唯一。cold、invalid、reset 都会重新读。saved=false 表示本次状态未持久化（含超过 256 KiB），用 reset:true 开始新的小批次。并发同一作用域最后写入覆盖，可导致重复返回。独立复核始终用新 task 或 force:true。

长测试一次等待，stdout 仅结束时给 JSON。每 60 秒 stderr 输出时长和日志字节，不能作为有效工作进度或续租凭证。~/.agent-kernel-logs/<run>/output.log 完整保留合并输出，result.json 记录原 code、signal 和首个候选错误行 firstError。候选来自英文关键字，可能误报或为空，须在本地核对该行附近及最终错误。原退出码透传，超时 124、中断 130、取消 143、启动失败 127。设置 KERNEL_CANCEL_STDIN=1 后可写入 cancel，也可用 SIGTERM。超时与取消尝试终止进程树，不能保证回收已脱离的进程。

交接示例 `{"base":"…","head":"…","changed":["src/a.ts:16"],"checks":[{"run":"run-xxxxxx","status":17,"firstError":802}],"risks":["失败待修"],"next":["复核差异并重跑原验收"]}`。保留原任务全文与验收，接手者核对真实提交和文件，自行执行验收，禁止凭摘要放行。

## 离线对照与实测

从 git archive 导出 84250b4 到独立临时目录，安装并构建两版。以下命令从 B 的根目录运行，输出目录须不存在。第二行会产生真实模型用量，只在已授权时使用。第三个参数为已安装的 Codex Node CLI 入口。

```powershell
node scripts/token-compare.mjs $base $offlineOutput
node scripts/token-meter.mjs $base $meterOutput "$env:APPDATA/npm/node_modules/@openai/codex/bin/codex.js"
```

2026-12-19，Windows、Node 22.23.5、pnpm 12.25.1、Codex CLI 0.179.0。原生 exec --ephemeral，显式 gpt-6.3-astra、medium、standard、workspace-write。四个新会话，共用同一套合成样本、目标、工具权限与模拟限制，顺序 direct A/B、kernel B/A。direct A 为直接裸派单，B 经 token-brief；kernel 使用两版实际构造的 brief，保留指引开销。未发真实业务任务。样本运行后补充了未用于实测的 against 快照比较。原生事件未提供服务端实际路由或每个模型请求 ID，无法独立核实模型往返次数。每个 session 只计一次 turn.completed，工具次数按完成的 exec 计，字符按 command_execution.aggregated_output 的 UTF-16 长度计。输入包含缓存，输出包含推理，均不重复相加。

| 样本 | 输入 | 缓存 | 未缓存 | 输出 | 总量 | 工具 | 回传字符 | 总量节省率 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| direct A | 42538 | 37735 | 4803 | 466 | 43004 | 2 | 479 | — |
| direct B | 59366 | 53778 | 5588 | 618 | 59984 | 3 | 1413 | −39.48% |
| kernel A | 59937 | 54126 | 5811 | 647 | 60584 | 3 | 923 | — |
| kernel B | 45567 | 39596 | 5971 | 540 | 46107 | 2 | 1423 | 23.90% |
| A 合计 | 102475 | 91861 | 10614 | 1113 | 103588 | 5 | 1402 | — |
| B 合计 | 104933 | 93374 | 11559 | 1158 | 106091 | 5 | 2836 | −2.42% |

四组都核对到第 217 行 a 保持 437、b 从 437 变为 822，测试退出 0 和 17，第 802 行 fixture.ts:67，均交接待核事项。该源码位置来自模拟错误文本。原始计量事件与交接见 [token-evidence](token-evidence/)。加权节省率按 1−ΣB/ΣA。小样本整体退化，直接组基线已经定点查询，B 多一次工具且交接更长。无法推断长期节省、订阅额度或历史调用是否无效。

固定无模型脚本另测全读与定点批读、重复读、变更、强制复核、长日志正常/故意失败/超时/取消。A/B 均得到 0、17、124、143 和失败行 20002，合成日志同位置。进程启动 12→8，回传字符 37890→1716。此项没有模型调用或 Token 计量，不能代替上述实测。

本地附证目录为执行工作树的 `.test-tmp-proof/`（忽略，不随 git 传递）。worker.patch 是模型采样时的代码差异，SHA-256 为 79E3DF80272AA554C3AEEDFD556F7B7058C11A41872A7AEBBA8E5C302E45ADBA。meter 保存四个会话原始 CLI 输出，comparison 保存脚本输出与退出码。用四个 thread_id 仅查本机 CC Switch proxy_request_logs 对应 session_id，未匹配到请求，故未用时间邻近的请求代填。

本分支 pnpm run typecheck、pnpm run build、pnpm test 均退出 0，230 通过、6 跳过。Windows PowerShell 默认 Restricted 会阻止既有预检测试启动；首次输出保留在 test.log，重跑仅对子进程设置 PSExecutionPolicyPreference=RemoteSigned，见 final-*.log 和对应 .rc。联合验证用独立导出副本，分别应用 cd39abf 到 2f0d0f6eb76fcfe4b98275dfbdb69d392b260b64 和 f181c57895c285db22490c8b993ebdaa693dd236 的完整差异，再应用本分支代码，日志见 joint-*.log。
联合副本重跑完整套件退出 0，254 通过、6 跳过、0 失败，见 joint-clean-test.log。
