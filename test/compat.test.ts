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
    // The client's key goes only to the provider of the requested model: a fallback on another provider gets the key
    // that provider has (none here), never the client's.
    const mixed = Config.load({
      noFiles: true,
      env: {},
      overrides: { providers: { claw: { baseUrl: url, apiKey: '' }, other: { baseUrl: url, apiKey: 'own' } }, roles: { compat: { fallbacks: ['claw:test-model'] } } },
    });
    const m = new CompatServer({ config: mixed, llm: mixed.createClient({ cacheMode: 'off' }), prompts, defaultModel: 'other:down-model' });
    const msrv = await m.listen(0);
    const mbase = `http://127.0.0.1:${(msrv.address() as { port: number }).port}/v1`;
    const down = fake.handler;
    fake.handler = (req, n) => (req.body.model === 'down-model' ? { kind: 'http-error', status: 403, body: 'denied' } : down(req, n));
    expect((await chat(mbase, { messages: frontendChat }, { Authorization: 'Bearer sk-or-user' })).status).not.toBe(200);
    expect(fake.requests.at(-2)!.headers.authorization).toBe('Bearer own');
    expect(fake.requests.at(-1)!.body.model).toBe('test-model');
    expect(fake.requests.at(-1)!.headers.authorization).toBeUndefined();
    // Asked for a model of the keyless provider, its fallback on the keyed one still gets that provider's own key.
    fake.handler = (req, n) => (req.body.model === 'test-model' ? { kind: 'http-error', status: 403, body: 'denied' } : { kind: 'json', content: 'Welcome.' });
    const m2 = new CompatServer({ config: Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url, apiKey: '' }, other: { baseUrl: url, apiKey: 'own' } }, roles: { compat: { fallbacks: ['other:down-model'] } } } }), llm: mixed.createClient({ cacheMode: 'off' }), prompts, defaultModel: 'claw:test-model' });
    const m2srv = await m2.listen(0);
    expect((await chat(`http://127.0.0.1:${(m2srv.address() as { port: number }).port}/v1`, { messages: frontendChat }, { Authorization: 'Bearer sk-or-user' })).status).toBe(200);
    expect(fake.requests.at(-2)!.headers.authorization).toBe('Bearer sk-or-user');
    expect(fake.requests.at(-1)!.headers.authorization).toBe('Bearer own');
    m2srv.close();
    fake.handler = down;
    msrv.close();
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

  it('first-contact canon: decides once per chat, keeps it as the window slides and across restarts, ((canon: …)) and ((canon-drop: …)) change it', async () => {
    let decisions = 0;
    const gm: { role: string; content: string }[][] = [];
    fake = new FakeLLM((req) => {
      const msgs = req.body.messages as { role: string; content: string }[];
      const last = msgs.at(-1)!.content;
      if (/You prepare one turn of an interactive roleplay/.test(last)) return { kind: 'json', content: JSON.stringify({ size: 'short', spoke: true, private: [], unseen: [], things: /train/.test(last) ? [{ term: 'train', said: true }] : [] }) };
      if (/You keep the canon of one interactive roleplay story/.test(last)) {
        decisions++;
        return { kind: 'json', content: JSON.stringify({ things: [{ term: 'train', status: 'absent', fact: "Nobody in Crestia has heard of a 'train'.", reading: 'the tail of a gown', keep_out: ['rails'], confidence: 'low' }] }) };
      }
      gm.push(msgs);
      return { kind: 'json', content: 'Aniel tilted her head.' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const { tmpdir } = await import('node:os');
    const { mkdtempSync, readdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'ro-canon-'));
    const mk = async () => {
      const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', sizer: { short: 's', medium: 'm', long: 'l' }, canon: 'footnote', chatsDir: `${dir}/chats` });
      server?.close();
      server = await compat.listen(0);
      return { compat, base: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
    };
    let { compat, base } = await mk();
    type Reply = { choices: { message: { content: string } }[] };
    const say = async (messages: unknown[]) => ((await (await chat(base, { messages })).json()) as Reply).choices[0]!.message.content;
    const footnote = "((Canon settled for this story: train — Nobody in Crestia has heard of a 'train'. To change it, write ((canon: …)); to forget it, ((canon-drop: …)).))";
    const turn1 = [...frontendChat.slice(0, 2), { role: 'user', content: '"I fell asleep on the last train."' }];
    const a = await say(turn1);
    expect(a).toBe(`Aniel tilted her head.\n\n${footnote}`);
    expect(gm[0]!.at(-2)!.content).toContain('"train": Nobody in Crestia has heard of a \'train\'.');
    expect(gm[0]!.at(-2)!.content).toContain('[Length of this reply: short — s.]');
    // A regenerated answer: the same chat and the decision made for this message, footnote included; no new call.
    expect(await say(turn1)).toBe(a);
    expect(decisions).toBe(1);
    expect(gm[1]!.at(-2)!.content).toContain('"train": Nobody in Crestia');
    // Next turn: the footnote never reaches the GM; ((canon: …)) leaves the message and becomes the player's point.
    const turn2 = [...turn1, { role: 'assistant', content: a }, { role: 'user', content: '"Is the train station far?" ((canon: there is one railway, in the capital))' }];
    await say(turn2);
    expect(decisions).toBe(1);
    const sent = gm[2]!.map((m) => m.content).join('\n');
    expect(sent).not.toContain('Canon settled');
    expect(sent).not.toContain('((canon:');
    expect(gm[2]!.at(-2)!.content).toContain('[Settled by the player for this story — keep to it]\n- there is one railway, in the capital');
    // The frontend keeps the greeting and slides its window: the messages with the decision and the point are gone,
    // and after a restart the chat is still known — no new decision, the point still reaches the GM.
    ({ compat, base } = await mk());
    const turn3 = [frontendChat[0], frontendChat[1], { role: 'assistant', content: a }, { role: 'user', content: '"Trains are loud," I said.' }];
    await say(turn3);
    expect(decisions).toBe(1);
    expect(gm[3]!.at(-2)!.content).toContain('"train": Nobody in Crestia');
    expect(gm[3]!.at(-2)!.content).toContain('- there is one railway, in the capital');
    expect(compat.chats.list()).toHaveLength(1);
    // ((canon-drop: …)) forgets the thing: no note, and it is not decided again.
    const turn4 = [...turn3, { role: 'assistant', content: 'Aniel tilted her head.' }, { role: 'user', content: '"The train left." ((canon-drop: train))' }];
    await say(turn4);
    expect(decisions).toBe(1);
    expect(gm[4]!.at(-2)!.content).not.toContain('"train"');
    expect(gm[4]!.map((m) => m.content).join('\n')).not.toContain('canon-drop');
    expect(compat.chats.list()[0]!.dropped).toEqual(['train']);
    // A new chat on the same card and greeting is a chat of its own.
    await say([...frontendChat.slice(0, 2), { role: 'user', content: '"A train, a real train!"' }]);
    expect(decisions).toBe(2);
    expect(readdirSync(`${dir}/chats`)).toHaveLength(2);
  });

  it('refuses a model it does not know instead of playing on another one', async () => {
    const base = await start(() => ({ kind: 'json', content: 'x' }));
    const res = await chat(base, { model: 'gpt-4', messages: frontendChat });
    expect(res.status).toBe(404);
    const err = ((await res.json()) as { error: { message: string; code: string } }).error;
    expect(err.code).toBe('model_not_found');
    expect(err.message).toMatch(/^Unknown model "gpt-4"\. Use an alias from the config — ro\.config\.default\.yaml or your ro\.config\.yaml \(.*ds-flash.*\)/);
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
    const res = await chat(base, { messages: [...frontendChat, { role: 'system', content: 'Post-history note.' }] });
    expect(((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe('"Aniel."');
    const sent = fake!.requests[1]!.body.messages as { role: string; content: string }[];
    const input = sent.filter((m) => m.role === 'user').at(-1)!;
    expect(input.content).toBe('"Where am I?"\n\n[Length of this reply: short — under 80 words.]');
    expect(sent.at(-1)!.content).not.toContain('Sizes of a passage');
  });

  it('--gm-text off: the preset is the only GM text; the size note still follows the input', async () => {
    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1).content as string;
      if (/decide how long the game master's next reply/.test(last)) return { kind: 'json', content: JSON.stringify({ size: 'short', why: 'a question' }) };
      return { kind: 'json', content: '"Aniel."' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', gmText: 'off', style: ['plain'], sizer: { short: 'under 80 words', medium: '150-200 words', long: 'up to 400 words' } });
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    await chat(base, { messages: [...frontendChat, { role: 'system', content: 'Post-history note.' }] });
    const sent = fake!.requests[1]!.body.messages as { role: string; content: string }[];
    expect(sent.map((m) => m.content).join('\n')).not.toContain('[How to run this roleplay]');
    expect(sent.at(-1)!.content).toBe('Post-history note.');
    expect(sent.filter((m) => m.role === 'user').at(-1)!.content).toBe('"Where am I?"\n\n[Length of this reply: short — under 80 words.]');
  });

  it('shows the GM reasoning and plan as reasoning_content (stream and not), never in the answer', async () => {
    const base = await start((stream) =>
      stream
        ? { kind: 'sse', chunks: [{ reasoning: 'She would be wary.' }, { content: '<plan>Aniel hides the relic.' }, { content: '</plan>\n\n"Crestia," she said.' }] }
        : { kind: 'json', reasoning: 'She would be wary.', content: '<plan>Aniel hides the relic.</plan>\n\n"Crestia," she said.' },
      { thoughts: true, displayDetails: 'off' },
    );
    const a = (await (await chat(base, { messages: frontendChat })).json()) as { choices: { message: { content: string; reasoning_content?: string } }[] };
    expect(a.choices[0]!.message.content).toBe('"Crestia," she said.');
    expect(a.choices[0]!.message.reasoning_content).toBe('She would be wary.\n\n[plan]\nAniel hides the relic.');
    const text = await (await chat(base, { messages: frontendChat, stream: true })).text();
    const deltas = text
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta ?? {});
    expect(deltas.map((d) => d.content ?? '').join('')).toBe('"Crestia," she said.');
    const thought = deltas.map((d) => d.reasoning_content ?? '').join('');
    expect(thought).toContain('She would be wary.');
    expect(thought).toContain('[plan]\nAniel hides the relic.');
    // Thoughts come before the answer, as RisuAI expects.
    expect(deltas.findIndex((d) => d.reasoning_content)).toBeLessThan(deltas.findIndex((d) => d.content));
  });

  it('shows no thoughts by default', async () => {
    const base = await start(() => ({ kind: 'json', reasoning: 'hidden', content: 'Hi.' }));
    const b = (await (await chat(base, { messages: frontendChat })).json()) as { choices: { message: { reasoning_content?: string } }[] };
    expect(b.choices[0]!.message.reasoning_content).toBeUndefined();
  });

  it('--heard: the GM reads no thoughts of the player, in the last message or earlier ones; the desk runs on roles.desk.model', async () => {
    const deskModels: string[] = [];
    let gm: { role: string; content: string }[] = [];
    fake = new FakeLLM((req) => {
      const msgs = req.body.messages as { role: string; content: string }[];
      const last = msgs.at(-1)!.content;
      if (/You prepare one turn of an interactive roleplay/.test(last)) {
        deskModels.push(req.body.model);
        const priv = [/I'm hallucinating/.test(last) ? "I'm hallucinating, surely." : '', /She looks tired/.test(last) ? 'She looks tired.' : ''].filter(Boolean);
        return { kind: 'json', content: JSON.stringify({ size: 'short', why: 'a greeting', spoke: true, private: priv, unseen: [] }) };
      }
      if (/perceive/.test(last) && /listeners/.test(last)) return { kind: 'json', content: JSON.stringify({ listeners: /reads every mind/.test(last) ? [{ name: 'Lyra', hears: 'all', how: 'reads minds' }] : [] }) };
      gm = msgs;
      return { kind: 'json', content: 'Aniel smiled.' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } }, roles: { desk: { model: 'claw:desk-model' } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', heard: true, thoughts: true, displayDetails: 'brief', sizer: { short: 's', medium: 'm', long: 'l' } });
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const messages = [
      ...frontendChat.slice(0, 2),
      { role: 'user', content: "\"Hello.\" I'm hallucinating, surely." },
      { role: 'assistant', content: 'Aniel bowed.' },
      { role: 'user', content: '"Thank you." She looks tired.' },
      // RisuAI puts lorebook entries and post-history notes after the player's message.
      { role: 'system', content: 'Lorebook: Crestia is a holy city.' },
    ];
    const a = (await (await chat(base, { messages })).json()) as { choices: { message: { content: string; reasoning_content?: string } }[] };
    expect(a.choices[0]!.message.content).toBe('Aniel smiled.');
    const sent = gm.map((m) => m.content).join('\n');
    expect(sent).toContain('"Hello."');
    expect(sent).toContain('"Thank you."');
    expect(sent).not.toContain('hallucinating');
    expect(sent).not.toContain('looks tired');
    expect(new Set(deskModels)).toEqual(new Set(['desk-model']));
    expect(gm.filter((m) => m.role === 'user').at(-1)!.content).toContain('[Length of this reply: short — s.]');
    // 'all' thoughts tell the player what was cut.
    expect(a.choices[0]!.message.reasoning_content).toContain('Cut as private (the GM does not see it): «She looks tired.»');
    // The next answer reuses the desk decisions it already has.
    const calls = deskModels.length;
    await chat(base, { messages });
    expect(deskModels.length).toBe(calls);
  });

  it('--heard with a telepath: her profile in a lorebook entry after the chat is read, and the cut thought reaches the GM marked as hers only', async () => {
    let gm: { role: string; content: string }[] = [];
    fake = new FakeLLM((req) => {
      const msgs = req.body.messages as { role: string; content: string }[];
      const last = msgs.at(-1)!.content;
      if (/You prepare one turn of an interactive roleplay/.test(last)) return { kind: 'json', content: JSON.stringify({ size: 'short', spoke: true, private: ['I am so tired.'], unseen: [] }) };
      if (/perceive/.test(last) && /listeners/.test(last)) return { kind: 'json', content: JSON.stringify({ listeners: /reads every mind/.test(last) ? [{ name: 'Lyra', hears: 'all', how: 'reads minds' }] : [] }) };
      gm = msgs;
      return { kind: 'json', content: 'Lyra blinked.' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', heard: true });
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const messages = [...frontendChat.slice(0, 2), { role: 'user', content: '"Hi." I am so tired.' }, { role: 'system', content: 'Lyra: an angel who reads every mind near her.' }];
    await chat(base, { messages });
    const input = gm.filter((m) => m.role === 'user').at(-1)!.content;
    expect(input).toContain('"Hi."');
    expect(input).toContain('[Unspoken — only Lyra (reads minds) can perceive this. Everyone else knows nothing of it unless told aloud: I am so tired.]');
  });

  it('format keeper: reminds before the answer, repairs after it without touching the reply, and streams only the end in append mode', async () => {
    const sent: { role: string; content: string }[][] = [];
    fake = new FakeLLM((req) => {
      const msgs = req.body.messages as { role: string; content: string }[];
      const last = msgs.at(-1)!.content;
      if (/List every element these rules require/.test(last))
        return { kind: 'json', content: JSON.stringify({ elements: /HUD_LYRA/.test(last) ? [
          { name: 'image tag', when: 'condition', condition: 'expression changes', place: 'between_paragraphs', per: 'paragraph', format: '<img src="Name_mood">', example: '<img src="Lyra_happy">', pattern: '<img src="[A-Za-z]+_[a-z]+">' },
          { name: 'HUD line', when: 'every_reply', place: 'end', per: 'reply', format: '[HUD_LYRA: mood]', example: '[HUD_LYRA: calm]', pattern: '\\[HUD_LYRA:[^\\]]*\\]' },
        ] : [] }) };
      if (/You add them\. You never change/.test(last)) return { kind: 'json', content: JSON.stringify({ insertions: [{ after: 1, text: '<img src="Lyra_surprised">' }, { after: 2, text: '[HUD_LYRA: surprised]' }] }) };
      sent.push(msgs);
      return req.body.stream ? { kind: 'sse', chunks: [{ content: 'Lyra blinked.\n\n' }, { content: '"Oh," she said.' }] } : { kind: 'json', content: 'Lyra blinked.\n\n"Oh," she said.' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', format: 'both' });
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const messages = [{ role: 'system', content: 'You are Lyra.' }, { role: 'assistant', content: 'Welcome.' }, { role: 'user', content: '"Hi."' }, { role: 'system', content: 'Rules: put <img src="Name_mood"> when the mood changes; end every reply with [HUD_LYRA: mood].' }];
    const a = (await (await chat(base, { messages })).json()) as { choices: { message: { content: string } }[] };
    expect(a.choices[0]!.message.content).toBe('Lyra blinked.\n\n<img src="Lyra_surprised">\n\n"Oh," she said.\n\n[HUD_LYRA: surprised]');
    expect(sent[0]!.at(-1)!.content).toMatch(/^\[Output this story's rules require[\s\S]*- HUD line: \[HUD_LYRA: mood\] — in every reply \(end\)\.\]$/);
    // Streaming: the reply went out already; only the HUD line can still be added after it.
    const text = await (await chat(base, { messages, stream: true })).text();
    const content = text
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '')
      .join('');
    expect(content).toBe('Lyra blinked.\n\n"Oh," she said.\n\n[HUD_LYRA: surprised]');
  });

  it('client disconnect mid-stream aborts upstream LLM call and records turn.aborted', async () => {
    const tracer = new (await import('../src/trace/trace.ts')).Tracer();
    fake = new FakeLLM(() => ({
      kind: 'sse',
      chunks: [
        { content: '<plan>Thinking...</plan>First words from model.' },
        { wait: 500 },
        { content: 'Second words.' },
      ],
    }));
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', tracer });
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

    const ac = new AbortController();
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: frontendChat, stream: true }),
      signal: ac.signal,
    });

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
      if (received.includes('First words')) {
        ac.abort();
        break;
      }
    }

    // Give server a moment to finish abort cleanup
    await new Promise((r) => setTimeout(r, 200));

    const abortedNote = tracer.spans.find((s) => s.name === 'turn.aborted');
    expect(abortedNote).toBeDefined();
    const turnEndNote = tracer.spans.find((s) => s.name === 'turn.end');
    expect(turnEndNote?.attrs.error).toBe('client disconnected');
  });

  it('display details: --display-details is independent from --thoughts and supports plain, markdown, and html formats', async () => {
    const { tmpdir } = await import('node:os');
    const { mkdtempSync } = await import('node:fs');
    const { join } = await import('node:path');
    const canonDir = mkdtempSync(join(tmpdir(), 'ro-display-details-canon-'));

    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1)!.content as string;
      if (/You prepare one turn of an interactive roleplay/.test(last)) {
        return { kind: 'json', content: JSON.stringify({ size: 'short', why: 'greeting', spoke: true, private: ['thinking privately'], unseen: ['hidden action'], things: [{ term: 'wand', said: true }] }) };
      }
      if (/You keep the canon/.test(last)) {
        return { kind: 'json', content: JSON.stringify({ things: [{ term: 'wand', status: 'exists', fact: 'Wands are common.', confidence: 'high' }] }) };
      }
      if (/List every element/.test(last)) {
        return { kind: 'json', content: JSON.stringify({ elements: [{ name: 'HUD line', when: 'every_reply', format: '[HUD: status]', pattern: '\\[HUD:[^\\]]*\\]' }] }) };
      }
      return req.body.stream
        ? { kind: 'sse', chunks: [{ reasoning: 'GM reasoning step.' }, { content: '<plan>Secret GM plan.</plan>\n\n"Greetings."' }] }
        : { kind: 'json', reasoning: 'GM reasoning step.', content: '<plan>Secret GM plan.</plan>\n\n"Greetings."' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });

    // 1. Independent: With displayDetails: 'full' and thoughts: false, details are shown without GM thoughts or plan
    const c1 = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: false, displayDetails: 'full', heard: true, canon: 'auto', format: 'remind', chatsDir: join(canonDir, 'c1') });
    const s1 = await c1.listen(0);
    const base1 = `http://127.0.0.1:${(s1.address() as { port: number }).port}/v1`;
    const r1 = (await (await chat(base1, { messages: [{ role: 'system', content: 'Card rules: HUD line' }, { role: 'user', content: '"Here is a wand." thinking privately' }] })).json()) as any;
    const reasoning1 = r1.choices[0]!.message.reasoning_content;
    expect(reasoning1).toBeDefined();
    expect(reasoning1).toContain('[orchestrator]');
    expect(reasoning1).toContain('[desk]');
    expect(reasoning1).toContain('[canon]');
    expect(reasoning1).toContain('[format]');
    expect(reasoning1).not.toContain('[plan]');
    expect(reasoning1).not.toContain('[gm]');
    expect(reasoning1).not.toContain('GM reasoning step');
    s1.close();

    // 2. Plain format (default): with thoughts: true and displayDetails: 'full', GM output is marked as a [gm] section
    const c2 = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: true, displayDetails: 'full', displayDetailsFormat: 'plain', heard: true, canon: 'auto', format: 'remind', chatsDir: join(canonDir, 'c2') });
    const s2 = await c2.listen(0);
    const base2 = `http://127.0.0.1:${(s2.address() as { port: number }).port}/v1`;
    const r2 = (await (await chat(base2, { messages: [{ role: 'system', content: 'Card rules: HUD line' }, { role: 'user', content: '"Here is a wand." thinking privately' }] })).json()) as any;
    const reasoning2 = r2.choices[0]!.message.reasoning_content;
    expect(reasoning2).toBeDefined();
    expect(reasoning2).toContain('[orchestrator]');
    expect(reasoning2).toContain('[desk]');
    expect(reasoning2).toContain('size: short (greeting)');
    expect(reasoning2).toContain('private: «thinking privately»');
    expect(reasoning2).toContain('[canon]');
    expect(reasoning2).toContain('wand → exists');
    expect(reasoning2).toContain('[format]');
    expect(reasoning2).toContain('HUD line');
    expect(reasoning2).toContain('[gm]\nGM reasoning step.');
    expect(reasoning2).toContain('[plan]\nSecret GM plan.');
    s2.close();

    // 3. Markdown format: with displayDetailsFormat: 'markdown', sections use markdown headings
    const c3 = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: true, displayDetails: 'full', displayDetailsFormat: 'markdown', heard: true, canon: 'auto', format: 'remind', chatsDir: join(canonDir, 'c3') });
    const s3 = await c3.listen(0);
    const base3 = `http://127.0.0.1:${(s3.address() as { port: number }).port}/v1`;
    const r3 = (await (await chat(base3, { messages: [{ role: 'system', content: 'Card rules: HUD line' }, { role: 'user', content: '"Here is a wand." thinking privately' }] })).json()) as any;
    const reasoning3 = r3.choices[0]!.message.reasoning_content;
    expect(reasoning3).toBeDefined();
    expect(reasoning3).toContain('### desk');
    expect(reasoning3).toContain('- **size**: short (greeting)');
    expect(reasoning3).toContain('### canon');
    expect(reasoning3).toContain('### format');
    expect(reasoning3).toContain('### gm\n\nGM reasoning step.');
    expect(reasoning3).toContain('### plan\n\nSecret GM plan.');
    s3.close();

    // 4. HTML format: with displayDetailsFormat: 'html', sections use HTML container elements
    const c4 = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: true, displayDetails: 'full', displayDetailsFormat: 'html', heard: true, canon: 'auto', format: 'remind', chatsDir: join(canonDir, 'c4') });
    const s4 = await c4.listen(0);
    const base4 = `http://127.0.0.1:${(s4.address() as { port: number }).port}/v1`;
    const r4 = (await (await chat(base4, { messages: [{ role: 'system', content: 'Card rules: HUD line' }, { role: 'user', content: '"Here is a wand." thinking privately' }] })).json()) as any;
    const reasoning4 = r4.choices[0]!.message.reasoning_content;
    expect(reasoning4).toBeDefined();
    expect(reasoning4).toContain('<div class="section section-desk">');
    expect(reasoning4).toContain('<h3>desk</h3>');
    expect(reasoning4).toContain('<div class="section section-canon">');
    expect(reasoning4).toContain('<h3>canon</h3>');
    expect(reasoning4).toContain('<div class="section section-format">');
    expect(reasoning4).toContain('<h3>format</h3>');
    expect(reasoning4).toContain('<div class="section section-gm">');
    expect(reasoning4).toContain('<h3>gm</h3>');
    expect(reasoning4).toContain('<p>GM reasoning step.</p>');
    expect(reasoning4).toContain('<div class="section section-plan">');
    expect(reasoning4).toContain('<h3>plan</h3>');
    expect(reasoning4).toContain('<p>Secret GM plan.</p>');
    s4.close();

    // 5. Customized categories: 'desk,format' with thoughts: true
    const c5 = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: true, displayDetails: 'desk,format', heard: true, canon: 'auto', format: 'remind', chatsDir: join(canonDir, 'c5') });
    const s5 = await c5.listen(0);
    const base5 = `http://127.0.0.1:${(s5.address() as { port: number }).port}/v1`;
    const r5 = (await (await chat(base5, { messages: [{ role: 'system', content: 'Card rules: HUD line' }, { role: 'user', content: '"Here is a wand." thinking privately' }] })).json()) as any;
    const reasoning5 = r5.choices[0]!.message.reasoning_content;
    expect(reasoning5).toContain('[desk]');
    expect(reasoning5).toContain('[format]');
    expect(reasoning5).not.toContain('[canon]');
    expect(reasoning5).toContain('[gm]');
    s5.close();

    // 6. With thoughts: true and displayDetails: 'off', standard thoughts behavior (unmarked GM thoughts + [plan])
    const c6 = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: true, displayDetails: 'off', heard: true, canon: 'auto', chatsDir: join(canonDir, 'c6') });
    const s6 = await c6.listen(0);
    const base6 = `http://127.0.0.1:${(s6.address() as { port: number }).port}/v1`;
    const r6 = (await (await chat(base6, { messages: [{ role: 'user', content: '"Hello."' }] })).json()) as any;
    const reasoning6 = r6.choices[0]!.message.reasoning_content;
    expect(reasoning6).toContain('GM reasoning step.');
    expect(reasoning6).toContain('[plan]\nSecret GM plan.');
    expect(reasoning6).not.toContain('[gm]');
    expect(reasoning6).not.toContain('[orchestrator]');
    s6.close();

    // 7. Neither thoughts nor displayDetails: reasoning_content is undefined
    const c7 = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: false, displayDetails: 'off' });
    const s7 = await c7.listen(0);
    const base7 = `http://127.0.0.1:${(s7.address() as { port: number }).port}/v1`;
    const r7 = (await (await chat(base7, { messages: [{ role: 'user', content: '"Hello."' }] })).json()) as any;
    expect(r7.choices[0]!.message.reasoning_content).toBeUndefined();
    s7.close();

    // 8. Streaming support: streams displayDetails, [gm] section, and [plan]
    const c8 = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: true, displayDetails: 'full', displayDetailsFormat: 'plain', heard: true, canon: 'auto', format: 'remind', chatsDir: join(canonDir, 'c8') });
    const s8 = await c8.listen(0);
    const base8 = `http://127.0.0.1:${(s8.address() as { port: number }).port}/v1`;
    const streamRes = await (await chat(base8, { messages: [{ role: 'system', content: 'Card rules: HUD line' }, { role: 'user', content: '"Here is a wand." thinking privately' }], stream: true })).text();
    const streamReasoning = streamRes
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.reasoning_content ?? '')
      .join('');
    expect(streamReasoning).toContain('[orchestrator]');
    expect(streamReasoning).toContain('[desk]');
    expect(streamReasoning).toContain('[gm]\nGM reasoning step.');
    expect(streamReasoning).toContain('[plan]\nSecret GM plan.');
    s8.close();
  });

  it('html details while streaming: the GM section is closed before the plan, and a streamed reply asks no repair for tags inside it', async () => {
    let repairs = 0;
    fake = new FakeLLM((req) => {
      const last = (req.body.messages as { content: string }[]).at(-1)!.content;
      if (/List every element these rules require/.test(last))
        return { kind: 'json', content: JSON.stringify({ elements: /IMG RULE/.test(last) ? [{ name: 'image tag', when: 'condition', condition: 'mood changes', place: 'between_paragraphs', per: 'paragraph', format: '<img src="Name_mood">', example: '<img src="Lyra_happy">', pattern: '<img src="[A-Za-z]+_[a-z]+">' }] : [] }) };
      if (/You add them\. You never change/.test(last)) {
        repairs++;
        return { kind: 'json', content: JSON.stringify({ insertions: [] }) };
      }
      return { kind: 'sse', chunks: [{ reasoning: 'Think <b>.' }, { content: '<plan>Lyra waits.</plan>\n\nLyra nodded.' }] };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', thoughts: true, displayDetails: 'format', displayDetailsFormat: 'html', format: 'repair' });
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const text = await (await chat(base, { stream: true, messages: [{ role: 'system', content: 'IMG RULE: put <img src="Name_mood"> when the mood changes.' }, { role: 'user', content: '"Hi."' }] })).text();
    const reasoning = text
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => JSON.parse(l.slice(6)).choices?.[0]?.delta?.reasoning_content ?? '')
      .join('');
    expect(reasoning).toContain('<div class="section section-gm">\n<h3>gm</h3>\n<p>Think &lt;b&gt;.</p>\n</div>');
    expect(reasoning.indexOf('</p>\n</div>')).toBeLessThan(reasoning.indexOf('section-plan'));
    expect(repairs).toBe(0);
  });

  it("passes the client's own settings to the model, config forceParams win, server fields stay with the server", async () => {
    fake = new FakeLLM(() => ({ kind: 'json', content: 'Hi.' }));
    const url = await fake.start();
    const mk = async (force?: Record<string, unknown>) => {
      const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url }, orx: { baseUrl: url, dialect: 'openrouter' } }, roles: { compat: { params: { temperature: 0.8 }, ...(force ? { forceParams: force } : {}) } } } });
      const srv = await new CompatServer({ config, llm: new LLMClient(config.providers()), prompts, defaultModel: 'claw:test-model', style: [] }).listen(0);
      return { srv, base: `http://127.0.0.1:${(srv.address() as { port: number }).port}/v1` };
    };
    const a = await mk();
    await chat(a.base, { messages: frontendChat, temperature: 0.3, top_k: 40, min_p: 0.05, seed: 7, reasoning_effort: 'none', provider: { order: ['z-ai'] }, tools: [{ type: 'function' }], max_tokens: 500 });
    let body = fake.requests.at(-1)!.body;
    expect(body).toMatchObject({ temperature: 0.3, top_k: 40, min_p: 0.05, seed: 7, reasoning_effort: 'none', provider: { order: ['z-ai'] }, max_tokens: 900 });
    expect(body.tools).toBeUndefined();
    // On an OpenRouter-dialect provider the client's reasoning_effort becomes OpenRouter's reasoning object.
    await chat(a.base, { model: 'orx:test-model', messages: frontendChat, reasoning_effort: 'none' });
    body = fake.requests.at(-1)!.body;
    expect(body.reasoning).toEqual({ enabled: false });
    expect(body.reasoning_effort).toBeUndefined();
    a.srv.close();
    const b = await mk({ temperature: 1.1 });
    await chat(b.base, { messages: frontendChat, temperature: 0.3 });
    expect(fake.requests.at(-1)!.body.temperature).toBe(1.1);
    b.srv.close();
  });
});

