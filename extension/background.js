const HOST_NAME = 'com.arcsessionbridge.host';
const DEFAULT_SETTINGS = {
  enabled: true,
  allowedDomains: [], // empty = allow any requested domain
};

let port = null;
let connected = false;
let lastError = null;
let lastExportInfo = null;

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    enabled: Boolean(stored.enabled),
    allowedDomains: Array.isArray(stored.allowedDomains) ? stored.allowedDomains : [],
  };
}

function normalizeHost(h) {
  return String(h || '').trim().toLowerCase().replace(/^\./, '');
}

function domainMatches(cookieHost, domains) {
  if (!domains || domains.length === 0) return true;
  const host = normalizeHost(cookieHost);
  return domains.some((raw) => {
    const d = normalizeHost(raw);
    if (!d) return false;
    return host === d || host.endsWith(`.${d}`);
  });
}

function isDomainAllowed(requestedDomains, allowedDomains) {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  if (!requestedDomains || requestedDomains.length === 0) return false;
  return requestedDomains.every((req) => domainMatches(req, allowedDomains));
}

async function collectCookies(domains = []) {
  const all = await chrome.cookies.getAll({});
  return all.filter((c) => domainMatches(c.domain, domains));
}

async function collectOpenTabStorage(domains = []) {
  const tabs = await chrome.tabs.query({});
  const originsMap = new Map();

  for (const tab of tabs) {
    if (!tab.id || !tab.url || !/^https?:\/\//.test(tab.url)) continue;
    let parsed;
    try {
      parsed = new URL(tab.url);
    } catch {
      continue;
    }
    if (!domainMatches(parsed.hostname, domains)) continue;
    if (originsMap.has(parsed.origin)) continue;

    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const items = [];
          for (let i = 0; i < window.localStorage.length; i++) {
            const name = window.localStorage.key(i);
            items.push({ name, value: window.localStorage.getItem(name) ?? '' });
          }
          return items;
        },
      });
      const localStorageItems = results?.[0]?.result ?? [];
      originsMap.set(parsed.origin, {
        origin: parsed.origin,
        localStorage: localStorageItems,
      });
    } catch {
      // Ignore restricted or unloaded tabs
    }
  }
  return Array.from(originsMap.values());
}

function connectNative() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
    connected = true;
    lastError = null;

    port.onMessage.addListener(async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const { id, action } = msg;

      if (action === 'ping') {
        port?.postMessage({ id, ok: true });
        return;
      }

      if (action === 'export') {
        try {
          const settings = await getSettings();
          if (!settings.enabled) {
            port?.postMessage({ id, ok: false, error: 'Bridge disabled in extension popup' });
            return;
          }
          const domains = Array.isArray(msg.domains) ? msg.domains : [];
          if (!isDomainAllowed(domains, settings.allowedDomains)) {
            port?.postMessage({
              id,
              ok: false,
              error: `Requested domains [${domains.join(', ')}] not in allowlist`,
            });
            return;
          }
          const cookies = await collectCookies(domains);
          const origins = msg.includeStorage ? await collectOpenTabStorage(domains) : [];
          lastExportInfo = {
            at: new Date().toISOString(),
            domains: domains.length ? domains : ['*'],
            cookieCount: cookies.length,
            originCount: origins.length,
          };
          port?.postMessage({ id, ok: true, cookies, origins });
        } catch (err) {
          port?.postMessage({ id, ok: false, error: err?.message || String(err) });
        }
      }
    });

    port.onDisconnect.addListener(() => {
      lastError = chrome.runtime.lastError?.message || 'Disconnected';
      port = null;
      connected = false;
    });

    port.postMessage({ id: 'init', action: 'hello' });
  } catch (err) {
    lastError = err?.message || String(err);
    port = null;
    connected = false;
  }
}

function ensureReconnectAlarm() {
  chrome.alarms.create('reconnect-native-bridge', { periodInMinutes: 1 });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureReconnectAlarm();
  connectNative();
});

chrome.runtime.onStartup.addListener(() => {
  ensureReconnectAlarm();
  connectNative();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'reconnect-native-bridge' && !connected) {
    connectNative();
  }
});

// Popup IPC
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg.type === 'get_status') {
      if (!connected) connectNative();
      const settings = await getSettings();
      sendResponse({
        ok: true,
        connected,
        lastError,
        lastExportInfo,
        settings,
        extensionId: chrome.runtime.id,
      });
      return;
    }

    if (msg.type === 'update_settings') {
      await chrome.storage.local.set({
        enabled: Boolean(msg.enabled),
        allowedDomains: Array.isArray(msg.allowedDomains) ? msg.allowedDomains : [],
      });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'reconnect') {
      if (port) {
        try {
          port.disconnect();
        } catch {
          // ignore
        }
        port = null;
        connected = false;
      }
      connectNative();
      sendResponse({ ok: true, connected, lastError });
      return;
    }

    if (msg.type === 'manual_export') {
      const domains = Array.isArray(msg.domains) ? msg.domains : [];
      const cookies = await collectCookies(domains);
      const origins = msg.includeStorage ? await collectOpenTabStorage(domains) : [];
      const label = msg.label || domains[0] || 'all';

      if (msg.pushToNative && port && connected) {
        const reqId = `push-${Date.now()}`;
        const reply = await new Promise((resolve) => {
          const listener = (res) => {
            if (res?.id === reqId) {
              port?.onMessage.removeListener(listener);
              resolve(res);
            }
          };
          port.onMessage.addListener(listener);
          port.postMessage({ id: reqId, action: 'save_export', label, cookies, origins });
          setTimeout(() => {
            port?.onMessage.removeListener(listener);
            resolve({ ok: false, error: 'Timed out waiting for native host' });
          }, 4000);
        });
        sendResponse(reply);
        return;
      }

      sendResponse({ ok: true, cookies, origins, label });
    }
  })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

ensureReconnectAlarm();
connectNative();
