// Shared Gemini Web (Edge) driver used by both the MCP bridge and the LLM
// provider. Supports:
// - One shared signed-in Edge profile (`~/.dsh/cache/gemini-edge-profile`)
// - Warm headless Edge reused across turns & auto-reaped after idle TTL
// - Two-phase multi-tab concurrency (modeled on gemlatch's `cdp_lease`):
//   Phase 1 (`withUiDispatchLock`, ~2–3s + 1.2s stagger) serializes tab setup
//   & Send dispatch; Phase 2 streams answers concurrently across up to 4 tabs
// - Settled-coordinate trusted CDP mouse/keyboard dispatch (`Escape` / `Enter`)
// - Fast Auth-wall / CAPTCHA / Rate-limit blocker classification
// - Optional external `<profileDir>/selectors.json` selector overrides
import {
  DEFAULT_SELECTORS,
  probePageState,
  locateUiTarget,
  prepareChatTurn,
  pasteChatDraft,
  inspectOrTriggerSend,
  awaitChatAnswer,
} from './gemini-turn.mjs';
import {
  BROWSER_STATE_FILE,
  BROWSER_FLAGS_VERSION,
  REAPER_STATE_FILE,
  edgeProfileDir,
  loginCommandHint,
  startEdge,
} from './start-gemini-edge.mjs';
import {
  acquireTurnSlot,
  withBrowserInitLock,
  withUiDispatchLock,
  withProfileLock,
  listActiveLeasedTargets,
  hasActiveTurns,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_STAGGER_MS,
} from './gemini-lock.mjs';
import {
  runGeminiBg3,
  ensureBg3Session,
  deleteConversationQuietly,
} from './gemini-bg3.mjs';
export { runGeminiBg3, ensureBg3Session, deleteConversationQuietly };
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const DEFAULT_IDLE_MS = 180_000;
const REAPER_SCRIPT = fileURLToPath(new URL('./gemini-reaper.mjs', import.meta.url));
const CORE_SELECTORS_FILE = fileURLToPath(new URL('./selectors.json', import.meta.url));

const TRANSIENT_PAGE_RE = /encountering an error|遇到(了)?错误|出错了|try again|再试一次|trouble (connecting|responding)/i;
export const isTransientPageText = text =>
  typeof text === 'string' && text.length <= 300 && TRANSIENT_PAGE_RE.test(text);

const NON_TRANSIENT_CODES = new Set([
  'GEMINI_WEB_AUTH_REQUIRED',
  'GEMINI_WEB_CAPTCHA_BLOCKED',
  'GEMINI_WEB_RATE_LIMITED',
]);

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Load DOM selectors merged from `DEFAULT_SELECTORS`, optional
 * `scripts/selectors.json`, and optional `<profileDir>/selectors.json`.
 */
export function loadSelectors(profileDir) {
  const merged = { ...DEFAULT_SELECTORS };
  const applyOverride = file => {
    const raw = readJson(file);
    if (!raw) return;
    for (const [key, value] of Object.entries(raw)) {
      if (Array.isArray(value) && value.every(v => typeof v === 'string' && v.trim())) {
        merged[key] = value;
      }
    }
  };
  applyOverride(CORE_SELECTORS_FILE);
  if (profileDir) applyOverride(path.join(profileDir, 'selectors.json'));
  return merged;
}

export function readActivePort(directory) {
  try {
    const [port, pathname] = fs.readFileSync(path.join(directory, 'DevToolsActivePort'), 'utf8').trim().split('\n');
    const number = Number(port);
    if (!Number.isInteger(number) || number <= 0 || number > 65535 || !pathname || !pathname.startsWith('/devtools/browser/')) return null;
    return new URL(`ws://127.0.0.1:${number}${pathname}`);
  } catch {
    return null;
  }
}

