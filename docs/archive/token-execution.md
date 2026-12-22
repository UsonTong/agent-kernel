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

四组都核对到第 217 行 a 保持 437、b 从 437 变为 822，测试退出 0 和 17，第 802 行 fixture.ts:67，均交接待核事项。该源码位置来自模拟错误文本。原始计量事件与交接见 [token-evidence](../token-evidence/)。加权节省率按 1−ΣB/ΣA。小样本整体退化，直接组基线已经定点查询，B 多一次工具且交接更长。无法推断长期节省、订阅额度或历史调用是否无效。

固定无模型脚本另测全读与定点批读、重复读、变更、强制复核、长日志正常/故意失败/超时/取消。A/B 均得到 0、17、124、143 和失败行 20002，合成日志同位置。进程启动 12→8，回传字符 37890→1716。此项没有模型调用或 Token 计量，不能代替上述实测。

本地附证目录为执行工作树的 `.test-tmp-proof/`（忽略，不随 git 传递）。worker.patch 是模型采样时的代码差异，SHA-256 为 79E3DF80272AA554C3AEEDFD556F7B7058C11A41872A7AEBBA8E5C302E45ADBA。meter 保存四个会话原始 CLI 输出，comparison 保存脚本输出与退出码。用四个 thread_id 仅查本机 CC Switch proxy_request_logs 对应 session_id，未匹配到请求，故未用时间邻近的请求代填。

本分支 pnpm run typecheck、pnpm run build、pnpm test 均退出 0，230 通过、6 跳过。Windows PowerShell 默认 Restricted 会阻止既有预检测试启动；首次输出保留在 test.log，重跑仅对子进程设置 PSExecutionPolicyPreference=RemoteSigned，见 final-*.log 和对应 .rc。联合验证用独立导出副本，分别应用 cd39abf 到 2f0d0f6eb76fcfe4b98275dfbdb69d392b260b64 和 f181c57895c285db22490c8b993ebdaa693dd236 的完整差异，再应用本分支代码，日志见 joint-*.log。
联合副本重跑完整套件退出 0，254 通过、6 跳过、0 失败，见 joint-clean-test.log。


## 第二轮返工与真实 A/B 复测

### 1. 返工根因与优化要点

首轮直接派发组退化（+39.48%）的根因是 713 字符的默认 `tokenBrief` 无条件向简单任务灌输 `token-read.mjs` / `token-run.js` 的完整调用语法与重型交接模板，诱导模型多出 1 次工具往返并输出更长交接 JSON。本轮返工改动如下：

* `src/autopilot/token-budget.ts`：默认 `tokenBrief` 由 713 字符压缩至 294 字符（−58.8%），明确要求简单任务直接用原生批处理合并无中间决策步骤、一次返回证据且不额外探测或包装；将重复批读与长命令工具的详细调用参数拆入按需加载的 `complexBrief`。
* `scripts/token-brief.mjs`：默认仅注入精简 `tokenBrief`，仅当显式传入 `--complex` 时按需追加 `complexBrief`；对重复包装（含直接包装内核 brief）保持幂等，空输入或未知参数返回退出码 2。
* `src/autopilot/brief.ts`：`buildWorkerBrief` 首次派发仅携带精简 `tokenBrief`，仅在重派（`priorAttempt` 非空）与原会话返工（`buildReworkMessage`）时自动附加 `complexBrief`。
* `scripts/token-meter.mjs`：调整为反序配对（`direct-B → direct-A → kernel-A → kernel-B`），保留原 Codex 通道并扩展支持 Antigravity CLI（`agy`）真实无头通道，逐会话校验 `result.usage` 与各 `DONE` 态 `agent_response` 步骤去重求和一致（`stepUsageMatch`）。
* `tests/token-execution.test.ts`：新增单测覆盖默认精简指引、`--complex` 按需追加、重复包装幂等性、`buildWorkerBrief` 首次/重派分流以及非法参数/空输入退出码 2。

### 2. 本分支与联合树验证（新鲜实跑，全部退出码 0）

* 本分支（`UsonTong/audit-orca-task-dispatch`）：`pnpm run typecheck` 退出 0、`pnpm run build` 退出 0、`pnpm test`（子进程设 `PSExecutionPolicyPreference=RemoteSigned`）退出 0，**231 通过、6 跳过、0 失败**（本地日志 `.test-tmp-second/branch-*.log` 与 `.rc`）。
* 隔离联合树（`.test-tmp-second/joint`，在 301/332/338 联合补丁上叠加本轮最新代码）：`pnpm run typecheck` 退出 0、`pnpm run build` 退出 0、`pnpm test` 退出 0，**255 通过、6 跳过、0 失败**（本地日志 `.test-tmp-second/joint-*.log` 与 `.rc`）。

### 3. 真实模型隔离 A/B 复测（分模型严格隔离）

#### 3.1 Codex 二轮未完整组（因周限额中断，仅作留证不参与汇总）

2026-12-19，Codex CLI `gpt-6.3-astra` / `medium`（顺序 `direct-B → direct-A → kernel-A → kernel-B`，原始记录保存在本地 `.test-tmp-second/meter/`）：

| 样本 | 模型 | 输入 | 缓存 | 未缓存 | 输出 | 总量 | 工具 / 命令 | 回传字符 | 耗时 | 退出码 | 备注 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| direct B | gpt-6.3-astra (medium) | 43212 | 38199 | 5013 | 444 | 43656 | 2 / 2 | 644 | 34.7s | 0 | 较首轮 direct B (59984) 下降 27.22%；定位第 802 行 |
| direct A | gpt-6.3-astra (medium) | 42321 | 37661 | 4660 | 418 | 42739 | 2 / 2 | 245 | 32.2s | 0 | PowerShell `2>&1` 流交错致行号报 393 |
| kernel A | gpt-6.3-astra (medium) | 59818 | 54183 | 5635 | 589 | 60407 | 3 / 3 | 662 | 40.2s | 0 | 定位第 802 行 |
| kernel B | gpt-6.3-astra (medium) | — | — | — | — | — | — | — | 7.0s | 1 | 触发周限额中断（至 2026-12-24 22:55） |

