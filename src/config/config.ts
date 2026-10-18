/**
 * Configuration: providers, model catalog, roles, prices (FR-P1, FR-A3, FR-P3).
 *
 * Layers, later wins: built-in defaults ← ro.config.default.yaml (in git) ← ro.config.yaml (the player's, gitignored)
 *   ← ro.config.local.yaml ← $RO_CONFIG ← overrides (CLI).
 * Objects merge recursively, arrays replace.
 *
 * Secrets never live in config files: string values may reference the environment as ${VAR} or
 * ${VAR:-default}; an api key written inline (anything but a short placeholder such as "x402") is refused.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { ResponseCache, type CacheMode } from '../llm/cache.ts';
import { LLMClient } from '../llm/client.ts';
import { PriceTable, type ModelPrice } from '../llm/cost.ts';
import type { ModelSpec, ProviderConfig, SamplingParams } from '../llm/types.ts';
import { looksLikeSecret } from '../util/secrets.ts';

const SamplingZ = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    max_tokens: z.number().int().positive().optional(),
    presence_penalty: z.number().min(-2).max(2).optional(),
    frequency_penalty: z.number().min(-2).max(2).optional(),
    seed: z.number().int().optional(),
    stop: z.array(z.string()).optional(),
    /** Reasoning effort, translated per provider dialect (src/llm/client.ts). */
    reasoning: z.enum(['off', 'minimal', 'low', 'medium', 'high']).optional(),
    extra: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const ProviderZ = z
  .object({
    baseUrl: z.string().default(''),
    apiKey: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    timeoutMs: z.number().int().positive().optional(),
    concurrency: z.number().int().positive().optional(),
    transport: z.enum(['http', 'queue']).optional(),
    queueDir: z.string().optional(),
    /** The provider reports the real cost in usage.cost (OpenRouter); used instead of the price table. */
    reportsCost: z.boolean().optional(),
    /** Extra body fields sent with every request to this provider. */
    extraBody: z.record(z.string(), z.unknown()).optional(),
    /** How the provider spells reasoning settings: openrouter, openai, gemini, deepseek (default from baseUrl). */
    dialect: z.enum(['openrouter', 'openai', 'gemini', 'deepseek']).optional(),
    /**
     * Model references "<prefix>/<model>" go to this provider (aistudio/gemini-3.8-flash). A prefix must not be an
     * OpenRouter vendor (google, deepseek, openai…), or "google/…" ids could no longer reach OpenRouter.
     */
    prefix: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
  })
  .strict();

const ModelZ = z
  .object({
    provider: z.string(),
    model: z.string(),
    structured: z.enum(['json_schema', 'json_object', 'prompt']).optional(),
    /** Ignored; kept so older configs still load (the client manages the context in compat play). */
    contextWindow: z.number().int().positive().optional(),
    /** Body fields sent with every request to this model (provider routing and the like). */
    extraBody: z.record(z.string(), z.unknown()).optional(),
    /** Reasoning of a named variant (e.g. "-nr" = off); a role's or a request's own setting wins. */
    reasoning: z.enum(['off', 'minimal', 'low', 'medium', 'high']).optional(),
    note: z.string().optional(),
  })
  .strict();

const RoleZ = z
  .object({
    /** Model alias from `models`, or "provider:model". */
    model: z.string().optional(),
    fallbacks: z.array(z.string()).optional(),
    params: SamplingZ.optional(),
    /** Prompt template id (prompts/<role>/<name>.md → "<role>.<name>"). */
    template: z.string().optional(),
    stream: z.boolean().optional(),
    /** What to do when the answer looks like a refusal: try fallbacks, fail, or accept it. */
    refusal: z.enum(['fallback', 'error', 'ignore']).optional(),
    maxAttempts: z.number().int().positive().optional(),
    repairs: z.number().int().min(0).max(5).optional(),
    /** Compat: parameters that win over the ones the client sends (by default the client's own settings are used). */
    forceParams: SamplingZ.optional(),
  })
  .strict();

const PriceZ = z.object({ input: z.number().min(0), output: z.number().min(0), cachedInput: z.number().min(0).optional() }).strict();

