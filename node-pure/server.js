'use strict';
/*
 * memo-web gateway: a tiny personal notes page plus a WebSocket
 * gateway endpoint, written in pure Node with built-in modules only.
 * No third-party dependencies, no downloaded binaries.
 *
 * The gateway speaks the same framing as the earlier single-file
 * gateway this project used: a WebSocket upgrade on WS_PATH, then
 * binary frames whose first payload is
 *   <token>\r\n <CMD 0x01> <ATYP> <host> <port>\r\n <first bytes>
 * where <token> is the TOKEN env value in plain text or its
 * sha224 hex, CMD must be 0x01, and ATYP is 1 (IPv4), 3 (domain)
 * or 4 (IPv6). Payloads are forwarded in 8 KiB chunks in both
 * directions. A bad token or an unreachable target just closes
 * the connection. Ping frames get a pong; close frames end it.
 */

const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 1048576;
const MAX_HEADER = 8192;
const CHUNK = 8192;

const WS_PATH = (() => {
  const p = process.env.WS_PATH || '/ce65f4d7e7fd22951a6f9cb1';
  return p.startsWith('/') ? p : '/' + p;
})();
const TOKEN = process.env.PASSWORD || process.env.UUID || '';
const PORT = parseInt(process.env.PORT || '80', 10) || 80;

const HOME = fs.readFileSync(
  fs.existsSync(path.join(__dirname, 'index.html'))
    ? path.join(__dirname, 'index.html')
    : path.join(__dirname, 'homepage.html')
);

function log(msg) {
  console.log('[gateway] ' + msg);
}

/* ---------- WebSocket frame I/O over a raw socket ---------- */

class WsConn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.ended = false;
    socket.on('data', (data) => {
      this.buf = Buffer.concat([this.buf, data]);
      this._flush();
    });
    socket.on('end', () => this._close());
    socket.on('error', () => this._close());
    socket.on('close', () => this._close());
  }

  _close() {
    if (this.ended) return;
    this.ended = true;
    for (const w of this.waiters) w.reject(new Error('closed'));
    this.waiters = [];
  }

  _flush() {
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const w = this.waiters[i];
      if (this.buf.length >= w.n) {
        this.waiters.splice(i, 1);
        w.resolve(this.buf.subarray(0, w.n));
        this.buf = this.buf.subarray(w.n);
      }
    }
  }

  readExact(n) {
    if (this.buf.length >= n) {
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return Promise.resolve(out);
    }
    if (this.ended) return Promise.reject(new Error('closed'));
    return new Promise((resolve, reject) => {
      this.waiters.push({ n, resolve, reject });
    });
  }

  writeFrame(opcode, payload) {
    if (this.ended) return;
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      head = Buffer.alloc(4);
      head[0] = 0x80 | opcode;
      head[1] = 126;
      head.writeUInt16BE(len, 2);
    } else {
      head = Buffer.alloc(10);
      head[0] = 0x80 | opcode;
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([head, payload]));
  }

  writeChunk(data) {
    for (let i = 0; i < data.length; i += CHUNK) {
      this.writeFrame(0x2, data.subarray(i, i + CHUNK));
    }
  }

  // Next data payload, or null on close/error. Ping is answered here.
  async readChunk() {
    for (;;) {
      const head = await this.readExact(2);
      const opcode = head[0] & 0x0f;
      const masked = (head[1] & 0x80) !== 0;
      let length = head[1] & 0x7f;
      if (length === 126) {
        length = (await this.readExact(2)).readUInt16BE(0);
      } else if (length === 127) {
        const big = (await this.readExact(8)).readBigUInt64BE(0);
        if (big > BigInt(MAX_FRAME)) return null;
        length = Number(big);
      }
      if (length > MAX_FRAME) return null;
      let maskKey = null;
      if (masked) maskKey = await this.readExact(4);
      let payload = length ? await this.readExact(length) : Buffer.alloc(0);
      if (masked && maskKey) {
        const out = Buffer.alloc(payload.length);
        for (let i = 0; i < payload.length; i++) {
          out[i] = payload[i] ^ maskKey[i % 4];
        }
        payload = out;
      }
      if (opcode === 0x8) return null; // close
      if (opcode === 0x9) {
        this.writeFrame(0xA, payload); // ping -> pong
        continue;
      }
      if (opcode === 0xA) continue; // pong, ignore
      return payload; // data frame (binary / text / continuation)
    }
  }
}

/* ---------- gateway header parsing (mirrors the earlier gateway) ---------- */