export async function isEndpointAlive(endpoint) {
  if (!endpoint) return false;
  try {
    const res = await fetch(new URL('/json/version', endpoint), {
      redirect: 'error',
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export class CdpPage {
  constructor(webSocketDebuggerUrl) {
    this.socket = new WebSocket(webSocketDebuggerUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.bindings = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener('close', () => reject(new Error('Edge closed.')), { once: true });
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', () => reject(new Error('Could not connect to the Edge CDP WebSocket.')), { once: true });
    });
    this.socket.addEventListener('message', event => this.handleMessage(event.data));
    this.socket.addEventListener('close', () => {
      for (const { reject, timer } of this.pending.values()) {
        if (timer) clearTimeout(timer);
        reject(new Error('Edge CDP connection closed.'));
      }
      this.pending.clear();
    });
  }

  onBinding(name, handler) {
    this.bindings.set(name, handler);
  }

  handleMessage(raw) {
    let message;
    try { message = JSON.parse(String(raw)); } catch { return; }
    if (message.method === 'Runtime.bindingCalled' && message.params?.name) {
      const fn = this.bindings.get(message.params.name);
      if (fn) {
        try { fn(message.params.payload); } catch { /* callback errors must not break CDP */ }
      }
      return;
    }
    if (!message.id) return;
    const request = this.pending.get(message.id);
    if (!request) return;
    this.pending.delete(message.id);
    if (request.timer) clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message || 'Edge CDP command failed.'));
    else request.resolve(message.result);
  }

  async command(method, params = {}, { timeoutMs = 0 } = {}) {
    await this.ready;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Edge CDP command ${method} timed out.`));
        }, timeoutMs);
      }
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.command('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result?.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || 'Gemini page evaluation failed.';
      throw new Error(detail);
    }
    return result?.result?.value;
  }

  async bringToFront() {
    await this.command('Page.bringToFront', {}, { timeoutMs: 1500 }).catch(() => {});
  }

  async mouseClick(x, y) {
    await this.command(
      'Input.dispatchMouseEvent',
      { type: 'mouseMoved', x, y, button: 'none', buttons: 0 },
      { timeoutMs: 1500 },
    );
    await this.command(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 },
      { timeoutMs: 1500 },
    );
    await this.command(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 },
      { timeoutMs: 1500 },
    );
  }

  async pressKey(key, code, vk) {
    await this.command(
      'Input.dispatchKeyEvent',
      { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
      { timeoutMs: 1500 },
    );
    await this.command(
      'Input.dispatchKeyEvent',
      { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk },
      { timeoutMs: 1500 },
    );
  }

  async pressEscape() {
    await this.pressKey('Escape', 'Escape', 27).catch(() => {});
  }

  async pressEnter() {
    await this.pressKey('Enter', 'Enter', 13);
  }

  /**
   * Poll `locateUiTarget(spec, selectors)` until the element's center settles
   * within `<= 2px` across 80ms (prevents clicking mid-animation on Angular
   * Material menu overlays, ported from gemlatch `wait_settled_model_option_point`).
   */
  async waitSettledTarget(spec, selectors, timeoutMs = 2000, signal = null) {
    const until = Date.now() + timeoutMs;
    let prev = null;
    while (Date.now() < until) {
      signal?.throwIfAborted?.();
      const cur = await this.evaluate(
        `(${locateUiTarget})(${JSON.stringify(spec)},${JSON.stringify(selectors)})`,
      );
      if (cur?.found && Number.isFinite(cur.x) && Number.isFinite(cur.y)) {
        if (prev && Math.abs(cur.x - prev.x) <= 2 && Math.abs(cur.y - prev.y) <= 2) {
          return cur;
        }
        prev = cur;
        await sleep(75);
      } else {
        prev = null;
        await sleep(95);
      }
    }
    return null;
  }

  close() {
    try { this.socket.close(); } catch { /* already closed */ }
  }
}

export async function launch(signal, { profile } = {}) {
  const deadline = Date.now() + 20000;
  const child = startEdge({ managed: true, profile });
  const exit = once(child, 'exit').catch(() => {});
  let browser;
  const stop = async () => {
    if (browser) {
      await Promise.race([browser.command('Browser.close').catch(() => {}), sleep(500)]);
      browser.close();
    }
    await Promise.race([exit, sleep(1200)]);
    if (child.exitCode === null && child.pid) {
      try { child.kill(); } catch { /* ignore */ }
    }
  };
  try {
    const url = await waitForActivePort(child, signal, deadline);
    browser = new CdpPage(url.href);
    const cancel = () => browser.close();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      signal?.throwIfAborted?.();
      await browser.ready;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    return { endpoint: new URL('http://' + url.host), stop, wsUrl: url.href, child };
  } catch (error) {
    await stop();
    throw error;
  }
}

function waitForActivePort(child, signal, deadline) {
  return new Promise((resolve, reject) => {
    let spawnError = null;
    let poll;
    const finish = (fn, value) => {
      clearInterval(poll);
      signal?.removeEventListener('abort', abort);
      fn(value);
    };
    const abort = () => finish(reject, signal?.reason ?? new Error('Aborted.'));
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', error => { spawnError = error; finish(reject, error); });
    if (signal?.aborted) return abort();
    poll = setInterval(() => {
      const endpoint = readActivePort(child.profileDir);
      if (endpoint) return finish(resolve, endpoint);
      if (Date.now() > deadline) {
        return finish(
          reject,
          new Error(
            spawnError
              ? spawnError.message
              : 'Edge did not open a debugging endpoint. Close the dedicated Edge profile before running a task.',
          ),
        );
      }
    }, 80);
  });
}

export async function openChat(endpoint, signal) {
  const response = await fetch(new URL('/json/new?about:blank', endpoint), {
    method: 'PUT',
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw new Error('Could not open the isolated Edge tab.');
  const target = await response.json();
  const ws = new URL(target.webSocketDebuggerUrl);
  if (ws.protocol !== 'ws:' || ws.host !== endpoint.host || ws.pathname !== '/devtools/page/' + target.id) {
    throw new Error('Unexpected Edge target.');
  }
  return target;
}

export async function closeTab(endpoint, targetId) {
  if (!endpoint || !targetId) return;
  try {
    await fetch(new URL('/json/close/' + targetId, endpoint), {
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    });
  } catch { /* best effort */ }
}

function ensureReaper(directory) {
  const reaperFile = path.join(directory, REAPER_STATE_FILE);
  const existing = readJson(reaperFile);
  if (existing && isAlive(existing.pid)) return;
  try {
    const child = spawn(process.execPath, [REAPER_SCRIPT, directory], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch { /* non-fatal: browser still works */ }
}

/**
 * Shut down any warm headless Edge browser on `directory`.
 * Caller MUST ensure no active sibling turns are running (or hold `withProfileLock`).
 */
export async function stopWarmEdgeLocked(directory) {
  const browserFile = path.join(directory, BROWSER_STATE_FILE);
  const state = readJson(browserFile);
  const activeUrl = readActivePort(directory);
  const wsUrl = state?.wsUrl || activeUrl?.href || null;

  if (wsUrl) {
    let browser;
    try {
      browser = new CdpPage(wsUrl);
      await Promise.race([
        browser.ready,
        sleep(900).then(() => { throw new Error('connect timeout'); }),
      ]);
      await Promise.race([browser.command('Browser.close', {}, { timeoutMs: 800 }).catch(() => {}), sleep(800)]);
      browser.close();
      await sleep(350);
    } catch {
      browser?.close();
    }
  }
  if (state?.browserPid && isAlive(state.browserPid)) {
    try { process.kill(state.browserPid); } catch { /* ignore */ }
  }
  if (state?.launcherPid && isAlive(state.launcherPid)) {
    try { process.kill(state.launcherPid); } catch { /* ignore */ }
  }
  try { fs.rmSync(browserFile, { force: true }); } catch { /* best effort */ }
  try { fs.rmSync(path.join(directory, 'DevToolsActivePort'), { force: true }); } catch { /* best effort */ }
}

export async function stopWarmEdge({ profile, waitMs = 20_000 } = {}) {
  const directory = edgeProfileDir(profile);
  if (!fs.existsSync(directory)) return;
  await withProfileLock(directory, undefined, () => stopWarmEdgeLocked(directory), {
    waitMs,
    drainLeases: true,
  });
}

/**
 * Ensure one `about:blank` anchor tab stays open while preserving ALL live
 * sibling tabs leased in `<directory>/.gemini-edge-leases/`, reaping only true
 * orphan tabs left behind by crashed turns.
 */
async function ensureAnchorAndReapOrphanTabs(endpoint, directory, signal) {
  const res = await fetch(new URL('/json/list', endpoint), {
    redirect: 'error',
    signal: signal ?? AbortSignal.timeout(1500),
  });
  if (!res.ok) throw new Error('Could not query warm Edge targets.');
  const targets = await res.json();
  const pages = Array.isArray(targets) ? targets.filter(t => t && t.type === 'page') : [];
  const activeLeased = listActiveLeasedTargets(directory);

  let anchor = pages.find(t => t.url === 'about:blank' && !activeLeased.has(t.id));
  if (!anchor) {
    anchor = await openChat(endpoint, signal);
  }
  for (const t of pages) {
    if (t.id !== anchor.id && !activeLeased.has(t.id)) {
      await closeTab(endpoint, t.id);
    }
  }
}

async function acquireWarmEdge(signal, { directory, idleMs = DEFAULT_IDLE_MS, slotToken = null }) {
  const browserFile = path.join(directory, BROWSER_STATE_FILE);
  const existing = readJson(browserFile);
  const activeUrl = readActivePort(directory);
  const candidateWs = existing?.wsUrl || activeUrl?.href || null;
  const siblingActive = hasActiveTurns(directory, { excludeToken: slotToken });

  const writeState = patch => {
    const prev = readJson(browserFile) ?? {};
    const next = {
      ...prev,
      ...patch,
      flagsVersion: prev.flagsVersion ?? BROWSER_FLAGS_VERSION,
      lastUsedAt: Date.now(),
      idleMs,
    };
    try { fs.writeFileSync(browserFile, JSON.stringify(next), 'utf8'); } catch { /* best effort */ }
  };

  if (candidateWs) {
    const needsFlagsUpgrade = existing?.flagsVersion !== BROWSER_FLAGS_VERSION && !siblingActive;
    if (!needsFlagsUpgrade) {
      try {
        const parsed = new URL(candidateWs);
        const endpoint = new URL('http://' + parsed.host);
        if (await isEndpointAlive(endpoint.href)) {
          await ensureAnchorAndReapOrphanTabs(endpoint, directory, signal);
          writeState({ wsUrl: parsed.href, endpoint: endpoint.href });
          ensureReaper(directory);
          return {
            endpoint,
            warm: true,
            touch: () => { writeState({}); ensureReaper(directory); },
            evictIfDeadOrAlone: async () => {
              const alive = await isEndpointAlive(endpoint.href);
              if (!alive || !hasActiveTurns(directory, { excludeToken: slotToken })) {
                await stopWarmEdgeLocked(directory);
              }
            },
          };
        }
      } catch { /* fall through to clean relaunch */ }
    }
  }

  await stopWarmEdgeLocked(directory);
  const deadline = Date.now() + 20_000;
  const child = startEdge({ managed: true, profile: directory });
  let browser;
  try {
    const url = await waitForActivePort(child, signal, deadline);
    const endpoint = new URL('http://' + url.host);
    browser = new CdpPage(url.href);
    await Promise.race([
      browser.ready,
      sleep(3000).then(() => { throw new Error('Timed out opening Edge CDP browser socket.'); }),
    ]);
    let browserPid = null;
    try {
      const sys = await browser.command('SystemInfo.getProcessInfo', {}, { timeoutMs: 1000 });
      const proc = Array.isArray(sys?.processInfo) ? sys.processInfo.find(p => p?.type === 'browser') : null;
      if (Number.isInteger(proc?.id)) browserPid = proc.id;
    } catch { /* optional CDP domain */ }
    browser.close();
    browser = null;

    // Keep one lightweight about:blank anchor tab alive so closing chat tabs at
    // the end of each turn never causes headless Edge to exit.
    await openChat(endpoint, signal);
    writeState({
      wsUrl: url.href,
      endpoint: endpoint.href,
      browserPid,
      launcherPid: child.pid ?? null,
      flagsVersion: BROWSER_FLAGS_VERSION,
      startedAt: Date.now(),
    });
    ensureReaper(directory);
    return {
      endpoint,
      warm: false,
      touch: () => { writeState({}); ensureReaper(directory); },
      evictIfDeadOrAlone: async () => {
        const alive = await isEndpointAlive(endpoint.href);
        if (!alive || !hasActiveTurns(directory, { excludeToken: slotToken })) {
          await stopWarmEdgeLocked(directory);
        }
      },
    };
  } catch (error) {
    browser?.close();
    await stopWarmEdgeLocked(directory);
    if (child.exitCode === null && child.pid) {
      try { child.kill(); } catch { /* ignore */ }
    }
    throw error;
  }
}

function makeCodedError(message, code, stage) {
  const err = new Error(message);
  if (code) err.code = code;
  if (stage) err.stage = stage;
  return err;
}

/**
 * Best-effort settled-coordinate trusted CDP UI configuration (ported from
 * gemlatch `gemini_dom.rs`): uses real `Input.dispatchMouseEvent` after menu
 * animation settles (`<= 2px` delta) and closes Material overlays with `Escape`.
 * Followed immediately by `prepareChatTurn` to verify state & clear composer.
 */
async function configureTurnViaTrustedCdp(page, mode, thinking, selectors, signal) {
  let state = await page.evaluate(`(${probePageState})(${JSON.stringify(selectors)})`);
  if (state?.blocker) {
    throw makeCodedError(state.blocker.message, state.blocker.code, 'configuring');
  }
  if (state?.menuOpen) {
    await page.pressEscape();
    await sleep(100);
    state = await page.evaluate(`(${probePageState})(${JSON.stringify(selectors)})`);
  }

  let modeConfirmed = state?.selectedMode === mode;
  let thinkingConfirmed = !thinking || mode === 'auto' || state?.selectedThinking === thinking;

  // 1. Mode selection via settled coordinate click
  if (!modeConfirmed) {
    const btnPt = await page.waitSettledTarget({ kind: 'modeButton' }, selectors, 1800, signal);
    if (btnPt) {
      await page.mouseClick(btnPt.x, btnPt.y);
      const radioPt = await page.waitSettledTarget({ kind: 'modeRadio', mode }, selectors, 2000, signal);
      if (radioPt) {
        if (!radioPt.alreadyChecked) {
          await page.mouseClick(radioPt.x, radioPt.y);
          for (let i = 0; i < 20; i++) {
            await sleep(80);
            state = await page.evaluate(`(${probePageState})(${JSON.stringify(selectors)})`);
            if (state?.selectedMode === mode) {
              modeConfirmed = true;
              break;
            }
          }
        } else {
          modeConfirmed = true;
        }
      }
      state = await page.evaluate(`(${probePageState})(${JSON.stringify(selectors)})`);
      if (state?.menuOpen && thinkingConfirmed) {
        await page.pressEscape();
        await sleep(100);
      }
    }
  }

  // 2. Thinking level selection via settled coordinate click + Escape overlay close.
  // Check whether the thinking radio is ALREADY expanded before clicking the
  // collapsible "思考等级" / "Thinking level" header so we never collapse it!
  if (!thinkingConfirmed) {
    state = await page.evaluate(`(${probePageState})(${JSON.stringify(selectors)})`);
    if (!state?.menuOpen) {
      const btnPt = await page.waitSettledTarget({ kind: 'modeButton' }, selectors, 1600, signal);
      if (btnPt) await page.mouseClick(btnPt.x, btnPt.y);
    }
    let thinkPt = await page.waitSettledTarget({ kind: 'thinkingRadio', thinking }, selectors, 500, signal);
    if (!thinkPt) {
      const headerPt = await page.waitSettledTarget({ kind: 'thinkingHeader' }, selectors, 800, signal);
      if (headerPt) {
        await page.mouseClick(headerPt.x, headerPt.y);
        await sleep(220);
      }
      thinkPt = await page.waitSettledTarget({ kind: 'thinkingRadio', thinking }, selectors, 1600, signal);
    }
    if (thinkPt) {
      if (!thinkPt.alreadyChecked) {
        await page.mouseClick(thinkPt.x, thinkPt.y);
        await sleep(160);
      }
      thinkingConfirmed = true;
    }
    await page.pressEscape();
    await sleep(100);
  }

  // 3. Temporary chat toggle via settled coordinate click
  state = await page.evaluate(`(${probePageState})(${JSON.stringify(selectors)})`);
  if (!state?.tempOn) {
    const tempPt = await page.waitSettledTarget({ kind: 'tempToggle' }, selectors, 1600, signal);
    if (tempPt && !tempPt.tempOn) {
      await page.mouseClick(tempPt.x, tempPt.y);
      for (let i = 0; i < 25; i++) {
        await sleep(80);
        state = await page.evaluate(`(${probePageState})(${JSON.stringify(selectors)})`);
        if (state?.tempOn) break;
      }
    }
  }

  return { menuConfigDone: modeConfirmed && thinkingConfirmed };
}

/**
 * Dispatch the drafted message using ONE clean trusted CDP mouse click on the
 * settled Send button. Waits up to 3.5s for BotGuard async token attestation to
 * complete (`dispatched` or `draftEmpty` or `!sendReady`) so we NEVER double-fire
 * overlapping requests on high-RTT proxies; falls back to `Enter` ONLY if the
 * draft is still untouched and Send is still idle after 3.5s.
 */
async function dispatchChatDraft(page, expectedSpec, selectors, deadline, signal) {
  const initial = await page.evaluate(
    `(${inspectOrTriggerSend})(${JSON.stringify(expectedSpec)},false,false,${JSON.stringify(selectors)})`,
  );
  if (!initial?.ok) {
    throw new Error(initial?.error || 'Gemini composer rejected the prompt draft. Nothing sent.');
  }
  if (initial.dispatched) return;

  const sendWaitUntil = Math.min(deadline - 2000, Date.now() + 15_000);

  // Primary dispatch: ONE settled coordinate trusted CDP mouse click on Send button
  const sendPt = await page.waitSettledTarget({ kind: 'sendButton' }, selectors, 2500, signal);
  if (sendPt) {
    const preClick = await page.evaluate(
      `(${inspectOrTriggerSend})(${JSON.stringify(expectedSpec)},false,false,${JSON.stringify(selectors)})`,
    );
    if (!preClick?.ok) throw new Error(preClick?.error || 'Gemini draft changed. Send cancelled.');
    if (preClick.dispatched) return;
    await page.mouseClick(sendPt.x, sendPt.y);

    // Give BotGuard (`bg3`) up to 3.5s to complete async token generation before
    // considering any fallback — never double-submit while BotGuard is working!
    let lastCheck = null;
    for (let i = 0; i < 35; i++) {
      signal.throwIfAborted();
      await sleep(100);
      lastCheck = await page.evaluate(
        `(${inspectOrTriggerSend})(null,false,false,${JSON.stringify(selectors)})`,
      );
      if (lastCheck?.dispatched) return;
    }
    // If the draft already cleared or Send button disabled/vanished, submission is in flight; keep waiting.
    if (lastCheck?.draftEmpty || lastCheck?.sendReady === false) {
      while (Date.now() < sendWaitUntil) {
        signal.throwIfAborted();
        await sleep(100);
        const check = await page.evaluate(
          `(${inspectOrTriggerSend})(null,false,false,${JSON.stringify(selectors)})`,
        );
        if (check?.dispatched) return;
      }
    }
  }

  // Fallback (ONLY if the trusted click genuinely missed and the untouched draft + enabled Send button remain):
  const focusCheck = await page.evaluate(
    `(${inspectOrTriggerSend})(${JSON.stringify(expectedSpec)},false,true,${JSON.stringify(selectors)})`,
  );
  if (focusCheck?.dispatched) return;
  if (focusCheck?.ok) {
    await page.pressEnter();
  }

  while (Date.now() < sendWaitUntil) {
    signal.throwIfAborted();
    await sleep(100);
    const check = await page.evaluate(
      `(${inspectOrTriggerSend})(null,false,false,${JSON.stringify(selectors)})`,
    );
    if (check?.dispatched) return;
  }

  throw new Error('Gemini Web submission could not be confirmed after Send click and Enter fallback.');
}

function buildExpectedDraftSpec(prompt) {
  const normalizedExpected = String(prompt ?? '')
    .replaceAll('\r', '')
    .replaceAll('\u00a0', ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
  const pastedExpected = normalizedExpected
    .replace(/^[ \t]*(?:[-*+]|\d+\.|#{1,6})[ \t]+/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return {
    len: normalizedExpected.length,
    head: normalizedExpected.slice(0, 64),
    tail: normalizedExpected.slice(-64),
    pastedLen: pastedExpected.length,
    pastedHead: pastedExpected.slice(0, 48),
    pastedTail: pastedExpected.slice(-48),
  };
}

/**
 * Primary Gemini Web driver entry point:
 * - Defaults to zero-browser BG3 GraphQL-over-WebChannel direct transport
 *   (`runGeminiBg3`): 0 MB idle Edge RAM, no `/app` page load, full `4 Carbon`
 *   (`FEATURE_MODE_REMY`) support, true multi-concurrency, and silent `GzXR5e`
 *   conversation auto-delete.
 * - Falls back to two-phase headless Edge CDP (`runGeminiCdp`) when
 *   `options.transport === 'cdp'` or `GEMINI_EDGE_TRANSPORT=cdp` (or on
 *   unexpected BG3 transport failure when `GEMINI_EDGE_CDP_FALLBACK=1`).
 */
export async function runGemini(options) {
  const transport = String(options?.transport || process.env.GEMINI_EDGE_TRANSPORT || 'bg3')
    .trim()
    .toLowerCase();
  if (transport === 'cdp') {
    return runGeminiCdp(options);
  }

  const maxTries = Math.max(1, 1 + (Number(options?.transientRetries) || 0));
  let lastError;
  for (let attempt = 0; attempt < maxTries; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve, reject) => {
        if (options?.signal?.aborted) return reject(options.signal.reason ?? new Error('Aborted.'));
        const t = setTimeout(() => {
          options?.signal?.removeEventListener('abort', stop);
          resolve();
        }, 2_000);
        const stop = () => {
          clearTimeout(t);
          reject(options?.signal?.reason ?? new Error('Aborted.'));
        };
        options?.signal?.addEventListener('abort', stop, { once: true });
      });
    }
    try {
      const text = await runGeminiBg3(options);
      if (attempt + 1 < maxTries && isTransientPageText(text)) {
        lastError = new Error(`Gemini BG3 returned a transient notice: ${text.slice(0, 120)}`);
        continue;
      }
      return text;
    } catch (error) {
      lastError = error;
      if (options?.signal?.aborted || NON_TRANSIENT_CODES.has(error?.code) || error?.code === 'GEMINI_WEB_STALLED') {
        throw error;
      }
      if (attempt + 1 < maxTries) continue;
      if (process.env.GEMINI_EDGE_CDP_FALLBACK === '1' && options?.mode !== 'carbon') {
        return runGeminiCdp(options);
      }
      throw error;
    }
  }
  throw lastError ?? new Error('No Gemini response.');
}

/**
 * Run one prompt through the signed-in Gemini web page in an isolated Temporary
 * Chat tab using two-phase multi-tab CDP concurrency (fallback / `--transport cdp`).
 * @returns {Promise<string>} the answer text.
 */
export async function runGeminiCdp(options) {
  const {
    prompt,
    timeoutMs = 300000,
    maxOutputChars = 2_000_000,
    signal,
    rawCode = false,
    mode = 'auto',
    thinking = null,
    firstTextTimeoutMs = 90000,
    profile,
    lockWaitMs = 300_000,
    keepWarm = process.env.GEMINI_EDGE_KEEP_WARM !== '0',
    idleMs = Number(process.env.GEMINI_EDGE_IDLE_MS) || DEFAULT_IDLE_MS,
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
    staggerMs = DEFAULT_STAGGER_MS,
    onProgress = null,
    transientRetries = 0,
  } = options;

  const directory = edgeProfileDir(profile);
  const selectors = loadSelectors(directory);
  const control = new AbortController();
  const onAbort = () => control.abort(signal.reason ?? new Error('Aborted.'));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  // Non-warm ephemeral browser mode falls back to exclusive single-browser lock.
  if (!keepWarm) {
    try {
      return await withProfileLock(
        directory,
        control.signal,
        async () => {
          const deadline = Date.now() + timeoutMs;
          const edge = await launch(control.signal, { profile: directory });
          try {
            return await runTwoPhaseOnEdge({
              edge,
              directory,
              selectors,
              slot: null,
              prompt,
              maxOutputChars,
              deadline,
              rawCode,
              mode,
              thinking,
              firstTextTimeoutMs,
              lockWaitMs,
              staggerMs: 0,
              signal: control.signal,
              onProgress,
            });
          } finally {
            await edge.stop();
          }
        },
        { waitMs: lockWaitMs },
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  let slot = null;
  try {
    slot = await acquireTurnSlot(directory, control.signal, {
      maxConcurrency,
      waitMs: lockWaitMs,
      ttlMs: Math.max(timeoutMs + 120_000, 10 * 60_000),
    });

    const maxTries = Math.max(1, 1 + (Number(transientRetries) || 0));
    let lastError;
    for (let attempt = 0; attempt < maxTries; attempt++) {
      if (attempt > 0) {
        slot.bindTarget(null);
        await new Promise((resolve, reject) => {
          if (control.signal.aborted) return reject(control.signal.reason ?? new Error('Aborted.'));
          const t = setTimeout(() => {
            control.signal.removeEventListener('abort', stop);
            resolve();
          }, 4_000);
          const stop = () => {
            clearTimeout(t);
            reject(control.signal.reason ?? new Error('Aborted.'));
          };
          control.signal.addEventListener('abort', stop, { once: true });
        });
      }
      control.signal.throwIfAborted();
      slot.touch();
      const deadline = Date.now() + timeoutMs;
      let edgeRef = null;
      let browserFault = false;
      try {
        const text = await runTwoPhaseOnEdge({
          edge: null,
          acquireEdge: () => acquireWarmEdge(control.signal, { directory, idleMs, slotToken: slot.token }),
          onEdgeAcquired: e => { edgeRef = e; },
          directory,
          selectors,
          slot,
          prompt,
          maxOutputChars,
          deadline,
          rawCode,
          mode,
          thinking,
          firstTextTimeoutMs,
          lockWaitMs,
          staggerMs,
          signal: control.signal,
          onProgress,
        });
        if (attempt + 1 < maxTries && isTransientPageText(text)) {
          lastError = new Error(`Gemini web returned a transient page notice: ${text.slice(0, 120)}`);
          continue;
        }
        return text;
      } catch (error) {
        lastError = error;
        if (NON_TRANSIENT_CODES.has(error?.code)) {
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        if (
          !control.signal.aborted &&
          /Edge closed|CDP connection closed|Could not open|Unexpected Edge target|did not open|Could not query warm/i.test(msg)
        ) {
          browserFault = true;
        }
        if (attempt + 1 < maxTries && !control.signal.aborted && browserFault) {
          continue;
        }
        throw error;
      } finally {
        if (edgeRef) {
          if (browserFault) {
            await withBrowserInitLock(
              directory,
              undefined,
              () => edgeRef.evictIfDeadOrAlone(),
              { waitMs: 3_000 },
            ).catch(() => {});
          } else {
            edgeRef.touch();
          }
        }
      }
    }
    throw lastError ?? new Error('No Gemini response.');
  } finally {
    slot?.release();
    signal?.removeEventListener('abort', onAbort);
  }
}

async function runTwoPhaseOnEdge({
  edge: providedEdge,
  acquireEdge,
  onEdgeAcquired,
  directory,
  selectors,
  slot,
  prompt,
  maxOutputChars,
  deadline,
  rawCode,
  mode,
  thinking,
  firstTextTimeoutMs,
  lockWaitMs,
  staggerMs,
  signal,
  onProgress,
}) {
  let edge = providedEdge;
  let target = null;
  let page = null;
  const abort = () => page?.close();
  // Google Gemini Web's Temporary Chat (`临时对话`) allows only 1 active ephemeral
  // generation stream per signed-in Google account at a time (sending a 2nd Temp
  // Chat preempts the 1st stream on `geminiweb-pa`). By default we pipeline-preload
  // up to 4 tabs concurrently in Phase 1 (hiding the 6–10s `/app` load latency) and
  // serialize the active Temp Chat generation in Phase 2 (`concurrentStreams=false`).
  const concurrentStreams = process.env.GEMINI_EDGE_CONCURRENT_STREAMS === '1';

  try {
    // =========================================================================
    // PHASE 1: Parallel Isolated Tab Allocation & `/app` Pre-Loading
    // Up to `maxConcurrency` (4) tabs load `gemini.google.com/app` in parallel
    // while any earlier turn is still streaming its answer!
    // =========================================================================
    await withBrowserInitLock(
      directory,
      signal,
      async () => {
        if (!edge) {
          edge = await acquireEdge();
          onEdgeAcquired?.(edge);
        }
        target = await openChat(edge.endpoint, signal);
        slot?.bindTarget(target.id);
      },
      { waitMs: lockWaitMs },
    );

    signal.throwIfAborted();
    page = new CdpPage(target.webSocketDebuggerUrl);
    signal.addEventListener('abort', abort, { once: true });

    // Auto-dismiss any `beforeunload` confirmation dialog on Temporary Chat tabs.
    page.socket.addEventListener('message', ev => {
      try {
        const m = JSON.parse(String(ev.data));
        if (m.method === 'Page.javascriptDialogOpening') {
          page.command('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        }
      } catch { /* ignore */ }
    });

    if (typeof onProgress === 'function') {
      page.onBinding('__geminiProgress', payload => {
        let parsed;
        try { parsed = JSON.parse(String(payload)); } catch { return; }
        if (parsed && typeof parsed === 'object') onProgress(parsed);
      });
      await page.command('Runtime.enable');
      await page.command('Runtime.addBinding', { name: '__geminiProgress' });
    }

    await page.command('Page.enable');
    await page.command('Page.addScriptToEvaluateOnNewDocument', {
      source: `if (location.origin === 'https://gemini.google.com') {
        const observer = new MutationObserver(() => {
          if (!document.documentElement) return;
          observer.disconnect();
          const style = document.createElement('style');
          style.textContent = 'mat-sidenav, [aria-label="Side Navigation" i] { display:none!important;visibility:hidden!important }';
          document.documentElement.append(style);
        });
        observer.observe(document, { childList: true });
      }`,
    });

    // CRITICAL: `Page.bringToFront()` MUST execute BEFORE `Page.navigate`!
    // `openChat` (`/json/new?about:blank`) creates tabs in the background while
    // the anchor tab holds focus; if `/app` loads with `document.hidden === true`,
    // Google's BotGuard (`bg3` / `gpi`) flags the attestation token and silently
    // blackholes the `processSession` stream.
    await withUiDispatchLock(
      directory,
      signal,
      async guard => {
        await page.bringToFront();
        await page.command('Page.navigate', { url: 'https://gemini.google.com/app' });

        const readyDeadline = Math.min(Date.now() + 45_000, deadline - 3_000);
        for (;;) {
          signal.throwIfAborted();
          const state = await page.evaluate(`(${probePageState})(${JSON.stringify(selectors)})`);
          if (state?.blocker) {
            const msg =
              state.blocker.code === 'GEMINI_WEB_AUTH_REQUIRED'
                ? `Google Gemini Web session is signed out or expired (GEMINI_WEB_AUTH_REQUIRED). Sign in once via: ${loginCommandHint()}`
                : state.blocker.message;
            throw makeCodedError(msg, state.blocker.code, 'loading');
          }
          if (state?.ready) break;
          if (Date.now() > readyDeadline) {
            throw makeCodedError(
              `Gemini Web did not become ready within 45s. Verify Google sign-in via: ${loginCommandHint()}`,
              'GEMINI_WEB_AUTH_REQUIRED',
              'loading',
            );
          }
          await sleep(110);
        }

        await sleep(120);
        signal.throwIfAborted();

        const { menuConfigDone } = await configureTurnViaTrustedCdp(page, mode, thinking, selectors, signal);
        const prep = await page.evaluate(
          `(${prepareChatTurn})(${JSON.stringify(mode)},${JSON.stringify(thinking)},${JSON.stringify(selectors)},${Boolean(menuConfigDone)})`,
        );
        if (!prep?.ok) {
          throw makeCodedError(
            prep?.error || 'Could not prepare Gemini chat composer.',
            prep?.code,
            'configuring',
          );
        }

        signal.throwIfAborted();
        const pasted = await page.evaluate(
          `(${pasteChatDraft})(${JSON.stringify(prompt)},${JSON.stringify(selectors)})`,
        );
        if (!pasted?.ok) {
          throw new Error(pasted?.error || 'Could not paste prompt into Gemini composer.');
        }

        const expectedSpec = buildExpectedDraftSpec(prompt);
        signal.throwIfAborted();
        await dispatchChatDraft(page, expectedSpec, selectors, deadline, signal);
        edge.touch?.();
        guard.markDispatched(concurrentStreams ? staggerMs : Math.min(staggerMs, 500));
      },
      {
        waitMs: lockWaitMs,
        staggerMs: concurrentStreams ? staggerMs : Math.min(staggerMs, 500),
      },
    );

    signal.throwIfAborted();
    slot?.touch();
    const result = await page.evaluate(
      `(${awaitChatAnswer})(${maxOutputChars},${deadline},${rawCode},${Number(firstTextTimeoutMs) || 0},${JSON.stringify(selectors)})`,
    );

    if (!result?.text) {
      throw makeCodedError(result?.error || 'No Gemini response.', result?.code, result?.stage);
    }
    return result.text;
  } finally {
    signal.removeEventListener('abort', abort);
    if (page) {
      // Neutralize Angular's Temporary Chat `beforeunload` listener in capture phase,
      // navigate to `about:blank` to close BrowserChannel, and close via CDP `Target.closeTarget`.
      await Promise.race([
        page
          .evaluate(
            `(() => { try { window.onbeforeunload = null; window.addEventListener('beforeunload', e => { e.stopImmediatePropagation(); }, true); } catch {} })()`,
          )
          .catch(() => {}),
        sleep(150),
      ]);
      await Promise.race([
        page.command('Page.navigate', { url: 'about:blank' }, { timeoutMs: 250 }).catch(() => {}),
        sleep(250),
      ]);
      if (target?.id) {
        await Promise.race([
          page.command('Target.closeTarget', { targetId: target.id }, { timeoutMs: 400 }).catch(() => {}),
          sleep(400),
        ]);
      }
      page.close();
    }
    if (target?.id && edge?.endpoint) {
      await closeTab(edge.endpoint, target.id);
    }
    slot?.bindTarget(null);
  }
}