export const ConfigZ = z
  .object({
    version: z.literal(1).default(1),
    /** Provider used when a model is given as a bare id ("free/glm-4.7"). */
    defaultProvider: z.string().default('claw'),
    providers: z.record(z.string(), ProviderZ).default({}),
    models: z.record(z.string(), ModelZ).default({}),
    roles: z.record(z.string(), RoleZ).default({}),
    prices: z.record(z.string(), PriceZ).default({}),
    cache: z
      .object({ dir: z.string().default('runs/cache'), mode: z.enum(['off', 'record', 'replay', 'auto']).default('auto') })
      .strict()
      .default({ dir: 'runs/cache', mode: 'auto' }),
    trace: z.object({ maxBytes: z.number().int().positive().default(50_000_000) }).strict().default({ maxBytes: 50_000_000 }),
  })
  .strict();

export type ConfigData = z.infer<typeof ConfigZ>;

/** Prefix of "openai-compat/<model>/<provider>" references. */
export const OPENAI_COMPAT = 'openai-compat';

/**
 * Vendors of OpenRouter model ids (snapshot of openrouter.ai/api/v1/models, October 2026): a provider prefix equal to
 * one of them would take "google/…" or "deepseek/…" ids away from OpenRouter. Vendors of the catalogue are checked too.
 */
export const OPENROUTER_VENDORS = (
  'aion-labs amazon anthracite-org anthropic apodex arcee-ai bytedance bytedance-seed cognitivecomputations cohere deepseek dots-studio fireworks google gryphe ibm-granite inception inclusionai inference-net liquid mancer meituan meta meta-llama microsoft minimax mistralai moonshotai morph nex-agi nousresearch nvidia openai openrouter perceptron perplexity poolside prism-ml qwen rekaai relace sakana sao10k stepfun tencent thedrummer thinkingmachines typesafe unbiased undi95 upstage writer x-ai xiaomi z-ai'
).split(' ');
export type RoleConfig = z.infer<typeof RoleZ>;

/** Built-in defaults: work out of the box with a local ClawRouter (npx @blockrun/clawrouter). */
export const DEFAULT_CONFIG = {
  version: 1,
  defaultProvider: 'claw',
  providers: {
    claw: {
      baseUrl: '${RO_BASE_URL:-http://localhost:8402/v1}',
      apiKey: '${RO_API_KEY:-x402}',
      concurrency: 6,
      timeoutMs: 180_000,
    },
    queue: { baseUrl: '', transport: 'queue', queueDir: 'runs/queue', concurrency: 8, timeoutMs: 3 * 60 * 60_000 },
  },
  models: {
    'ds-flash': { provider: 'claw', model: 'free/deepseek-v4-flash', structured: 'json_object', note: 'free tier; always reasons' },
    'mistral-l3': { provider: 'claw', model: 'free/mistral-large-3-675b', structured: 'json_object', note: 'free tier' },
    qwen35: { provider: 'claw', model: 'free/qwen3.5-122b-a10b', structured: 'json_object', note: 'free tier; always reasons' },
    glm47: { provider: 'claw', model: 'free/glm-4.7', structured: 'json_object', note: 'free tier; always reasons' },
    'gpt-oss': { provider: 'claw', model: 'free/gpt-oss-120b', structured: 'json_object', note: 'free tier' },
    sonnet: { provider: 'queue', model: 'claude-sonnet', structured: 'prompt', note: 'Claude sub-agent per request' },
    opus: { provider: 'queue', model: 'claude-opus', structured: 'prompt', note: 'Claude sub-agent per request' },
  },
  roles: {
    default: { model: '${RO_MODEL:-ds-flash}', params: { temperature: 0.8, max_tokens: 4000 }, refusal: 'fallback' },
    baseline: { template: 'baseline.main', stream: true },
    judge: { model: 'glm47', fallbacks: ['ds-flash', 'mistral-l3', 'qwen35'], params: { temperature: 0, max_tokens: 3000 }, refusal: 'error' },
  },
  prices: {},
  cache: { dir: 'runs/cache', mode: 'auto' },
  trace: { maxBytes: 50_000_000 },
} satisfies z.input<typeof ConfigZ>;

