/**
 * In-process fake OpenAI-compatible server for tests: counts requests, scripts answers,
 * speaks plain JSON and SSE (including errors inside a 200 stream, like ClawRouter).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeReply =
  | { kind: 'json'; content: string; reasoning?: string; finish?: string; usage?: { prompt_tokens: number; completion_tokens: number }; delayMs?: number; toolCalls?: { id: string; name: string; arguments: string }[] }
  | { kind: 'sse'; chunks: ({ content?: string; reasoning?: string } | { error: unknown } | { wait: number })[]; usage?: { prompt_tokens: number; completion_tokens: number }; finish?: string; noDone?: boolean }
  | { kind: 'http-error'; status: number; body: string; retryAfter?: number };

export interface FakeRequest {
  body: any;
  headers: IncomingMessage['headers'];
}

export class FakeLLM {
  readonly requests: FakeRequest[] = [];
  private server?: Server;
  url = '';

  constructor(public handler: (req: FakeRequest, n: number) => FakeReply) {}

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}/v1`;
    return this.url;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server!.close(() => r()));
    this.server = undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const fr: FakeRequest = { body, headers: req.headers };
    this.requests.push(fr);
    const reply = this.handler(fr, this.requests.length);
    if (reply.kind === 'http-error') {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (reply.retryAfter) headers['retry-after'] = String(reply.retryAfter);
      res.writeHead(reply.status, headers).end(reply.body);
      return;
    }
    if (reply.kind === 'json') {
      if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          model: body.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: reply.content,
                reasoning_content: reply.reasoning,
                ...(reply.toolCalls ? { tool_calls: reply.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } })) } : {}),
              },
              finish_reason: reply.finish ?? (reply.toolCalls ? 'tool_calls' : 'stop'),
            },
          ],
          usage: reply.usage ?? { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(': heartbeat\n\n');
    const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    send({ model: body.model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
    for (const c of reply.chunks) {
      if ('wait' in c) {
        await new Promise((r) => setTimeout(r, c.wait));
        continue;
      }
      if ('error' in c) {
        send(c);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      send({ model: body.model, choices: [{ index: 0, delta: { content: c.content, reasoning_content: c.reasoning }, finish_reason: null }] });
    }
    send({ model: body.model, choices: [{ index: 0, delta: {}, finish_reason: reply.finish ?? 'stop' }] });
    if (reply.usage) send({ model: body.model, choices: [], usage: reply.usage });
    if (!reply.noDone) res.write('data: [DONE]\n\n');
    res.end();
  }
}
