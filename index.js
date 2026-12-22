// DSH host plugin: Gemini Web (Edge) LLM provider.
// Registers an independent LlmAdapter route that drives the signed-in Gemini web
// page through a warm shared headless Edge browser (no API key needed), streaming
// live text & reasoning deltas to the DSH UI.
import { runGemini } from './scripts/gemini-web.mjs';
import { sanitizeLcs } from './scripts/sanitize.mjs';
import { renderTools, extractToolCalls, makeCallId, isBlockedToolName } from './scripts/tools.mjs';
import {
  sniffMediaMime,
  extensionForMime,
  MAX_MEDIA_UPLOAD_BYTES,
  MAX_ATTACHMENTS_PER_TURN,
} from './scripts/gemini-bg3.mjs';

const PROVIDER_ID = 'gemini-web-edge';
const TARGET_MAX_IMAGE_BYTES = 18 * 1024 * 1024;

/** Gemini web modes, in recommended / ascending reasoning order. */
const MODES = [
  {
    id: 'gemini-web-hydrogen',
    mode: 'hydrogen',
    name: 'Gemini Web · Hydrogen',
    description: '4 Hydrogen：轻量高速、低延迟日常主力（支持低/中/高思考等级）。',
    badge: {
      text: { en: 'Fast · Recommended', zh: '高速 · 日常主力' },
      tone: 'success',
    },
  },
  {
    id: 'gemini-web-auto',
    mode: 'auto',
    name: 'Gemini Web · 自动',
    description: '自动模式：服务端按任务复杂度自动路由（无思考等级可选）。',
  },
  {
    id: 'gemini-web-neon',
    mode: 'neon',
    name: 'Gemini Web · Neon',
    description: '4 Neon：深度推理与综合分析（支持低/中/高思考等级）。',
  },
  {
    id: 'gemini-web-carbon',
    mode: 'carbon',
    name: 'Gemini Web · Carbon',
    description: '4 Carbon：Google AI Ultra 旗舰深度思考模型（BG3 WebChannel 直连，支持低/中/高思考等级与并发流式输出）。',
    badge: {
      text: { en: 'Ultra · Deep Think', zh: '旗舰 · 深度思考' },
      tone: 'info',
    },
  },
];

const MODE_BY_ID = new Map(MODES.map(entry => [entry.id, entry]));
const DEFAULT_MODEL = 'gemini-web-hydrogen';

const EFFORTS = [
  { id: 'low', name: '低', description: '快速、高效' },
  { id: 'medium', name: '中', description: '深度适中' },
  { id: 'high', name: '高', description: '超级详尽' },
];

// Page-level throttle notices are short canned lines, not real model answers.
const TRANSIENT_TEXT = /encountering an error|遇到(了)?错误|出错了|try again|再试一次|trouble (connecting|responding)/i;
const isTransientPageText = text => text.length <= 300 && TRANSIENT_TEXT.test(text);

// Generic meta/refusal lines occasionally emitted when tools are declared.
const OFF_PROTOCOL_TEXT = /我只是一个(?:语言模型|AI|人工智能)|理解不了这个问题|没法帮上忙|无法帮上忙|帮不上忙|go against my guidelines|just a language model|当前模型通道未透传本地工具|having a hard time fulfilling|help(?:ing)? you with something else|I(?:'m| am) (?:sorry|afraid),?\s*(?:but\s+)?I\s+(?:can't|cannot|am unable to)(?!\s+help\s+but\b)|I\s+(?:can't|cannot|won't be able to|am unable to)\s+(?:help|assist)(?!\s+but\b)|unable to (?:help|assist) with (?:that|this)/i;
const isOffProtocol = text => text.length <= 1200 && OFF_PROTOCOL_TEXT.test(text);

const TRANSIENT_ERROR = /timed out while|could not|did not open|Edge closed|deadline exceeded|CDP connection closed|No Gemini response|Gemini conversation changed|Gemini draft changed|Gemini composer rejected|Edge CDP command failed/i;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 6_000;
const FALLBACK_DELAY_MS = 1_000;

// Mode-aware first-token stall budgets: working turns emit first text within 7–24s
// even on 120KB PTC prompts. Detect blackholed Carbon/Neon requests in 35s and
// immediately fail over to Hydrogen (high) with a 30-minute circuit breaker so
// multi-step sessions pinned to Carbon do not stall on every step.
const FIRST_OUTPUT_FAST_MS = 65_000;
const FIRST_OUTPUT_DEEP_MS = 75_000;
const FIRST_OUTPUT_AUX_MS = 55_000;
const MODE_CIRCUIT_BREAKER_MS = 30 * 60_000;
const STALLED_MODES_KEY = Symbol.for('dsh.gemini-web-edge.stalledModes.v1');
const sharedStalledModes = (globalThis[STALLED_MODES_KEY] ??= new Map());
const MAX_STALL_ATTEMPTS = 2;
const STALL_CODES = new Set(['GEMINI_WEB_STALLED', 'GEMINI_WEB_TIMEOUT']);
const FAST_FAIL_CODES = new Set([
  'GEMINI_WEB_AUTH_REQUIRED',
  'GEMINI_WEB_CAPTCHA_BLOCKED',
  'GEMINI_WEB_IMAGE_UNAVAILABLE',
  'GEMINI_WEB_INVALID_MEDIA',
  'GEMINI_WEB_MEDIA_TOO_LARGE',
]);
const ATTEMPT_TIMEOUT_MS = 240_000;
const ATTEMPT_ABORT_MS = ATTEMPT_TIMEOUT_MS + 60_000;
const MAX_PROMPT_CHARS = 750_000;
const LIVE_TAIL_GUARD_CHARS = 16;

