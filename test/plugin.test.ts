import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildPlugin } from '../plugin/build.ts';
import { createHash as shimHash } from '../plugin/shims/crypto.ts';
import { DEFAULT_SETTINGS, processTurn, type Deps, type Msg, type Store } from '../plugin/src/pipeline.ts';
import { findPlayerTurn, turnLayout } from '../src/engine/turn.ts';
import { parseTemplateFile, precompileTemplate, PromptLibrary } from '../src/prompts/library.ts';

const prompts = PromptLibrary.load('prompts');

function memoryStore(): Store & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return { data, get: async (k) => structuredClone(data.get(k)), set: async (k, v) => void data.set(k, structuredClone(v)) };
}

/** A fake auxiliary model: answers by the kind of prompt. */
function fakeAsk(o: { private?: string[]; things?: { term: string; said: boolean }[]; listeners?: { name: string; hears: 'all' | 'addressed'; how?: string }[]; fail?: boolean } = {}) {
  const calls: string[] = [];
  const ask: Deps['ask'] = async (prompt, kind) => {
    calls.push(kind);
    if (o.fail) throw new Error('model down');
    if (kind === 'listeners') return JSON.stringify({ listeners: /reads every mind/.test(prompt) ? (o.listeners ?? []) : [] });
    if (kind === 'canon') return '```json\n' + JSON.stringify({ things: (o.things ?? []).map((t) => ({ term: t.term, status: 'absent', fact: `Nobody here has seen a ${t.term}.`, reading: 'a strange word', confidence: 'high' })) }) + '\n```';
    const priv = (o.private ?? []).filter((p) => prompt.includes(p));
    return JSON.stringify({ size: 'short', why: 'a question', spoke: true, private: priv, unseen: [], ...(o.things ? { things: o.things } : {}) });
  };
  return { ask, calls };
}

const ctx = { chatKey: 'cha1/chatA', playerText: '"Where am I?" I wonder if she can tell I am lost.' };

/** RP CORE under RisuAI (as the owner's probe saw it): preset and card as system messages, the greeting, the input, notes. */
const rpCore = (): Msg[] => [
  { role: 'system', content: '# RP CORE — v0.3.19 Do not behave like a generic assistant.' },
  { role: 'system', content: 'Aniel is the Saintess of Crestia.' },
  { role: 'system', content: '[Start a new chat]' },
  { role: 'assistant', content: 'Aniel looked up from her prayer. "Can I help you, traveller?"' },
  { role: 'user', content: '"Where am I?" I wonder if she can tell I am lost.' },
  { role: 'system', content: '## Image Command Instructions Use image commands when the mood changes.' },
];

describe('the player turn in a request', () => {
  it('closes an exchange: preset blocks after it and prefills do not move it', () => {
    const m = (role: string, content = 'x') => ({ role, content });
    expect(turnLayout([m('system'), m('assistant'), m('user'), m('system')]).at).toBe(2);
    // Cupcake: a user-role request to the narrator after the input.
    expect(turnLayout([m('user', 'preset as user'), m('assistant'), m('user', 'input'), m('user', '# To Misel')]).at).toBe(2);
    // Nemo: an assistant prefill and a user ender after the input look like one more exchange by shape alone;
    // what the player wrote (the plugin reads it from the chat) settles it.
    const nemo = [m('assistant'), m('user', 'input'), m('system'), m('assistant', 'prefill'), m('user', 'ender')];
    expect(turnLayout(nemo).at).toBe(4);
    expect(findPlayerTurn(nemo, 'input').at).toBe(1);
    // A trailing prefill.
    expect(turnLayout([m('assistant'), m('user', 'input'), m('assistant', '<think>')])).toEqual({ at: 1, tail: 2, start: 0 });
    // Memorandum: a fake dialogue after the input, its first Eugene line before the greeting.
    expect(turnLayout([m('user', 'fake opener'), m('assistant', 'greeting'), m('user', 'input'), m('system', 'notes'), m('user', 'fake 1'), m('assistant', 'fake 2'), m('user', 'fake 3')]).at).toBe(2);
    // No greeting at all: the last user message.
    expect(turnLayout([m('system'), m('user', 'a')]).at).toBe(1);
  });

  it('prefers the message that holds what the player wrote', () => {
    const msgs = [
      { role: 'assistant', content: 'greeting' },
      { role: 'user', content: '<Attempted_Fail_Or>[ "Hello there." She waved. ]</Attempted_Fail_Or>' },
      { role: 'assistant', content: 'fake' },
      { role: 'user', content: 'Something else entirely' },
    ];
    expect(turnLayout(msgs).at).toBe(3);
    expect(findPlayerTurn(msgs, '"Hello there." She waved.').at).toBe(1);
  });
});

