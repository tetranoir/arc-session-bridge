# arc-session-bridge

Zero-dependency macOS CLI (`arc-export`) and Manifest V3 Arc browser extension for exporting authenticated browser cookies (and open-tab `localStorage`) from **Arc** into Playwright / `agent-browser` `storageState` JSON or Netscape `cookies.txt`.

Built for AI agents and local automation on macOS (Node.js >= 22.5 built-ins only: `node:sqlite`, `node:crypto`, `node:net` — no `npm install` or `pip install`).

---

## Why This Exists

Agents running headless browsers (`agent-browser`, Playwright, `curl`) often hit login walls for services you are already signed into in Arc (Gmail, Google Drive, Google Cloud Console, Mercury, Stripe, AngelList, etc.). `arc-session-bridge` lets you—or an agent with your permission—reuse those authenticated sessions cleanly via two transports behind one CLI:

1. **Direct SQLite + Keychain (`--mode sqlite`)** — works immediately with no browser setup. Copies Arc's Chromium schema **v24** `Cookies` SQLite DB (+ WAL/SHM) to a private temp directory, decrypts macOS `v10` AES-128-CBC values (properly stripping Chromium v24's 32-byte `SHA-256(host_key)` prefix and handling 64-bit WebKit timestamps), and **caches the derived 16-byte AES key** at `~/.config/arc-session-bridge/arc-key.bin` (`0600`) after one Keychain approval so macOS stops prompting for your password.
2. **Arc Extension + Native Messaging (`--mode extension`)** — zero Keychain prompts, captures live in-memory session-only cookies + open-tab `localStorage`, and serves on-demand pulls over a `0600` Unix domain socket (`~/.config/arc-session-bridge/bridge.sock`) with no open TCP ports.

`--mode auto` (the default) uses the live Arc extension bridge if running, and falls back to SQLite otherwise.

---

## Install

```bash
git clone https://github.com/tetranoir/arc-session-bridge.git ~/tools/arc-session-bridge
mkdir -p ~/.local/bin
ln -sf ~/tools/arc-session-bridge/arc-export.mjs ~/.local/bin/arc-export
```

Make sure `~/.local/bin` is on your `PATH`, or invoke `node ~/tools/arc-session-bridge/arc-export.mjs` directly.

---

## Agent Playbook: Getting Browser Sessions

### 1. Discover available profiles & domains (no Keychain prompt, no secrets read)
```bash
arc-export --status
arc-export --list-domains --domains google.com,mercury.com,stripe.com
```

### 2. Cache the Arc decryption key once (avoids repeated macOS Keychain prompts)
```bash
arc-export --cache-key
```
Approve the macOS Keychain prompt for `Arc Safe Storage` once. The derived 16-byte AES key is saved to `~/.config/arc-session-bridge/arc-key.bin` (`0600`), and future `arc-export` calls will not prompt Keychain again. (Use `--refresh-key` to re-read or `--no-cache-key` to bypass.)

### 3. Inject Arc sessions into `agent-browser` or Playwright
```bash
# Directly load cookies into an active agent-browser session (writes & deletes a 0600 temp file)
arc-export --domains google.com,mail.google.com,accounts.google.com --load-session <browser-session-id>

# Or load banking / SaaS sessions (Mercury, Stripe, AngelList, etc.)
arc-export --domains mercury.com,stripe.com,angellist.com --load-session <browser-session-id>

# Save as Playwright storageState JSON (always written mode 0600)
arc-export --domains stripe.com --out /tmp/stripe-state.json

# Save as Netscape cookies.txt (for curl -b /tmp/cookies.txt)
arc-export --domains example.com --format netscape --out /tmp/cookies.txt

# Select a non-default Arc profile (by directory name like "Profile 2" or friendly name like "Work")
arc-export --profile Work --domains google.com --out /tmp/work-google-state.json
```

---

## Agent Playbook: Fixing / Bootstrapping CLI OAuth Tools like `gog`

