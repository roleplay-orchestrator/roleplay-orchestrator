import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { Config } from '../src/config/config.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { CompatServer, PlanStripper } from '../src/server/compat.ts';
import { FakeLLM, type FakeReply } from './helpers/fake-llm.ts';

const prompts = PromptLibrary.load('prompts');

describe('PlanStripper', () => {
  const run = (chunks: string[]) => {
    const s = new PlanStripper(40);
    const out = chunks.map((c) => s.push(c)).join('') + s.end();
    return { out, plan: s.plan };
  };
  it('holds the plan back, also when its tags arrive in pieces', () => {
    expect(run(['<pl', 'an>Edgar knows', ' the key.</pl', 'an>\n\nThe rain ', 'fell.'])).toEqual({ out: 'The rain fell.', plan: 'Edgar knows the key.' });
  });
  it('passes an answer without a plan through after a short look-ahead', () => {
    expect(run(['The door ', 'opened slowly and a cold draught ', 'came in from the hall.'])).toEqual({ out: 'The door opened slowly and a cold draught came in from the hall.', plan: '' });
  });
  it('treats text before a lone </plan> as plan (plan opened in hidden reasoning)', () => {
    expect(run(['notes about Lydia', '</plan>\n\nLydia smiled.']).out).toBe('Lydia smiled.');
  });
  it('shows nothing of an unclosed plan', () => {
    expect(run(['<plan>notes that never', ' end']).out).toBe('');
  });
});

describe('compatibility server', () => {
  let fake: FakeLLM | undefined;
  let server: Server | undefined;
  afterEach(async () => {
    server?.close();
    await fake?.stop();
    fake = undefined;
    server = undefined;
  });

  async function start(reply: (stream: boolean) => FakeReply, extra: Partial<ConstructorParameters<typeof CompatServer>[0]> = {}) {
    fake = new FakeLLM((req) => reply(!!req.body.stream));
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', ...extra });
    server = await compat.listen(0);
    const port = (server.address() as { port: number }).port;
    return `http://127.0.0.1:${port}/v1`;
  }

  const chat = (base: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  const frontendChat = [
    { role: 'system', content: 'You are Aniel, the Saintess of Crestia.' },
    { role: 'assistant', content: '<plan>old notes</plan>Welcome, believer.' },
    { role: 'user', content: '"Where am I?"' },
  ];

  it('adds the GM instructions at the end, strips old and new plans, adds plan tokens', async () => {
    const base = await start(() => ({ kind: 'json', content: '<plan>She knows nothing of trains.</plan>\n\n"Saint-Aubel," she said.' }));
    const res = await chat(base, { model: 'gpt-4', messages: frontendChat, max_tokens: 300 });
    const data = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(data.choices[0]!.message.content).toBe('"Saint-Aubel," she said.');
    const sent = fake!.requests[0]!.body;
    expect(sent.model).toBe('test-model');
    expect(sent.max_tokens).toBe(700);
    expect(sent.messages[1].content).toBe('Welcome, believer.');
    const last = sent.messages.at(-1);
    expect(last.role).toBe('system');
    expect(last.content).toContain('consider silently');
    expect(last.content).toContain('Open promises and appointments');
    expect(last.content).toContain('Sizes of a passage');
  });

  it('streams the answer without the plan', async () => {
    const base = await start(() => ({ kind: 'sse', chunks: [{ content: '<plan>notes' }, { content: '</plan>\n\n"Saint-' }, { content: 'Aubel," she said.' }] }));
    const res = await chat(base, { messages: frontendChat, stream: true });
    const text = await res.text();
    const content = text
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '')
      .join('');
    expect(content).toBe('"Saint-Aubel," she said.');
    expect(text).not.toContain('notes');
    expect(text.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('puts the instructions into the first system message when asked, and checks the key', async () => {
    const base = await start(() => ({ kind: 'json', content: 'Hello.' }), { position: 'system', key: 'k1', style: [] });
    expect((await chat(base, { messages: frontendChat })).status).toBe(401);
    const res = await chat(base, { messages: frontendChat }, { Authorization: 'Bearer k1' });
    expect(res.status).toBe(200);
    const sent = fake!.requests[0]!.body.messages;
    expect(sent[0].content).toMatch(/^You are Aniel[\s\S]*consider silently/);
    expect(sent.at(-1).role).toBe('user');
    expect(sent[0].content).not.toContain('Sizes of a passage');
    const models = (await (await fetch(`${base}/models`, { headers: { Authorization: 'Bearer k1' } })).json()) as { data: unknown[] };
    expect(Array.isArray(models.data)).toBe(true);
  });

  it('decides the reply size first and adds the note after the last input', async () => {
    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1).content as string;
      if (/decide how long the game master's next reply/.test(last)) return { kind: 'json', content: JSON.stringify({ size: 'short', why: 'a question' }) };
      return { kind: 'json', content: '"Aniel."' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', style: ['plain'], sizer: { short: 'under 80 words', medium: '150-200 words', long: 'up to 400 words' } });
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const res = await chat(base, { messages: frontendChat });
    expect(((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe('"Aniel."');
    const sent = fake!.requests[1]!.body.messages as { role: string; content: string }[];
    const input = sent.filter((m) => m.role === 'user').at(-1)!;
    expect(input.content).toBe('"Where am I?"\n\n[Length of this reply: short — under 80 words.]');
    expect(sent.at(-1)!.content).not.toContain('Sizes of a passage');
  });
});