export const name = 'llm-gemini-web-edge';
export const inject = {
  llm: { required: true },
  attachments: { required: false },
};

// History poisoning guard applied ONLY to plain-text blocks of assistant turns.
function isPoisonedAssistantText(text) {
  const t = String(text ?? '').trim();
  if (!t) return true;
  if (t.length <= 1200 && OFF_PROTOCOL_TEXT.test(t)) return true;
  // Raw tool-call JSON left as a plain text answer by an older adapter version.
  if (/^\s*\{/.test(t) && /"tool_calls"\s*:/.test(t)) return true;
  return false;
}

function blocksToText(blocks, { isAssistant = false } = {}) {
  const parts = [];
  const toolCalls = [];
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      if (isAssistant && isPoisonedAssistantText(block.text)) continue;
      if (block.text.trim()) parts.push(block.text);
    } else if (block?.type === 'tool-call' && typeof block.name === 'string') {
      let parsedArgs = {};
      if (typeof block.arguments === 'string' && block.arguments.trim()) {
        try { parsedArgs = JSON.parse(block.arguments); } catch { parsedArgs = { _raw: block.arguments }; }
      } else if (block.arguments && typeof block.arguments === 'object') {
        parsedArgs = block.arguments;
      }
      toolCalls.push({ name: block.name, arguments: parsedArgs });
    } else if (block?.type === 'file' || block?.type === 'image') {
      parts.push('[attachment]');
    }
  }
  if (toolCalls.length > 0) {
    // Replay historical tool calls in the exact JSON protocol format we ask the
    // model to produce so multi-step sessions reinforce valid JSON few-shot examples.
    parts.push(JSON.stringify({ tool_calls: toolCalls }));
  }
  return parts.join('\n').trim();
}

// Restore control characters that leaked from single-backslash Windows paths.
function sanitizeControlChars(text) {
  const src = String(text ?? '');
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const code = ch.charCodeAt(0);
    if (code === 0x0d) {
      if (src[i + 1] === '\n') continue; // CRLF -> LF
      out += '\\r';
      continue;
    }
    if (code === 0x0c) { out += '\\f'; continue; }
    if (code === 0x0b) { out += '\\v'; continue; }
    if (code < 0x20 && code !== 0x0a && code !== 0x09) continue;
    out += ch;
  }
  return out;
}

function decodeInlineMediaBuffer(raw, fallbackMime = '') {
  if (Buffer.isBuffer(raw)) {
    return { buf: raw, mimeHint: fallbackMime };
  }
  if (raw instanceof Uint8Array) {
    return { buf: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength), mimeHint: fallbackMime };
  }
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s) return null;
  let mimeHint = fallbackMime;
  if (s.startsWith('data:')) {
    const comma = s.indexOf(',');
    if (comma < 0) return null;
    const meta = s.slice(5, comma);
    const payload = s.slice(comma + 1);
    const semi = meta.split(';');
    if (semi[0] && semi[0].includes('/')) mimeHint = semi[0].trim().toLowerCase();
    if (semi.some(p => p.trim().toLowerCase() === 'base64')) {
      s = payload.replace(/\s+/g, '');
    } else {
      return { buf: Buffer.from(decodeURIComponent(payload), 'utf8'), mimeHint };
    }
  } else {
    s = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4 !== 0) s += '=';
  }
  try {
    const buf = Buffer.from(s, 'base64');
    return buf.length > 0 ? { buf, mimeHint } : null;
  } catch {
    return null;
  }
}

async function resolveBlockMedia(block, { readImage = null, signal = null, skipBinary = false } = {}) {
  if (!block || (block.type !== 'image' && block.type !== 'file')) return null;
  if (block.offloaded === true) {
    return { kind: 'placeholder', text: '[此历史图像已由 DSH 卸载，本次未重复发送像素]' };
  }
  if (skipBinary) {
    return { kind: 'placeholder', text: '[attachment]' };
  }

  // 1. DSH standard ImageBlock (`block.attachment` resolved via Cordis `attachments` store)
  if (block.type === 'image' && block.attachment && typeof block.attachment.attachmentId === 'string') {
    if (typeof readImage !== 'function') {
      const err = new Error('宿主附件服务不可用，无法读取图片字节（GEMINI_WEB_IMAGE_UNAVAILABLE）。');
      err.code = 'GEMINI_WEB_IMAGE_UNAVAILABLE';
      throw err;
    }
    const stored = await readImage(block.attachment, signal);
    const rawBytes = stored?.data;
    if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength === 0) {
      const err = new Error('DSH 附件服务返回了空图像数据（GEMINI_WEB_INVALID_MEDIA）。');
      err.code = 'GEMINI_WEB_INVALID_MEDIA';
      throw err;
    }
    const buf = Buffer.isBuffer(rawBytes)
      ? rawBytes
      : Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    if (buf.length > MAX_MEDIA_UPLOAD_BYTES) {
      const err = new Error(`图像大小（${buf.length} 字节）超出 20 MB 上传上限。`);
      err.code = 'GEMINI_WEB_MEDIA_TOO_LARGE';
      throw err;
    }
    const mimeType = sniffMediaMime(buf, stored?.ref?.mediaType || block.attachment.mediaType || 'image/png');
    if (!mimeType) {
      const err = new Error(`不支持的图像格式：${block.attachment.mediaType || 'unknown'}。`);
      err.code = 'GEMINI_WEB_INVALID_MEDIA';
      throw err;
    }
    return {
      kind: 'media',
      data: buf,
      mimeType,
      filenameHint: block.attachment.name || block.attachment.filename || '',
    };
  }

  // 2. Direct inline image / base64 / data URI (SDK callers & unit tests)
  const inlineCandidate =
    block.data ??
    (typeof block.image_url === 'string' ? block.image_url : block.image_url?.url) ??
    block.url ??
    block.file_data ??
    null;
  if (inlineCandidate !== null && inlineCandidate !== undefined) {
    const hint = String(block.mimeType || block.mediaType || block.mime_type || '').trim();
    const decoded = decodeInlineMediaBuffer(inlineCandidate, hint);
    if (decoded && decoded.buf.length > 0) {
      if (decoded.buf.length > MAX_MEDIA_UPLOAD_BYTES) {
        const err = new Error(`附件大小（${decoded.buf.length} 字节）超出 20 MB 上传上限。`);
        err.code = 'GEMINI_WEB_MEDIA_TOO_LARGE';
        throw err;
      }
      const mimeType = sniffMediaMime(decoded.buf, decoded.mimeHint, { allowPdf: true });
      if (mimeType) {
        return {
          kind: 'media',
          data: decoded.buf,
          mimeType,
          filenameHint: String(block.filename || block.name || '').trim(),
        };
      }
    }
  }

  return { kind: 'placeholder', text: '[attachment]' };
}

