/**
 * Compatibility mode (ADR-0009): an OpenAI-compatible endpoint through which a roleplay frontend (RisuAI,
 * SillyTavern, …) plays with our game-master pipeline on any configured model. The frontend keeps its card,
 * preset and chat; the server adds the GM instructions (a private plan with open promises and the reply size,
 * the style brief), calls the model, and removes the plan from the answer, also while streaming.
 *
 *   POST /v1/chat/completions   (stream or not)
 *   GET  /v1/models              (model aliases of the config)
 *
 * The server is stateless: the frontend sends the whole chat every time. Plans are kept only in the log.
 * First-contact canon (M2, --canon): things the player names aloud are settled once and stored by the chat up to that
 * message (a regenerated answer reuses the decision, an edited message decides again, another chat has its own);
 * the player overrides with ((canon: …)) in a message, and unsure decisions come with a short footnote.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { ChatStore, absorb, playerSettled, type ChatState } from './chats.ts';
import { AssetStream, CardShelf, cardSettingFor, cardText, fixAssets, type CardMatch, type ShelfCard } from './cards.ts';
import { FileCache } from './cache.ts';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config/config.ts';
import { LLMError, type ChatMessage, type ModelSpec, type ReasoningLevel, type SamplingParams } from '../llm/types.ts';
import { LLMClient, unknownModel } from '../llm/client.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import type { Span, Tracer } from '../trace/trace.ts';
import { OWNER_SIZES, splitPlan } from '../engine/baseline.ts';
import { DeskZ, ListenersZ, listenersText, overhearText, publicView, readListeners, type Desk, type Listener, type PublicView } from '../engine/desk.ts';
import { CanonLedger, DecisionZ, canonFootnote, canonNote, parseOverrides, spokenWith, stripFootnote, type CanonRow } from '../engine/canon.ts';
import { ElementsZ, InsertionsZ, checkReply, formatReminder, readFormat, repairReply, type FormatElement, type KeptElement } from '../engine/format.ts';

export interface CompatOptions {
  config: Config;
  llm: LLMClient;
  prompts: PromptLibrary;
  /** Model when the request names none we know (alias, provider:model or vendor/model id). */
  defaultModel: string;
  /** Style fragments (prompts/style/<id>.md) after the GM instructions, e.g. ["size", "plain"]. */
  style?: string[];
  /** Plan the open promises and appointments (default on). */
  promises?: boolean;
  /** Where the instructions go: "end" — a system message after the chat (followed best), "system" — after the first system message. */
  position?: 'end' | 'system';
  /** Tokens added to the frontend's max_tokens for the plan. */
  planTokens?: number;
  /**
   * If set, requests must carry "Authorization: Bearer <key>". If not, and the model's provider has no key of its own
   * (no OPENROUTER_API_KEY on this machine), the key the frontend sends is used for that provider: enter your
   * OpenRouter key as the API key in the client.
   */
  key?: string;
  /** JSONL log of turns with their plans (stays local: data/ is not committed). */
  logFile?: string;
  /** Decide the reply size before each answer with a small call (prompts/gm/size.md); word ranges per size. */
  sizer?: { short: string; medium: string; long: string };
  /** Model for the size decision (default: the answering model). */
  sizerModel?: string;
  /** First-contact canon (M2): 'auto' settles and notes; 'footnote' also shows unsure decisions to the player (the owner's choice). */
  canon?: 'off' | 'auto' | 'footnote';
  /** Model for the desk and canon calls (default: the answering model). */
  canonModel?: string;
  /**
   * Where each chat's canon, the player's points and listeners are kept (one JSON file per chat; stays local under
   * data/; the CLI uses data/compat/chats). Not set — in memory only.
   */
  chatsDir?: string;
  /** Character cards to play with (PNG, CHARX, JSON; data/compat/cards in the CLI). */
  cardsDir?: string;
  /** Switch to a loaded card that matches the request (default true; --no-card-match turns it off). */
  cardMatch?: boolean;
  /** Where listeners, format rules and desk decisions are cached across restarts (data/compat/cache in the CLI). */
  cacheDir?: string;
  /**
   * M1 (docs/research/ignorance.md): the turn desk cuts what nobody in the scene could perceive (thoughts, hidden
   * feelings, plans) from the player's messages — the last one and the earlier ones in the chat — before the GM reads them.
   */
  heard?: boolean;
  /** Model of the turn desk (default: roles.desk.model in the config, else the answering model). */
  deskModel?: string;
  /**
   * Show the GM model's own reasoning and its plan in the client's thoughts block.
   */
  thoughts?: boolean;
  /**
   * What orchestrator pipeline detail to show in the client's thoughts block (independent from thoughts):
   * 'off' — nothing; 'brief' — desk size, cuts, canon one-liners; 'full' — everything;
   * or comma-separated categories: 'desk', 'canon', 'format'.
   */
  displayDetails?: string;
  /**
   * Format for display details: 'plain' (default), 'markdown', or 'html'.
   */
  displayDetailsFormat?: 'plain' | 'markdown' | 'html';
  /**
   * The format keeper (docs/research/format-keeper.md): output elements the card requires (HUD lines, image tags, …),
   * read once per paragraph of the system messages. 'remind' lists them right before the answer; 'repair' adds the
   * missing ones after it, as insertions that never change the reply's words; 'both' does both. Checks are noted.
   */
  format?: 'off' | 'remind' | 'repair' | 'both';
  /** Model of the format keeper's calls (default: roles.format.model in the config, else the answering model). */
  formatModel?: string;
  /** Repair while streaming: 'append' sends only what belongs after the reply; 'hold' sends the reply once repaired. */
  formatStream?: 'append' | 'hold';
  /** Trace of every answer: model calls and notes (the live log listens to it; docs/logging.md). */
  tracer?: Tracer;
  /**
   * The GM instructions and style brief: 'full' (default) adds them to every request; 'off' leaves the GM text to the
   * client's preset (RP CORE, Memorandum…) and keeps only the per-turn notes (size, canon) and the format reminder.
   */
  gmText?: 'full' | 'off';
}

/** Request fields the server handles itself and never passes to the model call. */
const SERVER_FIELDS = new Set(['model', 'messages', 'stream', 'stream_options', 'n', 'tools', 'tool_choice', 'functions', 'function_call', 'response_format', 'user', 'store', 'metadata', 'parallel_tool_calls']);

/** A client's reasoning_effort as our level ("none" turns reasoning off). */
function reasoningLevel(v: unknown): ReasoningLevel | undefined {
  if (typeof v !== 'string') return undefined;
  const x = v.toLowerCase();
  if (x === 'none' || x === 'off' || x === 'disabled') return 'off';
  return (['minimal', 'low', 'medium', 'high'] as const).find((l) => l === x);
}

const SizeZ = z.object({ size: z.enum(['short', 'medium', 'long']), why: z.string().nullish() });

const MessageZ = z.object({ role: z.enum(['system', 'user', 'assistant', 'developer', 'tool']), content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()), z.null()]) }).passthrough();
const RequestZ = z
  .object({
    model: z.string().optional(),
    messages: z.array(MessageZ).min(1),
    stream: z.boolean().optional(),
    temperature: z.number().optional(),
    top_p: z.number().optional(),
    max_tokens: z.number().int().positive().optional(),
    max_completion_tokens: z.number().int().positive().optional(),
    presence_penalty: z.number().optional(),
    frequency_penalty: z.number().optional(),
    stop: z.union([z.string(), z.array(z.string())]).optional(),
  })
  .passthrough();
export type CompatRequest = z.infer<typeof RequestZ>;

/** Text of a message (string or content parts). */
function textOf(m: z.infer<typeof MessageZ>): string {
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => p.text ?? '').join('');
  return '';
}

/**
 * Removes the private plan from a streamed answer. Text is held back until the plan is closed; an answer that
 * does not open with <plan> is released after a short look-ahead (a lone </plan> may still come when a model
 * opens the plan in its hidden reasoning, as Kimi K2.6 does).
 */
