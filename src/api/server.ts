import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProcessRegistry } from '../control/process-registry.js';
import type { Ledger } from '../ledger/ledger.js';
import { IntakeGateway, type IntakeOptions } from '../intake/gateway.js';
import { PolicyStore } from '../policy/policy.js';
import type { KernelRuntimeMode } from '../runtime/windows-native.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import { CompletionEventHub, type CompletionEventHubOptions } from './event-hub.js';
import { createMcpHandler, rpcError } from './mcp.js';
import { apiError, ApiError, integer, KernelApiService, object, type KernelApiHooks } from './service.js';
import { EventSocket, rejectUpgrade, upgradeKey } from './websocket.js';

export interface KernelApiOptions extends CompletionEventHubOptions, IntakeOptions {
  ledger: Ledger;
  token: string;
  scheduler?: Scheduler;
  host?: string;
  port?: number;
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  hooks?: KernelApiHooks;
  autopilotProjects?: readonly string[];
  policyPath?: string;
  policyStore?: PolicyStore;
  processRegistry?: ProcessRegistry;
  runtimeMode?: KernelRuntimeMode;
}

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const bodyLimit = 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function json(response: ServerResponse, status: number, value: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(body);
}

function textResponse(
  response: ServerResponse,
  status: number,
  body: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): void {
  const buffer = Buffer.from(body, 'utf8');
  response.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buffer.byteLength,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(buffer);
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  if (Number(request.headers['content-length']) > bodyLimit) throw new ApiError(413, 'Request body is too large');
  // Do not destroy the underlying socket when a chunked body exceeds the limit.
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let length = 0;
    let oversized = false;
    request.on('data', (part: Buffer) => {
      length += part.length;
      if (length <= bodyLimit) parts.push(part);
      else if (!oversized) { oversized = true; parts.length = 0; reject(new ApiError(413, 'Request body is too large')); }
    });
    request.once('error', reject);
    request.once('end', () => {
      if (length > bodyLimit) { reject(new ApiError(413, 'Request body is too large')); return; }
      try { resolve(length ? JSON.parse(utf8.decode(Buffer.concat(parts))) : undefined); }
      catch { reject(new ApiError(400, 'Malformed JSON')); }
    });
  });
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' && loopback.has(parsed.hostname) && parsed.origin === origin;
  } catch { return false; }
}

function idFromPath(value: string): string {
  try {
    const id = decodeURIComponent(value);
    if (!id.trim() || id.length > 200 || id.includes('\0')) throw new Error('Invalid identifier');
    return id;
  } catch { throw new ApiError(400, 'Malformed identifier'); }
}

function requestUrl(request: IncomingMessage): URL {
  if (!request.url?.startsWith('/') || request.url.startsWith('//')) throw new ApiError(400, 'Invalid request target');
  return new URL(request.url, 'http://kernel.invalid');
}