> **Important distinction:** Browser cookies exported by `arc-export` give headless browsers (`agent-browser` / Playwright) full logged-in **web** sessions (Gmail web, Drive, Google Cloud Console, etc.), **not** a Google OAuth2 refresh token for API CLIs like [`gog`](https://gogcli.sh).

However, `arc-export` and `gog` pair well together:

### Diagnosing & Fixing `gog` (`oauth2: "invalid_grant" "Bad Request"`)
If `gog gmail` / `gog drive` fails with `invalid_grant`, run:
```bash
gog auth doctor --check -j
```
The two most common root causes on personal `@gmail.com` GCP projects:
1. **7-day Testing expiry:** New external OAuth apps in Google Cloud default to **Testing** publishing status, which automatically revokes refresh tokens after **7 days**.
2. **6-month inactivity expiry:** Google revokes any OAuth refresh token unused for 6 consecutive months (even in Production mode).

**Permanent fix:**
1. Open your GCP project's OAuth Audience page (`https://console.cloud.google.com/auth/audience?project=<PROJECT_ID>`) and switch **Publishing status** from **Testing** → **Production** (for personal single-user use, you do not need Google verification review; click *Advanced → Go to app (unsafe)* once during sign-in).
2. Re-authorize `gog` once:
   ```bash
   gog auth add you@gmail.com --services gmail,calendar,drive --force-consent
   gog auth doctor --check
   ```
   *(For headless/remote setups, `gog auth add` also supports `--manual` and `--remote --step 1` / `--step 2 --auth-url ...`, where an agent with an `arc-export`-authenticated Google browser session can assist with Cloud Console / consent pages.)*
3. *(Optional)* Run `gog auth doctor --check` on a monthly cron/`launchd` job so the refresh token never hits Google's 6-month inactivity cutoff.

---

## Optional: Arc Extension + Native Messaging Bridge

Use the extension if you want **zero Keychain access**, **live in-memory session cookies** (not yet flushed to SQLite), or **open-tab `localStorage`**:

1. Open `arc://extensions` in Arc and enable **Developer mode**.
2. Click **Load unpacked** and select `~/tools/arc-session-bridge/extension`.
3. Copy the 32-character **Extension ID** shown on the card (or inside the extension popup) and register the Native Messaging host once:
   ```bash
   node ~/tools/arc-session-bridge/install-native-host.mjs <32-char-extension-id>
   ```
4. Reload the extension in `arc://extensions` and verify:
   ```bash
   arc-export --status
   # "extensionBridgeAlive": true
   ```
5. Pull cookies + open-tab `localStorage` on demand:
   ```bash
   arc-export --mode extension --domains mercury.com --include-storage --load-session <session-id>
   ```
   You can also click the extension icon in Arc to toggle agent pulls on/off, restrict pulls to a domain allowlist, or 1-click export the active tab / Google / Mercury / Stripe into `~/.config/arc-session-bridge/exports/`.

---

## Security Hygiene

- Only read a user's browser cookies with explicit user permission.
- All exported files, cached keys (`~/.config/arc-session-bridge/arc-key.bin`), and the Native Messaging Unix socket (`~/.config/arc-session-bridge/bridge.sock`) are created with `0600` permissions inside `0700` directories.
- `arc-export` never prints cookie values to stdout unless `--stdout` is explicitly passed.
- Delete temporary `storageState` files promptly after loading them (`--load-session` handles this automatically).

---

## End-to-End Tests

```bash
node ./test.mjs
```
Runs two subprocess end-to-end tests:
1. `testE2eSqliteCli` — exercises `arc-export.mjs --mode sqlite` against a synthetic Chromium v24 encrypted Cookies DB and cached key.
2. `testE2eExtensionBridgeCli` — spawns `native-host.mjs` and exercises `arc-export.mjs --mode extension --include-storage` over the `0600` Unix socket.
