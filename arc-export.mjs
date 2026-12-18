#!/usr/bin/env node
/**
 * arc-export: Grab session cookies from Arc (via live Arc extension bridge OR direct SQLite+Keychain).
 *
 * Examples:
 *   arc-export --status
 *   arc-export --list-domains --domains google.com
 *   arc-export --domains google.com,mail.google.com --out /tmp/google-state.json
 *   arc-export --domains mercury.com --load-session local-abc123
 *   arc-export --mode extension --domains stripe.com --include-storage --out /tmp/stripe-state.json
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ARC_USER_DATA_DIR,
  BRIDGE_SOCKET_PATH,
  CACHED_KEY_PATH,
  extractCookiesFromSqlite,
  getOrCacheDerivedArcKey,
  inspectArcCookiesDb,
  listArcProfiles,
  normalizeExtensionCookies,
  resolveArcProfileDir,
  toNetscapeCookiesTxt,
  toPlaywrightStorageState,
  writeSecretFile,
} from './lib.mjs';

function printHelp() {
  console.log(`Usage: arc-export [options]

Export Arc browser cookies (and optional localStorage via extension) into
Playwright / agent-browser storageState JSON or Netscape cookies.txt.

Options:
  --mode <auto|extension|sqlite>  Transport (default: auto = extension if live, else sqlite)
  --profile <name>                Arc profile name or dir for sqlite mode (default: Default)
  --domains <csv>                 Comma-separated domains (e.g. google.com,mercury.com)
  --include-storage               Also capture localStorage from matching open Arc tabs (extension mode)
  --format <state|netscape|json>  Output format (default: state = Playwright / agent-browser)
  --out <path>                    Write output to 0600 file (recommended; never prints secrets)
  --load-session <id>             Load exported state directly into agent-browser --session <id>
  --stdout                        Print exported secrets to stdout (off by default for safety)
  --cache-key                     Read Arc Safe Storage from Keychain once and cache derived key (0600)
  --refresh-key                   Re-read Arc Safe Storage from Keychain and overwrite cached key
  --no-cache-key                  Do not read or write cached derived key
  --list-domains                  List domains + cookie counts in Arc DB (no Keychain prompt)
  --status                        Show Arc profiles, DB schema, key cache, and bridge status
  -h, --help                      Show this help
`);
}

function parseArgs(argv) {
  const args = {
    mode: 'auto',
    profile: 'Default',
    domains: [],
    includeStorage: false,
    format: 'state',
    out: null,
    loadSession: null,
    stdout: false,
    cacheKey: false,
    refreshKey: false,
    useKeyCache: true,
    listDomains: false,
    status: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '-h':
      case '--help':
        args.help = true;
        break;
      case '--mode':
        args.mode = argv[++i];
        break;
      case '--profile':
        args.profile = argv[++i];
        break;
      case '--domains':
      case '-d':
        args.domains.push(
          ...String(argv[++i] || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        );
        break;
      case '--include-storage':
        args.includeStorage = true;
        break;
      case '--format':
      case '-f':
        args.format = argv[++i];
        break;
      case '--out':
      case '-o':
        args.out = argv[++i];
        break;
      case '--load-session':
        args.loadSession = argv[++i];
        break;
      case '--stdout':
        args.stdout = true;
        break;
      case '--cache-key':
        args.cacheKey = true;
        break;
      case '--refresh-key':
        args.refreshKey = true;
        break;
      case '--no-cache-key':
        args.useKeyCache = false;
        break;
      case '--list-domains':
        args.listDomains = true;
        break;
      case '--status':
        args.status = true;
        break;
      default:
        throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

/**
 * Send a single JSON-line request over the 0600 Unix domain socket to the Arc Native Messaging host.
 */