export function createKernelApiServer(options: KernelApiOptions) {
  if (typeof options.token !== 'string' || !options.token || /\s/.test(options.token)) throw new TypeError('A non-empty bearer token is required');
  const hash = createHash('sha256').update(options.token).digest();
  const allowedHosts = new Set((options.allowedHosts ?? []).map((value) => value.toLowerCase()));
  const allowedOrigins = options.allowedOrigins === undefined ? undefined : new Set(options.allowedOrigins);
  const sockets = new Set<EventSocket>();
  const hub = new CompletionEventHub(options.ledger, options);
  const policyStore = options.policyStore ?? new PolicyStore(options.policyPath);
  const processRegistry = options.processRegistry ?? new ProcessRegistry();
  const service = new KernelApiService(
    options.ledger,
    options.scheduler,
    () => hub.notify(),
    options.hooks,
    options.autopilotProjects,
    policyStore,
    processRegistry,
    options.runtimeMode,
  );
  const intake = new IntakeGateway(options.ledger, service, options);
  const mcp = createMcpHandler(service, intake);
  const server = createServer({ headersTimeout: 15_000, requestTimeout: 15_000, keepAliveTimeout: 5000, maxHeaderSize: 16_384 }, handle);

  function authorize(request: IncomingMessage): 401 | 403 | null {
    const auth = request.headersDistinct.authorization;
    const match = auth?.length === 1 ? /^Bearer ([^\s,]+)$/i.exec(auth[0]!) : null;
    const incoming = createHash('sha256').update(match?.[1] ?? '').digest();
    const valid = timingSafeEqual(hash, incoming);
    if (!match || !valid) return 401;

    const address = server.address() as AddressInfo | null;
    const hosts = request.headersDistinct.host;
    const host = hosts?.length === 1 ? hosts[0]!.toLowerCase() : '';
    if (!host || (!allowedHosts.has(host) && ![...loopback].some((name) => `${name}:${address?.port}` === host))) return 403;
    const origins = request.headersDistinct.origin;
    if (origins && (origins.length !== 1 || !(allowedOrigins ? allowedOrigins.has(origins[0]!) : isLoopbackOrigin(origins[0]!)))) return 403;
    return null;
  }

  function deny(response: ServerResponse, status: 401 | 403): void {
    if (status === 401) response.setHeader('WWW-Authenticate', 'Bearer');
    json(response, status, { error: status === 401 ? 'Unauthorized' : 'Forbidden' });
  }

  function handle(request: IncomingMessage, response: ServerResponse): void {
    const denied = authorize(request);
    if (denied) { deny(response, denied); request.resume(); return; }
    void route(request, response).catch((error: unknown) => {
      const failure = apiError(error);
      if (failure.status === 500) options.onError?.(error);
      if (!response.headersSent && !response.destroyed) json(response, failure.status, { error: failure.message, ...failure.details });
    });
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = requestUrl(request);
    const path = url.pathname;
    const method = request.method;
    const query = Object.fromEntries(url.searchParams);
    if (path === '/mcp') {
      if (method !== 'POST') { response.setHeader('Allow', 'POST'); json(response, 405, { error: 'Method not allowed' }); return; }
      let body: unknown;
      try { body = await readBody(request); } catch (error) {
        if (error instanceof ApiError && error.status === 400) { json(response, 400, rpcError(null, -32700, 'Parse error')); return; }
        throw error;
      }
      const result = await mcp(body);
      if (result.body) json(response, result.status, result.body);
      else { response.writeHead(result.status); response.end(); }
      return;
    }
    if (method === 'POST' && path === '/api/intake') {
      json(response, 202, intake.receive(object(await readBody(request))));
      return;
    }
    const append = method === 'POST' && /^\/api\/intake\/([^/]+)\/append$/.exec(path);
    if (append) {
      json(response, 202, intake.receive(object(await readBody(request)), idFromPath(append[1]!)));
      return;
    }
    if (method === 'GET') {
      if (path === '/api/digest') { json(response, 200, intake.digest(query)); return; }
      if (path === '/api/intake') { json(response, 200, intake.list(query)); return; }
      if (path === '/api/intake/stream') { intake.stream(response); return; }
      const thread = /^\/api\/intake\/([^/]+)$/.exec(path);
      if (thread) { json(response, 200, intake.detail(idFromPath(thread[1]!))); return; }
      const memory = /^\/api\/projects\/([^/]+)\/memory$/.exec(path);
      if (memory) { json(response, 200, service.getProjectMemory(idFromPath(memory[1]!))); return; }
      const projectRules = /^\/api\/projects\/([^/]+)\/rules$/.exec(path);
      if (projectRules) { json(response, 200, service.listProjectRules(idFromPath(projectRules[1]!))); return; }
      const projectCollisions = /^\/api\/projects\/([^/]+)\/collisions$/.exec(path);
      if (projectCollisions) { json(response, 200, await service.listFileCollisions({ projectId: idFromPath(projectCollisions[1]!) })); return; }
      const plan = /^\/api\/requests\/([^/]+)$/.exec(path);
      if (plan) { json(response, 200, service.getRequest(idFromPath(plan[1]!))); return; }
      const taskSignals = /^\/api\/tasks\/([^/]+)\/signals$/.exec(path);
      if (taskSignals) { json(response, 200, service.listTaskSignals(idFromPath(taskSignals[1]!))); return; }
      const taskArtifacts = /^\/api\/tasks\/([^/]+)\/artifacts$/.exec(path);
      if (taskArtifacts) { json(response, 200, service.listTaskArtifacts(idFromPath(taskArtifacts[1]!))); return; }
      const taskUsage = /^\/api\/tasks\/([^/]+)\/usage$/.exec(path);
      if (taskUsage) { json(response, 200, service.getTaskUsage(idFromPath(taskUsage[1]!))); return; }
      const task = /^\/api\/tasks\/([^/]+)$/.exec(path);
      if (task) { json(response, 200, service.getTask(idFromPath(task[1]!))); return; }
      switch (path) {
        case '/api/analytics/usage': json(response, 200, service.getUsageAnalytics(query)); return;
        case '/api/analytics/usage/export': {
          const exported = service.exportUsage(query);
          if (exported.format === 'csv') {
            textResponse(response, 200, exported.body, exported.contentType, {
              'Content-Disposition': `attachment; filename="${exported.filename}"`,
            });
          } else {
            json(response, 200, exported.body, {
              'Content-Disposition': `attachment; filename="${exported.filename}"`,
            });
          }
          return;
        }
        case '/api/collisions': json(response, 200, await service.listFileCollisions(query)); return;
        case '/api/policy': json(response, 200, service.getPolicy()); return;
        case '/api/requests': json(response, 200, service.listRequests(query)); return;
        case '/api/health':
        case '/health': json(response, 200, service.health()); return;
        case '/api/outbox': json(response, 200, service.listOutbox(query)); return;
        case '/api/projects': json(response, 200, service.listProjects()); return;
        case '/api/tasks': json(response, 200, service.listTasks(query)); return;
        case '/api/decisions': json(response, 200, service.listDecisions(query)); return;
        case '/api/events': json(response, 200, service.pollEvents(query)); return;
      }
    }
    if (method === 'PUT' && path === '/api/policy') {
      json(response, 200, service.updatePolicy(object(await readBody(request))));
      return;
    }
    const projectPatch = method === 'PATCH' ? /^\/api\/projects\/([^/]+)$/.exec(path) : null;
    if (projectPatch) {
      json(response, 200, service.patchProject(idFromPath(projectPatch[1]!), object(await readBody(request))));
      return;
    }
    const projectTarget = method === 'PUT' ? /^\/api\/projects\/([^/]+)\/target$/.exec(path) : null;
    if (projectTarget) {
      json(response, 200, service.updateProjectTarget(idFromPath(projectTarget[1]!), object(await readBody(request))));
      return;
    }
    const projectContract = method === 'PUT' ? /^\/api\/projects\/([^/]+)\/contract$/.exec(path) : null;
    if (projectContract) {
      json(response, 200, service.updateProjectContract(idFromPath(projectContract[1]!), object(await readBody(request))));
      return;
    }
    if (method === 'POST') {
      if (path === '/api/outbox/replay-dead' || path === '/api/outbox/replay') {
        const body = await readBody(request);
        json(response, 200, service.replayDead(body === undefined ? {} : object(body)));
        return;
      }
      const replay = /^\/api\/outbox\/(\d+)\/replay$/.exec(path);
      if (replay) {
        const body = await readBody(request);
        json(response, 200, service.replayOutbox(integer(replay[1], 'id', 1), body === undefined ? {} : object(body)));
        return;
      }
      if (path === '/api/autopilot/trigger') {
        const body = await readBody(request);
        json(response, 200, service.triggerAutopilot(body === undefined ? {} : object(body)));
        return;
      }
      if (path === '/api/requests') { json(response, 201, service.submitRequest(object(await readBody(request)))); return; }
      const cancel = /^\/api\/requests\/([^/]+)\/cancel$/.exec(path);
      if (cancel) { request.resume(); json(response, 200, service.cancelRequest(idFromPath(cancel[1]!))); return; }
      if (path === '/api/projects') { json(response, 201, service.registerProject(object(await readBody(request)))); return; }
      const postRule = /^\/api\/projects\/([^/]+)\/rules$/.exec(path);
      if (postRule) {
        const created = service.appendProjectRule(idFromPath(postRule[1]!), object(await readBody(request)));
        json(response, created.created ? 201 : 200, created);
        return;
      }
      const concurrency = /^\/api\/projects\/([^/]+)\/concurrency$/.exec(path);
      if (concurrency) {
        json(response, 200, service.setProjectConcurrency(idFromPath(concurrency[1]!), object(await readBody(request))));
        return;
      }
      const autopilot = /^\/api\/projects\/([^/]+)\/autopilot$/.exec(path);
      if (autopilot) {
        json(response, 200, service.setProjectAutopilot(idFromPath(autopilot[1]!), object(await readBody(request))));
        return;
      }
      if (path === '/api/workflows/fanout') { json(response, 201, service.fanoutTasks(object(await readBody(request)))); return; }
      if (path === '/api/tasks/edges') { json(response, 201, service.addTaskEdge(object(await readBody(request)))); return; }
      if (path === '/api/tasks') { json(response, 201, await service.enqueueTask(object(await readBody(request)))); return; }
      const spawn = /^\/api\/tasks\/([^/]+)\/spawn-subtasks$/.exec(path);
      if (spawn) { json(response, 201, service.spawnSubtasks(idFromPath(spawn[1]!), object(await readBody(request)))); return; }
      const postArtifacts = /^\/api\/tasks\/([^/]+)\/artifacts$/.exec(path);
      if (postArtifacts) { json(response, 201, service.createTaskArtifact(idFromPath(postArtifacts[1]!), object(await readBody(request)))); return; }
      const steer = /^\/api\/tasks\/([^/]+)\/steer$/.exec(path);
      if (steer) { json(response, 200, await service.steerTask(idFromPath(steer[1]!), object(await readBody(request)))); return; }
      const allowFiles = /^\/api\/tasks\/([^/]+)\/allow-protected-files$/.exec(path);
      if (allowFiles) { json(response, 200, service.allowProtectedFiles(idFromPath(allowFiles[1]!), object(await readBody(request)))); return; }
      const reprioritize = /^\/api\/tasks\/([^/]+)\/reprioritize$/.exec(path);
      if (reprioritize) { json(response, 200, service.reprioritizeTask(idFromPath(reprioritize[1]!), object(await readBody(request)))); return; }
      const action = /^\/api\/tasks\/([^/]+)\/(defer|pause|resume|cancel|fail)$/.exec(path);
      if (action) { json(response, 200, await service.taskAction(idFromPath(action[1]!), action[2] as 'defer' | 'pause' | 'resume' | 'cancel' | 'fail',
        object((await readBody(request)) ?? {}))); return; }
      const decision = /^\/api\/decisions\/([^/]+)\/answer$/.exec(path);
      if (decision) { json(response, 200, service.answerDecision(idFromPath(decision[1]!), object(await readBody(request)))); return; }
    }
    if (method === 'DELETE') {
      const delProject = /^\/api\/projects\/([^/]+)$/.exec(path);
      if (delProject) { request.resume(); json(response, 200, service.deleteProject(idFromPath(delProject[1]!))); return; }
      const delRule = /^\/api\/projects\/([^/]+)\/rules\/([^/]+)$/.exec(path);
      if (delRule) {
        request.resume();
        json(response, 200, service.deleteProjectRule(idFromPath(delRule[1]!), idFromPath(delRule[2]!)));
        return;
      }
    }
    throw new ApiError(404, 'Not found');
  }

  server.on('checkContinue', (request, response) => {
    const denied = authorize(request);
    if (denied) { deny(response, denied); request.resume(); return; }
    response.writeContinue();
    handle(request, response);
  });
  server.on('upgrade', (request, socket, head) => {
    const denied = authorize(request);
    if (denied) { rejectUpgrade(socket, denied, denied === 401 ? 'Unauthorized' : 'Forbidden'); return; }
    try {
      const url = requestUrl(request);
      if (url.pathname !== '/ws') { rejectUpgrade(socket, 404, 'Not Found'); return; }
      const key = upgradeKey(request);
      if (!key) { rejectUpgrade(socket, 400, 'Bad Request'); return; }
      const cursor = url.searchParams.get('afterSeq');
      const afterSeq = cursor === null ? undefined : integer(cursor, 'afterSeq', 0);
      const client = new EventSocket(socket, hub, key, afterSeq, head, () => sockets.delete(client));
      sockets.add(client);
    } catch { rejectUpgrade(socket, 400, 'Bad Request'); }
  });

  return {
    server, hub, policyStore, processRegistry,
    listen(): Promise<AddressInfo> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve(server.address() as AddressInfo);
        });
      });
    },
    async close(): Promise<void> {
      intake.close();
      for (const client of sockets) client.close();
      await Promise.all([hub.close(), new Promise<void>((resolve, reject) => {
        if (!server.listening) { resolve(); return; }
        server.close((error) => error ? reject(error) : resolve());
      })]);
    },
  };
}