describe('the plugin turn', () => {
  it('cuts the unspoken part and puts the size note after the player message (RP CORE layout)', async () => {
    const store = memoryStore();
    const { ask, calls } = fakeAsk({ private: ['I wonder if she can tell I am lost.'] });
    const r = await processTurn(rpCore(), ctx, { ask, store, prompts }, { ...DEFAULT_SETTINGS, canon: false });
    expect(r.report.turn).toBe(4);
    expect(r.report.cut).toEqual(['I wonder if she can tell I am lost.']);
    expect(r.messages[4]!.content).toBe(`"Where am I?"\n\n[Length of this reply: short — ${DEFAULT_SETTINGS.sizes.short}.]`);
    expect(r.messages.at(-1)!.content).toContain('Image Command Instructions');
    expect(r.report.notesAt).toBe('turn');
    expect(calls).toEqual(['listeners', 'desk']);
    // A regenerated answer reuses the desk and the listeners already read.
    const again = await processTurn(rpCore(), ctx, { ask, store, prompts }, { ...DEFAULT_SETTINGS, canon: false });
    expect(again.messages[4]!.content).toBe(r.messages[4]!.content);
    expect(calls.length).toBe(2);
  });

  it('finds the input among a preset’s user blocks and puts the notes at the end, before a prefill', async () => {
    const msgs: Msg[] = [
      { role: 'assistant', content: 'Aniel bowed.' },
      { role: 'user', content: '"Where am I?" I wonder if she can tell I am lost.' },
      { role: 'user', content: '# To Misel\nKeep the record causal.' },
      { role: 'assistant', content: '<think>' },
    ];
    const { ask } = fakeAsk({ private: ['I wonder if she can tell I am lost.'] });
    const r = await processTurn(msgs, ctx, { ask, store: memoryStore(), prompts }, { ...DEFAULT_SETTINGS, canon: false });
    expect(r.report.turn).toBe(1);
    expect(r.messages[1]!.content).toBe('"Where am I?"');
    expect(r.messages[2]!.content).toContain('# To Misel');
    expect(r.messages.at(-1)!.content).toBe('<think>');
    expect(r.messages.at(-2)).toEqual({ role: 'system', content: `[Length of this reply: short — ${DEFAULT_SETTINGS.sizes.short}.]` });
    expect(r.report.notesAt).toBe('end');
  });

  it('decides first-contact canon once per chat and notes it while the thing is in play', async () => {
    const store = memoryStore();
    const { ask, calls } = fakeAsk({ things: [{ term: 'train', said: true }] });
    const msgs = (): Msg[] => [...rpCore().slice(0, 4), { role: 'user', content: '"I came here on a train," he said.' }];
    const c = { chatKey: 'cha1/chatB', playerText: '"I came here on a train," he said.' };
    const r = await processTurn(msgs(), c, { ask, store, prompts }, { ...DEFAULT_SETTINGS, heard: false });
    expect(r.report.canon).toEqual(['train → absent — Nobody here has seen a train.']);
    expect(r.messages[4]!.content).toContain('[What people here have to go on');
    expect(r.messages[4]!.content).toContain('"I came here on a train," he said.');
    expect(calls).toEqual(['desk', 'canon']);
    const again = await processTurn(msgs(), c, { ask, store, prompts }, { ...DEFAULT_SETTINGS, heard: false });
    expect(calls).toEqual(['desk', 'canon']);
    expect(again.messages[4]!.content).toContain('"train": Nobody here has seen a train.');
    // The player's own word wins and leaves the GM's view: ((canon: …)) replaces the decision.
    const own = await processTurn([...rpCore().slice(0, 4), { role: 'user', content: '"Trains exist up north." ((canon: trains run in the north))' }], { chatKey: 'cha1/chatB' }, { ask, store, prompts }, { ...DEFAULT_SETTINGS, heard: false });
    expect(own.messages[4]!.content).not.toContain('((canon');
    expect(own.messages[4]!.content).toContain('- trains run in the north');
    expect(((await store.get('ro.chat.cha1/chatB')) as { canon: unknown[] }).canon).toEqual([]);
  });

  it('gives a telepath the cut thoughts, marked as theirs only', async () => {
    const msgs = rpCore();
    msgs[1] = { role: 'system', content: 'Lyra the angel reads every mind around her.' };
    const { ask } = fakeAsk({ private: ['I wonder if she can tell I am lost.'], listeners: [{ name: 'Lyra', hears: 'all', how: 'reads minds' }] });
    const r = await processTurn(msgs, ctx, { ask, store: memoryStore(), prompts }, { ...DEFAULT_SETTINGS, canon: false });
    expect(r.messages[4]!.content).toContain('[Unspoken — only Lyra (reads minds) can perceive this.');
    expect(r.report.listeners).toContain('hears every thought: Lyra');
  });

  it('leaves a "continue" alone, and a failing model leaves the request as it was', async () => {
    const { ask, calls } = fakeAsk();
    const cont = await processTurn(rpCore(), { ...ctx, continuing: true }, { ask, store: memoryStore(), prompts }, DEFAULT_SETTINGS);
    expect(cont.report.skipped).toBe('continue');
    expect(calls).toEqual([]);
    const down = fakeAsk({ fail: true });
    const r = await processTurn(rpCore(), ctx, { ask: down.ask, store: memoryStore(), prompts }, DEFAULT_SETTINGS);
    expect(r.messages).toEqual(rpCore());
    expect(r.report.errors.some((e) => e.includes('model down'))).toBe(true);
  });
});

