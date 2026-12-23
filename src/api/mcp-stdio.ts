import { open } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';

export interface KernelClientConfig {
  url: string;
  token: string;
}

export interface McpStdioOptions {
  config: KernelClientConfig;
  input?: Readable;
  output?: Writable;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

type Framing = 'ndjson' | 'content-length';
type Message = { framing: Framing; body: Buffer };
type RpcId = number | string | null;
type RecordValue = Record<string, unknown>;

const maxBody = 1024 * 1024;
const maxResponseBody = 16 * 1024 * 1024;
const maxHeader = 8192;
const asciiHeader = /^content-(?:length|type)\s*:/i;
const utf8 = new TextDecoder('utf-8', { fatal: true });

class InvalidFrame extends Error {
  constructor(readonly framing: Framing) { super('Invalid stdio framing'); }
}

function record(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

export function kernelEndpoint(base: string, endpoint: '/mcp' | '/health' | `/api/projects/${string}/concurrency`): URL {
  let url: URL;
  try { url = new URL(base); } catch { throw new Error('Invalid kernel URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Kernel URL must be an HTTP or HTTPS base URL without credentials, query or fragment');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/mcp$/, '');
  url.pathname = path + endpoint;
  return url;
}

function validateConfig(value: unknown): KernelClientConfig {
  const config = record(value);
  if (typeof config?.url !== 'string' || typeof config.token !== 'string' || !/^[A-Za-z0-9._~+/\-]+=*$/.test(config.token)) {
    throw new Error('A kernel URL and valid bearer token are required');
  }
  kernelEndpoint(config.url, '/mcp');
  return { url: config.url, token: config.token };
}

export async function loadKernelClientConfig(env: NodeJS.ProcessEnv = process.env): Promise<KernelClientConfig> {
  const path = env.AGENT_KERNEL_CLIENT_CONFIG;
  if (path !== undefined) {
    try {
      const handle = await open(path, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxHeader) throw new Error('Invalid client config file');
        const content = Buffer.alloc(maxHeader + 1);
        const { bytesRead } = await handle.read(content, 0, content.length, 0);
        if (bytesRead > maxHeader) throw new Error('Client config too large');
        return validateConfig(JSON.parse(utf8.decode(content.subarray(0, bytesRead))));
      } finally { await handle.close(); }
    } catch { throw new Error('Invalid or unreadable AGENT_KERNEL_CLIENT_CONFIG'); }
  }
  return validateConfig({ url: env.AGENT_KERNEL_URL, token: env.AGENT_KERNEL_TOKEN });
}

async function* messages(input: Readable): AsyncGenerator<Message> {
  let data: Buffer = Buffer.alloc(0);
  let expected: number | undefined;
  let header = false;
  for await (const chunk of input) {
    data = Buffer.concat([data, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
    while (data.length) {
      if (expected !== undefined) {
        if (data.length < expected) break;
        const body = data.subarray(0, expected);
        data = data.subarray(expected);
        expected = undefined;
        header = false;
        yield { framing: 'content-length', body };
        continue;
      }

      const lineEnd = data.indexOf(10);
      const leading = data.subarray(0, lineEnd === -1 ? Math.min(maxHeader, data.length) : lineEnd).toString('ascii');
      header = asciiHeader.test(leading);
      if (header) {
        const separator = data.indexOf('\r\n\r\n');
        if (separator === -1) {
          if (data.length > maxHeader) throw new InvalidFrame('content-length');
          break;
        }
        if (separator > maxHeader) throw new InvalidFrame('content-length');
        const headers = data.subarray(0, separator).toString('ascii').split('\r\n');
        const sizes = headers.filter((line) => /^content-length\s*:/i.test(line));
        const length = sizes.length === 1 ? /^content-length\s*:[ \t]*(\d+)[ \t]*$/i.exec(sizes[0]!)?.[1] : undefined;
        expected = Number(length);
        if (!Number.isSafeInteger(expected) || expected < 1 || expected > maxBody) throw new InvalidFrame('content-length');
        data = data.subarray(separator + 4);
        continue;
      }

      if (lineEnd === -1) {
        if (data.length > maxBody) throw new InvalidFrame('ndjson');
        break;
      }
      if (lineEnd > maxBody) throw new InvalidFrame('ndjson');
      const body = data.subarray(0, lineEnd);
      data = data.subarray(lineEnd + 1);
      if (body.toString('utf8').trim()) yield { framing: 'ndjson', body };
    }
  }
  if (expected !== undefined || header) throw new InvalidFrame('content-length');
  if (data.toString('utf8').trim()) yield { framing: 'ndjson', body: data };
}

function rpcError(id: RpcId, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function redact(value: unknown, token: string): unknown {
  if (typeof value === 'string') return value.replaceAll(token, '[redacted]');
  if (Array.isArray(value)) return value.map((entry: unknown) => redact(entry, token));
  const object = record(value);
  return object ? Object.fromEntries(Object.entries(object).map(([key, entry]) =>
    [key.replaceAll(token, '[redacted]'), redact(entry, token)])) : value;
}

function safeResponse(value: RecordValue, token: string): RecordValue {
  const id = typeof value.id === 'string' ? value.id.replaceAll(token, '[redacted]') : value.id;
  if (Object.hasOwn(value, 'result')) return { jsonrpc: '2.0', id, result: redact(value.result, token) };
  const error = record(value.error);
  if (!error || typeof error.code !== 'number' || !Number.isInteger(error.code) || typeof error.message !== 'string') {
    return rpcError(id as RpcId, -32002, 'Invalid kernel MCP response');
  }
  return { jsonrpc: '2.0', id, error: { code: error.code, message: error.message.replaceAll(token, '[redacted]'),
    ...(Object.hasOwn(error, 'data') ? { data: redact(error.data, token) } : {}) } };
}

async function writeMessage(output: Writable, framing: Framing, message: unknown): Promise<void> {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const frame = framing === 'content-length'
    ? Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]) : Buffer.concat([body, Buffer.from('\n')]);
  await new Promise<void>((resolve, reject) => output.write(frame, (error) => error ? reject(error) : resolve()));
}

export async function readKernelJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing kernel response body');
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      length += result.value.length;
      if (length > maxResponseBody) {
        await reader.cancel();
        throw new Error('Kernel response too large');
      }
      parts.push(result.value);
    }
    return JSON.parse(utf8.decode(Buffer.concat(parts, length)));
  } finally { reader.releaseLock(); }
}

