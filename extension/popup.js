const pill = document.getElementById('status-pill');
const enabledEl = document.getElementById('enabled');
const allowlistEl = document.getElementById('allowlist');
const extIdEl = document.getElementById('ext-id');
const msgEl = document.getElementById('msg');
const lastExportEl = document.getElementById('last-export');

function setStatus(res) {
  if (res.connected) {
    pill.textContent = 'Connected';
    pill.className = 'pill ok';
  } else {
    pill.textContent = 'Offline';
    pill.className = 'pill err';
    if (res.lastError) msgEl.textContent = `Bridge: ${res.lastError}`;
  }
  enabledEl.checked = Boolean(res.settings?.enabled);
  allowlistEl.value = (res.settings?.allowedDomains || []).join(', ');
  extIdEl.textContent = `Extension ID: ${res.extensionId}`;
  if (res.lastExportInfo) {
    const e = res.lastExportInfo;
    lastExportEl.textContent = `Last pull: ${e.domains.join(', ')} (${e.cookieCount} cookies) at ${e.at}`;
  }
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: 'get_status' });
  if (res?.ok) setStatus(res);
}

async function saveSettings() {
  const allowedDomains = allowlistEl.value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  await chrome.runtime.sendMessage({
    type: 'update_settings',
    enabled: enabledEl.checked,
    allowedDomains,
  });
  msgEl.textContent = 'Settings saved.';
}

function normalizeCookiesForState(extCookies) {
  const sameSiteMap = { no_restriction: 'None', none: 'None', strict: 'Strict', lax: 'Lax', unspecified: 'Lax' };
  return (extCookies || []).map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    expires: typeof c.expirationDate === 'number' && !c.session ? Math.floor(c.expirationDate) : -1,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite: sameSiteMap[String(c.sameSite || '').toLowerCase()] || 'Lax',
  }));
}

async function quickExport(label, domains) {
  msgEl.textContent = `Exporting ${label}...`;
  const status = await chrome.runtime.sendMessage({ type: 'get_status' });
  const pushToNative = Boolean(status?.connected);
  const res = await chrome.runtime.sendMessage({
    type: 'manual_export',
    label,
    domains,
    includeStorage: true,
    pushToNative,
  });

  if (!res?.ok) {
    msgEl.textContent = `Error: ${res?.error || 'export failed'}`;
    return;
  }

  if (pushToNative && res.path) {
    msgEl.textContent = `Saved ${res.cookieCount} cookies -> ${res.path}`;
    return;
  }

  // Fallback when native host isn't installed yet: download Playwright storageState JSON
  const state = {
    cookies: normalizeCookiesForState(res.cookies),
    origins: res.origins || [],
  };
  const blob = new Blob([`${JSON.stringify(state, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${label}-state.json`;
  a.click();
  URL.revokeObjectURL(url);
  msgEl.textContent = `Downloaded ${state.cookies.length} cookies as ${label}-state.json`;
}

enabledEl.addEventListener('change', saveSettings);
allowlistEl.addEventListener('change', saveSettings);

document.getElementById('reconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(refresh, 300);
});

document.getElementById('export-active').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:\/\//.test(tab.url)) {
    msgEl.textContent = 'Active tab is not an http(s) page.';
    return;
  }
  const host = new URL(tab.url).hostname;
  const parts = host.split('.');
  const rootDomain = parts.length >= 2 ? parts.slice(-2).join('.') : host;
  await quickExport(rootDomain, [rootDomain]);
});

document.getElementById('export-google').addEventListener('click', () =>
  quickExport('google', ['google.com', 'mail.google.com', 'accounts.google.com', 'drive.google.com'])
);
document.getElementById('export-mercury').addEventListener('click', () =>
  quickExport('mercury', ['mercury.com'])
);
document.getElementById('export-stripe').addEventListener('click', () =>
  quickExport('stripe', ['stripe.com'])
);

refresh();
