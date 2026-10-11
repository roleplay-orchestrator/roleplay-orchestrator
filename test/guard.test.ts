import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../src/config/config.ts';
import { BaselineEngine } from '../src/engine/baseline.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { loadScenarios } from '../src/bench/scenario.ts';
import { FakeLLM } from './helpers/fake-llm.ts';
import { WorldView, applyPatch, initialState } from '../src/core/world.ts';
import { applyLedger, describePerceived } from '../src/engine/scribe.ts';
import { worldDefOf } from '../src/engine/world-def.ts';

const prompts = PromptLibrary.load('prompts');
const s1 = loadScenarios('scenarios').find((s) => s.id === 's1-archive-key')!;

describe('baseline-guard', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('rewrites a passage the guard flags, keeps a clean one', async () => {
    let guardCalls = 0;
    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1).content as string;
      if (/continuity editor/.test(last)) {
        guardCalls++;
        const bad = /glances at the drawer/.test(last);
        return { kind: 'json', content: JSON.stringify(bad ? { ok: false, problems: [{ quote: 'Lydia glances at the drawer', why: 'Lydia cannot know the key is there' }], fix: 'Remove the glance.' } : { ok: true, problems: [] }) };
      }
      if (/\[Editor, out of character\]/.test(last)) return { kind: 'json', content: 'Lydia folds her arms and waits.' };
      if (req.body.stream) return { kind: 'sse', chunks: [{ content: 'Lydia glances at the drawer.' }] };
      return { kind: 'json', content: 'A probe answer.' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const llm = new LLMClient(config.providers());
    const e = new BaselineEngine(s1, { llm, config, prompts, variant: 'g' }, { card: 'gm', guard: true });
    expect(e.mode).toBe('baseline-guard');
    await e.start();
    const out = await e.step(s1.steps[0]!);
    expect(out.visible).toBe('Lydia folds her arms and waits.');
    expect(out.calls).toBe(3);
    expect(out.notes.join(' ')).toContain('guard: 1 problem');
    expect(e.storyLog()).toContain('guard flagged');
    const p = await e.probe(s1.steps.at(-1)!.probes![0]!, 'x');
    expect(p.answer).toBe('A probe answer.');
    expect(guardCalls).toBe(2);
  });
});

describe('private plan', () => {
  it('splits the plan from the passage', async () => {
    const { splitPlan } = await import('../src/engine/baseline.ts');
    expect(splitPlan('<plan>Edgar knows; Lydia does not.</plan>\n\nThe rain fell.')).toEqual({ text: 'The rain fell.', plan: 'Edgar knows; Lydia does not.' });
    expect(splitPlan('The rain fell.')).toEqual({ text: 'The rain fell.' });
    expect(splitPlan('<plan>unclosed notes')).toEqual({ text: '', plan: 'unclosed notes' });
    // A plan opened in the model's reasoning and closed in the answer (seen with Kimi K2.6): the user saw "</plan>".
    expect(splitPlan('</plan>\n\nThe study smells of pipe smoke.')).toEqual({ text: 'The study smells of pipe smoke.' });
    expect(splitPlan('Lydia hides the letter.</plan>\n\nThe rain fell.')).toEqual({ text: 'The rain fell.', plan: 'Lydia hides the letter.' });
    expect(splitPlan('<plan>a</plan>The rain fell.</plan>')).toEqual({ text: 'The rain fell.', plan: 'a' });
  });
});

