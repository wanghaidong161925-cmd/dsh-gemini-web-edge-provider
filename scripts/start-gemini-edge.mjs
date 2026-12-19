#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BROWSER_STATE_FILE = '.gemini-edge-browser.json';
export const REAPER_STATE_FILE = '.gemini-edge-reaper.json';
export const LEASE_DIR_NAME = '.gemini-edge-leases';
export const DISPATCH_LOCK_FILE = '.gemini-edge-dispatch.lock';
export const BROWSER_FLAGS_VERSION = 6;

const THIS_SCRIPT_PATH = fileURLToPath(import.meta.url);

/**
 * Return an exact, copy-pasteable command for signing in on the current machine.
 */
export function loginCommandHint() {
  const quoted = /\s/.test(THIS_SCRIPT_PATH) ? `"${THIS_SCRIPT_PATH}"` : THIS_SCRIPT_PATH;
  return `node ${quoted} --login`;
}

// Non-auth Chromium component / telemetry directories that otherwise balloon the
// profile by 400–600 MB. Cookies (Default/Network), Local Storage, IndexedDB,
// Preferences, Web Data, Local State, Default/Cache and Default/Code Cache are
// intentionally preserved so Google sign-in stays intact.
const BLOAT_REL_PATHS = [
  'ProvenanceData',
  'ProvenanceDataTensors',
  'component_crx_cache',
  'Edge Entity Extraction',
  'Edge Wallet',
  'Edge Shopping',
  'Edge Sidebar',
  'Edge Travel',
  'Subresource Filter',
  'BrowserMetrics',
  'DeferredBrowserMetrics',
  'GrShaderCache',
  'ShaderCache',
  'ZxcvbnData',
  'Speech Recognition',
  path.join('Default', 'EdgeCoupons'),
  path.join('Default', 'DawnWebGPUCache'),
  path.join('Default', 'DawnGraphiteCache'),
  path.join('Default', 'GPUCache'),
];

function findExecutableOnPath(names) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const full = path.join(dir, name + ext);
        try {
          if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
        } catch { /* ignore */ }
      }
    }
  }
  return null;
}

/**
 * Locate an installed Chromium-based browser (Microsoft Edge, Google Chrome,
 * Chromium, or Brave) across Windows, macOS, and Linux.
 */
