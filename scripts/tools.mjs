// Text-bridged tool calling for the Gemini web page.
//
// The signed-in Gemini web UI is a plain chat box: it has no native function /
// tool-call channel. DSH however sends the active ToolSchema list in
// `options.tools` and expects the adapter to stream `tool-call` blocks plus a
// `tool-calls` finish reason. To bridge the two worlds we append a compact
// tool protocol to the prompt, ask Gemini to answer with one JSON object when
// it wants to use a tool, and parse that JSON back into DSH tool-call blocks.
// When the model has no tool to call it keeps answering in plain text.

/** Default tools end up in every prompt; keep the rendering lean but complete. */
const TOOL_INSTRUCTIONS = [
  'You have access to local tools. Call them whenever they are the right way to',
  'answer or to act; never pretend a tool result you have not received.',
  '',
  'Respond with either:',
  '  1) normal prose text when no tool call is needed; or',
  '  2) a single JSON object (no markdown fences, no surrounding prose) of the form:',
  '     {"tool_calls":[{"name":"TOOL_NAME","arguments":{...}}]}',
  '',
  'Rules for tool calls:',
  '- "name" must be one of the tool names listed below.',
  '- "arguments" must be a JSON object that validates against that tool\'s parameters schema.',
  '- Several independent calls may appear in the same "tool_calls" array, executed in order.',
  '- A tool call contains no user-facing text; after a tool returns its result, call the next',
  '  tool or reply with the final answer.',
  '- Client tools have no call-count budget limit; do not use built-in code execution to simulate client tools.',
  '- When earlier messages already contain a [Tool result ...] block, use it and continue.',
  '',
  'Available tools:',
].join('\n');

const PER_TOOL_SCHEMA_LIMIT = 4_000;
const TOTAL_TOOLS_CHAR_BUDGET = 45_000;

function jsonTypeOf(schema) {
  const t = schema && (schema.type ?? (schema.properties ? 'object' : Array.isArray(schema.enum) ? 'enum' : undefined));
  return Array.isArray(t) ? t.join('|') : t || 'any';
}

/** Compact one-line-ish rendering of a JSON schema: required keys, optional keys, nesting. */
function describeSchema(schema, depth = 0, budget = { chars: 0 }, limit = PER_TOOL_SCHEMA_LIMIT, includePropDesc = true) {
  if (!schema || typeof schema !== 'object' || budget.chars > limit || depth > 4) return '';
  const type = jsonTypeOf(schema);
  const out = [type];
  if (Array.isArray(schema.enum)) return `enum(${schema.enum.slice(0, 20).map(String).join('|')})`;
  if (type === 'array' && schema.items) out.push(`item=${describeSchema(schema.items, depth + 1, budget, limit, includePropDesc)}`);
  if (type === 'object' && schema.properties && typeof schema.properties === 'object') {
    const req = new Set(Array.isArray(schema.required) ? schema.required : []);
    const entries = Object.entries(schema.properties);
    // Render required properties first so budget pressure never hides a required key.
    entries.sort(([a], [b]) => (req.has(b) ? 1 : 0) - (req.has(a) ? 1 : 0));
    const parts = [];
    for (const [key, sub] of entries) {
      if (budget.chars > limit && !req.has(key)) { parts.push('...'); break; }
      const nested = describeSchema(sub, depth + 1, budget, limit, includePropDesc);
      const desc = includePropDesc && depth <= 1 && typeof sub?.description === 'string'
        ? ` (${sub.description.replace(/\s+/g, ' ').trim().slice(0, 90)})`
        : '';
      parts.push(`${key}${req.has(key) ? '' : '?'}: ${nested}${desc}`);
    }
    if (parts.length) out.push(`{${parts.join('; ')}}`);
  }
  budget.chars += out.join('').length;
  return out.join(' ');
}