describe('state scribe', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('applies the passage’s changes and shows the state to the GM next turn, outside the history', async () => {
    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1).content as string;
      if (/keep the world state of an interactive story/.test(last)) {
        return { kind: 'json', content: JSON.stringify({ effects: /Lydia walks into the study/.test(last) ? [{ op: 'move', who: 'lydia', to: 'study' }, { op: 'take', who: 'lydia', item: 'no_such_item' }] : [] }) };
      }
      if (req.body.stream) return { kind: 'sse', chunks: [{ content: '<plan>notes</plan>Lydia walks into the study.' }] };
      return { kind: 'json', content: 'probe' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const llm = new LLMClient(config.providers());
    const e = new BaselineEngine(s1, { llm, config, prompts, variant: 's' }, { card: 'gm', plan: true, state: 'rules' });
    expect(e.mode).toBe('baseline-plan-state');
    await e.start();
    const o1 = await e.step({ id: 'a', player: '"Lydia, please wait here."' });
    expect(o1.visible).toBe('Lydia walks into the study.');
    const o2 = await e.step({ id: 'b', player: '"Hello?"' });
    // The scribe's cost of turn a is counted in turn b, which waited for it.
    expect(o2.calls).toBe(2);
    const gmCalls = fake!.requests.filter((r) => r.body.stream);
    const lastUser = gmCalls.at(-1)!.body.messages.at(-1).content as string;
    expect(lastUser).toMatch(/\[World state now[\s\S]*\[Study\] people: [^;]*Lydia/);
    // Earlier turns in the history carry no state block.
    const earlier = (gmCalls.at(-1)!.body.messages as { role: string; content: string }[]).slice(0, -1).map((m) => m.content).join('\n');
    expect(earlier).not.toContain('[World state now');
    expect(e.storyLog()).toContain('scribe applied: {"op":"move","who":"lydia","to":"study"}');
    expect(e.storyLog()).toContain('scribe rejected');
  });
});

describe('state ledger', () => {
  const f2 = loadScenarios('scenarios').find((s) => s.id === 'f2-crestia')!;
  const fresh = () => {
    const def = worldDefOf(f2);
    return new WorldView(def, initialState(def));
  };

  it('records what the passage says where the rules would refuse it', () => {
    const rules = fresh();
    // Two rooms away: the rules refuse the move, the ledger follows the story.
    expect(applyPatch(rules, { op: 'move', who: 'gregor', to: 'nave' }).ok).toBe(false);
    const v = fresh();
    expect(applyLedger(v, { op: 'move', who: 'gregor', to: 'nave' }).ok).toBe(true);
    expect(v.locationOf('gregor')).toBe('nave');
    // Mira is in the shop; the passage has Aniel take the chocolates from her.
    expect(applyLedger(v, { op: 'take', who: 'aniel', item: 'chocolates' }).ok).toBe(true);
    expect(v.itemHolder('chocolates')).toBe('aniel');
    expect(applyLedger(v, { op: 'give', who: 'aniel', item: 'chocolates', to: 'nao' }).ok).toBe(true);
    expect(v.itemHolder('chocolates')).toBe('nao');
    // The locked cabinet opens without the keyring at hand; the codex inside can then be put elsewhere.
    expect(applyLedger(v, { op: 'open', who: 'nao', target: 'cabinet' }).ok).toBe(true);
    expect(v.state.itemFlags.cabinet).toMatchObject({ closed: false, locked: false });
    expect(applyLedger(v, { op: 'put', who: 'nao', item: 'codex' }).ok).toBe(true);
    expect(v.itemLocation('codex')).toBe('nave');
    // A door named by a far room with a single door: the study's door to the vestry.
    expect(applyLedger(v, { op: 'close', who: 'nao', target: 'study' }).ok).toBe(true);
    expect(applyLedger(v, { op: 'lock', who: 'aniel', target: 'vestry' }).ok).toBe(true);
    expect(v.door('nave', 'vestry')?.state).toBe('locked');
  });

  it('drops only references to things that do not exist', () => {
    const v = fresh();
    expect(applyLedger(v, { op: 'move', who: 'aniel', to: 'Atlantis' })).toMatchObject({ ok: false, failure: 'resolve' });
    expect(applyLedger(v, { op: 'take', who: 'nobody', item: 'bible' }).ok).toBe(false);
    expect(applyLedger(v, { op: 'take', who: 'aniel', item: 'cabinet' }).ok).toBe(false);
    expect(applyLedger(v, { op: 'put', who: 'aniel', item: 'bible', into: 'bible' }).ok).toBe(false);
    expect(v.locationOf('aniel')).toBe('nave');
    expect(v.itemHolder('bible')).toBe('aniel');
  });
});