function assemblePromptFromSections(sections, { toolBlock, lastWasToolError }) {
  if (sections.length === 0) return '';
  if (sections.length === 1 && sections[0].role === 'user') return sanitizeControlChars(sections[0].text);
  if (sections.length <= 2 && sections[0].role === 'system' && sections[1].role === 'user') {
    return sanitizeControlChars(`${sections[0].text}\n\n${sections[1].text}`);
  }
  const label = role => role.charAt(0).toUpperCase() + role.slice(1);
  let built = `${sections.map(s => `[${label(s.role)}]\n${s.text}`).join('\n\n')}\n\nRespond to the last message as the assistant.`;
  if (lastWasToolError) {
    built += '\n\n[Note] The most recent tool call failed (see the [TOOL ERROR] result right above). Do not repeat it with identical arguments: fix the arguments or pick a different tool, then continue the task.';
  }
  if (toolBlock) {
    built += '\n\n[Tool protocol reminder] When a tool is needed, answer with a single JSON object {"tool_calls":[{"name":"TOOL_NAME","arguments":{...}}]} and no surrounding text. After a tool result arrives, continue from it or give the final plain-text answer. If a tool result starts with [TOOL ERROR], review the arguments and adjust the call (for example, to list a directory call glob with "**/*", not "" or "/") or choose a different tool.';
  }
  return sanitizeControlChars(built);
}

export function buildPrompt(options) {
  const sections = [];
  const systemText = typeof options.system === 'string' ? options.system.trim() : '';
  const isAuxPurpose = typeof options.purpose === 'string' && options.purpose.length > 0;
  const toolBlock = isAuxPurpose ? '' : renderTools(options.tools);
  if (systemText || toolBlock) {
    const parts = [];
    if (systemText) parts.push(sanitizeLcs(systemText));
    if (toolBlock) parts.push(toolBlock);
    sections.push({ role: 'system', text: parts.join('\n\n') });
  }
  const history = options.messages ?? [];
  const toolNameByCallId = new Map();
  for (const msg of history) {
    if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
          toolNameByCallId.set(block.id, block.name);
        }
      }
    }
  }

  let lastWasToolError = false;
  for (const message of history) {
    const isAssistant = message.role === 'assistant';
    const text = blocksToText(message.content, { isAssistant });
    if (!text) continue;
    let role = message.role;
    if (role === 'developer') role = 'system';
    if (isAssistant) {
      lastWasToolError = false;
    }
    if (role === 'tool') {
      const callId = message.toolCallId ?? 'unknown';
      const toolName = toolNameByCallId.get(callId);
      role = toolName ? `tool result: ${toolName} (${callId})` : `tool result (${callId})`;
      if (message.isError === true) lastWasToolError = true;
      sections.push({ role, text: message.isError === true ? `[TOOL ERROR] ${text}` : text });
      continue;
    }
    if (!isAssistant) lastWasToolError = false;
    sections.push({ role, text: role === 'system' ? sanitizeLcs(text) : text });
  }
  return assemblePromptFromSections(sections, { toolBlock, lastWasToolError });
}