export class PlanStripper {
  plan = '';
  private buf = '';
  private state: 'start' | 'plan' | 'pass' = 'start';

  constructor(private readonly lookahead = 400) {}

  push(text: string): string {
    if (this.state === 'pass') return text;
    this.buf += text;
    if (this.state === 'start') {
      const head = this.buf.trimStart().toLowerCase();
      if (head.startsWith('<plan>')) this.state = 'plan';
      else if ('<plan>'.startsWith(head)) return '';
      else {
        const close = this.buf.search(/<\/plan>/i);
        if (close >= 0) return this.release(this.buf.slice(0, close), close);
        if (this.buf.length < this.lookahead) return '';
        this.state = 'pass';
        const out = this.buf;
        this.buf = '';
        return out;
      }
    }
    const close = this.buf.search(/<\/plan>/i);
    if (close < 0) return '';
    return this.release(this.buf.slice(this.buf.toLowerCase().indexOf('<plan>') + '<plan>'.length, close), close);
  }

  /** What is left when the stream ends (an unclosed plan shows nothing). */
  end(): string {
    if (this.state === 'pass') return '';
    const r = splitPlan(this.buf);
    this.plan = r.plan ?? this.plan;
    this.buf = '';
    this.state = 'pass';
    return r.text;
  }

  /** A retry starts the answer over. */
  reset(): void {
    this.buf = '';
    this.plan = '';
    this.state = 'start';
  }

  private release(plan: string, close: number): string {
    this.plan = plan.trim();
    const rest = this.buf.slice(close + '</plan>'.length).replace(/^\s+/, '');
    this.buf = '';
    this.state = 'pass';
    return rest;
  }
}

export class CompatServer {
  private readonly instructions: string;

  /** The chats this server has seen, with what each keeps (canon, the player's points, listeners). */
  readonly chats: ChatStore;
  /** Cards loaded from cardsDir (and added from the server screen). */
  readonly cards: CardShelf;
  /** Switch chats to a matching loaded card (--no-card-match turns it off; the server screen toggles it). */
  cardMatch: boolean;
  private readonly deskCache: Map<string, { desk: Desk; things: boolean }>;
  private readonly listenerCache: Map<string, Listener[]>;
  private readonly formatCache: Map<string, FormatElement[]>;

  constructor(private readonly o: CompatOptions) {
    this.chats = new ChatStore(o.chatsDir);
    this.cards = new CardShelf(o.cardsDir);
    this.cardMatch = o.cardMatch !== false;
    const cache = (name: string) => (o.cacheDir ? `${o.cacheDir}/${name}.jsonl` : undefined);
    this.deskCache = new FileCache(cache('desk'), 5000);
    this.listenerCache = new FileCache(cache('listeners'));
    this.formatCache = new FileCache(cache('format'));
    const style = o.style ?? ['size', 'plain'];
    this.instructions =
      o.gmText === 'off'
        ? ''
        : [
            o.prompts.render('compat.gm', { promises: o.promises !== false, sizes: style.includes('size') }).text,
            ...style.map((id) => o.prompts.render(`style.${id}`, { player: "the user's character" }).text),
          ].join('\n\n');
  }

