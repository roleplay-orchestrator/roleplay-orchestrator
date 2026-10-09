/**
 * Model access client (ADR-0005; FR-P1, FR-P3, FR-P4, FR-A2, FR-O1).
 *
 * - OpenAI-compatible Chat Completions over fetch (undici, honours HTTPS_PROXY/NO_PROXY).
 * - Retries with backoff for transient errors, timeouts, per-provider concurrency.
 * - Fallback model chain.
 * - Record/replay cache keyed by the canonical request.
 * - Structured output: response_format when supported, else prompt + tolerant extraction + zod + repair retry.
 * - Every attempt is traced; secrets are masked by the tracer.
 */
import { fetch as undiciFetch, EnvHttpProxyAgent, Agent, type Dispatcher } from 'undici';
import type { z } from 'zod';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ResponseCache, cacheKey, type CacheKeyInput } from './cache.ts';
import { PriceTable, countMessageTokens, countTokens } from './cost.ts';
import { extractJson, stripThinking } from './json.ts';
import {
  LLMError,
  type ChatMessage,
  type ChatRequest,
  type ChatResult,
  type ModelSpec,
  type ProviderConfig,
  type SamplingParams,
  type Usage,
} from './types.ts';
import type { Tracer } from '../trace/trace.ts';

class Semaphore {
  private queue: (() => void)[] = [];
  private active = 0;
  constructor(private readonly limit: number) {}
  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    return () => {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    };
  }
}

export interface CallOptions {
  /** Role name for traces and per-role accounting. */
  role?: string;
  tracer?: Tracer;
  /** Repeated-sample discriminator for the replay cache (run index, swipe index…). */
  variant?: string;
  /** Models to try if the primary fails after retries. */
  fallbacks?: ModelSpec[];
  /** Max attempts per model for transient errors (default 4). */
  maxAttempts?: number;
  /** Extra trace attributes. */
  traceAttrs?: Record<string, unknown>;
}

export interface JsonCallOptions extends CallOptions {
  /** Name of the schema (goes to response_format and traces). */
  schemaName?: string;
  /** JSON Schema for response_format=json_schema; derived from zod if omitted. */
  jsonSchema?: Record<string, unknown>;
  /** Number of repair round-trips after a schema failure (default 1). */
  repairs?: number;
}

export interface JsonResult<T> {
  data: T;
  result: ChatResult;
  /** Total model calls spent including repairs and fallbacks. */
  calls: number;
  /** Aggregated usage of all calls. */
  usage: Usage;
}

const REFUSAL_RE =
  /^(?:\s*)(?:I'm sorry|I am sorry|I can(?:'|no)t (?:help|assist|continue|comply|provide|create|write)|I won't|I will not|As an AI|Sorry, but I can)/i;

export function looksLikeRefusal(text: string): boolean {
  return REFUSAL_RE.test(text.trim().slice(0, 200));
}

export class LLMClient {
  private readonly providers = new Map<string, ProviderConfig>();
  private readonly semaphores = new Map<string, Semaphore>();
  private readonly dispatcher: Dispatcher;
  readonly prices: PriceTable;
  /** Running totals for the session (FR-O4). */
  readonly totals = { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, failures: 0 };

  constructor(
    providers: ProviderConfig[],
    private readonly cache?: ResponseCache,
    prices?: PriceTable,
  ) {
    for (const p of providers) {
      this.providers.set(p.id, p);
      this.semaphores.set(p.id, new Semaphore(p.concurrency ?? 4));
    }
    this.prices = prices ?? new PriceTable();
    this.dispatcher =
      process.env.HTTPS_PROXY || process.env.https_proxy
        ? new EnvHttpProxyAgent({ headersTimeout: 600_000, bodyTimeout: 600_000 })
        : new Agent({ headersTimeout: 600_000, bodyTimeout: 600_000 });
  }

  provider(id: string): ProviderConfig {
    const p = this.providers.get(id);
    if (!p) throw new Error(`Unknown provider "${id}"`);
    return p;
  }

  /** Plain text chat with retries, fallbacks, cache and tracing. */
  async chat(spec: ModelSpec, req: ChatRequest, opts: CallOptions = {}): Promise<ChatResult> {
    const chain = [spec, ...(opts.fallbacks ?? [])];
    let lastError: unknown;
    for (const model of chain) {
      try {
        return await this.chatOne(model, req, opts, undefined);
      } catch (e) {
        lastError = e;
        if (e instanceof LLMError && (e.kind === 'replay_miss' || e.kind === 'client')) {
          // Client errors (bad request) won't be fixed by another model of the same request, but try anyway once.
          if (e.kind === 'replay_miss') throw e;
        }
      }
    }
    this.totals.failures++;
    throw lastError;
  }

