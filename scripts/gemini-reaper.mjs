#!/usr/bin/env node
// Detached idle watchdog for the shared warm headless Edge browser.
// Exits automatically as soon as the warm browser closes or stays idle past TTL,
// while respecting all active concurrent turn leases and UI dispatch locks.
import fs from 'node:fs';
import path from 'node:path';
import { BROWSER_STATE_FILE, REAPER_STATE_FILE, edgeProfileDir } from './start-gemini-edge.mjs';
import { hasActiveTurns, withProfileLock } from './gemini-lock.mjs';
import { stopWarmEdgeLocked, isEndpointAlive } from './gemini-web.mjs';

const POLL_MS = 15_000;
const MAX_LIFETIME_MS = 2 * 60 * 60_000; // 2h hard safety cap
const DEFAULT_IDLE_MS = 180_000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function cleanupReaperState(reaperFile) {
  try {
    const data = readJson(reaperFile);
    if (!data || data.pid === process.pid) {
      fs.rmSync(reaperFile, { force: true });
    }
  } catch { /* best effort */ }
}

async function main() {
  const profileArg = process.argv[2];
  const directory = edgeProfileDir(profileArg);
  const browserFile = path.join(directory, BROWSER_STATE_FILE);
  const reaperFile = path.join(directory, REAPER_STATE_FILE);
  const startedAt = Date.now();

  try {
    fs.writeFileSync(reaperFile, JSON.stringify({ pid: process.pid, startedAt }), 'utf8');
  } catch {
    process.exit(0);
  }

  try {
    while (Date.now() - startedAt < MAX_LIFETIME_MS) {
      await sleep(POLL_MS);

      // Yield if a newer reaper replaced us.
      const currentReaper = readJson(reaperFile);
      if (currentReaper && currentReaper.pid && currentReaper.pid !== process.pid) {
        return;
      }

      const state = readJson(browserFile);
      if (!state || !state.endpoint) {
        return;
      }

      // Never disturb an active turn lease, UI dispatch lock, or exclusive lock.
      if (hasActiveTurns(directory)) {
        continue;
      }

      const alive = await isEndpointAlive(state.endpoint);
      if (!alive) {
        try {
          await withProfileLock(directory, undefined, async () => {
            if (hasActiveTurns(directory)) return;
            const latest = readJson(browserFile);
            if (!latest || !(await isEndpointAlive(latest.endpoint))) {
              await stopWarmEdgeLocked(directory);
            }
          }, { waitMs: 800 });
        } catch { /* another turn just started */ }
        return;
      }

      const idleMs = Number(state.idleMs) > 0 ? Number(state.idleMs) : DEFAULT_IDLE_MS;
      if (Date.now() - (Number(state.lastUsedAt) || 0) < idleMs) {
        continue;
      }

      // Idle TTL expired and 0 active turn leases: acquire exclusive lock briefly,
      // re-verify no turn started in the meantime, and shut Edge down.
      let closed = false;
      try {
        await withProfileLock(directory, undefined, async () => {
          if (hasActiveTurns(directory)) return;
          const latest = readJson(browserFile);
          if (!latest) { closed = true; return; }
          const ttl = Number(latest.idleMs) > 0 ? Number(latest.idleMs) : DEFAULT_IDLE_MS;
          if (Date.now() - (Number(latest.lastUsedAt) || 0) < ttl) return;
          await stopWarmEdgeLocked(directory);
          closed = true;
        }, { waitMs: 800 });
      } catch {
        continue;
      }
      if (closed) return;
    }
  } finally {
    cleanupReaperState(reaperFile);
  }
}

if (import.meta.main) {
  main().then(() => process.exit(0), () => process.exit(0));
}