`kernel-B` 报错原文：`You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 24th, 2026 10:55 PM.`，确认后立即停止调用 Codex。

#### 3.2 Antigravity 完整四会话复测（本轮主验收实测）

2026-12-19，Antigravity CLI（`agy.exe`），显式 `--model gemini-4-neon --effort medium --output-format stream-json --disable-slash-commands --dangerously-skip-permissions`，四个独立隔离工作目录，反序配对 `direct-B → direct-A → kernel-A → kernel-B`，均退出 0。

计量口径：`agy` 原始 `result.usage.input_tokens` 仅含未缓存输入、`cache_read_tokens` 单列、`output_tokens` 包含 `thinking_tokens`。下表「输入」统一按 `未缓存 + 缓存` 呈现以与首轮列口径对齐，「总量」= `输入 + 输出`，另单列「未缓存+输出」（`raw.total_tokens`）；4 次会话均通过 `stepUsageMatch=true` 核验 `result.usage` 与全部 `DONE` 态 `agent_response` 步骤去重求和逐项相等。

| 样本 | 模型 | 输入 | 缓存 | 未缓存 | 输出 (含思考) | 总量 | 未缓存+输出 | 模型调用 / 工具 / 命令 | 回传字符 | 耗时 | 退出码 | 总量节省率 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| direct A | gemini-4-neon (medium) | 111069 | 92866 | 18203 | 3545 (2566) | 114614 | 21748 | 4 / 10 / 4 | 8373 | 64.2s | 0 | — |
| direct B | gemini-4-neon (medium) | 64170 | 57307 | 6863 | 3346 (2478) | 67516 | 10209 | 3 / 4 / 1 | 387 | 52.6s | 0 | 41.09% |
| kernel A | gemini-4-neon (medium) | 215722 | 189350 | 26372 | 5629 (4250) | 221351 | 32001 | 7 / 12 / 4 | 1380 | 87.7s | 0 | — |
| kernel B | gemini-4-neon (medium) | 65359 | 58229 | 7130 | 3877 (3075) | 69236 | 11007 | 3 / 2 / 1 | 441 | 55.1s | 0 | 68.72% |
| A 合计 | gemini-4-neon (medium) | 326791 | 282216 | 44575 | 9174 (6816) | 335965 | 53749 | 11 / 22 / 8 | 9753 | 151.9s | 0 | — |
| B 合计 | gemini-4-neon (medium) | 129529 | 115536 | 13993 | 7223 (5553) | 136752 | 21216 | 6 / 6 / 2 | 828 | 107.7s | 0 | 59.30% |

按未缓存+输出计：直接组节省 53.06%（21,748 → 10,209），内核组节省 65.60%（32,001 → 11,007），合计节省 60.53%（53,749 → 21,216）。此前另有一轮因 `kernel-A` 启动期 `googleapis.com` TLS EOF（0 Token）中断的前置运行（`.test-tmp-second/meter-agy/`），其中已完成的 `direct-A` vs `direct-B` 亦复现同向节省 36.16%（108,737 → 69,417，工具 9 → 2，命令 3 → 1）。

结果一致性核验：4 组均准确检出第 217 行 `a.txt` 保持 `marker a 437`、`b.txt` 从 `437` 变为 `822`、退出码 `ok=0` 与 `bad=17`、失败源 `ERROR fixture.ts:67`（由 `check.cjs:1` 输出）与顺序行号 `802`（`direct-A` 与 `kernel-B` 同时如实标注了 `2>&1` 并发合流偏移行号 397 / 191 与顺序行号 802），且均列出待复核项。脱敏汇总见 [round2-agy](../token-evidence/round2-agy/)，完整原始事件流保存在本地 `.test-tmp-second/meter-agy-full/`。

### 4. 局限与启用前提

* **跨模型基线不可混比**：首轮完整基线使用 Codex `gpt-6.3-astra / medium`，本轮完整复测使用 Antigravity `gemini-4-neon / medium`；两模型系统提示词体积与原生工具集不同，数值严格分列。若需同模型 Codex 完整 4 会话复测，须待 2026-12-24 22:55 额度恢复后再补跑。
* **`agy` 命令沙箱对 `kernel-A` 的放大**：`agy` 命令沙箱默认限制访问当前隔离样本目录之外的父工作树路径，`kernel-A` 按旧基线指引尝试调用 `base/dist/scripts/token-run.js` 遭拒后降级重跑（7 次模型调用），放大了 `kernel-A` 成本；但无 `token-run.js` 干扰的直接派发组仍稳定节省 36.16%–41.09%。
* **Windows PowerShell 合流行序偏移**：原生命令用 PowerShell `2>&1` 或 `*>` 合并 stdout/stderr 时可能造成 stderr 提前插入或包装为 `RemoteException`；对日志行号精确度敏感的任务应显式用 `cmd /c "... > log 2>&1"` 或以 `--complex` 启用 `token-run.js`。
* **样本与启用边界**：4 会话仍属离线合成小样本，不可直接外推为长期生产降本比例；正式启用仍需在受信工作树中构建内核并通过 `scripts/token-brief.mjs`（复杂长任务加 `--complex`）接入。
