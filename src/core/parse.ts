/**
 * Programmatic input parser (replaces an LLM call for the common case).
 * Conventions used by SillyTavern/RisuAI players:
 *   "speech"  *action*  (thought)  ((OOC))  [OOC: ...]
 * Unmarked text is treated as action narration.
 */

export interface Segment {
  kind: 'speech' | 'action' | 'thought' | 'ooc';
  text: string;
}

const PATTERNS: { kind: Segment['kind']; re: RegExp }[] = [
  { kind: 'ooc', re: /\(\(([\s\S]+?)\)\)/y },
  { kind: 'ooc', re: /\[OOC:?\s*([\s\S]+?)\]/iy },
  { kind: 'speech', re: /"([^"]+)"/y },
  { kind: 'speech', re: /“([^”]+)”/y },
  { kind: 'speech', re: /«([^»]+)»/y },
  { kind: 'action', re: /\*([^*]+)\*/y },
  { kind: 'thought', re: /\(([^()]+)\)/y },
];

export interface ParseOptions {
  /**
   * 'Single-quoted' text is a thought (common in literary-style roleplay: 'What is this feeling?..' he thought).
   * Apostrophes inside words (don't, Hale's, the boys' room) are not quotes: an opening quote must not follow
   * a letter and must be followed by a non-space; the closing one must not be followed by a letter.
   */
  singleQuoteThoughts?: boolean;
}

/** Single-quoted thought: opening ' not after a letter/digit, closing ' not before one; apostrophes inside words are kept. */
const SINGLE_QUOTE_THOUGHT = /(?<![\p{L}\p{N}])'(?=\S)((?:[^'\n]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))*?[^\s'])'(?![\p{L}\p{N}])/uy;
const CURLY_SINGLE_THOUGHT = /‘([^’\n]+)’/y;

export function parseInput(input: string, opts: ParseOptions = {}): Segment[] {
  const out: Segment[] = [];
  const patterns = opts.singleQuoteThoughts
    ? [...PATTERNS, { kind: 'thought' as const, re: SINGLE_QUOTE_THOUGHT }, { kind: 'thought' as const, re: CURLY_SINGLE_THOUGHT }]
    : PATTERNS;
  let i = 0;
  let plain = '';
  const flushPlain = () => {
    const t = plain.trim();
    if (t) out.push({ kind: 'action', text: t });
    plain = '';
  };
  outer: while (i < input.length) {
    for (const { kind, re } of patterns) {
      re.lastIndex = i;
      const m = re.exec(input);
      if (m) {
        flushPlain();
        const text = m[1]!.trim();
        if (text) out.push({ kind, text });
        i = re.lastIndex;
        continue outer;
      }
    }
    plain += input[i];
    i++;
  }
  flushPlain();
  // Merge adjacent segments of the same kind
  const merged: Segment[] = [];
  for (const s of out) {
    const last = merged[merged.length - 1];
    if (last && last.kind === s.kind && s.kind !== 'speech') last.text += ' ' + s.text;
    else merged.push({ ...s });
  }
  return merged;
}

/** Finds which character is addressed by name in the text (first match wins). */
export function findAddressee(text: string, candidates: { id: string; name: string }[]): string | undefined {
  const lower = text.toLowerCase();
  let best: { id: string; pos: number } | undefined;
  for (const c of candidates) {
    const first = c.name.split(/\s+/)[0]!.toLowerCase();
    const names = [c.name.toLowerCase(), first].filter((n) => n.length > 1);
    for (const n of names) {
      const re = new RegExp(`(^|[^\\p{L}])${escapeRe(n)}([^\\p{L}]|$)`, 'u');
      const m = re.exec(lower);
      if (m && (!best || m.index < best.pos)) best = { id: c.id, pos: m.index };
    }
  }
  return best?.id;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** True if the input is only speech/thought (no physical action) — the arbiter can be skipped. */
export function isPureSpeech(segments: Segment[]): boolean {
  return segments.length > 0 && segments.every((s) => s.kind === 'speech' || s.kind === 'thought');
}
