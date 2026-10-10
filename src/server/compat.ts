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
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config/config.ts';
import { LLMError, type ChatMessage, type ModelSpec, type SamplingParams } from '../llm/types.ts';
import type { LLMClient } from '../llm/client.ts';
import type { PromptLibrary } from '../prompts/library.ts';
import { splitPlan } from '../engine/baseline.ts';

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
  /** If set, requests must carry "Authorization: Bearer <key>". */
  key?: string;
  /** JSONL log of turns with their plans (stays local: data/ is not committed). */
  logFile?: string;
  /** Decide the reply size before each answer with a small call (prompts/gm/size.md); word ranges per size. */
  sizer?: { short: string; medium: string; long: string };
  /** Model for the size decision (default: the answering model). */
  sizerModel?: string;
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
        return { role, content: role === 'assistant' ? splitPlan(content).text : content };
      });
    if (this.o.position === 'system') {
      const i = msgs.findIndex((m) => m.role === 'system');
      if (i >= 0) msgs[i] = { role: 'system', content: `${msgs[i]!.content}\n\n${this.instructions}` };
      else msgs.unshift({ role: 'system', content: this.instructions });
      return msgs;
    }
    return [...msgs, { role: 'system', content: this.instructions }];
  }

  modelFor(req: CompatRequest): ModelSpec {
    if (req.model) {
      try {
        return this.o.config.model(req.model);
      } catch {
        // Unknown names (a frontend's placeholder like "gpt-4") fall back to the default model.
      }
    }
    return this.o.config.model(this.o.defaultModel);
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
    const spec = this.modelFor(r);
    const messages = this.messagesFor(r);
    const size = await this.sizeNote(r, spec);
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
    const opts = { role: 'compat', fallbacks: role.fallbacks, refusal: role.refusal, maxAttempts: role.maxAttempts };

    if (!r.stream) {
      try {
        const out = await this.o.llm.chat(spec, call, opts);
        const { text, plan } = splitPlan(out.content);
        this.log({ model: out.model, size: size?.size, plan, text, usage: out.usage, costUsd: out.costUsd });
        return json(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: out.finishReason ?? 'stop' }],
          usage: { prompt_tokens: out.usage.promptTokens, completion_tokens: out.usage.completionTokens, total_tokens: out.usage.promptTokens + out.usage.completionTokens },
        });
      } catch (e) {
        return json(res, e instanceof LLMError && e.kind === 'refusal' ? 422 : 502, { error: { message: (e as Error).message, type: 'upstream_error' } });
      }
    }

    cors(res).writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    send({ role: 'assistant' });
    const strip = new PlanStripper();
    let shown = '';
    try {
      const out = await this.o.llm.chat(spec, call, {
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
      const tail = strip.end();
      if (tail) {
        shown += tail;
        send({ content: tail });
      }
      send({}, out.finishReason ?? 'stop');
      this.log({ model: out.model, size: size?.size, plan: strip.plan, text: shown, usage: out.usage, costUsd: out.costUsd });
    } catch (e) {
      res.write(`data: ${JSON.stringify({ error: { message: (e as Error).message, type: 'upstream_error' } })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  }

  /** The size decision for this answer, when the last message is the player's (not on "continue"). */
  private async sizeNote(req: CompatRequest, spec: ModelSpec): Promise<{ size: string; note: string } | undefined> {
    const sizes = this.o.sizer;
    const last = req.messages.at(-1);
    if (!sizes || !last || last.role !== 'user') return undefined;
    const before = [...req.messages.slice(0, -1)].reverse().find((m) => m.role === 'assistant');
    const prompt = this.o.prompts.render('gm.size', { player: "the user's character", last: before ? splitPlan(textOf(before)).text : '(the story begins)', input: textOf(last), events: '', ...sizes }).text;
    try {
      const r = await this.o.llm.chatJSON(this.o.sizerModel ? this.o.config.model(this.o.sizerModel) : spec, { messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: 200 } }, SizeZ, { role: 'sizer', schemaName: 'size' });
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
