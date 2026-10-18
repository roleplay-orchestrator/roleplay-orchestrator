import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../src/config/config.ts';
import { BaselineEngine } from '../src/engine/baseline.ts';
import { CanonLedger, canonFootnote, canonNote, mentions, parseOverrides, type CanonRow } from '../src/engine/canon.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { loadScenarios } from '../src/bench/scenario.ts';
import { FakeLLM } from './helpers/fake-llm.ts';

const prompts = PromptLibrary.load('prompts');
const f2 = loadScenarios('scenarios').find((s) => s.id.startsWith('f2'))!;

const row = (o: Partial<CanonRow>): CanonRow => ({ term: 'train', status: 'absent', fact: 'Nobody here has met such a thing.', keepOut: ['rails', 'engine'], heard: [], source: 'auto', confidence: 'high', at: 't1', ...o });

describe('first-contact canon (M2)', () => {
  it('takes ((canon: …)) out of the turn and keeps it as the player’s own point', () => {
    const o = parseOverrides('"Is there a station?" ((canon: trains exist only in the capital)) He waits.');
    expect(o.overrides).toEqual(['trains exist only in the capital']);
    expect(o.text).toBe('"Is there a station?" He waits.');
    expect(parseOverrides('No override here.')).toEqual({ text: 'No override here.', overrides: [], drops: [] });
    expect(parseOverrides('"Fine." ((canon-drop: kettle)) ((Canon - drop: 24/7))')).toEqual({ text: '"Fine."', overrides: [], drops: ['kettle', '24/7'] });
  });

  it('knows when a text names a thing: endings yes, other words no, any script', () => {
    expect(mentions('Trains run at dawn', 'train')).toBe(true);
    expect(mentions('training day', 'train')).toBe(false);
    expect(mentions('people here', 'pe')).toBe(false);
    expect(mentions('the PE teacher', 'pe')).toBe(true);
    expect(mentions('image boards were popular', 'image board')).toBe(true);
    expect(mentions('сели на поезда', 'поезд')).toBe(true);
    expect(mentions('опоздал на поезд', 'поезд')).toBe(true);
    expect(mentions('기차를 탔다', '기차')).toBe(true);
    expect(mentions('電車に乗った', '電車')).toBe(true);
  });

  it('settles each thing once, collects what was heard, and notes only things in play, never the keep-out words', () => {
    const l = new CanonLedger();
    l.set(row({ heard: ['I fell asleep on the last train.'], reading: 'a long line of wagons' }));
    l.set(row({ term: 'phone', status: 'exists', fact: 'Ordinary here.' }));
    expect(l.fresh([{ term: 'Train', said: true }, { term: 'charger', said: true }, { term: 'charger', said: true }]).map((t) => t.term)).toEqual(['charger']);
    l.hear('"Where I come from, the train is faster than a horse." He sighs.');
    expect(l.find('train')!.heard).toHaveLength(2);
    // Things that exist need no note; things not named this turn or in the last passage are not in play.
    expect(l.inPlay(['He asks about the train again.', 'She nods.']).map((r) => r.term)).toEqual(['train']);
    expect(l.inPlay(['He asks about the phone.'])).toEqual([]);
    const note = canonNote(l.inPlay(['the train']), 'Nao');
    expect(note).toContain('Nao has said aloud only: "I fell asleep on the last train."');
    expect(note).toContain('a long line of wagons');
    expect(note).not.toMatch(/rails|engine/);
    expect(canonFootnote([row({ confidence: 'high' })])).toBe('');
    expect(canonFootnote([row({ confidence: 'low' })])).toMatch(/^\(\(Canon settled for this story: train — .*\(\(canon: …\)\); to forget it, \(\(canon-drop: …\)\)\.\)\)$/);
  });
});

