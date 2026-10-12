import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../src/config/config.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { loadScenarios } from '../src/bench/scenario.ts';
import '../src/engine/baseline.ts';
import { SessionStore } from '../src/session/store.ts';
import { Game } from '../src/session/game.ts';
import { toMarkdown, toSillyTavern } from '../src/session/export.ts';
import { FakeLLM } from './helpers/fake-llm.ts';

const prompts = PromptLibrary.load('prompts');
const f2 = loadScenarios('scenarios').find((s) => s.id === 'f2-crestia')!;

describe('session store', () => {
  it('keeps a tree: paths, siblings, leaves and heads', () => {
    const s = new SessionStore(':memory:');
    const a = s.add({ parentId: null, role: 'opening', text: 'Welcome.' });
    const p = s.add({ parentId: a.id, role: 'player', text: 'Hi.', turn: 't1' });
    const g1 = s.add({ parentId: p.id, role: 'gm', text: 'One.', plan: 'notes', turn: 't1' });
    const g2 = s.add({ parentId: p.id, role: 'gm', text: 'Two.', turn: 't1' });
    s.setHead(g2.id);
    expect(s.path(g2.id).map((n) => n.text)).toEqual(['Welcome.', 'Hi.', 'Two.']);
    expect(s.siblings(g1.id).map((n) => n.text)).toEqual(['One.', 'Two.']);
    expect(s.leaves().map((n) => n.id).sort()).toEqual([g1.id, g2.id].sort());
    expect(s.head()?.id).toBe(g2.id);
    expect(s.get(g1.id)?.plan).toBe('notes');
    expect(() => s.add({ parentId: 'nope', role: 'gm', text: 'x' })).toThrow();
    s.close();
  });
});

describe('game runtime', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('keeps first-contact canon on the branch: a swipe reuses it, an edit decides again, /canon set reaches the GM next turn', async () => {
    let decisions = 0;
    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1).content as string;
      if (/You prepare one turn of an interactive roleplay/.test(last)) {
        const things = /train/.test(last.split("'s turn now:")[1] ?? '') ? [{ term: 'train', said: true }] : [];
        return { kind: 'json', content: JSON.stringify({ size: 'short', spoke: true, private: [], unseen: [], things }) };
      }
      if (/You keep the canon of one interactive roleplay story/.test(last)) {
        decisions++;
        return { kind: 'json', content: JSON.stringify({ things: [{ term: 'train', status: 'absent', fact: `Nobody here has met a train (decision ${decisions}).`, reading: 'a gown', keep_out: [], confidence: 'high' }] }) };
      }
      if (/Does anyone in this story perceive/.test(last)) return { kind: 'json', content: '{"listeners":[]}' };
      return req.body.stream ? { kind: 'sse', chunks: [{ content: 'Aniel listened.' }] } : { kind: 'json', content: 'x' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const store = new SessionStore(':memory:');
    const game = new Game({ store, scenario: f2, ctx: { llm: new LLMClient(config.providers()), config, prompts, variant: 'play' }, mode: 'gm-v2-hc' });
    const gmRequests = () => fake!.requests.filter((r) => r.body.stream).map((r) => (r.body.messages as { content: string }[]).at(-1)!.content);
    await game.open();
    await game.say('"I came on the last train."');
    expect(decisions).toBe(1);
    expect(game.canon().rows.map((r) => r.fact)).toEqual(['Nobody here has met a train (decision 1).']);
    await game.swipe();
    expect(decisions).toBe(1);
    expect(gmRequests().at(-1)).toContain('(decision 1)');
    await game.say('"Is the train far?"');
    expect(decisions).toBe(1);
    expect(gmRequests().at(-1)).toContain('"train": Nobody here has met a train (decision 1).');
    game.canonSet('trains run only in the capital');
    await game.say('"Thank you."');
    expect(gmRequests().at(-1)).toContain('[Settled by the player for this story — keep to it]\n- trains run only in the capital');
    expect(game.canon().user).toEqual(['trains run only in the capital']);
    await game.undo();
    await game.undo();
    await game.edit('"I came by the evening train."');
    expect(decisions).toBe(2);
    expect(game.canon().rows[0]!.fact).toContain('(decision 2)');
    store.close();
  });

  it('plays turns, swipes, edits and undoes on the tree, restoring the chat for each call', async () => {
    let n = 0;
    fake = new FakeLLM((req) => (req.body.stream ? { kind: 'sse', chunks: [{ content: `<plan>p${n + 1}</plan>Answer ${++n}.` }] } : { kind: 'json', content: 'x' }));
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const store = new SessionStore(':memory:');
    const game = new Game({ store, scenario: f2, ctx: { llm: new LLMClient(config.providers()), config, prompts, variant: 'play' }, mode: 'gm' });

    await game.open();
    await game.say('"Hello?"');
    await game.say('"Where am I?"');
    await game.say('"And who are you?"');
    // Turn 4 of f2 carries a director event: it reaches the model and is kept with the input.
    const t4 = await game.say('Nao waits.');
    expect(t4.text).toBe('Answer 4.');
    expect(t4.plan).toBe('p4');
    const input4 = store.get(t4.parentId!)!;
    expect(input4.sent).toContain('Sister Mira hurries in');

    const sw = await game.swipe();
    expect(sw.parentId).toBe(t4.parentId);
    expect(game.swipes().all.map((x) => x.text)).toEqual(['Answer 4.', 'Answer 5.']);
    // The swipe saw the same chat as the first answer (director note included), not the first answer itself.
    const gm = fake!.requests.filter((r) => r.body.stream).map((r) => r.body.messages as { role: string; content: string }[]);
    expect(gm[4]!.at(-1)!.content).toContain('Sister Mira hurries in');
    expect(gm[4]!.map((m) => m.content).join('\n')).not.toContain('Answer 4.');

    const back = game.undo();
    expect(back.text).toBe('Answer 3.');
    const ed = await game.edit('"Actually, who is the bishop?"');
    expect(store.path(ed.id).map((x) => x.text).slice(-2)).toEqual(['"Actually, who is the bishop?"', 'Answer 6.']);
    // The edited input is a new version of turn 3's input; the old branch is still there.
    expect(store.siblings(store.get(ed.parentId!)!.id).length).toBe(2);
    expect(store.leaves().length).toBe(3);
    store.close();
  });
});