export async function compilePromptWithMedia(options, { readImage = null, signal = null } = {}) {
  const sections = [];
  const systemText = typeof options.system === 'string' ? options.system.trim() : '';
  const isAuxPurpose = typeof options.purpose === 'string' && options.purpose.length > 0;
  const skipBinary = options.purpose === 'compaction';
  const toolBlock = isAuxPurpose ? '' : renderTools(options.tools);
  if (systemText || toolBlock) {
    const parts = [];
    if (systemText) parts.push(sanitizeLcs(systemText));
    if (toolBlock) parts.push(toolBlock);
    sections.push({ role: 'system', tokens: [{ kind: 'text', text: parts.join('\n\n') }] });
  }

  const history = options.messages ?? [];
  const toolNameByCallId = new Map();
  for (const msg of history) {
    if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === 'tool-call' && typeof block.id === 'string' && typeof block.name === 'string') {
          toolNameByCallId.set(block.id, block.name);
        }
      }
    }
  }

  const discoveredMedia = []; // { slotObj, data, mimeType, filenameHint }
  let lastWasToolError = false;

  for (const message of history) {
    signal?.throwIfAborted?.();
    const isAssistant = message.role === 'assistant';
    const msgTokens = [];
    const toolCalls = [];

    for (const block of message.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        if (isAssistant && isPoisonedAssistantText(block.text)) continue;
        if (block.text.trim()) msgTokens.push({ kind: 'text', text: block.text });
      } else if (block?.type === 'tool-call' && typeof block.name === 'string') {
        let parsedArgs = {};
        if (typeof block.arguments === 'string' && block.arguments.trim()) {
          try { parsedArgs = JSON.parse(block.arguments); } catch { parsedArgs = { _raw: block.arguments }; }
        } else if (block.arguments && typeof block.arguments === 'object') {
          parsedArgs = block.arguments;
        }
        toolCalls.push({ name: block.name, arguments: parsedArgs });
      } else if (block?.type === 'image' || block?.type === 'file') {
        const resolved = await resolveBlockMedia(block, { readImage, signal, skipBinary });
        if (resolved?.kind === 'media') {
          const slotObj = { kind: 'media-slot', text: '[attachment]' };
          msgTokens.push(slotObj);
          discoveredMedia.push({
            slotObj,
            data: resolved.data,
            mimeType: resolved.mimeType,
            filenameHint: resolved.filenameHint,
          });
        } else if (resolved?.kind === 'placeholder') {
          msgTokens.push({ kind: 'text', text: resolved.text });
        }
      }
    }

    if (toolCalls.length > 0) {
      msgTokens.push({ kind: 'text', text: JSON.stringify({ tool_calls: toolCalls }) });
    }
    if (msgTokens.length === 0) continue;

    let role = message.role;
    if (role === 'developer') role = 'system';
    if (isAssistant) lastWasToolError = false;
    if (role === 'tool') {
      const callId = message.toolCallId ?? 'unknown';
      const toolName = toolNameByCallId.get(callId);
      role = toolName ? `tool result: ${toolName} (${callId})` : `tool result (${callId})`;
      if (message.isError === true) lastWasToolError = true;
      sections.push({ role, isToolError: message.isError === true, tokens: msgTokens });
      continue;
    }
    if (!isAssistant) lastWasToolError = false;
    sections.push({ role, isToolError: false, tokens: msgTokens });
  }

  // Window active attachments to the newest MAX_ATTACHMENTS_PER_TURN (10) items
  const cutoff = Math.max(0, discoveredMedia.length - MAX_ATTACHMENTS_PER_TURN);
  for (let i = 0; i < cutoff; i++) {
    discoveredMedia[i].slotObj.text = '[Earlier Image omitted due to 10-attachment per-turn limit]';
  }
  const activeSlice = discoveredMedia.slice(cutoff);
  const mediaItems = activeSlice.map((m, idx) => {
    const num = idx + 1;
    const isPdf = m.mimeType === 'application/pdf';
    const ext = extensionForMime(m.mimeType);
    const baseDefault = `${isPdf ? 'document' : 'image'}_${num}${ext}`;
    const filename = m.filenameHint
      ? (m.filenameHint.includes('.') ? m.filenameHint : `${m.filenameHint}${ext}`)
      : baseDefault;
    const tagLabel = isPdf ? 'Attached Document' : 'Attached Image';
    m.slotObj.text = `[${tagLabel} #${num}: ${filename}]`;
    return {
      data: m.data,
      mimeType: m.mimeType,
      filename,
    };
  });

  const renderedSections = [];
  for (const sec of sections) {
    const joined = sec.tokens.map(t => t.text).join('\n').trim();
    if (!joined) continue;
    const finalText = sec.isToolError
      ? `[TOOL ERROR] ${joined}`
      : sec.role === 'system'
        ? sanitizeLcs(joined)
        : joined;
    renderedSections.push({ role: sec.role, text: finalText });
  }

  const prompt = assemblePromptFromSections(renderedSections, { toolBlock, lastWasToolError });
  return { prompt, mediaItems };
}

function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}

function normalizeToolArguments(name, args) {
  if (name === 'glob' && args && typeof args === 'object') {
    const p = args.pattern;
    const blank = p === undefined || p === null || typeof p !== 'string' || p.trim() === '' || p === '/';
    if (blank) return { ...args, pattern: '**/*' };
  }
  return args;
}