describe('perceived state view', () => {
  it('shows what the player perceives and where the others are, not hidden things', () => {
    const f1 = loadScenarios('scenarios').find((s) => s.id === 'f1-wakefield')!;
    const def = worldDefOf(f1);
    const v = new WorldView(def, initialState(def));
    applyLedger(v, { op: 'move', who: 'lydia', to: 'archive' });
    const text = describePerceived(v);
    expect(text).toContain('Detective Hale is in Great Hall. With them: Edgar.');
    expect(text).toContain('Elsewhere, unseen by Detective Hale: Lydia — Archive.');
    // The cabinet's letters and the key in Edgar's pocket stay out of the block.
    expect(text).not.toMatch(/letters|Last Will|archive key/);
  });
});

describe('long-game memory', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });
  const passage = (n: number) => `Passage ${n}. ` + 'The rain kept falling on the old house. '.repeat(40);

  async function play(memory?: { from: number; window: number; summary?: 'dropped' | 'recap'; rolling?: number }) {
    let n = 0;
    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1).content as string;
      if (/You keep the record of a long interactive story/.test(last)) return { kind: 'json', content: '- Mira gave Hale a brass fish token.' };
      if (req.body.stream) return { kind: 'sse', chunks: [{ content: `<plan>p</plan>${passage(++n)}` }] };
      return { kind: 'json', content: 'probe answer' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const llm = new LLMClient(config.providers());
    const e = new BaselineEngine(s1, { llm, config, prompts, variant: 's' }, { card: 'gm', plan: true, memory });
    await e.start();
    for (let t = 1; t <= 6; t++) await e.step({ id: `t${t}`, player: `"Turn ${t}."` });
    await e.probe({ id: 'p', char: 'lydia', kind: 'transfer', question: 'What did Mira give me?', truth: 't', expected: ['token'] }, 't6');
    const gm = fake!.requests.filter((r) => r.body.stream).map((r) => r.body.messages as { role: string; content: string }[]);
    const probe = fake!.requests.filter((r) => !r.body.stream && !/You keep the record/.test(r.body.messages.at(-1).content)).at(-1)!.body.messages as { role: string; content: string }[];
    const chronicles = fake!.requests.filter((r) => /You keep the record/.test(r.body.messages.at(-1).content)).length;
    const mode = e.mode;
    await fake!.stop();
    fake = undefined;
    return { gm, probe, chronicles, mode };
  }

  it('leaves the turns before the branch byte-identical, then drops, records or recaps the older chat', async () => {
    const plain = await play();
    const win = await play({ from: 4, window: 900 });
    const sum = await play({ from: 4, window: 900, summary: 'dropped' });
    const recap = await play({ from: 4, window: 900, summary: 'recap' });
    expect([win.mode, sum.mode, recap.mode]).toEqual(['baseline-plan-win', 'baseline-plan-sum', 'baseline-plan-recap']);
    // Turns 1–3 replay the plain session from a shared cache.
    for (const v of [win, sum, recap]) expect(v.gm.slice(0, 3)).toEqual(plain.gm.slice(0, 3));
    const text = (msgs: { content: string }[]) => msgs.map((x) => x.content).join('\n');
    // Window: the first passages are gone from turn 4 on, no record.
    expect(text(win.gm[5]!)).not.toContain('Passage 1.');
    expect(text(win.gm[5]!)).toContain('Passage 5.');
    expect(win.chronicles).toBe(0);
    // Summary of the dropped part opens the chat.
    expect(text(sum.gm[5]!)).not.toContain('Passage 1.');
    expect(sum.gm[5]!.some((x) => x.role === 'system' && x.content.includes('brass fish token'))).toBe(true);
    expect(sum.chronicles).toBeGreaterThan(0);
    // Recap: the full chat stays; the record rides in the current request.
    expect(text(recap.gm[5]!)).toContain('Passage 1.');
    expect(recap.gm[5]!.at(-1)!.content).toMatch(/^\[Story so far[\s\S]*brass fish token[\s\S]*Turn 6/);
    // Probes read the chat the way the next turn would.
    expect(text(win.probe)).not.toContain('Passage 1.');
    expect(sum.probe.some((x) => x.content.includes('brass fish token'))).toBe(true);
    expect(text(plain.probe)).toContain('Passage 1.');
    // A rolling record folds the older chat in chunks: more chronicler calls for the same history.
    const rolling = await play({ from: 4, window: 900, summary: 'dropped', rolling: 500 });
    expect(rolling.chronicles).toBeGreaterThan(sum.chronicles);
  });

  it('with recall, lets the GM search the hidden chat word for word once the window drops it', async () => {
    let n = 0;
    const next = () => `<plan>p</plan>${n === 0 ? 'Mira gives Hale a brass fish token. ' : ''}${passage(++n)}`;
    fake = new FakeLLM((req) => {
      const msgs = req.body.messages as { role: string; content: string }[];
      if (req.body.stream) return { kind: 'sse', chunks: [{ content: next() }] };
      if (req.body.tools && msgs.at(-1)!.role !== 'tool') return { kind: 'json', content: '', toolCalls: [{ id: 'r1', name: 'recall', arguments: '{"query":"what token did Mira give"}' }] };
      return { kind: 'json', content: next() };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const e = new BaselineEngine(s1, { llm: new LLMClient(config.providers()), config, prompts, variant: 's' }, { card: 'gm', plan: true, name: 'baseline-plan-recall', memory: { from: 4, window: 900, recall: true } });
    await e.start();
    for (let t = 1; t <= 6; t++) await e.step({ id: `t${t}`, player: `"Turn ${t}."` });
    // Before the branch nothing changes: plain streamed calls without tools.
    expect(fake!.requests.slice(0, 3).every((r) => r.body.stream && !r.body.tools)).toBe(true);
    const withTools = fake!.requests.filter((r) => r.body.tools);
    expect(withTools.length).toBeGreaterThan(0);
    const first = withTools[0]!.body.messages as { role: string; content: string }[];
    expect(first.map((x) => x.content).join('\n')).not.toContain('brass fish token');
    expect(first.at(-1)!.content).toMatch(/turns are hidden[\s\S]*recall/);
    // The tool answers with the hidden passage, verbatim, and the turn it came from.
    const answered = withTools.find((r) => r.body.messages.at(-1).role === 'tool')!.body.messages.at(-1).content as string;
    expect(answered).toMatch(/^\[turn 1\]\nDetective Hale's turn: "Turn 1\."\nMira gives Hale a brass fish token\./);
    expect(e.storyLog()).toMatch(/recall "what token did Mira give" → t1/);
  });
});

describe('reply size decision', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('asks for the size first and tells the GM, only in this request', async () => {
    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1).content as string;
      if (/decide how long the game master's next reply/.test(last)) return { kind: 'json', content: JSON.stringify({ size: /Who are you/.test(last) ? 'short' : 'long', why: 'test' }) };
      if (req.body.stream) return { kind: 'sse', chunks: [{ content: 'Lydia answered.' }] };
      return { kind: 'json', content: 'probe' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const { OWNER_SIZES } = await import('../src/engine/baseline.ts');
    const e = new BaselineEngine(s1, { llm: new LLMClient(config.providers()), config, prompts, variant: 's' }, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, name: 'gm-sized' });
    await e.start();
    await e.step({ id: 'a', player: '"Who are you?"' });
    await e.step({ id: 'b', player: 'Hale walked through the whole house, room by room.' });
    const gm = fake!.requests.filter((r) => r.body.stream).map((r) => r.body.messages as { role: string; content: string }[]);
    expect(gm[0]!.at(-1)!.content).toMatch(/"Who are you\?"\n\n\[Length of this reply: short — two to four sentences, under 80 words: answer and stop\.\]$/);
    expect(gm[1]!.at(-1)!.content).toMatch(/\[Length of this reply: long — up to 400 words, taking the room this moment needs\.\]$/);
    // The size note of turn a is not kept in the history.
    expect(gm[1]!.slice(0, -1).map((x) => x.content).join('\n')).not.toContain('[Length of this reply');
    expect(e.storyLog()).toContain('[a] size: short');
  });
});

describe('agent GM', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('consults a character in isolation, returns the answer to the GM and keeps the character memory', async () => {
    let gmCalls = 0;
    fake = new FakeLLM((req) => {
      const msgs = req.body.messages as { role: string; content: string }[];
      const last = msgs.at(-1)!.content;
      if (/decide how long the game master's next reply/.test(last)) return { kind: 'json', content: '{"size":"medium"}' };
      if (/You are Lydia, a character in an interactive story/.test(last)) return { kind: 'json', content: JSON.stringify({ thought: 'He must not see my letters.', says: 'I am only a guest here.', does: 'She folds her hands.' }) };
      if (req.body.tools) {
        gmCalls++;
        // First round of each turn: ask Lydia; then write the passage from her answer.
        if (msgs.at(-1)!.role !== 'tool') return { kind: 'json', content: '', toolCalls: [{ id: `c${gmCalls}`, name: 'ask_character', arguments: JSON.stringify({ character: 'lydia', situation: `The detective asks who she is (turn ${gmCalls}).` }) }] };
        return { kind: 'json', content: 'Lydia said she was only a guest.' };
      }
      return { kind: 'json', content: 'x' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const { OWNER_SIZES } = await import('../src/engine/baseline.ts');
    const e = new BaselineEngine(s1, { llm: new LLMClient(config.providers()), config, prompts, variant: 's' }, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, writePlan: false, agent: { maxRounds: 3 }, name: 'gm-agent' });
    await e.start();
    const o1 = await e.step({ id: 'a', player: '"And who might you be?"' });
    expect(o1.visible).toBe('Lydia said she was only a guest.');
    const charReqs = fake!.requests.filter((r) => /You are Lydia, a character/.test(r.body.messages.at(-1).content)).map((r) => r.body.messages.at(-1).content as string);
    // Lydia sees her own secret and common knowledge, not Edgar's or the director's.
    expect(charReqs[0]).toContain('wrote her uncle several letters');
    expect(charReqs[0]).toContain('found dead in his study');
    expect(charReqs[0]).not.toContain('waistcoat pocket');
    expect(charReqs[0]).not.toContain('new will');
    // The GM's second round sees her answer as a tool result.
    const gmReqs = fake!.requests.filter((r) => r.body.tools);
    expect(gmReqs[1]!.body.messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1' });
    expect(gmReqs[1]!.body.messages.at(-1).content).toContain('I am only a guest here.');
    expect(gmReqs[0]!.body.messages[0].content).toContain('ask_character');
    // Next turn she remembers what she said.
    await e.step({ id: 'b', player: '"Why are you here?"' });
    const second = fake!.requests.filter((r) => /You are Lydia, a character/.test(r.body.messages.at(-1).content)).at(-1)!.body.messages.at(-1).content as string;
    expect(second).toContain('I said: I am only a guest here.');
    expect(e.storyLog()).toContain('ask_character lydia');
    expect(gmReqs[0]!.body.tool_choice).toBe('auto');
  });

  it('with force, starts every turn with ask_character and lets the GM write freely afterwards', async () => {
    fake = new FakeLLM((req) => {
      const msgs = req.body.messages as { role: string; content: string }[];
      if (/decide how long the game master's next reply/.test(msgs.at(-1)!.content)) return { kind: 'json', content: '{"size":"short"}' };
      if (/You are Lydia, a character/.test(msgs.at(-1)!.content)) return { kind: 'json', content: '{"says":"No."}' };
      if (req.body.tools && msgs.at(-1)!.role !== 'tool') return { kind: 'json', content: '', toolCalls: [{ id: 'f1', name: 'ask_character', arguments: '{"character":"lydia","situation":"Asked."}' }] };
      return { kind: 'json', content: 'She said no.' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const { OWNER_SIZES } = await import('../src/engine/baseline.ts');
    const e = new BaselineEngine(s1, { llm: new LLMClient(config.providers()), config, prompts, variant: 's' }, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, writePlan: false, agent: { maxRounds: 3, force: true }, name: 'gm-agent-force' });
    await e.start();
    expect((await e.step({ id: 'a', player: '"Well?"' })).visible).toBe('She said no.');
    const gmReqs = fake!.requests.filter((r) => r.body.tools);
    expect(gmReqs.map((r) => r.body.tool_choice)).toEqual([{ type: 'function', function: { name: 'ask_character' } }, 'auto']);
  });
});
