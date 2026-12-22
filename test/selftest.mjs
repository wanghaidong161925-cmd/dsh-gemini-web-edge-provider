#!/usr/bin/env node
// Self-test suite for standalone dsh-gemini-web-edge-provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  withProfileLock,
  acquireTurnSlot,
  withUiDispatchLock,
  listActiveLeasedTargets,
  hasActiveTurns,
  DEFAULT_BG3_MAX_CONCURRENCY,
  computeJitteredStaggerMs,
} from '../scripts/gemini-lock.mjs';
import { truncate } from '../scripts/gemini-output.mjs';
import { isTransientPageText, loadSelectors } from '../scripts/gemini-web.mjs';
import { classifyBlockerSnapshot } from '../scripts/gemini-turn.mjs';
import { findBrowser, loginCommandHint, edgeProfileDir } from '../scripts/start-gemini-edge.mjs';
import {
  encodeVarint,
  buildExtHeaders,
  computeSapisidHash,
  extractWizGlobalData,
  parseWebChannelFrames,
  extractBg3EventSnapshot,
  resolveBg3ModelAndFeature,
  normalizeBrowserUserAgent,
  resolveBrowserFingerprint,
  computeSecFetchSite,
  buildBrowserHeaders,
  scheduleConversationDelete,
  sniffMediaMime,
  inferBg3FileType,
  uploadScottyBlob,
  uploadMediaAttachments,
  clearScottyBlobCache,
} from '../scripts/gemini-bg3.mjs';
import {
  renderTools,
  extractToolCalls,
  repairJsonSource,
  isBlockedToolName,
} from '../scripts/tools.mjs';
import { buildPrompt, compilePromptWithMedia, apply as applyProvider } from '../index.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

function makeAdapter() {
  let captured = null;
  const fakeCtx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) {
        captured = { providers, adapter };
        return () => { captured.disposed = true; };
      },
    },
    effect(fn) {
      captured.disposeEffect = fn();
    },
  };
  applyProvider(fakeCtx);
  assert.ok(captured?.adapter, 'Adapter should register');
  return captured;
}

async function collectStream(iterable) {
  const chunks = [];
  for await (const chunk of iterable) {
    chunks.push({ t: Date.now(), chunk });
  }
  return chunks;
}

console.log('=== Gemini Edge Suite Self-Tests ===');

await test('truncate: UTF-16 surrogate pair safety', () => {
  assert.equal(truncate('hello', 10), 'hello');
  assert.equal(truncate('abcdef', 4), 'abc\u2026');
  // '😀' is 2 UTF-16 code units (\uD83D\uDE00) at indices 2..3
  const emojiStr = 'ab😀cd';
  const cut = truncate(emojiStr, 4); // maxChars=4 -> end=3 -> backs up to 2 + '…'
  assert.equal(cut, 'ab\u2026');
  assert.ok(cut.isWellFormed());
});

await test('core helpers: transient page detector', () => {
  assert.equal(isTransientPageText('I encountered an error. Please try again.'), true);
  assert.equal(isTransientPageText('A'.repeat(400) + ' try again'), false);
});