  /** The chat as the model receives it: plans removed from earlier answers, GM instructions added (unless --gm-text off). */
  messagesFor(req: CompatRequest, heard?: Map<number, string>): ChatMessage[] {
    const msgs: ChatMessage[] = req.messages
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => m.role !== 'tool')
      .map(({ m, i }) => {
        const role = m.role === 'developer' ? 'system' : (m.role as ChatMessage['role']);
        const content = textOf(m);
        // The player's ((canon: …)) points, canon footnotes and shown thoughts are for the frontend, not the story;
        // with M1 on, a player's message is what people in the scene could perceive of it.
        return { role, content: role === 'assistant' ? cleanAnswer(content) : role === 'user' ? (heard?.get(i) ?? parseOverrides(content).text) : content };
      });
    if (!this.instructions) return msgs;
    if (this.o.position === 'system') {
      const i = msgs.findIndex((m) => m.role === 'system');
      if (i >= 0) msgs[i] = { role: 'system', content: `${msgs[i]!.content}\n\n${this.instructions}` };
      else msgs.unshift({ role: 'system', content: this.instructions });
      return msgs;
    }
    return [...msgs, { role: 'system', content: this.instructions }];
  }

  /**
   * The model the request names: an alias of the config, provider:model, <prefix>/<model>, openai-compat/<model>/<provider>
   * or a vendor/model id (OpenRouter). An unknown name is refused (the owner's rule: never play on a model the player
   * did not choose); no name at all means the default.
   */
  modelFor(req: CompatRequest): ModelSpec {
    if (!req.model) return this.o.config.model(this.o.defaultModel);
    try {
      return this.o.config.model(req.model);
    } catch {
      const aliases = Object.keys(this.o.config.data.models);
      const prefixes = Object.values(this.o.config.data.providers).flatMap((p) => (p.prefix ? [`${p.prefix}/`] : []));
      throw new UnknownModelError(
        `Unknown model "${req.model}". Use an alias from the config — ro.config.default.yaml or your ro.config.yaml (${aliases.join(', ')}), provider:model, a full OpenRouter id such as z-ai/glm-5.3-flash${prefixes.length ? `, a provider prefix (${prefixes.join(', ')})` : ''} or openai-compat/<model>/<provider>.`,
      );
    }
  }

  /**
   * Sampling parameters of the GM call: the client's own settings (temperature, penalties, top_k, min_p, seed,
   * reasoning_effort, its "additional parameters"…) over roles.compat.params, and roles.compat.forceParams over both.
   * Fields the server handles itself are not passed on. max_tokens gets room for a plan.
   */
  paramsFor(req: CompatRequest, spec?: ModelSpec): SamplingParams {
    const role = this.o.config.role('compat');
    // OpenRouter spells reasoning its own way: the client's reasoning_effort becomes our level; other providers get it as sent.
    const openrouter = spec ? this.o.config.providers().find((p) => p.id === spec.provider)?.dialect === 'openrouter' : true;
    const { temperature, top_p, presence_penalty, frequency_penalty, stop, seed, max_tokens, max_completion_tokens, reasoning_effort, ...rest } = req as CompatRequest & { seed?: number; reasoning_effort?: string };
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) if (!SERVER_FIELDS.has(k) && v !== undefined && v !== null) extra[k] = v;
    const client: SamplingParams = {
      ...(temperature !== undefined ? { temperature } : {}),
      ...(top_p !== undefined ? { top_p } : {}),
      ...(presence_penalty !== undefined ? { presence_penalty } : {}),
      ...(frequency_penalty !== undefined ? { frequency_penalty } : {}),
      ...(stop !== undefined ? { stop: Array.isArray(stop) ? stop : [stop] } : {}),
      ...(typeof seed === 'number' ? { seed } : {}),
      ...(openrouter && reasoningLevel(reasoning_effort) ? { reasoning: reasoningLevel(reasoning_effort) } : {}),
      ...(Object.keys(extra).length || (!openrouter && reasoning_effort !== undefined) ? { extra: { ...extra, ...(!openrouter && reasoning_effort !== undefined ? { reasoning_effort } : {}) } } : {}),
    };
    const force = role.forceParams ?? {};
    const merged: SamplingParams = { ...role.params, ...client, ...force, extra: { ...role.params.extra, ...client.extra, ...force.extra } };
    if (!Object.keys(merged.extra!).length) delete merged.extra;
    const max = force.max_tokens ?? max_tokens ?? max_completion_tokens ?? role.params.max_tokens ?? 1200;
    return { ...merged, max_tokens: max + (this.o.planTokens ?? 400) };
  }

  listen(port: number, host = '127.0.0.1'): Promise<Server> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        if (e instanceof LLMError && e.kind === 'abort') return;
        if (!res.headersSent) json(res, 500, { error: { message: (e as Error).message, type: 'server_error' } });
        else res.end();
      });
    });
    return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') {
      cors(res).writeHead(204);
      res.end();
      return;
    }
    if (this.o.key && req.headers.authorization !== `Bearer ${this.o.key}`) return json(res, 401, { error: { message: 'Invalid API key', type: 'invalid_request_error' } });
    const path = (req.url ?? '').split('?')[0]!.replace(/\/+$/, '');
    if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
      const data = Object.keys(this.o.config.data.models).map((id) => ({ id, object: 'model', owned_by: 'roleplay-orchestrator' }));
      return json(res, 200, { object: 'list', data });
    }
    if (req.method !== 'POST' || !(path === '/v1/chat/completions' || path === '/chat/completions')) return json(res, 404, { error: { message: `No route ${req.method} ${path}`, type: 'invalid_request_error' } });
    let raw: unknown;
    try {
      raw = JSON.parse((await body(req)) || '{}');
    } catch {
      return json(res, 400, { error: { message: 'Body is not JSON', type: 'invalid_request_error' } });
    }
    const parsed = RequestZ.safeParse(raw);
    if (!parsed.success) return json(res, 400, { error: { message: parsed.error.message, type: 'invalid_request_error' } });
    const r = parsed.data;
    let spec: ModelSpec;
    try {
      spec = this.modelFor(r);
    } catch (e) {
      if (e instanceof UnknownModelError) return json(res, 404, { error: { message: e.message, type: 'invalid_request_error', code: 'model_not_found' } });
      throw e;
    }
    const tracer = this.o.tracer;
    if (!tracer) return this.answer(req, res, r, spec);
    return tracer.run('turn', 'compat', { model: spec.model }, (span) => this.answer(req, res, r, spec, span));
  }

  /** One answer (the turn of the live log): canon and size, the GM call, the plan removed, notes for the log. */
  private async answer(req: IncomingMessage, res: ServerResponse, r: CompatRequest, spec: ModelSpec, turn?: Span): Promise<void> {
    const t0 = Date.now();
    const tracer = this.o.tracer;
    const label = `#${r.messages.filter((m) => m.role === 'user').length}`;
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    req.on('close', onClose);
    res.on('close', onClose);

    try {
      const llm = this.clientFor(req, spec);
      // The player's message this answer replies to; frontends may put system messages (lorebook, notes) after it.
      const at = playerTurn(r);
      const lastMsg = at >= 0 ? r.messages[at]! : undefined;
      const thread = this.chatFor(r);
      const card = this.cardFor(r, thread.chat);
      tracer?.note('turn', { turn: label, chat: `${chatLabel(r)} [${thread.chat.id}]`, ...(card ? { card: card.name } : {}), model: spec.model, input: lastMsg ? textOf(lastMsg) : '(continue)' });
      const canonOn = !!this.o.canon && this.o.canon !== 'off';
      const deskModel = this.auxModel('desk', this.o.deskModel, spec);
      // The desk runs when M1 or canon is on: it cuts the private parts, names the things said aloud and sizes the reply.
      let desk: Desk | undefined;
      let listeners = '';
      let overheard = '';
      if (lastMsg && (this.o.heard || canonOn)) {
        if (this.o.heard) ({ desk: listeners, overheard } = await this.listenersFor(r, thread.chat, card, deskModel, llm, ac.signal));
        const before = [...chatOf(r).slice(0, -1)].reverse().find((m) => m.role === 'assistant')?.text ?? '';
        desk = await this.runDesk(parseOverrides(textOf(lastMsg)).text, before, listeners, canonOn, llm, deskModel, ac.signal);
      }
      const views = this.o.heard ? await this.publicViews(r, at, desk, listeners, overheard, llm, deskModel, ac.signal) : undefined;
      if (desk) tracer?.note('desk', { size: desk.size, why: desk.why, spoke: desk.spoke, cut: views?.last?.cut ?? [], unseen: views?.last?.unseen ?? [], unmatched: views?.last?.unmatched ?? [], things: desk.things ?? [] });
      const messages = this.messagesFor(r, views?.text);
      const canon = canonOn ? await this.canonFor(r, thread, card, spec, llm, desk, ac.signal) : undefined;
      const size = desk?.size && this.o.sizer ? { size: desk.size, note: `[Length of this reply: ${desk.size} — ${this.o.sizer[desk.size]}.]` } : await this.sizeNote(r, spec, llm, ac.signal);
      if (canon?.note) {
        const i = messages.map((m) => m.role).lastIndexOf('user');
        if (i >= 0) messages[i] = { role: 'user', content: `${messages[i]!.content}\n\n${canon.note}` };
      }
      const footnote = this.o.canon === 'footnote' ? (canon?.footnote ?? '') : '';
      if (footnote) tracer?.note('canon.footnote', { text: footnote });
      if (size && !desk?.size) tracer?.note('size', { size: size.size });
      if (size) {
        // After the player's input, as the engine does: the closer to the answer, the better it is followed.
        const i = messages.map((m) => m.role).lastIndexOf('user');
        if (i >= 0) messages[i] = { role: 'user', content: `${messages[i]!.content}\n\n${size.note}` };
      }
      const formatMode = this.o.format ?? 'off';
      const elements = formatMode !== 'off' ? await this.formatFor(r, card, this.auxModel('format', this.o.formatModel, spec), llm, ac.signal) : [];
      if (elements.length && (formatMode === 'remind' || formatMode === 'both')) messages.push({ role: 'system', content: formatReminder(elements) });
      const repairOn = elements.length > 0 && (formatMode === 'repair' || formatMode === 'both');
      const keep = (text: string, endOnly = false) => this.keepFormat(text, elements, repairOn, endOnly, this.auxModel('format', this.o.formatModel, spec), llm, ac.signal);
      const params = this.paramsFor(r, spec);
      const role = this.o.config.role('compat');
      const id = `chatcmpl-ro-${Date.now().toString(36)}`;
      const created = Math.floor(Date.now() / 1000);
      const model = r.model ?? spec.model;
      const call = { messages, params, noCache: true };
      const opts = { role: 'compat', fallbacks: role.fallbacks, refusal: role.refusal, maxAttempts: role.maxAttempts, tracer, signal: ac.signal };

      const shownThoughts = !!this.o.thoughts;
      const detailFormat: DisplayDetailsFormat = this.o.displayDetailsFormat ?? 'plain';
      const detailConfig = parseDisplayDetails(this.o.displayDetails);
      const detailsActive = detailConfig.level !== 'off' && detailConfig.categories.size > 0;
      const pipeline = renderDisplayDetails(detailConfig, detailFormat, desk, views?.last, canon, overheard, elements, card ? { name: card.name, assets: card.assets.length } : undefined);
      // With a card, image tags are checked against its assets (also while streaming: a tag is held until it closes).
      const assets = card?.assets ?? [];
      const noteAssets = (fixed: [string, string][], unknown: string[]) => {
        if (fixed.length || unknown.length) tracer?.note('card.assets', { fixed: fixed.map(([a, b]) => `${a} → ${b}`), unknown });
      };

      if (!r.stream) {
        try {
          const out = await llm.chat(spec, call, opts);
          const split = splitPlan(out.content);
          const plan = split.plan;
          const repaired = elements.length ? (await keep(split.text)).text : split.text;
          const fixed = fixAssets(repaired, assets);
          noteAssets(fixed.fixed, fixed.unknown);
          const kept = fixed.text;
          const text = footnote ? `${kept}\n\n${footnote}` : kept;
          const parts: string[] = [];
          if (pipeline) parts.push(pipeline);
          if (shownThoughts) {
            // With details on, the GM's own reasoning is a section like the others; alone, it is shown as it came.
            if (out.reasoning) parts.push(detailsActive ? detailSection(detailFormat, 'gm', out.reasoning) : out.reasoning);
            if (plan) parts.push(detailSection(detailsActive ? detailFormat : 'plain', 'plan', plan));
          }
          const reasoning = parts.join(detailFormat === 'html' ? '\n' : '\n\n');
          this.log({ model: out.model, size: size?.size, plan, text, canon: canon?.log, usage: out.usage, costUsd: out.costUsd });
          if (plan) tracer?.note('plan', { text: plan });
          this.turnEnd(turn, t0, label);
          return json(res, 200, {
            id,
            object: 'chat.completion',
            created,
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: text, ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: out.finishReason ?? 'stop' }],
            usage: { prompt_tokens: out.usage.promptTokens, completion_tokens: out.usage.completionTokens, total_tokens: out.usage.promptTokens + out.usage.completionTokens },
          });
        } catch (e) {
          if (e instanceof LLMError && e.kind === 'abort') {
            tracer?.note('turn.aborted', { turn: label });
            this.turnEnd(turn, t0, label, 'client disconnected');
            if (!res.headersSent) res.destroy();
            else if (!res.writableEnded) res.end();
            return;
          }
          const u = upstreamError(e);
          this.turnEnd(turn, t0, label, u.message);
          return json(res, u.status, { error: { message: u.message, type: u.type } });
        }
      }

      cors(res).writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const send = (delta: Record<string, unknown>, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      send({ role: 'assistant' });
      const strip = new PlanStripper();
      const images = new AssetStream(assets);
      let shown = '';
      // Thoughts go in the reasoning field, which RisuAI shows as a collapsible <Thoughts> block before the answer.
      const think = (t: string) => {
        if (t) send({ reasoning_content: t });
      };
      let planShown = false;
      // The GM's reasoning streams into an open section; it is closed before anything else is shown after it.
      let gmOpen = false;
      const closeGm = () => {
        if (!gmOpen) return;
        gmOpen = false;
        if (detailFormat === 'html') think('</p>\n</div>\n');
      };
      const showPlan = () => {
        if (!planShown && strip.plan && shownThoughts) {
          planShown = true;
          closeGm();
          const plan = detailSection(detailsActive ? detailFormat : 'plain', 'plan', strip.plan);
          think(detailFormat === 'html' && detailsActive ? `\n${plan}\n` : `\n\n${plan}\n`);
        }
      };
      if (pipeline) think(detailFormat === 'html' ? `${pipeline}\n` : `${pipeline}\n\n`);
      let gmHeaderSent = false;
      // With repair on, 'hold' keeps the reply back until it is repaired; 'append' streams it and adds only the end.
      const hold = repairOn && this.o.formatStream === 'hold';
      try {
        const out = await llm.chat(spec, call, {
          ...opts,
          stream: true,
          onDelta: (d) => {
            if (d.reset) {
              // A retry starts over; what the frontend already shows cannot be taken back, so it stays.
              strip.reset();
              return;
            }
            if (d.reasoning && shownThoughts) {
              if (detailsActive && !gmHeaderSent) {
                gmHeaderSent = true;
                gmOpen = true;
                if (detailFormat === 'html') think('<div class="section section-gm">\n<h3>gm</h3>\n<p>');
                else if (detailFormat === 'markdown') think('### gm\n\n');
                else think('[gm]\n');
              }
              think(detailsActive && detailFormat === 'html' ? escapeHtml(d.reasoning) : d.reasoning);
            }
            if (d.content) closeGm();
            const t = d.content ? images.push(strip.push(d.content)) : '';
            showPlan();
            if (t) {
              shown += t;
              if (!hold) send({ content: t });
            }
          },
        });
        closeGm();
        const ended = images.push(strip.end()) + images.end();
        showPlan();
        shown += ended;
        let tail = hold ? '' : ended;
        if (elements.length) {
          const kept = await keep(shown, !hold);
          // What was streamed stays; only what comes after it can still be sent (all of it when held back).
          if (hold) {
            tail = fixAssets(kept.text, assets).text;
            shown = tail;
          } else if (kept.appended.length) {
            const extra = fixAssets(`\n\n${kept.appended.join('\n\n')}`, assets, shown).text;
            tail += extra;
            shown = shown.trimEnd() + extra;
          }
        }
        if (footnote) {
          tail += `\n\n${footnote}`;
          shown += `\n\n${footnote}`;
        }
        if (tail) send({ content: tail });
        send({}, out.finishReason ?? 'stop');
        noteAssets(images.fixed, images.unknown);
        this.log({ model: out.model, size: size?.size, plan: strip.plan, text: shown, canon: canon?.log, usage: out.usage, costUsd: out.costUsd });
        if (strip.plan) tracer?.note('plan', { text: strip.plan });
        this.turnEnd(turn, t0, label);
      } catch (e) {
        if (e instanceof LLMError && e.kind === 'abort') {
          tracer?.note('turn.aborted', { turn: label });
          this.turnEnd(turn, t0, label, 'client disconnected');
          if (!res.writableEnded) res.end();
          return;
        }
        const u = upstreamError(e);
        this.turnEnd(turn, t0, label, u.message);
        if (!res.writableEnded) res.write(`data: ${JSON.stringify({ error: { message: u.message, type: u.type } })}\n\n`);
      }
      if (!res.writableEnded) {
        if (!ac.signal.aborted) res.write('data: [DONE]\n\n');
        res.end();
      }
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'abort') {
        tracer?.note('turn.aborted', { turn: label });
        this.turnEnd(turn, t0, label, 'client disconnected');
        if (!res.headersSent) res.destroy();
        else if (!res.writableEnded) res.end();
        return;
      }
      throw e;
    } finally {
      req.off('close', onClose);
      res.off('close', onClose);
    }
  }

  /** The turn's closing note: all model calls of this answer (they are children of the turn span), price and time. */
  private turnEnd(turn: Span | undefined, t0: number, label: string, error?: string): void {
    const tracer = this.o.tracer;
    if (!tracer || !turn) return;
    const calls = tracer.spans.filter((x) => x.kind === 'llm' && x.parentId === turn.id && x.endedAt);
    const sum = (f: (u: { promptTokens: number; completionTokens: number }) => number) => calls.reduce((n, x) => n + (x.attrs.usage ? f(x.attrs.usage as { promptTokens: number; completionTokens: number }) : 0), 0);
    tracer.note('turn.end', { turn: label, calls: calls.length, promptTokens: sum((u) => u.promptTokens), completionTokens: sum((u) => u.completionTokens), costUsd: calls.reduce((n, x) => n + Number(x.attrs.costUsd ?? 0), 0), latencyMs: Date.now() - t0, ...(error ? { error: error.slice(0, 160) } : {}) });
  }

  private readonly keyed = new Map<string, LLMClient>();
  private passedKey?: string;

  /** The key the last client sent when it was passed on to OpenRouter (to read the budget with it); memory only. */
  clientKey(): string | undefined {
    return this.passedKey;
  }

  /**
   * The client for this request: with no shared --key, the key the frontend sent goes to the provider of the model it
   * asked for, when that provider has no key of its own (kept in memory only, never logged). Never to another
   * provider: a Gemini key must not travel to OpenRouter on a fallback.
   */
  private clientFor(req: IncomingMessage, spec: ModelSpec): LLMClient {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim();
    const target = this.o.config.providers().find((p) => p.id === spec.provider);
    if (this.o.key || !bearer || !target || target.apiKey) return this.o.llm;
    if (target.dialect === 'openrouter') this.passedKey = bearer;
    const id = createHash('sha256').update(`${spec.provider}\n${bearer}`).digest('hex');
    let c = this.keyed.get(id);
    if (!c) {
      c = new LLMClient(this.o.config.providers().map((p) => (p.id === spec.provider ? { ...p, apiKey: bearer } : p)), undefined, this.o.config.prices());
      this.keyed.set(id, c);
    }
    return c;
  }

  /**
   * The chat this request belongs to (src/server/chats.ts), with the player's commands in messages it has not seen
   * before taken in: ((canon: …)) points and ((canon-drop: …)) stay with the chat after the messages leave the window.
   */
  private chatFor(req: CompatRequest): { chat: ChatState; keys: string[] } {
    const chat = chatOf(req);
    const m = this.chats.match(chat, chatLabel(req).replace(/^chat \w+ ?/, '').replace(/^"|"$/g, ''));
    m.chat.answers++;
    absorb(m.chat, chat, m.keys, m.fresh);
    this.chats.save(m.chat);
    return { chat: m.chat, keys: m.keys };
  }

  /**
   * The card this chat is played with: the one the chat was matched to before, else a loaded card whose greeting is the
   * chat's opening or whose description is in its system messages (unless matching is off). Kept with the chat; a chat
   * set to play without a card (on the server screen) gets none.
   */
  private cardFor(req: CompatRequest, state: ChatState): ShelfCard | undefined {
    if (state.cardOff) return undefined;
    const known = state.card ? this.cards.get(state.card) : undefined;
    if (known || !this.cardMatch) return known;
    const opening = req.messages.find((m) => m.role === 'assistant');
    const system = req.messages.filter((m) => m.role === 'system' || m.role === 'developer').map(textOf).join('\n\n');
    const m: CardMatch | undefined = this.cards.match(opening ? cleanAnswer(textOf(opening)) : '', system);
    if (!m) return undefined;
    state.card = m.card.id;
    state.cardName = m.card.name;
    this.chats.save(state);
    this.o.tracer?.note('card', { name: m.card.name, by: m.by, score: Math.round(m.score * 100) / 100, file: m.card.file });
    return m.card;
  }

  /**
   * First-contact canon for this request: the chat's ledger (decisions kept with the chat, src/server/chats.ts), a
   * decision for the things the desk found in the last message unless that message was decided before (a regenerated
   * answer), the note to the GM, and a footnote for unsure decisions made for this message. Things the player dropped
   * or settled with a point of their own are not decided. The desk also gives the reply size, so no size call is needed.
   */
  private async canonFor(req: CompatRequest, thread: { chat: ChatState; keys: string[] }, card: ShelfCard | undefined, spec: ModelSpec, llm: LLMClient, desk: Desk | undefined, signal?: AbortSignal): Promise<CanonView> {
    const chat = chatOf(req);
    const state = thread.chat;
    const system = req.messages.filter((m) => m.role === 'system' || m.role === 'developer').map(textOf).join('\n\n');
    // With a card, the setting is the card's own text and the lorebook entries that name the things to decide.
    const settingFor = (terms: string[]) => (card ? `${cardSettingFor(card.card, terms)}\n\n${system}`.slice(0, 14000) : system.slice(0, 12000));
    const ledger = new CanonLedger();
    ledger.rows = state.canon;
    const user = state.points.map((p) => p.text);
    const log: string[] = [];
    const last = chat.at(-1);
    const lastIsUser = last?.role === 'user';
    const lastKey = lastIsUser ? thread.keys.at(-1)! : '';
    const input = lastIsUser ? parseOverrides(last.text).text : '';
    if (lastIsUser && desk && !state.decided.includes(lastKey)) {
      try {
        const said = (t: string) => input.toLowerCase().includes(t.toLowerCase());
        const things = ledger.fresh((desk.things ?? []).filter((t) => (t.said ? said(t.term) : !!t.shown))).filter((t) => !playerSettled(state, t.term));
        if (things.length) {
          const list = things.map((t) => {
            const words = t.said ? spokenWith(input, t.term) : [];
            return `- "${t.term}"${words.length ? ` — heard: ${words.map((w) => `"${w}"`).join(' ')}` : ''}${t.shown ? ` — seen: ${t.shown}` : ''}`;
          });
          const dp = this.o.prompts.render('canon.decide', { player: "the user's character", setting: settingFor(things.map((t) => t.term)), settled: ledger.settledText(), user: user.map((x) => `- ${x}`).join('\n'), things: list.join('\n') }).text;
          const r = await llm.chatJSON(this.auxModel('canon', this.o.canonModel, spec), { messages: [{ role: 'user', content: dp }], params: { temperature: 0, max_tokens: 1500 } }, DecisionZ, { role: 'canon', schemaName: 'canon', tracer: this.o.tracer, signal });
          for (const x of r.data.things) {
            const t = things.find((y) => y.term.toLowerCase() === x.term.toLowerCase()) ?? things.find((y) => x.term.toLowerCase().includes(y.term.toLowerCase()));
            if (!t || ledger.find(t.term)) continue;
            const row: CanonRow = { term: t.term, status: x.status === 'open' ? (x.default ?? 'absent') : x.status, fact: x.fact, reading: x.reading ?? undefined, keepOut: x.keep_out ?? [], heard: t.said ? spokenWith(input, t.term).slice(-3) : [], shown: t.shown ?? undefined, source: 'auto', confidence: x.confidence ?? (x.status === 'open' ? 'low' : 'high'), at: lastKey };
            ledger.set(row);
            log.push(`${row.term} → ${row.status} (${row.confidence}) — ${row.fact}`);
            this.o.tracer?.note('canon.decision', { term: row.term, status: row.status, confidence: row.confidence, fact: row.fact, reading: row.reading, keepOut: row.keepOut });
          }
        }
        state.decided = [...state.decided, lastKey].slice(-2000);
      } catch (e) {
        if (e instanceof LLMError && e.kind === 'abort') throw e;
        log.push(`canon failed: ${(e as Error).message.slice(0, 200)}`);
      }
      state.canon = ledger.rows;
      this.chats.save(state);
    }
    // Decisions made for this message (again on a regenerated answer: the reply the player keeps should carry them).
    const fresh = lastIsUser ? ledger.rows.filter((r) => r.at === lastKey) : [];
    if (lastIsUser) for (const x of parseOverrides(last.text).overrides) this.o.tracer?.note('canon.player', { text: x });
    const before = [...chat].reverse().find((m) => m.role === 'assistant')?.text ?? '';
    const inPlay = ledger.inPlay([input, before]);
    const earlier = inPlay.filter((x) => !fresh.includes(x));
    if (earlier.length) this.o.tracer?.note('canon.known', { terms: earlier.map((x) => x.term) });
    const note = [canonNote(inPlay, "the user's character"), user.length ? `[Settled by the player for this story — keep to it]\n${user.slice(-12).map((x) => `- ${x}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
    return { note, footnote: canonFootnote(fresh), log, fresh, known: earlier.map((x) => x.term), chat: state };
  }

  /** Model of an auxiliary call: the --<role>-model flag, then roles.<role>.model in the config, then the answering model. */
  private auxModel(role: 'desk' | 'canon' | 'sizer' | 'format', flag: string | undefined, spec: ModelSpec): ModelSpec {
    const ref = flag ?? this.o.config.data.roles[role]?.model;
    return ref ? this.o.config.model(ref) : spec;
  }


  /**
   * Who in this story perceives the player's thoughts, for the desk (thoughts addressed to them stay) and the public view
   * (a telepath gets the cut thoughts in a marked block). Read from every system message (the card, and lorebook entries
   * the frontend may put after the chat), the opening and the player's ((canon: …)) points; each paragraph is read once.
   * Listeners found stay with the chat when the lorebook entry that showed them is not sent again.
   */
  private async listenersFor(req: CompatRequest, state: ChatState, card: ShelfCard | undefined, model: ModelSpec, llm: LLMClient, signal?: AbortSignal): Promise<{ desk: string; overheard: string }> {
    const player = "the user's character";
    const points = state.points.map((p) => p.text);
    const setup = [
      // With a card, all of it: lorebook entries the frontend has not sent yet included.
      card ? cardText(card.card, { greetings: true }) : '',
      ...req.messages.filter((m) => m.role === 'system' || m.role === 'developer').map(textOf),
      req.messages.find((m) => m.role === 'assistant') ? `Opening:\n${cleanAnswer(textOf(req.messages.find((m) => m.role === 'assistant')!))}` : '',
      points.length ? `Settled by the player for this story:\n${points.map((x) => `- ${x}`).join('\n')}` : '',
    ].join('\n\n');
    const r = await readListeners(
      setup,
      async (card) => (await llm.chatJSON(model, { messages: [{ role: 'user', content: this.o.prompts.render('gm.listeners', { player, card }).text }], params: { temperature: 0, max_tokens: 600 } }, ListenersZ, { role: 'desk:listeners', schemaName: 'listeners', tracer: this.o.tracer, signal })).data.listeners,
      this.listenerCache,
    );
    const known = new Map(state.listeners.map((x) => [x.name.toLowerCase(), x]));
    for (const x of r.listeners) if (!known.has(x.name.toLowerCase()) || x.hears === 'all') known.set(x.name.toLowerCase(), x);
    const listeners = [...known.values()];
    if (JSON.stringify(listeners) !== JSON.stringify(state.listeners)) {
      state.listeners = listeners;
      this.chats.save(state);
    }
    const out = { desk: listenersText({ listeners }), overheard: overhearText({ listeners }) };
    if (r.read) this.o.tracer?.note('canon.listeners', { text: [out.desk, out.overheard && `hears every thought: ${out.overheard}`].filter(Boolean).join('\n') });
    return out;
  }

  /** The desk for one player message (cached by its text, so a regenerated answer costs no new call). */
  private async runDesk(input: string, before: string, listeners: string, things: boolean, llm: LLMClient, model: ModelSpec, signal?: AbortSignal): Promise<Desk | undefined> {
    const key = createHash('sha1').update(JSON.stringify([input, listeners])).digest('hex');
    const hit = this.deskCache.get(key);
    if (hit && (hit.things || !things)) return hit.desk;
    const p = this.o.prompts.render('gm.desk', { player: "the user's character", last: before || '(the story begins)', input: input || '(no words or actions this turn)', events: '', listeners, canon: things, hearers: '', hearing_now: false, ...(this.o.sizer ?? OWNER_SIZES) }).text;
    try {
      const d = (await llm.chatJSON(model, { messages: [{ role: 'user', content: p }], params: { temperature: 0, max_tokens: 1200 } }, DeskZ, { role: 'desk', schemaName: 'desk', tracer: this.o.tracer, signal })).data;
      this.deskCache.set(key, { desk: d, things });
      return d;
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'abort') throw e;
      return undefined;
    }
  }

  /**
   * M1: what the GM reads of each player message — the last one through this turn's desk, earlier ones from the cache
   * or a desk call (at most 8 per request, most recent first, for a chat that started before the server).
   */
  private async publicViews(req: CompatRequest, lastIdx: number, last: Desk | undefined, listeners: string, overheard: string, llm: LLMClient, model: ModelSpec, signal?: AbortSignal): Promise<{ text: Map<number, string>; last?: PublicView }> {
    const text = new Map<number, string>();
    const player = "the user's character";
    const view = (input: string, d: Desk) => publicView(input, d, { player, mode: 'remove', ...(overheard ? { overheard } : {}) });
    let lastView: PublicView | undefined;
    const missing: { i: number; input: string; before: string }[] = [];
    let before = '';
    req.messages.forEach((m, i) => {
      if (m.role === 'assistant') before = cleanAnswer(textOf(m));
      if (m.role !== 'user') return;
      const input = parseOverrides(textOf(m)).text;
      if (i === lastIdx && last) {
        lastView = view(input, last);
        text.set(i, lastView.text);
        return;
      }
      const hit = this.deskCache.get(createHash('sha1').update(JSON.stringify([input, listeners])).digest('hex'));
      if (hit) text.set(i, view(input, hit.desk).text);
      else missing.push({ i, input, before });
    });
    const todo = missing.slice(-8);
    await Promise.all(
      todo.map(async (x) => {
        const d = await this.runDesk(x.input, x.before, listeners, false, llm, model, signal);
        if (d) text.set(x.i, view(x.input, d).text);
      }),
    );
    if (todo.length) this.o.tracer?.note('desk.backfill', { checked: todo.length, leftAsIs: missing.length - todo.length });
    return { text, last: lastView };
  }


  /** The output elements the card requires, read once per paragraph of the system messages (format keeper). */
  private async formatFor(req: CompatRequest, card: ShelfCard | undefined, model: ModelSpec, llm: LLMClient, signal?: AbortSignal): Promise<KeptElement[]> {
    // A card's situational lorebook entries are left to the frontend: rules from an entry it has not sent would be
    // required in every reply.
    const setup = [card ? cardText(card.card, { lore: 'constant' }) : '', ...req.messages.filter((m) => m.role === 'system' || m.role === 'developer').map(textOf)].filter(Boolean).join('\n\n');
    const r = await readFormat(
      setup,
      async (chunk) => (await llm.chatJSON(model, { messages: [{ role: 'user', content: this.o.prompts.render('format.extract', { setup: chunk }).text }], params: { temperature: 0, max_tokens: 2000 } }, ElementsZ, { role: 'format', schemaName: 'format', tracer: this.o.tracer, signal })).data.elements,
      this.formatCache,
    );
    if (r.read) this.o.tracer?.note('format.rules', { elements: r.elements.map((e) => ({ name: e.name, when: e.when, verified: e.verified, pattern: e.pattern })) });
    return r.elements;
  }

  /**
   * Checks the reply against the elements and, with repair on, adds the missing ones (one small call; insertions after
   * numbered paragraphs, kept only when they match a missing element's pattern). `endOnly`: the reply was streamed,
   * so only insertions after its last paragraph can still reach the player.
   */
  private async keepFormat(text: string, elements: KeptElement[], repair: boolean, endOnly: boolean, model: ModelSpec, llm: LLMClient, signal?: AbortSignal): Promise<{ text: string; appended: string[] }> {
    if (!repair) {
      this.o.tracer?.note('format.check', { checks: checkReply(elements, text) });
      return { text, appended: [] };
    }
    try {
      const r = await repairReply(text, elements, this.o.prompts, async (prompt) => (await llm.chatJSON(model, { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 1500 } }, InsertionsZ, { role: 'format:repair', schemaName: 'insertions', tracer: this.o.tracer, signal })).data.insertions, endOnly);
      this.o.tracer?.note('format.check', { checks: r.checks, added: r.added, dropped: r.dropped });
      return { text: r.text, appended: r.appended };
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'abort') throw e;
      this.o.tracer?.note('format.check', { checks: checkReply(elements, text), dropped: [`repair failed: ${(e as Error).message.slice(0, 120)}`] });
      return { text, appended: [] };
    }
  }

  /** The size decision for this answer, when the last message is the player's (not on "continue"). */
  private async sizeNote(req: CompatRequest, spec: ModelSpec, llm: LLMClient, signal?: AbortSignal): Promise<{ size: string; note: string } | undefined> {
    const sizes = this.o.sizer;
    const at = playerTurn(req);
    const last = req.messages[at];
    if (!sizes || !last) return undefined;
    const before = [...req.messages.slice(0, at)].reverse().find((m) => m.role === 'assistant');
    const prompt = this.o.prompts.render('gm.size', { player: "the user's character", last: before ? splitPlan(textOf(before)).text : '(the story begins)', input: textOf(last), events: '', ...sizes }).text;
    try {
      const r = await llm.chatJSON(this.auxModel('sizer', this.o.sizerModel, spec), { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 200 } }, SizeZ, { role: 'sizer', schemaName: 'size', tracer: this.o.tracer, signal });
      return { size: r.data.size, note: `[Length of this reply: ${r.data.size} — ${sizes[r.data.size]}.]` };
    } catch (e) {
      if (e instanceof LLMError && e.kind === 'abort') throw e;
      return undefined;
    }
  }

  private log(entry: Record<string, unknown>): void {
    if (!this.o.logFile) return;
    mkdirSync(dirname(this.o.logFile), { recursive: true });
    appendFileSync(this.o.logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  }
}

