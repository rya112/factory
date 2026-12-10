// Text that came from GitHub or from the model, made safe to print in a terminal: control
// characters (ANSI escape sequences included), bidi overrides and zero-width characters become
// spaces, so an issue title cannot rewrite the operator's screen or disguise itself.

const UNPRINTABLE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: removing control characters is the point.
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function printable(text: string | null | undefined, maxChars?: number): string {
  const s = (text ?? '').replace(UNPRINTABLE, ' ').replace(/ {2,}/g, ' ').trim();
  if (maxChars === undefined) return s;
  const chars = Array.from(s);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : s;
}
