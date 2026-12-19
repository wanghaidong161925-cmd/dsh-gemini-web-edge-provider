// Cross-process & in-process concurrency primitives around the shared signed-in
// Gemini Edge profile, modeled on gemlatch's two-phase CDP leasing architecture:
//
// 1. `acquireTurnSlot` (Bounded Multi-Tab Semaphore, default 4 concurrent tabs):
//    Tracks live active turns across processes in `<profileDir>/.gemini-edge-leases/`
//    with PID liveness + TTL reclamation and records each turn's CDP `targetId`
//    so orphan-tab cleanup and the idle reaper never disturb sibling tabs.
//
// 2. `withUiDispatchLock` (Phase 1 Short Lock + Post-Send Stagger Cooldown):
//    Serializes ONLY the ~2–3s UI setup & Send dispatch phase across tabs and
//    processes, enforcing a configurable post-send stagger (`staggerMs`, default
//    1200ms) so consecutive tabs never collide on focus, mode menus, or bursty
//    otAQ7b session creation. Once Send is confirmed, the lock releases so all
//    leased tabs stream their answers concurrently in Phase 2.
//
// 3. `withProfileLock` (Exclusive Maintenance Lock):
//    Full profile lock used by `--stop` / `--headful` / idle reaper teardown
//    (and legacy single-lock callers). Optionally drains active turn leases first.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';

const STALE_MS = 15 * 60_000;
const DISPATCH_STALE_MS = 2 * 60_000;
const DEFAULT_LEASE_TTL_MS = 10 * 60_000;
const LOCK_FILE = '.gemini-edge.lock';
const INIT_LOCK_FILE = '.gemini-edge-init.lock';
const DISPATCH_LOCK_FILE = '.gemini-edge-dispatch.lock';
const DISPATCH_META_FILE = '.gemini-edge-dispatch-meta.json';
const LEASE_DIR_NAME = '.gemini-edge-leases';

// Default to 1 active foreground tab at a time on headless Edge because Google's
// BotGuard (`bg3` + `gpi`) requires `document.visibilityState === 'visible'`
// (`Page.bringToFront()`) during `/app` bootstrap and Temporary Chat allows 1
// active ephemeral stream per Google account. Override via GEMINI_EDGE_MAX_CONCURRENCY.
export const DEFAULT_MAX_CONCURRENCY = Math.max(
  1,
  Math.min(8, Number(process.env.GEMINI_EDGE_MAX_CONCURRENCY) || 1),
);
export const DEFAULT_STAGGER_MS = Number.isFinite(Number(process.env.GEMINI_EDGE_STAGGER_MS))
  ? Math.max(0, Number(process.env.GEMINI_EDGE_STAGGER_MS))
  : 1_200;

// Anti-abuse rate-shaping defaults for zero-browser BG3 direct transport:
// Caps simultaneous streams to 2 (main turn + background title generation) while
// serializing session handshakes with a 1.4s–2.2s human-like jittered gap so bursty
// subagent fan-outs queue smoothly instead of hammering Google's anti-automation gates.
export const DEFAULT_BG3_MAX_CONCURRENCY = Math.max(
  1,
  Math.min(4, Number(process.env.GEMINI_EDGE_BG3_MAX_CONCURRENCY) || 2),
);
export const DEFAULT_BG3_STAGGER_MS = Number.isFinite(Number(process.env.GEMINI_EDGE_BG3_STAGGER_MS))
  ? Math.max(0, Number(process.env.GEMINI_EDGE_BG3_STAGGER_MS))
  : 1_400;
export const DEFAULT_BG3_STAGGER_JITTER_MS = Number.isFinite(Number(process.env.GEMINI_EDGE_BG3_JITTER_MS))
  ? Math.max(0, Number(process.env.GEMINI_EDGE_BG3_JITTER_MS))
  : 800;

export function computeJitteredStaggerMs(
  baseMs = DEFAULT_BG3_STAGGER_MS,
  jitterMs = DEFAULT_BG3_STAGGER_JITTER_MS,
) {
  const base = Number.isFinite(Number(baseMs)) ? Math.max(0, Number(baseMs)) : 0;
  if (base <= 0) return 0;
  const jitter = Number.isFinite(Number(jitterMs)) ? Math.max(0, Number(jitterMs)) : 0;
  return Math.round(base + Math.random() * jitter);
}

