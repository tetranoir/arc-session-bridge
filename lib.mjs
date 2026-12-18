#!/usr/bin/env node
/**
 * Shared Chromium cookie decryption, domain matching, and formatting helpers.
 * Zero external dependencies (Node.js >= 22 built-in node:crypto & node:sqlite).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

export const ARC_USER_DATA_DIR =
  process.env.ARC_USER_DATA_DIR ||
  path.join(os.homedir(), 'Library', 'Application Support', 'Arc', 'User Data');

export const BRIDGE_CONFIG_DIR = path.join(
  os.homedir(),
  '.config',
  'arc-session-bridge'
);

export const BRIDGE_SOCKET_PATH =
  process.env.ARC_BRIDGE_SOCKET || path.join(BRIDGE_CONFIG_DIR, 'bridge.sock');
export const BRIDGE_EXPORTS_DIR = path.join(BRIDGE_CONFIG_DIR, 'exports');
export const CACHED_KEY_PATH =
  process.env.ARC_KEY_CACHE_PATH || path.join(BRIDGE_CONFIG_DIR, 'arc-key.bin');

const WEBKIT_EPOCH_OFFSET_SEC = 11644473600;
const CHROME_MAC_SALT = 'saltysalt';
const CHROME_MAC_ITERATIONS = 1003;
const CHROME_MAC_KEY_LEN = 16;
const CHROME_MAC_IV = Buffer.alloc(16, 0x20); // 16 ASCII spaces

/**
 * Resolve friendly profile names ("Personal", "Work") or directory names ("Default", "Profile 2").
 */
export function listArcProfiles(userDataDir = ARC_USER_DATA_DIR) {
  const localStatePath = path.join(userDataDir, 'Local State');
  if (!fs.existsSync(localStatePath)) {
    return [];
  }
  const localState = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
  const infoCache = localState?.profile?.info_cache ?? {};
  return Object.entries(infoCache).map(([dir, meta]) => ({
    dir,
    name: meta?.name ?? dir,
    cookiesPath: path.join(userDataDir, dir, 'Cookies'),
    hasCookies: fs.existsSync(path.join(userDataDir, dir, 'Cookies')),
  }));
}

export function resolveArcProfileDir(profile = 'Default', userDataDir = ARC_USER_DATA_DIR) {
  const direct = path.join(userDataDir, profile, 'Cookies');
  if (fs.existsSync(direct)) {
    return profile;
  }
  const profiles = listArcProfiles(userDataDir);
  const match = profiles.find(
    (p) => p.dir.toLowerCase() === profile.toLowerCase() || p.name.toLowerCase() === profile.toLowerCase()
  );
  if (match) return match.dir;
  throw new Error(
    `Arc profile "${profile}" not found. Available: ${profiles.map((p) => `${p.dir} (${p.name})`).join(', ') || 'none'}`
  );
}

/**
 * Domain matcher: query "google.com" matches "google.com", ".google.com", "mail.google.com", ".mail.google.com".
 */
export function domainMatches(cookieHost, requestedDomains) {
  if (!requestedDomains || requestedDomains.length === 0) return true;
  const host = String(cookieHost || '').toLowerCase().replace(/^\./, '');
  return requestedDomains.some((raw) => {
    const d = String(raw || '').trim().toLowerCase().replace(/^\./, '');
    if (!d) return false;
    return host === d || host.endsWith(`.${d}`);
  });
}

export function deriveChromiumMacKey(safeStoragePassword) {
  return crypto.pbkdf2Sync(
    Buffer.from(safeStoragePassword, 'utf8'),
    Buffer.from(CHROME_MAC_SALT, 'utf8'),
    CHROME_MAC_ITERATIONS,
    CHROME_MAC_KEY_LEN,
    'sha1'
  );
}

/**
 * Read "Arc Safe Storage" password from macOS Keychain.
 * Note: macOS may show a Keychain permission dialog.
 */