describe('canon in the engine', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  it('decides a thing named aloud once, notes it to the GM while in play, ignores thoughts, and obeys the player’s override', async () => {
    let decisions = 0;
    fake = new FakeLLM((req) => {
      const last = req.body.messages.at(-1).content as string;
      if (/You prepare one turn of an interactive roleplay/.test(last)) {
        const things = /last train/.test(last) ? [{ term: 'train', said: true }] : /dead phone/.test(last) ? [{ term: 'phone', said: false, shown: 'a flat black slab of dark glass' }] : [];
        return { kind: 'json', content: JSON.stringify({ size: 'medium', why: 't', spoke: true, private: ["'Please let this be a film set.'"], unseen: [], things }) };
      }
      if (/You keep the canon of one interactive roleplay story/.test(last)) {
        decisions++;
        const term = /^- "train"/m.test(last) ? 'train' : 'phone';
        return { kind: 'json', content: JSON.stringify({ things: [{ term, status: 'absent', fact: `Nobody here has met a ${term}.`, reading: term === 'train' ? 'the train of a gown' : 'a small dark mirror', keep_out: ['rails', 'battery'], confidence: term === 'phone' ? 'low' : 'high' }] }) };
      }
      if (/Does anyone in this story perceive/.test(last)) return { kind: 'json', content: '{"listeners":[]}' };
      if (req.body.stream) return { kind: 'sse', chunks: [{ content: 'Aniel tilted her head.' }] };
      return { kind: 'json', content: 'x' };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const { OWNER_SIZES } = await import('../src/engine/baseline.ts');
    const e = new BaselineEngine(f2, { llm: new LLMClient(config.providers()), config, prompts, variant: 'c' }, { card: 'gm', plan: true, main: 'baseline.main-gm', style: ['plain'], sizer: OWNER_SIZES, heard: 'remove', canon: { footnote: 'show' }, name: 'gm-v2-hc' });
    await e.start();
    await e.step({ id: 't1', player: `"I fell asleep on the last train." 'Please let this be a film set.'` });
    const t2 = await e.step({ id: 't2', player: 'He pulls out his dead phone and shows it. "Is there a train back?"' });
    const out = await e.step({ id: 't3', player: '"Thank you." ((canon: there is a single train line in the capital))' });
    expect(decisions).toBe(2);
    const gm = fake!.requests.filter((r) => r.body.stream).map((r) => r.body.messages as { role: string; content: string }[]);
    // t1: the train is settled and noted after the input; the thought is cut and is never in the note.
    expect(gm[0]!.at(-1)!.content).toContain('[What people here have to go on — for you, not for the reader]');
    expect(gm[0]!.at(-1)!.content).toContain('"train": Nobody here has met a train. Nao has said aloud only: "I fell asleep on the last train."');
    expect(gm[0]!.at(-1)!.content).not.toMatch(/film set|rails|battery/);
    // t2: the shown phone is settled; both things are in play; the note is not kept in the history.
    expect(gm[1]!.at(-1)!.content).toContain('"phone": Nobody here has met a phone. Nao only showed it: a flat black slab of dark glass.');
    expect(gm[1]!.slice(0, -1).map((x) => x.content).join('\n')).not.toContain('What people here have to go on');
    // t3: the override is out of what the GM reads as the turn, and goes into its own block.
    expect(gm[2]!.at(-1)!.content).not.toContain('((canon:');
    expect(gm[2]!.at(-1)!.content).toContain('[Settled by the player for this story — keep to it]\n- there is a single train line in the capital');
    // The owner's footnote for an unsure decision is shown with that reply only, and never kept for the GM.
    expect(t2.visible).toMatch(/^Aniel tilted her head\.\n\n\(\(Canon settled for this story: phone — Nobody here has met a phone\./);
    expect(out.visible).toBe('Aniel tilted her head.');
    expect(gm[2]!.map((x) => x.content).join('\n')).not.toContain('Canon settled');
    expect(e.storyLog()).toContain('[t1] canon: train → absent (high)');
    expect(e.storyLog()).toContain('[t2] canon footnote: ((Canon settled for this story: phone');
  });
});
