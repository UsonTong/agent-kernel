import { apiError, object, stringField, type KernelApiService } from './service.js';
import type { IntakeGateway } from '../intake/gateway.js';

const versions = ['2025-06-18', '2025-03-26'];
const str = { type: 'string' };
const num = { type: 'integer' };
const obj = { type: 'object' };
const laneFields = {
  lane: { type: 'string', enum: ['normal', 'express'] },
  demoteActiveExpress: { type: 'boolean' },
};

function tools(service: KernelApiService, intake: IntakeGateway) {
  function tool(description: string, properties: Record<string, object>, required: string[], call: (a: Record<string, unknown>) => unknown | Promise<unknown>) {
    return { description, inputSchema: { type: 'object', properties, required }, call };
  }
  const reprioritize = tool('Atomically update priority, lane or queue position for a queued/rework_queued/paused task',
    { taskId: str, priority: num, pinToTop: { type: 'boolean' }, ...laneFields }, ['taskId'],
    (a) => service.reprioritizeTask(stringField(a, 'taskId'), a));
  return new Map(Object.entries({
    kernel_status: tool('Read kernel health and counts', {}, [], () => service.health()),
    kernel_digest: tool('Read queue, decisions and active intake threads', { project: str, recent: num }, [], a => intake.digest(a)),
    intake_message: tool('Receive a message or append to a thread', {
      text: str, attachments: { type: 'array', items: str }, projectId: str, source: str, threadId: str, coalesceWindowMs: num,
    }, ['text'], a => intake.receive(a)),
    list_intake: tool('List intake threads or read one conversation', { limit: num, status: str, threadId: str }, [],
      a => a.threadId === undefined ? intake.list(a) : intake.detail(stringField(a, 'threadId', 200))),
    get_policy: tool('Read the active declarative permission policy', {}, [], () => service.getPolicy()),
    update_policy: tool('Validate and update the declarative permission policy with an audit event', {
      version: num,
      trustMode: { type: 'string', enum: ['trusted-fast', 'balanced', 'strict-unattended'] },
      defaultProjectConcurrency: { ...num, minimum: 1, maximum: 24 },
      targets: obj,
      hardDeny: { type: 'array', items: str },
      riskPaths: { type: 'array', items: str },
      projectRiskPaths: obj,
      blastRadius: obj, reviewPolicy: obj, microFast: obj, warmWorktreePool: obj,
      sessionGrants: { type: 'array', items: obj },
      policy: obj,
      reason: str,
    }, [], (a) => service.updatePolicy(a)),
    get_project_memory: tool('Read profile, state and decisions', { projectId: str }, ['projectId'],
      a => service.getProjectMemory(stringField(a, 'projectId'))),
    submit_request: tool('Plan a request, optionally clarifying first, with an optional baseRef, attachments and ownerVerbatim for planned tasks', {
      projectId: str, prompt: str, baseRef: str,
      attachments: { type: 'array', items: str },
      ownerVerbatim: str, forceFullVerify: { type: 'boolean' },
      mode: { type: 'string', enum: ['auto','grill'] }, maxRounds: num,
    }, ['projectId','prompt'], a => service.submitRequest(a)),
    list_requests: tool('List planning requests', { projectId: str, status: str, limit: num }, [], a => service.listRequests(a)),
    get_request: tool('Read a planning request', { requestId: str }, ['requestId'], a => service.getRequest(stringField(a, 'requestId'))),
    cancel_request: tool('Cancel an unsettled request', { requestId: str }, ['requestId'], a => service.cancelRequest(stringField(a, 'requestId'))),
    list_projects: tool('List registered projects', {}, [], () => service.listProjects()),
    set_project_concurrency: tool('Set the project concurrency limit for future dispatches', {
      projectId: str, maxConcurrency: { ...num, minimum: 1, maximum: 24 },
    }, ['projectId', 'maxConcurrency'], (a) => service.setProjectConcurrency(stringField(a, 'projectId'), a)),
    set_project_autopilot: tool('Hot-switch the autopilot for one project (persistent, no kernel restart needed)', {
      projectId: str, enabled: { type: 'boolean' },
    }, ['projectId', 'enabled'], (a) => service.setProjectAutopilot(stringField(a, 'projectId'), a)),
    delete_project: tool('Delete a project that has no tasks, requests or decisions (for cleaning up test registrations)', {
      projectId: str,
    }, ['projectId'], (a) => service.deleteProject(stringField(a, 'projectId'))),
    register_project: tool('Register a project in the ledger (zero-config: only repoPath required, auto-reads WORKFLOW.md if present)', {
      id: str, name: str, repoPath: str, defaultBranch: str, verifyCommand: str,
      maxConcurrency: { ...num, minimum: 1, maximum: 24 },
      contract: obj, routes: obj, pilotSince: str, execution_environment: str, orca_repo: str,
    }, ['repoPath'], (a) => service.registerProject(a)),
    list_project_rules: tool('List active learned short rules for a project', { projectId: str }, ['projectId'],
      (a) => service.listProjectRules(stringField(a, 'projectId'))),
    append_project_rule: tool('Idempotently append a short learned rule to a project so future dispatches include it', {
      projectId: str, rule: str, sourceTaskId: str,
    }, ['projectId', 'rule'], (a) => service.appendProjectRule(stringField(a, 'projectId'), a)),
    delete_project_rule: tool('Delete an outdated project rule by ID', {
      projectId: str, ruleId: str,
    }, ['projectId', 'ruleId'], (a) => service.deleteProjectRule(stringField(a, 'projectId'), stringField(a, 'ruleId'))),
    list_file_collisions: tool('Detect cross-worktree file collisions across active tasks (0-Token mechanical scan)', {
      projectId: str,
    }, [], (a) => service.listFileCollisions(a)),
    update_project_target: tool('Set the execution environment for future dispatches', {
      projectId: str, execution_environment: str, orca_repo: str,
    }, ['projectId', 'execution_environment'], (a) => service.updateProjectTarget(stringField(a, 'projectId'), a)),
    list_tasks: tool('List tasks by project and status (compact verdict summary by default)', {
      projectId: str, status: str, limit: num, includeEvidence: { type: 'boolean' },
    }, [], (a) => service.listTasks({ ...a, compact: a.includeEvidence === true ? false : true })),
    get_task: tool('Read a single task including full verdict evidence', { taskId: str }, ['taskId'],
      (a) => service.getTask(stringField(a, 'taskId'))),
    enqueue_task: tool('Enqueue a task in a registered project (or built-in adhoc project when omitted). Optionally cancel replaced tasks and return the IDs actually cancelled.', {
      id: str, projectId: str, title: str, spec: obj, priority: num, maxRework: num, baseRef: str,
      attachments: { type: 'array', items: str },
      ownerVerbatim: str, forceFullVerify: { type: 'boolean' },
      ...laneFields,
      supersedesTaskIds: { type: 'array', items: str, description: 'IDs of active tasks replaced by this task' },
      verifyProfile: { type: 'string', enum: ['standard', 'fast'] },
      workflowMode: { type: 'string', enum: ['v0_direct', 'v1_standard', 'v2_guarded'] },
      workspaceKind: { type: 'string', enum: ['git-worktree', 'scratch', 'host', 'wsl-sandbox'] },
      cwd: str,
      dependsOn: { type: 'array', items: str },
      joinPolicy: { type: 'string', enum: ['all', 'any'] },
      onUpstreamFailure: { type: 'string', enum: ['cancel', 'block'] },
    }, ['title'], (a) => service.enqueueTask(a)),
    fanout_tasks: tool('Atomically create up to 24 parallel subtasks and an optional join task with DAG dependency edges', {
      batchId: str,
      projectId: str,
      baseRef: str,
      attachments: { type: 'array', items: str },
      ownerVerbatim: str, forceFullVerify: { type: 'boolean' },
      tasks: { type: 'array', items: obj, minItems: 1, maxItems: 24 },
      joinTask: obj,
    }, ['tasks'], (a) => service.fanoutTasks(a)),
    spawn_subtasks: tool('Spawn one batch of up to 24 parallel subtasks from a running root, with an optional join', {
      taskId: str,
      batchId: str,
      attachments: { type: 'array', items: str },
      ownerVerbatim: str, forceFullVerify: { type: 'boolean' },
      tasks: { type: 'array', items: obj, minItems: 1, maxItems: 24 },
      joinTask: obj,
    }, ['taskId', 'tasks'], (a) => service.spawnSubtasks(stringField(a, 'taskId'), a)),
    list_task_artifacts: tool('List structured artifact summaries and URIs attached to a task', { taskId: str }, ['taskId'],
      (a) => service.listTaskArtifacts(stringField(a, 'taskId'))),
    record_task_artifact: tool('Attach a structured artifact summary and URI to a task', {
      taskId: str,
      kind: { type: 'string', enum: ['plan', 'diff', 'test_report', 'review_verdict', 'handoff_checkpoint', 'preview_url', 'report', 'log'] },
      summary: str,
      uri: str,
      sizeBytes: num,
    }, ['taskId', 'kind', 'summary', 'uri'], (a) => service.createTaskArtifact(stringField(a, 'taskId'), a)),
    defer_task: tool('Defer a queued task to the tail', { taskId: str }, ['taskId'], (a) => service.taskAction(stringField(a, 'taskId'), 'defer')),
    pause_task: tool('Pause a task', { taskId: str, ownerId: str, fencingToken: num }, ['taskId'],
      (a) => service.taskAction(stringField(a, 'taskId'), 'pause', a)),
    resume_task: tool('Return a paused task to the queue', { taskId: str }, ['taskId'], (a) => service.taskAction(stringField(a, 'taskId'), 'resume')),
    cancel_task: tool('Force-cancel any non-terminal task with 3-stage process termination, lock cleanup and audit receipt', {
      taskId: str, reason: str,
    }, ['taskId'], (a) => service.cancelTask(stringField(a, 'taskId'), a)),
    steer_task: tool('Send a real-time follow_up or steer signal to a task (optionally interrupting verification)', {
      taskId: str,
      message: str,
      mode: { type: 'string', enum: ['follow_up', 'steer'] },
      interruptVerify: { type: 'boolean' },
    }, ['taskId', 'message'], (a) => service.steerTask(stringField(a, 'taskId'), a)),
    reprioritize_task: reprioritize,
    allow_protected_files: tool('Replace task authorization for existing tests or fixtures. An empty list revokes it. Does not resume the task.',
      { taskId: str, allowedProtectedFiles: { type: 'array', items: str, maxItems: 20, uniqueItems: true }, reason: str },
      ['taskId', 'allowedProtectedFiles', 'reason'], (a) => service.allowProtectedFiles(stringField(a, 'taskId'), a)),
    reprioritize,
    list_task_signals: tool('List persisted control and steer signals for a task', { taskId: str }, ['taskId'],
      (a) => service.listTaskSignals(stringField(a, 'taskId'))),
    fail_task: tool('Close a queued, paused or needs_decision task as failed with an audit reason', { taskId: str, reason: str }, ['taskId', 'reason'],
      (a) => service.taskAction(stringField(a, 'taskId'), 'fail', a)),
    list_decisions: tool('List open decisions in queue order', { projectId: str, limit: num }, [], (a) => service.listDecisions(a)),
    answer_decision: tool('Answer an open decision', { decisionId: str, answer: str }, ['decisionId', 'answer'],
      (a) => service.answerDecision(stringField(a, 'decisionId'), a)),
    poll_events: tool('Read ledger events after a sequence cursor', { afterSeq: num, limit: num }, [], (a) => service.pollEvents(a)),
  }));
}