export function readArcSafeStorageKey() {
  const out = execFileSync(
    'security',
    ['find-generic-password', '-s', 'Arc Safe Storage', '-a', 'Arc', '-w'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  );
  return out.replace(/\r?\n$/, '');
}

/**
 * Load the cached 16-byte derived AES key from 0600 file if present; otherwise read from
 * macOS Keychain once, derive the key, and cache it so Keychain is never prompted again.
 */
export function getOrCacheDerivedArcKey({
  cachePath = CACHED_KEY_PATH,
  useCache = true,
  forceRefresh = false,
  passwordProvider = readArcSafeStorageKey,
} = {}) {
  if (useCache && !forceRefresh && fs.existsSync(cachePath)) {
    const cached = fs.readFileSync(cachePath);
    if (cached.length === CHROME_MAC_KEY_LEN) {
      return cached;
    }
  }
  const password = passwordProvider();
  const derived = deriveChromiumMacKey(password);
  if (useCache) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cachePath, derived, { mode: 0o600 });
    fs.chmodSync(cachePath, 0o600);
  }
  return derived;
}

/**
 * Decrypt a single Chromium macOS v10 encrypted cookie value.
 * Handles DB schema version >= 24 where decrypted plaintext is prefixed with SHA-256(host_key).
 */
export function decryptChromiumCookieValue(encryptedValue, plainValue, hostKey, derivedKey, dbVersion = 24) {
  if (plainValue && plainValue.length > 0) {
    return plainValue;
  }
  if (!encryptedValue || encryptedValue.length === 0) {
    return '';
  }
  const buf = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue);
  if (buf.length < 3) {
    return buf.toString('utf8');
  }
  const prefix = buf.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') {
    return buf.toString('utf8');
  }

  const ciphertext = buf.subarray(3);
  const decipher = crypto.createDecipheriv('aes-128-cbc', derivedKey, CHROME_MAC_IV);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

  if (dbVersion >= 24 && decrypted.length >= 32) {
    const expectedHash = crypto.createHash('sha256').update(hostKey, 'utf8').digest();
    if (decrypted.subarray(0, 32).equals(expectedHash)) {
      return decrypted.subarray(32).toString('utf8');
    }
    // Some older cookies migrated into a v24 DB or special host keys may still have a 32-byte prefix
    // Only strip unconditionally if first 32 bytes contain non-UTF8/control bytes.
    const prefixHasBinary = decrypted.subarray(0, 32).some((b) => b < 0x20 || b > 0x7e);
    if (prefixHasBinary) {
      return decrypted.subarray(32).toString('utf8');
    }
  }
  return decrypted.toString('utf8');
}

export function webkitMicrosToUnixSec(expiresUtc) {
  if (expiresUtc === null || expiresUtc === undefined) return -1;
  let micros;
  try {
    micros = typeof expiresUtc === 'bigint' ? expiresUtc : BigInt(String(expiresUtc));
  } catch {
    return -1;
  }
  if (micros <= 0n) return -1;
  const unix = Number(micros / 1_000_000n - BigInt(WEBKIT_EPOCH_OFFSET_SEC));
  return Number.isFinite(unix) && unix > 0 ? unix : -1;
}

export function mapSqliteSameSite(code) {
  switch (Number(code)) {
    case 0:
      return 'None';
    case 2:
      return 'Strict';
    case 1:
    default:
      return 'Lax';
  }
}

export function mapExtensionSameSite(str) {
  switch (String(str || '').toLowerCase()) {
    case 'no_restriction':
    case 'none':
      return 'None';
    case 'strict':
      return 'Strict';
    case 'lax':
    case 'unspecified':
    default:
      return 'Lax';
  }
}

/**
 * Copy Cookies SQLite DB (+ WAL/SHM if present) into a private 0700 temp directory to avoid locking Arc.
 */