export function queryExtensionBridge(payload, socketPath = BRIDGE_SOCKET_PATH, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(socketPath)) {
      return reject(new Error(`Extension bridge socket not found at ${socketPath}`));
    }
    const client = net.createConnection({ path: socketPath });
    let buf = '';
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error(`Timed out waiting for Arc extension bridge (${timeoutMs}ms)`));
    }, timeoutMs);

    client.on('connect', () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = buf.slice(0, nl);
        client.end();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          reject(new Error(`Invalid JSON from bridge: ${err.message}`));
        }
      }
    });
    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function isBridgeAlive(socketPath = BRIDGE_SOCKET_PATH) {
  try {
    const res = await queryExtensionBridge({ action: 'ping' }, socketPath, 1500);
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (args.cacheKey) {
    getOrCacheDerivedArcKey({ useCache: true, forceRefresh: args.refreshKey });
    console.log(`Cached derived Arc key -> ${CACHED_KEY_PATH} (mode 0600). Keychain will no longer prompt.`);
    return;
  }

  if (args.status) {
    const profiles = listArcProfiles();
    const bridgeAlive = await isBridgeAlive();
    const info = {
      arcUserDataDir: ARC_USER_DATA_DIR,
      extensionBridgeSocket: BRIDGE_SOCKET_PATH,
      extensionBridgeAlive: bridgeAlive,
      cachedKeyPath: CACHED_KEY_PATH,
      cachedKeyExists: fs.existsSync(CACHED_KEY_PATH),
      profiles: profiles.map((p) => {
        if (!p.hasCookies) return { dir: p.dir, name: p.name, hasCookies: false };
        const meta = inspectArcCookiesDb(p.cookiesPath);
        return {
          dir: p.dir,
          name: p.name,
          hasCookies: true,
          dbVersion: meta.dbVersion,
          totalCookies: meta.totalCookies,
        };
      }),
    };
    console.log(JSON.stringify(info, null, 2));
    return;
  }

  if (args.listDomains) {
    const profDir = resolveArcProfileDir(args.profile);
    const dbPath = path.join(ARC_USER_DATA_DIR, profDir, 'Cookies');
    const meta = inspectArcCookiesDb(dbPath);
    const filtered =
      args.domains.length > 0
        ? meta.domains.filter((d) =>
            args.domains.some((q) => {
              const norm = q.toLowerCase().replace(/^\./, '');
              const host = d.domain.toLowerCase().replace(/^\./, '');
              return host === norm || host.endsWith(`.${norm}`);
            })
          )
        : meta.domains.slice(0, 50);
    for (const row of filtered) {
      console.log(`${String(row.count).padStart(4)}  ${row.domain}`);
    }
    return;
  }

  if (!args.out && !args.loadSession && !args.stdout) {
    throw new Error('Specify --out <path>, --load-session <session-id>, or --stdout (or --status / --list-domains).');
  }

  let mode = args.mode;
  if (mode === 'auto') {
    mode = (await isBridgeAlive()) ? 'extension' : 'sqlite';
  }

  let cookies = [];
  let origins = [];

  if (mode === 'extension') {
    const res = await queryExtensionBridge({
      action: 'export',
      domains: args.domains,
      includeStorage: args.includeStorage,
    });
    if (!res.ok) {
      throw new Error(`Arc extension bridge error: ${res.error || 'unknown'}`);
    }
    cookies = normalizeExtensionCookies(res.cookies || []);
    origins = res.origins || [];
  } else if (mode === 'sqlite') {
    const profDir = resolveArcProfileDir(args.profile);
    const dbPath = path.join(ARC_USER_DATA_DIR, profDir, 'Cookies');
    const res = extractCookiesFromSqlite({
      cookiesDbPath: dbPath,
      domains: args.domains,
      useKeyCache: args.useKeyCache,
      refreshKey: args.refreshKey,
    });
    cookies = res.cookies;
  } else {
    throw new Error(`Invalid --mode "${mode}". Use auto, extension, or sqlite.`);
  }

  let serialized;
  if (args.format === 'state') {
    serialized = `${JSON.stringify(toPlaywrightStorageState(cookies, origins), null, 2)}\n`;
  } else if (args.format === 'netscape') {
    serialized = toNetscapeCookiesTxt(cookies);
  } else if (args.format === 'json') {
    serialized = `${JSON.stringify({ mode, count: cookies.length, cookies, origins }, null, 2)}\n`;
  } else {
    throw new Error(`Invalid --format "${args.format}". Use state, netscape, or json.`);
  }

  if (args.out) {
    writeSecretFile(args.out, serialized);
    console.error(
      `Exported ${cookies.length} cookies (${origins.length} origins) via ${mode} -> ${args.out} (mode 0600)`
    );
  }

  if (args.loadSession) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arc-state-'));
    fs.chmodSync(tmpDir, 0o700);
    const tmpFile = path.join(tmpDir, 'state.json');
    try {
      const stateJson = `${JSON.stringify(toPlaywrightStorageState(cookies, origins), null, 2)}\n`;
      writeSecretFile(tmpFile, stateJson);
      execFileSync('agent-browser', ['--session', args.loadSession, 'state', 'load', tmpFile], {
        stdio: 'inherit',
      });
      console.error(
        `Loaded ${cookies.length} cookies (${origins.length} origins) via ${mode} into agent-browser session ${args.loadSession}`
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (args.stdout) {
    process.stdout.write(serialized);
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('arc-export')) {
  main().catch((err) => {
    console.error(`arc-export error: ${err.message}`);
    process.exit(1);
  });
}