await test('withProfileLock: FIFO serialization, reentrancy, dead-PID recovery, abort while queued', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-lock-test-'));
  try {
    // Stale dead PID lock file recovery
    fs.writeFileSync(path.join(tmp, '.gemini-edge.lock'), JSON.stringify({ token: 'dead', pid: 99999999, startedAt: Date.now() }));
    const order = [];
    let releaseFirst;
    const firstGate = new Promise(r => { releaseFirst = r; });

    const p1 = withProfileLock(tmp, undefined, async () => {
      order.push('p1-start');
      // Nested reentrant call must not deadlock!
      await withProfileLock(tmp, undefined, async () => {
        order.push('p1-nested');
      });
      await firstGate;
      order.push('p1-end');
      return 'r1';
    });

    await new Promise(r => setTimeout(r, 40));
    const abortCtrl = new AbortController();
    const p2 = withProfileLock(tmp, abortCtrl.signal, async () => {
      order.push('p2-should-not-run');
    });
    const p3 = withProfileLock(tmp, undefined, async () => {
      order.push('p3-ran');
      return 'r3';
    });

    abortCtrl.abort(new Error('p2 cancelled'));
    await assert.rejects(p2, /p2 cancelled/);
    releaseFirst();
    assert.equal(await p1, 'r1');
    assert.equal(await p3, 'r3');
    assert.deepEqual(order, ['p1-start', 'p1-nested', 'p1-end', 'p3-ran']);
    assert.equal(fs.existsSync(path.join(tmp, '.gemini-edge.lock')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('tools.mjs: blocked tools, >25 compact budget, repairJsonSource Windows paths', () => {
  assert.equal(isBlockedToolName('mcp__gemini__gemini_run'), true);
  assert.equal(isBlockedToolName('purge_apply'), true);
  assert.equal(isBlockedToolName('read'), false);

  const manyTools = Array.from({ length: 40 }, (_, i) => ({
    name: `tool_${i}`,
    description: 'x'.repeat(800),
    parameters: {
      type: 'object',
      required: ['reqKey'],
      properties: {
        optKey: { type: 'string', description: 'y'.repeat(200) },
        reqKey: { type: 'string', description: 'z'.repeat(200) },
      },
    },
  }));
  manyTools.push({ name: 'mcp__gemini__gemini_run', description: 'blocked', parameters: {} });
  const rendered = renderTools(manyTools);
  assert.ok(!rendered.includes('mcp__gemini__gemini_run'));
  // Required property appears ahead of optional property
  assert.ok(rendered.indexOf('reqKey:') < rendered.indexOf('optKey?:'));
  assert.ok(rendered.length < 25_000, `Expected compact tool rendering <25k chars, got ${rendered.length}`);

  // Malformed JSON with unescaped Windows backslash \x and trailing comma
  const broken = '{"tool_calls":[{"name":"read","arguments":{"file_path":"D:\\DSH\\x_test.txt",},}]}';
  const calls = extractToolCalls(broken, new Set(['read']));
  assert.deepEqual(calls, [{ name: 'read', arguments: { file_path: 'D:\\DSH\\x_test.txt' } }]);
  assert.ok(JSON.parse(repairJsonSource(broken)));

  // Unescaped TypeScript object literal inside PTC run_code string value (", command:" & "});")
  const nastyPtc = `{"tool_calls":[{"name":"run_code","arguments":{"code":"const r = await tools.bash({ description: "Run preflight", command: "python preflight.py" });\\ninspect(r);","description":"Preflight"}}]}`;
  const ptcCalls = extractToolCalls(nastyPtc, new Set(['run_code']));
  assert.equal(ptcCalls?.length, 1);
  assert.equal(ptcCalls[0].name, 'run_code');
  assert.ok(ptcCalls[0].arguments.code.includes('description: "Run preflight", command: "python preflight.py"'));
});

await test('buildPrompt: canonical JSON tool-call history, poisoned text drop, purpose fast-path', () => {
  const prompt = buildPrompt({
    system: 'System rule.',
    tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Inspect foo.js' }] },
      // Poisoned assistant turn (canned refusal) -> dropped
      { role: 'assistant', content: [{ type: 'text', text: '我只是一个语言模型，理解不了这个问题，因此没法帮上忙。' }] },
      // Real assistant tool-call turn -> serialized as canonical {"tool_calls":[...]}
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'hidden internal thought' },
          { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"file_path":"foo.js"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'const x = 1;' }] },
    ],
  });
  assert.ok(!prompt.includes('我只是一个语言模型'));
  assert.ok(!prompt.includes('hidden internal thought'));
  assert.ok(prompt.includes('{"tool_calls":[{"name":"read","arguments":{"file_path":"foo.js"}}]}'));
  assert.ok(prompt.includes('[Tool result: read (call_1)]'));

  // Auxiliary purpose skips tools block
  const auxPrompt = buildPrompt({
    purpose: 'session-title',
    tools: [{ name: 'read', description: 'Read file', parameters: {} }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize' }] }],
  });
  assert.ok(!auxPrompt.includes('Available tools:'));
});

await test('adapter metadata: listModels badges & resolveModel exact id invariant', async () => {
  const { adapter } = makeAdapter();
  const models = await adapter.listModels('gemini-web-edge');
  assert.equal(models.length, 4);
  assert.equal(models[0].id, 'gemini-web-hydrogen');
  assert.equal(models[0].badge?.tone, 'success');

  const exact = await adapter.resolveModel('gemini-web-edge', 'gemini-web-hydrogen');
  assert.equal(exact.id, 'gemini-web-hydrogen');
  assert.equal(exact.badge, undefined);

  // Unknown model id must still echo resolved.id === model for LlmRuntime.normalizeModelInfo
  const unknown = await adapter.resolveModel('gemini-web-edge', 'gemini-web-legacy');
  assert.equal(unknown.id, 'gemini-web-legacy');
});

await test('adapter stream: live incremental text-delta + reasoning-delta before turn completion', async () => {
  const { adapter } = makeAdapter();
  let finishTurn;
  const gate = new Promise(r => { finishTurn = r; });

  const fullText = 'A'.repeat(140) + ' middle section ' + 'B'.repeat(120);
  adapter.runTurn = async ({ onProgress }) => {
    onProgress?.({ stage: 'generating', thoughtText: 'Thinking step 1 about the architecture...', text: '' });
    await new Promise(r => setTimeout(r, 20));
    onProgress?.({ stage: 'generating', thoughtText: 'Thinking step 1 about the architecture... done.', text: fullText.slice(0, 150) });
    await new Promise(r => setTimeout(r, 40));
    await gate;
    return fullText;
  };

  const iter = adapter.stream({
    provider: 'gemini-web-edge',
    model: 'gemini-web-hydrogen',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Explain architecture' }] }],
  })[Symbol.asyncIterator]();

  // Pull chunks BEFORE finishTurn() is called — proves true live streaming!
  const c1 = await iter.next(); // reasoning block-start
  const c2 = await iter.next(); // reasoning-delta 1
  const c3 = await iter.next(); // reasoning-delta 2
  const c4 = await iter.next(); // reasoning block-end
  const c5 = await iter.next(); // text block-start
  const c6 = await iter.next(); // live text-delta!
  assert.equal(c1.value.type, 'block-start');
  assert.equal(c1.value.blockType, 'reasoning');
  assert.equal(c2.value.type, 'reasoning-delta');
  assert.equal(c4.value.type, 'block-end');
  assert.equal(c5.value.type, 'block-start');
  assert.equal(c5.value.blockType, 'text');
  assert.equal(c6.value.type, 'text-delta');
  assert.ok(c6.value.text.length > 100);

  finishTurn();
  const rest = [];
  for (;;) {
    const n = await iter.next();
    if (n.done) break;
    rest.push(n.value);
  }
  const blockEnd = rest.find(c => c.type === 'block-end' && c.block.type === 'text');
  assert.equal(blockEnd.block.text, fullText);
  const finish = rest.at(-1);
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'stop' } });
});

