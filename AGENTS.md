# agent-kernel

## 30 秒接手

Windows 原生无头多 Agent 编排内核 V2，`AgentKernelWinV2` 监听 `127.0.0.1:7420`。单前台 `bot:项目` 通过 MCP Bridge 使用内核，`project-queue` 展示队列并处理决策，形成独立闭环产品。接入与运行无需研发者 UT、其私有目录或服务。

从 [现行架构](docs/ARCHITECTURE.md)、[决策账本](docs/DECISIONS.md) 和 [运维急救卡](docs/RUNBOOK.md) 开始。

## 源码地图

| 入口 | 职责 |
| --- | --- |
| [src/cli.ts](src/cli.ts) | 服务启动、MCP stdio、Token 补采 |
| [src/api/service.ts](src/api/service.ts) | 领域 API、入队、拆单与决策 |
| [src/autopilot/autopilot.ts](src/autopilot/autopilot.ts) | 领单、派活、回收、验收与交付 |
| [src/scheduler/scheduler.ts](src/scheduler/scheduler.ts) | 排序、并发配额、依赖与锁 |
| [src/state/state-machine.ts](src/state/state-machine.ts) | 状态、租约、执行和判决 |
| [src/ledger/migrations.ts](src/ledger/migrations.ts) | SQLite schema 与迁移 |
| [src/policy/policy.ts](src/policy/policy.ts) | 硬红线、风险路径、信任级别 |
| [src/orca/adapter.ts](src/orca/adapter.ts) | Orca 派活及 effort 降档 |
| [src/verify/runner.ts](src/verify/runner.ts) | 干净副本验收、风险升档与审查 |
| [src/telemetry/step-usage.ts](src/telemetry/step-usage.ts) | 分步 Token 采集、补采及分析 |

## 串行验货

使用 Node.js 22.13 或更高的 22.x。依赖用 `pnpm install --ignore-scripts` 安装。提交前逐项执行，上一项退出 0 再继续。PowerShell 用 `npm.cmd`。

```powershell
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
npm.cmd run baseline
```

任务状态、执行记录和判决通过 `TaskStateMachine` 写入，让租约验证及事件写入共享事务。测试在工作树内创建真实临时 SQLite，完成后清理。

## 六条铁律

1. 在隔离工作树的任务分支提交，禁止直接修改主干。
2. 推送前核实远端 `isPrivate=true`，并确认待推内容及历史零密钥。
3. 修改 SQLite schema 前做一致性备份，并验证备份完整性。
4. 测试只用隔离账本，禁止向生产库写入测试数据。
5. 禁止在输出、日志、版本库或消息中暴露 `KERNEL_TOKEN`。
6. 改架构、红线、路由或并发时，同步在 [DECISIONS.md](docs/DECISIONS.md) 追加五行 ADR 并更新 [ARCHITECTURE.md](docs/ARCHITECTURE.md)。
