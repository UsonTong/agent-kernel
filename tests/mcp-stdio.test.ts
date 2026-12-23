import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runMcpStdio } from '../src/api/mcp-stdio.js';
import { createKernelApiServer, Ledger } from '../src/index.js';

const token = 'kernel-stdio-fixture-bearer-abcdef';
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
type Framing = 'headers' | 'lines';

async function invokeBridge(t: TestContext, overrides: NodeJS.ProcessEnv, input: Buffer[]) {
  const child = spawn(process.execPath, [cli, 'mcp-stdio'], { env: { ...process.env,
    AGENT_KERNEL_CLIENT_CONFIG: undefined, AGENT_KERNEL_URL: undefined, AGENT_KERNEL_TOKEN: undefined, ...overrides },
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') child.kill();
  });
  const limit = setTimeout(() => child.kill(), 20_000);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  try {
    for (const part of input) {
      child.stdin.write(part);
      if (input.length > 1) await delay(10);
    }
    child.stdin.end();
    const [code, signal] = await closed;
    assert.equal(signal, null);
    return { code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') };
  } finally { clearTimeout(limit); }
}

function encode(value: unknown, framing: Framing): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  if (framing === 'lines') return Buffer.concat([body, Buffer.from('\n')]);
  const headers = Buffer.from(`Content-Length: ${body.length}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n`);
  return Buffer.concat([headers, body]);
}

type Reply = { jsonrpc: string; id: number; result?: { protocolVersion?: string; tools?: { name: string }[];
  structuredContent?: Record<string, unknown>; content?: { text: string }[] }; error?: { code: number; message: string; data?: unknown } };

function decode(data: Buffer, framing: Framing): Reply[] {
  if (framing === 'lines') return data.toString('utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as Reply);
  const replies: Reply[] = [];
  while (data.length) {
    const separator = data.indexOf('\r\n\r\n');
    assert.ok(separator > 0);
    const match = /^Content-Length: (\d+)$/.exec(data.subarray(0, separator).toString('ascii'));
    assert.ok(match);
    const end = separator + 4 + Number(match[1]);
    assert.ok(end <= data.length);
    replies.push(JSON.parse(data.subarray(separator + 4, end).toString('utf8')) as Reply);
    data = data.subarray(end);
  }
  return replies;
}

function request(id: number, method: string, params?: object) {
  return { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
}

for (const framing of ['headers', 'lines'] as const) {
  test(`mcp-stdio emits no ${framing} frames for failed notifications or client responses`, async () => {
    const cases = [
      ['HTTP 500', 'notifications/cancelled', () => new Response('unavailable', { status: 500 })],
      ['HTTP 400', 'notifications/roots/list_changed', () => new Response('bad request', { status: 400 })],
      ['connection refused', 'notifications/cancelled', () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }) });
      }],
      ['invalid JSON', 'notifications/roots/list_changed', () => new Response('not JSON')],
    ] as const;
    const input: object[] = [];
    for (const [index, [, method]] of cases.entries()) {
      input.push({ jsonrpc: '2.0', method }, request(index + 1, 'tools/list'));
    }
    input.push(
      { jsonrpc: '2.0', id: 10, result: {} }, request(5, 'ping'),
      { jsonrpc: '2.0', id: null, error: { code: -32601, message: 'Method not found' } }, request(6, 'ping'),
      { jsonrpc: '2.0', params: {} }, request(7, 'ping'),
    );

    let notificationCount = 0;
    const chunks: Buffer[] = [];
    const output = new Writable({ write(chunk: Buffer, _encoding, callback) { chunks.push(chunk); callback(); } });
    const forwarded: object[] = [];
    const replies = input.filter((body) => 'method' in body && 'id' in body).map((body) => ({
      jsonrpc: '2.0', id: body.id, result: body.method === 'tools/list' ? { tools: [] } : {},
    }));
    await runMcpStdio({
      config: { url: 'http://127.0.0.1', token },
      input: Readable.from([Buffer.concat(input.map((body) => encode(body, framing)))]),
      output,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        forwarded.push(body);
        if (!Object.hasOwn(body, 'id')) return cases[notificationCount++]![2]();
        return Response.json(replies.find((reply) => reply.id === body.id));
      },
    });
    assert.equal(notificationCount, cases.length);
    assert.deepEqual(forwarded, input.filter((body) => 'method' in body));
    const stdout = Buffer.concat(chunks);
    if (framing === 'lines') {
      assert.deepEqual(stdout, Buffer.concat(replies.map((reply) => encode(reply, framing))));
    } else {
      const expected = replies.map((reply) => {
        const body = JSON.stringify(reply);
        return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
      }).join('');
      assert.deepEqual(stdout, Buffer.from(expected));
    }
  });

  test(`mcp-stdio relays initialization, tools and notifications through real ${framing} pipes`, async (t) => {
    const root = mkdtempSync(join(process.cwd(), '.test-tmp-mcp-stdio-'));
    const ledger = new Ledger(join(root, 'ledger.sqlite'));
    const api = createKernelApiServer({ ledger, token, port: 0 });
    try {
      const { port } = await api.listen();
      const url = `http://127.0.0.1:${port}`;
      ledger.db.prepare(`INSERT INTO projects
        (id,name,repo_path,default_branch,verify_command,created_at,updated_at) VALUES ('p','项目',?,'main','node test',0,0)`).run(root);
      const config = join(root, 'kernel client.json');
      writeFileSync(config, JSON.stringify({ url: url + '/mcp', token }), { mode: 0o600 });
      const env = framing === 'headers' ? { AGENT_KERNEL_CLIENT_CONFIG: config } :
        { AGENT_KERNEL_URL: url, AGENT_KERNEL_TOKEN: token };
      const title = '经 stdio 创建任务 🔧';
      const input = Buffer.concat([
        request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: '验收', version: '1.0' } }),
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        request(2, 'tools/list'),
        request(3, 'tools/call', { name: 'enqueue_task', arguments: { id: 'stdio-task', projectId: 'p', title } }),
        request(4, 'tools/call', { name: 'kernel_status' }),
      ].map((value) => encode(value, framing)));
      const unicodeStart = input.indexOf(Buffer.from('🔧'));
      assert.ok(unicodeStart > 0);
      const result = await invokeBridge(t, env, [input.subarray(0, 8), input.subarray(8, unicodeStart + 1), input.subarray(unicodeStart + 1)]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr.includes(token), false);
      const replies = decode(result.stdout, framing);
      assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3, 4], 'the accepted notification creates no response');
      assert.ok(replies.every((reply) => reply.jsonrpc === '2.0' && reply.result && !reply.error));
      assert.equal(replies[0]?.result?.protocolVersion, '2025-06-18');
      assert.ok(replies[1]?.result?.tools?.some((tool) => tool.name === 'enqueue_task'));
      assert.equal(JSON.parse(replies[2]!.result!.content![0]!.text).title, title);
      assert.equal(JSON.parse(replies[3]!.result!.content![0]!.text).status, 'ok');
      const task = ledger.db.prepare('SELECT title,status FROM tasks WHERE id=?').get('stdio-task');
      assert.equal(task?.title, title);
      assert.equal(task?.status, 'queued');
      const invalid = 'incorrect-kernel-bearer';
      if (framing === 'lines') {
        const unauthorized = await invokeBridge(t, { AGENT_KERNEL_URL: url, AGENT_KERNEL_TOKEN: invalid },
          [encode(request(5, 'tools/list'), framing)]);
        assert.equal(unauthorized.code, 0);
        assert.deepEqual(decode(unauthorized.stdout, framing), [
          { jsonrpc: '2.0', id: 5, error: { code: -32001, message: 'Kernel MCP request failed (HTTP 401)' } },
        ]);
        assert.equal((unauthorized.stdout.toString() + unauthorized.stderr).includes(invalid), false);
      }
    } finally {
      await api.close();
      ledger.close();
      rmSync(root, { recursive: true, maxRetries: 3 });
    }
  });
}