// Preserve in-process queues, waiters, cooldowns and reentrancy state across HMR reloads.
const LOCK_GLOBAL_KEY = Symbol.for('dsh.gemini-web-edge.lock.v2');
const lockState = (globalThis[LOCK_GLOBAL_KEY] ??= {
  heldContext: new AsyncLocalStorage(),
  queues: new Map(), // lockFilePath -> tail Promise
  dispatchCooldowns: new Map(), // profileDir -> cooldownUntil timestamp
  slotWaiters: new Map(), // leaseDir -> Set<() => void>
});
const { heldContext, queues, dispatchCooldowns, slotWaiters } = lockState;

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readJsonSafe(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function lockLooksStale(file, holder, maxAgeMs = STALE_MS) {
  try {
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs > maxAgeMs) return true;
  } catch {
    return false; // vanished; retry immediately
  }
  if (holder) {
    if (Number.isInteger(holder.expiresAt) && Date.now() > holder.expiresAt) return true;
    if (Number.isInteger(holder.pid) && !isProcessAlive(holder.pid)) return true;
    return false;
  }
  // Unparseable lock: only treat as stale once clearly not mid-write.
  try {
    return Date.now() - fs.statSync(file).mtimeMs > 5_000;
  } catch {
    return false;
  }
}

function abortableWait(ms, signal) {
  if (ms <= 0) {
    signal?.throwIfAborted?.();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Aborted.'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForSlotSignalOrPoll(leaseDir, ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Aborted.'));
    let settled = false;
    let set = slotWaiters.get(leaseDir);
    if (!set) {
      set = new Set();
      slotWaiters.set(leaseDir, set);
    }
    const finish = (err = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      set.delete(wake);
      if (set.size === 0) slotWaiters.delete(leaseDir);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const wake = () => finish(null);
    const onAbort = () => finish(signal?.reason ?? new Error('Aborted.'));
    const timer = setTimeout(wake, ms);
    set.add(wake);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function notifySlotWaiters(leaseDir) {
  const set = slotWaiters.get(leaseDir);
  if (!set || set.size === 0) return;
  // Wake the oldest waiter first (Set iterates in insertion order = FIFO).
  const first = set.values().next().value;
  if (first) first();
}

function waitForQueue(previous, signal) {
  if (previous === undefined) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }
    };
    const onAbort = () => {
      if (!settled) {
        settled = true;
        reject(signal?.reason ?? new Error('Aborted.'));
      }
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    previous.then(done, done);
  });
}