export interface ResolvedRole {
  name: string;
  spec: ModelSpec;
  fallbacks: ModelSpec[];
  params: SamplingParams;
  template?: string;
  stream: boolean;
  refusal: 'fallback' | 'error' | 'ignore';
  maxAttempts?: number;
  repairs?: number;
  forceParams?: SamplingParams;
}

export interface LoadOptions {
  /** Directory with ro.config.yaml (default: cwd). */
  dir?: string;
  /** Extra config files applied after the standard ones. */
  files?: string[];
  /** Highest-priority overrides (CLI). */
  overrides?: unknown;
  /** Environment for ${VAR} interpolation (default: process.env). */
  env?: Record<string, string | undefined>;
  /** Skip the standard files (tests). */
  noFiles?: boolean;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const PLACEHOLDER_KEY_RE = /^[A-Za-z0-9_-]{0,16}$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (!isObject(base) || !isObject(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

/** Refuses literal secrets in a raw (pre-interpolation) config layer. */
function checkNoInlineSecrets(raw: unknown, source: string): void {
  if (!isObject(raw)) return;
  const providers = raw.providers;
  if (isObject(providers)) {
    for (const [id, p] of Object.entries(providers)) {
      if (!isObject(p)) continue;
      const key = p.apiKey;
      if (typeof key === 'string' && !/^\$\{[A-Z0-9_]+(?::-[^}]*)?\}$/.test(key) && !PLACEHOLDER_KEY_RE.test(key)) {
        throw new ConfigError(
          `${source}: providers.${id}.apiKey looks like a real key. Put it in the environment (.env) and write apiKey: \${YOUR_VAR} instead.`,
        );
      }
      for (const [h, v] of Object.entries(isObject(p.headers) ? p.headers : {})) {
        if (typeof v === 'string' && !v.startsWith('${') && (looksLikeSecret(v) || /^authorization$/i.test(h))) {
          throw new ConfigError(`${source}: providers.${id}.headers.${h} must reference the environment (\${VAR}).`);
        }
      }
    }
  }
  // Any other string that looks like a secret is refused too.
  const walk = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      if (!v.includes('${') && looksLikeSecret(v)) throw new ConfigError(`${source}: ${path} looks like a secret; reference the environment instead.`);
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (isObject(v)) for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(raw, '');
}

/** Replaces ${VAR} and ${VAR:-default} in every string. */
export function interpolate(value: unknown, env: Record<string, string | undefined>, missing: string[] = []): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_m, name: string, def: string | undefined) => {
      const v = env[name];
      if (v !== undefined && v !== '') return v;
      if (def !== undefined) return def;
      missing.push(name);
      return '';
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolate(v, env, missing));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolate(v, env, missing)]));
  return value;
}

function readLayer(path: string): unknown {
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ConfigError(`${path}: invalid YAML: ${(e as Error).message}`);
  }
  if (raw === null || raw === undefined) return {};
  if (!isObject(raw)) throw new ConfigError(`${path}: top level must be a mapping`);
  checkNoInlineSecrets(raw, path);
  return raw;
}

export class Config {
  /** Environment variables referenced but not set (and without default). */
  readonly missingEnv: string[];
  /** Files that were applied, in order. */
  readonly sources: string[];

  constructor(
    readonly data: ConfigData,
    sources: string[] = [],
    missingEnv: string[] = [],
  ) {
    this.sources = sources;
    this.missingEnv = missingEnv;
    for (const [name, role] of Object.entries(data.roles)) {
      if (role.model) this.model(role.model, `roles.${name}.model`);
      for (const f of role.fallbacks ?? []) this.model(f, `roles.${name}.fallbacks`);
    }
    // A provider prefix that is also a vendor of OpenRouter ids in the catalogue would hide those ids.
    const vendors = new Set([...OPENROUTER_VENDORS, ...Object.values(data.models).map((m) => m.model.split('/')[0]!.replace(/^~/, ''))]);
    for (const [id, p] of Object.entries(data.providers)) {
      if (!p.prefix) continue;
      if (p.prefix === OPENAI_COMPAT || vendors.has(p.prefix)) throw new ConfigError(`providers.${id}.prefix "${p.prefix}" collides with ${p.prefix === OPENAI_COMPAT ? 'the openai-compat/ form' : 'a vendor of OpenRouter model ids'}; pick another (e.g. ${p.prefix}-api)`);
      if (Object.entries(data.providers).some(([other, q]) => other !== id && q.prefix === p.prefix)) throw new ConfigError(`providers.${id}.prefix "${p.prefix}" is used by two providers`);
    }
    for (const [alias, m] of Object.entries(data.models)) {
      if (!data.providers[m.provider]) throw new ConfigError(`models.${alias}: unknown provider "${m.provider}"`);
    }
  }