  /**
   * Structured output. Returns validated data or throws LLMError('schema') after repairs and fallbacks.
   */
  async chatJSON<T>(
    spec: ModelSpec,
    req: ChatRequest,
    schema: z.ZodType<T>,
    opts: JsonCallOptions = {},
  ): Promise<JsonResult<T>> {
    const chain = [spec, ...(opts.fallbacks ?? [])];
    let calls = 0;
    let usage: Usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, estimated: false };
    let lastErr: unknown;
    for (const model of chain) {
      const mode = model.structured ?? 'prompt';
      let responseFormat: Record<string, unknown> | undefined;
      if (mode === 'json_object') responseFormat = { type: 'json_object' };
      else if (mode === 'json_schema') {
        const js = opts.jsonSchema ?? (await zodToJsonSchema(schema));
        responseFormat = {
          type: 'json_schema',
          json_schema: { name: opts.schemaName ?? 'response', schema: js, strict: false },
        };
      }
      let messages = req.messages;
      const repairs = opts.repairs ?? 1;
      for (let attempt = 0; attempt <= repairs; attempt++) {
        let result: ChatResult;
        try {
          result = await this.chatOne(model, { ...req, messages }, opts, responseFormat, attempt > 0 ? `repair${attempt}` : undefined);
        } catch (e) {
          lastErr = e;
          if (e instanceof LLMError && e.kind === 'replay_miss') throw e;
          break; // try next model in chain
        }
        calls++;
        usage = addU(usage, result.usage);
        const extracted = extractJson(result.content);
        if (!extracted) {
          lastErr = new LLMError('No JSON found in model output', 'schema', undefined, result.content.slice(0, 2000));
          messages = repairMessages(req.messages, result.content, 'The reply did not contain a JSON object.');
          continue;
        }
        const parsed = schema.safeParse(extracted.value);
        if (parsed.success) return { data: parsed.data, result, calls, usage };
        const issues = parsed.error.issues
          .slice(0, 8)
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; ');
        lastErr = new LLMError(`Schema validation failed: ${issues}`, 'schema', undefined, result.content.slice(0, 2000));
        messages = repairMessages(req.messages, result.content, `The JSON did not match the required schema: ${issues}.`);
      }
    }
    this.totals.failures++;
    throw lastErr instanceof Error ? lastErr : new LLMError('Structured output failed', 'schema');
  }

  private async chatOne(
    spec: ModelSpec,
    req: ChatRequest,
    opts: CallOptions,
    responseFormat: Record<string, unknown> | undefined,
    variantSuffix?: string,
  ): Promise<ChatResult> {
    const provider = this.provider(spec.provider);
    const params: SamplingParams = { ...req.params };
    if (req.sampleKey && params.seed === undefined) params.seed = seedFrom(req.sampleKey);
    const keyInput: CacheKeyInput = {
      provider: provider.id,
      model: spec.model,
      messages: req.messages,
      params,
      variant: [opts.variant, variantSuffix].filter(Boolean).join('/') || undefined,
      responseFormat,
    };
    const key = cacheKey(keyInput);
    const tracer = opts.tracer;
    const span = tracer?.start('llm', opts.role ?? 'llm', {
      role: opts.role,
      provider: provider.id,
      model: spec.model,
      params,
      responseFormat: responseFormat ? (responseFormat.type as string) : undefined,
      messages: req.messages,
      cacheKey: key,
      ...opts.traceAttrs,
    });

    const cached = this.cache?.get(key);
    if (cached) {
      const r: ChatResult = { ...cached.result, source: 'replay', latencyMs: 0 };
      this.account(r);
      if (span && tracer) tracer.end(span, resultAttrs(r));
      return r;
    }
    if (this.cache?.mode === 'replay') {
      const err = new LLMError(`Replay miss for ${spec.model} (${key.slice(0, 12)})`, 'replay_miss');
      if (span && tracer) tracer.end(span, {}, err);
      throw err;
    }

    const maxAttempts = opts.maxAttempts ?? 5;
    let maxTokens = params.max_tokens;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts + 4; attempt++) {
      const release = await this.semaphores.get(provider.id)!.acquire();
      const started = Date.now();
      try {
        const raw =
          provider.transport === 'queue'
            ? await this.queueCall(provider, spec, req.messages, { ...params, max_tokens: maxTokens }, responseFormat, key)
            : await this.httpCall(provider, spec, req.messages, { ...params, max_tokens: maxTokens }, responseFormat, req.noCache);
        const latencyMs = Date.now() - started;
        const choice = raw.choices?.[0];
        let content: string = choice?.message?.content ?? '';
        let reasoning: string | undefined = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? undefined;
        const stripped = stripThinking(content);
        if (stripped.thinking) {
          content = stripped.text;
          reasoning = [reasoning, stripped.thinking].filter(Boolean).join('\n');
        }
        const finishReason: string | undefined = choice?.finish_reason ?? undefined;
        const usage = toUsage(raw.usage, req.messages, content, reasoning);
        if (!content.trim()) {
          // Typical for reasoning models that spent the budget on thinking.
          if (finishReason === 'length' && maxTokens) maxTokens = Math.min(maxTokens * 2, 32_000);
          throw new LLMError(`Empty content (finish_reason=${finishReason})`, 'empty');
        }
        const result: ChatResult = {
          content,
          reasoning,
          finishReason,
          usage,
          model: typeof raw.model === 'string' ? raw.model : spec.model,
          provider: provider.id,
          latencyMs,
          costUsd: this.prices.cost(spec.model, usage),
          source: 'live',
          attempts: attempt,
        };
        this.cache?.put({ key, recordedAt: new Date().toISOString(), request: keyInput, result });
        this.account(result);
        if (span && tracer) tracer.end(span, resultAttrs(result));
        return result;
      } catch (e) {
        lastError = e;
        const err = e instanceof LLMError ? e : classifyError(e);
        if (span && tracer) tracer.event(span, 'attempt_failed', { attempt, kind: err.kind, status: err.status, message: err.message });
        // Rate limits on free tiers are frequent and transient: allow extra patience for them.
        const limit = err.kind === 'rate_limit' ? maxAttempts + 4 : maxAttempts;
        if (!err.retryable || attempt >= limit) {
          if (span && tracer) tracer.end(span, { attempts: attempt }, err);
          throw err;
        }
        const retryAfter = (err as LLMError & { retryAfterMs?: number }).retryAfterMs;
        // Free tiers answer 429 "capacity exhausted" under load: back off much longer than for network blips.
        const base = err.kind === 'rate_limit' ? 5000 : 1000;
        const backoff = retryAfter ?? Math.min(60_000, base * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);
        await new Promise((r) => setTimeout(r, backoff));
      } finally {
        release();
      }
    }
    throw lastError;
  }

  private async httpCall(
    provider: ProviderConfig,
    spec: ModelSpec,
    messages: ChatMessage[],
    params: SamplingParams,
    responseFormat: Record<string, unknown> | undefined,
    noCache?: boolean,
  ): Promise<any> {
    const { extra, ...std } = params;
    const body: Record<string, unknown> = { model: spec.model, messages, stream: false, ...std, ...extra };
    if (responseFormat) body.response_format = responseFormat;
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...provider.headers };
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    if (noCache) headers['Cache-Control'] = 'no-cache';
    const url = provider.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    let res;
    try {
      res = await undiciFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(provider.timeoutMs ?? 180_000),
        dispatcher: this.dispatcher,
      });
    } catch (e) {
      throw classifyError(e);
    }
    const text = await res.text();
    if (!res.ok) {
      const kind = res.status === 429 ? 'rate_limit' : res.status >= 500 ? 'server' : 'client';
      const err = new LLMError(`HTTP ${res.status}: ${text.slice(0, 500)}`, kind, res.status, text.slice(0, 2000)) as LLMError & {
        retryAfterMs?: number;
      };
      const ra = Number(res.headers.get('retry-after'));
      if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = Math.min(ra * 1000, 60_000);
      throw err;
    }
    try {
      const json = JSON.parse(text);
      if (json?.error) throw new LLMError(`Provider error: ${JSON.stringify(json.error).slice(0, 500)}`, 'server', res.status, text.slice(0, 2000));
      return json;
    } catch (e) {
      if (e instanceof LLMError) throw e;
      throw new LLMError(`Invalid JSON from provider: ${text.slice(0, 300)}`, 'server', res.status);
    }
  }

  /** File-queue transport: an external worker answers each request (see ProviderConfig.transport). */
  private async queueCall(
    provider: ProviderConfig,
    spec: ModelSpec,
    messages: ChatMessage[],
    params: SamplingParams,
    responseFormat: Record<string, unknown> | undefined,
    key: string,
  ): Promise<any> {
    const dir = provider.queueDir ?? 'runs/queue';
    const id = key.slice(0, 24);
    mkdirSync(join(dir, 'pending'), { recursive: true });
    mkdirSync(join(dir, 'done'), { recursive: true });
    const pending = join(dir, 'pending', `${id}.json`);
    const done = join(dir, 'done', `${id}.json`);
    const doneTxt = join(dir, 'done', `${id}.txt`);
    if (!existsSync(done) && !existsSync(doneTxt)) {
      writeFileSync(pending, JSON.stringify({ id, model: spec.model, wantsJson: !!responseFormat, params, messages }, null, 1));
    }
    const deadline = Date.now() + (provider.timeoutMs ?? 60 * 60_000);
    while (Date.now() < deadline) {
      if (existsSync(doneTxt)) {
        // Plain-text answer: easier for a worker than writing escaped JSON.
        await new Promise((res) => setTimeout(res, 500));
        const content = readFileSync(doneTxt, 'utf8');
        if (existsSync(pending)) unlinkSync(pending);
        return { choices: [{ message: { content }, finish_reason: 'stop' }], model: spec.model };
      }
      if (existsSync(done)) {
        try {
          const r = JSON.parse(readFileSync(done, 'utf8')) as { content?: string };
          if (typeof r.content === 'string') {
            if (existsSync(pending)) unlinkSync(pending);
            return { choices: [{ message: { content: r.content }, finish_reason: 'stop' }], model: spec.model };
          }
        } catch {
          // being written — retry shortly
        }
      }
      await new Promise((res) => setTimeout(res, 1500));
    }
    throw new LLMError(`Queue timeout for ${id}`, 'timeout');
  }

  private account(r: ChatResult): void {
    this.totals.calls++;
    this.totals.promptTokens += r.usage.promptTokens;
    this.totals.completionTokens += r.usage.completionTokens;
    this.totals.costUsd += r.costUsd;
  }
}