async function acquireLockFile(file, signal, deadline, { maxAgeMs = STALE_MS, pollMs = 150, busyMessage } = {}) {
  const token = `pid:${process.pid}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
  for (;;) {
    signal?.throwIfAborted?.();
    try {
      fs.writeFileSync(
        file,
        JSON.stringify({ token, pid: process.pid, startedAt: Date.now() }),
        { flag: 'wx' },
      );
      return token;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const holder = readJsonSafe(file);
    if (lockLooksStale(file, holder, maxAgeMs)) {
      try { fs.rmSync(file, { force: true }); } catch { /* raced with another waiter */ }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        busyMessage ||
          'Gemini Edge profile is busy: another Gemini turn is holding the shared signed-in profile. Wait for it to finish and retry.',
      );
    }
    await abortableWait(Math.min(pollMs, Math.max(20, deadline - Date.now())), signal);
  }
}

function releaseLockFile(file, token) {
  const holder = readJsonSafe(file);
  if (!holder || holder.token === token) {
    try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
  }
}

/**
 * Inspect `<profileDir>/.gemini-edge-leases/`, removing dead-PID and expired
 * lease records and returning all live lease objects.
 */
export function scanActiveTurnLeases(profileDir) {
  const leaseDir = path.resolve(profileDir, LEASE_DIR_NAME);
  let entries;
  try {
    entries = fs.readdirSync(leaseDir);
  } catch {
    return [];
  }
  const now = Date.now();
  const live = [];
  for (const name of entries) {
    if (!name.startsWith('slot-') || !name.endsWith('.json')) continue;
    const full = path.join(leaseDir, name);
    const record = readJsonSafe(full);
    if (!record) {
      try {
        if (now - fs.statSync(full).mtimeMs > 3_000) fs.rmSync(full, { force: true });
      } catch { /* vanished */ }
      continue;
    }
    const deadPid = Number.isInteger(record.pid) && !isProcessAlive(record.pid);
    const expired = Number.isInteger(record.expiresAt) && now > record.expiresAt;
    if (deadPid || expired) {
      try { fs.rmSync(full, { force: true }); } catch { /* raced */ }
      continue;
    }
    live.push(record);
  }
  return live;
}

/**
 * Return the Set of CDP `targetId`s currently leased by live concurrent turns.
 * Used by orphan-tab cleanup so sibling tabs are never closed mid-stream.
 */
export function listActiveLeasedTargets(profileDir) {
  const targets = new Set();
  for (const record of scanActiveTurnLeases(profileDir)) {
    if (typeof record.targetId === 'string' && record.targetId.length > 0) {
      targets.add(record.targetId);
    }
  }
  return targets;
}

/**
 * Return true when any turn lease, UI dispatch lock, or exclusive profile lock
 * is currently active on `profileDir`. Used by the idle reaper and fault evictor.
 */
export function hasActiveTurns(profileDir, { excludeToken = null } = {}) {
  const dir = path.resolve(profileDir);
  const leases = scanActiveTurnLeases(dir).filter(r => !excludeToken || r.token !== excludeToken);
  if (leases.length > 0) return true;
  const dispatchFile = path.join(dir, DISPATCH_LOCK_FILE);
  if (fs.existsSync(dispatchFile)) {
    const holder = readJsonSafe(dispatchFile);
    if (!lockLooksStale(dispatchFile, holder, DISPATCH_STALE_MS)) return true;
  }
  const initFile = path.join(dir, INIT_LOCK_FILE);
  if (fs.existsSync(initFile)) {
    const holder = readJsonSafe(initFile);
    if (!lockLooksStale(initFile, holder, DISPATCH_STALE_MS)) return true;
  }
  const exclFile = path.join(dir, LOCK_FILE);
  if (fs.existsSync(exclFile)) {
    const holder = readJsonSafe(exclFile);
    if (!lockLooksStale(exclFile, holder, STALE_MS)) return true;
  }
  return false;
}

/**
 * Acquire one concurrent turn slot (up to `maxConcurrency` simultaneous tabs
 * across all processes sharing `profileDir`).
 */
export async function acquireTurnSlot(
  profileDir,
  signal,
  {
    maxConcurrency = DEFAULT_MAX_CONCURRENCY,
    waitMs = 300_000,
    ttlMs = DEFAULT_LEASE_TTL_MS,
  } = {},
) {
  const dir = path.resolve(profileDir);
  const leaseDir = path.join(dir, LEASE_DIR_NAME);
  const exclFile = path.join(dir, LOCK_FILE);
  fs.mkdirSync(leaseDir, { recursive: true });

  const cap = Math.max(1, Number(maxConcurrency) || DEFAULT_MAX_CONCURRENCY);
  const deadline = Date.now() + Math.max(1, waitMs);
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const slotFile = path.join(leaseDir, `slot-${token}.json`);

  for (;;) {
    signal?.throwIfAborted?.();

    // Yield while an exclusive maintenance lock (e.g. stopWarmEdge) is held.
    if (fs.existsSync(exclFile)) {
      const holder = readJsonSafe(exclFile);
      if (lockLooksStale(exclFile, holder, STALE_MS)) {
        try { fs.rmSync(exclFile, { force: true }); } catch { /* raced */ }
      } else {
        if (Date.now() >= deadline) {
          throw new Error('Gemini Edge profile is locked for maintenance. Retry shortly.');
        }
        await waitForSlotSignalOrPoll(leaseDir, Math.min(200, Math.max(25, deadline - Date.now())), signal);
        continue;
      }
    }

    const live = scanActiveTurnLeases(dir);
    if (live.length < cap) {
      const now = Date.now();
      const record = {
        token,
        pid: process.pid,
        targetId: null,
        startedAt: now,
        expiresAt: now + ttlMs,
      };
      try {
        fs.writeFileSync(slotFile, JSON.stringify(record), { flag: 'wx' });
        // Double-check after write to close any cross-process TOCTOU window:
        // if >cap files appeared simultaneously and we are among the newest overflow, back off.
        const after = scanActiveTurnLeases(dir).sort((a, b) => (a.startedAt - b.startedAt) || String(a.token).localeCompare(String(b.token)));
        const myIndex = after.findIndex(r => r.token === token);
        if (myIndex >= 0 && myIndex < cap) {
          let released = false;
          const writeRecord = patch => {
            if (released) return;
            Object.assign(record, patch, { expiresAt: Date.now() + ttlMs });
            try { fs.writeFileSync(slotFile, JSON.stringify(record), 'utf8'); } catch { /* best effort */ }
          };
          return {
            token,
            slotFile,
            get targetId() { return record.targetId; },
            bindTarget(targetId) {
              writeRecord({ targetId: typeof targetId === 'string' ? targetId : null });
            },
            touch() {
              writeRecord({});
            },
            release() {
              if (released) return;
              released = true;
              try { fs.rmSync(slotFile, { force: true }); } catch { /* best effort */ }
              notifySlotWaiters(leaseDir);
            },
          };
        }
        // Lost a cross-process race for the last slot; remove our file and wait.
        try { fs.rmSync(slotFile, { force: true }); } catch { /* best effort */ }
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Gemini Edge concurrency limit (${cap} active tabs) reached and timed out waiting for a free tab slot.`,
      );
    }
    await waitForSlotSignalOrPoll(leaseDir, Math.min(150, Math.max(25, deadline - Date.now())), signal);
  }
}