test('mcp-stdio does not expose a bearer echoed by upstream HTTP or JSON-RPC errors', async (t) => {
  const server = createServer((incoming, response) => {
    const received = incoming.headers.authorization;
    if (received !== `Bearer ${token}`) {
      response.writeHead(400).end();
      return;
    }
    incoming.setEncoding('utf8');
    let content = '';
    incoming.on('data', (chunk: string) => { content += chunk; });
    incoming.on('end', () => {
      const { id } = JSON.parse(content);
      if (id === 1) response.writeHead(500).end(received);
      else if (id === 2) response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id, error: { code: -32602, message: `Access to ${received} failed`, data: { [token]: [received] } },
      }));
      else response.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const output = await invokeBridge(t, { AGENT_KERNEL_URL: `http://127.0.0.1:${address.port}`, AGENT_KERNEL_TOKEN: token },
      [Buffer.concat([1, 2, 3].map((id) => encode(request(id, 'tools/list'), 'lines')))]);
    assert.equal(output.code, 0, output.stderr);
    const replies = decode(output.stdout, 'lines');
    assert.deepEqual(replies.map((reply) => [reply.id, reply.error?.code]), [[1, -32001], [2, -32602], [3, -32000]]);
    assert.match(replies[1]!.error!.message, /\[redacted\]/);
    assert.equal((output.stdout.toString() + output.stderr).includes(token), false);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('mcp-stdio relays kernel JSON-RPC responses larger than 1 MB without transport failure', async (t) => {
  const payload = 'a'.repeat(1_500_000);
  const server = createServer((incoming, response) => {
    incoming.resume();
    incoming.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: payload }] },
      }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const output = await invokeBridge(t, { AGENT_KERNEL_URL: `http://127.0.0.1:${address.port}`, AGENT_KERNEL_TOKEN: token },
      [encode(request(1, 'tools/call', { name: 'list_tasks', arguments: {} }), 'lines')]);
    assert.equal(output.code, 0, output.stderr);
    const replies = decode(output.stdout, 'lines');
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.error, undefined);
    assert.equal(replies[0]!.result!.content![0]!.text.length, payload.length);
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
