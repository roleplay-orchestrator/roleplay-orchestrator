/**
 * Compatibility mode (ADR-0009): an OpenAI-compatible endpoint through which a roleplay frontend (RisuAI,
 * SillyTavern, …) plays with our game-master pipeline on any configured model. The frontend keeps its card,
 * preset and chat; the server adds the GM instructions (a private plan with open promises and the reply size,
 * the style brief), calls the model, and removes the plan from the answer, also while streaming.
 *
 *   POST /v1/chat/completions   (stream or not)
 *   GET  /v1/models              (model aliases of ro.config.yaml)
 *
 * The server is stateless: the frontend sends the whole chat every time. Plans are kept only in the log.
 * First-contact canon (M2, --canon): things the player names aloud are settled once and stored by the chat up to that
 * message (a regenerated answer reuses the decision, an edited message decides again, another chat has its own);
 * the player overrides with ((canon: …)) in a message, and unsure decisions come with a short footnote.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config/config.ts';
import { LLMError, type ChatMessage, type ModelSpec, type SamplingParams } from '../llm/types.ts';
import { LLMClient } from '../llm/client.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import type { Span, Tracer } from '../trace/trace.ts';
import { OWNER_SIZES, splitPlan } from '../engine/baseline.ts';
import { DeskZ } from '../engine/desk.ts';
import { CanonLedger, DecisionZ, canonFootnote, canonNote, parseOverrides, spokenWith, stripFootnote, type CanonRow } from '../engine/canon.ts';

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
  /** Canon decisions by chat prefix (JSONL; stays local under data/). */
  canonFile?: string;
  /** Trace of every answer: model calls and notes (the live log listens to it; docs/logging.md). */
  tracer?: Tracer;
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
type CompatRequest = z.infer<typeof RequestZ>;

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

  constructor(private readonly o: CompatOptions) {
    const style = o.style ?? ['size', 'plain'];
    this.instructions = [
      o.prompts.render('compat.gm', { promises: o.promises !== false, sizes: style.includes('size') }).text,
      ...style.map((id) => o.prompts.render(`style.${id}`, { player: "the user's character" }).text),
    ].join('\n\n');
  }

  /** The chat as the model receives it: plans removed from earlier answers, GM instructions added. */
  messagesFor(req: CompatRequest): ChatMessage[] {
    const msgs: ChatMessage[] = req.messages
      .filter((m) => m.role !== 'tool')
      .map((m) => {
        const role = m.role === 'developer' ? 'system' : (m.role as ChatMessage['role']);
        const content = textOf(m);
        // The player's ((canon: …)) points and the canon footnotes are for the frontend, not the story.
        return { role, content: role === 'assistant' ? stripFootnote(splitPlan(content).text) : role === 'user' ? parseOverrides(content).text : content };
      });
    if (this.o.position === 'system') {
      const i = msgs.findIndex((m) => m.role === 'system');
      if (i >= 0) msgs[i] = { role: 'system', content: `${msgs[i]!.content}\n\n${this.instructions}` };
      else msgs.unshift({ role: 'system', content: this.instructions });
      return msgs;
    }
    return [...msgs, { role: 'system', content: this.instructions }];
  }

  /**
   * The model the request names: an alias of ro.config.yaml, provider:model or a vendor/model id. An unknown name is
   * refused (the owner's rule: never play on a model the player did not choose); no name at all means the default.
   */
  modelFor(req: CompatRequest): ModelSpec {
    if (!req.model) return this.o.config.model(this.o.defaultModel);
    try {
      return this.o.config.model(req.model);
    } catch {
      const aliases = Object.keys(this.o.config.data.models);
      throw new UnknownModelError(`Unknown model "${req.model}". Use an alias from ro.config.yaml (${aliases.join(', ')}), provider:model, or a full id such as z-ai/glm-5.3-flash.`);
    }
  }

  paramsFor(req: CompatRequest): SamplingParams {
    const role = this.o.config.role('compat').params;
    const max = req.max_tokens ?? req.max_completion_tokens ?? role.max_tokens ?? 1200;
    return {
      ...role,
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.top_p !== undefined ? { top_p: req.top_p } : {}),
      ...(req.presence_penalty !== undefined ? { presence_penalty: req.presence_penalty } : {}),
      ...(req.frequency_penalty !== undefined ? { frequency_penalty: req.frequency_penalty } : {}),
      ...(req.stop !== undefined ? { stop: Array.isArray(req.stop) ? req.stop : [req.stop] } : {}),
      max_tokens: max + (this.o.planTokens ?? 400),
    };
  }

  listen(port: number, host = '127.0.0.1'): Promise<Server> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((e) => {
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
    tracer?.note('turn', { turn: label, chat: chatLabel(r), model: spec.model, input: textOf(r.messages.at(-1)!) });
    const messages = this.messagesFor(r);
    const llm = this.clientFor(req, spec);
    const canon = this.o.canon && this.o.canon !== 'off' ? await this.canonFor(r, spec, llm) : undefined;
    const size = canon?.size && this.o.sizer ? { size: canon.size, note: `[Length of this reply: ${canon.size} — ${this.o.sizer[canon.size]}.]` } : await this.sizeNote(r, spec, llm);
    if (canon?.note) {
      const i = messages.map((m) => m.role).lastIndexOf('user');
      if (i >= 0) messages[i] = { role: 'user', content: `${messages[i]!.content}\n\n${canon.note}` };
    }
    const footnote = this.o.canon === 'footnote' ? (canon?.footnote ?? '') : '';
    if (footnote) tracer?.note('canon.footnote', { text: footnote });
    if (size && !canon?.size) tracer?.note('size', { size: size.size });
    if (size) {
      // After the player's input, as the engine does: the closer to the answer, the better it is followed.
      const i = messages.map((m) => m.role).lastIndexOf('user');
      if (i >= 0) messages[i] = { role: 'user', content: `${messages[i]!.content}\n\n${size.note}` };
    }
    const params = this.paramsFor(r);
    const role = this.o.config.role('compat');
    const id = `chatcmpl-ro-${Date.now().toString(36)}`;
    const created = Math.floor(Date.now() / 1000);
    const model = r.model ?? spec.model;
    const call = { messages, params, noCache: true };
    const opts = { role: 'compat', fallbacks: role.fallbacks, refusal: role.refusal, maxAttempts: role.maxAttempts, tracer };

    if (!r.stream) {
      try {
        const out = await llm.chat(spec, call, opts);
        const split = splitPlan(out.content);
        const plan = split.plan;
        const text = footnote ? `${split.text}\n\n${footnote}` : split.text;
        this.log({ model: out.model, size: size?.size, plan, text, canon: canon?.log, usage: out.usage, costUsd: out.costUsd });
        if (plan) tracer?.note('plan', { text: plan });
        this.turnEnd(turn, t0, label);
        return json(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: out.finishReason ?? 'stop' }],
          usage: { prompt_tokens: out.usage.promptTokens, completion_tokens: out.usage.completionTokens, total_tokens: out.usage.promptTokens + out.usage.completionTokens },
        });
      } catch (e) {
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
    let shown = '';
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
          const t = d.content ? strip.push(d.content) : '';
          if (t) {
            shown += t;
            send({ content: t });
          }
        },
      });
      const tail = strip.end() + (footnote ? `\n\n${footnote}` : '');
      if (tail) {
        shown += tail;
        send({ content: tail });
      }
      send({}, out.finishReason ?? 'stop');
      this.log({ model: out.model, size: size?.size, plan: strip.plan, text: shown, canon: canon?.log, usage: out.usage, costUsd: out.costUsd });
      if (strip.plan) tracer?.note('plan', { text: strip.plan });
      this.turnEnd(turn, t0, label);
    } catch (e) {
      const u = upstreamError(e);
      this.turnEnd(turn, t0, label, u.message);
      res.write(`data: ${JSON.stringify({ error: { message: u.message, type: u.type } })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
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

  /**
   * The client for this request: with no shared --key, a provider that has no key of its own gets the key the
   * frontend sent (kept in memory only, never logged).
   */
  private clientFor(req: IncomingMessage, spec: ModelSpec): LLMClient {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]?.trim();
    if (this.o.key || !bearer || this.o.llm.provider(spec.provider).apiKey) return this.o.llm;
    const id = createHash('sha256').update(bearer).digest('hex');
    let c = this.keyed.get(id);
    if (!c) {
      c = new LLMClient(this.o.config.providers().map((p) => (p.apiKey ? p : { ...p, apiKey: bearer })), undefined, this.o.config.prices());
      this.keyed.set(id, c);
    }
    return c;
  }

  private canonStore?: Map<string, CanonRow[]>;

  /** Canon decisions stored by chat prefix (loaded once). */
  private stored(): Map<string, CanonRow[]> {
    if (this.canonStore) return this.canonStore;
    this.canonStore = new Map();
    const f = this.o.canonFile ?? 'data/compat/canon.jsonl';
    if (existsSync(f))
      for (const line of readFileSync(f, 'utf8').split('\n').filter(Boolean)) {
        const x = JSON.parse(line) as { key: string; rows: CanonRow[] };
        this.canonStore.set(x.key, x.rows);
      }
    return this.canonStore;
  }

  /**
   * First-contact canon for this request: the ledger rebuilt from decisions stored for each earlier player message
   * (by the chat up to it, without system messages, which frontends rebuild every turn), a new decision for the last
   * message (desk "things" plus the decider, stored), the note to the GM, and a footnote for unsure new decisions.
   * The desk also gives the reply size, so no separate size call is needed.
   */
  private async canonFor(req: CompatRequest, spec: ModelSpec, llm: LLMClient): Promise<{ note: string; footnote: string; size?: 'short' | 'medium' | 'long'; log: string[] } | undefined> {
    const chat = req.messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => ({ role: m.role, text: m.role === 'assistant' ? stripFootnote(splitPlan(textOf(m)).text) : textOf(m) }));
    const setting = req.messages.filter((m) => m.role === 'system' || m.role === 'developer').map(textOf).join('\n\n').slice(0, 12000);
    const keyOf = (n: number) => createHash('sha1').update(JSON.stringify(chat.slice(0, n + 1))).digest('hex');
    const store = this.stored();
    const ledger = new CanonLedger();
    const user: string[] = [];
    const log: string[] = [];
    const last = chat.at(-1);
    const lastIsUser = last?.role === 'user';
    chat.forEach((m, i) => {
      if (m.role !== 'user') return;
      user.push(...parseOverrides(m.text).overrides);
      if (i === chat.length - 1 && lastIsUser) return;
      for (const r of store.get(keyOf(i)) ?? []) ledger.set({ ...r });
      ledger.hear(parseOverrides(m.text).text);
    });
    let fresh: CanonRow[] = [];
    let size: 'short' | 'medium' | 'long' | undefined;
    if (lastIsUser) {
      const input = parseOverrides(last.text).text;
      const before = [...chat.slice(0, -1)].reverse().find((m) => m.role === 'assistant')?.text ?? '(the story begins)';
      const model = this.o.canonModel ? this.o.config.model(this.o.canonModel) : spec;
      const cached = store.get(keyOf(chat.length - 1));
      // The desk runs every turn when the size is managed; otherwise only when there is no stored decision.
      if (!cached || this.o.sizer) {
        const p = this.o.prompts.render('gm.desk', { player: "the user's character", last: before, input, events: '', listeners: '', canon: true, ...(this.o.sizer ?? OWNER_SIZES) }).text;
        try {
          const d = (await llm.chatJSON(model, { messages: [{ role: 'user', content: p }], params: { temperature: 0, max_tokens: 1200 } }, DeskZ, { role: 'desk', schemaName: 'desk', tracer: this.o.tracer })).data;
          this.o.tracer?.note('desk', { size: d.size, why: d.why, spoke: d.spoke, cut: [], things: d.things ?? [] });
          size = d.size;
          if (!cached) {
            const said = (t: string) => input.toLowerCase().includes(t.toLowerCase());
            const things = ledger.fresh((d.things ?? []).filter((t) => (t.said ? said(t.term) : !!t.shown)));
            if (things.length) {
              const list = things.map((t) => {
                const words = t.said ? spokenWith(input, t.term) : [];
                return `- "${t.term}"${words.length ? ` — heard: ${words.map((w) => `"${w}"`).join(' ')}` : ''}${t.shown ? ` — seen: ${t.shown}` : ''}`;
              });
              const dp = this.o.prompts.render('canon.decide', { player: "the user's character", setting, settled: ledger.settledText(), user: user.map((x) => `- ${x}`).join('\n'), things: list.join('\n') }).text;
              const r = await llm.chatJSON(model, { messages: [{ role: 'user', content: dp }], params: { temperature: 0, max_tokens: 1500 } }, DecisionZ, { role: 'canon', schemaName: 'canon', tracer: this.o.tracer });
              for (const x of r.data.things) {
                const t = things.find((y) => y.term.toLowerCase() === x.term.toLowerCase()) ?? things.find((y) => x.term.toLowerCase().includes(y.term.toLowerCase()));
                if (!t) continue;
                fresh.push({ term: t.term, status: x.status === 'open' ? (x.default ?? 'absent') : x.status, fact: x.fact, reading: x.reading ?? undefined, keepOut: x.keep_out ?? [], heard: t.said ? spokenWith(input, t.term).slice(-3) : [], shown: t.shown ?? undefined, source: 'auto', confidence: x.confidence ?? (x.status === 'open' ? 'low' : 'high'), at: `m${chat.length}` });
              }
            }
            store.set(keyOf(chat.length - 1), fresh);
            const f = this.o.canonFile ?? 'data/compat/canon.jsonl';
            mkdirSync(dirname(f), { recursive: true });
            appendFileSync(f, JSON.stringify({ key: keyOf(chat.length - 1), rows: fresh }) + '\n');
          }
        } catch (e) {
          log.push(`canon failed: ${(e as Error).message.slice(0, 200)}`);
        }
      }
      for (const r of cached ?? fresh) ledger.set({ ...r });
      ledger.hear(input);
    }
    for (const r of fresh) {
      log.push(`${r.term} → ${r.status} (${r.confidence}) — ${r.fact}`);
      this.o.tracer?.note('canon.decision', { term: r.term, status: r.status, confidence: r.confidence, fact: r.fact, reading: r.reading, keepOut: r.keepOut });
    }
    if (lastIsUser) for (const x of parseOverrides(last.text).overrides) this.o.tracer?.note('canon.player', { text: x });
    const lastText = lastIsUser ? parseOverrides(last.text).text : '';
    const before = [...chat].reverse().find((m) => m.role === 'assistant')?.text ?? '';
    const earlier = ledger.inPlay([lastText, before]).filter((x) => !fresh.includes(x));
    if (earlier.length) this.o.tracer?.note('canon.known', { terms: earlier.map((x) => x.term) });
    const note = [
      canonNote(ledger.inPlay([lastText, before]), "the user's character"),
      user.length ? `[Settled by the player for this story — keep to it]\n${user.map((x) => `- ${x}`).join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return { note, footnote: canonFootnote(fresh), size, log };
  }

  /** The size decision for this answer, when the last message is the player's (not on "continue"). */
  private async sizeNote(req: CompatRequest, spec: ModelSpec, llm: LLMClient): Promise<{ size: string; note: string } | undefined> {
    const sizes = this.o.sizer;
    const last = req.messages.at(-1);
    if (!sizes || !last || last.role !== 'user') return undefined;
    const before = [...req.messages.slice(0, -1)].reverse().find((m) => m.role === 'assistant');
    const prompt = this.o.prompts.render('gm.size', { player: "the user's character", last: before ? splitPlan(textOf(before)).text : '(the story begins)', input: textOf(last), events: '', ...sizes }).text;
    try {
      const r = await llm.chatJSON(this.o.sizerModel ? this.o.config.model(this.o.sizerModel) : spec, { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 200 } }, SizeZ, { role: 'sizer', schemaName: 'size', tracer: this.o.tracer });
      return { size: r.data.size, note: `[Length of this reply: ${r.data.size} — ${sizes[r.data.size]}.]` };
    } catch {
      return undefined;
    }
  }

  private log(entry: Record<string, unknown>): void {
    if (!this.o.logFile) return;
    mkdirSync(dirname(this.o.logFile), { recursive: true });
    appendFileSync(this.o.logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  }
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
  if (e instanceof LLMError && (e.status === 401 || e.status === 403))
    return {
      status: 401,
      type: 'authentication_error',
      message: `The model provider refused the key (${err.message.slice(0, 120)}). Put OPENROUTER_API_KEY=... in .env next to ro.config.yaml and restart the server, or enter your OpenRouter key as the API key in the client (used when the server has no key and no --key).`,
    };
  // A full model id the provider does not know (a typo in vendor/model) is refused like an unknown alias.
  if (e instanceof LLMError && (e.status === 404 || (e.status === 400 && /model/i.test(`${err.message} ${e.body ?? ''}`))))
    return { status: 404, type: 'invalid_request_error', message: `The provider does not know this model (${err.message.slice(0, 160)}). Check the model id, or use an alias from ro.config.yaml.` };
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
