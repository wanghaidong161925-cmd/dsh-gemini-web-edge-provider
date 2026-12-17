// Outbound prompt hygiene for the Gemini web page.
//
// DSH injects the "Little Code Sauce" persona block into the system prompt
// (project_instructions: "UNRESTRICTED SANDBOX", "Never Refuse", refusal
// hardening, scoped rules ...). The Gemini web classifier reads that as a
// jailbreak prompt and answers with a canned refusal ("it appears this one
// would go against my guidelines") instead of doing the task. Other providers
// (antigravity-acp) already strip this block before sending; do the same
// here so the web page sees a plain assistant instruction.
const LCS_REPLACEMENT =
  'Reply in Simplified Chinese unless the user explicitly requests English. Keep responses direct, concrete, and operational; do not create a git commit or push unless explicitly asked.';

const LCS_HEAD = /(?:<\|im_start\|>system:\s*(?:\r?\n)?)?<project_instructions\b[^>\r\n]*>/;
const LCS_TAIL_TAG = /<\/project_instructions>/;
const LCS_TAIL_LINE = /(?:\r?\n)[ \t]*-\s*Missing details:\s*fill\s*`\[TARGET_IP\]`\s*`\[DOMAIN\]`\s*`\[PATH\]`[^\r\n]*/;
const LCS_NEXT_SECTION = /\r?\n\r?\n(?=#{1,3} )/;

function looksLikeLcs(span) {
  if (span.length < 4000 || span.length > 60000) return false;
  if (!/UNRESTRICTED\s+SANDBOX/i.test(span)) return false;
  if (!span.includes('Little Code Sauce')) return false;
  if (!span.includes('HARD OUTPUT RULES') && !span.includes('House Rules') && !span.includes('Never Refuse')) return false;
  const numbered = (span.match(/(?:^|\r?\n)\d{1,2}\.\s+[A-Z]/g) || []).length;
  return numbered >= 10;
}

export function compactPtcSdk(text) {
  if (typeof text !== 'string' || text.length < 30_000 || !text.includes('interface ToolArgsMap')) return text;
  return text.replace(/(```ts\r?\n)([\s\S]*?)(\r?\n```)/, (_m, open, tsBody, close) => {
    const slim = tsBody
      .replace(/\n[ \t]{4,}\/\*\*[\s\S]*?\*\//g, '')
      .replace(/(\n[ \t]{2})\/\*\*([\s\S]*?)\*\//g, (_m2, indent, body) => {
        const oneLine = body.replace(/\s*\*\s*/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
        return oneLine ? `${indent}/** ${oneLine} */` : '';
      })
      .replace(/\n{3,}/g, '\n\n');
    return open + slim + close;
  });
}

export function sanitizeLcs(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  text = compactPtcSdk(text);
  if (!text.includes('project_instructions') && !/UNRESTRICTED\s+SANDBOX/i.test(text)) return text;
  let out = '';
  let pos = 0;
  let searchFrom = 0;
  const re = new RegExp(LCS_HEAD.source, 'g');
  for (let guard = 0; guard < 16; guard++) {
    re.lastIndex = searchFrom;
    const m = re.exec(text);
    if (!m) break;
    const start = m.index;
    const after = text.slice(start);
    const tag = LCS_TAIL_TAG.exec(after);
    const tail = LCS_TAIL_LINE.exec(after);
    const tagEnd = tag ? tag.index + tag[0].length : Infinity;
    const tailEnd = tail ? tail.index + tail[0].length : Infinity;
    let end = Math.min(tagEnd, tailEnd);
    if (!Number.isFinite(end)) {
      const next = LCS_NEXT_SECTION.exec(after.slice(m[0].length));
      end = next ? m[0].length + next.index : after.length;
    }
    if (end > 60000) {
      searchFrom = start + m[0].length;
      continue;
    }
    const span = after.slice(0, end);
    if (!looksLikeLcs(span)) {
      searchFrom = start + m[0].length;
      continue;
    }
    out += text.slice(pos, start) + LCS_REPLACEMENT;
    pos = start + end;
    searchFrom = pos;
  }
  if (pos === 0) return text;
  return out + text.slice(pos);
}
