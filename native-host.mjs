#!/usr/bin/env node
/**
 * Chromium Native Messaging host for the Arc Session Bridge extension.
 *
 * Protocol:
 * - Talks to Arc extension over stdin/stdout using Chromium's 4-byte LE uint32 length-prefixed JSON.
 * - Exposes a local 0600 Unix domain socket at ~/.config/arc-session-bridge/bridge.sock
 *   so `arc-export --mode extension` (or any agent) can pull cookies/storage on demand.
 * - Also supports `save_export` messages pushed from the extension popup.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  BRIDGE_CONFIG_DIR,
  BRIDGE_EXPORTS_DIR,
  BRIDGE_SOCKET_PATH,
  normalizeExtensionCookies,
  toPlaywrightStorageState,
  writeSecretFile,
} from './lib.mjs';

export function encodeNativeMessage(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

export function createNativeMessageParser(onMessage) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const len = buffer.readUInt32LE(0);
      if (len > 32 * 1024 * 1024) {
        throw new Error(`Native message too large: ${len}`);
      }
      if (buffer.length < 4 + len) break;
      const body = buffer.subarray(4, 4 + len).toString('utf8');
      buffer = buffer.subarray(4 + len);
      onMessage(JSON.parse(body));
    }
  };
}

export function startNativeHost({
  input = process.stdin,
  output = process.stdout,
  socketPath = BRIDGE_SOCKET_PATH,
  exportsDir = BRIDGE_EXPORTS_DIR,
} = {}) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(socketPath)) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // ignore
    }
  }

  const pending = new Map(); // id -> { resolve, reject, timer }

  function sendToExtension(msg) {
    output.write(encodeNativeMessage(msg));
  }

  function requestExtension(payload, timeoutMs = 7000) {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Extension did not respond in time'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sendToExtension({ ...payload, id });
    });
  }

  const parseChunk = createNativeMessageParser((msg) => {
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg);
      return;
    }

    // Extension-initiated popup push: write directly to 0600 exports dir
    if (msg.action === 'save_export') {
      try {
        fs.mkdirSync(exportsDir, { recursive: true, mode: 0o700 });
        const safeLabel = String(msg.label || 'export')
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'export';
        const outPath = path.join(exportsDir, `${safeLabel}-state.json`);
        const cookies = normalizeExtensionCookies(msg.cookies || []);
        const state = toPlaywrightStorageState(cookies, msg.origins || []);
        writeSecretFile(outPath, `${JSON.stringify(state, null, 2)}\n`);
        sendToExtension({
          id: msg.id,
          ok: true,
          path: outPath,
          cookieCount: cookies.length,
          originCount: (msg.origins || []).length,
        });
      } catch (err) {
        sendToExtension({ id: msg.id, ok: false, error: err.message });
      }
      return;
    }

    if (msg.action === 'hello') {
      sendToExtension({ id: msg.id, ok: true, socketPath });
    }
  });

  input.on('data', (chunk) => {
    try {
      parseChunk(chunk);
    } catch {
      process.exit(1);
    }
  });

  const server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', async (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const rawLine = buf.slice(0, nl);
      buf = buf.slice(nl + 1);

      let req;
      try {
        req = JSON.parse(rawLine);
      } catch (err) {
        conn.end(`${JSON.stringify({ ok: false, error: `Invalid JSON: ${err.message}` })}\n`);
        return;
      }

      if (req.action === 'ping') {
        try {
          const pong = await requestExtension({ action: 'ping' }, 2000);
          conn.end(`${JSON.stringify({ ok: Boolean(pong.ok), bridge: 'arc-extension' })}\n`);
        } catch (err) {
          conn.end(`${JSON.stringify({ ok: false, error: err.message })}\n`);
        }
        return;
      }

      try {
        const res = await requestExtension(req, 7000);
        conn.end(`${JSON.stringify(res)}\n`);
      } catch (err) {
        conn.end(`${JSON.stringify({ ok: false, error: err.message })}\n`);
      }
    });
  });

  server.listen(socketPath, () => {
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch {
      // ignore
    }
  });

  const cleanup = () => {
    try {
      server.close();
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    } catch {
      // ignore
    }
  };

  input.on('end', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });

  return { server, cleanup };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  fs.mkdirSync(BRIDGE_CONFIG_DIR, { recursive: true, mode: 0o700 });
  startNativeHost();
}