function findPotentialToolJsonStart(text) {
  const fence = text.indexOf('```');
  const brace = text.search(/\{\s*"(?:tool_calls|toolCalls|calls|name)"/);
  const bareBrace = text.lastIndexOf('{');
  let cut = -1;
  for (const idx of [fence, brace]) {
    if (idx >= 0 && (cut < 0 || idx < cut)) cut = idx;
  }
  if (cut < 0 && bareBrace >= 0 && text.length - bareBrace < 240) {
    cut = bareBrace;
  }
  return cut;
}

function computeSafeLivePrefix(text, hasTools) {
  if (typeof text !== 'string' || !text) return '';
  if (/^\s*(?:\{|\[|```)/.test(text) || /"tool_calls"\s*:/.test(text)) return '';
  if (TRANSIENT_TEXT.test(text)) return '';
  if (!hasTools) {
    if (text.length < 96) return '';
    return text.slice(0, Math.max(0, text.length - LIVE_TAIL_GUARD_CHARS));
  }
  if (text.length < 340 || OFF_PROTOCOL_TEXT.test(text)) return '';
  const holdIdx = findPotentialToolJsonStart(text);
  const bounded = holdIdx >= 0 ? text.slice(0, holdIdx) : text;
  if (bounded.length <= LIVE_TAIL_GUARD_CHARS) return '';
  return bounded.slice(0, bounded.length - LIVE_TAIL_GUARD_CHARS);
}

function createProgressChannel() {
  const queue = [];
  let wake = null;
  let closed = false;
  return {
    push(item) {
      if (closed) return;
      queue.push(item);
      if (wake) { const fn = wake; wake = null; fn(); }
    },
    close() {
      closed = true;
      if (wake) { const fn = wake; wake = null; fn(); }
    },
    async next() {
      while (queue.length === 0 && !closed) {
        await new Promise(resolve => { wake = resolve; });
      }
      return queue.length > 0
        ? { done: false, value: queue.shift() }
        : { done: true, value: undefined };
    },
  };
}

class GeminiWebAdapter {
  constructor(provider, logger) {
    this.provider = provider;
    this.logger = logger;
    this.queue = Promise.resolve();
    this.stalledModes = sharedStalledModes;
    this.attachmentStore = null;
    // Seam for tests: replaced with a fake driver to exercise retry/stall paths.
    this.runTurn = runGemini;
  }

  setAttachmentStore(store) {
    this.attachmentStore = store ?? null;
  }

  async readImage(ref, signal) {
    if (!this.attachmentStore || typeof this.attachmentStore.readImage !== 'function') {
      const err = new Error('宿主附件服务不可用，无法读取图片字节（GEMINI_WEB_IMAGE_UNAVAILABLE）。');
      err.code = 'GEMINI_WEB_IMAGE_UNAVAILABLE';
      throw err;
    }
    return this.attachmentStore.readImage(ref, signal);
  }

  isModeCircuitOpen(mode) {
    const until = this.stalledModes.get(mode);
    if (!until) return false;
    if (Date.now() >= until) {
      this.stalledModes.delete(mode);
      return false;
    }
    return true;
  }

  tripModeCircuit(mode) {
    if (mode === 'carbon' || mode === 'neon') {
      this.stalledModes.set(mode, Date.now() + MODE_CIRCUIT_BREAKER_MS);
    }
  }

  providerInfo(provider) {
    return { id: provider, name: 'Gemini Web (Edge)' };
  }

  providerRetryPolicy() {
    return undefined;
  }

  imageRequestPricing() {
    return undefined;
  }

  imageRequestTarget(_provider, _model, image) {
    const bytes = Number(image?.bytes) || TARGET_MAX_IMAGE_BYTES;
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: TARGET_MAX_IMAGE_BYTES,
      imageTargetBytes: Math.min(bytes, TARGET_MAX_IMAGE_BYTES),
    };
  }

  async listModels(provider) {
    return MODES.map(entry => ({
      provider,
      id: entry.id,
      name: entry.name,
      description: entry.description,
      inputModalities: ['text', 'image'],
      ...(entry.badge ? { badge: entry.badge } : {}),
    }));
  }

  async resolveModel(provider, model) {
    const entry = MODE_BY_ID.get(model) ?? MODE_BY_ID.get(DEFAULT_MODEL);
    return {
      provider,
      // DSH LlmRuntime.normalizeModelInfo enforces resolved.id === model.
      id: model || entry.id,
      name: entry.name,
      description: entry.description,
      context: { contextWindow: 190_000 },
      defaultMaxTokens: 65_536,
      inputModalities: ['text', 'image'],
      reasoning: entry.mode === 'auto'
        ? undefined
        : { efforts: EFFORTS, defaultEffort: 'medium' },
    };
  }

  async prepareCall(provider, model) {
    const resolved = await this.resolveModel(provider, model);
    return { model: resolved, stream: options => this.stream({ ...options, model: resolved.id }) };
  }

  // Abort-aware in-process FIFO: a cancelled waiter rejects immediately instead of
  // blocking until an earlier long turn finishes, while keeping the queue intact.
  runSerialized(task, signal) {
    const previous = this.queue;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    this.queue = previous.then(() => gate, () => gate);
    return (async () => {
      if (signal?.aborted) {
        release();
        throw signal.reason ?? new Error('Aborted.');
      }
      await new Promise((resolve, reject) => {
        let settled = false;
        const onDone = () => {
          if (!settled) { settled = true; signal?.removeEventListener('abort', onAbort); resolve(); }
        };
        const onAbort = () => {
          if (!settled) { settled = true; reject(signal?.reason ?? new Error('Aborted.')); }
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        previous.then(onDone, onDone);
      }).catch(err => {
        release();
        throw err;
      });
      try {
        signal?.throwIfAborted?.();
        return await task();
      } finally {
        release();
      }
    })();
  }

  stream(options) {
    const self = this;
    return (async function* () {
      const entry = MODE_BY_ID.get(options.model) ?? MODE_BY_ID.get(DEFAULT_MODEL);
      const baseThinking = entry.mode === 'auto' || !options.reasoningEffort ? null : String(options.reasoningEffort);
      const isAuxPurpose = typeof options.purpose === 'string' && options.purpose.length > 0;

      const abortFromParent = new AbortController();
      const onAbort = () => abortFromParent.abort(options.signal?.reason ?? new Error('Aborted.'));
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener('abort', onAbort, { once: true });

      let nextBlockIndex = 0;
      let reasoningIndex = -1;
      let reasoningStarted = false;
      let reasoningClosed = false;
      let emittedThought = '';
      let latestThought = '';
      let textIndex = -1;
      let textStarted = false;
      let textClosed = false;
      let emittedText = '';

      try {
        const { prompt, mediaItems } = await compilePromptWithMedia(options, {
          readImage: (ref, sig) => self.readImage(ref, sig),
          signal: abortFromParent.signal,
        });
        if (!prompt) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'EMPTY_PROMPT', message: 'No text to send to Gemini.' } } };
          return;
        }
        if (prompt.length > MAX_PROMPT_CHARS) {
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'GEMINI_WEB_PROMPT_TOO_LARGE',
                message: `Gemini Web prompt is too large: ${prompt.length} chars (limit ${MAX_PROMPT_CHARS}). The Gemini web composer truncates huge prompts, so compact the conversation or start a new session.`,
              },
            },
          };
          return;
        }

        let answer = '';
        let lastError;
        let answered = false;
        let stallAttempts = 0;
        let failedAttempts = 0;
        let lastWasStall = false;
        let attemptPrompt = prompt;
        const attemptLog = [];
        const allowedToolNames = !isAuxPurpose && Array.isArray(options.tools)
          ? new Set(options.tools.filter(t => t && t.deferLoading !== true && !isBlockedToolName(t.name)).map(t => t.name))
          : null;
        const hasTools = allowedToolNames !== null && allowedToolNames.size > 0;
        const log = (level, message) => {
          try { self.logger?.[level]?.(message); } catch { /* logging must never break a turn */ }
        };

        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          if (attempt > 0) {
            const delayMs = lastWasStall ? FALLBACK_DELAY_MS : RETRY_DELAY_MS;
            await new Promise(resolve => {
              const t = setTimeout(resolve, delayMs);
              const stop = () => { clearTimeout(t); resolve(); };
              if (abortFromParent.signal.aborted) stop();
              else abortFromParent.signal.addEventListener('abort', stop, { once: true });
            });
          }
          abortFromParent.signal.throwIfAborted();

          // If Carbon/Neon stalled on Google's web backend (either earlier in this turn
          // or within the 30-minute circuit-breaker window), route directly to Hydrogen (high)
          // so multi-step sessions pinned to Carbon complete reliably instead of failing.
          let activeMode = entry.mode;
          let thinking = baseThinking;
          if ((activeMode === 'carbon' || activeMode === 'neon') && (lastWasStall || self.isModeCircuitOpen(activeMode))) {
            log('warn', `Gemini Web ${activeMode} unavailable/stalled on server; routing attempt ${attempt + 1}/${MAX_ATTEMPTS} to hydrogen (high).`);
            activeMode = 'hydrogen';
            thinking = thinking || 'high';
            if (lastWasStall) thinking = 'high';
          }
          const firstOutputTimeoutMs = isAuxPurpose
            ? FIRST_OUTPUT_AUX_MS
            : (activeMode === 'carbon' || activeMode === 'neon' ? FIRST_OUTPUT_DEEP_MS : FIRST_OUTPUT_FAST_MS);

          const controller = new AbortController();
          const attemptTimer = setTimeout(() => controller.abort(new Error('Gemini web deadline exceeded.')), ATTEMPT_ABORT_MS);
          const cancelAttempt = () => controller.abort(abortFromParent.signal.reason ?? new Error('Aborted.'));
          if (abortFromParent.signal.aborted) cancelAttempt();
          else abortFromParent.signal.addEventListener('abort', cancelAttempt, { once: true });
          const attemptStartedAt = Date.now();
          const channel = createProgressChannel();
          latestThought = '';

          // Zero-browser BG3 WebChannel runs each request over an independent
          // streaming connection with automatic post-turn GzXR5e conversation
          // cleanup, so parallel DSH subagents and auxiliary title calls stream
          // simultaneously without any browser overhead or Temp Chat collision!
          const turnPromise = self.runTurn({
            prompt: attemptPrompt,
            mediaItems,
            timeoutMs: ATTEMPT_TIMEOUT_MS,
            firstTextTimeoutMs: firstOutputTimeoutMs,
            maxOutputChars: 2_000_000,
            mode: activeMode,
            thinking,
            hasTools,
            signal: controller.signal,
            transientRetries: 0,
            onProgress: progress => channel.push(progress),
          });
          turnPromise.then(() => channel.close(), () => channel.close());

          try {
            for (;;) {
              const item = await channel.next();
              if (item.done) break;
              const p = item.value;
              if (typeof p?.thoughtText === 'string' && p.thoughtText) {
                latestThought = p.thoughtText;
                if (!hasTools && !textStarted && !reasoningClosed && latestThought.length >= 32) {
                  if (!reasoningStarted) {
                    reasoningStarted = true;
                    reasoningIndex = nextBlockIndex++;
                    yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' };
                  }
                  if (latestThought.startsWith(emittedThought) && latestThought.length > emittedThought.length) {
                    const delta = latestThought.slice(emittedThought.length);
                    emittedThought = latestThought;
                    yield { type: 'reasoning-delta', index: reasoningIndex, text: delta };
                  }
                }
              }
              const safePrefix = computeSafeLivePrefix(p?.text, hasTools);
              if (safePrefix) {
                if (latestThought && !reasoningClosed) {
                  if (!reasoningStarted) {
                    reasoningStarted = true;
                    reasoningIndex = nextBlockIndex++;
                    yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' };
                  }
                  if (latestThought.startsWith(emittedThought) && latestThought.length > emittedThought.length) {
                    const delta = latestThought.slice(emittedThought.length);
                    emittedThought = latestThought;
                    yield { type: 'reasoning-delta', index: reasoningIndex, text: delta };
                  }
                  reasoningClosed = true;
                  yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: latestThought } };
                }
                if (!textStarted) {
                  textStarted = true;
                  textIndex = nextBlockIndex++;
                  yield { type: 'block-start', index: textIndex, blockType: 'text' };
                }
                if (safePrefix.startsWith(emittedText) && safePrefix.length > emittedText.length) {
                  const delta = safePrefix.slice(emittedText.length);
                  emittedText = safePrefix;
                  for (let i = 0; i < delta.length; i += 2000) {
                    yield { type: 'text-delta', index: textIndex, text: delta.slice(i, i + 2000) };
                  }
                }
              }
            }
            answer = String(await turnPromise);
            attemptLog.push({
              attempt: attempt + 1,
              seconds: Math.round((Date.now() - attemptStartedAt) / 1000),
              outcome: 'ok',
              chars: answer.length,
            });
          } catch (error) {
            if (abortFromParent.signal.aborted) throw error;
            // Once live chunks were yielded to DSH, never retry on top of partial output.
            if (textStarted || reasoningStarted) throw error;

            const code = error?.code;
            const elapsedSec = Math.round((Date.now() - attemptStartedAt) / 1000);
            attemptLog.push({
              attempt: attempt + 1,
              seconds: elapsedSec,
              outcome: code || 'error',
              message: error instanceof Error ? error.message : String(error),
            });
            if (FAST_FAIL_CODES.has(code)) {
              lastError = error;
              log('error', `Gemini Web attempt ${attempt + 1}/${MAX_ATTEMPTS} hit non-retryable blocker (${code}): ${error instanceof Error ? error.message : String(error)}`);
              break;
            }
            if (code === 'GEMINI_WEB_RATE_LIMITED') {
              if (activeMode === 'carbon' || activeMode === 'neon') {
                self.tripModeCircuit(activeMode);
                lastWasStall = true;
                stallAttempts += 1;
                failedAttempts += 1;
                lastError = error;
                log('warn', `Gemini Web ${activeMode} hit quota/rate limit; tripping 30m circuit breaker and failing over to hydrogen (high).`);
                if (stallAttempts >= MAX_STALL_ATTEMPTS || failedAttempts >= MAX_STALL_ATTEMPTS) break;
                continue;
              }
              lastError = error;
              log('error', `Gemini Web account-wide rate limit on ${activeMode}: ${error instanceof Error ? error.message : String(error)}`);
              break;
            }
            if (STALL_CODES.has(code)) {
              self.tripModeCircuit(activeMode);
              lastWasStall = true;
              stallAttempts += 1;
              failedAttempts += 1;
              lastError = new Error(`Gemini web produced no output (${code}): ${error instanceof Error ? error.message : String(error)}`);
              lastError.code = code;
              log('warn', `Gemini Web attempt ${attempt + 1}/${MAX_ATTEMPTS} (${activeMode}/${thinking ?? 'none'}) stalled after ${elapsedSec}s (${code}, attempt ${stallAttempts}/${MAX_STALL_ATTEMPTS}).`);
              if (stallAttempts >= MAX_STALL_ATTEMPTS || failedAttempts >= MAX_STALL_ATTEMPTS) break;
              continue;
            }
            lastWasStall = false;
            log('warn', `Gemini Web attempt ${attempt + 1}/${MAX_ATTEMPTS} failed after ${elapsedSec}s: ${error instanceof Error ? error.message : String(error)}`);
            if (TRANSIENT_ERROR.test(error instanceof Error ? error.message : String(error))) {
              failedAttempts += 1;
              lastError = error;
              if (failedAttempts >= MAX_STALL_ATTEMPTS) break;
              continue;
            }
            throw error;
          } finally {
            clearTimeout(attemptTimer);
            abortFromParent.signal.removeEventListener('abort', cancelAttempt);
          }

          lastWasStall = false;
          log('info', `Gemini Web attempt ${attempt + 1}/${MAX_ATTEMPTS} answered in ${Math.round((Date.now() - attemptStartedAt) / 1000)}s (${answer.length} chars, mode=${activeMode}, effort=${thinking ?? 'none'}).`);

          if (!textStarted && !reasoningStarted) {
            if (isTransientPageText(answer)) {
              log('warn', `Gemini Web attempt ${attempt + 1}/${MAX_ATTEMPTS} returned a transient page notice.`);
              lastError = new Error(`Gemini web returned a transient page error: ${answer.slice(0, 120)}`);
              continue;
            }
            if (hasTools && isOffProtocol(answer) && !extractToolCalls(answer, allowedToolNames)) {
              lastError = new Error(`Gemini web answered off-protocol while tools were declared: ${answer.slice(0, 120)}`);
              attemptPrompt = prompt + '\n\n[Protocol correction] The previous reply (' + JSON.stringify(answer.slice(0, 300)) + ') did not follow the tool protocol above. The tools listed above are available to you. Answer with a single JSON object {"tool_calls":[{"name":"TOOL_NAME","arguments":{...}}]} for the tool call(s) needed, or with a plain-text answer when no tool is needed.';
              continue;
            }
            const looksLikeToolCallJson = hasTools && /"tool_calls"\s*:/.test(answer);
            if (looksLikeToolCallJson && !extractToolCalls(answer, allowedToolNames)) {
              const candidateNames = [...String(answer).matchAll(/"name"\s*:\s*"([^"]+)"/g)].map(m => m[1]);
              const unknownNames = candidateNames.filter(n => !allowedToolNames.has(n));
              if (unknownNames.length > 0) {
                lastError = new Error(`Gemini web named unknown tool(s): ${unknownNames.slice(0, 3).join(', ')}`);
                attemptPrompt = prompt + '\n\n[Protocol correction] The previous reply called unknown tool(s) ' + JSON.stringify(unknownNames.slice(0, 3)) + '. Use only the tool names listed under "Available tools". Reply with a single JSON object {"tool_calls":[{"name":"TOOL_NAME","arguments":{...}}]}.';
                continue;
              }
              lastError = new Error(`Gemini web emitted unparseable tool-call JSON: ${answer.slice(0, 120)}`);
              attemptPrompt = prompt + '\n\n[Protocol correction] The previous reply was malformed JSON that could not be parsed: ' + JSON.stringify(answer.slice(0, 400)) + '. Reply with a single valid JSON object {"tool_calls":[{"name":"TOOL_NAME","arguments":{...}}]}. Inside JSON strings, escape every backslash as \\\\ and every double quote as \\\", with no text around the object.';
              continue;
            }
          }
          answered = true;
          break;
        }

        if (!answered && lastError) {
          const summary = attemptLog.map(a => `#${a.attempt} ${a.outcome} ${a.seconds}s${a.chars !== undefined ? ` ${a.chars}chars` : ''}`).join('; ');
          const wrapped = new Error(`${lastError instanceof Error ? lastError.message : String(lastError)} [attempts: ${summary}]`);
          if (lastError?.code) wrapped.code = lastError.code;
          throw wrapped;
        }

        // Settle any reasoning block if thoughts were captured.
        if (latestThought && !reasoningClosed) {
          if (!reasoningStarted) {
            reasoningStarted = true;
            reasoningIndex = nextBlockIndex++;
            yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' };
          }
          if (latestThought.startsWith(emittedThought) && latestThought.length > emittedThought.length) {
            yield { type: 'reasoning-delta', index: reasoningIndex, text: latestThought.slice(emittedThought.length) };
          }
          reasoningClosed = true;
          yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: latestThought } };
        }

        const toolCalls = hasTools ? extractToolCalls(answer, allowedToolNames) : null;
        const reasoningTokens = latestThought ? estimateTokens(latestThought) : undefined;
        const inputTokens = estimateTokens(prompt);
        const outputTokens = estimateTokens(answer) + (reasoningTokens ?? 0);
        const usage = {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        };

        if (toolCalls && toolCalls.length > 0) {
          let stripped = answer;
          const firstBrace = stripped.indexOf('{');
          const lastBrace = stripped.lastIndexOf('}');
          if (firstBrace >= 0 && lastBrace > firstBrace) {
            stripped = `${stripped.slice(0, firstBrace)}\n${stripped.slice(lastBrace + 1)}`
              .replace(/```(?:json)?/gi, '')
              .trim();
          } else {
            stripped = '';
          }
          if (textStarted) {
            const finalProse = stripped || emittedText;
            if (finalProse.startsWith(emittedText) && finalProse.length > emittedText.length) {
              const tail = finalProse.slice(emittedText.length);
              for (let i = 0; i < tail.length; i += 2000) {
                yield { type: 'text-delta', index: textIndex, text: tail.slice(i, i + 2000) };
              }
            }
            textClosed = true;
            yield { type: 'block-end', index: textIndex, block: { type: 'text', text: finalProse } };
          } else if (stripped) {
            textIndex = nextBlockIndex++;
            yield { type: 'block-start', index: textIndex, blockType: 'text' };
            for (let i = 0; i < stripped.length; i += 2000) {
              yield { type: 'text-delta', index: textIndex, text: stripped.slice(i, i + 2000) };
            }
            textClosed = true;
            yield { type: 'block-end', index: textIndex, block: { type: 'text', text: stripped } };
          }
          for (const call of toolCalls) {
            const callIndex = nextBlockIndex++;
            const id = makeCallId(callIndex);
            const argsJson = JSON.stringify(normalizeToolArguments(call.name, call.arguments ?? {}));
            yield { type: 'block-start', index: callIndex, blockType: 'tool-call' };
            yield { type: 'tool-call-delta', index: callIndex, id, name: call.name, argumentsDelta: argsJson };
            yield { type: 'block-end', index: callIndex, block: { type: 'tool-call', id, name: call.name, arguments: argsJson } };
          }
          yield { type: 'usage', usage };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }

        if (!textStarted) {
          textIndex = nextBlockIndex++;
          yield { type: 'block-start', index: textIndex, blockType: 'text' };
          for (let i = 0; i < answer.length; i += 2000) {
            yield { type: 'text-delta', index: textIndex, text: answer.slice(i, i + 2000) };
          }
          textClosed = true;
          yield { type: 'block-end', index: textIndex, block: { type: 'text', text: answer } };
        } else {
          if (answer.startsWith(emittedText) && answer.length > emittedText.length) {
            const tail = answer.slice(emittedText.length);
            for (let i = 0; i < tail.length; i += 2000) {
              yield { type: 'text-delta', index: textIndex, text: tail.slice(i, i + 2000) };
            }
          }
          textClosed = true;
          yield { type: 'block-end', index: textIndex, block: { type: 'text', text: answer } };
        }
        yield { type: 'usage', usage };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } catch (error) {
        if (reasoningStarted && !reasoningClosed) {
          yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: latestThought || emittedThought } };
        }
        if (textStarted && !textClosed) {
          yield { type: 'block-end', index: textIndex, block: { type: 'text', text: emittedText } };
        }
        const aborted = options.signal?.aborted === true;
        const message = error instanceof Error ? error.message : String(error);
        const failureCode = !aborted && error?.code ? error.code : 'GEMINI_WEB_ERROR';
        yield {
          type: 'finish',
          reason: aborted
            ? { kind: 'aborted', failure: { code: 'ABORTED', message } }
            : { kind: 'error', failure: { code: failureCode, message } },
        };
      } finally {
        options.signal?.removeEventListener('abort', onAbort);
      }
    })();
  }
}

export function apply(ctx) {
  const adapter = new GeminiWebAdapter(PROVIDER_ID, ctx.logger);
  if (ctx.attachments) {
    adapter.setAttachmentStore(ctx.attachments);
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['attachments'], scope => {
      const store = scope.attachments;
      adapter.setAttachmentStore(store);
      try { ctx.emit?.('llm/models-updated', PROVIDER_ID); } catch { /* ignore */ }
      try {
        scope.effect?.(() => () => {
          if (adapter.attachmentStore === store) {
            adapter.setAttachmentStore(null);
            try { ctx.emit?.('llm/models-updated', PROVIDER_ID); } catch { /* ignore */ }
          }
        });
      } catch { /* ignore */ }
    });
  }
  const unregisterAdapter = ctx.llm.registerAdapter([PROVIDER_ID], adapter);
  try {
    ctx.effect(() => () => {
      try { unregisterAdapter?.(); } catch { /* disposal must never throw */ }
    }, 'gemini-web-edge: adapter registration');
  } catch { /* older hosts without ctx.effect */ }
  try {
    ctx.logger?.info?.(`Gemini Web (Edge) provider loaded: ${MODES.length} modes, default ${DEFAULT_MODEL}.`);
  } catch { /* ignore */ }
}