/** An earlier answer as the GM should read it: no plan, no canon footnote, no thoughts block a frontend kept in it. */
function cleanAnswer(text: string): string {
  return stripFootnote(splitPlan(text).text.replace(/<Thoughts>[\s\S]*?<\/Thoughts>\s*/gi, '')).trim();
}

/**
 * Index of the player's message this answer replies to: the last message that is not a system one, when it is the
 * player's (RisuAI sends lorebook entries and post-history notes after it); -1 on "continue".
 */
function playerTurn(req: CompatRequest): number {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const role = req.messages[i]!.role;
    if (role === 'system' || role === 'developer') continue;
    return role === 'user' ? i : -1;
  }
  return -1;
}

/** The chat without system messages: player messages as sent, answers cleaned. */
function chatOf(req: CompatRequest): { role: 'user' | 'assistant'; text: string }[] {
  return req.messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({ role: m.role as 'user' | 'assistant', text: m.role === 'assistant' ? cleanAnswer(textOf(m)) : textOf(m) }));
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** What canon did this turn, and the chat's whole canon (shown every turn with display details on). */
export interface CanonView {
  note: string;
  footnote: string;
  log: string[];
  /** Decisions made for this message. */
  fresh: CanonRow[];
  /** Earlier decisions in play this turn. */
  known: string[];
  chat?: Pick<ChatState, 'canon' | 'points' | 'dropped'>;
}

