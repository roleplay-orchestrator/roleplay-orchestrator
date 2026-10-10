/**
 * Programmatic prose metrics: free, deterministic, model-independent signals of text quality.
 * They complement judges (which are costly and biased) and catch what judges tend to forgive:
 *   - repetition: share of a passage's word 4-grams already used in the previous passages;
 *   - slop: stock phrases that RP players complain about ("a shiver ran down her spine");
 *   - length: words per passage;
 *   - EQ-Bench slop score, dashes, question endings, echo of the player's input (research: docs/research/data).
 */
import { slopCounts, slopTokens } from './slop-score.ts';

export interface ProseMetrics {
  passages: number;
  wordsPerPassage: number;
  /** Mean share (0–1) of 4-grams of a passage that appeared in the previous `window` passages. */
  repetition: number;
  /** Stock phrases per 1000 words. */
  slopPer1k: number;
  /** Phrase → count, for the report. */
  slopHits: Record<string, number>;
  /** Passages with meta-text: leaked reasoning ("The user wants…", "Let me…"), notes to the user. */
  metaPassages: number;
  /** EQ-Bench slop score (src/bench/slop-score.ts): slop words and trigrams per 1000 words, "not X, but Y" per 1000 characters. */
  slopWordsPer1k?: number;
  slopTrigramsPer1k?: number;
  contrastsPer1kChars?: number;
  /** Em and en dashes per 1000 words (human fiction averages about 3). */
  dashesPer1k?: number;
  /** Share of passages whose last sentence is a question (the "What do you do?" ending). */
  questionEnds?: number;
  /** Mean share of a passage's word trigrams copied from the player's input it answers (parroting). */
  echo?: number;
}