/** FNV-1a 32-bit → positive 31-bit seed. */
export function seedFrom(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) & 0x7fffffff;
}

function addU(a: Usage, b: Usage): Usage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    estimated: a.estimated || b.estimated,
  };
}

function toUsage(u: any, messages: ChatMessage[], content: string, reasoning?: string): Usage {
  if (u && typeof u.prompt_tokens === 'number') {
    return {
      promptTokens: u.prompt_tokens,
      completionTokens: u.completion_tokens ?? 0,
      cachedTokens: u.prompt_tokens_details?.cached_tokens ?? u.cache_read_input_tokens ?? 0,
      reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
      estimated: false,
    };
  }
  return {
    promptTokens: countMessageTokens(messages),
    completionTokens: countTokens(content) + (reasoning ? countTokens(reasoning) : 0),
    cachedTokens: 0,
    reasoningTokens: reasoning ? countTokens(reasoning) : 0,
    estimated: true,
  };
}

function classifyError(e: unknown): LLMError {
  if (e instanceof LLMError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  const name = e instanceof Error ? e.name : '';
  if (name === 'TimeoutError' || /timeout|aborted/i.test(msg)) return new LLMError(msg, 'timeout');
  return new LLMError(msg, 'network');
}

function resultAttrs(r: ChatResult): Record<string, unknown> {
  return {
    content: r.content,
    reasoning: r.reasoning ? r.reasoning.slice(0, 4000) : undefined,
    finishReason: r.finishReason,
    usage: r.usage,
    costUsd: r.costUsd,
    latencyMs: r.latencyMs,
    source: r.source,
    attempts: r.attempts,
    answeredBy: r.model,
  };
}

function repairMessages(original: ChatMessage[], badOutput: string, problem: string): ChatMessage[] {
  return [
    ...original,
    { role: 'assistant', content: badOutput.slice(0, 6000) },
    {
      role: 'user',
      content: `${problem} Reply again with ONLY the corrected JSON object — no prose, no code fences.`,
    },
  ];
}

async function zodToJsonSchema(schema: z.ZodType<unknown>): Promise<Record<string, unknown>> {
  const { z } = await import('zod');
  return z.toJSONSchema(schema) as Record<string, unknown>;
}

/** Convenience: builds a client from env (RO_BASE_URL, RO_API_KEY). */
export function providerFromEnv(id = 'default'): ProviderConfig {
  return {
    id,
    baseUrl: process.env.RO_BASE_URL ?? 'http://localhost:8402/v1',
    apiKey: process.env.RO_API_KEY ?? 'x402',
    concurrency: Number(process.env.RO_CONCURRENCY ?? 6),
  };
}