// Maintenance / purge / self-referential Gemini tools must never be offered to the
// web page: the page has no business wiping plugins or calling back into this bridge.
export const BLOCKED_TOOL_RE = /^(?:purge_(?:apply|revert|status)|dsh_purge_|redteam_|mcp__gemini__)/i;
export function isBlockedToolName(name) {
  return typeof name === 'string' && BLOCKED_TOOL_RE.test(name);
}

export function renderTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  const eligible = tools.filter(t => t && typeof t.name === 'string' && t.name && t.deferLoading !== true && !isBlockedToolName(t.name));
  if (eligible.length === 0) return '';
  // When many MCP tools are mounted (>25), switch to compact descriptions so every
  // turn's prompt stays lean and fast while keeping every tool & required param intact.
  const compactMode = eligible.length > 25;
  const maxDescLen = compactMode ? 180 : 360;
  let totalChars = 0;
  const lines = [];
  for (const tool of eligible) {
    const overBudget = totalChars >= TOTAL_TOOLS_CHAR_BUDGET;
    const desc = typeof tool.description === 'string' ? tool.description.replace(/\s+/g, ' ').trim() : '';
    const trimmedDesc = desc ? desc.slice(0, overBudget ? 80 : maxDescLen) : '';
    const head = `- ${tool.name}${trimmedDesc ? `: ${trimmedDesc}` : ''}`;
    const perToolLimit = overBudget ? 800 : PER_TOOL_SCHEMA_LIMIT;
    const params = describeSchema(tool.parameters, 0, { chars: 0 }, perToolLimit, !compactMode && !overBudget);
    const entry = params ? `${head}\n  parameters: ${params}` : head;
    totalChars += entry.length;
    lines.push(entry);
  }
  return lines.length ? `${TOOL_INSTRUCTIONS}\n${lines.join('\n')}` : '';
}

/**
 * Repair the common malformations Gemini's text toolbox produces: unescaped
 * double quotes inside JSON string values (including TypeScript/JS object
 * literals inside PTC `run_code` strings), raw newlines/tabs, unknown backslash
 * escapes from Windows paths, and trailing commas.
 */
export function repairJsonSource(src) {
  const BS = String.fromCharCode(92); // backslash
  const quote = String.fromCharCode(34);
  let out = '';
  let inString = false;
  let stringRole = 'value'; // 'key' | 'value'
  let lastToken = '';
  const containers = []; // '{' or '['

  const looksLikeJsonAfterValueQuote = (s, afterQuoteIdx) => {
    let j = afterQuoteIdx;
    while (j < s.length && /\s/.test(s[j])) j++;
    const nx = s[j];
    if (nx === undefined) return true;
    if (nx === ':') return false;
    if (nx === ',') {
      // After ',' in JSON comes '"nextKey"' / '}' (object) or a JSON literal (array).
      // An unquoted JS identifier like ', command:' inside run_code is code, not JSON.
      let k = j + 1;
      while (k < s.length && /\s/.test(s[k])) k++;
      const afterComma = s[k];
      if (afterComma === undefined) return true;
      if ('"{}[]-0123456789'.includes(afterComma)) return true;
      if (/^(?:true|false|null)\b/.test(s.slice(k, k + 6))) return true;
      return false;
    }
    if (nx === '}' || nx === ']') {
      // After '}' or ']' in JSON comes ',', '}', ']', markdown fence, or EOF — never ';', ')', '.'
      let k = j + 1;
      while (k < s.length && /\s/.test(s[k])) k++;
      const afterClose = s[k];
      if (afterClose === undefined || ',}]'.includes(afterClose)) return true;
      if (s.slice(k, k + 3) === '```') return true;
      return false;
    }
    return false;
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!inString) {
      if (ch === ',') {
        let j = i + 1;
        while (j < src.length && /\s/.test(src[j])) j++;
        if (src[j] === '}' || src[j] === ']') continue;
      }
      out += ch;
      if (ch === '{' || ch === '[') {
        containers.push(ch);
        lastToken = ch;
      } else if (ch === '}' || ch === ']') {
        containers.pop();
        lastToken = ch;
      } else if (ch === quote) {
        inString = true;
        const inObj = containers.at(-1) === '{';
        stringRole = inObj && (lastToken === '{' || lastToken === ',') ? 'key' : 'value';
      } else if (!/\s/.test(ch)) {
        lastToken = ch;
      }
      continue;
    }
    if (ch === BS) {
      const nx = src[i + 1];
      if (nx === undefined) { out += BS + BS; continue; }
      if (nx === '\n') { out += BS + 'n'; i++; continue; }
      if (nx === '\r') { out += BS + 'r'; i++; continue; }
      if (nx === '\t') { out += BS + 't'; i++; continue; }
      let validEscape = ('"' + BS + '/bfnrt').includes(nx);
      if (nx === 'u') validEscape = /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6));
      if (validEscape) { out += ch + nx; i++; continue; }
      out += BS + BS + nx; i++;
      continue;
    }
    if (ch === quote) {
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j++;
      const nx = src[j];
      const closes = stringRole === 'key'
        ? (nx === ':')
        : looksLikeJsonAfterValueQuote(src, i + 1);
      if (closes) {
        out += quote;
        inString = false;
        lastToken = quote;
      } else {
        out += BS + quote;
      }
      continue;
    }
    if (ch === '\n') { out += BS + 'n'; continue; }
    if (ch === '\r') { out += BS + 'r'; continue; }
    if (ch === '\t') { out += BS + 't'; continue; }
    out += ch;
  }
  return out;
}

