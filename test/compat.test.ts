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

  it('with no provider key on the server, passes the client key on; with --key it does not; a refused key says how to fix it', async () => {
    fake = new FakeLLM((req) => (req.headers.authorization === 'Bearer sk-or-user' ? { kind: 'json', content: 'Welcome.' } : { kind: 'http-error', status: 401, body: '{"error":{"message":"No auth header","code":401}}' }));
    const url = await fake.start();
    // A provider without a key, as on a machine without OPENROUTER_API_KEY.
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url, apiKey: '' } } } });
    const mk = async (key?: string) => {
      const compat = new CompatServer({ config, llm: config.createClient({ cacheMode: 'off' }), prompts, defaultModel: 'claw:test-model', ...(key ? { key } : {}) });
      const srv = await compat.listen(0);
      return { srv, base: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1` };
    };
    const a = await mk();
    const ok = await chat(a.base, { messages: frontendChat }, { Authorization: 'Bearer sk-or-user' });
    expect(ok.status).toBe(200);
    expect(fake.requests.at(-1)!.headers.authorization).toBe('Bearer sk-or-user');
    const none = await chat(a.base, { messages: frontendChat });
    expect(none.status).toBe(401);
    expect(((await none.json()) as { error: { message: string } }).error.message).toMatch(/OPENROUTER_API_KEY=\.\.\. in \.env.*enter your OpenRouter key as the API key in the client/);
    a.srv.close();
    // With a shared secret the bearer is the secret, never a provider key.
    const b = await mk('shared-secret');
    const res = await chat(b.base, { messages: frontendChat }, { Authorization: 'Bearer shared-secret' });
    expect(res.status).toBe(401);
    expect(fake.requests.at(-1)!.headers.authorization).toBeUndefined();
    b.srv.close();
  });

  it('first-contact canon: decides once per chat prefix, notes it to the GM, shows the footnote, takes ((canon: …)) out', async () => {
    let decisions = 0;
    const gm: { role: string; content: string }[][] = [];
    fake = new FakeLLM((req) => {
      const msgs = req.body.messages as { role: string; content: string }[];
      const last = msgs.at(-1)!.content;
      if (/You prepare one turn of an interactive roleplay/.test(last)) return { kind: 'json', content: JSON.stringify({ size: 'short', spoke: true, private: [], unseen: [], things: /last train/.test(last) ? [{ term: 'train', said: true }] : [] }) };
      if (/You keep the canon of one interactive roleplay story/.test(last)) {
        decisions++;
        return { kind: 'json', content: JSON.stringify({ things: [{ term: 'train', status: 'absent', fact: "Nobody in Crestia has heard of a 'train'.", reading: 'the tail of a gown', keep_out: ['rails'], confidence: 'low' }] }) };
      }
      gm.push(msgs);
      return { kind: 'json', content: 'Aniel tilted her head.' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const dir = await import('node:fs').then((f) => f.mkdtempSync('/tmp/ro-canon-'));
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', sizer: { short: 's', medium: 'm', long: 'l' }, canon: 'footnote', canonFile: `${dir}/canon.jsonl` });
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const turn1 = [...frontendChat.slice(0, 2), { role: 'user', content: '"I fell asleep on the last train."' }];
    const a = (await (await chat(base, { messages: turn1 })).json()) as { choices: { message: { content: string } }[] };
    expect(a.choices[0]!.message.content).toBe("Aniel tilted her head.\n\n((Canon settled for this story: train — Nobody in Crestia has heard of a 'train'. To change it, write ((canon: …)).))");
    expect(gm[0]!.at(-2)!.content).toContain('"train": Nobody in Crestia has heard of a \'train\'.');
    expect(gm[0]!.at(-2)!.content).toContain('[Length of this reply: short — s.]');
    // A regenerated answer: the same chat, the stored decision, no new footnote.
    const b = (await (await chat(base, { messages: turn1 })).json()) as { choices: { message: { content: string } }[] };
    expect(decisions).toBe(1);
    expect(b.choices[0]!.message.content).toBe('Aniel tilted her head.');
    expect(gm[1]!.at(-2)!.content).toContain('"train": Nobody in Crestia');
    // Next turn: the footnote never reaches the GM; ((canon: …)) leaves the message and becomes the player's point.
    const turn2 = [...turn1, { role: 'assistant', content: a.choices[0]!.message.content }, { role: 'user', content: '"Is the train station far?" ((canon: there is one railway, in the capital))' }];
    await chat(base, { messages: turn2 });
    expect(decisions).toBe(1);
    const sent = gm[2]!.map((m) => m.content).join('\n');
    expect(sent).not.toContain('Canon settled');
    expect(sent).not.toContain('((canon:');
    expect(gm[2]!.at(-2)!.content).toContain('[Settled by the player for this story — keep to it]\n- there is one railway, in the capital');
  });

  it('refuses a model it does not know instead of playing on another one', async () => {
    const base = await start(() => ({ kind: 'json', content: 'x' }));
    const res = await chat(base, { model: 'gpt-4', messages: frontendChat });
    expect(res.status).toBe(404);
    const err = ((await res.json()) as { error: { message: string; code: string } }).error;
    expect(err.code).toBe('model_not_found');
    expect(err.message).toMatch(/^Unknown model "gpt-4"\. Use an alias from ro\.config\.yaml \(.*ds-flash.*\)/);
    expect(fake!.requests).toHaveLength(0);
  });

  it('adds the GM instructions at the end, strips old and new plans, adds plan tokens', async () => {
    const base = await start(() => ({ kind: 'json', content: '<plan>She knows nothing of trains.</plan>\n\n"Saint-Aubel," she said.' }));
    const res = await chat(base, { messages: frontendChat, max_tokens: 300 });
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