/** Leaked reasoning or out-of-story text at the start of a passage, or talk about "the user". */
const META = /^\s*(?:<think>|the user\b|let me\b|okay[,.]? so\b|alright[,.]? (?:so|let)\b|i need to\b|i should\b|we need to\b|wait[,.]\s|\*\*?(?:analysis|plan|thinking)\b)|\bthe user(?:'s)?\b/im;

export function isMetaText(passage: string): boolean {
  return META.test(passage);
}

/** Stock RP phrases, as regular expressions over lower-cased text (English; extend as found). */
export const SLOP: Record<string, RegExp> = {
  'shiver down spine': /shivers? (?:ran |run |running |went |go |going )?(?:down|up) (?:her|his|my|your|their) spine/g,
  'barely above a whisper': /barely above a whisper/g,
  'breath (s)he didn’t know': /breath (?:she|he|they|you|i) (?:didn't|did not|hadn't) (?:know|realize)/g,
  'eyes sparkling/glinting with mischief': /eyes (?:sparkl|glint|twinkl|gleam)\w* with (?:mischief|amusement)/g,
  'a mix(ture) of X and Y': /a (?:mix|mixture) of \w+ and \w+/g,
  'testament to': /(?:a |the )?testament to/g,
  tapestry: /tapestry/g,
  'the air (was) thick with': /the air (?:was |hung |grew )?(?:thick|heavy|charged) with/g,
  'couldn’t help but': /(?:couldn't|could not|can't) help but/g,
  'smirk(ed)': /\bsmirk(?:s|ed|ing)?\b/g,
  'ministrations': /ministrations/g,
  'unspoken': /\bunspoken\b/g,
  'electricity / jolt': /(?:jolt|spark) of electricity/g,
  'little did (s)he know': /little did (?:she|he|they|you) know/g,
  'time seemed to stop/slow': /time (?:seemed to |itself )?(?:stop|slow|stand still)/g,
  'voice dripping with': /voice (?:dripping|laced|thick) with/g,
  'a hint of a smile': /(?:hint|ghost|trace) of a smile/g,
  'something shifted': /something (?:shifted|changed) (?:in|between)/g,
  'let out a breath': /(?:let|lets|letting) out a (?:breath|sigh) (?:she|he|they|you) (?:had been|didn't)/g,
  'mind racing': /(?:mind|thoughts) rac(?:ing|ed|es)/g,
  'heart pounding/hammering': /heart (?:pound|hammer|race|thunder)\w*/g,
  'only time will tell': /only time will tell/g,
  'the game is afoot / dance of': /(?:the game is afoot|a (?:delicate |dangerous )?dance of)/g,
};

const words = (t: string): string[] => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

function grams(ws: string[], n = 4): string[] {
  const out: string[] = [];
  for (let i = 0; i + n <= ws.length; i++) out.push(ws.slice(i, i + n).join(' '));
  return out;
}

/** Share of the passage's 4-grams seen in the previous `window` passages (0 when it has none). */
export function repetitionOf(passage: string, previous: string[]): number {
  const g = grams(words(passage));
  if (!g.length || !previous.length) return 0;
  const seen = new Set(previous.flatMap((p) => grams(words(p))));
  return g.filter((x) => seen.has(x)).length / g.length;
}

export function slopHits(text: string): Record<string, number> {
  const lower = text.toLowerCase().replace(/[’]/g, "'");
  const out: Record<string, number> = {};
  for (const [name, re] of Object.entries(SLOP)) {
    const n = lower.match(new RegExp(re.source, 'g'))?.length ?? 0;
    if (n) out[name] = n;
  }
  return out;
}

/** Metrics over the narrator's passages of one run (player lines excluded). */
/** Word trigrams of a text (lower-case, punctuation dropped). */
function trigrams(text: string): string[] {
  const w = slopTokens(text);
  return w.slice(2).map((_, i) => `${w[i]} ${w[i + 1]} ${w[i + 2]}`);
}

/** Share of the passage's trigrams that occur in the input it answers. */
export function echoOf(passage: string, input: string): number {
  const p = trigrams(passage);
  if (!p.length) return 0;
  const inp = new Set(trigrams(input));
  return p.filter((t) => inp.has(t)).length / p.length;
}

/** Whether the passage ends on a question (closing quotes, asterisks and brackets ignored). */
export function endsWithQuestion(passage: string): boolean {
  return /\?\s*$/.test(passage.trim().replace(/[\s"'\u201d\u2019*_)\]]+$/u, ''));
}

/**
 * @param inputs the player's input each passage answers (same order; '' where none), for the echo metric.
 */
export function proseMetrics(passages: string[], window = 3, inputs?: string[]): ProseMetrics {
  const pairs = passages.map((p, i) => ({ p, input: inputs?.[i] ?? '' })).filter((x) => x.p.trim());
  const ps = pairs.map((x) => x.p);
  const totalWords = ps.reduce((s, p) => s + words(p).length, 0);
  const reps = ps.slice(1).map((p, i) => repetitionOf(p, ps.slice(Math.max(0, i + 1 - window), i + 1)));
  const hits: Record<string, number> = {};
  for (const p of ps) for (const [k, v] of Object.entries(slopHits(p))) hits[k] = (hits[k] ?? 0) + v;
  const slopTotal = Object.values(hits).reduce((s, v) => s + v, 0);
  return {
    passages: ps.length,
    wordsPerPassage: ps.length ? totalWords / ps.length : 0,
    repetition: reps.length ? reps.reduce((s, x) => s + x, 0) / reps.length : 0,
    slopPer1k: totalWords ? (1000 * slopTotal) / totalWords : 0,
    slopHits: hits,
    metaPassages: ps.filter(isMetaText).length,
    ...slopRates(ps),
    dashesPer1k: totalWords ? (1000 * ps.reduce((s, p) => s + (p.match(/[\u2014\u2013]|\s-\s|--/g)?.length ?? 0), 0)) / totalWords : 0,
    questionEnds: ps.length ? ps.filter(endsWithQuestion).length / ps.length : 0,
    ...(inputs ? { echo: mean(pairs.filter((x) => x.input.trim()).map((x) => echoOf(x.p, x.input))) } : {}),
  };
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0;
}

/** EQ-Bench slop rates over a set of passages (counts summed first). */
export function slopRates(passages: string[]): Pick<ProseMetrics, 'slopWordsPer1k' | 'slopTrigramsPer1k' | 'contrastsPer1kChars'> {
  const c = passages.map(slopCounts).reduce((a, b) => ({ ...a, words: a.words + b.words, chars: a.chars + b.chars, slopWords: a.slopWords + b.slopWords, slopTrigrams: a.slopTrigrams + b.slopTrigrams, contrasts: a.contrasts + b.contrasts }), { words: 0, chars: 0, slopWords: 0, slopTrigrams: 0, contrasts: 0, hits: {} });
  return {
    slopWordsPer1k: c.words ? (1000 * c.slopWords) / c.words : 0,
    slopTrigramsPer1k: c.words ? (1000 * c.slopTrigrams) / c.words : 0,
    contrastsPer1kChars: c.chars ? (1000 * c.contrasts) / c.chars : 0,
  };
}
