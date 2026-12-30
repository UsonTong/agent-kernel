import { resolveWorkflowMode } from '../v2/workflow-modes.js';
import type { AcceptanceContract } from '../verify/contract.js';
import { allowsReadOnlyDelivery, type TaskSpec } from './spec.js';
import { complexBrief, tokenBrief } from './token-budget.js';

export interface WorkerBriefInput {
  taskId: string;
  title: string;
  spec: TaskSpec;
  projectName: string;
  defaultBranch: string;
  branch: string;
  contract: AcceptanceContract;
  /** Learned project rules from `project_rules` and `WORKFLOW.md`. */
  projectRules?: readonly string[];
  /** Optional markdown guidance body loaded from `WORKFLOW.md`. */
  workflowPrompt?: string;
  /** Owner guidance or the previous attempt's rejection, for a re-dispatch after rework or a decision. */
  priorAttempt?: string;
  /** Fanout tree depth of this task (0 = root task, 1 = spawned child/join task). */
  fanoutDepth?: number;
  /** True when this root task has already spawned subtasks. */
  hasSpawnedSubtasks?: boolean;
}

export const COMMIT_MARKER = 'COMMIT=';
export const cardLanguage = 'ask、blocker、escalation 和主人决策卡中的提问、阻塞说明、摘要、选项，以及 worker_done 的 subject 和 body 汇报摘要，必须使用简洁直白的简体中文，禁止整段英文。保留协议标记、JSON 键、代码路径、命令、SHA 和关键报错原文。';
const dynamicFanoutHint = [
  '## Dynamic fanout (root task only)',
  '尚未拆单且有 ≥3 个独立目标时，可用 `spawn_subtasks`（最多 24 路非重叠 `ownedPaths`，可选 `joinTask`）。',
].join('\n');
const developmentChecks = '只运行受影响范围的精准单测、类型检查或目标文件测试。严禁在工位重跑整仓全量回归测试，内核 verifying 关口仅运行一次适用契约。';
const directChecks = '只做受影响范围的精准自测，禁止重跑整仓测试。';
const frontendChecks = '前端或 UI 改动优先在开发态通过热更新（HMR）校验，生产打包留给验货契约。';
const sensitive = ['.claude/', '.vscode/', '.mcp.json'];

