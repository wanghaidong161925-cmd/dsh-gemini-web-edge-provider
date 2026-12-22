// Zero-browser BG3 GraphQL-over-WebChannel direct transport for Gemini Web
// (`4 Carbon`, `4 Neon`, `4 Hydrogen`, `Auto`), ported from `xsser/agx` +
// `HanaokaYuzu/Gemini-API` (`GzXR5e` silent conversation auto-delete):
//
// - Talks directly to `https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream`
//   over unbuffered HTTP/1.1 (auto-detecting local HTTP proxy from env or Windows
//   Registry `Internet Settings`), signed with `SAPISIDHASH` + `x-goog-ext-525001261-bin`.
// - Requires ZERO running browser processes and ZERO BotGuard `!WVql` VM tokens
//   during normal operation (~0 MB idle RAM, no 7s `/app` page load, true multi-concurrency).
// - Unlocks full `4 Carbon` (`MODE_CATEGORY_ULTRA` via `FEATURE_MODE_REMY` `/agent`
//   backend, preventing the `/app` `ROUTED` phase deadlock).
// - Automatically harvests / renews expired Google cookies in ~2s via one-shot
//   headless Edge CDP `Network.getCookies` on the shared `gemini-edge-profile`.
// - Automatically deletes each stateless conversation asynchronously after turn
//   completion via `batchexecute?rpcids=GzXR5e` so Google chat history stays clean.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { edgeProfileDir, findBrowser, loginCommandHint } from './start-gemini-edge.mjs';
import {
  acquireTurnSlot,
  withProfileLock,
  withUiDispatchLock,
  DEFAULT_BG3_MAX_CONCURRENCY,
  DEFAULT_BG3_STAGGER_MS,
  DEFAULT_BG3_STAGGER_JITTER_MS,
  computeJitteredStaggerMs,
} from './gemini-lock.mjs';

export const BG3_SESSION_FILE = '.gemini-edge-bg3-session.json';

const ORIGIN = 'https://gemini.google.com';
const DEFAULT_PA_HOST = 'https://geminiweb-pa.clients6.google.com';
const DEFAULT_RPC_PREFIX = '/_/BardChatUi';
const DEFAULT_BL = 'boq_gemini-web-uiserver_20261120.16_p0';
const DEFAULT_GQL_SIGNATURE = '2//jkyLeqbh5nmFyM/1TSaWdaQv9jYNtCq858xN60Xi+M=';
const DEFAULT_GQL_OPERATION = 'graphqlSubscriptionChatTransportSubscription';
const CLIENT_CAPABILITIES_IDS = [4, 33, 22, 6, 16, 19, 20, 38];
const DEFAULT_UPLOAD_URL = 'https://push.clients6.google.com/upload/';
const DEFAULT_UPLOAD_FEED = 'feeds/mcudyrk2a4khkz';
const DEFAULT_UPLOAD_PCTX = 'CgcSBWjK7pYx';
const DEFAULT_UPLOAD_TENANT = 'bard-storage';
const ALLOWED_UPLOAD_HOSTS = new Set([
  'push.clients6.google.com',
  'contribution-qw.usercontent.google.com',
  'contribution-rt.usercontent.google.com',
]);
export const MAX_MEDIA_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_TURN = 10;
const SCOTTY_CHUNK_BYTES = 2 * 1024 * 1024;
const SCOTTY_BLOB_TTL_MS = 6 * 3600_000;
const SCOTTY_BLOB_MAX_ENTRIES = 256;
const MEDIA_MIME_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'image/tiff': '.tiff',
  'application/pdf': '.pdf',
};

const WIZ_SYNC_TTL_MS = 45 * 60_000;
const PROXY_CACHE_TTL_MS = 30_000;
const MAX_WEBCHANNEL_RECONNECTS = 12;
export const DEFAULT_DELETE_DELAY_MS = Number.isFinite(Number(process.env.GEMINI_EDGE_DELETE_DELAY_MS))
  ? Math.max(0, Number(process.env.GEMINI_EDGE_DELETE_DELAY_MS))
  : 4_500;
export const DEFAULT_DELETE_INTERVAL_MS = Number.isFinite(Number(process.env.GEMINI_EDGE_DELETE_INTERVAL_MS))
  ? Math.max(0, Number(process.env.GEMINI_EDGE_DELETE_INTERVAL_MS))
  : 3_000;

const TERMINAL_PHASES = new Set([
  'COMPLETED',
  'FAILED',
  'STOPPED',
  'HANDED_OFF',
  'REQUIRES_CLIENT_ACTION',
]);

const MODE_CATEGORY_SPECS = {
  auto: ['MODE_CATEGORY_AUTO', 4],
  hydrogen: ['MODE_CATEGORY_FAST', 1],
  helium: ['MODE_CATEGORY_FAST', 1],
  fast: ['MODE_CATEGORY_FAST', 1],
  thinking: ['MODE_CATEGORY_THINKING', 2],
  neon: ['MODE_CATEGORY_PRO', 3],
  pro: ['MODE_CATEGORY_PRO', 3],
  'flash-lite': ['MODE_CATEGORY_FLASH_LITE', 6],
  'flash-plus': ['MODE_CATEGORY_FLASH_PLUS', 7],
  carbon: ['MODE_CATEGORY_ULTRA', 8],
  ultra: ['MODE_CATEGORY_ULTRA', 8],
};

const MODE_CATEGORY_INT_TO_ENUM = {
  0: 'MODE_CATEGORY_UNSPECIFIED',
  1: 'MODE_CATEGORY_FAST',
  2: 'MODE_CATEGORY_THINKING',
  3: 'MODE_CATEGORY_PRO',
  4: 'MODE_CATEGORY_AUTO',
  5: 'MODE_CATEGORY_FAST_DYNAMIC_THINKING',
  6: 'MODE_CATEGORY_FLASH_LITE',
  7: 'MODE_CATEGORY_FLASH_PLUS',
  8: 'MODE_CATEGORY_ULTRA',
};

const EFFORT_SPECS = {
  auto: ['THINKING_LEVEL_UNSPECIFIED', 0],
  unspecified: ['THINKING_LEVEL_UNSPECIFIED', 0],
  low: ['THINKING_LEVEL_STANDARD', 1],
  standard: ['THINKING_LEVEL_STANDARD', 1],
  medium: ['THINKING_LEVEL_MEDIUM', 4],
  high: ['THINKING_LEVEL_EXTENDED', 2],
  extended: ['THINKING_LEVEL_EXTENDED', 2],
  max: ['THINKING_LEVEL_EXTENDED', 2],
  'deep-think': ['THINKING_LEVEL_DEEP_THINK', 3],
};

const LEADING_CANNED_BOILERPLATE_RE = new RegExp(
  '^\\s*(?:' +
    "I['\\u2019]m having a hard time fulfilling your request\\.\\s*Can I help you with something else instead\\?" +
    '|I seem to be encountering an error\\.\\s*Can I try something else for you\\?' +
    '|I encountered an error doing what you asked\\.\\s*Could you try again\\?' +
    "(?:\\s*I['\\u2019]ll need your permission to turn on the Workspace app\\.)?" +
    "|I['\\u2019]ll need your permission to turn on the Workspace app\\." +
    ')\\s*',
  'i',
);

const GOOGLE_COOKIE_URLS = [
  'https://gemini.google.com/app',
  'https://geminiweb-pa.clients6.google.com/',
];

const BG3_GLOBAL_KEY = Symbol.for('dsh.gemini-web-edge.bg3.v1');
const bg3Runtime = (globalThis[BG3_GLOBAL_KEY] ??= {
  proxyCache: { checkedAt: 0, proxy: null },
  syncInFlight: new Map(), // profileDir -> Promise<session>
  detectedBrowserFp: null,
  deleteQueue: new Map(), // conversationId -> { conversationId, session, minIntervalMs, jitterMs }
  deleteTimer: null,
  deleteDraining: false,
  lastDeleteAt: 0,
});
bg3Runtime.deleteQueue ??= new Map();
bg3Runtime.deleteTimer ??= null;
bg3Runtime.deleteDraining ??= false;
bg3Runtime.lastDeleteAt ??= 0;
bg3Runtime.scottyBlobCache ??= new Map(); // cacheKey -> { blobId, expiresAt }

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  if (code) err.code = code;
  Object.assign(err, extra);
  return err;
}

// ============================================================================
// 0. Browser Fingerprint & Sec-CH-UA / Sec-Fetch Header Alignment
// ============================================================================

export function normalizeBrowserUserAgent(ua) {
  return String(ua || '')
    .replace(/\bHeadlessChrome\//gi, 'Chrome/')
    .replace(/\bHeadlessEdg\//gi, 'Edg/')
    .trim();
}

function compareDotVersionsDesc(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function detectBrowserVersionFromPath(browserPath) {
  if (!browserPath) return '';
  try {
    const dir = path.dirname(browserPath);
    const subdirs = fs
      .readdirSync(dir)
      .filter(name => /^\d+\.\d+\.\d+\.\d+$/.test(name))
      .sort(compareDotVersionsDesc);
    if (subdirs.length > 0) return subdirs[0];
  } catch { /* ignore */ }
  if (process.platform === 'darwin') {
    try {
      const plist = fs.readFileSync(path.resolve(path.dirname(browserPath), '..', 'Info.plist'), 'utf8');
      const m = plist.match(/<key>CFBundleShortVersionString<\/key>\s*<string>(\d+\.\d+\.\d+\.\d+)<\/string>/);
      if (m?.[1]) return m[1];
    } catch { /* ignore */ }
  }
  return '';
}

function platformTokens(platform = process.platform) {
  if (platform === 'darwin') {
    return { uaOs: 'Macintosh; Intel Mac OS X 10_15_7', chPlatform: '"macOS"' };
  }
  if (platform === 'linux') {
    return { uaOs: 'X11; Linux x86_64', chPlatform: '"Linux"' };
  }
  return { uaOs: 'Windows NT 10.0; Win64; x64', chPlatform: '"Windows"' };
}

export function detectInstalledBrowserFingerprint(explicitBrowserPath = '') {
  if (!explicitBrowserPath && bg3Runtime.detectedBrowserFp) {
    return bg3Runtime.detectedBrowserFp;
  }
  let browserPath = explicitBrowserPath;
  if (!browserPath) {
    try { browserPath = findBrowser(); } catch { browserPath = ''; }
  }
  const lower = String(browserPath || '').toLowerCase();
  const isEdge = /msedge|microsoft edge/.test(lower);
  const isBrave = /brave/.test(lower);
  const isPlainChromium = !isEdge && !isBrave && /chromium/.test(lower);
  const fullVer = detectBrowserVersionFromPath(browserPath);
  const major = fullVer.split('.')[0] || '146';
  const { uaOs, chPlatform } = platformTokens();

  const uaSuffix = isEdge ? ` Edg/${major}.0.0.0` : '';
  const userAgent =
    `Mozilla/5.0 (${uaOs}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
    `Chrome/${major}.0.0.0 Safari/537.36${uaSuffix}`;

  let primaryBrand = 'Google Chrome';
  if (isEdge) primaryBrand = 'Microsoft Edge';
  else if (isBrave) primaryBrand = 'Brave';
  else if (isPlainChromium) primaryBrand = 'Chromium';

  const secChUa =
    primaryBrand === 'Chromium'
      ? `"Chromium";v="${major}", "Not-A.Brand";v="24"`
      : `"${primaryBrand}";v="${major}", "Chromium";v="${major}", "Not-A.Brand";v="24"`;

  const fp = {
    userAgent,
    secChUa,
    secChUaMobile: '?0',
    secChUaPlatform: chPlatform,
  };
  if (!explicitBrowserPath) bg3Runtime.detectedBrowserFp = fp;
  return fp;
}

export function resolveBrowserFingerprint(browserProfile = null) {
  const fallback = detectInstalledBrowserFingerprint();
  const rawUa = normalizeBrowserUserAgent(browserProfile?.userAgent);
  if (!rawUa) return fallback;

  const edgMajor = rawUa.match(/\bEdg\/(\d+)/)?.[1] || '';
  const chromeMajor = rawUa.match(/\bChrome\/(\d+)/)?.[1] || '';
  let secChUa = String(browserProfile?.secChUa || '').trim();
  if (!secChUa || /Headless/i.test(secChUa)) {
    if (edgMajor) {
      const cm = chromeMajor || edgMajor;
      secChUa = `"Microsoft Edge";v="${edgMajor}", "Chromium";v="${cm}", "Not-A.Brand";v="24"`;
    } else if (chromeMajor) {
      secChUa = `"Google Chrome";v="${chromeMajor}", "Chromium";v="${chromeMajor}", "Not-A.Brand";v="24"`;
    } else {
      secChUa = fallback.secChUa;
    }
  }

  let secChUaPlatform = String(browserProfile?.secChUaPlatform || '').trim();
  if (!secChUaPlatform) {
    if (/Windows/i.test(rawUa)) secChUaPlatform = '"Windows"';
    else if (/Macintosh|Mac OS X/i.test(rawUa)) secChUaPlatform = '"macOS"';
    else if (/Linux/i.test(rawUa)) secChUaPlatform = '"Linux"';
    else secChUaPlatform = fallback.secChUaPlatform;
  } else if (!secChUaPlatform.startsWith('"')) {
    secChUaPlatform = `"${secChUaPlatform.replace(/"/g, '')}"`;
  }

  const secChUaMobile = browserProfile?.secChUaMobile === '?1' ? '?1' : '?0';
  return {
    userAgent: rawUa,
    secChUa,
    secChUaMobile,
    secChUaPlatform,
  };
}

