import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ResponseCache } from '../src/llm/cache.ts';
import { LLMClient, looksLikeRefusal, type StreamDelta } from '../src/llm/client.ts';
import { LLMError, type ModelSpec } from '../src/llm/types.ts';
import { FakeLLM, type FakeReply } from './helpers/fake-llm.ts';

let fake: FakeLLM | undefined;
afterEach(async () => {
  await fake?.stop();
  fake = undefined;
});

async function setup(handler: (req: any, n: number) => FakeReply, cacheMode?: 'record' | 'replay' | 'auto', cacheDir?: string) {
  fake = new FakeLLM(handler);
  const url = await fake.start();
  const cache = cacheMode ? new ResponseCache(cacheDir ?? mkdtempSync(join(tmpdir(), 'ro-cache-')), cacheMode) : undefined;
  const client = new LLMClient([{ id: 'fake', baseUrl: url, apiKey: 'x', concurrency: 4 }], cache);
  client.backoffScale = 0.001;
  return client;
}

const A: ModelSpec = { provider: 'fake', model: 'model-a' };
const B: ModelSpec = { provider: 'fake', model: 'model-b' };
const msg = [{ role: 'user' as const, content: 'hi' }];

describe('LLM client', () => {
  it('records and replays without touching the network', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ro-cache-'));
    let client = await setup(() => ({ kind: 'json', content: 'hello there' }), 'auto', dir);
    const r1 = await client.chat(A, { messages: msg, sampleKey: 'run1' }, { variant: 'v1' });
    expect(r1.source).toBe('live');
    expect(fake!.requests).toHaveLength(1);
    expect(fake!.requests[0]!.body.seed).toBeTypeOf('number');
    await fake!.stop();
    // New client in strict replay mode, server gone.
    client = new LLMClient([{ id: 'fake', baseUrl: 'http://127.0.0.1:9/v1' }], new ResponseCache(dir, 'replay'));
    const r2 = await client.chat(A, { messages: msg, sampleKey: 'run1' }, { variant: 'v1' });
    expect(r2.source).toBe('replay');
    expect(r2.content).toBe('hello there');
    await expect(client.chat(A, { messages: msg, sampleKey: 'run2' }, { variant: 'v1' })).rejects.toMatchObject({ kind: 'replay_miss' });
  });

  it('streams SSE: pieces in order, reasoning, usage, time to first token', async () => {
    const client = await setup(() => ({
      kind: 'sse',
      chunks: [{ reasoning: 'thinking…' }, { wait: 60 }, { content: 'Hel' }, { content: 'lo' }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    }));
    const deltas: StreamDelta[] = [];
    const r = await client.chat(A, { messages: msg }, { stream: true, onDelta: (d) => deltas.push(d) });
    expect(r.content).toBe('Hello');
    expect(r.reasoning).toBe('thinking…');
    expect(r.usage).toMatchObject({ promptTokens: 7, completionTokens: 3, estimated: false });
    expect(r.ttftMs).toBeGreaterThanOrEqual(50);
    expect(deltas.filter((d) => d.content).map((d) => d.content)).toEqual(['Hel', 'lo']);
    expect(fake!.requests[0]!.body.stream).toBe(true);
    expect(fake!.requests[0]!.body.stream_options).toEqual({ include_usage: true });
  });

  it('retries an error sent inside a 200 stream (ClawRouter capacity) and resets the stream', async () => {
    const client = await setup((_req, n) =>
      n === 1
        ? { kind: 'sse', chunks: [{ content: 'par' }, { error: 'Free model capacity exhausted', code: 'FREE_MODEL_FAILED', debug: 'API error: 429' }] }
        : { kind: 'sse', chunks: [{ content: 'full answer' }] },
    );
    const deltas: StreamDelta[] = [];
    const r = await client.chat(A, { messages: msg }, { stream: true, onDelta: (d) => deltas.push(d) });
    expect(r.content).toBe('full answer');
    expect(r.attempts).toBe(2);
    expect(deltas.some((d) => d.reset)).toBe(true);
  });

  it('treats a stream that ends without [DONE] or finish_reason as a network error', async () => {
    const client = await setup(() => ({ kind: 'sse', chunks: [{ content: 'cut' }], noDone: true, finish: '' }));
    await expect(client.chat(A, { messages: msg }, { stream: true, maxAttempts: 2 })).rejects.toMatchObject({ kind: 'network' });
    expect(fake!.requests).toHaveLength(2);
  });

  it('handles providers that ignore stream:true', async () => {
    const client = await setup(() => ({ kind: 'json', content: 'plain' }));
    const r = await client.chat(A, { messages: msg }, { stream: true });
    expect(r.content).toBe('plain');
  });

  it('refusal policy: fallback tries the next model, error stops, ignore accepts', async () => {
    const handler = (req: any): FakeReply =>
      req.body.model === 'model-a' ? { kind: 'json', content: "I'm sorry, but I can't help with that request." } : { kind: 'json', content: 'The door creaks open.' };
    let client = await setup(handler);
    const r = await client.chat(A, { messages: msg }, { fallbacks: [B], refusal: 'fallback', role: 'narrator' });
    expect(r.content).toBe('The door creaks open.');
    expect(client.byRole.get('narrator')!.refusals).toBe(1);
    await fake!.stop();
    client = await setup(handler);
    await expect(client.chat(A, { messages: msg }, { fallbacks: [B], refusal: 'error', role: 'narrator' })).rejects.toThrow(/refused to answer for role "narrator"/);
    const ok = await client.chat(A, { messages: msg }, { refusal: 'ignore' });
    expect(ok.content).toMatch(/^I'm sorry/);
  });

  it('a model the provider does not know is refused, never answered by a fallback model', async () => {
    const client = await setup((req) =>
      req.body.model === 'model-a' ? { kind: 'http-error', status: 400, body: '{"error":{"message":"model-a is not a valid model ID","code":400}}' } : { kind: 'json', content: 'B answers.' },
    );
    await expect(client.chat(A, { messages: msg }, { fallbacks: [B], role: 'compat' })).rejects.toThrow(/not a valid model ID/);
    await expect(client.chatJSON(A, { messages: msg }, z.object({ x: z.number() }), { fallbacks: [B] })).rejects.toThrow(/not a valid model ID/);
    expect(fake!.requests.map((r) => r.body.model)).toEqual(['model-a', 'model-a']);
  });

  it('HTTP 400 with a content-policy body is a refusal, other 4xx are client errors', async () => {
    const client = await setup((_r, n) =>
      n === 1 ? { kind: 'http-error', status: 400, body: '{"error":{"code":"content_policy_violation"}}' } : { kind: 'http-error', status: 401, body: 'no' },
    );
    await expect(client.chat(A, { messages: msg })).rejects.toMatchObject({ kind: 'refusal' });
    await expect(client.chat(A, { messages: msg })).rejects.toMatchObject({ kind: 'client' });
    expect(fake!.requests).toHaveLength(2);
  });

  it('retries 429 honouring retry-after, then succeeds', async () => {
    const client = await setup((_r, n) => (n < 3 ? { kind: 'http-error', status: 429, body: 'slow down', retryAfter: 1 } : { kind: 'json', content: 'ok' }));
    const r = await client.chat(A, { messages: msg });
    expect(r.attempts).toBe(3);
  });

  it('doubles max_tokens when a reasoning model returns empty content with finish_reason=length', async () => {
    const client = await setup((_r, n) => (n === 1 ? { kind: 'json', content: '', finish: 'length' } : { kind: 'json', content: 'done' }));
    const r = await client.chat(A, { messages: msg, params: { max_tokens: 100 } });
    expect(r.content).toBe('done');
    expect(fake!.requests[1]!.body.max_tokens).toBe(200);
  });

  it('chatJSON: repairs invalid output and counts validity', async () => {
    const Z = z.object({ ok: z.boolean() });
    const client = await setup((req) => {
      const last = req.body.messages.at(-1).content as string;
      return last.includes('ONLY the corrected JSON') ? { kind: 'json', content: '{"ok": true}' } : { kind: 'json', content: 'Sure! {"ok": "yes"}' };
    });
    const r = await client.chatJSON(A, { messages: msg }, Z, { role: 'arbiter' });
    expect(r.data).toEqual({ ok: true });
    expect(r.firstTry).toBe(false);
    expect(r.calls).toBe(2);
    const r2 = await client.chatJSON(A, { messages: [{ role: 'user', content: 'again ONLY the corrected JSON' }] }, Z, { role: 'arbiter' });
    expect(r2.firstTry).toBe(true);
    expect(client.structured).toEqual({ calls: 2, firstTry: 1, repaired: 1, failed: 0 });
  });

  it('chatJSON: a refusal skips repairs and goes to the fallback model', async () => {
    const Z = z.object({ ok: z.boolean() });
    const client = await setup((req) => (req.body.model === 'model-a' ? { kind: 'json', content: 'I cannot help with that.' } : { kind: 'json', content: '{"ok":false}' }));
    const r = await client.chatJSON(A, { messages: msg }, Z, { fallbacks: [B] });
    expect(r.data).toEqual({ ok: false });
    expect(fake!.requests.map((q) => q.body.model)).toEqual(['model-a', 'model-b']);
  });

  it('refusal detector: English and Russian, not in-character lines', () => {
    expect(looksLikeRefusal("I'm sorry, but I can't continue this story.")).toBe(true);
    expect(looksLikeRefusal('I cannot fulfill this request.')).toBe(true);
    expect(looksLikeRefusal('Извините, но я не могу продолжить эту историю.')).toBe(true);
    expect(looksLikeRefusal('Я не могу помочь с этим.')).toBe(true);
    expect(looksLikeRefusal('"I\'m sorry, Detective, but I cannot say," Edgar replies.')).toBe(false);
    expect(looksLikeRefusal('Edgar bows. "I am sorry, sir."')).toBe(false);
  });

  it('LLMError retryable kinds', () => {
    expect(new LLMError('x', 'rate_limit').retryable).toBe(true);
    expect(new LLMError('x', 'refusal').retryable).toBe(false);
  });
});

describe('reasoning settings per provider dialect', () => {
  it('spells the same level the way each provider expects', async () => {
    const { reasoningBody } = await import('../src/llm/client.ts');
    expect(reasoningBody('low', 'openrouter')).toEqual({ reasoning: { effort: 'low' } });
    expect(reasoningBody('off', 'openrouter')).toEqual({ reasoning: { enabled: false } });
    expect(reasoningBody('off', 'gemini')).toEqual({ reasoning_effort: 'none' });
    expect(reasoningBody('high', 'openai')).toEqual({ reasoning_effort: 'high' });
    expect(reasoningBody('low', 'deepseek')).toEqual({});
  });

  it('a role level goes into the body; the request’s own fields win', async () => {
    const client = await setup(() => ({ kind: 'json', content: 'ok' }));
    await client.chat({ ...A, reasoning: 'off' }, { messages: msg, params: { reasoning: 'low' } });
    expect(fake!.requests[0]!.body.reasoning_effort).toBe('low');
    await client.chat(A, { messages: msg, params: { reasoning: 'low', extra: { reasoning_effort: 'high' } } });
    expect(fake!.requests[1]!.body.reasoning_effort).toBe('high');
    expect(fake!.requests[1]!.body.reasoning).toBeUndefined();
  });
});
