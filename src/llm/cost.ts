/**
 * Token accounting and cost (FR-P3, FR-O4).
 * Prices are USD per 1M tokens and are user-editable (config file overrides defaults).
 */
import { countTokens as gptCount } from 'gpt-tokenizer/encoding/o200k_base';
import type { ChatMessage, Usage } from './types.ts';

export interface ModelPrice {
  /** USD per 1M input tokens */
  input: number;
  /** USD per 1M output tokens */
  output: number;
  /** USD per 1M cached input tokens (defaults to input) */
  cachedInput?: number;
}

/**
 * Default price table. Free tiers cost 0. "Reference" prices let us report
 * a notional cost for free runs so modes can be compared in money as well as tokens.
 */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  'free/*': { input: 0, output: 0 },
  // Reference price used for notional cost comparisons (DeepSeek-class cheap cloud model).
  'reference/cheap': { input: 0.28, output: 1.1, cachedInput: 0.028 },
  // Reference price for a strong cloud model.
  'reference/strong': { input: 3, output: 15, cachedInput: 0.3 },
};

export class PriceTable {
  private prices: Record<string, ModelPrice>;
  constructor(overrides: Record<string, ModelPrice> = {}) {
    this.prices = { ...DEFAULT_PRICES, ...overrides };
  }

  /** Exact match, then longest wildcard prefix ("free/*"). */
  get(model: string): ModelPrice | undefined {
    const exact = this.prices[model];
    if (exact) return exact;
    let best: { len: number; price: ModelPrice } | undefined;
    for (const [pattern, price] of Object.entries(this.prices)) {
      if (!pattern.endsWith('*')) continue;
      const prefix = pattern.slice(0, -1);
      if (model.startsWith(prefix) && (!best || prefix.length > best.len)) best = { len: prefix.length, price };
    }
    return best?.price;
  }

  cost(model: string, usage: Usage): number {
    const p = this.get(model);
    if (!p) return 0;
    const cached = Math.min(usage.cachedTokens, usage.promptTokens);
    const fresh = usage.promptTokens - cached;
    return (
      (fresh * p.input + cached * (p.cachedInput ?? p.input) + usage.completionTokens * p.output) / 1_000_000
    );
  }

  /** Notional cost at a reference price (for comparing modes on free models). */
  notional(usage: Usage, reference = 'reference/cheap'): number {
    const p = this.prices[reference];
    if (!p) return 0;
    return (usage.promptTokens * p.input + usage.completionTokens * p.output) / 1_000_000;
  }
}

/** Approximate token count (o200k encoding). Good enough for budgets and estimates. */
export function countTokens(text: string): number {
  if (!text) return 0;
  try {
    return gptCount(text);
  } catch {
    return Math.ceil(text.length / 3.5);
  }
}

/** Approximate prompt tokens of a chat request (adds per-message overhead like OpenAI's formula). */
export function countMessageTokens(messages: ChatMessage[]): number {
  let n = 3;
  for (const m of messages) n += 4 + countTokens(m.content);
  return n;
}

export function emptyUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, estimated: false };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    estimated: a.estimated || b.estimated,
  };
}