/**
 * Fast browser-acquisition lock (~50ms when warm): lets concurrent turns open
 * and pre-load their isolated `gemini.google.com/app` tabs in parallel without
 * waiting on an active Temporary Chat generation holding `withUiDispatchLock`.
 */
export async function withBrowserInitLock(profileDir, signal, task, { waitMs = 60_000 } = {}) {
  const dir = path.resolve(profileDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, INIT_LOCK_FILE);

  const store = heldContext.getStore();
  if (store && store.has(file)) {
    return await task();
  }

  const previous = queues.get(file);
  let releaseTurn;
  const turn = new Promise(resolve => { releaseTurn = resolve; });
  const tail = ((previous && previous.catch?.(() => {})) || Promise.resolve()).then(() => turn, () => turn);
  queues.set(file, tail);

  let token = null;
  try {
    await waitForQueue(previous, signal);
    const deadline = Date.now() + Math.max(1, waitMs);
    token = await acquireLockFile(file, signal, deadline, {
      maxAgeMs: DISPATCH_STALE_MS,
      pollMs: 60,
      busyMessage: 'Timed out waiting for Gemini Edge browser init lock.',
    });
    const next = new Set(store ?? []);
    next.add(file);
    return await heldContext.run(next, task);
  } finally {
    if (token) releaseLockFile(file, token);
    releaseTurn();
    if (queues.get(file) === tail) {
      tail.finally(() => { if (queues.get(file) === tail) queues.delete(file); });
    }
  }
}

/**
 * Phase-1 UI Dispatch Guard (modeled on gemlatch's `CdpUiDispatchGuard`).
 * Serializes ONLY tab creation + mode/temp-chat selection + prompt draft + Send
 * click across tabs and processes, then enforces a post-send stagger cooldown
 * (`staggerMs`) before the next queued caller touches the Gemini UI.
 */
