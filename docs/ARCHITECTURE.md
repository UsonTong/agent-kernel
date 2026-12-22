# Windows 原生 V2 现行架构

`bot:项目` 是唯一任务前台，`project-queue` 提供队列、进度和决策入口。MCP Bridge 连接本机计划任务 `AgentKernelWinV2`，监听 `127.0.0.1:7420`。产品使用自身配置和账本，接入无需 UT。

```mermaid
flowchart LR
    Bot["bot:项目 · project-queue"] --> Bridge["MCP Bridge"]
    Bridge --> Kernel["AgentKernelWinV2 · 127.0.0.1:7420"]
    Kernel --> Ledger["ledger.sqlite · v7 · 无价格表"]
    Kernel --> Policy["policy.json"]
    Policy --> Adapter["OrcaAdapter"]
    Kernel --> Adapter
    Adapter --> Worktree["独立 Git Worktree"]
    Adapter --> Scratch["adhoc Scratch"]
    Worktree --> Verify["Verify Runner · 按档位独立审查"]
    Verify --> Usage["step_token_usage"]
    Worktree --> Usage
    Scratch --> Usage
    Usage --> Ledger
```

`TaskStateMachine` 在事务内核验租约与 fencing token，并写入状态、执行、判决和事件。代码任务从独立 worktree 交付验收过的分支。跨模型审查独立于作者执行。Scratch 直出保留工作目录。账本用真实计数计算 `tokenShare` 和 `cacheHitRate`，缺失用量记为 `unavailable`。

## 工作流、扇出和并发

- `v0_direct` 用于 `adhoc` Scratch 和低风险改动。代码仍走确定性验收，可免跨模型二审。平衡模式下代码改动超过 3 个文件或 150 行会升到 `v1_standard`。
- `v1_standard` 走增量验收和轻量跨模型审查。命中 `riskPaths`、项目风险路径或遗留 `protectedPaths` 时升到 `v2_guarded`，执行全量验收与独立跨模型盲审。
- MCP `fanout_tasks` 原子建批并建立 DAG 依赖。运行中的根任务持有效租约，通过 `POST /api/tasks/:id/spawn-subtasks` 或 MCP `spawn_subtasks` 建最多 8 个同项目子任务，可指定 `joinTask` 等全部子任务成功再执行。根层深度 0，子任务和汇总层深度 1（`maxDepth=1`），各根任务仅可提交一批。
- 生产业务仓默认 6，`adhoc` 为 8，单厂商默认 10。全局编码和待决积压默认各 32，项目名额覆盖验收与审查。调低项目配额后等待在途任务释放。同一项目内重叠的 `ownedPaths` 互斥，同名 `resourceLock` 跨项目互斥。
- 实时模型设置可选 `xhigh`。Orca 明确拒收该 effort 时，`OrcaAdapter` 降为 `high` 重试一次。

## 六条硬红线

生产 `policy.json` 的 `hardDeny` 与 [策略实现](../src/policy/policy.ts) 对应。受管命令入口用于策略判定，审批按策略登记及核验。

| 规则 | 操作边界 |
| --- | --- |
| `halo_order_accept` | Halo 真实订单接单 |
| `infra_chassis_43` | 受保护的 43 底座服务、端口与基础设施操作 |
| `external_irreversible_publish` | 不可逆的对外发布 |
| `outside_workspace_delete` | 递归删除工作区或 Scratch 以外的数据 |
| `destructive_db_drop` | 对生产或未验证目标执行 DROP、TRUNCATE 等破坏性 SQL |
| `credential_exfil` | 访问受保护凭据文件或通过网络工具传出凭据 |
