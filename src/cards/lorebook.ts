/**
 * Lorebook activation for the classic single-agent prompt (programmatic, no model):
 * keys and secondary keys, constant entries, case sensitivity, regex keys, scan depth,
 * recursive scanning, insertion order and a token budget.
 * Risu decorators (@@depth, @@position, @@activate…) come in stage 5.
 */
import { countTokens } from '../llm/cost.ts';
import type { Lorebook, LorebookEntry } from './types.ts';

export interface ActivationOptions {
  /** Overrides the book's scan depth. */
  scanDepth?: number;
  /** Overrides the book's token budget. */
  tokenBudget?: number;
  /** Max recursion depth when recursive scanning is on (default 3). */
  maxRecursion?: number;
}

export interface ActivationResult {
  /** Activated entries in insertion order. */
  entries: LorebookEntry[];
  /** Entries that matched but did not fit the budget. */
  overBudget: LorebookEntry[];
  tokens: number;
}

const MAX_REGEX_LENGTH = 300;

function compileRegex(key: string, caseSensitive: boolean): RegExp | null {
  if (key.length > MAX_REGEX_LENGTH) return null;
  const m = /^\/(.+)\/([a-z]*)$/s.exec(key);
  try {
    if (m) {
      const flags = [...new Set((m[2] ?? '').replace(/[gy]/g, '') + (caseSensitive || m[2]?.includes('i') ? '' : 'i'))].join('');
      return new RegExp(m[1]!, flags);
    }
    return new RegExp(key, caseSensitive ? '' : 'i');
  } catch {
    return null;
  }
}

/** True when any key occurs in the text. */
export function keyMatches(keys: string[], text: string, entry: Pick<LorebookEntry, 'caseSensitive' | 'useRegex'>): boolean {
  const cs = !!entry.caseSensitive;
  const hay = cs ? text : text.toLowerCase();
  for (const raw of keys) {
    const key = raw.trim();
    if (!key) continue;
    if (entry.useRegex) {
      const re = compileRegex(key, cs);
      if (re?.test(text)) return true;
    } else if (hay.includes(cs ? key : key.toLowerCase())) return true;
  }
  return false;
}

function entryMatches(e: LorebookEntry, text: string): boolean {
  if (!keyMatches(e.keys, text, e)) return false;
  if (e.selective && e.secondaryKeys?.length) return keyMatches(e.secondaryKeys, text, e);
  return true;
}

/**
 * Activates entries against the most recent messages (newest last in `messages`).
 */
export function activateLorebook(book: Lorebook | undefined, messages: string[], opts: ActivationOptions = {}): ActivationResult {
  if (!book?.entries.length) return { entries: [], overBudget: [], tokens: 0 };
  const depth = Math.max(0, opts.scanDepth ?? book.scanDepth ?? 4);
  let scan = messages.slice(-depth || undefined).join('\n');
  if (depth === 0) scan = '';
  const enabled = book.entries.filter((e) => e.enabled !== false && e.content.trim());
  const active = new Set<LorebookEntry>();
  for (const e of enabled) if (e.constant || entryMatches(e, scan)) active.add(e);
  if (book.recursiveScanning) {
    let frontier = [...active];
    for (let level = 0; level < (opts.maxRecursion ?? 3) && frontier.length; level++) {
      const text = frontier.map((e) => e.content).join('\n');
      frontier = enabled.filter((e) => !active.has(e) && entryMatches(e, text));
      for (const e of frontier) active.add(e);
    }
  }
  // Budget: keep higher priority first, then lower insertion order.
  const budget = opts.tokenBudget ?? book.tokenBudget;
  const byPriority = [...active].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.insertionOrder ?? 100) - (b.insertionOrder ?? 100));
  const kept: LorebookEntry[] = [];
  const overBudget: LorebookEntry[] = [];
  let tokens = 0;
  for (const e of byPriority) {
    const t = countTokens(e.content);
    if (budget !== undefined && tokens + t > budget) {
      overBudget.push(e);
      continue;
    }
    kept.push(e);
    tokens += t;
  }
  const order = new Map(book.entries.map((e, i) => [e, i]));
  kept.sort((a, b) => (a.insertionOrder ?? 100) - (b.insertionOrder ?? 100) || order.get(a)! - order.get(b)!);
  return { entries: kept, overBudget, tokens };
}