  static load(opts: LoadOptions = {}): Config {
    const dir = opts.dir ?? process.cwd();
    // Keys live in .env next to ro.config.yaml (never committed); variables already in the environment win.
    if (!opts.noFiles && !opts.env && existsSync(join(dir, '.env'))) process.loadEnvFile(join(dir, '.env'));
    const env = opts.env ?? process.env;
    const sources: string[] = [];
    checkNoInlineSecrets(DEFAULT_CONFIG, 'defaults');
    let merged: unknown = DEFAULT_CONFIG;
    // The repository's defaults, then the player's own file (gitignored), then a local one (kept for older setups).
    const files = opts.noFiles ? [] : [join(dir, 'ro.config.default.yaml'), join(dir, 'ro.config.yaml'), join(dir, 'ro.config.local.yaml')];
    if (!opts.noFiles && env.RO_CONFIG) files.push(...env.RO_CONFIG.split(',').filter(Boolean));
    files.push(...(opts.files ?? []));
    for (const f of files) {
      if (!existsSync(f)) continue;
      merged = deepMerge(merged, readLayer(f));
      sources.push(f);
    }
    if (opts.overrides !== undefined) {
      checkNoInlineSecrets(opts.overrides, 'overrides');
      merged = deepMerge(merged, opts.overrides);
    }
    const missing: string[] = [];
    const interpolated = interpolate(merged, env, missing);
    const parsed = ConfigZ.safeParse(interpolated);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new ConfigError(`Invalid configuration: ${issues}`);
    }
    return new Config(parsed.data, sources, [...new Set(missing)]);
  }

  /** A copy with overrides applied (already-interpolated data; no secrets allowed in overrides). */
  derive(overrides: unknown): Config {
    checkNoInlineSecrets(overrides, 'overrides');
    const parsed = ConfigZ.safeParse(deepMerge(this.data, overrides));
    if (!parsed.success) {
      throw new ConfigError(`Invalid configuration override: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    return new Config(parsed.data, this.sources, this.missingEnv);
  }

  /**
   * A copy where every engine role (all roles except judge* and player*) uses the given model.
   * Used by the bench to run the same engines on several models.
   */
  withEngineModel(ref: string): Config {
    this.model(ref, '--models');
    const roles: Record<string, unknown> = { default: { model: ref } };
    for (const [name, r] of Object.entries(this.data.roles)) {
      // Judges and the simulated player stay on their own models: they measure the engine, not play it.
      if (name === 'default' || name.startsWith('judge') || name.startsWith('player')) continue;
      if (r.model) roles[name] = { model: ref };
    }
    return this.derive({ roles });
  }

  /** Alias of a model reference when one exists ("free/glm-4.7" → "glm47"), else a file-safe form of the id. */
  aliasOf(ref: string): string {
    if (this.data.models[ref]) return ref;
    const spec = this.model(ref);
    const found = Object.entries(this.data.models).find(([, m]) => m.provider === spec.provider && m.model === spec.model);
    return found ? found[0] : spec.model.replace(/[^A-Za-z0-9._-]+/g, '_');
  }

  /**
   * Model reference → spec. Accepts an alias, "provider:model", "<prefix>/<model>" for a provider with a prefix
   * (aistudio/gemini-3.8-flash), "openai-compat/<model>/<provider>" for any configured OpenAI-compatible provider, or
   * a bare vendor/model id (the default provider, OpenRouter).
   */
  model(ref: string, where = 'model'): ModelSpec {
    const alias = this.data.models[ref];
    if (alias) return { provider: alias.provider, model: alias.model, structured: alias.structured, extraBody: alias.extraBody, reasoning: alias.reasoning };
    const byId = Object.values(this.data.models).find((m) => m.model === ref);
    if (byId) return { provider: byId.provider, model: byId.model, structured: byId.structured, extraBody: byId.extraBody, reasoning: byId.reasoning };
    const colon = ref.indexOf(':');
    if (colon > 0 && this.data.providers[ref.slice(0, colon)]) {
      return { provider: ref.slice(0, colon), model: ref.slice(colon + 1), structured: 'prompt' };
    }
    const slash = ref.indexOf('/');
    if (slash > 0) {
      const head = ref.slice(0, slash);
      const prefixed = Object.entries(this.data.providers).find(([, p]) => p.prefix === head);
      if (prefixed) return { provider: prefixed[0], model: ref.slice(slash + 1), structured: 'prompt' };
      if (head === OPENAI_COMPAT) {
        const rest = ref.slice(slash + 1);
        const cut = rest.lastIndexOf('/');
        const provider = cut > 0 ? rest.slice(cut + 1) : '';
        if (!this.data.providers[provider]) throw new ConfigError(`${where}: "${ref}" — use openai-compat/<model>/<provider> with a provider from the config's providers (${Object.keys(this.data.providers).join(', ')})`);
        return { provider, model: rest.slice(0, cut), structured: 'prompt' };
      }
      return { provider: this.data.defaultProvider, model: ref, structured: 'prompt' };
    }
    throw new ConfigError(`${where}: unknown model "${ref}" (not an alias in models, not provider:model)`);
  }

  /** Role names may be namespaced ("judge:leak" → "judge" → "default"). */
  role(name: string): ResolvedRole {
    const chain: RoleConfig[] = [];
    const parts = name.split(':');
    for (let i = parts.length; i > 0; i--) {
      const r = this.data.roles[parts.slice(0, i).join(':')];
      if (r) chain.push(r);
    }
    const def = this.data.roles.default ?? {};
    const pick = <K extends keyof RoleConfig>(k: K): RoleConfig[K] | undefined => {
      for (const r of chain) if (r[k] !== undefined) return r[k];
      return def[k];
    };
    const modelRef = pick('model');
    if (!modelRef) throw new ConfigError(`Role "${name}" has no model and roles.default.model is not set`);
    // Params merge: default ← broadest ← most specific.
    let params: SamplingParams = { ...(def.params ?? {}) };
    for (const r of [...chain].reverse()) params = { ...params, ...(r.params ?? {}) };
    return {
      name,
      spec: this.model(modelRef, `roles.${name}.model`),
      fallbacks: (pick('fallbacks') ?? []).map((f) => this.model(f, `roles.${name}.fallbacks`)),
      params,
      template: pick('template'),
      stream: pick('stream') ?? false,
      refusal: pick('refusal') ?? 'fallback',
      maxAttempts: pick('maxAttempts'),
      repairs: pick('repairs'),
      forceParams: pick('forceParams'),
    };
  }

  providers(): ProviderConfig[] {
    return Object.entries(this.data.providers).map(([id, p]) => ({
      id,
      baseUrl: p.baseUrl,
      apiKey: p.apiKey || undefined,
      headers: p.headers,
      timeoutMs: p.timeoutMs,
      concurrency: p.concurrency,
      transport: p.transport,
      queueDir: p.queueDir,
      reportsCost: p.reportsCost,
      extraBody: p.extraBody,
      dialect: p.dialect ?? (/openrouter\.ai/.test(p.baseUrl) ? 'openrouter' : 'openai'),
    }));
  }

  prices(): PriceTable {
    return new PriceTable(this.data.prices as Record<string, ModelPrice>);
  }

  /** LLM client wired with providers, prices and the record/replay cache. */
  createClient(opts: { cacheMode?: CacheMode; cacheDir?: string } = {}): LLMClient {
    const mode = opts.cacheMode ?? this.data.cache.mode;
    const cache = mode === 'off' ? undefined : new ResponseCache(opts.cacheDir ?? this.data.cache.dir, mode);
    return new LLMClient(this.providers(), cache, this.prices());
  }

  /** Config without secrets, for run metadata. */
  snapshot(): unknown {
    const providers = Object.fromEntries(
      Object.entries(this.data.providers).map(([id, p]) => [id, { ...p, apiKey: p.apiKey ? '***' : undefined, headers: p.headers ? '***' : undefined }]),
    );
    return { ...this.data, providers, sources: this.sources };
  }
}