export async function withUiDispatchLock(
  profileDir,
  signal,
  task,
  { waitMs = 300_000, staggerMs = DEFAULT_STAGGER_MS } = {},
) {
  const dir = path.resolve(profileDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, DISPATCH_LOCK_FILE);
  const metaFile = path.join(dir, DISPATCH_META_FILE);

  const store = heldContext.getStore();
  if (store && store.has(file)) {
    return await task({ markDispatched() {} });
  }

  const previous = queues.get(file);
  let releaseTurn;
  const turn = new Promise(resolve => { releaseTurn = resolve; });
  const tail = ((previous && previous.catch?.(() => {})) || Promise.resolve()).then(() => turn, () => turn);
  queues.set(file, tail);

  let token = null;
  let dispatchedStagger = null;
  const guard = {
    markDispatched(customStaggerMs) {
      dispatchedStagger = Number.isFinite(customStaggerMs)
        ? Math.max(0, Number(customStaggerMs))
        : Math.max(0, Number(staggerMs) || 0);
    },
  };

  try {
    await waitForQueue(previous, signal);
    const deadline = Date.now() + Math.max(1, waitMs);
    token = await acquireLockFile(file, signal, deadline, {
      maxAgeMs: DISPATCH_STALE_MS,
      pollMs: 80,
      busyMessage: 'Timed out waiting for the Gemini Edge UI dispatch lock.',
    });

    // Enforce post-send stagger cooldown left by the preceding tab dispatch
    // (both in-process and cross-process via DISPATCH_META_FILE).
    const memUntil = dispatchCooldowns.get(dir) ?? 0;
    const diskMeta = readJsonSafe(metaFile);
    const diskUntil = Number.isFinite(diskMeta?.cooldownUntil) ? diskMeta.cooldownUntil : 0;
    const cooldownUntil = Math.max(memUntil, diskUntil);
    const remainingCooldown = cooldownUntil - Date.now();
    if (remainingCooldown > 0) {
      if (Date.now() + remainingCooldown > deadline) {
        throw new Error('Timed out waiting for Gemini UI dispatch stagger cooldown.');
      }
      await abortableWait(remainingCooldown, signal);
    }

    const next = new Set(store ?? []);
    next.add(file);
    return await heldContext.run(next, () => task(guard));
  } finally {
    if (token && dispatchedStagger !== null && dispatchedStagger > 0) {
      const until = Date.now() + dispatchedStagger;
      dispatchCooldowns.set(dir, until);
      try {
        fs.writeFileSync(metaFile, JSON.stringify({ cooldownUntil: until, pid: process.pid }), 'utf8');
      } catch { /* best effort */ }
    }
    if (token) releaseLockFile(file, token);
    releaseTurn();
    if (queues.get(file) === tail) {
      tail.finally(() => { if (queues.get(file) === tail) queues.delete(file); });
    }
  }
}

/**
 * Exclusive profile lock for full browser lifecycle maintenance (`--stop`,
 * `--headful`, idle reaper teardown) and backwards-compatible single-lock callers.
 * When `drainLeases` is true, waits for any in-flight concurrent tabs to finish
 * before entering `task`.
 */
export async function withProfileLock(
  profileDir,
  signal,
  task,
  { waitMs = 300_000, drainLeases = false } = {},
) {
  const dir = path.resolve(profileDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, LOCK_FILE);
  const leaseDir = path.join(dir, LEASE_DIR_NAME);

  const store = heldContext.getStore();
  if (store && store.has(file)) {
    return await task();
  }

  const previous = queues.get(file);
  let releaseTurn;
  const turn = new Promise(resolve => { releaseTurn = resolve; });
  const tail = ((previous && previous.catch?.(() => {})) || Promise.resolve()).then(() => turn, () => turn);
  queues.set(file, tail);

  let token = null;
  try {
    await waitForQueue(previous, signal);
    const deadline = Date.now() + Math.max(1, waitMs);
    token = await acquireLockFile(file, signal, deadline, { maxAgeMs: STALE_MS, pollMs: 200 });

    if (drainLeases) {
      while (scanActiveTurnLeases(dir).length > 0) {
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for active Gemini tabs to finish.');
        }
        await waitForSlotSignalOrPoll(leaseDir, Math.min(200, Math.max(25, deadline - Date.now())), signal);
      }
    }

    const next = new Set(store ?? []);
    next.add(file);
    return await heldContext.run(next, task);
  } finally {
    if (token) releaseLockFile(file, token);
    notifySlotWaiters(leaseDir);
    releaseTurn();
    if (queues.get(file) === tail) {
      tail.finally(() => { if (queues.get(file) === tail) queues.delete(file); });
    }
  }
}
