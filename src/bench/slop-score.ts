/**
 * Port of EQ-Bench's slop score (https://github.com/sam-paech/slop-score, MIT): words and trigrams that LLMs
 * over-use compared with human writing, and "not X, but Y" contrasts (the surface regexes of stage 1; the
 * POS-tagged stage 2 is left out). Same tokenisation and units as the leaderboard, so our numbers sit on its
 * scale: the human baseline there is 6.9 slop words and 0.094 slop trigrams per 1000 words, 0.044 contrasts per
 * 1000 characters; models range from about 10 (Claude Sonnet 4.5) to 40 slop words.
 * Functions return counts, so passages can be summed before rates are taken.
 */
import { readFileSync } from 'node:fs';
import { STAGE1_REGEXES } from './slop-score-regexes.ts';

const load = (f: string) => new Set<string>(JSON.parse(readFileSync(new URL(`./data/slop-score/${f}`, import.meta.url), 'utf8')) as string[]);
const WORDS = load('slop_list.json');
const TRIGRAMS = load('slop_list_trigrams.json');

/** Curly quotes and dashes to plain ones, as slop-score's normalizeText does. */
export function normalizeQuotes(text: string): string {
  return text.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[—–]/g, '-');
}

/** Lower-case word tokens (letters and inner apostrophes), as slop-score's wordsOnlyLower + alphaTokens. */
export function slopTokens(text: string): string[] {
  return (normalizeQuotes(text.toLowerCase()).match(/[a-z']+/g) ?? [])
    .map((t) => t.replace(/^'+|'+$/g, ''))
    .filter((t) => /^[a-z]+(?:'[a-z]+)?$/.test(t));
}

/** Sentences as [start, end) character spans of the normalised text. */
function sentenceSpans(text: string): [number, number][] {
  return [...text.matchAll(/[^.!?]*[.!?]/gs)].map((m) => [m.index!, m.index! + m[0].length]);
}

/** "Not X, but Y" contrasts: regex matches merged when they cover overlapping sentences. */
export function contrastMatches(text: string): string[] {
  const t = normalizeQuotes(text);
  const spans = sentenceSpans(t);
  const sentenceOf = (pos: number) => {
    const i = spans.findIndex(([a, b]) => pos >= a && pos < b);
    return i < 0 ? spans.length : i;
  };
  const found: { lo: number; hi: number; text: string }[] = [];
  for (const re of Object.values(STAGE1_REGEXES)) {
    for (const m of t.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))) {
      found.push({ lo: sentenceOf(m.index!), hi: sentenceOf(m.index! + Math.max(0, m[0].length - 1)), text: m[0].trim() });
    }
  }
  found.sort((a, b) => a.lo - b.lo || a.hi - b.hi);
  const merged: typeof found = [];
  for (const f of found) {
    const last = merged.at(-1);
    if (last && f.lo <= last.hi) last.hi = Math.max(last.hi, f.hi);
    else merged.push({ ...f });
  }
  return merged.map((m) => m.text);
}

export interface SlopCounts {
  words: number;
  chars: number;
  slopWords: number;
  slopTrigrams: number;
  contrasts: number;
  hits: Record<string, number>;
}

export function slopCounts(text: string): SlopCounts {
  const toks = slopTokens(text);
  const hits: Record<string, number> = {};
  let slopWords = 0;
  let slopTrigrams = 0;
  for (const t of toks) if (WORDS.has(t)) (slopWords++, (hits[t] = (hits[t] ?? 0) + 1));
  for (let i = 0; i + 2 < toks.length; i++) {
    const tg = `${toks[i]} ${toks[i + 1]} ${toks[i + 2]}`;
    if (TRIGRAMS.has(tg)) (slopTrigrams++, (hits[tg] = (hits[tg] ?? 0) + 1));
  }
  return { words: toks.length, chars: text.length, slopWords, slopTrigrams, contrasts: contrastMatches(text).length, hits };
}
