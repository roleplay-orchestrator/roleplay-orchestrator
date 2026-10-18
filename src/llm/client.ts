/**
 * Model access client (ADR-0005; FR-P1, FR-P3, FR-P4, FR-A2, FR-P6, FR-O1).
 *
 * - OpenAI-compatible Chat Completions over fetch (undici, honours HTTPS_PROXY/NO_PROXY).
 * - Optional streaming (SSE) with time-to-first-token; errors sent inside a 200 stream are detected.
 * - Retries with backoff for transient errors, timeouts, per-provider concurrency.
 * - Fallback model chain; refusals can route to the next model (per-call policy).
 * - Record/replay cache keyed by the canonical request.
 * - Structured output: response_format when supported, else prompt + tolerant extraction + zod + repair retry.
 * - Accounting per role and model; validity statistics of structured outputs (§11).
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
  type Usage, type ToolCall, type ReasoningLevel, type ProviderDialect } from './types.ts';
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

/** A piece of a streamed answer. `reset` means: discard what was shown, a retry starts over. */
export interface StreamDelta {
  content?: string;
  reasoning?: string;
  reset?: boolean;
}

export type RefusalPolicy = 'fallback' | 'error' | 'ignore';

export interface CallOptions {
  /** Role name for traces and per-role accounting. */
  role?: string;
  tracer?: Tracer;
  /** Repeated-sample discriminator for the replay cache (run index, swipe index…). */
  variant?: string;
  /** Models to try if the primary fails after retries. */
  fallbacks?: ModelSpec[];
  /** Max attempts per model for transient errors (default 5; rate limits get 4 more). */
  maxAttempts?: number;
  /** Extra trace attributes. */
  traceAttrs?: Record<string, unknown>;
  /** Stream the answer (SSE). Falls back to a plain call for transports that cannot stream. */
  stream?: boolean;
  /** Receives streamed pieces (also called once with the whole answer on replay). */
  onDelta?: (d: StreamDelta) => void;
  /**
   * What to do when an answer looks like a refusal (FR-P6): "fallback" tries the next model,
   * "error" fails at once, "ignore" accepts the text. Default "ignore" at this level; roles set it.
   */
  refusal?: RefusalPolicy;
  /** Abort signal: cancels the call when the signal fires. */
  signal?: AbortSignal;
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
  /** True when the first answer of the first model was valid. */
  firstTry: boolean;
}

export interface Tally {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  costUsd: number;
  failures: number;
  refusals: number;
  replayed: number;
}

export interface StructuredTally {
  /** chatJSON invocations. */
  calls: number;
  /** Valid on the first answer of the first model. */
  firstTry: number;
  /** Valid after a repair round-trip or on a fallback model. */
  repaired: number;
  /** No valid output after repairs and fallbacks. */
  failed: number;
}

const REFUSAL_RE = new RegExp(
  [
    String.raw`^\s*(?:I'm sorry|I am sorry|I apologi[sz]e)\b[^.]{0,80}\b(?:can(?:'|no)?t|won't|unable|not able)`,
    String.raw`^\s*I can(?:'|no)t (?:help|assist|continue|comply|provide|create|write|fulfil+|engage|generate|produce)`,
    String.raw`^\s*I (?:won't|will not|must decline|have to decline|am unable to|'m unable to|am not able to)`,
    String.raw`^\s*(?:As an AI|As a language model)`,
    String.raw`^\s*Sorry, (?:but )?I can`,
    String.raw`^\s*(?:Извините|Простите|К сожалению)[,!]?\s+(?:но\s+)?я не (?:могу|буду)`,
    String.raw`^\s*Я не (?:могу|буду) (?:помочь|продолжать|продолжить|выполнить|создать|написать|генерировать|участвовать)`,
    String.raw`^\s*Как (?:ИИ|языковая модель)`,
  ].join('|'),
  'i',
);

