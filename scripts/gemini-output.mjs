// Reserve one UTF-16 code unit for the ellipsis without cutting a surrogate pair.
export function truncate(text, maxChars) {
  if (maxChars === 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars - 1;
  if (end > 0) {
    const prev = text.charCodeAt(end - 1);
    const curr = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      end--;
    }
  }
  return text.slice(0, end) + '\u2026';
}