export function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function createMcpHandler(service: KernelApiService, intake: IntakeGateway) {
  const available = tools(service, intake);
  return async (body: unknown): Promise<{ status: number; body?: object }> => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
    const request = body as Record<string, unknown>;
    const hasId = Object.hasOwn(request, 'id');
    const id = typeof request.id === 'string' || (typeof request.id === 'number' && Number.isFinite(request.id)) ? request.id : null;
    if (request.jsonrpc !== '2.0' || (hasId && id === null)) return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
    if (!hasId) {
      if (typeof request.method === 'string') return { status: 202 };
      return { status: 400, body: rpcError(null, -32600, 'Invalid Request') };
    }
    if (typeof request.method !== 'string') return { status: 400, body: rpcError(id, -32600, 'Invalid Request') };
    const result = (value: unknown) => ({ status: 200, body: { jsonrpc: '2.0', id, result: value } });
    try {
      const params = request.params === undefined ? {} : object(request.params);
      if (request.method === 'initialize') {
        const version = typeof params.protocolVersion === 'string' && versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0];
        return result({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'agent-kernel', version: '0.1.0' } });
      }
      if (request.method === 'ping') return result({});
      if (request.method === 'tools/list') {
        return result({ tools: [...available].map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) });
      }
      if (request.method === 'tools/call') {
        const name = stringField(params, 'name');
        const tool = available.get(name);
        if (!tool) return { status: 200, body: rpcError(id, -32602, 'Unknown tool') };
        const args = params.arguments === undefined ? {} : object(params.arguments);
        try {
          const value = await tool.call(args);
          return result({ content: [{ type: 'text', text: JSON.stringify(value) }] });
        } catch (error) {
          const failure = apiError(error);
          const details = failure.details && { status: failure.status, error: failure.message, ...failure.details };
          return result({ isError: true, ...(details ? { structuredContent: details } : {}),
            content: [{ type: 'text', text: details ? JSON.stringify(details) : failure.message }] });
        }
      }
      return { status: 200, body: rpcError(id, -32601, 'Method not found') };
    } catch { return { status: 200, body: rpcError(id, -32602, 'Invalid params') }; }
  };
}
