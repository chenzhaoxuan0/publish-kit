// 06_tools/lib/text-counter.mjs — Shared pure-ESM text length & character-rule counter
//
// Supports all four SSOT measurement units used across target schemas:
//   - code_points : Unicode code point count ([...str].length; emoji = 1)
//   - utf16_units : JS String.length (matches UTF-16 input counters like douyin.article)
//   - utf8_bytes  : Buffer.byteLength(str, 'utf8')
//   - x_weighted  : X official-style CJK/wide/fullwidth/emoji × 2, ASCII/Latin × 1

export const SUPPORTED_UNITS = Object.freeze([
  'code_points',
  'utf16_units',
  'utf8_bytes',
  'x_weighted',
]);

/**
 * X official-style CJK×2 weighted character counter (never truncates).
 * Wide/CJK/fullwidth/emoji code points count as 2; ASCII/Latin count as 1.
 */
export function countXWeightedChars(text) {
  let weight = 0;
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0) ?? 0;
    const isWide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3ffff) ||
      cp >= 0x1f000;
    weight += isWide ? 2 : 1;
  }
  return weight;
}

/**
 * Measure string length in the requested SSOT unit.
 */
export function measureText(text, unit = 'code_points') {
  const s = String(text ?? '');
  switch (unit) {
    case 'utf16_units':
      return s.length;
    case 'utf8_bytes':
      return Buffer.byteLength(s, 'utf8');
    case 'x_weighted':
      return countXWeightedChars(s);
    case 'code_points':
    default:
      return [...s].length;
  }
}

/**
 * Return unique characters matching a forbidden pattern string (e.g. "[-#，,]").
 */
export function findForbiddenChars(text, patternForbidden) {
  if (!patternForbidden) return [];
  const s = String(text ?? '');
  const re = new RegExp(patternForbidden, 'g');
  const found = new Set();
  let m;
  while ((m = re.exec(s)) !== null) {
    found.add(m[0]);
    if (m[0].length === 0) re.lastIndex++;
  }
  return [...found];
}

/**
 * Human-readable label for a measurement unit.
 */
export function unitLabel(unit = 'code_points') {
  switch (unit) {
    case 'utf16_units':
      return 'UTF-16 单元';
    case 'utf8_bytes':
      return 'UTF-8 字节';
    case 'x_weighted':
      return 'X 加权字符 (CJK×2)';
    case 'code_points':
    default:
      return '字符 (code_points)';
  }
}