describe('game runtime with long-game memory', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('restores a windowed engine with recall from the saved branch; an engine with a chronicler record cannot be restored', async () => {
    let n = 0;
    fake = new FakeLLM((req) => (req.body.stream ? { kind: 'sse', chunks: [{ content: `Answer ${++n}.` }] } : { kind: 'json', content: '{"size":"short"}' }));
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const ctx = { llm: new LLMClient(config.providers()), config, prompts, variant: 'play' };
    const store = new SessionStore(':memory:');
    const game = new Game({ store, scenario: f2, ctx, mode: 'gm-v2-recall' });
    await game.open();
    await game.say('"Hello?"');
    await game.say('"Where am I?"');
    const sw = await game.swipe();
    expect(sw.text).toBe('Answer 3.');
    store.close();
    const other = new SessionStore(':memory:');
    const sum = new Game({ store: other, scenario: f2, ctx, mode: 'baseline-plan-sum' });
    await sum.open();
    await expect(sum.say('"Hello?"')).rejects.toThrow(/cannot restore/);
    other.close();
  });
});

describe('session export', () => {
  it('writes a branch as Markdown and as a SillyTavern chat', () => {
    const s = new SessionStore(':memory:');
    const a = s.add({ parentId: null, role: 'opening', text: 'Welcome.' });
    const p = s.add({ parentId: a.id, role: 'player', text: '"Hi."', turn: 't1' });
    const g = s.add({ parentId: p.id, role: 'gm', text: 'She smiled.', plan: 'be kind', turn: 't1' });
    const nodes = s.path(g.id);
    const md = toMarkdown(nodes, { title: 'Test', player: 'Nao', plans: true });
    expect(md).toContain('**Nao** (t1): "Hi."');
    expect(md).toContain('> be kind');
    const st = toSillyTavern(nodes, { player: 'Nao', character: 'Saint-Aubel' }).trim().split('\n').map((l) => JSON.parse(l));
    expect(st[0]).toMatchObject({ user_name: 'Nao', character_name: 'Saint-Aubel' });
    expect(st.slice(1).map((m: { is_user: boolean; mes: string }) => [m.is_user, m.mes])).toEqual([[false, 'Welcome.'], [true, '"Hi."'], [false, 'She smiled.']]);
    s.close();
  });
});
