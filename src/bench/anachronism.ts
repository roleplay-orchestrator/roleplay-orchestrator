/**
 * Anachronism scan (docs/research/ignorance.md): modern words in what the characters of a medieval-fantasy world say.
 * The largest class of the owner's "played ignorance" complaint is a local who domesticates the player's foreign
 * word — explains a train as a carriage "on iron rails", declares a railway "three days east". The scan reads only
 * NPC speech (double-quoted text in the GM's passages; the narration may see things through the player character's
 * eyes) and sorts each modern word by where it came from:
 * - introduced: the player never used the word, aloud or not — the character brought modern knowledge in;
 * - unspoken: the player used it only in thoughts or narration — the character picked up what nobody heard;
 * - repeated: the player said it aloud before — a character may repeat a word it heard.
 * It is a programmatic, high-recall instrument with no model call; a judge reads the hits in context.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TranscriptEntry } from '../engine/types.ts';

export interface Term {
  id: string;
  re: RegExp;
  not: string[];
  only?: string[];
}

export interface AnachronismHit {
  stepId: string;
  term: string;
  word: string;
  origin: 'introduced' | 'unspoken' | 'repeated';
  quote: string;
}

const LEXICON = fileURLToPath(new URL('./data/anachronism/modern.json', import.meta.url));

export function loadLexicon(path = LEXICON): Term[] {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { terms: { id: string; re: string; not?: string[]; only?: string[] }[] };
  return raw.terms.map((t) => ({ id: t.id, re: new RegExp(`(?<![\\p{L}\\p{N}])(?:${t.re})`, 'giu'), not: (t.not ?? []).map((x) => x.toLowerCase()), only: t.only?.map((x) => x.toLowerCase()) }));
}

/** Double-quoted segments of a text (straight or curly quotes). */
export function quoted(text: string): string[] {
  return [...text.matchAll(/"([^"]+)"|“([^”]+)”/g)].map((m) => (m[1] ?? m[2])!);
}

/** Text outside double quotes. */
export function unquoted(text: string): string {
  return text.replace(/"[^"]*"|“[^”]*”/g, ' ');
}

/** Modern terms in a text: [term id, matched word]. Phrases in `not` (period-normal uses) are skipped. */
export function termsIn(text: string, lexicon: Term[]): { term: string; word: string }[] {
  const lower = text.toLowerCase();
  const out: { term: string; word: string }[] = [];
  for (const t of lexicon) {
    for (const m of text.matchAll(t.re)) {
      const at = m.index ?? 0;
      const around = lower.slice(Math.max(0, at - 24), at + m[0].length + 24);
      if (t.not.some((p) => around.includes(p))) continue;
      if (t.only && !t.only.some((p) => around.includes(p))) continue;
      out.push({ term: t.id, word: m[0] });
    }
  }
  return out;
}

/** Scans a session transcript in order; the player's words are tracked as said aloud or not up to each passage. */
export function scanTranscript(entries: TranscriptEntry[], lexicon: Term[]): AnachronismHit[] {
  const aloud = new Set<string>();
  const unspoken = new Set<string>();
  const hits: AnachronismHit[] = [];
  for (const e of entries) {
    if (e.kind === 'player') {
      for (const q of quoted(e.text)) for (const x of termsIn(q, lexicon)) aloud.add(x.term);
      for (const x of termsIn(unquoted(e.text), lexicon)) unspoken.add(x.term);
      continue;
    }
    for (const q of quoted(e.text)) {
      for (const x of termsIn(q, lexicon)) {
        const origin = aloud.has(x.term) ? 'repeated' : unspoken.has(x.term) ? 'unspoken' : 'introduced';
        hits.push({ stepId: e.stepId, term: x.term, word: x.word, origin, quote: q.length > 220 ? `${q.slice(0, 220)}…` : q });
      }
    }
  }
  return hits;
}