describe('the plugin bundle', () => {
  it('hashes like node:crypto', () => {
    for (const s of ['', 'abc', 'Lyra the angel reads every mind.', '한국어 텍스트 ✨'.repeat(40)]) {
      for (const alg of ['sha1', 'sha256']) expect(shimHash(alg).update(s).digest('hex')).toBe(createHash(alg).update(s).digest('hex'));
    }
  });

  let source = '';
  beforeAll(async () => {
    const out = await buildPlugin('/tmp/ro-plugin-test.js');
    source = readFileSync(out, 'utf8');
  }, 60_000);

  it('runs in a fake RisuAI with no code generation (its CSP has no unsafe-eval): rewrites only the story request, reading a streamed aux answer', async () => {
    expect(source.split('\n')[0]).toBe('//@name roleplay_orchestrator');
    expect(source).toContain('//@api 3.0');
    const storage = new Map<string, unknown>();
    const replacers: ((m: Msg[], mode: string) => Promise<Msg[]>)[] = [];
    const stream = (text: string) => ({ type: 'streaming', result: new ReadableStream({ start: (c) => (c.enqueue({ 0: text.slice(0, 5) }), c.enqueue({ 0: text }), c.close()) }) });
    const risuai = {
      pluginStorage: { getItem: async (k: string) => structuredClone(storage.get(k)) ?? null, setItem: async (k: string, v: unknown) => void storage.set(k, structuredClone(v)) },
      addRisuReplacer: async (type: string, f: (m: Msg[], mode: string) => Promise<Msg[]>) => void (type === 'beforeRequest' && replacers.push(f)),
      registerSetting: async () => ({}),
      runLLMModel: async (o: { messages: { content: string }[] }) => (/Does anyone in this story perceive/.test(o.messages[0]!.content) ? stream('{"listeners":[]}') : stream(JSON.stringify({ size: 'medium', why: 'ordinary', spoke: true, private: ['I wonder if she can tell I am lost.'], unseen: [], things: [] }))),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacterFromIndex: async () => ({ chaId: 'cha1', name: 'Aniel' }),
      getChatFromIndex: async () => ({ id: 'chatA', message: [{ role: 'char', data: 'greeting' }, { role: 'user', data: '"Where am I?" I wonder if she can tell I am lost.' }] }),
    };
    // RisuAI's plugin iframe forbids eval and Function(); 0.1 compiled its prompts with Handlebars there and failed.
    const sandbox = createContext({ risuai, setTimeout, clearTimeout, TextEncoder, console }, { codeGeneration: { strings: false, wasm: true } });
    expect(() => runInContext('new Function("return 1")', sandbox)).toThrow(/Code generation from strings disallowed/);
    // Count attempts too: one caught by a try/catch still shows as a CSP violation in RisuAI.
    runInContext('globalThis.attempts = 0; const F = Function; globalThis.Function = new Proxy(F, { construct: (t, a) => (attempts++, Reflect.construct(t, a)), apply: (t, th, a) => (attempts++, Reflect.apply(t, th, a)) });', sandbox);
    runInContext(source, sandbox);
    for (let i = 0; i < 50 && !replacers.length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(replacers).toHaveLength(1);
    const aux = [{ role: 'user', content: 'Summarize the story' }];
    expect(await replacers[0]!(aux, 'memory')).toBe(aux);
    const out = await replacers[0]!(rpCore(), 'model');
    expect(out[4]!.content).toBe(`"Where am I?"\n\n[Length of this reply: medium — ${DEFAULT_SETTINGS.sizes.medium}.]`);
    const log = storage.get('ro.log') as { cut: string[]; errors: string[] }[];
    expect(log[0]!.errors).toEqual([]);
    expect(sandbox.attempts).toBe(0);
    expect(log[0]!.cut).toEqual(['I wonder if she can tell I am lost.']);
  });

  it('bundles the prompts precompiled: they render as the library compiled at run time does', () => {
    const lib = new PromptLibrary();
    for (const id of ['gm.desk', 'gm.listeners', 'canon.decide']) {
      const file = `prompts/${id.replace('.', '/')}.md`;
      const { meta, body } = parseTemplateFile(readFileSync(file, 'utf8'), file);
      const { specSource, hash } = precompileTemplate(meta, body, file);
      lib.addPrecompiled({ meta, body, hash, source: file, spec: runInContext(`(${specSource})`, createContext({})) });
      expect(lib.versions()[id]).toBe(prompts.versions()[id]);
      // Every input set, then every input empty: both sides of each {{#if}}.
      for (const fill of [(k: string) => `<${k}>`, () => '']) {
        const input = Object.fromEntries(meta.inputs.map((k) => [k, fill(k)]));
        expect(lib.render(id, input).text).toBe(prompts.render(id, input).text);
      }
    }
  });
});