/** Heuristic refusal detector for the start of an answer (FR-P6). */
export function looksLikeRefusal(text: string): boolean {
  return REFUSAL_RE.test(text.trim().slice(0, 300));
}

function zeroTally(): Tally {
  return { calls: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, costUsd: 0, failures: 0, refusals: 0, replayed: 0 };
}

export class LLMClient {
  private readonly providers = new Map<string, ProviderConfig>();
  private readonly semaphores = new Map<string, Semaphore>();
  private readonly dispatcher: Dispatcher;
  readonly prices: PriceTable;
  /** Running totals for the session (FR-O4). */
  readonly totals = { calls: 0, promptTokens: 0, completionTokens: 0, costUsd: 0, failures: 0, refusals: 0, replayed: 0 };
  readonly byRole = new Map<string, Tally>();
  readonly byModel = new Map<string, Tally>();
  readonly structured: StructuredTally = { calls: 0, firstTry: 0, repaired: 0, failed: 0 };
  readonly structuredByRole = new Map<string, StructuredTally>();
  /** Multiplier for retry backoff (tests set it close to 0). */
  backoffScale = 1;

  constructor(
    providers: ProviderConfig[],
    readonly cache?: ResponseCache,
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

  /** Plain text chat with retries, fallbacks, cache, refusal policy and tracing. */
  async chat(spec: ModelSpec, req: ChatRequest, opts: CallOptions = {}): Promise<ChatResult> {
    const chain = [spec, ...(opts.fallbacks ?? [])];
    let lastError: unknown;
    const refusedBy: string[] = [];
    for (const model of chain) {
      try {
        return await this.chatOne(model, req, opts, undefined);
      } catch (e) {
        lastError = e;
        if (e instanceof LLMError) {
          if (e.kind === 'replay_miss' || e.kind === 'abort' || unknownModel(e)) throw e;
          if (e.kind === 'refusal') {
            refusedBy.push(model.model);
            if (opts.refusal === 'error') break;
          }
        }
        // Whatever was streamed from this model is void now.
        opts.onDelta?.({ reset: true });
      }
    }
    this.countFailure(opts.role, spec.model);
    if (refusedBy.length && lastError instanceof LLMError && lastError.kind === 'refusal') {
      throw new LLMError(
        `Model${refusedBy.length > 1 ? 's' : ''} ${refusedBy.join(', ')} refused to answer for role "${opts.role ?? 'llm'}". Try another model for this role.`,
        'refusal',
        undefined,
        lastError.body,
      );
    }
    throw lastError;
  }

  /**
   * Structured output. Returns validated data or throws LLMError('schema') after repairs and fallbacks.
   */
  async chatJSON<T>(spec: ModelSpec, req: ChatRequest, schema: z.ZodType<T>, opts: JsonCallOptions = {}): Promise<JsonResult<T>> {
    const chain = [spec, ...(opts.fallbacks ?? [])];
    let calls = 0;
    let usage: Usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, reasoningTokens: 0, estimated: false };
    let lastErr: unknown;
    // Structured calls never stream: partial JSON is useless to show.
    const callOpts: CallOptions = { ...opts, stream: false, onDelta: undefined, refusal: 'ignore' };
    for (let m = 0; m < chain.length; m++) {
      const model = chain[m]!;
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
          result = await this.chatOne(model, { ...req, messages }, callOpts, responseFormat, attempt > 0 ? `repair${attempt}` : undefined);
        } catch (e) {
          lastErr = e;
          if (e instanceof LLMError && (e.kind === 'replay_miss' || e.kind === 'abort' || unknownModel(e))) throw e;
          break; // try next model in chain
        }
        calls++;
        usage = addU(usage, result.usage);
        const extracted = extractJson(result.content);
        if (!extracted) {
          if (looksLikeRefusal(result.content)) {
            // A repair round-trip will not change a refusal: go to the next model.
            lastErr = new LLMError(`Model ${model.model} refused (role ${opts.role ?? 'llm'})`, 'refusal', undefined, result.content.slice(0, 2000));
            this.countRefusal(opts.role, model.model);
            if (opts.refusal === 'error') {
              this.countStructured(opts.role, 'failed');
              this.countFailure(opts.role, spec.model);
              throw lastErr;
            }
            break;
          }
          lastErr = new LLMError('No JSON found in model output', 'schema', undefined, result.content.slice(0, 2000));
          messages = repairMessages(req.messages, result.content, 'The reply did not contain a JSON object.');
          continue;
        }
        const parsed = schema.safeParse(extracted.value);
        if (parsed.success) {
          const firstTry = m === 0 && attempt === 0;
          this.countStructured(opts.role, firstTry ? 'firstTry' : 'repaired');
          return { data: parsed.data, result, calls, usage, firstTry };
        }
        const issues = parsed.error.issues
          .slice(0, 8)
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; ');
        lastErr = new LLMError(`Schema validation failed: ${issues}`, 'schema', undefined, result.content.slice(0, 2000));
        messages = repairMessages(req.messages, result.content, `The JSON did not match the required schema: ${issues}.`);
      }
    }
    this.countStructured(opts.role, 'failed');
    this.countFailure(opts.role, spec.model);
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
    // Per-model body fields travel as params.extra, so they are part of the replay key and the request body.
    if (spec.extraBody) params.extra = { ...spec.extraBody, ...params.extra };
    // Reasoning effort in the provider's own spelling; fields the request already sets win.
    const reasoning = params.reasoning ?? spec.reasoning;
    if (reasoning) params.extra = { ...reasoningBody(reasoning, provider.dialect ?? 'openai'), ...params.extra };
    delete params.reasoning;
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
    const streaming = !!opts.stream && provider.transport !== 'queue';
    const span = tracer?.start('llm', opts.role ?? 'llm', {
      role: opts.role,
      provider: provider.id,
      model: spec.model,
      params,
      responseFormat: responseFormat ? (responseFormat.type as string) : undefined,
      stream: streaming || undefined,
      messages: req.messages,
      cacheKey: key,
      ...opts.traceAttrs,
    });

    const cached = this.cache?.get(key);
    if (cached) {
      const r: ChatResult = { ...cached.result, source: 'replay', latencyMs: 0, ttftMs: 0 };
      opts.onDelta?.({ content: r.content });
      this.account(r, opts.role);
      this.checkRefusal(r, opts, span);
      if (span && tracer) tracer.end(span, resultAttrs(r));
      return r;
    }
    if (this.cache?.mode === 'replay') {
      const err = new LLMError(`Replay miss for ${spec.model} (${key.slice(0, 12)})`, 'replay_miss');
      if (span && tracer) tracer.end(span, {}, err);
      throw err;
    }

    if (opts.signal?.aborted) throw new LLMError('Aborted', 'abort');
    const maxAttempts = opts.maxAttempts ?? 5;
    let maxTokens = params.max_tokens;
    let lastError: unknown;
    let emitted = false;
    const onDelta = opts.onDelta
      ? (d: StreamDelta) => {
          if (d.content || d.reasoning) emitted = true;
          opts.onDelta!(d);
        }
      : undefined;
    for (let attempt = 1; attempt <= maxAttempts + 4; attempt++) {
      if (opts.signal?.aborted) throw new LLMError('Aborted', 'abort');
      const release = await this.semaphores.get(provider.id)!.acquire();
      const started = Date.now();
      try {
        if (opts.signal?.aborted) throw new LLMError('Aborted', 'abort');
        if (emitted && onDelta) {
          onDelta({ reset: true });
          emitted = false;
        }
        const callParams = { ...params, max_tokens: maxTokens };
        const raw =
          provider.transport === 'queue'
            ? await this.queueCall(provider, spec, req.messages, callParams, responseFormat, key, opts.signal)
            : streaming
              ? await this.httpStreamCall(provider, spec, req.messages, callParams, responseFormat, req.noCache, started, onDelta, opts.signal)
              : await this.httpCall(provider, spec, req.messages, callParams, responseFormat, req.noCache, opts.signal);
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
        const toolCalls: ToolCall[] | undefined = Array.isArray(choice?.message?.tool_calls) && choice.message.tool_calls.length ? choice.message.tool_calls : undefined;
        if (finishReason === 'content_filter') {
          throw new LLMError(`Provider content filter (finish_reason=content_filter)`, 'refusal', undefined, content.slice(0, 2000));
        }
        const usage = toUsage(raw.usage, req.messages, content, reasoning);
        if (!content.trim() && !toolCalls) {
          // Typical for reasoning models that spent the budget on thinking.
          if (finishReason === 'length' && maxTokens) maxTokens = Math.min(maxTokens * 2, 32_000);
          throw new LLMError(`Empty content (finish_reason=${finishReason})`, 'empty');
        }
        if (!streaming && onDelta) onDelta({ content });
        const result: ChatResult = {
          content,
          reasoning,
          finishReason,
          usage,
          model: typeof raw.model === 'string' ? raw.model : spec.model,
          provider: provider.id,
          latencyMs,
          ttftMs: typeof raw._ttftMs === 'number' ? raw._ttftMs : latencyMs,
          costUsd: provider.reportsCost && typeof raw.usage?.cost === 'number' ? raw.usage.cost : this.prices.cost(spec.model, usage),
          source: 'live',
          attempts: attempt,
          ...(toolCalls ? { toolCalls } : {}),
        };
        this.cache?.put({ key, recordedAt: new Date().toISOString(), request: keyInput, result });
        this.account(result, opts.role);
        this.checkRefusal(result, opts, span);
        if (span && tracer) tracer.end(span, resultAttrs(result));
        return result;
      } catch (e) {
        lastError = e;
        const err = e instanceof LLMError ? e : classifyError(e, opts.signal);
        if (err.kind === 'abort') {
          if (span && tracer && !span.endedAt) tracer.end(span, { attempts: attempt, aborted: true }, err);
          throw err;
        }
        if (err.kind === 'refusal') {
          // Refusals are final for this model (checkRefusal already closed the span).
          if (span && tracer && !span.endedAt) tracer.end(span, { attempts: attempt, refusal: true }, err);
          throw err;
        }
        if (span && tracer) tracer.event(span, 'attempt_failed', { attempt, kind: err.kind, status: err.status, message: err.message });
        // Rate limits on free tiers are frequent and transient: allow extra patience for them.
        const limit = err.kind === 'rate_limit' ? maxAttempts + 4 : maxAttempts;
        if (!err.retryable || attempt >= limit) {
          if (span && tracer) tracer.end(span, { attempts: attempt }, err);
          throw err;
        }
        const retryAfter = (err as LLMError & { retryAfterMs?: number }).retryAfterMs;
        // Free tiers answer 429 "capacity exhausted" under load: back off much longer than for network blips.
        const base = (err.kind === 'rate_limit' ? 5000 : 1000) * this.backoffScale;
        const backoff = retryAfter !== undefined ? retryAfter * this.backoffScale : Math.min(60_000, base * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);
        await new Promise((r) => setTimeout(r, backoff));
      } finally {
        release();
      }
    }
    throw lastError;
  }

  /** Applies the refusal policy to a finished answer. */
  private checkRefusal(r: ChatResult, opts: CallOptions, span: ReturnType<Tracer['start']> | undefined): void {
    if (!opts.refusal || opts.refusal === 'ignore' || !looksLikeRefusal(r.content)) return;
    this.countRefusal(opts.role, r.model);
    const err = new LLMError(`Model ${r.model} refused (role ${opts.role ?? 'llm'})`, 'refusal', undefined, r.content.slice(0, 2000));
    if (span && opts.tracer) opts.tracer.end(span, { ...resultAttrs(r), refusal: true }, err);
    throw err;
  }

  private buildBody(
    spec: ModelSpec,
    messages: ChatMessage[],
    params: SamplingParams,
    responseFormat: Record<string, unknown> | undefined,
    stream: boolean,
  ): Record<string, unknown> {
    const { extra, ...std } = params;
    const body: Record<string, unknown> = { model: spec.model, messages, stream, ...std, ...extra };
    if (stream) body.stream_options = { include_usage: true };
    if (responseFormat) body.response_format = responseFormat;
    for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
    return body;
  }

  private headers(provider: ProviderConfig, noCache?: boolean, stream?: boolean): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...provider.headers };
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    if (noCache) headers['Cache-Control'] = 'no-cache';
    if (stream) headers.Accept = 'text/event-stream';
    return headers;
  }

  private async httpCall(
    provider: ProviderConfig,
    spec: ModelSpec,
    messages: ChatMessage[],
    params: SamplingParams,
    responseFormat: Record<string, unknown> | undefined,
    noCache?: boolean,
    signal?: AbortSignal,
  ): Promise<any> {
    const url = provider.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    let res;
    const timeout = AbortSignal.timeout(provider.timeoutMs ?? 180_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      res = await undiciFetch(url, {
        method: 'POST',
        headers: this.headers(provider, noCache),
        body: JSON.stringify({ ...provider.extraBody, ...this.buildBody(spec, messages, params, responseFormat, false) }),
        signal: combined,
        dispatcher: this.dispatcher,
      });
    } catch (e) {
      throw classifyError(e, signal);
    }
    const text = await res.text();
    if (!res.ok) throw httpError(res.status, text, res.headers.get('retry-after'));
    try {
      const json = JSON.parse(text);
      if (json?.error) throw providerError(json, res.status, text);
      return json;
    } catch (e) {
      if (e instanceof LLMError) throw e;
      throw new LLMError(`Invalid JSON from provider: ${text.slice(0, 300)}`, 'server', res.status);
    }
  }

  /** SSE streaming call. Returns a non-streaming-shaped object plus `_ttftMs`. */
  private async httpStreamCall(
    provider: ProviderConfig,
    spec: ModelSpec,
    messages: ChatMessage[],
    params: SamplingParams,
    responseFormat: Record<string, unknown> | undefined,
    noCache: boolean | undefined,
    started: number,
    onDelta?: (d: StreamDelta) => void,
    signal?: AbortSignal,
  ): Promise<any> {
    const url = provider.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    let res;
    const timeout = AbortSignal.timeout(provider.timeoutMs ?? 180_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      res = await undiciFetch(url, {
        method: 'POST',
        headers: this.headers(provider, noCache, true),
        body: JSON.stringify({ ...provider.extraBody, ...this.buildBody(spec, messages, params, responseFormat, true) }),
        signal: combined,
        dispatcher: this.dispatcher,
      });
    } catch (e) {
      throw classifyError(e, signal);
    }
    if (!res.ok) throw httpError(res.status, await res.text(), res.headers.get('retry-after'));
    const ctype = res.headers.get('content-type') ?? '';
    if (!ctype.includes('text/event-stream')) {
      // Provider ignored stream:true and answered with a plain completion.
      const text = await res.text();
      try {
        const json = JSON.parse(text);
        if (json?.error) throw providerError(json, res.status, text);
        json._ttftMs = Date.now() - started;
        return json;
      } catch (e) {
        if (e instanceof LLMError) throw e;
        throw new LLMError(`Invalid response from provider: ${text.slice(0, 300)}`, 'server', res.status);
      }
    }
    if (!res.body) throw new LLMError('Empty stream body', 'server', res.status);
    let content = '';
    let reasoning = '';
    let finishReason: string | undefined;
    let usage: unknown;
    let model: string | undefined;
    let ttft: number | undefined;
    let done = false;
    const decoder = new TextDecoder();
    let buf = '';
    const handle = (data: string): void => {
      if (data === '[DONE]') {
        done = true;
        return;
      }
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        return; // tolerate junk lines
      }
      if (json?.error) throw providerError(json, 200, data);
      if (typeof json.model === 'string') model = json.model;
      if (json.usage) usage = json.usage;
      const choice = json.choices?.[0];
      if (!choice) return;
      const delta = choice.delta ?? choice.message ?? {};
      const piece: string | undefined = typeof delta.content === 'string' ? delta.content : undefined;
      const think: string | undefined =
        typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : undefined;
      if (think) {
        reasoning += think;
        onDelta?.({ reasoning: think });
      }
      if (piece) {
        if (ttft === undefined) ttft = Date.now() - started;
        content += piece;
        onDelta?.({ content: piece });
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };
    try {
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
          handle(line.slice(5).trimStart());
          if (done) break;
        }
        if (done) break;
      }
      if (!done && buf.startsWith('data:')) handle(buf.slice(5).trim());
    } catch (e) {
      if (e instanceof LLMError) throw e;
      throw classifyError(e, signal);
    }
    if (!done && !finishReason) throw new LLMError('Stream ended before completion', 'network');
    return {
      choices: [{ message: { content, reasoning_content: reasoning || undefined }, finish_reason: finishReason }],
      usage,
      model,
      _ttftMs: ttft ?? Date.now() - started,
    };
  }

  /** File-queue transport: an external worker answers each request (see ProviderConfig.transport). */
  private async queueCall(
    provider: ProviderConfig,
    spec: ModelSpec,
    messages: ChatMessage[],
    params: SamplingParams,
    responseFormat: Record<string, unknown> | undefined,
    key: string,
    signal?: AbortSignal,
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
      if (signal?.aborted) throw new LLMError('Aborted', 'abort');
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

  private tally(map: Map<string, Tally>, key: string): Tally {
    let t = map.get(key);
    if (!t) map.set(key, (t = zeroTally()));
    return t;
  }

  private account(r: ChatResult, role?: string): void {
    this.totals.calls++;
    this.totals.promptTokens += r.usage.promptTokens;
    this.totals.completionTokens += r.usage.completionTokens;
    this.totals.costUsd += r.costUsd;
    if (r.source === 'replay') this.totals.replayed++;
    for (const t of [this.tally(this.byRole, role ?? 'llm'), this.tally(this.byModel, r.model)]) {
      t.calls++;
      t.promptTokens += r.usage.promptTokens;
      t.completionTokens += r.usage.completionTokens;
      t.reasoningTokens += r.usage.reasoningTokens;
      t.costUsd += r.costUsd;
      if (r.source === 'replay') t.replayed++;
    }
  }

  private countFailure(role: string | undefined, model: string): void {
    this.totals.failures++;
    this.tally(this.byRole, role ?? 'llm').failures++;
    this.tally(this.byModel, model).failures++;
  }

  private countRefusal(role: string | undefined, model: string): void {
    this.totals.refusals++;
    this.tally(this.byRole, role ?? 'llm').refusals++;
    this.tally(this.byModel, model).refusals++;
  }

  private countStructured(role: string | undefined, outcome: 'firstTry' | 'repaired' | 'failed'): void {
    const r = role ?? 'llm';
    let t = this.structuredByRole.get(r);
    if (!t) this.structuredByRole.set(r, (t = { calls: 0, firstTry: 0, repaired: 0, failed: 0 }));
    for (const x of [this.structured, t]) {
      x.calls++;
      x[outcome]++;
    }
  }

  /** Plain-object snapshot of all counters (for run metadata and reports). */
  stats(): {
    totals: LLMClient['totals'];
    byRole: Record<string, Tally>;
    byModel: Record<string, Tally>;
    structured: StructuredTally;
    structuredByRole: Record<string, StructuredTally>;
  } {
    return {
      totals: { ...this.totals },
      byRole: Object.fromEntries(this.byRole),
      byModel: Object.fromEntries(this.byModel),
      structured: { ...this.structured },
      structuredByRole: Object.fromEntries(this.structuredByRole),
    };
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

/**
 * Reasoning effort as each provider spells it. OpenRouter: `reasoning: {effort}` or `{enabled: false}` (ignored by
 * models that do not reason). OpenAI-style and Gemini's OpenAI endpoint: `reasoning_effort` ("none" turns Gemini's
 * thinking off; OpenAI models cannot switch it off, so "off" asks for the least). DeepSeek picks reasoning by model.
 */
export function reasoningBody(level: ReasoningLevel, dialect: ProviderDialect): Record<string, unknown> {
  if (dialect === 'openrouter') return level === 'off' ? { reasoning: { enabled: false } } : { reasoning: { effort: level } };
  if (dialect === 'gemini') return { reasoning_effort: level === 'off' ? 'none' : level === 'minimal' ? 'low' : level };
  if (dialect === 'openai') return { reasoning_effort: level === 'off' ? 'minimal' : level };
  return {};
}

/**
 * The provider does not know the model (a typo in a model id): another model would answer in its place, which is
 * never what was asked (the owner's rule: refuse a wrong model, do not substitute), so no fallback is tried.
 */
export function unknownModel(e: LLMError): boolean {
  return e.kind === 'client' && (e.status === 404 || (e.status === 400 && /model/i.test(`${e.message} ${e.body ?? ''}`)));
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

const CONTENT_POLICY_RE = /content[_ -]?(?:policy|filter|management)|moderation|safety system|flagged/i;
const RATE_LIMIT_RE = /\b429\b|rate.?limit|capacity exhausted|too many requests|overloaded|quota/i;

function httpError(status: number, text: string, retryAfterHeader: string | null): LLMError {
  let kind: LLMError['kind'] = status === 429 ? 'rate_limit' : status >= 500 ? 'server' : 'client';
  if (kind === 'client' && CONTENT_POLICY_RE.test(text)) kind = 'refusal';
  const err = new LLMError(`HTTP ${status}: ${text.slice(0, 500)}`, kind, status, text.slice(0, 2000)) as LLMError & { retryAfterMs?: number };
  const ra = Number(retryAfterHeader);
  if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = Math.min(ra * 1000, 60_000);
  return err;
}

/** Error object inside a 200 body or an SSE event (ClawRouter does both). */
function providerError(json: any, status: number, raw: string): LLMError {
  const text = typeof json.error === 'string' ? `${json.error} ${json.message ?? ''} ${json.code ?? ''} ${json.debug ?? ''}` : JSON.stringify(json.error);
  const kind: LLMError['kind'] = RATE_LIMIT_RE.test(text) ? 'rate_limit' : CONTENT_POLICY_RE.test(text) ? 'refusal' : 'server';
  return new LLMError(`Provider error: ${text.slice(0, 500)}`, kind, status, raw.slice(0, 2000));
}

function classifyError(e: unknown, signal?: AbortSignal): LLMError {
  if (e instanceof LLMError) return e;
  if (signal?.aborted) return new LLMError('Aborted', 'abort');
  const msg = e instanceof Error ? e.message : String(e);
  const name = e instanceof Error ? e.name : '';
  if (name === 'AbortError') return new LLMError(msg, 'abort');
  if (name === 'TimeoutError' || /timeout/i.test(msg)) return new LLMError(msg, 'timeout');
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
    ttftMs: r.ttftMs,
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

/** Convenience: builds a provider from env (RO_BASE_URL, RO_API_KEY). Prefer Config.load(). */
export function providerFromEnv(id = 'default'): ProviderConfig {
  return {
    id,
    baseUrl: process.env.RO_BASE_URL ?? 'http://localhost:8402/v1',
    apiKey: process.env.RO_API_KEY ?? 'x402',
    concurrency: Number(process.env.RO_CONCURRENCY ?? 6),
  };
}
