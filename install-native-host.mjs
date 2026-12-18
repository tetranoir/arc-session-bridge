#!/usr/bin/env node
/**
 * Registers the Native Messaging host manifest for Arc (and optionally Chrome)
 * so the unpacked Arc extension can talk to `native-host.mjs`.
 *
 * Usage:
 *   node install-native-host.mjs <arc-extension-id>
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ARC_USER_DATA_DIR } from './lib.mjs';

const HOST_NAME = 'com.arcsessionbridge.host';
const extId = process.argv[2];

if (!extId || !/^[a-p]{32}$/.test(extId)) {
  console.error('Usage: node install-native-host.mjs <32-char-arc-extension-id>');
  console.error('Find the ID at arc://extensions after loading ~/tools/arc-session-bridge/extension');
  process.exit(1);
}

const scriptDir = path.dirname(new URL(import.meta.url).pathname);
const nodeBin = process.execPath;
const launcherPath = path.join(scriptDir, 'native-host-launcher.sh');
const hostScriptPath = path.join(scriptDir, 'native-host.mjs');

// Arc launches native hosts with a minimal PATH, so pin the exact node binary path.
const launcher = `#!/bin/sh\nexec "${nodeBin}" "${hostScriptPath}"\n`;
fs.writeFileSync(launcherPath, launcher, { mode: 0o755 });
fs.chmodSync(launcherPath, 0o755);

const manifest = {
  name: HOST_NAME,
  description: 'Arc Session Bridge for on-demand cookie & storage export to Lor / local CLI',
  path: launcherPath,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${extId}/`],
};

const targets = [
  path.join(ARC_USER_DATA_DIR, 'NativeMessagingHosts', `${HOST_NAME}.json`),
  path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts', `${HOST_NAME}.json`),
];

for (const target of targets) {
  const parent = path.dirname(target);
  if (target.includes('Google/Chrome') && !fs.existsSync(path.dirname(parent))) {
    continue;
  }
  fs.mkdirSync(parent, { recursive: true, mode: 0o755 });
  fs.writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  console.log(`Installed native messaging manifest: ${target}`);
}

console.log('\nNext: Reload the extension in arc://extensions and run `arc-export --status`.');
