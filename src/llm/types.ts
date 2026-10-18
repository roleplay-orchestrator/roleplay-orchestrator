/**
 * Core types of the model access layer (ADR-0005).
 * The layer speaks the OpenAI-compatible Chat Completions dialect.
 */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Assistant turn that called tools (OpenAI function calling). */
  tool_calls?: ToolCall[];
  /** Tool result: the call it answers. */
  tool_call_id?: string;
}

/** A function the model may call (OpenAI "tools" format). */
export interface ToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** How much a reasoning model thinks; each provider dialect spells it its own way (LLMClient translates). */
export type ReasoningLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high';

/** Sampling parameters that roles may set. Unknown provider-specific extras go to `extra`. */
export interface SamplingParams {
  /** Reasoning effort; translated per provider (OpenRouter `reasoning`, OpenAI and Gemini `reasoning_effort`). */
  reasoning?: ReasoningLevel;
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  seed?: number;
  stop?: string[];
  /** Merged into the request body as-is (e.g. `reasoning_effort`, `top_k`). */
  extra?: Record<string, unknown>;
}

/** How a model is asked for structured output. */
export type StructuredMode = 'json_schema' | 'json_object' | 'prompt';

export interface ModelSpec {
  /** Provider id from the provider registry (e.g. "clawrouter", "openrouter", "local"). */
  provider: string;
  /** Model id as the provider expects it. */
  model: string;
  /** How to request JSON. Defaults to "prompt" (works everywhere). */
  structured?: StructuredMode;
  /** Body fields sent with every request to this model; request `params.extra` wins. */
  extraBody?: Record<string, unknown>;
  /** Reasoning of a named variant ("-nr" aliases: off); a role's or a request's own setting wins. */
  reasoning?: ReasoningLevel;
}

/** Request dialect of an OpenAI-compatible provider: where it differs, e.g. reasoning settings. */
export type ProviderDialect = 'openrouter' | 'openai' | 'gemini' | 'deepseek';

export interface ProviderConfig {
  id: string;
  baseUrl: string;
  /** How this provider spells reasoning settings (default: openrouter for openrouter.ai, else openai). */
  dialect?: ProviderDialect;
  /** API key. Never logged; masked in traces. */
  apiKey?: string;
  /** Extra headers (e.g. OpenRouter's HTTP-Referer). */
  headers?: Record<string, string>;
  /** Request timeout in ms (default 120 000). */
  timeoutMs?: number;
  /** Max concurrent requests to this provider (default 4). */
  concurrency?: number;
  /**
   * Transport. "http" (default) calls an OpenAI-compatible endpoint. "queue" writes each request
   * to <queueDir>/pending/<id>.json and waits for <queueDir>/done/<id>.json — an external worker
   * (for example an isolated Claude sub-agent per request) produces the completion.
   */
  transport?: 'http' | 'queue';
  queueDir?: string;
  /** usage.cost of the response is the real price (OpenRouter); preferred over the price table. */
  reportsCost?: boolean;
  /** Extra body fields sent with every request (e.g. OpenRouter `usage: {include: true}`). */
  extraBody?: Record<string, unknown>;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  /** Prompt tokens served from the provider's prefix cache, if reported. */
  cachedTokens: number;
  /** Tokens spent on hidden reasoning, if reported. */
  reasoningTokens: number;
  /** True when the numbers were estimated locally rather than reported by the provider. */
  estimated: boolean;
}

export interface ChatRequest {
  messages: ChatMessage[];
  params?: SamplingParams;
  /** When true the provider-side response cache is bypassed (swipes, regenerations). */
  noCache?: boolean;
  /**
   * Distinguishes independent samples of an otherwise identical request (run index, swipe index).
   * Turned into the request `seed`, which also defeats proxy-side request deduplication.
   */
  sampleKey?: string;
}

export interface ChatResult {
  content: string;
  reasoning?: string;
  finishReason?: string;
  usage: Usage;
  /** Model that actually answered (as reported by the provider, else the requested one). */
  model: string;
  provider: string;
  latencyMs: number;
  /** Time to the first content token (streaming), else equal to latencyMs; 0 on replay. */
  ttftMs?: number;
  /** Cost in USD computed from the price table (0 for free models). */
  costUsd: number;
  /** Where the answer came from. */
  source: 'live' | 'replay';
  /** Tools the model called instead of (or besides) answering. */
  toolCalls?: ToolCall[];
  /** Number of attempts made (1 = first try succeeded). */
  attempts: number;
}

export class LLMError extends Error {
  constructor(
    message: string,
    public readonly kind:
      | 'network'
      | 'timeout'
      | 'rate_limit'
      | 'server'
      | 'client'
      | 'empty'
      | 'refusal'
      | 'schema'
      | 'replay_miss'
      | 'abort',
    public readonly status?: number,
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'LLMError';
  }

  get retryable(): boolean {
    return ['network', 'timeout', 'rate_limit', 'server', 'empty'].includes(this.kind);
  }
}