export function findBrowser() {
  const envOverride =
    process.env.GEMINI_BROWSER_PATH ||
    process.env.MSEDGE_PATH ||
    process.env.CHROME_PATH ||
    '';
  if (envOverride && fs.existsSync(envOverride)) {
    return envOverride;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(root, 'Chromium', 'Application', 'chrome.exe'),
        path.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    const appRoots = ['/Applications', path.join(os.homedir(), 'Applications')];
    for (const root of appRoots) {
      candidates.push(
        path.join(root, 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
        path.join(root, 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
        path.join(root, 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(root, 'Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser'),
      );
    }
  }

  const direct = candidates.find(candidate => {
    try { return fs.existsSync(candidate); } catch { return false; }
  });
  if (direct) return direct;

  const fromPath = findExecutableOnPath([
    'msedge',
    'microsoft-edge',
    'microsoft-edge-stable',
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'brave-browser',
    'brave',
  ]);
  if (fromPath) return fromPath;

  throw new Error(
    'No Chromium-based browser (Edge, Chrome, Chromium, or Brave) was found. Set GEMINI_BROWSER_PATH to the browser executable.',
  );
}

export const findEdge = findBrowser;

/**
 * Isolated browser/cookie cache directory under `$DSH_HOME/cache/gemini-edge-profile`
 * (or `GEMINI_EDGE_PROFILE`). Never touches the user's personal default browser profile.
 */
export function edgeProfileDir(profile) {
  if (profile) return path.resolve(profile);
  if (process.env.GEMINI_EDGE_PROFILE) return path.resolve(process.env.GEMINI_EDGE_PROFILE);
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'cache', 'gemini-edge-profile');
}

/**
 * Remove non-essential Chromium component bloat directories while NO browser
 * process is running on `directory`.
 */
export function pruneProfileBloat(directory) {
  for (const rel of BLOAT_REL_PATHS) {
    const target = path.join(directory, rel);
    try {
      if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    } catch { /* best effort on open file handles */ }
  }
}

export function startEdge({ headless = true, port = 0, profile, url, managed = false } = {}) {
  const directory = edgeProfileDir(profile);
  fs.mkdirSync(directory, { recursive: true });
  if (managed || port === 0) {
    try { fs.rmSync(path.join(directory, 'DevToolsActivePort'), { force: true }); } catch { /* best effort */ }
    try { fs.rmSync(path.join(directory, BROWSER_STATE_FILE), { force: true }); } catch { /* best effort */ }
    pruneProfileBloat(directory);
  }
  const options = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${directory}`,
    '--disable-blink-features=AutomationControlled',
    '--disable-component-update',
    '--disable-extensions',
    '--disable-background-mode',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeSidebarV2,msEdgeShopping,msEdgeWallet,EdgeEntityExtraction,OptimizationHints,Translate,MediaRouter,DialMediaRouteProvider',
    '--disk-cache-size=67108864',
    '--media-cache-size=1048576',
    ...(headless ? [
      '--headless=new',
      '--disable-gpu',
      '--disable-background-networking',
      '--blink-settings=imagesEnabled=false',
      '--window-size=1280,900',
      '--disable-sync',
      '--mute-audio',
    ] : []),
    managed ? '--no-startup-window' : url || (headless ? 'about:blank' : 'https://gemini.google.com/app'),
  ];
  const child = spawn(findBrowser(), options, { stdio: managed ? 'ignore' : 'inherit', windowsHide: headless });
  child.profileDir = directory;
  return child;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runGuidedLogin({ profile, autoClose = true, url }) {
  const directory = edgeProfileDir(profile);
  const { CdpPage, readActivePort, stopWarmEdge } = await import('./gemini-web.mjs');
  const { BG3_SESSION_FILE, syncBg3WithCookies, resolveSystemProxy } = await import('./gemini-bg3.mjs');

  await stopWarmEdge({ profile: directory }).catch(() => {});
  const browserPath = findBrowser();
  const proxy = resolveSystemProxy();
  console.log(`[gemini-web-edge] Profile : ${directory}`);
  console.log(`[gemini-web-edge] Browser : ${browserPath}`);
  if (proxy) console.log(`[gemini-web-edge] Proxy   : ${proxy.host}:${proxy.port}`);
  console.log('[gemini-web-edge] Opening https://gemini.google.com/app — sign in with your Google account...');

  const child = startEdge({
    port: 0,
    profile: directory,
    headless: false,
    url: url || 'https://gemini.google.com/app',
  });

  let childExited = false;
  child.once('exit', () => { childExited = true; });

  let wsEndpoint = null;
  for (let i = 0; i < 80 && !childExited; i++) {
    wsEndpoint = readActivePort(directory);
    if (wsEndpoint) break;
    await sleep(250);
  }

  if (!wsEndpoint) {
    console.error('[gemini-web-edge] Browser started without DevToolsActivePort; finish signing in and close the window when done.');
    await new Promise(resolve => child.once('exit', resolve));
    return;
  }

  const httpEndpoint = new URL(`http://${wsEndpoint.host}`);
  let synced = false;
  while (!childExited) {
    await sleep(1800);
    if (childExited) break;
    try {
      const targetsRes = await fetch(new URL('/json/list', httpEndpoint), { signal: AbortSignal.timeout(1500) });
      if (!targetsRes.ok) continue;
      const targets = await targetsRes.json();
      const pageTarget = Array.isArray(targets)
        ? targets.find(t => t?.type === 'page' && t?.webSocketDebuggerUrl)
        : null;
      if (!pageTarget) continue;

      const page = new CdpPage(pageTarget.webSocketDebuggerUrl);
      let jar = null;
      let browserProfile = null;
      try {
        await page.command('Network.enable', {}, { timeoutMs: 2500 });
        const { cookies } = await page.command(
          'Network.getCookies',
          { urls: ['https://gemini.google.com/', 'https://accounts.google.com/', 'https://www.google.com/'] },
          { timeoutMs: 2500 },
        );
        if (Array.isArray(cookies)) {
          const map = {};
          for (const c of cookies) {
            if (c?.name && c?.value) map[c.name] = c.value;
          }
          if (map['__Secure-1PSID'] && (map.SAPISID || map['__Secure-3PAPISID'])) {
            jar = map;
            browserProfile = await page
              .evaluate(
                `(() => {
                  const uad = navigator.userAgentData;
                  const brands = Array.isArray(uad?.brands)
                    ? uad.brands.map(b => '"' + String(b.brand).replace(/"/g, '') + '";v="' + String(b.version).replace(/"/g, '') + '"').join(', ')
                    : '';
                  return {
                    userAgent: navigator.userAgent || '',
                    secChUa: brands,
                    secChUaMobile: uad?.mobile ? '?1' : '?0',
                    secChUaPlatform: uad?.platform ? '"' + String(uad.platform).replace(/"/g, '') + '"' : '',
                  };
                })()`,
                { timeoutMs: 2000 },
              )
              .catch(() => null);
          }
        }
      } finally {
        page.close();
      }

      if (jar && !synced) {
        try {
          const session = await syncBg3WithCookies(directory, jar, undefined, { browserProfile });
          synced = true;
          const models = (session.availableModels || []).map(m => m.title || m.modeCategoryEnum).join(', ');
          console.log(
            `[gemini-web-edge] Authenticated${session.wiz?.email ? ` as ${session.wiz.email}` : ''}` +
              (models ? ` (models: ${models})` : '') +
              ` -> saved ${path.join(directory, BG3_SESSION_FILE)}`,
          );
          if (autoClose) {
            const browserCdp = new CdpPage(wsEndpoint.href);
            await browserCdp.command('Browser.close', {}, { timeoutMs: 2000 }).catch(() => {});
            browserCdp.close();
            try { child.kill(); } catch { /* ignore */ }
            return;
          }
        } catch {
          // Still on accounts.google.com login screen; keep polling quietly.
        }
      }
    } catch {
      // Browser navigating or closing
    }
  }
}

export async function runEdgeCli(argv = process.argv.slice(2)) {
  const invokedAsLoginBin =
    process.argv[1] && /dsh-gemini-web-login/i.test(path.basename(process.argv[1]));
  const args = new Set(argv.length === 0 && invokedAsLoginBin ? ['--login'] : argv);

  if (args.has('--help') || args.has('-h')) {
    process.stdout.write(
      [
        'Usage: node scripts/start-gemini-edge.mjs [options]',
        '',
        'Options:',
        '  --login                Open visible browser to sign in, cache BG3 session, and auto-close',
        '  --headful              Open visible browser without auto-closing (syncs session once signed in)',
        '  --status               Print cached BG3 session, account model catalog, browser, and proxy status',
        '  --stop                 Stop any warm headless fallback browser on the profile',
        '  --logout               Clear cached BG3 session and profile Google cookies',
        '  --user-data-dir PATH   Override profile directory (default: $DSH_HOME/cache/gemini-edge-profile)',
        '  --port PORT            Explicit CDP debugging port when starting raw browser mode',
        '  --url URL              Initial URL to open',
        '',
      ].join('\n'),
    );
    return;
  }

  const valueOf = name => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const profile = valueOf('--user-data-dir');
  const directory = edgeProfileDir(profile);

  if (args.has('--status')) {
    const { BG3_SESSION_FILE, ensureBg3Session, resolveSystemProxy, resolveBrowserFingerprint } =
      await import('./gemini-bg3.mjs');
    let browser = 'not found';
    try { browser = findBrowser(); } catch (e) { browser = `none (${e.message})`; }
    const proxy = resolveSystemProxy();
    console.log(`Profile : ${directory}`);
    console.log(`Browser : ${browser}`);
    console.log(`Proxy   : ${proxy ? `${proxy.host}:${proxy.port}` : 'direct (none detected)'}`);
    try {
      const session = await ensureBg3Session(directory);
      const fp = resolveBrowserFingerprint(session.browserProfile);
      const models = (session.availableModels || [])
        .map(m => `${m.title || m.id} [${m.modeCategoryEnum || m.modeCategoryNum}]`)
        .join(', ');
      console.log(`Client  : ${fp.secChUa} (${fp.secChUaPlatform})`);
      console.log(`Session : authenticated${session.wiz?.email ? ` (${session.wiz.email})` : ''}`);
      console.log(`Agent   : ${session.wiz?.agentSupported ? 'FEATURE_MODE_REMY enabled' : 'chat only'}`);
      console.log(`Models  : ${models || 'default categories'}`);
      console.log(`Cache   : ${path.join(directory, BG3_SESSION_FILE)}`);
    } catch (e) {
      console.log(`Session : NOT signed in (${e.message})`);
      console.log(`Fix     : ${loginCommandHint()}`);
      process.exitCode = 1;
    }
    return;
  }

  try {
    const { stopWarmEdge } = await import('./gemini-web.mjs');
    await stopWarmEdge({ profile: directory });
  } catch { /* best effort */ }

  if (args.has('--logout')) {
    const { BG3_SESSION_FILE } = await import('./gemini-bg3.mjs');
    for (const rel of [
      BG3_SESSION_FILE,
      path.join('Default', 'Network', 'Cookies'),
      path.join('Default', 'Network', 'Cookies-journal'),
      path.join('Default', 'Cookies'),
      path.join('Default', 'Cookies-journal'),
    ]) {
      try { fs.rmSync(path.join(directory, rel), { force: true }); } catch { /* ignore */ }
    }
    console.log(`[gemini-web-edge] Cleared cached session and cookies in ${directory}.`);
    return;
  }

  if (args.has('--stop')) {
    return;
  }

  if (args.has('--login') || (args.has('--headful') && !valueOf('--port'))) {
    await runGuidedLogin({
      profile: directory,
      autoClose: args.has('--login'),
      url: valueOf('--url'),
    });
    return;
  }

  const port = Number(valueOf('--port') || process.env.GEMINI_EDGE_CDP_PORT || 9333);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid port.');
  const child = startEdge({
    port,
    profile: directory,
    headless: !args.has('--headful'),
    url: valueOf('--url'),
  });
  child.once('error', error => { console.error(error.message); process.exitCode = 1; });
  child.once('exit', code => { process.exitCode = code ?? 1; });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  void runEdgeCli();
}