await test('adapter stream: tool call JSON never leaks as text-delta + glob empty pattern normalized', async () => {
  const { adapter } = makeAdapter();
  const jsonReply = '{"tool_calls":[{"name":"glob","arguments":{"pattern":""}}]}';
  adapter.runTurn = async ({ onProgress }) => {
    onProgress?.({ stage: 'generating', text: '{"tool_calls":[{"name":"glob"' });
    onProgress?.({ stage: 'settling', text: jsonReply });
    return jsonReply;
  };
  const events = await collectStream(adapter.stream({
    provider: 'gemini-web-edge',
    model: 'gemini-web-hydrogen',
    tools: [{ name: 'glob', description: 'Glob files', parameters: { type: 'object', properties: { pattern: { type: 'string' } } } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'List files' }] }],
  }));
  const types = events.map(e => e.chunk.type);
  assert.ok(!events.some(e => e.chunk.type === 'text-delta'), 'Must not leak tool JSON as text-delta');
  const toolEnd = events.find(e => e.chunk.type === 'block-end' && e.chunk.block.type === 'tool-call');
  assert.ok(toolEnd);
  assert.deepEqual(JSON.parse(toolEnd.chunk.block.arguments), { pattern: '**/*' });
  assert.equal(events.at(-1).chunk.reason.kind, 'tool-calls');
  assert.ok(types.includes('usage'));
});

await test('adapter stream: Carbon stall auto-failovers to hydrogen:high + trips 30m circuit breaker', async () => {
  const { adapter } = makeAdapter();
  adapter.stalledModes.clear();
  const seenEfforts = [];
  adapter.runTurn = async ({ mode, thinking }) => {
    seenEfforts.push(`${mode}:${thinking}`);
    if (mode === 'carbon') {
      const err = new Error('Gemini produced no text within 35s');
      err.code = 'GEMINI_WEB_STALLED';
      throw err;
    }
    return 'PONG';
  };
  const events1 = await collectStream(adapter.stream({
    provider: 'gemini-web-edge',
    model: 'gemini-web-carbon',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Ping 1' }] }],
  }));
  // Step 1: Carbon stalls -> auto-failover to hydrogen:high
  assert.deepEqual(seenEfforts, ['carbon:high', 'hydrogen:high']);
  const textEnd1 = events1.find(e => e.chunk.type === 'block-end' && e.chunk.block.type === 'text');
  assert.equal(textEnd1.chunk.block.text, 'PONG');

  // Step 2 (within 30m circuit breaker): skips dead carbon immediately, 0s wasted!
  const events2 = await collectStream(adapter.stream({
    provider: 'gemini-web-edge',
    model: 'gemini-web-carbon',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Ping 2' }] }],
  }));
  assert.deepEqual(seenEfforts, ['carbon:high', 'hydrogen:high', 'hydrogen:high']);
  const textEnd2 = events2.find(e => e.chunk.type === 'block-end' && e.chunk.block.type === 'text');
  assert.equal(textEnd2.chunk.block.text, 'PONG');
  adapter.stalledModes.clear();
});