export function computeSecFetchSite(originUrl, targetUrl) {
  try {
    const o = new URL(originUrl);
    const t = new URL(targetUrl);
    if (o.origin === t.origin) return 'same-origin';
    if (o.protocol !== t.protocol) return 'cross-site';
    const oParts = o.hostname.toLowerCase().split('.');
    const tParts = t.hostname.toLowerCase().split('.');
    if (
      oParts.length >= 2 &&
      tParts.length >= 2 &&
      oParts.slice(-2).join('.') === tParts.slice(-2).join('.')
    ) {
      return 'same-site';
    }
    return 'cross-site';
  } catch {
    return 'cross-site';
  }
}

export function buildBrowserHeaders(
  targetUrl,
  {
    browserProfile = null,
    fetchMode = 'cors',
    origin = ORIGIN,
    referer = `${ORIGIN}/`,
    locale = 'zh-CN',
    extra = {},
  } = {},
) {
  const fp = resolveBrowserFingerprint(browserProfile);
  const langTag = String(locale || 'zh-CN').trim() || 'zh-CN';
  const acceptLanguage = /^zh/i.test(langTag)
    ? `${langTag},zh;q=0.9,en;q=0.8`
    : `${langTag},en;q=0.8`;

  const base = {
    'User-Agent': fp.userAgent,
    'Accept-Language': acceptLanguage,
    'Sec-CH-UA': fp.secChUa,
    'Sec-CH-UA-Mobile': fp.secChUaMobile,
    'Sec-CH-UA-Platform': fp.secChUaPlatform,
  };

  if (fetchMode === 'navigate') {
    Object.assign(base, {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
    });
  } else {
    Object.assign(base, {
      Accept: '*/*',
      Origin: origin,
      Referer: referer,
      'Sec-Fetch-Site': computeSecFetchSite(origin, targetUrl),
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
    });
  }

  return { ...base, ...extra };
}

// ============================================================================
// 1. Protobuf & SAPISIDHASH Encoders
// ============================================================================

export function encodeVarint(value) {
  const out = [];
  let v = Number(value) >>> 0;
  for (;;) {
    const b = v & 0x7f;
    v >>>= 7;
    out.push(v ? b | 0x80 : b);
    if (!v) return Buffer.from(out);
  }
}

export const pv = (fieldNum, value) =>
  Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);

export const pb = (fieldNum, buf) =>
  Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);

export const ps = (fieldNum, text) => pb(fieldNum, Buffer.from(String(text), 'utf8'));

export const pp = (fieldNum, values) =>
  pb(fieldNum, Buffer.concat(values.map(v => encodeVarint(v))));

export function buildExtHeaders({
  bl,
  turnId,
  locale = 'zh-CN',
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
  modeCategoryNum = 1,
  thinkingLevelNum = 0,
  modeId = '',
}) {
  const ext525 = Buffer.concat([
    pv(1, 1),
    ...(modeId ? [ps(5, modeId)] : []),
    ps(7, locale),
    pp(9, CLIENT_CAPABILITIES_IDS),
    ...(modeCategoryNum > 0 ? [pv(15, modeCategoryNum)] : []),
    ...(thinkingLevelNum > 0 ? [pv(16, thinkingLevelNum)] : []),
    ps(17, crypto.randomUUID()),
    pb(18, ps(1, bl || DEFAULT_BL)),
    ps(28, timezone),
  ]).toString('base64');

  return {
    'x-goog-ext-525001261-bin': ext525,
    'x-goog-ext-73010989-bin': pv(1, 0).toString('base64'),
    'x-goog-ext-525005358-bin': Buffer.concat([ps(1, turnId), pv(2, 1)]).toString('base64'),
    'x-goog-ext-73010990-bin': Buffer.concat([pv(1, 0), pv(2, 0), pv(3, 0)]).toString('base64'),
  };
}

export function computeSapisidHash(cookies, origin = ORIGIN) {
  const cleanOrigin = origin.replace(/\/$/, '');
  const ts = Math.floor(Date.now() / 1000);
  const s0 = cookies.SAPISID || cookies['__Secure-3PAPISID'] || '';
  const s1 = cookies['__Secure-1PAPISID'] || '';
  const s3 = cookies['__Secure-3PAPISID'] || '';
  const sign = (prefix, val) =>
    `${prefix} ${ts}_${crypto.createHash('sha1').update(`${ts} ${val} ${cleanOrigin}`, 'utf8').digest('hex')}`;
  const parts = [];
  if (s0) parts.push(sign('SAPISIDHASH', s0));
  if (s1) parts.push(sign('SAPISID1PHASH', s1));
  if (s3) parts.push(sign('SAPISID3PHASH', s3));
  return parts.join(' ');
}

// ============================================================================
// 2. Proxy-Aware Unbuffered HTTP/1.1 Transport
// ============================================================================

function parseProxyUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  if (s.includes('=')) {
    // Windows ProxyServer format: "http=127.0.0.1:10808;https=127.0.0.1:10808"
    const pairs = s.split(';').map(p => p.trim());
    const httpsPair = pairs.find(p => /^https=/i.test(p)) || pairs.find(p => /^http=/i.test(p));
    if (httpsPair) s = httpsPair.split('=')[1].trim();
  }
  if (!/^[a-z]+:\/\//i.test(s)) s = 'http://' + s;
  try {
    const u = new URL(s);
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!u.hostname || !Number.isInteger(port) || port <= 0) return null;
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

export function resolveSystemProxy() {
  const envRaw =
    process.env.GEMINI_EDGE_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    '';
  if (envRaw) return parseProxyUrl(envRaw);

  const cache = bg3Runtime.proxyCache;
  if (Date.now() - cache.checkedAt < PROXY_CACHE_TTL_MS) {
    return cache.proxy;
  }
  let detected = null;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'reg.exe',
        [
          'query',
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        ],
        { encoding: 'utf8', timeout: 1500, windowsHide: true },
      );
      const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
      const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/);
      if (enableMatch && parseInt(enableMatch[1], 16) === 1 && serverMatch?.[1]) {
        detected = parseProxyUrl(serverMatch[1].trim());
      }
    } catch { /* no proxy or reg unavailable */ }
  } else if (process.platform === 'darwin') {
    try {
      const out = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 1500 });
      const httpsOn = /HTTPSEnable\s*:\s*1\b/.test(out);
      const httpOn = /HTTPEnable\s*:\s*1\b/.test(out);
      if (httpsOn) {
        const host = out.match(/HTTPSProxy\s*:\s*([^\s\r\n]+)/)?.[1];
        const port = Number(out.match(/HTTPSPort\s*:\s*(\d+)/)?.[1]);
        if (host && Number.isInteger(port) && port > 0) detected = { host, port };
      } else if (httpOn) {
        const host = out.match(/HTTPProxy\s*:\s*([^\s\r\n]+)/)?.[1];
        const port = Number(out.match(/HTTPPort\s*:\s*(\d+)/)?.[1]);
        if (host && Number.isInteger(port) && port > 0) detected = { host, port };
      }
    } catch { /* no proxy or scutil unavailable */ }
  }
  cache.checkedAt = Date.now();
  cache.proxy = detected;
  return detected;
}

export function httpsRequest(
  urlStr,
  {
    method = 'GET',
    headers = {},
    body = null,
    onData = null,
    timeoutMs = 30_000,
    signal = null,
    proxy = resolveSystemProxy(),
  } = {},
) {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Aborted.'));
    let settled = false;
    let activeReq = null;
    let activeSocket = null;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      cleanup();
      try { activeReq?.destroy(); } catch { /* ignore */ }
      try { activeSocket?.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    const succeed = val => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const onAbort = () => fail(signal?.reason ?? new Error('Aborted.'));
    signal?.addEventListener('abort', onAbort, { once: true });

    const resetIdleTimer = () => {
      if (timeoutMs <= 0) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fail(new Error(`HTTPS ${method} ${u.pathname} timed out after ${timeoutMs}ms.`)), timeoutMs);
    };
    resetIdleTimer();

    const sendOverTls = tlsSocket => {
      activeSocket = tlsSocket;
      const wireBody =
        body instanceof Uint8Array && !Buffer.isBuffer(body)
          ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
          : body;
      const reqHeaders = {
        Host: u.host,
        'User-Agent': resolveBrowserFingerprint().userAgent,
        Connection: 'close',
        ...headers,
      };
      if (wireBody !== null && wireBody !== undefined && reqHeaders['Content-Length'] === undefined) {
        reqHeaders['Content-Length'] = Buffer.byteLength(wireBody);
      }
      let agent = false;
      if (tlsSocket) {
        agent = new https.Agent({ keepAlive: false });
        agent.createConnection = () => tlsSocket;
      }
      const req = https.request(
        {
          hostname: u.hostname,
          port: u.port || 443,
          path: u.pathname + u.search,
          method,
          agent,
          maxHeaderSize: 131072,
          headers: reqHeaders,
          ...(tlsSocket ? {} : { ALPNProtocols: ['http/1.1'], family: 4 }),
        },
        resp => {
          resetIdleTimer();
          const chunks = [];
          resp.on('data', chunk => {
            resetIdleTimer();
            if (onData) {
              try { onData(chunk, resp); } catch (e) { fail(e); }
            } else {
              chunks.push(chunk);
            }
          });
          resp.on('end', () => {
            try { tlsSocket?.destroy(); } catch { /* ignore */ }
            succeed({
              status: resp.statusCode || 0,
              headers: resp.headers,
              body: onData ? '' : Buffer.concat(chunks).toString('utf8'),
            });
          });
          resp.on('error', fail);
        },
      );
      activeReq = req;
      req.on('error', fail);
      if (wireBody !== null && wireBody !== undefined && Buffer.byteLength(wireBody) > 0) {
        req.write(wireBody);
      }
      req.end();
    };

    if (!proxy) {
      sendOverTls(null);
      return;
    }

    const connectReq = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${u.hostname}:${u.port || 443}`,
    });
    activeReq = connectReq;
    connectReq.on('error', fail);
    connectReq.on('connect', (res, socket) => {
      socket.on('error', fail);
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Local proxy CONNECT ${proxy.host}:${proxy.port} returned HTTP ${res.statusCode}.`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: u.hostname,
        ALPNProtocols: ['http/1.1'],
      });
      tlsSocket.on('error', fail);
      sendOverTls(tlsSocket);
    });
    connectReq.end();
  });
}