function withTempSqliteCopy(cookiesDbPath, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-cookies-'));
  fs.chmodSync(tmpDir, 0o700);
  const dstDb = path.join(tmpDir, 'Cookies');
  try {
    fs.copyFileSync(cookiesDbPath, dstDb);
    fs.chmodSync(dstDb, 0o600);
    for (const suffix of ['-wal', '-shm']) {
      const srcSidecar = `${cookiesDbPath}${suffix}`;
      if (fs.existsSync(srcSidecar)) {
        const dstSidecar = `${dstDb}${suffix}`;
        fs.copyFileSync(srcSidecar, dstSidecar);
        fs.chmodSync(dstSidecar, 0o600);
      }
    }
    const db = new DatabaseSync(dstDb, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Read schema metadata and domain counts from Arc's Cookies DB (NO Keychain access, NO secrets read).
 */
export function inspectArcCookiesDb(cookiesDbPath) {
  return withTempSqliteCopy(cookiesDbPath, (db) => {
    const metaRows = db.prepare('SELECT key, value FROM meta').all();
    const meta = Object.fromEntries(metaRows.map((r) => [r.key, r.value]));
    const total = db.prepare('SELECT COUNT(*) AS c FROM cookies').get().c;
    const domains = db
      .prepare('SELECT host_key AS domain, COUNT(*) AS count FROM cookies GROUP BY host_key ORDER BY count DESC')
      .all();
    return {
      dbVersion: Number(meta.version || 0),
      totalCookies: Number(total || 0),
      domains,
    };
  });
}

/**
 * Extract and decrypt cookies directly from an Arc Cookies SQLite DB.
 */
export function extractCookiesFromSqlite({
  cookiesDbPath,
  domains = [],
  safeStoragePassword,
  useKeyCache = true,
  refreshKey = false,
  keyCachePath = CACHED_KEY_PATH,
}) {
  const derivedKey = safeStoragePassword
    ? deriveChromiumMacKey(safeStoragePassword)
    : getOrCacheDerivedArcKey({
        cachePath: keyCachePath,
        useCache: useKeyCache,
        forceRefresh: refreshKey,
      });

  return withTempSqliteCopy(cookiesDbPath, (db) => {
    const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'version'").get();
    const dbVersion = Number(versionRow?.value || 24);

    const rows = db
      .prepare(
        `SELECT host_key, name, value, encrypted_value, path,
                CAST(expires_utc AS TEXT) AS expires_utc,
                is_secure, is_httponly, samesite
         FROM cookies`
      )
      .all();

    const cookies = [];
    for (const row of rows) {
      if (!domainMatches(row.host_key, domains)) continue;
      let val;
      try {
        val = decryptChromiumCookieValue(
          row.encrypted_value,
          row.value,
          row.host_key,
          derivedKey,
          dbVersion
        );
      } catch {
        continue;
      }
      cookies.push({
        name: row.name,
        value: val,
        domain: row.host_key,
        path: row.path || '/',
        expires: webkitMicrosToUnixSec(row.expires_utc),
        httpOnly: Boolean(row.is_httponly),
        secure: Boolean(row.is_secure),
        sameSite: mapSqliteSameSite(row.samesite),
      });
    }
    return { dbVersion, cookies };
  });
}

/**
 * Normalize chrome.cookies API objects into Playwright storageState cookies.
 */
export function normalizeExtensionCookies(extCookies = []) {
  return extCookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    expires: typeof c.expirationDate === 'number' && !c.session ? Math.floor(c.expirationDate) : -1,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite: mapExtensionSameSite(c.sameSite),
  }));
}

export function toPlaywrightStorageState(cookies, origins = []) {
  return {
    cookies,
    origins,
  };
}

export function toNetscapeCookiesTxt(cookies) {
  const lines = [
    '# Netscape HTTP Cookie File',
    '# Generated by arc-session-bridge',
    '',
  ];
  for (const c of cookies) {
    const includeSubdomains = c.domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expires = c.expires && c.expires > 0 ? Math.floor(c.expires) : 0;
    const prefix = c.httpOnly ? '#HttpOnly_' : '';
    lines.push(
      [
        `${prefix}${c.domain}`,
        includeSubdomains,
        c.path || '/',
        secure,
        expires,
        c.name,
        c.value,
      ].join('\t')
    );
  }
  return `${lines.join('\n')}\n`;
}

export function writeSecretFile(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}