/** The chat's canon on one line: decided things that matter, how many ordinary ones, the player's points, dropped things. */
export function canonSummary(c: CanonView['chat']): string {
  if (!c) return '';
  const special = c.canon.filter((r) => r.status !== 'exists');
  const parts = [
    special.map((r) => `${r.term} (${r.status}${r.confidence === 'low' ? ', unsure' : ''})`).join(', '),
    c.canon.length > special.length ? `ordinary: ${c.canon.length - special.length}` : '',
    c.points.length ? `your points: ${c.points.length}` : '',
    c.dropped.length ? `dropped: ${c.dropped.join(', ')}` : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

export type DisplayDetailsFormat = 'plain' | 'markdown' | 'html';
export type DisplayDetailsCategory = 'desk' | 'canon' | 'format';
export const DISPLAY_DETAILS_CATEGORIES = ['desk', 'canon', 'format'] as const;

export interface DisplayDetailsConfig {
  level: 'off' | 'brief' | 'full';
  categories: Set<DisplayDetailsCategory>;
}

/** --display-details: presets off, brief, full (or all), or categories desk, canon, format; "-x" removes one. */
export function parseDisplayDetails(spec: string | undefined, fallback = 'off'): DisplayDetailsConfig {
  const raw = spec?.trim() || fallback;
  const all = () => new Set<DisplayDetailsCategory>(DISPLAY_DETAILS_CATEGORIES);
  if (raw === 'off') return { level: 'off', categories: new Set() };
  if (raw === 'brief') return { level: 'brief', categories: all() };
  if (raw === 'full' || raw === 'all') return { level: 'full', categories: all() };
  let level: 'brief' | 'full' = 'full';
  const out = new Set<DisplayDetailsCategory>();
  for (const part of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
    const minus = part.startsWith('-');
    const name = minus ? part.slice(1) : part;
    if (name === 'brief' || name === 'full' || name === 'all') {
      level = name === 'brief' ? 'brief' : 'full';
      for (const c of DISPLAY_DETAILS_CATEGORIES) (minus ? out.delete(c) : out.add(c));
    } else if (name === 'off') out.clear();
    else if ((DISPLAY_DETAILS_CATEGORIES as readonly string[]).includes(name)) (minus ? out.delete(name as DisplayDetailsCategory) : out.add(name as DisplayDetailsCategory));
    else throw new Error(`--display-details: unknown category or preset "${name}" (presets: off, brief, full; categories: ${DISPLAY_DETAILS_CATEGORIES.join(', ')})`);
  }
  return { level: out.size ? level : 'off', categories: out };
}

/** A line of display details: a label, its text, and sub-lines (the facts of a canon decision, …). */
interface DetailItem {
  label: string;
  text: string;
  sub?: { label: string; text: string }[];
}

/** One section of the thoughts block in the chosen format: [name] text, ### name, or an HTML container. */
export function detailSection(format: DisplayDetailsFormat, name: string, body: string): string {
  if (format === 'html') return `<div class="section section-${name}">\n<h3>${name}</h3>\n<p>${escapeHtml(body)}</p>\n</div>`;
  if (format === 'markdown') return `### ${name}\n\n${body}`;
  return `[${name}]\n${body}`;
}

function renderItems(format: DisplayDetailsFormat, name: string, items: DetailItem[], top = false): string {
  if (format === 'html') {
    const li = (it: { label: string; text: string; sub?: DetailItem['sub'] }): string =>
      `<li><strong>${escapeHtml(it.label)}:</strong> ${escapeHtml(it.text)}${it.sub?.length ? `\n<ul>\n${it.sub.map(li).join('\n')}\n</ul>\n` : ''}</li>`;
    return `<div class="section section-${name}">\n<h3>${name}</h3>\n<ul>\n${items.map(li).join('\n')}\n</ul>\n</div>`;
  }
  if (format === 'markdown') {
    const lines = items.flatMap((it) => [`- **${it.label}**: ${it.text}`, ...(it.sub ?? []).map((x) => `  - **${x.label}**: ${x.text}`)]);
    return `### ${name}\n${top ? '\n' : ''}${lines.join('\n')}`;
  }
  const lines = items.flatMap((it) => [`${it.label}: ${it.text}`, ...(it.sub ?? []).map((x) => `  ${x.label}: ${x.text}`)]);
  return `[${name}]\n${lines.join('\n')}`;
}

/** What the orchestrator did this turn, for the client's thoughts block (plain, markdown or html). */
export function renderDisplayDetails(
  config: DisplayDetailsConfig,
  format: DisplayDetailsFormat,
  desk: Desk | undefined,
  view: PublicView | undefined,
  canon: Pick<CanonView, 'fresh' | 'known' | 'chat'> | undefined,
  overheard = '',
  elements: KeptElement[] = [],
  card?: { name: string; assets: number },
): string {
  if (config.level === 'off' || !config.categories.size) return '';
  const has = (c: DisplayDetailsCategory) => config.categories.has(c);
  const quote = (xs: string[]) => xs.map((c) => `«${c}»`).join(' · ');
  const things = (d: Desk) => (d.things ?? []).map((t) => `${t.term}${t.said ? ' (said)' : ''}${t.shown ? ` (shown: ${t.shown})` : ''}`).join(', ');

  if (config.level === 'brief') {
    const items: DetailItem[] = [];
    if (card) items.push({ label: 'Card', text: `${card.name}${card.assets ? ` (${card.assets} images)` : ''}` });
    if (has('desk') && desk) {
      items.push({ label: 'Desk', text: `reply ${desk.size}${desk.why ? ` — ${desk.why}` : ''}.` });
      if (view?.cut.length) items.push({ label: overheard ? `Unspoken, marked as perceived only by ${overheard}` : 'Cut as private (the GM does not see it)', text: quote(view.cut) });
      if (view?.unseen.length) items.push({ label: 'Done unseen', text: view.unseen.join(' · ') });
      if (desk.things?.length) items.push({ label: 'Named aloud or shown', text: desk.things.map((t) => t.term).join(', ') });
    }
    if (has('canon')) {
      for (const r of canon?.fresh ?? []) items.push({ label: 'Canon', text: `${r.term} → ${r.status}${r.confidence === 'low' ? ' (unsure)' : ''} — ${r.fact}${r.reading ? ` Heard as: ${r.reading}.` : ''}` });
      if (canon?.known.length) items.push({ label: 'Canon in play', text: canon.known.join(', ') });
      const all = canonSummary(canon?.chat);
      if (all) items.push({ label: 'Canon of this chat', text: all });
    }
    if (has('format') && elements.length) {
      const every = elements.filter((e) => e.when === 'every_reply').length;
      items.push({ label: 'Format', text: `${elements.map((e) => e.name).join(', ')}${every ? ` (${every} required every reply)` : ''}` });
    }
    return items.length ? renderItems(format, 'orchestrator', items, true) : '';
  }

  const sections: string[] = [];
  if (card) sections.push(renderItems(format, 'card', [{ label: 'card', text: card.name }, ...(card.assets ? [{ label: 'images', text: `${card.assets}, tags checked against them` }] : [])]));
  if (has('desk') && desk) {
    const items: DetailItem[] = [{ label: 'size', text: `${desk.size}${desk.why ? ` (${desk.why})` : ''}` }];
    if (desk.spoke !== undefined && desk.spoke !== null) items.push({ label: 'spoke aloud', text: desk.spoke ? 'yes' : 'no' });
    if (desk.private?.length) items.push({ label: 'private', text: quote(desk.private) });
    if (view?.cut.length) items.push({ label: overheard ? `cut (perceived only by ${overheard})` : 'cut from GM view', text: quote(view.cut) });
    else if (!desk.private?.length) items.push({ label: 'cut', text: 'none' });
    if (view?.unseen.length || desk.unseen?.length) items.push({ label: 'unseen', text: (view?.unseen ?? desk.unseen ?? []).join(' · ') });
    if (view?.unmatched.length) items.push({ label: 'not found in turn', text: view.unmatched.join(' · ') });
    if (desk.things?.length) items.push({ label: 'things named/shown', text: things(desk) });
    sections.push(renderItems(format, 'desk', items));
  }
  if (has('canon')) {
    const items: DetailItem[] = (canon?.fresh ?? []).map((r) => ({
      label: 'decision',
      text: `${r.term} → ${r.status} (${r.confidence} confidence, source: ${r.source})`,
      sub: [
        { label: 'fact', text: r.fact },
        ...(r.reading ? [{ label: 'reading', text: r.reading }] : []),
        ...(r.keepOut.length ? [{ label: 'keep out', text: r.keepOut.join(', ') }] : []),
        ...(r.heard.length ? [{ label: 'heard', text: r.heard.join(' | ') }] : []),
        ...(r.shown ? [{ label: 'shown', text: r.shown }] : []),
      ],
    }));
    if (!items.length) items.push({ label: 'decisions', text: 'none new' });
    if (canon?.known.length) items.push({ label: 'in play', text: canon.known.join(', ') });
    const c = canon?.chat;
    if (c) {
      const special = c.canon.filter((r) => r.status !== 'exists');
      const ordinary = c.canon.filter((r) => r.status === 'exists');
      if (special.length) items.push({ label: 'this chat', text: `${special.length} settled`, sub: special.map((r) => ({ label: r.term, text: `${r.status}${r.confidence === 'low' ? ' (unsure)' : ''} — ${r.fact}` })) });
      if (ordinary.length) items.push({ label: 'ordinary here', text: ordinary.map((r) => r.term).join(', ') });
      if (c.points.length) items.push({ label: 'your points', text: `${c.points.length}`, sub: c.points.map((p, i) => ({ label: `${i + 1}`, text: p.text })) });
      if (c.dropped.length) items.push({ label: 'dropped', text: c.dropped.join(', ') });
      if (c.canon.length || c.points.length) items.push({ label: 'change', text: '((canon: …)) in a message settles a point; ((canon-drop: thing)) forgets a thing' });
    }
    sections.push(renderItems(format, 'canon', items));
  }
  if (has('format')) {
    const items: DetailItem[] = elements.map((e) => ({
      label: 'element',
      text: `${e.name} [${e.when === 'every_reply' ? 'every reply' : `when ${e.condition ?? 'condition'}`}${e.place ? `, place: ${e.place}` : ''}]`,
      sub: [
        { label: 'format', text: e.format.replace(/\s+/g, ' ').slice(0, 160) },
        { label: 'pattern', text: `${e.pattern} (${e.verified ? 'verified' : 'unverified'})` },
      ],
    }));
    if (!items.length) items.push({ label: 'elements', text: 'none required' });
    sections.push(renderItems(format, 'format', items));
  }
  if (!sections.length) return '';
  if (format === 'html') return sections.join('\n');
  if (format === 'markdown') return sections.join('\n\n');
  return `[orchestrator]\n${sections.join('\n\n')}`;
}

/** A short name for the chat in the log: a hash of its opening and the opening's first words (frontends send no chat id). */
export function chatLabel(req: CompatRequest): string {
  const opening = req.messages.find((m) => m.role === 'assistant');
  const text = opening ? splitPlan(textOf(opening)).text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
  const system = req.messages.find((m) => m.role === 'system');
  const hash = createHash('sha1').update(`${system ? textOf(system).slice(0, 400) : ''}|${text}`).digest('hex').slice(0, 6);
  return `chat ${hash}${text ? ` "${text.slice(0, 40)}${text.length > 40 ? '…' : ''}"` : ''}`;
}

export class UnknownModelError extends Error {}

/** What the frontend sees when the model call fails; a missing or wrong provider key says how to fix it. */
export function upstreamError(e: unknown): { status: number; message: string; type: string } {
  const err = e as Error;
  // A 403 that is not the provider's own JSON error was stopped on the way (the owner's play: "Access denied by
  // security policy" from a network filter, for every model at once): not a key problem.
  if (e instanceof LLMError && e.status === 403 && /security policy|access denied|forbidden|cloudflare|<html/i.test(err.message) && !/key|credential|auth/i.test(err.message))
    return {
      status: 502,
      type: 'upstream_error',
      message: `The request was blocked before it reached the model (${err.message.slice(0, 160)}). This comes from a network filter, VPN, proxy or firewall between this computer and the provider, not from your key: try again, or check the network.`,
    };
  if (e instanceof LLMError && e.status === 403 && /flagged|moderation/i.test(err.message))
    return { status: 422, type: 'upstream_error', message: `The provider's moderation refused this request (${err.message.slice(0, 160)}). Try another model.` };
  if (e instanceof LLMError && e.status === 402)
    return { status: 402, type: 'insufficient_quota', message: `The provider says there is no money left on the key (${err.message.slice(0, 160)}). Top up, or raise the key's limit (openrouter.ai/settings/keys).` };
  if (e instanceof LLMError && (e.status === 401 || e.status === 403))
    return {
      status: 401,
      type: 'authentication_error',
      message: `The model provider refused the key (${err.message.slice(0, 120)}). Put OPENROUTER_API_KEY=... in .env in the project folder and restart the server, or enter your OpenRouter key as the API key in the client (used when the server has no key and no --key).`,
    };
  // A full model id the provider does not know (a typo in vendor/model) is refused like an unknown alias.
  if (e instanceof LLMError && unknownModel(e))
    return { status: 404, type: 'invalid_request_error', message: `The provider does not know this model (${err.message.slice(0, 160)}). Check the model id, or use an alias from the config (ro.config.default.yaml, ro.config.yaml).` };
  if (e instanceof LLMError && (e.kind === 'network' || e.kind === 'timeout'))
    return { status: 502, type: 'upstream_error', message: `The model provider could not be reached (${err.message}). Check the network, or the provider's baseUrl in the config.` };
  return { status: e instanceof LLMError && e.kind === 'refusal' ? 422 : 502, type: 'upstream_error', message: err.message };
}

function cors(res: ServerResponse): ServerResponse {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  return res;
}

function json(res: ServerResponse, status: number, data: unknown): void {
  cors(res).writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 20_000_000) reject(new Error('request too large'));
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
