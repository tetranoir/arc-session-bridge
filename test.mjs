#!/usr/bin/env node
/**
 * End-to-end tests for arc-export CLI and the Native Messaging extension bridge.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { deriveChromiumMacKey } from './lib.mjs';
import { createNativeMessageParser, encodeNativeMessage } from './native-host.mjs';

const execFileAsync = promisify(execFile);

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const CLI = path.join(ROOT, 'arc-export.mjs');
const NATIVE_HOST = path.join(ROOT, 'native-host.mjs');

function encryptV24Cookie(plainValue, hostKey, derivedKey) {
  const iv = Buffer.alloc(16, 0x20);
  const hostHash = crypto.createHash('sha256').update(hostKey, 'utf8').digest();
  const cipher = crypto.createCipheriv('aes-128-cbc', derivedKey, iv);
  const enc = Buffer.concat([cipher.update(Buffer.concat([hostHash, Buffer.from(plainValue, 'utf8')])), cipher.final()]);
  return Buffer.concat([Buffer.from('v10', 'ascii'), enc]);
}

function testE2eSqliteCli() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-e2e-sqlite-'));
  try {
    const profileDir = path.join(tmpDir, 'Default');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'Local State'),
      JSON.stringify({ profile: { info_cache: { Default: { name: 'TestProfile' } } } })
    );

    const derivedKey = deriveChromiumMacKey('e2e-safe-storage-secret');
    const keyCachePath = path.join(tmpDir, 'arc-key.bin');
    fs.writeFileSync(keyCachePath, derivedKey, { mode: 0o600 });

    const db = new DatabaseSync(path.join(profileDir, 'Cookies'));
    db.exec(`
      CREATE TABLE meta (key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
      INSERT INTO meta VALUES ('version', '24');
      CREATE TABLE cookies (
        host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB,
        path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER
      );
    `);
    const expires2030 = (1893456000 + 11644473600) * 1_000_000;
    const insert = db.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run('.google.com', 'SID', '', encryptV24Cookie('sid-e2e-val', '.google.com', derivedKey), '/', expires2030, 1, 1, 0);
    insert.run('.mercury.com', 'session', '', encryptV24Cookie('merc-e2e-val', '.mercury.com', derivedKey), '/', 0, 1, 1, 2);
    db.close();

    const outPath = path.join(tmpDir, 'state.json');
    execFileSync(process.execPath, [CLI, '--mode', 'sqlite', '--domains', 'google.com', '--out', outPath], {
      env: {
        ...process.env,
        ARC_USER_DATA_DIR: tmpDir,
        ARC_KEY_CACHE_PATH: keyCachePath,
        ARC_BRIDGE_SOCKET: path.join(tmpDir, 'missing.sock'),
      },
      stdio: 'pipe',
    });

    assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    const state = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(state.cookies.length, 1);
    assert.equal(state.cookies[0].name, 'SID');
    assert.equal(state.cookies[0].value, 'sid-e2e-val');
    assert.equal(state.cookies[0].sameSite, 'None');
    console.log('PASS: testE2eSqliteCli');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testE2eExtensionBridgeCli() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-e2e-ext-'));
  const socketPath = path.join(tmpDir, 'bridge.sock');
  const host = spawn(process.execPath, [NATIVE_HOST], {
    env: { ...process.env, ARC_BRIDGE_SOCKET: socketPath },
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  // Mock Arc extension over Native Messaging stdio
  host.stdout.on(
    'data',
    createNativeMessageParser((msg) => {
      if (msg.action === 'ping') {
        host.stdin.write(encodeNativeMessage({ id: msg.id, ok: true }));
      } else if (msg.action === 'export') {
        host.stdin.write(
          encodeNativeMessage({
            id: msg.id,
            ok: true,
            cookies: [
              {
                name: 'SESSION',
                value: 'ext-e2e-val',
                domain: '.mercury.com',
                path: '/',
                session: true,
                httpOnly: true,
                secure: true,
                sameSite: 'lax',
              },
            ],
            origins: [
              { origin: 'https://app.mercury.com', localStorage: [{ name: 'k', value: 'v' }] },
            ],
          })
        );
      }
    })
  );

  // Wait for native host socket
  for (let i = 0; i < 30 && !fs.existsSync(socketPath); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }

  try {
    const outPath = path.join(tmpDir, 'mercury-state.json');
    await execFileAsync(
      process.execPath,
      [CLI, '--mode', 'extension', '--domains', 'mercury.com', '--include-storage', '--out', outPath],
      {
        env: { ...process.env, ARC_BRIDGE_SOCKET: socketPath },
      }
    );

    assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(outPath).mode & 0o777, 0o600);
    const state = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(state.cookies[0].value, 'ext-e2e-val');
    assert.equal(state.origins[0].origin, 'https://app.mercury.com');
    console.log('PASS: testE2eExtensionBridgeCli');
  } finally {
    host.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

testE2eSqliteCli();
await testE2eExtensionBridgeCli();
console.log('ALL E2E TESTS PASSED');