// ============================================================================
// 3. Session Sync, Cookie Auto-Harvest via Headless CDP & Model Resolution
// ============================================================================

function formatCookieHeader(cookiesObj) {
  return Object.entries(cookiesObj)
    .filter(([k, v]) => k && typeof v === 'string' && v.length > 0)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function mergeSetCookies(cookiesObj, setCookieHeader) {
  if (!Array.isArray(setCookieHeader)) return false;
  let changed = false;
  for (const raw of setCookieHeader) {
    if (typeof raw !== 'string') continue;
    const first = raw.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (!name) continue;
    if (val === '' || /Max-Age=0|expires=Thu, 01[- ]Jan[- ]1970/i.test(raw)) {
      continue;
    }
    if (cookiesObj[name] !== val) {
      cookiesObj[name] = val;
      changed = true;
    }
  }
  return changed;
}

function readSessionDisk(profileDir) {
  try {
    const file = path.join(profileDir, BG3_SESSION_FILE);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeSessionDisk(profileDir, session) {
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    const file = path.join(profileDir, BG3_SESSION_FILE);
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* best effort */ }
}

export function extractWizGlobalData(html) {
  const marker = 'window.WIZ_global_data';
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const start = html.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === 92) esc = true; // '\'
      else if (c === 34) inStr = false; // '"'
      continue;
    }
    if (c === 34) {
      inStr = true;
      continue;
    }
    if (c === 123) depth += 1; // '{'
    else if (c === 125) {
      depth -= 1; // '}'
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function stripXssi(text) {
  const s = String(text || '').trimStart();
  if (s.startsWith(")]}'")) {
    const nl = s.indexOf('\n');
    return nl >= 0 ? s.slice(nl + 1) : '';
  }
  return s;
}

export async function callBatchExecute({
  rpcId,
  innerPayload,
  cookieHeader,
  bl,
  fSid = '',
  snlm0e = '',
  rpcPrefix = DEFAULT_RPC_PREFIX,
  sourcePath = '/agent',
  timeoutMs = 20_000,
  signal = null,
  browserProfile = null,
  locale = 'zh-CN',
}) {
  const reqid = String((Date.now() % 900_000) + 100_000);
  const qs = new URLSearchParams({
    rpcids: rpcId,
    'source-path': sourcePath,
    bl: bl || DEFAULT_BL,
    hl: 'en-US',
    _reqid: reqid,
    rt: 'c',
  });
  if (fSid) qs.set('f.sid', fSid);
  const url = `${ORIGIN}${rpcPrefix}/data/batchexecute?${qs.toString()}`;
  const fReq = JSON.stringify([[[rpcId, innerPayload, null, 'generic']]]);
  const form = new URLSearchParams({ 'f.req': fReq });
  if (snlm0e) form.set('at', snlm0e);

  const res = await httpsRequest(url, {
    method: 'POST',
    timeoutMs,
    signal,
    headers: buildBrowserHeaders(url, {
      browserProfile,
      fetchMode: 'cors',
      origin: ORIGIN,
      referer: `${ORIGIN}${sourcePath}`,
      locale,
      extra: {
        Cookie: cookieHeader,
        'X-Same-Domain': '1',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
    }),
    body: form.toString(),
  });

  const entries = [];
  for (const line of stripXssi(res.body).split('\n')) {
    const s = line.trim();
    if (!s.startsWith('[')) continue;
    try {
      const row = JSON.parse(s);
      if (Array.isArray(row)) {
        for (const e of row) {
          if (Array.isArray(e) && e.length >= 3) entries.push(e);
        }
      }
    } catch { /* ignore partial/meta lines */ }
  }
  return { status: res.status, headers: res.headers, entries };
}

async function performConversationDeleteRpc(conversationId, session) {
  if (!conversationId || !session?.cookies || !session?.wiz?.snlm0e) {
    return { ok: false, status: 0 };
  }
  try {
    const cookieHeader = formatCookieHeader(session.cookies);
    const { status } = await callBatchExecute({
      rpcId: 'GzXR5e',
      innerPayload: JSON.stringify([conversationId]),
      cookieHeader,
      bl: session.wiz.bl,
      fSid: session.wiz.fSid,
      snlm0e: session.wiz.snlm0e,
      rpcPrefix: session.wiz.rpcPrefix || DEFAULT_RPC_PREFIX,
      sourcePath: '/app',
      timeoutMs: 20_000,
      browserProfile: session.browserProfile,
      locale: session.wiz.locale || 'zh-CN',
    });
    return { ok: status >= 200 && status < 300, status };
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * Asynchronously delete a temporary BG3 conversation (`c_...`) via `GzXR5e`
 * so Google Gemini Recent Chats stays 100% clean.
 */
export async function deleteConversationQuietly(conversationId, session) {
  const { ok } = await performConversationDeleteRpc(conversationId, session);
  return ok;
}

function scheduleNextDeleteDrain(waitMs, executor) {
  if (bg3Runtime.deleteTimer || bg3Runtime.deleteDraining) return;
  const timer = setTimeout(async () => {
    bg3Runtime.deleteTimer = null;
    if (bg3Runtime.deleteDraining) return;
    const firstEntry = bg3Runtime.deleteQueue.entries().next().value;
    if (!firstEntry) return;
    const [cid, item] = firstEntry;
    bg3Runtime.deleteQueue.delete(cid);
    bg3Runtime.deleteDraining = true;
    try {
      const { status } = await executor(item.conversationId, item.session);
      bg3Runtime.lastDeleteAt = Date.now();
      // Back off immediately if Google signals rate-limiting or auth expiry
      if (status === 429 || status === 401 || status === 403) {
        bg3Runtime.deleteQueue.clear();
        return;
      }
    } finally {
      bg3Runtime.deleteDraining = false;
    }
    if (bg3Runtime.deleteQueue.size > 0) {
      const nextItem = bg3Runtime.deleteQueue.values().next().value;
      const gap = computeJitteredStaggerMs(nextItem.minIntervalMs, nextItem.jitterMs);
      scheduleNextDeleteDrain(gap, nextItem.executor);
    }
  }, Math.max(0, waitMs));
  timer.unref?.();
  bg3Runtime.deleteTimer = timer;
}

/**
 * Enqueue a `GzXR5e` conversation deletion into a deduplicated, delayed, and
 * rate-shaped background queue so multi-step tool loops never emit bursty
 * create-and-instant-delete RPC spikes against `batchexecute`.
 */
export function scheduleConversationDelete(
  conversationId,
  session,
  {
    delayMs = DEFAULT_DELETE_DELAY_MS,
    minIntervalMs = DEFAULT_DELETE_INTERVAL_MS,
    jitterMs = 1_200,
    executor = performConversationDeleteRpc,
  } = {},
) {
  if (!conversationId || !session?.cookies || !session?.wiz?.snlm0e) return false;
  bg3Runtime.deleteQueue.set(conversationId, {
    conversationId,
    session,
    minIntervalMs: Math.max(0, Number(minIntervalMs) || 0),
    jitterMs: Math.max(0, Number(jitterMs) || 0),
    executor,
  });
  const initialDelay = computeJitteredStaggerMs(delayMs, jitterMs);
  const sinceLast = Date.now() - (bg3Runtime.lastDeleteAt || 0);
  const intervalRemaining =
    bg3Runtime.lastDeleteAt > 0
      ? Math.max(0, computeJitteredStaggerMs(minIntervalMs, jitterMs) - sinceLast)
      : 0;
  scheduleNextDeleteDrain(Math.max(initialDelay, intervalRemaining), executor);
  return true;
}

async function harvestCookiesFromEdgeProfile(profileDir, signal, { rotate = false } = {}) {
  // Dynamic import avoids circular initialization at module load time.
  const { launch, openChat, closeTab, CdpPage, readActivePort, isEndpointAlive } =
    await import('./gemini-web.mjs');

  return withProfileLock(
    profileDir,
    signal,
    async () => {
      // If a warm headless browser is already running, read cookies from it without restarting;
      // otherwise launch a ~2s ephemeral headless browser, touch gemini.google.com/app when
      // rotating expired overnight __Secure-1PSIDTS tokens, grab cookies, and shut right down!
      const active = readActivePort(profileDir);
      const warmAlive = active && (await isEndpointAlive('http://' + active.host));
      const edge = warmAlive
        ? { endpoint: new URL('http://' + active.host), stop: async () => {} }
        : await launch(signal, { profile: profileDir });

      let tab = null;
      let page = null;
      try {
        tab = await openChat(edge.endpoint, signal);
        page = new CdpPage(tab.webSocketDebuggerUrl);
        await page.command('Network.enable');
        let { cookies: list } = await page.command('Network.getCookies', { urls: GOOGLE_COOKIE_URLS });

        const has1Psid = Array.isArray(list) && list.some(c => c.name === '__Secure-1PSID' && c.value);
        const prevTs = Array.isArray(list) ? list.find(c => c.name === '__Secure-1PSIDTS')?.value || '' : '';

        // Google sets a long Max-Age on __Secure-1PSIDTS even though its server-side token
        // expires after ~1h idle and rotates via accounts.google.com/RotateCookies on page load.
        // Whenever rotate=true (e.g. overnight renewal) or __Secure-1PSIDTS is missing, navigate
        // briefly to /app until __Secure-1PSIDTS rotates or WIZ SNlM0e confirms authentication.
        if (has1Psid && (rotate || !prevTs)) {
          await page.bringToFront().catch(() => {});
          await page.command('Page.navigate', { url: 'https://gemini.google.com/app' }).catch(() => {});
          for (let i = 0; i < 16; i++) {
            await new Promise(r => setTimeout(r, 450));
            ({ cookies: list } = await page.command('Network.getCookies', { urls: GOOGLE_COOKIE_URLS }));
            const nextTs = Array.isArray(list) ? list.find(c => c.name === '__Secure-1PSIDTS')?.value || '' : '';
            const hasAt = await page
              .evaluate('Boolean(window.WIZ_global_data && window.WIZ_global_data.SNlM0e)')
              .catch(() => false);
            if ((nextTs && nextTs !== prevTs && hasAt) || (i >= 3 && hasAt && nextTs)) {
              break;
            }
          }
        }

        const jar = {};
        for (const c of list || []) {
          if (c?.name && typeof c.value === 'string' && c.value) {
            jar[c.name] = c.value;
          }
        }
        const rawBp = await page
          .evaluate(
            `(() => {
              const uad = navigator.userAgentData;
              const brands = Array.isArray(uad?.brands)
                ? uad.brands
                    .filter(b => !/Headless/i.test(String(b?.brand || '')))
                    .map(b => '"' + String(b.brand).replace(/"/g, '') + '";v="' + String(b.version).replace(/"/g, '') + '"')
                    .join(', ')
                : '';
              return {
                userAgent: navigator.userAgent || '',
                secChUa: brands,
                secChUaMobile: uad?.mobile ? '?1' : '?0',
                secChUaPlatform: uad?.platform ? '"' + String(uad.platform).replace(/"/g, '') + '"' : '',
              };
            })()`,
          )
          .catch(() => null);
        const fp = resolveBrowserFingerprint(rawBp);
        return { cookies: jar, browserProfile: fp };
      } finally {
        page?.close();
        if (tab?.id) await closeTab(edge.endpoint, tab.id);
        await edge.stop();
      }
    },
    { waitMs: 45_000 },
  );
}

async function syncWizAndModels(cookiesObj, signal, browserProfile = null) {
  const cookieHeader = formatCookieHeader(cookiesObj);
  let chosenPath = '/agent';
  let agentSupported = true;
  let html = '';

  for (const candidatePath of ['/agent', '/app']) {
    let url = `${ORIGIN}${candidatePath}`;
    let res = await httpsRequest(url, {
      method: 'GET',
      timeoutMs: 25_000,
      signal,
      headers: buildBrowserHeaders(url, {
        browserProfile,
        fetchMode: 'navigate',
        extra: { Cookie: cookieHeader },
      }),
    });
    mergeSetCookies(cookiesObj, res.headers['set-cookie']);

    // Follow up to 2 same-origin redirects; detect auth-wall redirects immediately.
    let hops = 0;
    while ((res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) && res.headers.location && hops < 2) {
      const nextUrl = new URL(res.headers.location, url);
      if (/accounts\.google\.|ServiceLogin|InteractiveLogin/i.test(nextUrl.href)) {
        throw makeCodedError(
          `Google Gemini session is signed out or expired (GEMINI_WEB_AUTH_REQUIRED). Sign in once via: ${loginCommandHint()}`,
          'GEMINI_WEB_AUTH_REQUIRED',
        );
      }
      if (/google\.[^/]+\/sorry\b/i.test(nextUrl.href)) {
        throw makeCodedError(
          'Google presented an unusual-traffic CAPTCHA challenge (GEMINI_WEB_CAPTCHA_BLOCKED).',
          'GEMINI_WEB_CAPTCHA_BLOCKED',
        );
      }
      url = nextUrl.href;
      if (nextUrl.pathname.endsWith('/app')) agentSupported = false;
      res = await httpsRequest(url, {
        method: 'GET',
        timeoutMs: 25_000,
        signal,
        headers: buildBrowserHeaders(url, {
          browserProfile,
          fetchMode: 'navigate',
          extra: { Cookie: formatCookieHeader(cookiesObj) },
        }),
      });
      mergeSetCookies(cookiesObj, res.headers['set-cookie']);
      hops += 1;
    }

    if (res.status === 200 && res.body.includes('WIZ_global_data')) {
      html = res.body;
      chosenPath = candidatePath === '/app' || !agentSupported ? '/app' : '/agent';
      if (chosenPath === '/app') agentSupported = false;
      break;
    }
  }

  if (!html) {
    throw makeCodedError(
      'Could not extract WIZ_global_data from Gemini Web (session expired or blocked).',
      'GEMINI_WEB_AUTH_REQUIRED',
    );
  }

  const wiz = extractWizGlobalData(html);
  if (!wiz) {
    throw makeCodedError('Failed to parse window.WIZ_global_data JSON.', 'GEMINI_WEB_AUTH_REQUIRED');
  }

  const snlm0e = String(wiz.SNlM0e || '');
  const email = String(wiz.oPEP7c || '');
  const gaiaId = String(wiz.S06Grb || '');
  if (!snlm0e && !email && !gaiaId) {
    throw makeCodedError(
      `Gemini Web cookies are unauthenticated (no SNlM0e / account email in WIZ_global_data). Sign in once via: ${loginCommandHint()}`,
      'GEMINI_WEB_AUTH_REQUIRED',
    );
  }

  const rawRpc = String(wiz.eptZe || wiz.Im6cmf || DEFAULT_RPC_PREFIX).trim().replace(/\/$/, '');
  const rpcPrefix = rawRpc.includes('/_/BardChatUi')
    ? `${rawRpc.slice(0, rawRpc.indexOf('/_/BardChatUi'))}/_/BardChatUi`
    : DEFAULT_RPC_PREFIX;

  const sigMatch = html.match(
    /graphqlSubscriptionChatTransportSubscription["']\s*[,:]\s*["']([A-Za-z0-9+/=_-]{24,80})["']/,
  );

  // Check flag 45829880 (Agent featureMode switch) if present in TSDtV
  try {
    const tsdtv = typeof wiz.TSDtV === 'string' ? JSON.parse(wiz.TSDtV) : wiz.TSDtV;
    const flagVal = String(tsdtv?.flags?.['45829880'] ?? '');
    if (flagVal === 'false' || flagVal === '0') agentSupported = false;
  } catch { /* ignore */ }

  const bl = String(wiz.cfb2h || DEFAULT_BL);
  const fSid = String(wiz.FdrFJe || '');

  // Query live account model catalog via otAQ7b (GetUserStatus)
  const availableModels = [];
  try {
    const ot = await callBatchExecute({
      rpcId: 'otAQ7b',
      innerPayload: '[]',
      cookieHeader: formatCookieHeader(cookiesObj),
      bl,
      fSid,
      snlm0e,
      rpcPrefix,
      sourcePath: agentSupported ? '/agent' : '/app',
      timeoutMs: 18_000,
      signal,
      browserProfile,
      locale: String(wiz.TuX5cc || 'zh-CN').trim() || 'zh-CN',
    });
    mergeSetCookies(cookiesObj, ot.headers?.['set-cookie']);
    for (const entry of ot.entries) {
      if (entry[0] === 'wrb.fr' && entry[1] === 'otAQ7b' && entry[2]) {
        const data = JSON.parse(entry[2]);
        if (Array.isArray(data?.[15])) {
          for (const item of data[15]) {
            if (!Array.isArray(item) || !item[0]) continue;
            const catNum = Number.isInteger(item[17]) ? item[17] : 0;
            availableModels.push({
              id: String(item[0]).trim(),
              title: String(item[1] || '').trim(),
              description: String(item[2] || '').trim(),
              modeCategoryNum: catNum,
              modeCategoryEnum: MODE_CATEGORY_INT_TO_ENUM[catNum] || '',
            });
          }
        }
      }
    }
  } catch { /* non-fatal: category enum routing still works */ }

  return {
    wiz: {
      email,
      gaiaId,
      bl,
      fSid,
      snlm0e,
      serverToken: String(wiz.PI9WOb || ''),
      apiKey: String(wiz.d2zJAe || ''),
      authuser: String(wiz.QrtxK || '0').trim() || '0',
      paHost: String(wiz.GK6dn || DEFAULT_PA_HOST).trim().replace(/\/$/, ''),
      locale: String(wiz.TuX5cc || 'zh-CN').trim() || 'zh-CN',
      rpcPrefix,
      agentSupported,
      gqlSig: sigMatch?.[1] || DEFAULT_GQL_SIGNATURE,
      uploadUrl: String(wiz.h1eoVe || DEFAULT_UPLOAD_URL).trim() || DEFAULT_UPLOAD_URL,
      uploadFeed: String(wiz.qKIAYe || DEFAULT_UPLOAD_FEED).trim() || DEFAULT_UPLOAD_FEED,
      uploadPctx: String(wiz.Ylro7b || DEFAULT_UPLOAD_PCTX).trim() || DEFAULT_UPLOAD_PCTX,
    },
    availableModels,
    syncedAt: Date.now(),
  };
}

export async function syncBg3WithCookies(profileDir, cookiesObj, signal, { browserProfile = null } = {}) {
  const dir = path.resolve(profileDir);
  const cookies = { ...cookiesObj };
  const normalizedFp = resolveBrowserFingerprint(browserProfile);
  const synced = await syncWizAndModels(cookies, signal, normalizedFp);
  const session = {
    cookies,
    browserProfile: normalizedFp,
    ...synced,
    cookiesHarvestedAt: Date.now(),
  };
  writeSessionDisk(dir, session);
  return session;
}

export async function ensureBg3Session(profileDir, signal, { forceRefresh = false, forceCdpHarvest = false } = {}) {
  const dir = path.resolve(profileDir);
  if (!forceRefresh && !forceCdpHarvest) {
    const cached = readSessionDisk(dir);
    const hasCookies =
      cached?.cookies?.['__Secure-1PSID'] &&
      (cached?.cookies?.SAPISID || cached?.cookies?.['__Secure-3PAPISID']);
    if (hasCookies && cached?.wiz?.bl && Date.now() - (cached.syncedAt || 0) < WIZ_SYNC_TTL_MS) {
      if (!cached.browserProfile) {
        cached.browserProfile = resolveBrowserFingerprint();
      }
      return cached;
    }
  }

  // Coalesce concurrent sync requests on the same profile so 4 parallel subagents
  // share a single WIZ/CDP sync instead of launching 4 syncs.
  const inflightKey = `${dir}:${forceCdpHarvest ? 'cdp' : 'wiz'}`;
  const existing = bg3Runtime.syncInFlight.get(inflightKey);
  if (existing) return existing;

  const task = (async () => {
    const prev = readSessionDisk(dir);
    let cookies = !forceCdpHarvest && prev?.cookies ? { ...prev.cookies } : null;
    let browserProfile = resolveBrowserFingerprint(prev?.browserProfile);
    const hasCore =
      cookies?.['__Secure-1PSID'] && (cookies?.SAPISID || cookies?.['__Secure-3PAPISID']);

    if (!hasCore) {
      const harvested = await harvestCookiesFromEdgeProfile(dir, signal, { rotate: Boolean(forceCdpHarvest) });
      cookies = harvested?.cookies || null;
      if (harvested?.browserProfile) browserProfile = harvested.browserProfile;
      if (!cookies?.['__Secure-1PSID']) {
        throw makeCodedError(
          `No signed-in Google cookies found in profile (GEMINI_WEB_AUTH_REQUIRED). Sign in once via: ${loginCommandHint()}`,
          'GEMINI_WEB_AUTH_REQUIRED',
        );
      }
    }

    try {
      const synced = await syncWizAndModels(cookies, signal, browserProfile);
      const session = {
        cookies,
        browserProfile,
        ...synced,
        cookiesHarvestedAt: !hasCore ? Date.now() : (prev?.cookiesHarvestedAt || Date.now()),
      };
      writeSessionDisk(dir, session);
      return session;
    } catch (error) {
      // If cached cookies expired overnight (__Secure-1PSIDTS stale), open headless browser
      // with rotate=true so Google RotateCookies issues a fresh token, then retry syncWizAndModels!
      if (error?.code === 'GEMINI_WEB_AUTH_REQUIRED') {
        const harvested = await harvestCookiesFromEdgeProfile(dir, signal, { rotate: true });
        const freshCookies = harvested?.cookies || null;
        if (harvested?.browserProfile) browserProfile = harvested.browserProfile;
        if (freshCookies?.['__Secure-1PSID']) {
          const synced = await syncWizAndModels(freshCookies, signal, browserProfile);
          const session = {
            cookies: freshCookies,
            browserProfile,
            ...synced,
            cookiesHarvestedAt: Date.now(),
          };
          writeSessionDisk(dir, session);
          return session;
        }
      }
      throw error;
    }
  })();

  bg3Runtime.syncInFlight.set(inflightKey, task);
  try {
    return await task;
  } finally {
    bg3Runtime.syncInFlight.delete(inflightKey);
  }
}

export function resolveBg3ModelAndFeature({ mode = 'hydrogen', thinking = null, hasTools = false, session }) {
  const key = String(mode || 'hydrogen').trim().toLowerCase();
  const [targetCatEnum, targetCatNum] = MODE_CATEGORY_SPECS[key] || MODE_CATEGORY_SPECS.hydrogen;
  const avail = Array.isArray(session?.availableModels) ? session.availableModels : [];

  // Match real 16-hex modeId from the account's live otAQ7b catalog
  let matched = avail.find(m => m.modeCategoryEnum === targetCatEnum);
  if (!matched) {
    matched = avail.find(m => `${m.title} ${m.description}`.toLowerCase().includes(key));
  }
  // If user asked for Carbon/Neon on a non-Ultra/Free account that lacks it, fall back gracefully
  let finalCatEnum = matched?.modeCategoryEnum || targetCatEnum;
  let finalCatNum = matched?.modeCategoryNum || targetCatNum;
  let modeId = matched?.id || '';

  if (avail.length > 0 && !matched) {
    const fallbackOrder = ['MODE_CATEGORY_PRO', 'MODE_CATEGORY_FAST', 'MODE_CATEGORY_AUTO'];
    for (const fbCat of fallbackOrder) {
      const fb = avail.find(m => m.modeCategoryEnum === fbCat);
      if (fb) {
        finalCatEnum = fb.modeCategoryEnum;
        finalCatNum = fb.modeCategoryNum;
        modeId = fb.id;
        break;
      }
    }
  }

  const effortKey =
    thinking &&
    key !== 'auto' &&
    finalCatEnum !== 'MODE_CATEGORY_AUTO' &&
    finalCatEnum !== 'MODE_CATEGORY_FLASH_LITE'
      ? String(thinking).trim().toLowerCase()
      : 'auto';
  const [thinkingEnum, thinkingNum] = EFFORT_SPECS[effortKey] || EFFORT_SPECS.auto;

  // Starting with `boq_gemini-web-uiserver_20261218.13_p0` (Helium / Task-mode unification),
  // `/agent`-enabled sessions (`agentSupported !== false`) route ALL 4 modes (`Helium/Hydrogen`,
  // `Auto`, `Neon`, `Carbon`) over `FEATURE_MODE_REMY` (`isAgentChat: true`, preserving
  // `Neon High` `THINKING_LEVEL_EXTENDED`), whereas sending `isAgentChat: false` on an `/agent`
  // WIZ session stalls indefinitely in `ROUTED`. Accounts without `/agent` (`agentSupported: false`,
  // synced from `/app`) automatically fall back to pure `chat` (`isAgentChat: false`).
  const envFm = String(process.env.GEMINI_EDGE_FEATURE_MODE || 'auto').trim().toLowerCase();
  const useRemy =
    envFm === 'chat'
      ? false
      : envFm === 'remy'
        ? true
        : session?.wiz?.agentSupported !== false;

  return {
    modeId,
    modeCategoryEnum: finalCatEnum,
    modeCategoryNum: finalCatNum,
    thinkingEnum,
    thinkingNum,
    isAgentChat: useRemy,
    featureEnum: useRemy ? 'FEATURE_MODE_REMY' : '',
    displayName: matched?.title || mode,
    hasTools,
  };
}

// ============================================================================
// 4. WebChannel Frame & BG3 GraphQL AST Parsers
// ============================================================================

export function parseWebChannelFrames(bufferStr) {
  const frames = [];
  let pos = 0;
  const n = bufferStr.length;

  while (pos < n) {
    while (pos < n && (bufferStr[pos] === ' ' || bufferStr[pos] === '\r' || bufferStr[pos] === '\n' || bufferStr[pos] === '\t')) {
      pos += 1;
    }
    if (pos >= n) break;

    // Standard Closure WebChannel length-prefixed frame: `<charLen>\n<json>`
    const c = bufferStr.charCodeAt(pos);
    if (c >= 48 && c <= 57) {
      const nl = bufferStr.indexOf('\n', pos);
      if (nl < 0) break; // wait for rest of length header
      const lenToken = bufferStr.slice(pos, nl).trim();
      if (/^\d+$/.test(lenToken)) {
        const frameLen = Number(lenToken);
        const bodyStart = nl + 1;
        if (bufferStr.length < bodyStart + frameLen) {
          break; // wait for complete frame characters
        }
        const rawJson = bufferStr.slice(bodyStart, bodyStart + frameLen);
        pos = bodyStart + frameLen;
        try {
          frames.push(JSON.parse(rawJson));
        } catch { /* skip malformed frame */ }
        continue;
      }
    }

    // Fallback self-delimited JSON array `[...]`
    if (bufferStr[pos] === '[') {
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let i = pos; i < n; i++) {
        const ch = bufferStr.charCodeAt(i);
        if (inStr) {
          if (esc) esc = false;
          else if (ch === 92) esc = true;
          else if (ch === 34) inStr = false;
          continue;
        }
        if (ch === 34) { inStr = true; continue; }
        if (ch === 91) depth += 1;
        else if (ch === 93) {
          depth -= 1;
          if (depth === 0) { end = i + 1; break; }
        }
      }
      if (end < 0) break;
      try {
        frames.push(JSON.parse(bufferStr.slice(pos, end)));
      } catch { /* ignore */ }
      pos = end;
      continue;
    }

    const nextNl = bufferStr.indexOf('\n', pos);
    if (nextNl < 0) break;
    pos = nextNl + 1;
  }

  return { frames, rest: bufferStr.slice(pos) };
}

function extractAstText(node, parts, topLevel = false) {
  const SKIP = new Set([
    '__typename', 'id', 'sourceItemId', 'conversationId', 'requestId',
    'responseId', 'clientTurnId', 'draftId', 'resumeToken', 'language',
    'mimeType', 'url', 'uri', 'href',
  ]);
  if (Array.isArray(node)) {
    for (const item of node) {
      const before = parts.length;
      extractAstText(item, parts, false);
      if (topLevel && parts.length > before && parts[parts.length - 1] && !parts[parts.length - 1].endsWith('\n')) {
        parts.push('\n');
      }
    }
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const key of ['markdownResponse', 'markdown', 'displayText', 'code']) {
    if (typeof node[key] === 'string' && node[key]) {
      parts.push(node[key]);
      return;
    }
  }
  if (typeof node.text === 'string' && node.text) {
    parts.push(node.text);
    return;
  }
  if (node.text && typeof node.text === 'object') {
    extractAstText(node.text, parts, false);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (!SKIP.has(k) && v && typeof v === 'object') {
      extractAstText(v, parts, false);
    }
  }
}

function extractThoughtTexts(node, out) {
  if (typeof node === 'string') {
    const s = node.trim();
    if (s && !out.includes(s)) out.push(s);
    return;
  }
  if (Array.isArray(node)) {
    for (const it of node) extractThoughtTexts(it, out);
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const hKey of ['thoughtHeader', 'thoughtToolHeader', 'toolThoughtHeader', 'header', 'title']) {
    if (typeof node[hKey] === 'string' && node[hKey].trim()) {
      const hs = node[hKey].trim();
      if (!out.includes(hs)) out.push(hs);
    }
  }
  for (const bKey of [
    'thoughtBody', 'thoughtSnippet', 'markdownResponse', 'markdown',
    'summary', 'modelThoughtSummary', 'displayText', 'text',
  ]) {
    const bv = node[bKey];
    if (typeof bv === 'string' && bv.trim()) {
      const bs = bv.trim();
      if (!out.includes(bs)) out.push(bs);
    } else if (bv && typeof bv === 'object') {
      extractThoughtTexts(bv, out);
    }
  }
  const SKIP = new Set([
    '__typename', 'id', 'statusUpdateResponses', 'toolIconUrl',
    'thoughtHeader', 'thoughtToolHeader', 'toolThoughtHeader', 'header', 'title',
    'thoughtBody', 'thoughtSnippet', 'markdownResponse', 'markdown',
    'summary', 'modelThoughtSummary', 'displayText', 'text',
  ]);
  for (const [k, v] of Object.entries(node)) {
    if (!SKIP.has(k) && v && typeof v === 'object') {
      extractThoughtTexts(v, out);
    }
  }
}

function stripLeadingCannedBoilerplate(text) {
  let cur = String(text || '');
  let had = false;
  for (;;) {
    const m = cur.match(LEADING_CANNED_BOILERPLATE_RE);
    if (!m) break;
    had = true;
    cur = cur.slice(m[0].length);
  }
  return { cleaned: cur, hadCanned: had };
}

export function extractBg3EventSnapshot(item) {
  const snap = {
    phase: '',
    errors: [],
    conversationId: '',
    requestId: '',
    responseId: '',
    modelAttributionName: '',
    resolvedModeCategory: '',
    text: '',
    thoughts: [],
  };
  if (!item || typeof item !== 'object') return snap;

  if (Array.isArray(item.errors)) {
    for (const e of item.errors) {
      if (e && typeof e === 'object') snap.errors.push(e);
      else if (typeof e === 'string' && e.trim()) snap.errors.push({ message: e.trim() });
    }
  }
  if (item.error) {
    if (typeof item.error === 'object') snap.errors.push(item.error);
    else if (typeof item.error === 'string') snap.errors.push({ message: item.error });
  }

  const gen = item.data?.generate;
  if (!gen || typeof gen !== 'object') return snap;
  if (typeof gen.phase === 'string') snap.phase = gen.phase;
  if (gen.error && typeof gen.error === 'object') snap.errors.push(gen.error);
  if (typeof gen.conversationId === 'string' && gen.conversationId) snap.conversationId = gen.conversationId;
  if (typeof gen.requestId === 'string' && gen.requestId) snap.requestId = gen.requestId;
  if (typeof gen.conversation?.conversationId === 'string' && !snap.conversationId) {
    snap.conversationId = gen.conversation.conversationId;
  }

  const turn = gen.turn;
  if (!turn || typeof turn !== 'object') return snap;
  const cti = turn.currentTurnIdentifiers;
  if (cti && typeof cti === 'object') {
    if (typeof cti.conversationId === 'string' && cti.conversationId) snap.conversationId = cti.conversationId;
    if (typeof cti.requestId === 'string' && cti.requestId) snap.requestId = cti.requestId;
    if (typeof cti.responseId === 'string' && cti.responseId) snap.responseId = cti.responseId;
  }

  const resp = turn.response && typeof turn.response === 'object' ? turn.response : turn;
  if (typeof resp.modelAttributionName === 'string' && resp.modelAttributionName.trim()) {
    snap.modelAttributionName = resp.modelAttributionName.trim();
  }
  if (typeof resp.resolvedModeCategory === 'string' && resp.resolvedModeCategory.trim()) {
    snap.resolvedModeCategory = resp.resolvedModeCategory.trim();
  }

  const mrList = Array.isArray(resp.modelResponses) ? resp.modelResponses : [];
  let chosen = null;
  if (typeof resp.selectedResponseId === 'string' && resp.selectedResponseId) {
    chosen = mrList.find(m => m && m.responseId === resp.selectedResponseId) || null;
  }
  if (!chosen) chosen = mrList.find(m => m && typeof m === 'object') || null;

  if (chosen) {
    if (typeof chosen.modelAttributionName === 'string' && chosen.modelAttributionName.trim()) {
      snap.modelAttributionName = chosen.modelAttributionName.trim();
    }
    if (typeof chosen.resolvedModeCategory === 'string' && chosen.resolvedModeCategory.trim()) {
      snap.resolvedModeCategory = chosen.resolvedModeCategory.trim();
    }
    if (typeof chosen.markdownResponse === 'string' && chosen.markdownResponse.trim()) {
      snap.text = chosen.markdownResponse;
    } else if (typeof chosen.textResponse?.text === 'string' && chosen.textResponse.text.trim()) {
      snap.text = chosen.textResponse.text;
    } else if (typeof chosen.textResponse === 'string' && chosen.textResponse.trim()) {
      snap.text = chosen.textResponse;
    }
    for (const tk of ['thinkingState', 'thoughtSteps', 'thoughtBlocks', 'thoughts', 'structuredThought', 'structuredThoughtSteps']) {
      if (chosen[tk]) extractThoughtTexts(chosen[tk], snap.thoughts);
    }
  }

  for (const tk of ['thinkingState', 'thoughtSteps', 'thoughtBlocks']) {
    if (resp[tk]) extractThoughtTexts(resp[tk], snap.thoughts);
  }

  if (!snap.text && Array.isArray(resp.selectedParsedResponse?.constrainedChildren)) {
    const parts = [];
    extractAstText(resp.selectedParsedResponse.constrainedChildren, parts, true);
    const joined = parts.join('').trim();
    if (joined) snap.text = joined;
  }

  if (snap.text) {
    // Strip Google Gemini 4's internal Python calculator scratchpad blocks
    // (` ```python?code_reference...``` ` / ` ```text?code_stdout...``` `) and unwrap
    // REMY grounding rewrites of local file paths (`https://www.google.com/search?q=D:/...`).
    snap.text = snap.text
      .replace(/```[^\n`]*\?(?:code_reference|code_stdout|code_stderr)[^\n]*\n[\s\S]*?```\s*/gi, '')
      .replace(
        /https:\/\/www\.google\.com\/search\?q=((?:[A-Za-z](?:%3A|:)(?:%2F|%5C|[/\\])|(?:%2F|\/)[A-Za-z0-9._-])[^)\s>]+)/g,
        (_m, enc) => {
          try { return decodeURIComponent(enc); } catch { return enc; }
        },
      )
      .trimStart();
    const { cleaned, hadCanned } = stripLeadingCannedBoilerplate(snap.text);
    if (hadCanned) {
      const isFinal = resp.finalResponse === true || TERMINAL_PHASES.has(snap.phase);
      if (cleaned.trim()) snap.text = cleaned.trimStart();
      else if (!isFinal) snap.text = '';
    }
  }

  if (Array.isArray(resp.statusUpdateResponses)) {
    for (const su of resp.statusUpdateResponses) {
      const remy = su?.remyProcessingState;
      if (remy?.remyModelThoughtSummary) extractThoughtTexts(remy.remyModelThoughtSummary, snap.thoughts);
      if (typeof remy?.modelThoughtSummary === 'string') extractThoughtTexts(remy.modelThoughtSummary, snap.thoughts);
    }
  }

  return snap;
}

// ============================================================================
// 4b. Google Scotty Resumable Media Upload (`push.clients6.google.com/upload/`)
// ============================================================================

export function extensionForMime(mimeType) {
  const norm = String(mimeType || '').split(';')[0].trim().toLowerCase();
  return MEDIA_MIME_EXT[norm] || '.bin';
}

export function sniffMediaMime(data, fallback = '', { allowPdf = true } = {}) {
  const buf = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.alloc(0);
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6) {
    const g = buf.subarray(0, 6).toString('ascii');
    if (g === 'GIF87a' || g === 'GIF89a') return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return 'image/x-icon';
  }
  if (buf.length >= 4) {
    const t = buf.subarray(0, 4);
    if ((t[0] === 0x49 && t[1] === 0x49 && t[2] === 0x2a && t[3] === 0x00) ||
        (t[0] === 0x4d && t[1] === 0x4d && t[2] === 0x00 && t[3] === 0x2a)) {
      return 'image/tiff';
    }
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (['heic', 'heix', 'hevc', 'mif1', 'hevx'].includes(brand)) return 'image/heic';
    if (brand === 'msf1') return 'image/heif';
  }
  if (allowPdf && buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (buf.length > 0) {
    const head = buf.subarray(0, Math.min(512, buf.length)).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
    if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
      return 'image/svg+xml';
    }
  }
  let fb = String(fallback || '').split(';')[0].trim().toLowerCase();
  if (fb === 'image/jpg') fb = 'image/jpeg';
  if (fb.startsWith('image/')) return fb;
  if (allowPdf && fb === 'application/pdf') return fb;
  return '';
}

export function inferBg3FileType(mimeType, filename = '') {
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime.startsWith('image/')) return 'FILE_TYPE_IMAGE';
  if (mime === 'application/pdf') return 'FILE_TYPE_PDF';
  if (mime.startsWith('audio/')) return 'FILE_TYPE_AUDIO';
  if (mime.startsWith('video/')) return 'FILE_TYPE_VIDEO';
  if (mime === 'application/json') return 'FILE_TYPE_JSON';
  if (mime.startsWith('text/')) return 'FILE_TYPE_TEXT';
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.heic', '.heif', '.svg', '.ico', '.tiff'].includes(ext)) {
    return 'FILE_TYPE_IMAGE';
  }
  if (ext === '.pdf') return 'FILE_TYPE_PDF';
  return 'FILE_TYPE_UNKNOWN';
}

function resolveSafeUploadTarget(session) {
  const rawUrl = String(session?.wiz?.uploadUrl || DEFAULT_UPLOAD_URL).trim();
  let uploadUrl = DEFAULT_UPLOAD_URL;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' && ALLOWED_UPLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
      uploadUrl = parsed.href;
    }
  } catch { /* use default */ }
  const feed = String(session?.wiz?.uploadFeed || DEFAULT_UPLOAD_FEED).trim() || DEFAULT_UPLOAD_FEED;
  const pctx = String(session?.wiz?.uploadPctx || DEFAULT_UPLOAD_PCTX).trim() || DEFAULT_UPLOAD_PCTX;
  return { uploadUrl, feed, pctx };
}

function scottyAccountCacheKey(session, cookieHeader) {
  const ident = String(session?.wiz?.gaiaId || session?.wiz?.email || cookieHeader || '').trim();
  if (!ident) return '';
  return crypto.createHash('sha256').update(ident, 'utf8').digest('hex').slice(0, 16);
}

export function clearScottyBlobCache() {
  bg3Runtime.scottyBlobCache.clear();
}

export async function uploadScottyBlob({
  data,
  mimeType,
  session,
  signal = null,
  timeoutMs = 60_000,
  useCache = true,
  requestFn = httpsRequest,
}) {
  const buf = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : null;
  if (!buf || buf.length === 0) {
    throw makeCodedError('Cannot upload empty image/media payload.', 'GEMINI_WEB_INVALID_MEDIA');
  }
  if (buf.length > MAX_MEDIA_UPLOAD_BYTES) {
    throw makeCodedError(
      `Image/media size (${buf.length} bytes) exceeds 20 MB upload limit.`,
      'GEMINI_WEB_MEDIA_TOO_LARGE',
    );
  }
  const cookieHeader = formatCookieHeader(session?.cookies || {});
  if (!cookieHeader) {
    throw makeCodedError('Missing session cookies for Scotty media upload.', 'GEMINI_WEB_AUTH_REQUIRED');
  }
  const normMime = sniffMediaMime(buf, mimeType) || 'image/png';
  const acctKey = scottyAccountCacheKey(session, cookieHeader);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const cacheKey = `${acctKey}:${sha256}:${normMime}`;
  const now = Date.now();

  if (useCache && acctKey) {
    const hit = bg3Runtime.scottyBlobCache.get(cacheKey);
    if (hit && now < hit.expiresAt && hit.blobId) {
      return hit.blobId;
    }
    if (hit) bg3Runtime.scottyBlobCache.delete(cacheKey);
  }

  const { uploadUrl, feed, pctx } = resolveSafeUploadTarget(session);
  const locale = session?.wiz?.locale || 'zh-CN';
  const referer = session?.wiz?.agentSupported ? `${ORIGIN}/agent` : `${ORIGIN}/app`;
  const commonExtra = {
    Cookie: cookieHeader,
    'Push-ID': feed,
    'X-Tenant-Id': DEFAULT_UPLOAD_TENANT,
    ...(pctx ? { 'X-Client-Pctx': pctx } : {}),
  };

  const initRes = await requestFn(uploadUrl, {
    method: 'POST',
    timeoutMs: Math.min(30_000, Math.max(8_000, timeoutMs)),
    signal,
    headers: buildBrowserHeaders(uploadUrl, {
      browserProfile: session?.browserProfile,
      fetchMode: 'cors',
      origin: ORIGIN,
      referer,
      locale,
      extra: {
        ...commonExtra,
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Header-Content-Length': String(buf.length),
        'X-Goog-Upload-Header-Content-Type': normMime,
      },
    }),
    body: Buffer.alloc(0),
  });
  mergeSetCookies(session.cookies, initRes.headers?.['set-cookie']);

  if (initRes.status === 401 || initRes.status === 403) {
    throw makeCodedError(
      `Scotty media upload auth expired (HTTP ${initRes.status}).`,
      'GEMINI_WEB_AUTH_REQUIRED',
    );
  }
  if (initRes.status === 429) {
    throw makeCodedError('Scotty media upload rate-limited (HTTP 429).', 'GEMINI_WEB_RATE_LIMITED');
  }
  if (initRes.status !== 200) {
    throw makeCodedError(
      `Scotty media upload init failed (HTTP ${initRes.status}): ${String(initRes.body || '').slice(0, 200)}`,
      'GEMINI_WEB_ERROR',
    );
  }

  const sessionUrl = String(initRes.headers?.['x-goog-upload-url'] || initRes.headers?.location || '').trim();
  if (!sessionUrl.startsWith('https://')) {
    throw makeCodedError('Scotty upload init did not return a valid HTTPS session URL.', 'GEMINI_WEB_ERROR');
  }

  let offset = 0;
  let finalRes = null;
  while (offset < buf.length) {
    const end = Math.min(offset + SCOTTY_CHUNK_BYTES, buf.length);
    const isLast = end >= buf.length;
    const cmd = isLast ? 'upload, finalize' : 'upload';
    const chunk = buf.subarray(offset, end);
    const upRes = await requestFn(sessionUrl, {
      method: 'POST',
      timeoutMs: Math.max(15_000, timeoutMs),
      signal,
      headers: buildBrowserHeaders(sessionUrl, {
        browserProfile: session?.browserProfile,
        fetchMode: 'cors',
        origin: ORIGIN,
        referer,
        locale,
        extra: {
          ...commonExtra,
          'X-Goog-Upload-Command': cmd,
          'X-Goog-Upload-Offset': String(offset),
          'Content-Type': normMime,
        },
      }),
      body: chunk,
    });
    mergeSetCookies(session.cookies, upRes.headers?.['set-cookie']);
    if (upRes.status === 401 || upRes.status === 403) {
      throw makeCodedError(`Scotty chunk upload auth expired (HTTP ${upRes.status}).`, 'GEMINI_WEB_AUTH_REQUIRED');
    }
    if (upRes.status === 429) {
      throw makeCodedError('Scotty chunk upload rate-limited (HTTP 429).', 'GEMINI_WEB_RATE_LIMITED');
    }
    if (upRes.status !== 200) {
      throw makeCodedError(
        `Scotty chunk upload failed at offset ${offset} (HTTP ${upRes.status}): ${String(upRes.body || '').slice(0, 200)}`,
        'GEMINI_WEB_ERROR',
      );
    }
    offset = end;
    finalRes = upRes;
    if (String(upRes.headers?.['x-goog-upload-status'] || '').toLowerCase() === 'final') {
      break;
    }
  }

  let blobId = String(
    finalRes?.headers?.['x-goog-upload-header-blob-id'] ||
      finalRes?.headers?.['x-goog-upload-blob-id'] ||
      finalRes?.headers?.['x-goog-upload-id'] ||
      '',
  ).trim();

  if (!blobId && finalRes?.body?.trim()) {
    const rawBody = finalRes.body.trim();
    try {
      const parsed = JSON.parse(rawBody);
      if (parsed && typeof parsed === 'object') {
        for (const k of ['blobId', 'scottyBlobId', 'blob_ref', 'blobRef', 'id']) {
          if (typeof parsed[k] === 'string' && parsed[k].trim()) {
            blobId = parsed[k].trim();
            break;
          }
        }
      }
    } catch {
      if (!/^<!doctype|^<html/i.test(rawBody)) {
        blobId = rawBody;
      }
    }
  }

  if (!blobId) {
    throw makeCodedError('Scotty media upload completed without returning a blobId.', 'GEMINI_WEB_ERROR');
  }

  if (useCache && acctKey) {
    if (bg3Runtime.scottyBlobCache.size >= SCOTTY_BLOB_MAX_ENTRIES) {
      for (const [k, v] of bg3Runtime.scottyBlobCache.entries()) {
        if (now >= v.expiresAt) bg3Runtime.scottyBlobCache.delete(k);
      }
      while (bg3Runtime.scottyBlobCache.size >= SCOTTY_BLOB_MAX_ENTRIES) {
        const oldest = bg3Runtime.scottyBlobCache.keys().next().value;
        if (!oldest) break;
        bg3Runtime.scottyBlobCache.delete(oldest);
      }
    }
    bg3Runtime.scottyBlobCache.set(cacheKey, { blobId, expiresAt: now + SCOTTY_BLOB_TTL_MS });
  }

  return blobId;
}

export async function uploadMediaAttachments(
  mediaItems,
  session,
  { signal = null, timeoutMs = 60_000, useCache = true, requestFn = httpsRequest } = {},
) {
  if (!Array.isArray(mediaItems) || mediaItems.length === 0) return [];
  const bounded = mediaItems.slice(-MAX_ATTACHMENTS_PER_TURN);
  const out = [];
  for (let i = 0; i < bounded.length; i++) {
    signal?.throwIfAborted?.();
    const item = bounded[i];
    if (!item) continue;
    if (item.blob?.blobId && item.name) {
      out.push(item);
      continue;
    }
    const normMime = sniffMediaMime(item.data, item.mimeType) || 'image/png';
    const fname = String(item.filename || `image_${i + 1}${extensionForMime(normMime)}`);
    const blobId = await uploadScottyBlob({
      data: item.data,
      mimeType: normMime,
      session,
      signal,
      timeoutMs,
      useCache,
      requestFn,
    });
    out.push({
      name: fname,
      blob: {
        fileType: inferBg3FileType(normMime, fname),
        mimeType: normMime,
        blobId,
      },
    });
  }
  return out;
}

// ============================================================================
// 5. Direct BG3 WebChannel Conversation Runner (`runGeminiBg3`)
// ============================================================================

function classifyBg3ServerError(errObj, httpStatus = 0) {
  const msg = String(errObj?.message || errObj || '');
  const code = errObj?.code ?? errObj?.extensions?.code ?? httpStatus;
  if (
    code === 8 ||
    code === 429 ||
    code === 'RESOURCE_EXHAUSTED' ||
    /resource has been exhausted|quota|rate limit|too many requests/i.test(msg)
  ) {
    return makeCodedError(
      `Gemini BG3 quota/rate limit (${code}): ${msg.slice(0, 200)}`,
      'GEMINI_WEB_RATE_LIMITED',
    );
  }
  if (
    code === 16 ||
    code === 401 ||
    code === 403 ||
    code === 'UNAUTHENTICATED' ||
    /unauthenticated|xsrf|login|cookie/i.test(msg)
  ) {
    return makeCodedError(
      `Gemini BG3 authentication expired (${code}): ${msg.slice(0, 200)}`,
      'GEMINI_WEB_AUTH_REQUIRED',
    );
  }
  return makeCodedError(`Gemini BG3 error (${code || 'unknown'}): ${msg.slice(0, 240)}`, 'GEMINI_WEB_ERROR');
}

async function executeSingleBg3Stream({
  prompt,
  attachments = null,
  mode,
  thinking,
  hasTools,
  maxOutputChars,
  timeoutMs,
  firstTextTimeoutMs,
  ephemeral,
  directory,
  lockWaitMs = 300_000,
  staggerMs = DEFAULT_BG3_STAGGER_MS,
  staggerJitterMs = DEFAULT_BG3_STAGGER_JITTER_MS,
  session,
  signal,
  onProgress,
}) {
  const cookieHeader = formatCookieHeader(session.cookies);
  const sapisidAuth = computeSapisidHash(session.cookies);
  if (!sapisidAuth) {
    throw makeCodedError(
      'Missing SAPISID / __Secure-3PAPISID cookie required for WebChannel signing.',
      'GEMINI_WEB_AUTH_REQUIRED',
    );
  }

  const spec = resolveBg3ModelAndFeature({ mode, thinking, hasTools, session });
  const turnId = crypto.randomUUID();
  const { bl, apiKey, serverToken, authuser, paHost, locale, gqlSig } = session.wiz;
  const endpoint = `${paHost || DEFAULT_PA_HOST}/v1/executeGraphqlStream`;
  const authuserQs = authuser && authuser !== '0' ? `&authuser=${encodeURIComponent(authuser)}` : '';

  const extHeaders = buildExtHeaders({
    bl,
    turnId,
    locale,
    modeCategoryNum: spec.modeCategoryNum,
    thinkingLevelNum: spec.thinkingNum,
    modeId: spec.modeId,
  });

  const authLines = [
    `Authorization:${sapisidAuth}`,
    `X-Goog-AuthUser:${authuser || '0'}`,
    `X-Goog-Api-Key:${apiKey || ''}`,
    'X-Client-Protocol:webchannel',
    ...(serverToken ? [`X-Server-Token:${serverToken}`] : []),
  ];
  const initLines = [
    ...authLines,
    'X-WebChannel-Content-Type:application/json',
    ...Object.entries(extHeaders).map(([k, v]) => `${k}:${v}`),
  ];
  const encAuth = encodeURIComponent(authLines.map(l => `${l}\r\n`).join(''));
  const encInit = encodeURIComponent(initLines.map(l => `${l}\r\n`).join(''));

  const reqObj = {
    query: {
      text: prompt,
      isZeroStatePrompt: false,
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
    },
    enableTokenStreaming: true,
    disableQuiz: false,
    clientCapabilities: ['AST', 'MULTI_MODE_PICKER'],
    isAgentChat: spec.isAgentChat,
    clientTurnId: turnId,
    identifiers: {},
    ...(spec.featureEnum ? { userSelectedFeatureMode: spec.featureEnum } : {}),
    ...(spec.modeId ? { requestedModeId: spec.modeId } : {}),
    ...(spec.modeCategoryEnum && spec.modeCategoryEnum !== 'MODE_CATEGORY_UNSPECIFIED'
      ? { requestedModeCategory: spec.modeCategoryEnum }
      : {}),
    ...(spec.thinkingEnum && spec.thinkingEnum !== 'THINKING_LEVEL_UNSPECIFIED'
      ? { requestedThinkingLevel: spec.thinkingEnum }
      : {}),
  };

  const variables = {
    input: { request: reqObj, clientTurnId: turnId },
    turnConnections: [],
    sidebarConnections: [],
    isAgentDirectMessage: false,
  };

  const req0 = JSON.stringify({
    sessionRequest: {
      initialRequest: {
        clientSessionTimeUsec: '0',
        clientMetadata: {
          locale,
          requestSource: 'SOURCE_UNSPECIFIED',
          turnId,
          ...(spec.modeId ? { modeId: spec.modeId } : {}),
        },
        sessionStart: {
          bard: {
            requestTemplate: reqObj,
            interactionMode: 'BARD_INTERACTION_MODE_CLASSIC',
          },
        },
      },
    },
  });
  const req1 = JSON.stringify({
    start: {
      subscriptionId: '1',
      persistedQueryId: gqlSig || DEFAULT_GQL_SIGNATURE,
      operationName: DEFAULT_GQL_OPERATION,
      variablesJson: JSON.stringify(variables),
    },
  });

  const baseRid = Math.floor(10_000 + Math.random() * 79_999);
  const refererPath = spec.isAgentChat ? `${ORIGIN}/agent` : `${ORIGIN}/app`;
  onProgress?.({ stage: 'configuring', text: '', thoughtText: '' });

  // Step 1: WebChannel Handshake (serialized with human-like jittered stagger cooldown
  // across turns & processes so parallel requests never collide in a tight burst).
  const hsUrl = `${endpoint}?VER=8&RID=${baseRid}&CVER=22&X-HTTP-Session-Id=gsessionid&%24httpHeaders=${encInit}&t=1${authuserQs}`;
  const hs = await withUiDispatchLock(
    directory,
    signal,
    async guard => {
      const resp = await httpsRequest(hsUrl, {
        method: 'POST',
        timeoutMs: 25_000,
        signal,
        headers: buildBrowserHeaders(hsUrl, {
          browserProfile: session.browserProfile,
          fetchMode: 'cors',
          origin: ORIGIN,
          referer: refererPath,
          locale,
          extra: {
            Cookie: cookieHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
        }),
        body: 'count=0',
      });
      guard.markDispatched(computeJitteredStaggerMs(staggerMs, staggerJitterMs));
      return resp;
    },
    {
      waitMs: lockWaitMs,
      staggerMs,
    },
  );
  mergeSetCookies(session.cookies, hs.headers['set-cookie']);

  if (hs.status === 401 || hs.status === 403) {
    throw classifyBg3ServerError({ message: hs.body.slice(0, 200) }, hs.status);
  }
  if (hs.status === 429) {
    throw classifyBg3ServerError({ message: 'HTTP 429 Too Many Requests' }, 429);
  }

  const gsid = String(hs.headers['x-http-session-id'] || '').trim();
  const sidMatch = hs.body.match(/"c","([^"]+)"/);
  const sid = sidMatch?.[1] || '';
  if (!gsid || !sid) {
    throw makeCodedError(
      `BG3 WebChannel handshake failed (HTTP ${hs.status}): ${hs.body.slice(0, 200)}`,
      hs.status === 401 || hs.status === 403 ? 'GEMINI_WEB_AUTH_REQUIRED' : 'GEMINI_WEB_ERROR',
    );
  }

  const gsidQ = encodeURIComponent(gsid);
  const sidQ = encodeURIComponent(sid);
  const startedAt = Date.now();
  const hardDeadline = startedAt + timeoutMs;

  let lastAid = 0;
  let sawTerminal = false;
  let sawActivity = false;
  let latestText = '';
  const allThoughts = [];
  let conversationId = '';
  let modelAttribution = '';
  let lastPhase = 'waiting for answer';
  let streamError = null;
  let sentForward = false;

  const streamAbort = new AbortController();
  const onParentAbort = () => streamAbort.abort(signal.reason ?? new Error('Aborted.'));
  signal?.addEventListener('abort', onParentAbort, { once: true });

  // First-output stall watchdog (extends automatically while thoughts are streaming!)
  let stallTimer = null;
  if (firstTextTimeoutMs > 0) {
    const checkStall = () => {
      if (sawTerminal || signal?.aborted) return;
      if (latestText.length > 0) return;
      const elapsed = Date.now() - startedAt;
      const budget = allThoughts.length > 0 ? Math.round(firstTextTimeoutMs * 1.8) : firstTextTimeoutMs;
      if (elapsed >= budget) {
        streamError = makeCodedError(
          `Gemini produced no text within ${Math.round(budget / 1000)}s (stage: ${lastPhase || 'generating'}).`,
          'GEMINI_WEB_STALLED',
          { stage: lastPhase || 'generating' },
        );
        streamAbort.abort(streamError);
        return;
      }
      stallTimer = setTimeout(checkStall, Math.min(2_000, budget - elapsed + 50));
    };
    stallTimer = setTimeout(checkStall, firstTextTimeoutMs);
  }

  const consumeFrames = frames => {
    for (const frame of frames) {
      if (!Array.isArray(frame)) continue;
      for (const entry of frame) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        if (Number.isInteger(entry[0]) && entry[0] > lastAid) {
          lastAid = entry[0];
        }
        const payload = entry[1];
        if (!Array.isArray(payload)) continue;
        for (const msg of payload) {
          if (!msg || typeof msg !== 'object') continue;
          if ('complete' in msg) sawTerminal = true;
          if (msg.sessionResponse?.disconnectConfirmed || msg.sessionResponse?.reconnect) {
            sawTerminal = true;
          }
          if (typeof msg.event?.payloadJson === 'string') {
            let parsedEv;
            try { parsedEv = JSON.parse(msg.event.payloadJson); } catch { continue; }
            const snap = extractBg3EventSnapshot(parsedEv);
            if (snap.conversationId) conversationId = snap.conversationId;
            if (snap.modelAttributionName) modelAttribution = snap.modelAttributionName;
            if (snap.phase) lastPhase = snap.phase;
            for (const th of snap.thoughts) {
              if (!allThoughts.includes(th)) {
                allThoughts.push(th);
                sawActivity = true;
              }
            }
            if (snap.text) {
              latestText = snap.text;
              sawActivity = true;
            }
            if (snap.errors.length > 0 && !latestText) {
              streamError = classifyBg3ServerError(snap.errors[0]);
              sawTerminal = true;
            }
            if (TERMINAL_PHASES.has(snap.phase)) {
              sawTerminal = true;
            }
            onProgress?.({
              stage: sawTerminal ? 'settling' : 'generating',
              text: latestText,
              thoughtText: allThoughts.join('\n\n'),
              modelAttribution,
              conversationId,
            });
            if (sawTerminal) {
              // Close the hanging backchannel GET immediately once COMPLETED arrives!
              streamAbort.abort(new Error('BG3_COMPLETED'));
            }
          }
        }
      }
    }
  };

  try {
    for (let attempt = 0; attempt < MAX_WEBCHANNEL_RECONNECTS; attempt++) {
      if (sawTerminal || streamError || signal?.aborted) break;
      const remMs = hardDeadline - Date.now();
      if (remMs <= 1000) {
        throw makeCodedError(`Gemini timed out while ${lastPhase}.`, 'GEMINI_WEB_TIMEOUT', { stage: lastPhase });
      }

      const backUrl =
        `${endpoint}?gsessionid=${gsidQ}&VER=8&RID=rpc&SID=${sidQ}` +
        `&AID=${lastAid}&CI=0&TYPE=xmlhttp&%24httpHeaders=${encAuth}&t=${attempt + 1}${authuserQs}`;

      const decoder = new TextDecoder('utf-8');
      let frameBuf = '';

      const backPromise = httpsRequest(backUrl, {
        method: 'GET',
        timeoutMs: Math.min(remMs, 120_000),
        signal: streamAbort.signal,
        headers: buildBrowserHeaders(backUrl, {
          browserProfile: session.browserProfile,
          fetchMode: 'cors',
          origin: ORIGIN,
          referer: refererPath,
          locale,
          extra: { Cookie: cookieHeader },
        }),
        onData: chunk => {
          frameBuf += decoder.decode(chunk, { stream: true });
          const { frames, rest } = parseWebChannelFrames(frameBuf);
          frameBuf = rest;
          if (frames.length > 0) consumeFrames(frames);
        },
      });

      if (!sentForward) {
        // Brief 120ms lead so backchannel GET registers on WebChannel router before uplink POST
        await new Promise(r => setTimeout(r, 120));
        onProgress?.({ stage: 'waiting for answer', text: '', thoughtText: '' });
        const fwdUrl =
          `${endpoint}?gsessionid=${gsidQ}&VER=8&SID=${sidQ}` +
          `&RID=${baseRid + 1}&AID=${lastAid}&%24httpHeaders=${encAuth}&t=1${authuserQs}`;
        const fwdBody =
          `count=2&ofs=0&req0___data__=${encodeURIComponent(req0)}&req1___data__=${encodeURIComponent(req1)}`;
        const fwd = await httpsRequest(fwdUrl, {
          method: 'POST',
          timeoutMs: 25_000,
          signal,
          headers: buildBrowserHeaders(fwdUrl, {
            browserProfile: session.browserProfile,
            fetchMode: 'cors',
            origin: ORIGIN,
            referer: refererPath,
            locale,
            extra: {
              Cookie: cookieHeader,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
          }),
          body: fwdBody,
        });
        if (fwd.status !== 200) {
          streamAbort.abort(new Error('forward failed'));
          throw classifyBg3ServerError({ message: fwd.body.slice(0, 240) }, fwd.status);
        }
        sentForward = true;
      }

      try {
        await backPromise;
        // Flush any trailing decoded bytes on clean EOF before reconnecting with updated AID
        frameBuf += decoder.decode();
        if (frameBuf.trim()) {
          const { frames } = parseWebChannelFrames(frameBuf + '\n');
          if (frames.length > 0) consumeFrames(frames);
        }
      } catch (err) {
        if (sawTerminal) break;
        if (streamError) throw streamError;
        if (signal?.aborted) throw signal.reason ?? err;
        // Reconnect hanging GET with latest `AID` unless deadline passed
      }
    }

    if (streamError) throw streamError;
    signal?.throwIfAborted?.();

    if (!latestText.trim()) {
      if (lastPhase === 'ROUTED' || !sawActivity) {
        throw makeCodedError(
          `Gemini BG3 stream ended without text (phase: ${lastPhase || 'unknown'}).`,
          'GEMINI_WEB_STALLED',
          { stage: lastPhase || 'generating' },
        );
      }
      throw makeCodedError('No Gemini response text received.', 'GEMINI_WEB_ERROR', { stage: lastPhase });
    }

    let finalText = latestText.trim();
    if (rawCodeBlockNeeded(false)) {
      // handled below if rawCode is passed
    }
    if (maxOutputChars > 0 && finalText.length > maxOutputChars + 1) {
      finalText = finalText.slice(0, maxOutputChars + 1);
    }
    return finalText;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    signal?.removeEventListener('abort', onParentAbort);
    // Cleanly terminate WebChannel session & silently delete ephemeral conversation (`GzXR5e`)
    // in the background so the caller gets its answer with 0ms teardown latency!
    const termUrl = `${endpoint}?gsessionid=${gsidQ}&VER=8&SID=${sidQ}&RID=terminate&%24httpHeaders=${encAuth}&t=1${authuserQs}`;
    void httpsRequest(
      termUrl,
      {
        method: 'POST',
        timeoutMs: 4_000,
        headers: buildBrowserHeaders(termUrl, {
          browserProfile: session.browserProfile,
          fetchMode: 'cors',
          origin: ORIGIN,
          referer: refererPath,
          locale,
          extra: { Cookie: cookieHeader },
        }),
        body: '',
      },
    ).catch(() => {});

    if (ephemeral && conversationId) {
      scheduleConversationDelete(conversationId, session);
    }
  }
}

function rawCodeBlockNeeded(flag) {
  return Boolean(flag);
}

function extractSingleCodeBlock(markdown) {
  const matches = [...String(markdown || '').matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
  if (matches.length > 1) throw new Error('Expected one code block.');
  return matches.length === 1 ? matches[0][1].trim() : String(markdown || '').trim();
}

/**
 * Primary zero-browser BG3 entry point (drop-in compatible with `runGemini`).
 * Auto-renews cookies via headless Edge CDP once if session cookies rotated/expired.
 */
export async function runGeminiBg3(options) {
  const {
    prompt,
    mediaItems = null,
    attachments: prebuiltAttachments = null,
    timeoutMs = 300_000,
    maxOutputChars = 2_000_000,
    signal,
    rawCode = false,
    mode = 'hydrogen',
    thinking = null,
    hasTools = false,
    firstTextTimeoutMs = 75_000,
    profile,
    ephemeral = process.env.GEMINI_EDGE_KEEP_HISTORY !== '1',
    onProgress = null,
    maxConcurrency = DEFAULT_BG3_MAX_CONCURRENCY,
    staggerMs = DEFAULT_BG3_STAGGER_MS,
    staggerJitterMs = DEFAULT_BG3_STAGGER_JITTER_MS,
    lockWaitMs = 300_000,
  } = options;

  const directory = edgeProfileDir(profile);
  let slot = null;
  try {
    slot = await acquireTurnSlot(directory, signal, {
      maxConcurrency,
      waitMs: lockWaitMs,
      ttlMs: Math.max(timeoutMs + 120_000, 10 * 60_000),
    });
    let session = await ensureBg3Session(directory, signal);
    slot.touch();

    try {
      const attachments =
        Array.isArray(prebuiltAttachments) && prebuiltAttachments.length > 0
          ? prebuiltAttachments
          : await uploadMediaAttachments(mediaItems, session, { signal, timeoutMs: Math.min(60_000, timeoutMs) });
      slot.touch();
      const text = await executeSingleBg3Stream({
        prompt,
        attachments,
        mode,
        thinking,
        hasTools,
        maxOutputChars,
        timeoutMs,
        firstTextTimeoutMs,
        ephemeral,
        directory,
        lockWaitMs,
        staggerMs,
        staggerJitterMs,
        session,
        signal,
        onProgress,
      });
      writeSessionDisk(directory, session);
      return rawCode ? extractSingleCodeBlock(text) : text;
    } catch (error) {
      // On auth/XSRF expiry, refresh cookies once via headless Edge CDP and retry!
      if (!signal?.aborted && error?.code === 'GEMINI_WEB_AUTH_REQUIRED') {
        clearScottyBlobCache();
        session = await ensureBg3Session(directory, signal, { forceRefresh: true, forceCdpHarvest: true });
        slot.touch();
        const attachments =
          Array.isArray(prebuiltAttachments) && prebuiltAttachments.length > 0
            ? prebuiltAttachments
            : await uploadMediaAttachments(mediaItems, session, {
                signal,
                timeoutMs: Math.min(60_000, timeoutMs),
                useCache: false,
              });
        slot.touch();
        const text = await executeSingleBg3Stream({
          prompt,
          attachments,
          mode,
          thinking,
          hasTools,
          maxOutputChars,
          timeoutMs,
          firstTextTimeoutMs,
          ephemeral,
          directory,
          lockWaitMs,
          staggerMs,
          staggerJitterMs,
          session,
          signal,
          onProgress,
        });
        writeSessionDisk(directory, session);
        return rawCode ? extractSingleCodeBlock(text) : text;
      }
      throw error;
    }
  } finally {
    slot?.release();
  }
}