function parseHeader(buf) {
  const crlf = buf.indexOf('\r\n');
  if (crlf < 0) return null;
  if (buf.length < crlf + 2 + 2 + 2) return null;
  const rest = buf.subarray(crlf + 2);
  const cmd = rest[0];
  if (cmd !== 1) throw new Error('unsupported cmd');
  const atyp = rest[1];
  let idx = 2;
  let host;
  if (atyp === 1) {
    if (rest.length < idx + 4 + 2 + 2) return null;
    host = Array.from(rest.subarray(idx, idx + 4)).join('.');
    idx += 4;
  } else if (atyp === 3) {
    if (rest.length < idx + 1) return null;
    const dlen = rest[idx];
    idx += 1;
    if (rest.length < idx + dlen + 2 + 2) return null;
    host = rest.subarray(idx, idx + dlen).toString('utf8');
    idx += dlen;
  } else if (atyp === 4) {
    if (rest.length < idx + 16 + 2 + 2) return null;
    host = compressIPv6(rest.subarray(idx, idx + 16));
    idx += 16;
  } else {
    throw new Error('unsupported atyp');
  }
  const port = rest.readUInt16BE(idx);
  idx += 2;
  if (rest[idx] !== 0x0d || rest[idx + 1] !== 0x0a) {
    throw new Error('bad header ending');
  }
  idx += 2;
  const tokenLine = buf.subarray(0, crlf).toString('utf8');
  return { tokenLine, host, port, first: Buffer.from(rest.subarray(idx)) };
}

function compressIPv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i <= 8; i++) {
    if (i < 8 && groups[i] === '0') {
      if (curStart < 0) {
        curStart = i;
        curLen = 1;
      } else {
        curLen++;
      }
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) return groups.join(':');
  const left = groups.slice(0, bestStart).join(':');
  const right = groups.slice(bestStart + bestLen).join(':');
  return left + '::' + right;
}

/* ---------- one gateway session ---------- */

async function handleGateway(socket) {
  const ws = new WsConn(socket);
  let acc = Buffer.alloc(0);
  let parsed = null;
  try {
    while (parsed === null) {
      try {
        parsed = parseHeader(acc);
      } catch (e) {
        socket.destroy();
        return;
      }
      if (parsed === null) {
        if (acc.length > MAX_HEADER) {
          socket.destroy();
          return;
        }
        const chunk = await withTimeout(ws.readChunk(), 10000);
        if (chunk === null) {
          socket.destroy();
          return;
        }
        acc = Buffer.concat([acc, chunk]);
      }
    }
  } catch (e) {
    socket.destroy();
    return;
  }

  const { tokenLine, host, port, first } = parsed;
  if (!TOKEN || !host || port < 1 || port > 65535) {
    socket.destroy();
    return;
  }
  const expectedHex = crypto.createHash('sha224').update(TOKEN).digest('hex');
  if (tokenLine !== TOKEN && tokenLine !== expectedHex) {
    socket.destroy();
    return;
  }

  let target;
  try {
    target = await withTimeout(
      new Promise((resolve, reject) => {
        const s = net.connect(port, host);
        s.once('connect', () => resolve(s));
        s.once('error', reject);
      }),
      10000
    );
  } catch (e) {
    socket.destroy();
    return;
  }

  let closed = false;
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    try {
      target.destroy();
    } catch (e) {}
    try {
      ws.writeFrame(0x8, Buffer.alloc(0));
    } catch (e) {}
    try {
      socket.destroy();
    } catch (e) {}
  };

  if (first.length) target.write(first);
  target.on('error', closeBoth);
  target.on('close', closeBoth);
  target.on('data', (data) => {
    if (!closed) ws.writeChunk(data);
  });

  (async () => {
    try {
      for (;;) {
        const chunk = await ws.readChunk();
        if (chunk === null) break;
        if (closed) break;
        target.write(chunk);
      }
    } catch (e) {}
    closeBoth();
  })();
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), ms)
    ),
  ]);
}

/* ---------- HTTP front: notes page + gateway upgrade ---------- */

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method === 'GET' && (url === '/' || url === '/health' || url === '/status')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': HOME.length,
    });
    res.end(HOME);
    return;
  }
  const body = Buffer.from('not found\n');
  res.writeHead(404, { 'Content-Type': 'text/plain', 'Content-Length': body.length });
  res.end(body);
});

server.on('upgrade', (req, socket, head) => {
  const url = (req.url || '').split('?')[0];
  const key = req.headers['sec-websocket-key'];
  if (
    req.method !== 'GET' ||
    url !== WS_PATH ||
    (req.headers.upgrade || '').toLowerCase() !== 'websocket' ||
    !key
  ) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' +
      accept +
      '\r\n\r\n'
  );
  if (head && head.length) socket.unshift(head);
  handleGateway(socket);
});

server.listen(PORT, '0.0.0.0', () => {
  if (!TOKEN) log('Warning: token not configured');
  log('listening on ' + PORT + ' path ' + WS_PATH);
});