/** Pumps stdio until EOF. Protocol traffic is written only to the supplied output stream. */
export async function runMcpStdio(options: McpStdioOptions): Promise<void> {
  const { url, token } = validateConfig(options.config);
  const endpoint = kernelEndpoint(url, '/mcp');
  const request = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error('Invalid MCP request timeout');
  const output = options.output ?? process.stdout;
  let protocolVersion: string | undefined;
  try {
    for await (const message of messages(options.input ?? process.stdin)) {
      const send = (value: RecordValue): Promise<void> => writeMessage(output, message.framing, safeResponse(value, token));
      let body: RecordValue | undefined;
      try { body = record(JSON.parse(utf8.decode(message.body))); } catch {
        await send(rpcError(null, -32700, 'Parse error'));
        continue;
      }
      const id = body?.id;
      const hasId = body !== undefined && Object.hasOwn(body, 'id');
      if (body?.jsonrpc === '2.0' && !Object.hasOwn(body, 'method') &&
          (!hasId || Object.hasOwn(body, 'result') || Object.hasOwn(body, 'error'))) continue;
      const validId = typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id));
      if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string' || (hasId && !validId)) {
        await send(rpcError(null, -32600, 'Invalid Request'));
        continue;
      }
      const replyId = validId ? id : null;
      let result: RecordValue;
      try {
        const response = await request(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
            ...(protocolVersion ? { 'MCP-Protocol-Version': protocolVersion } : {}) }, body: message.body.toString('utf8') });
        if (!hasId) {
          await response.body?.cancel();
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          result = rpcError(replyId, -32001, `Kernel MCP request failed (HTTP ${response.status})`);
        } else {
          const reply = record(await readKernelJson(response));
          if (!reply || reply.jsonrpc !== '2.0' || reply.id !== replyId || (Object.hasOwn(reply, 'result') === Object.hasOwn(reply, 'error'))) {
            result = rpcError(replyId, -32002, 'Invalid kernel MCP response');
          } else {
            result = reply;
            const version = record(reply.result)?.protocolVersion;
            if (body.method === 'initialize' && typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version)) protocolVersion = version;
          }
        }
      } catch {
        if (!hasId) continue;
        result = rpcError(replyId, -32000, 'Kernel MCP transport failed');
      }
      await send(result);
    }
  } catch (error) {
    if (error instanceof InvalidFrame) {
      await writeMessage(output, error.framing, safeResponse(rpcError(null, -32700, 'Invalid stdio frame'), token));
      return;
    }
    throw new Error('MCP stdio stream failed');
  }
}