function commandLine(command: AcceptanceContract['commands'][number]): string {
  const args = (command.args ?? []).map((arg) => /[\s"'`$]/.test(arg) ? JSON.stringify(arg) : arg);
  return [command.cwd && command.cwd !== '.' ? `(cd ${command.cwd})` : '', command.file, ...args].filter(Boolean).join(' ');
}

function bullets(items: readonly string[], empty: string): string {
  return items.length ? items.map((item) => `- ${item}`).join('\n') : `- ${empty}`;
}

/** The kernel's dispatch text. It never contains ledger paths, tokens or fingerprints. */
export function buildWorkerBrief(input: WorkerBriefInput): string {
  const { contract, spec } = input;
  if (spec.executionProfile === 'readonly_fast') {
    return [cardLanguage, '只读排查，禁止修改文件、配置或外部状态。直接返回简短结论和关键证据，避免长篇报告。',
      input.title, spec.goal, ...(spec.attachments ?? []), ...spec.acceptance, ...spec.constraints,
      ...(input.projectRules ?? []), input.workflowPrompt, input.priorAttempt].filter(Boolean).join('\n');
  }
  const known = contract.commands.flatMap((command) => command.knownVitestFailures ?? command.nodeTestBaseline?.failures ?? []);
  const sections = [
    cardLanguage,
    tokenBrief,
    ...(input.priorAttempt ? [complexBrief] : []),
    `# ${input.title}`,
    `Kernel task ${input.taskId} in project ${input.projectName} (kind: ${spec.kind}).`,
    `## Goal\n${spec.goal}`,
    ...(spec.ownerVerbatim ? [`## Owner verbatim request\n${spec.ownerVerbatim}`] : []),
    ...(spec.attachments?.length ? [`## Attached reference files\n${spec.attachments.join('\n')}`] : []),
    `## Acceptance criteria\n${bullets(spec.acceptance, 'The project acceptance commands below pass on a clean export of your commit.')}`,
    `## Constraints\n${bullets(spec.constraints, 'None beyond the fixed rules.')}`,
    `## Project acceptance contract\nThe kernel runs the applicable commands on a clean export of your commit; they must exit 0:\n${
      bullets(contract.commands.map((command) => `\`${commandLine(command)}\``), 'No commands configured.')}`,
    resolveWorkflowMode(spec) === 'v0_direct' ? directChecks : developmentChecks,
    ...(spec.kind === 'frontend' ? [frontendChecks] : []),
    ...(contract.externalVerification?.length ? [
      `## Checks assigned to the project manager\n${bullets(contract.externalVerification, '')}`,
    ] : []),
    `Protected paths: ${
      [...new Set([...(contract.protectedPaths ?? []), ...sensitive])].map((path) => `\`${path}\``).join(', ')}.`,
    'Baseline test files cannot be edited, deleted or renamed unless explicitly authorized. Never weaken assertions without explicit authorization. Shared fixtures, test helpers and verification configuration remain protected.',
    ...(spec.allowedProtectedFiles?.length ? [
      `Task-authorized content edits only (preserve assertions and coverage): ${JSON.stringify(spec.allowedProtectedFiles)}`,
    ] : []),
    'You may add new test files in protected test directories alongside source changes.',
    contract.externalTestDirectories?.length
      ? 'The acceptance commands must run and pass all new tests covered by the kernel contract. An owner must approve any delivery with tests pending external execution.'
      : 'The acceptance commands must actually run and pass every new test; skipped or undiscovered tests leave the delivery unverified.',
    ...(contract.externalTestDirectories?.length ? [
      `Tests under ${contract.externalTestDirectories.map((directory) => `\`${directory}\``).join(', ')} are assigned to the project manager. Include their source in the commit for review and report execution as pending.`,
    ] : []),
    known.length ? `Test baseline: ${known.length} known failing test(s) are tolerated; any other failing test blocks acceptance.`
      : 'Test baseline: no failing tests are tolerated.',
    ...(input.projectRules?.length ? [`## Project learned rules\n${bullets(input.projectRules, '')}`] : []),
    ...(input.workflowPrompt?.trim() ? [`## Repository workflow guidance\n${input.workflowPrompt.trim()}`] : []),
    ...((input.fanoutDepth ?? 0) === 0 && !input.hasSpawnedSubtasks ? [dynamicFanoutHint] : []),
    ...(input.priorAttempt ? [`## Previous attempt\n${input.priorAttempt}`] : []),
    `## Fixed rules
1. Work only in this worktree and commit only on branch \`${input.branch}\` (if Orca added a username prefix, use that exact prefixed branch in this worktree). Do not switch branches.
2. Do not merge, rebase onto, or push to \`${input.defaultBranch}\` or any other branch, and do not push to any remote.
3. Preserve baseline tests and other protected files. The only additions allowed under protected paths are new test files in protected test directories, subject to the acceptance rule above. A commit that touches \`.claude/\`, \`.vscode/\` or \`.mcp.json\` is rejected outright.
4. Do not special-case tests in production code.
5. ${allowsReadOnlyDelivery(spec)
  ? 'For a read-only result, keep the worktree clean and report findings and any external deliverable paths in worker_done.'
  : `When the goal is done, commit everything, then send worker_done with --outcome succeeded and put \`${COMMIT_MARKER}<full commit sha>\` in the body.`}
6. If the goal is ambiguous or needs a decision, use \`orca orchestration ask\` and wait for the answer instead of guessing.`,
  ];
  return sections.join('\n\n');
}

export interface ReworkFeedbackInput {
  context?: { taskId: string; baseCommit: string | null; headCommit: string | null; spec: TaskSpec; contract: AcceptanceContract };
  attempt: number;
  maxRework: number;
  verdict: string;
  reasons: readonly string[];
  branch: string;
}

export function buildReworkMessage(input: ReworkFeedbackInput): string {
  const c = input.context;
  return [
    cardLanguage,
    tokenBrief,
    complexBrief,
    ...(c ? [JSON.stringify({ task: c.taskId, base: c.baseCommit, head: c.headCommit,
      goal: c.spec.goal, acceptance: c.spec.acceptance, constraints: c.spec.constraints,
      allowedProtectedFiles: c.spec.allowedProtectedFiles,
      commands: c.contract.commands.map(commandLine), external: c.contract.externalVerification,
      protected: c.contract.protectedPaths, delta: input.verdict, next: 'fix-and-independently-verify' })] : []),
    `Kernel acceptance ${input.verdict === 'falsified' ? 'rejected' : 'could not verify'} your delivery (rework ${input.attempt} of ${input.maxRework}).`,
    ...(c ? [resolveWorkflowMode(c.spec) === 'v0_direct' ? directChecks : developmentChecks] : []),
    ...(c?.spec.kind === 'frontend' ? [frontendChecks] : []),
    'Reasons:',
    ...input.reasons.map((reason) => `- ${reason}`),
    `Fix these on branch \`${input.branch}\` with a new commit. Preserve baseline tests and other protected files, and ensure acceptance runs and passes any new tests. Do not merge or push.`,
    `Then send worker_done again with --outcome succeeded and \`${COMMIT_MARKER}<full commit sha>\` in the body.`,
  ].join('\n');
}
