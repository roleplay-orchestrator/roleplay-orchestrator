/**
 * What is left to spend on OpenRouter, for the live log (docs/logging.md): the key's own limit (GET /key) and the
 * account's credits (GET /credits); the smaller one is what limits play. Readings are refreshed after each turn in
 * the background, and between readings the spend of finished model calls is subtracted, so the number shown at the
 * end of a turn already includes that turn.
 */
import { fetch as undiciFetch, EnvHttpProxyAgent } from 'undici';
import type { Span, TraceEvent } from '../trace/trace.ts';

/** fetch that honours HTTPS_PROXY, as the model client does. */
const proxied: typeof fetch = (() => {
  const dispatcher = process.env.HTTPS_PROXY || process.env.https_proxy ? new EnvHttpProxyAgent() : undefined;
  return ((url: string, init?: RequestInit) => undiciFetch(url, { ...(init as object), ...(dispatcher ? { dispatcher } : {}) } as Parameters<typeof undiciFetch>[1])) as unknown as typeof fetch;
})();

export interface BudgetReading {
  /** Dollars left: the smaller of the key's remaining limit and the account's credits. */
  remaining: number;
  /** What limits it: the key's limit or the account's credits. */
  scope: 'key' | 'account';
  keyLimit?: number;
  keyLeft?: number;
  accountLeft?: number;
}

/** Reads an OpenRouter key and account; undefined when neither answers (no key, another provider, no network). */
export async function openRouterBudget(baseUrl: string, key: string | undefined, headers: Record<string, string> = {}, fetchImpl: typeof fetch = proxied): Promise<BudgetReading | undefined> {
  const get = async (path: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}${path}`, { headers: { ...headers, ...(key ? { Authorization: `Bearer ${key}` } : {}) }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return undefined;
      return ((await res.json()) as { data?: Record<string, unknown> }).data;
    } catch {
      return undefined;
    }
  };
  const [k, c] = await Promise.all([get('/key'), get('/credits')]);
  const keyLimit = typeof k?.limit === 'number' ? k.limit : undefined;
  const keyLeft = typeof k?.limit_remaining === 'number' ? k.limit_remaining : undefined;
  const accountLeft = typeof c?.total_credits === 'number' && typeof c.total_usage === 'number' ? c.total_credits - c.total_usage : undefined;
  if (keyLeft === undefined && accountLeft === undefined) return undefined;
  const byKey = keyLeft !== undefined && (accountLeft === undefined || keyLeft <= accountLeft);
  return { remaining: byKey ? keyLeft! : accountLeft!, scope: byKey ? 'key' : 'account', ...(keyLimit !== undefined ? { keyLimit } : {}), ...(keyLeft !== undefined ? { keyLeft } : {}), ...(accountLeft !== undefined ? { accountLeft } : {}) };
}

export class BudgetWatch {
  private reading?: BudgetReading;
  private spent = 0;
  private pending?: Promise<void>;

  constructor(private readonly read: () => Promise<BudgetReading | undefined>) {}

  /** Tracer listener: counts the cost of finished model calls and refreshes the reading after each turn. */
  readonly listen = (e: TraceEvent): void => {
    if (e.type === 'end' && e.span.kind === 'llm') this.spent += Number((e.span as Span).attrs.costUsd ?? 0) || 0;
    if (e.type === 'note' && e.span.name === 'turn.end') void this.refresh();
  };

  /** Dollars left now: the last reading minus what was spent since; undefined until a reading succeeds. */
  left(): { usd: number; scope: BudgetReading['scope'] } | undefined {
    return this.reading ? { usd: this.reading.remaining - this.spent, scope: this.reading.scope } : undefined;
  }

  last(): BudgetReading | undefined {
    return this.reading;
  }

  /** A fresh reading (one at a time); spend counted while it was on its way is kept. */
  refresh(): Promise<void> {
    this.pending ??= (async () => {
      const before = this.spent;
      const r = await this.read();
      if (r) {
        this.reading = r;
        this.spent -= before;
      }
    })().finally(() => (this.pending = undefined));
    return this.pending;
  }
}

export const money = (usd: number) => `$${usd.toFixed(usd < 10 ? 2 : 0)}`;

/** One line for a start-up banner: "$3.65 left (key limit $28; account $16)". */
export function budgetLine(r: BudgetReading | undefined): string {
  if (!r) return 'unknown (no OpenRouter key answered)';
  const parts = [r.keyLimit !== undefined ? `key limit ${money(r.keyLimit)}` : '', r.accountLeft !== undefined ? `account ${money(r.accountLeft)}` : ''].filter(Boolean);
  return `${money(r.remaining)} left${parts.length ? ` (${parts.join('; ')})` : ''}`;
}

/**
 * A budget watch for the OpenRouter provider of a configuration (the one whose baseUrl is openrouter.ai), reading with
 * its own key or, when it has none, with `key()` (the compat server passes the key its client sent); undefined when the
 * configuration has no OpenRouter provider.
 */
export function openRouterWatch(providers: { baseUrl?: string; apiKey?: string; headers?: Record<string, string> }[], key: () => string | undefined = () => undefined): BudgetWatch | undefined {
  const p = providers.find((x) => x.baseUrl && /openrouter\.ai/.test(x.baseUrl));
  if (!p?.baseUrl) return undefined;
  const baseUrl = p.baseUrl;
  return new BudgetWatch(() => openRouterBudget(baseUrl, p.apiKey || key(), p.headers ?? {}));
}
