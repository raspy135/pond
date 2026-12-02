// A small Chrome DevTools Protocol client over WebSocket, with no npm packages: Node's own WebSocket when it has one
// (Node 22+), else a minimal RFC 6455 client (text frames, client masking, fragmentation, ping/pong).
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

function miniSocket(url) {
  const ev = new EventEmitter();
  const u = new URL(url);
  const key = crypto.randomBytes(16).toString('base64');
  let sock = null;
  let buf = Buffer.alloc(0);
  let parts = [];
  const frame = (op, payload) => {
    const data = Buffer.from(payload);
    const len = data.length;
    const head = len < 126 ? Buffer.from([0x80 | op, 0x80 | len])
      : len < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, len >> 8, len & 255])
        : Buffer.concat([Buffer.from([0x80 | op, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(len)); return b; })()]);
    const mask = crypto.randomBytes(4);
    for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
    return Buffer.concat([head, mask, data]);
  };
  const req = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } });
  req.on('upgrade', (res, s, head) => {
    sock = s;
    buf = head;
    s.on('data', (d) => { buf = Buffer.concat([buf, d]); parse(); });
    s.on('close', () => ev.emit('close'));
    s.on('error', (e) => ev.emit('error', e));
    ev.emit('open');
    parse();
  });
  req.on('response', () => ev.emit('error', new Error('WebSocket upgrade refused')));
  req.on('error', (e) => ev.emit('error', e));
  req.end();
  function parse() {
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80; const op = buf[0] & 0x0f;
      let len = buf[1] & 0x7f; let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + len) return;
      const payload = buf.subarray(off, off + len);
      buf = buf.subarray(off + len);
      if (op === 0x9) { sock.write(frame(0xA, payload)); continue; } // ping → pong
      if (op === 0x8) { try { sock.end(); } catch { /* closed */ } continue; }
      if (op === 0x1 || op === 0x0) {
        parts.push(Buffer.from(payload));
        if (fin) { const text = Buffer.concat(parts).toString('utf8'); parts = []; ev.emit('message', text); }
      }
    }
  }
  return {
    send: (text) => sock?.write(frame(0x1, text)),
    close: () => { try { sock?.write(frame(0x8, '')); sock?.end(); } catch { /* closed */ } },
    on: (name, fn) => ev.on(name, fn),
  };
}

function openSocket(url) {
  if (typeof globalThis.WebSocket === 'function') {
    const ws = new globalThis.WebSocket(url);
    return {
      send: (t) => ws.send(t),
      close: () => { try { ws.close(); } catch { /* closed */ } },
      on: (name, fn) => {
        if (name === 'message') ws.addEventListener('message', (e) => fn(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8')));
        else ws.addEventListener(name, (e) => fn(name === 'error' ? new Error(e?.message || 'WebSocket error') : e));
      },
    };
  }
  return miniSocket(url);
}

// connectCdp(wsUrl) → { send(method, params), on(event, fn), close(), closed }
export function connectCdp(wsUrl, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const ws = openSocket(wsUrl);
    const ev = new EventEmitter();
    const waits = new Map();
    let id = 0;
    let opened = false;
    const api = {
      closed: false,
      send(method, params = {}) {
        if (api.closed) return Promise.reject(new Error('CDP connection closed'));
        const n = ++id;
        ws.send(JSON.stringify({ id: n, method, params }));
        return new Promise((res, rej) => {
          const t = setTimeout(() => { waits.delete(n); rej(new Error(`${method} timed out`)); }, 15_000);
          waits.set(n, { res, rej, t });
        });
      },
      on: (name, fn) => ev.on(name, fn),
      close: () => { api.closed = true; ws.close(); },
    };
    const timer = setTimeout(() => { if (!opened) { api.close(); reject(new Error('CDP connect timed out')); } }, timeoutMs);
    ws.on('open', () => { opened = true; clearTimeout(timer); resolve(api); });
    ws.on('message', (text) => {
      let m; try { m = JSON.parse(text); } catch { return; }
      if (m.id && waits.has(m.id)) {
        const w = waits.get(m.id); waits.delete(m.id); clearTimeout(w.t);
        if (m.error) w.rej(new Error(m.error.message || 'CDP error')); else w.res(m.result || {});
      } else if (m.method) ev.emit(m.method, m.params || {});
    });
    const down = (err) => {
      if (!opened) { clearTimeout(timer); reject(err instanceof Error ? err : new Error('CDP connection failed')); }
      if (api.closed && !opened) return;
      api.closed = true;
      for (const w of waits.values()) { clearTimeout(w.t); w.rej(new Error('CDP connection closed')); }
      waits.clear();
      ev.emit('close');
    };
    ws.on('close', () => down(new Error('closed')));
    ws.on('error', (e) => down(e));
  });
}