await test('two-phase leasing: acquireTurnSlot bounds concurrency, tracks targets, reclaims dead/expired leases', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-slot-test-'));
  try {
    const leaseDir = path.join(tmp, '.gemini-edge-leases');
    fs.mkdirSync(leaseDir, { recursive: true });
    // Plant a dead-PID lease and an expired lease: both must be reclaimed automatically
    fs.writeFileSync(
      path.join(leaseDir, 'slot-dead.json'),
      JSON.stringify({ token: 'dead', pid: 99999999, targetId: 'T_DEAD', startedAt: Date.now(), expiresAt: Date.now() + 60_000 }),
    );
    fs.writeFileSync(
      path.join(leaseDir, 'slot-expired.json'),
      JSON.stringify({ token: 'exp', pid: process.pid, targetId: 'T_EXP', startedAt: Date.now() - 10_000, expiresAt: Date.now() - 10 }),
    );

    const s1 = await acquireTurnSlot(tmp, undefined, { maxConcurrency: 2, waitMs: 2_000 });
    const s2 = await acquireTurnSlot(tmp, undefined, { maxConcurrency: 2, waitMs: 2_000 });
    s1.bindTarget('TAB_1');
    s2.bindTarget('TAB_2');
    assert.deepEqual([...listActiveLeasedTargets(tmp)].sort(), ['TAB_1', 'TAB_2']);
    assert.equal(hasActiveTurns(tmp), true);

    // 3rd caller must queue until s1 or s2 releases
    let s3Acquired = false;
    const s3Promise = acquireTurnSlot(tmp, undefined, { maxConcurrency: 2, waitMs: 3_000 }).then(s => {
      s3Acquired = true;
      return s;
    });
    await new Promise(r => setTimeout(r, 80));
    assert.equal(s3Acquired, false, '3rd slot must block while 2/2 slots are leased');

    // Aborted 4th waiter rejects cleanly without breaking s3
    const abortCtrl = new AbortController();
    const s4Promise = acquireTurnSlot(tmp, abortCtrl.signal, { maxConcurrency: 2, waitMs: 3_000 });
    abortCtrl.abort(new Error('s4 aborted'));
    await assert.rejects(s4Promise, /s4 aborted/);

    s1.release();
    const s3 = await s3Promise;
    assert.equal(s3Acquired, true);
    s3.bindTarget('TAB_3');
    assert.deepEqual([...listActiveLeasedTargets(tmp)].sort(), ['TAB_2', 'TAB_3']);

    s2.release();
    s3.release();
    assert.equal(hasActiveTurns(tmp), false);
    assert.equal(listActiveLeasedTargets(tmp).size, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('two-phase UI dispatch guard: serializes Phase 1 + enforces staggerMs while Phase 2 overlaps concurrently', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-dispatch-test-'));
  try {
    let activePhase1 = 0;
    let phase1Overlaps = 0;
    let activePhase2 = 0;
    let maxConcurrentPhase2 = 0;
    const sendTimes = [];

    const runSimulatedTab = async () => {
      await withUiDispatchLock(tmp, undefined, async guard => {
        if (activePhase1 > 0) phase1Overlaps += 1;
        activePhase1 += 1;
        await new Promise(r => setTimeout(r, 30));
        sendTimes.push(Date.now());
        guard.markDispatched(90); // 90ms stagger cooldown
        activePhase1 -= 1;
      }, { staggerMs: 90 });

      // Phase 2 runs OUTSIDE withUiDispatchLock
      activePhase2 += 1;
      maxConcurrentPhase2 = Math.max(maxConcurrentPhase2, activePhase2);
      await new Promise(r => setTimeout(r, 220));
      activePhase2 -= 1;
    };

    await Promise.all([runSimulatedTab(), runSimulatedTab(), runSimulatedTab()]);
    assert.equal(phase1Overlaps, 0, 'Phase 1 UI dispatch must never overlap');
    assert.ok(sendTimes[1] - sendTimes[0] >= 80, `Expected >=80ms stagger cooldown, got ${sendTimes[1] - sendTimes[0]}ms`);
    assert.ok(maxConcurrentPhase2 >= 2, `Expected concurrent Phase 2 streaming (>=2 tabs), got ${maxConcurrentPhase2}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('blocker classifier & selectors.json override: Auth, Captcha, Rate-limit, and no false positives', () => {
  assert.equal(
    classifyBlockerSnapshot({ href: 'https://accounts.google.com/ServiceLogin', origin: 'https://accounts.google.com' })?.code,
    'GEMINI_WEB_AUTH_REQUIRED',
  );
  assert.equal(
    classifyBlockerSnapshot({
      href: 'https://gemini.google.com/app',
      origin: 'https://gemini.google.com',
      readyState: 'complete',
      hasSignOut: false,
      hasSignInCta: true,
    })?.code,
    'GEMINI_WEB_AUTH_REQUIRED',
  );
  assert.equal(
    classifyBlockerSnapshot({ href: 'https://www.google.com/sorry/index', origin: 'https://www.google.com' })?.code,
    'GEMINI_WEB_CAPTCHA_BLOCKED',
  );
  assert.equal(
    classifyBlockerSnapshot({
      href: 'https://gemini.google.com/app',
      origin: 'https://gemini.google.com',
      alertText: "You've reached your usage limit for this model. Try again later.",
    })?.code,
    'GEMINI_WEB_RATE_LIMITED',
  );
  // Real model reply discussing HTTP 429 with feedback buttons MUST NOT false-positive!
  assert.equal(
    classifyBlockerSnapshot({
      href: 'https://gemini.google.com/app',
      origin: 'https://gemini.google.com',
      hasSignOut: true,
      hasEditor: true,
      shortReplyText: 'HTTP 429 means rate limit / too many requests. Try again later.',
      hasFeedbackButtons: true,
    }),
    null,
  );

  // External selectors.json override
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-sel-test-'));
  try {
    fs.writeFileSync(path.join(tmp, 'selectors.json'), JSON.stringify({ sendButton: ['button.custom-send'] }));
    const merged = loadSelectors(tmp);
    assert.deepEqual(merged.sendButton, ['button.custom-send']);
    assert.ok(Array.isArray(merged.editor) && merged.editor.length > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

await test('adapter stream: parallel multi-tab concurrency + fast-fail Auth/Captcha + instant Rate-limit failover', async () => {
  const { adapter } = makeAdapter();
  adapter.stalledModes.clear();

  // 1. Two parallel adapter.stream() calls must execute concurrently (not serialized!)
  let active = 0;
  let peakActive = 0;
  adapter.runTurn = async ({ prompt }) => {
    active += 1;
    peakActive = Math.max(peakActive, active);
    await new Promise(r => setTimeout(r, 90));
    active -= 1;
    return `OK:${prompt.slice(-4)}`;
  };
  await Promise.all([
    collectStream(adapter.stream({
      provider: 'gemini-web-edge',
      model: 'gemini-web-hydrogen',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TabA' }] }],
    })),
    collectStream(adapter.stream({
      provider: 'gemini-web-edge',
      model: 'gemini-web-hydrogen',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'TabB' }] }],
    })),
  ]);
  assert.equal(peakActive, 2, 'Parallel adapter.stream calls must overlap concurrently');

  // 2. GEMINI_WEB_AUTH_REQUIRED fails fast on attempt #1 (0 retries!)
  let authCalls = 0;
  adapter.runTurn = async () => {
    authCalls += 1;
    const err = new Error('Signed out');
    err.code = 'GEMINI_WEB_AUTH_REQUIRED';
    throw err;
  };
  const authEvents = await collectStream(adapter.stream({
    provider: 'gemini-web-edge',
    model: 'gemini-web-hydrogen',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Check auth' }] }],
  }));
  assert.equal(authCalls, 1, 'Auth wall must fail fast without retrying');
  assert.equal(authEvents.at(-1).chunk.reason.failure.code, 'GEMINI_WEB_AUTH_REQUIRED');

  // 3. GEMINI_WEB_RATE_LIMITED on Carbon immediately trips circuit breaker & fails over to hydrogen:high
  const rateModes = [];
  adapter.runTurn = async ({ mode, thinking }) => {
    rateModes.push(`${mode}:${thinking}`);
    if (mode === 'carbon') {
      const err = new Error('Quota reached');
      err.code = 'GEMINI_WEB_RATE_LIMITED';
      throw err;
    }
    return 'RECOVERED_ON_HYDROGEN';
  };
  const rateEvents = await collectStream(adapter.stream({
    provider: 'gemini-web-edge',
    model: 'gemini-web-carbon',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Deep query' }] }],
  }));
  assert.deepEqual(rateModes, ['carbon:medium', 'hydrogen:high']);
  const recovered = rateEvents.find(e => e.chunk.type === 'block-end' && e.chunk.block.type === 'text');
  assert.equal(recovered.chunk.block.text, 'RECOVERED_ON_HYDROGEN');
  adapter.stalledModes.clear();
});

await test('BG3 protobuf headers & SAPISIDHASH signing', () => {
  assert.deepEqual([...encodeVarint(0)], [0]);
  assert.deepEqual([...encodeVarint(300)], [0xac, 0x02]);
  const hdrs = buildExtHeaders({
    bl: 'boq_gemini-web-uiserver_20261216.01_p0',
    turnId: '11111111-2222-3333-4444-555555555555',
    locale: 'zh-CN',
    timezone: 'Asia/Shanghai',
    modeCategoryNum: 8,
    thinkingLevelNum: 2,
    modeId: '95a4c0abcba24364',
  });
  const ext525Buf = Buffer.from(hdrs['x-goog-ext-525001261-bin'], 'base64');
  assert.ok(ext525Buf.includes(Buffer.from('95a4c0abcba24364', 'utf8')));
  assert.ok(ext525Buf.includes(Buffer.from('Asia/Shanghai', 'utf8')));
  assert.ok(hdrs['x-goog-ext-525005358-bin'].length > 10);

  const auth = computeSapisidHash({
    SAPISID: 'sap_val',
    '__Secure-1PAPISID': 'p1_val',
    '__Secure-3PAPISID': 'p3_val',
  });
  assert.match(auth, /^SAPISIDHASH \d+_[0-9a-f]{40} SAPISID1PHASH \d+_[0-9a-f]{40} SAPISID3PHASH \d+_[0-9a-f]{40}$/);
});

await test('BG3 WIZ parser & Closure WebChannel length-prefixed UTF-8 frame parser', () => {
  const html = '<script nonce="abc">window.WIZ_global_data = {"cfb2h":"boq_test","SNlM0e":"xsrf:{}\\"" , "oPEP7c":"u@example.com"};</script>';
  const wiz = extractWizGlobalData(html);
  assert.equal(wiz.cfb2h, 'boq_test');
  assert.equal(wiz.oPEP7c, 'u@example.com');

  const f1 = JSON.stringify([[1, [['noop']]]]);
  const f2 = JSON.stringify([[2, [{ event: { payloadJson: '{"text":"你好，世界！🚀"}' } }]]]);
  const wire = `${f1.length}\n${f1}${f2.length}\n${f2}`;
  // Feed split across 2 arbitrary chunks (cutting inside CJK body)
  const cutIdx = f1.length + 6;
  const step1 = parseWebChannelFrames(wire.slice(0, cutIdx));
  assert.equal(step1.frames.length, 1);
  assert.deepEqual(step1.frames[0], JSON.parse(f1));
  const step2 = parseWebChannelFrames(step1.rest + wire.slice(cutIdx));
  assert.equal(step2.frames.length, 1);
  assert.deepEqual(step2.frames[0], JSON.parse(f2));
  assert.equal(step2.rest, '');
});

await test('BG3 model & feature routing: /agent sessions route via REMY (preserving Neon/Carbon thinking), /app sessions fall back to chat', () => {
  const mockSession = {
    wiz: { agentSupported: true },
    availableModels: [
      { id: '1d44b34bcaa1c04d', title: '自动', modeCategoryNum: 6, modeCategoryEnum: 'MODE_CATEGORY_FLASH_LITE' },
      { id: '56fdd199312815e2', title: '4 Hydrogen', modeCategoryNum: 1, modeCategoryEnum: 'MODE_CATEGORY_FAST' },
      { id: '797f3d0293f288ad', title: 'Neon', modeCategoryNum: 3, modeCategoryEnum: 'MODE_CATEGORY_PRO' },
      { id: '95a4c0abcba24364', title: 'Carbon', modeCategoryNum: 8, modeCategoryEnum: 'MODE_CATEGORY_ULTRA' },
    ],
  };

  const carbon = resolveBg3ModelAndFeature({ mode: 'carbon', thinking: 'high', hasTools: true, session: mockSession });
  assert.equal(carbon.modeId, '95a4c0abcba24364');
  assert.equal(carbon.modeCategoryEnum, 'MODE_CATEGORY_ULTRA');
  assert.equal(carbon.isAgentChat, true);
  assert.equal(carbon.featureEnum, 'FEATURE_MODE_REMY');
  assert.equal(carbon.thinkingEnum, 'THINKING_LEVEL_EXTENDED');
  assert.equal(carbon.thinkingNum, 2);

  const neon = resolveBg3ModelAndFeature({ mode: 'neon', thinking: 'medium', hasTools: true, session: mockSession });
  assert.equal(neon.modeId, '797f3d0293f288ad');
  assert.equal(neon.isAgentChat, true);
  assert.equal(neon.featureEnum, 'FEATURE_MODE_REMY');
  assert.equal(neon.thinkingEnum, 'THINKING_LEVEL_MEDIUM');
  assert.equal(neon.thinkingNum, 4);

  const appOnlySession = { ...mockSession, wiz: { agentSupported: false } };
  const neonChat = resolveBg3ModelAndFeature({ mode: 'neon', thinking: 'high', session: appOnlySession });
  assert.equal(neonChat.isAgentChat, false);
  assert.equal(neonChat.featureEnum, '');

  const auto = resolveBg3ModelAndFeature({ mode: 'auto', thinking: 'high', session: mockSession });
  assert.equal(auto.thinkingEnum, 'THINKING_LEVEL_UNSPECIFIED');
  assert.equal(auto.thinkingNum, 0);
});

await test('BG3 event snapshot: strips ?code_reference/?code_stdout scratchpads, extracts REMY thoughts & suppresses interim boilerplate', () => {
  const scratchpadReply = [
    '```python?code_reference&code_event_index=1',
    'print(17 * 23)',
    '```',
    '```text?code_stdout&code_event_index=1',
    '391',
    '```',
    '{"tool_calls":[{"name":"read","arguments":{"file_path":"D:/test.txt"}}]}',
  ].join('\n');

  const snap = extractBg3EventSnapshot({
    data: {
      generate: {
        phase: 'COMPLETED',
        conversationId: 'c_abc123',
        turn: {
          response: {
            modelAttributionName: '4 Carbon 深度思考',
            modelResponses: [
              {
                responseId: 'r_1',
                markdownResponse: scratchpadReply,
                thoughtSteps: [{ thoughtHeader: 'Checking file', thoughtBody: 'Need to call read tool.' }],
              },
            ],
            statusUpdateResponses: [
              { remyProcessingState: { modelThoughtSummary: 'Planning client tool invocation' } },
            ],
          },
        },
      },
    },
  });

  assert.equal(snap.conversationId, 'c_abc123');
  assert.equal(snap.modelAttributionName, '4 Carbon 深度思考');
  assert.equal(snap.text, '{"tool_calls":[{"name":"read","arguments":{"file_path":"D:/test.txt"}}]}');
  assert.ok(snap.thoughts.includes('Checking file'));
  assert.ok(snap.thoughts.includes('Planning client tool invocation'));
  const parsedCalls = extractToolCalls(snap.text, new Set(['read']));
  assert.equal(parsedCalls.length, 1);
  assert.equal(parsedCalls[0].name, 'read');

  // Interim canned boilerplate while still STREAMING must be suppressed
  const interim = extractBg3EventSnapshot({
    data: {
      generate: {
        phase: 'STREAMING',
        turn: {
          response: {
            finalResponse: false,
            modelResponses: [{ markdownResponse: "I'm having a hard time fulfilling your request. Can I help you with something else instead?" }],
          },
        },
      },
    },
  });
  assert.equal(interim.text, '');

  // REMY local file link grounding rewrite must unwrap cleanly back to local path
  const remyLink = extractBg3EventSnapshot({
    data: {
      generate: {
        phase: 'COMPLETED',
        turn: {
          response: {
            modelResponses: [
              {
                markdownResponse:
                  'See [package.json:2–8](<https://www.google.com/search?q=D:/workspace/demo/package.json%23L2-L8>).',
              },
            ],
          },
        },
      },
    },
  });
  assert.equal(
    remyLink.text,
    'See [package.json:2–8](<D:/workspace/demo/package.json#L2-L8>).',
  );
});

await test('adapter v2.0.0: Carbon Ultra badge, hasTools forwarded, dynamic loginCommandHint & cross-platform browser locator', async () => {
  const { adapter } = makeAdapter();
  const models = await adapter.listModels('gemini-web-edge');
  const carbonModel = models.find(m => m.id === 'gemini-web-carbon');
  assert.equal(carbonModel?.badge?.tone, 'info');

  let receivedHasTools = null;
  adapter.runTurn = async ({ hasTools }) => {
    receivedHasTools = hasTools;
    return 'Done.';
  };
  await collectStream(adapter.stream({
    provider: 'gemini-web-edge',
    model: 'gemini-web-carbon',
    tools: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
  }));
  assert.equal(receivedHasTools, true);

  const hint = loginCommandHint();
  assert.match(hint, /^node .*start-gemini-edge\.mjs"? --login$/);
  assert.ok(edgeProfileDir('/tmp/custom-gemini-profile').endsWith('custom-gemini-profile'));
  const browser = findBrowser();
  assert.equal(fs.existsSync(browser), true);
});

await test('v2.0.1 anti-risk hardening: UA/Sec-CH-UA alignment, BG3 concurrency/jitter, and GzXR5e delete throttle', async () => {
  // 1. Headless UA stripping + Edge Client Hints alignment
  const stripped = normalizeBrowserUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 HeadlessEdg/159.0.0.0',
  );
  assert.equal(stripped.includes('Headless'), false);
  assert.equal(stripped.includes('Chrome/159.0.0.0'), true);
  assert.equal(stripped.includes('Edg/159.0.0.0'), true);

  const fp = resolveBrowserFingerprint({ userAgent: stripped, secChUa: '"HeadlessChrome";v="159"' });
  assert.match(fp.secChUa, /^"Microsoft Edge";v="159", "Chromium";v="159"/);
  assert.equal(fp.secChUaPlatform, '"Windows"');
  assert.equal(fp.secChUaMobile, '?0');

  // 2. Sec-Fetch-Site & Client Hints headers across navigate, same-origin RPC, and same-site WebChannel
  assert.equal(computeSecFetchSite('https://gemini.google.com', 'https://gemini.google.com/_/BardChatUi/data/batchexecute'), 'same-origin');
  assert.equal(computeSecFetchSite('https://gemini.google.com', 'https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream'), 'same-site');
  assert.equal(computeSecFetchSite('https://gemini.google.com', 'https://example.org/foo'), 'cross-site');

  const navHeaders = buildBrowserHeaders('https://gemini.google.com/agent', {
    browserProfile: fp,
    fetchMode: 'navigate',
  });
  assert.equal(navHeaders['Sec-Fetch-Site'], 'none');
  assert.equal(navHeaders['Sec-Fetch-Mode'], 'navigate');
  assert.equal(navHeaders['Sec-Fetch-Dest'], 'document');
  assert.equal(navHeaders['Sec-CH-UA'], fp.secChUa);

  const streamHeaders = buildBrowserHeaders('https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream', {
    browserProfile: fp,
    fetchMode: 'cors',
    referer: 'https://gemini.google.com/agent',
    locale: 'zh-CN',
  });
  assert.equal(streamHeaders['Sec-Fetch-Site'], 'same-site');
  assert.equal(streamHeaders['Sec-Fetch-Mode'], 'cors');
  assert.equal(streamHeaders['Sec-Fetch-Dest'], 'empty');
  assert.equal(streamHeaders['Accept-Language'], 'zh-CN,zh;q=0.9,en;q=0.8');

  // 3. BG3 concurrency cap & jitter bounds
  assert.equal(DEFAULT_BG3_MAX_CONCURRENCY, 2);
  assert.equal(computeJitteredStaggerMs(0, 800), 0);
  for (let i = 0; i < 20; i++) {
    const j = computeJitteredStaggerMs(1400, 800);
    assert.ok(j >= 1400 && j <= 2200, `jitter out of range: ${j}`);
  }

  // 4. GzXR5e delete queue deduplication, spacing, and 429 rate-limit backoff
  const fakeSession = { cookies: { '__Secure-1PSID': 'x' }, wiz: { snlm0e: 'at_tok' } };
  const deletedLog = [];
  const execOk = async cid => {
    deletedLog.push({ cid, at: Date.now() });
    return { ok: true, status: 200 };
  };
  scheduleConversationDelete('c_dup1', fakeSession, { delayMs: 25, minIntervalMs: 45, jitterMs: 0, executor: execOk });
  scheduleConversationDelete('c_dup1', fakeSession, { delayMs: 25, minIntervalMs: 45, jitterMs: 0, executor: execOk });
  scheduleConversationDelete('c_second', fakeSession, { delayMs: 25, minIntervalMs: 45, jitterMs: 0, executor: execOk });
  await new Promise(r => setTimeout(r, 220));
  assert.deepEqual(deletedLog.map(x => x.cid), ['c_dup1', 'c_second']);
  assert.ok(deletedLog[1].at - deletedLog[0].at >= 35, 'second delete must respect minIntervalMs spacing');

  // Verify 429 backoff clears remaining queued deletions instead of hammering batchexecute
  const rateLimitCalls = [];
  const exec429 = async cid => {
    rateLimitCalls.push(cid);
    return { ok: false, status: 429 };
  };
  scheduleConversationDelete('c_rl_1', fakeSession, { delayMs: 15, minIntervalMs: 20, jitterMs: 0, executor: exec429 });
  scheduleConversationDelete('c_rl_2', fakeSession, { delayMs: 15, minIntervalMs: 20, jitterMs: 0, executor: exec429 });
  await new Promise(r => setTimeout(r, 120));
  assert.deepEqual(rateLimitCalls, ['c_rl_1']);
});

await test('v2.1.0 multimodal: Scotty resumable upload, 6h SHA-256 blob cache, DSH attachments store & 10-image window', async () => {
  clearScottyBlobCache();
  // Minimal valid 1x1 PNG bytes
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  );
  assert.equal(sniffMediaMime(png1x1), 'image/png');
  assert.equal(sniffMediaMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(sniffMediaMime(Buffer.from('%PDF-1.7\n')), 'application/pdf');
  assert.equal(inferBg3FileType('image/png', 'chart.png'), 'FILE_TYPE_IMAGE');
  assert.equal(inferBg3FileType('application/pdf', 'doc.pdf'), 'FILE_TYPE_PDF');

  // Verify two-step Scotty resumable upload + SHA-256 dedup cache
  let scottyHttpCalls = 0;
  const fakeScottyReq = async (url, opts) => {
    scottyHttpCalls += 1;
    if (opts.headers['X-Goog-Upload-Command'] === 'start') {
      assert.equal(url, 'https://push.clients6.google.com/upload/');
      assert.equal(opts.headers['Push-ID'], 'feeds/mcudyrk2a4khkz');
      assert.equal(opts.headers['X-Tenant-Id'], 'bard-storage');
      assert.equal(opts.headers['X-Goog-Upload-Header-Content-Type'], 'image/png');
      return {
        status: 200,
        headers: { 'x-goog-upload-url': 'https://push.clients6.google.com/upload/?upload_id=up_123' },
        body: '',
      };
    }
    assert.equal(opts.headers['X-Goog-Upload-Command'], 'upload, finalize');
    assert.equal(Buffer.isBuffer(opts.body), true);
    assert.equal(opts.body.length, png1x1.length);
    return {
      status: 200,
      headers: { 'x-goog-upload-status': 'final', 'x-goog-upload-header-blob-id': 'scotty_blob_abc999' },
      body: '',
    };
  };

  const session = {
    cookies: { '__Secure-1PSID': 'psid_1', SAPISID: 'sap_1' },
    wiz: { email: 'demo@example.com', gaiaId: '1001', locale: 'zh-CN', agentSupported: true },
  };
  const blob1 = await uploadScottyBlob({ data: png1x1, mimeType: 'image/png', session, requestFn: fakeScottyReq });
  assert.equal(blob1, 'scotty_blob_abc999');
  assert.equal(scottyHttpCalls, 2);

  // Second upload of identical bytes for same account hits cache -> 0 extra HTTP requests!
  const atts = await uploadMediaAttachments(
    [{ data: png1x1, mimeType: 'image/png', filename: 'kline.png' }],
    session,
    { requestFn: fakeScottyReq },
  );
  assert.equal(scottyHttpCalls, 2);
  assert.deepEqual(atts, [
    {
      name: 'kline.png',
      blob: { fileType: 'FILE_TYPE_IMAGE', mimeType: 'image/png', blobId: 'scotty_blob_abc999' },
    },
  ]);

  // Verify DSH adapter advertises ['text', 'image'] & resolves Cordis `attachments.readImage` + 10-image window
  let registered = null;
  const fakeCtx = {
    logger: { info() {}, warn() {}, error() {} },
    attachments: {
      async readImage(ref) {
        return { ref, data: new Uint8Array(png1x1) };
      },
    },
    llm: {
      registerAdapter(_p, adapter) {
        registered = adapter;
        return () => {};
      },
    },
    effect() {},
  };
  applyProvider(fakeCtx);
  const listed = await registered.listModels('gemini-web-edge');
  assert.deepEqual(listed[0].inputModalities, ['text', 'image']);
  const resolvedModel = await registered.resolveModel('gemini-web-edge', 'gemini-web-carbon');
  assert.deepEqual(resolvedModel.inputModalities, ['text', 'image']);

  // Build 12 image blocks + 1 offloaded historical image -> newest 10 kept, oldest 2 windowed out
  const twelveImageBlocks = Array.from({ length: 12 }, (_, idx) => ({
    type: 'image',
    attachment: {
      attachmentId: `att_${idx + 1}`,
      mediaType: 'image/png',
      bytes: png1x1.length,
      name: `shot_${idx + 1}.png`,
    },
  }));
  let capturedTurnOpts = null;
  registered.runTurn = async opts => {
    capturedTurnOpts = opts;
    return 'Read all charts.';
  };
  await collectStream(
    registered.stream({
      provider: 'gemini-web-edge',
      model: 'gemini-web-hydrogen',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', offloaded: true },
            ...twelveImageBlocks,
            { type: 'text', text: 'Analyze these charts' },
          ],
        },
      ],
    }),
  );
  assert.equal(capturedTurnOpts.mediaItems.length, 10);
  assert.equal(capturedTurnOpts.mediaItems[0].filename, 'shot_3.png');
  assert.equal(capturedTurnOpts.mediaItems[9].filename, 'shot_12.png');
  assert.match(capturedTurnOpts.prompt, /\[此历史图像已由 DSH 卸载/);
  assert.match(capturedTurnOpts.prompt, /\[Earlier Image omitted due to 10-attachment per-turn limit\]/);
  assert.match(capturedTurnOpts.prompt, /\[Attached Image #1: shot_3\.png\]/);
  assert.match(capturedTurnOpts.prompt, /\[Attached Image #10: shot_12\.png\]/);

  // Image-only user message (no accompanying text) must not trigger EMPTY_PROMPT
  const imgOnly = await compilePromptWithMedia({
    messages: [{ role: 'user', content: [{ type: 'image', data: png1x1.toString('base64'), mimeType: 'image/png' }] }],
  });
  assert.equal(imgOnly.mediaItems.length, 1);
  assert.equal(imgOnly.prompt, '[Attached Image #1: image_1.png]');
});

console.log(`=== ALL ${passed} SELF-TESTS PASSED ===`);