/**
 * Pull the first tool-call JSON object out of a model reply. Handles a bare
 * object, one or more fenced blocks, prose around a single object, and the
 * common malformed-JSON shapes Gemini produces (see repairJsonSource).
 * Returns null when the reply is plain language.
 */
export function extractToolCalls(text, allowedNames = null) {
  const source = String(text ?? '').trim();
  if (!source) return null;
  const allowed = allowedNames instanceof Set ? allowedNames : null;
  const candidates = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenced.exec(source))) candidates.push(m[1].trim());
  candidates.push(source);
  // Scan for balanced top-level objects as a fallback.
  for (let i = 0; i < source.length && candidates.length < 24; i++) {
    if (source[i] !== '{') continue;
    let depth = 0, inString = false, escape = false;
    for (let j = i; j < source.length; j++) {
      const ch = source[j];
      if (inString) {
        if (escape) escape = false;
        else if (ch === String.fromCharCode(92)) escape = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) { candidates.push(source.slice(i, j + 1)); i = j; break; }
      }
    }
  }
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    let parsed;
    try { parsed = JSON.parse(candidate); } catch {
      try { parsed = JSON.parse(repairJsonSource(candidate)); } catch { continue; }
    }
    let list;
    if (Array.isArray(parsed)) list = parsed;
    else if (parsed && typeof parsed === 'object') {
      list = parsed.tool_calls ?? parsed.toolCalls ?? parsed.calls;
      if (!list && typeof parsed.name === 'string' && parsed.arguments !== undefined) list = [parsed];
    }
    if (!Array.isArray(list) || list.length === 0) continue;
    const calls = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const fn = item.function && typeof item.function === 'object' ? item.function : item;
      const name = fn.name;
      if (typeof name !== 'string' || !name) continue;
      if (allowed && !allowed.has(name)) continue;
      let args = fn.arguments ?? fn.arguments_json ?? fn.args ?? fn.parameters ?? fn.input ?? {};
      if (typeof args === 'string') {
        const raw = args.trim();
        if (!raw) args = {};
        else {
          try { args = JSON.parse(raw); } catch {
            try { args = JSON.parse(repairJsonSource(raw)); } catch { args = { _raw: raw }; }
          }
        }
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) args = { value: args };
      calls.push({ name, arguments: args });
    }
    if (calls.length > 0) return calls;
  }
  return null;
}

export function makeCallId(index) {
  return `gemini_web_call_${Date.now().toString(36)}_${index}_${Math.random().toString(36).slice(2, 8)}`;
}
