import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { CompletionEventHub } from './event-hub.js';

const maxMessage = 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const guid = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function frame(opcode: number, payload: Buffer): Buffer {
  const size = payload.length;
  const header = Buffer.alloc(size < 126 ? 2 : size <= 65_535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  header[1] = size < 126 ? size : size <= 65_535 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(size, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(size), 2);
  return Buffer.concat([header, payload]);
}

export function upgradeKey(request: IncomingMessage): string | null {
  const key = request.headers['sec-websocket-key'];
  if (request.method !== 'GET' || request.httpVersionMajor !== 1 || request.httpVersionMinor < 1
    || request.headers.upgrade?.toLowerCase() !== 'websocket'
    || !request.headers.connection?.split(',').some((part) => part.trim().toLowerCase() === 'upgrade')
    || request.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key)
    || Buffer.from(key, 'base64').toString('base64') !== key) return null;
  return createHash('sha1').update(key + guid).digest('base64');
}

export function rejectUpgrade(socket: Duplex, status: number, label: string): void {
  socket.on('error', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

export class EventSocket {
  private data = Buffer.alloc(0);
  private chunks: Buffer[] = [];
  private fragmented = false;
  private fragmentLength = 0;
  private ended = false;
  private subscription: ReturnType<CompletionEventHub['subscribe']> | undefined;
  private initialTimer: NodeJS.Timeout | undefined;

  constructor(private readonly socket: Duplex, private readonly hub: CompletionEventHub, key: string,
    afterSeq: number | undefined, head: Buffer, onClose: () => void) {
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      clearTimeout(this.initialTimer);
      this.subscription?.close();
      onClose();
    });
    socket.on('end', () => socket.end());
    socket.on('drain', () => this.subscription?.resume());
    socket.on('data', (chunk: Buffer) => this.ingest(chunk));
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
    if (afterSeq !== undefined) this.subscribe(afterSeq);
    else {
      const current = hub.latestSeq();
      this.initialTimer = setTimeout(() => this.subscribe(current), 50);
    }
    if (head.length) this.ingest(head);
  }

  close(): void { this.finish(1001); }

  private subscribe(afterSeq: number): void {
    if (this.subscription || this.ended) return;
    clearTimeout(this.initialTimer);
    this.subscription = this.hub.subscribe(afterSeq,
      (event) => this.socket.write(frame(1, Buffer.from(JSON.stringify(event)))), () => this.finish(1011));
  }

  private finish(code: number, payload?: Buffer): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.initialTimer);
    this.subscription?.close();
    if (!payload) {
      payload = Buffer.alloc(2);
      payload.writeUInt16BE(code);
    }
    this.socket.end(frame(8, payload), () => this.socket.destroy());
  }

  private message(payload: Buffer): void {
    let text: string;
    try { text = decoder.decode(payload); } catch { this.finish(1007); return; }
    try {
      const value = JSON.parse(text) as { type?: string; afterSeq?: number } | null;
      if (value?.type !== 'subscribe' || !Number.isSafeInteger(value.afterSeq) || value.afterSeq! < 0) {
        this.finish(1008);
      } else if (!this.subscription) {
        this.subscribe(value.afterSeq!);
      }
    } catch { this.finish(1007); }
  }

  private ingest(chunk: Buffer): void {
    if (this.ended) return;
    this.data = Buffer.concat([this.data, chunk]);
    while (this.data.length >= 2 && !this.ended) {
      const flags = this.data[0]!;
      const size = this.data[1]!;
      const fin = (flags & 0x80) !== 0;
      const opcode = flags & 0x0f;
      let length = size & 0x7f;
      let offset = 2;
      if ((flags & 0x70) || !(size & 0x80) || ![0, 1, 2, 8, 9, 10].includes(opcode)
        || (opcode >= 8 && (!fin || length > 125))) { this.finish(1002); return; }
      if (length === 126) {
        if (this.data.length < 4) return;
        length = this.data.readUInt16BE(2);
        if (length < 126) { this.finish(1002); return; }
        offset = 4;
      } else if (length === 127) {
        if (this.data.length < 10) return;
        const wide = this.data.readBigUInt64BE(2);
        if (wide <= 65_535n || (wide >> 63n) !== 0n) { this.finish(1002); return; }
        if (wide > BigInt(maxMessage)) { this.finish(1009); return; }
        length = Number(wide);
        offset = 10;
      }
      if (this.data.length < offset + 4 + length) return;
      const mask = this.data.subarray(offset, offset + 4);
      const payload = Buffer.allocUnsafe(length);
      for (let i = 0; i < length; i += 1) payload[i] = this.data[offset + 4 + i]! ^ mask[i % 4]!;
      this.data = this.data.subarray(offset + 4 + length);
      this.accept(opcode, fin, payload);
    }
  }

  private accept(opcode: number, fin: boolean, payload: Buffer): void {
    if (opcode === 8) {
      if (payload.length === 1) { this.finish(1002); return; }
      if (payload.length >= 2) {
        const code = payload.readUInt16BE(0);
        if (code < 1000 || [1004, 1005, 1006, 1015].includes(code) || (code >= 1016 && code < 3000) || code >= 5000) {
          this.finish(1002);
          return;
        }
        try { decoder.decode(payload.subarray(2)); } catch { this.finish(1007); return; }
      }
      this.finish(1000, payload);
      return;
    }
    if (opcode === 9) { this.socket.write(frame(10, payload)); return; }
    if (opcode === 10) return;
    if ((opcode === 0) !== this.fragmented) { this.finish(1002); return; }
    if (opcode === 2) { this.finish(1003); return; }
    if (!this.subscription) clearTimeout(this.initialTimer);
    if (fin && !this.fragmented) { this.message(payload); return; }
    this.fragmentLength += payload.length;
    if (this.fragmentLength > maxMessage) { this.finish(1009); return; }
    this.chunks.push(payload);
    this.fragmented = !fin;
    if (fin) {
      const message = Buffer.concat(this.chunks, this.fragmentLength);
      this.chunks = [];
      this.fragmentLength = 0;
      this.message(message);
    }
  }
}
