import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, processTurn, type Deps, type Msg, type StoryMaterial } from '../plugin/src/pipeline.ts';
import { STORY_RULES, applyTick, emptyStory, mergeWritten, shouldWrite, storyNote, type StoryMemory } from '../plugin/src/story.ts';
import { PromptLibrary } from '../src/prompts/library.ts';

const prompts = PromptLibrary.load('prompts');

const written = { threads: [{ title: 'The debt collector', pressure: 'Moss wants the money Nao owes by the new moon.', signs: ['a missed call', 'a note under the door', 'Moss at the café'], question: 'Will Nao pay, run, or fight?' }] };

describe('story threads', () => {
  it('a write keeps a thread that is written again (same title), quiets the rest, at most three live', () => {
    let s = mergeWritten(emptyStory(), written, 7);
    expect(s.threads).toMatchObject([{ id: 't1', status: 'live', next: 0, at: 7 }]);
    s = applyTick(s, { pace: 'rising', threads: [{ id: 't1', status: 'advanced' }] }, 'k1');
    expect(s.threads[0]!.next).toBe(1);
    s = mergeWritten(s, { threads: [{ ...written.threads[0]!, question: 'Will Nao pay?' }, { title: 'A', pressure: 'a' }, { title: 'B', pressure: 'b' }, { title: 'C', pressure: 'c' }] }, 20);
    expect(s.threads.filter((t) => t.status === 'live').map((t) => t.id)).toEqual(['t1', 't2', 't3']);
    expect(s.threads[0]).toMatchObject({ next: 1, question: 'Will Nao pay?' });
    s = mergeWritten(s, { threads: [{ title: 'D', pressure: 'd' }] }, 31);
    expect(s.threads.map((t) => `${t.id}:${t.status}`)).toEqual(['t4:live', 't1:quiet', 't2:quiet', 't3:quiet']);
  });

  it('a tick is applied once per turn; untouched threads go quiet; the slack streak counts', () => {
    let s = mergeWritten(emptyStory(), written, 1);
    s = applyTick(s, { pace: 'slack', threads: [] }, 'k1');
    s = applyTick(s, { pace: 'slack', threads: [] }, 'k1');
    expect(s).toMatchObject({ slack: 1 });
    expect(s.threads[0]!.untouched).toBe(1);
    for (let i = 2; i <= STORY_RULES.quietAfter; i++) s = applyTick(s, { pace: 'slack', threads: [] }, `k${i}`);
    expect(s.threads[0]!.status).toBe('quiet');
    expect(s.slack).toBe(STORY_RULES.quietAfter);
    s = applyTick({ ...s, threads: [{ ...s.threads[0]!, status: 'live' }] }, { pace: 'peak', threads: [{ id: 't1', status: 'resolved' }] }, 'kz');
    expect(s).toMatchObject({ slack: 0, pace: 'peak' });
    expect(s.threads[0]!.status).toBe('resolved');
  });

  it('writes on their own only when nothing is live, the story has material, the scene stalls, and not too often', () => {
    const slack = { ...emptyStory(), slack: STORY_RULES.slackTurns };
    expect(shouldWrite(slack, 'auto', STORY_RULES.minTurns, 0)).toBe(true);
    expect(shouldWrite(slack, 'manual', 50, 0)).toBe(false);
    expect(shouldWrite(slack, 'auto', STORY_RULES.minTurns - 1, 0)).toBe(false);
    expect(shouldWrite({ ...slack, written: 10 }, 'auto', 15, 0)).toBe(false);
    expect(shouldWrite({ ...slack, written: 10 }, 'auto', 20, 0)).toBe(true);
    expect(shouldWrite(mergeWritten(slack, written, 1), 'auto', 30, 0)).toBe(false);
    expect(shouldWrite({ ...emptyStory(), wanted: true }, 'manual', 1, 0)).toBe(true);
    expect(shouldWrite({ ...emptyStory(), wanted: true }, 'off', 1, 0)).toBe(false);
    expect(shouldWrite({ ...slack, writing: 1000 }, 'auto', 30, 2000)).toBe(false);
    expect(shouldWrite({ ...slack, writing: 1000 }, 'auto', 30, 1000 + 6 * 60_000)).toBe(true);
  });

  it('tells the GM the live threads as pressures, with the next sign, and what the pace allows', () => {
    const s: StoryMemory = { ...mergeWritten(emptyStory(), written, 1), pace: 'slack', slack: 3 };
    const note = storyNote(s);
    expect(note).toContain('Possible, never scheduled');
    expect(note).toContain('- «The debt collector»: Moss wants the money Nao owes by the new moon. It may show next as: a missed call. Open question: Will Nao pay, run, or fight?');
    expect(note).toContain('let one thread press a little');
    expect(storyNote({ ...s, pace: 'peak' })).toContain('add no new complication');
    expect(storyNote(emptyStory())).toBe('');
    expect(storyNote({ ...emptyStory(), pace: 'slack' })).toBe('');
  });
});

describe('story threads in a plugin turn', () => {
  const msgs = (input: string): Msg[] => [
    { role: 'system', content: 'Nao lives alone in Tokyo.' },
    { role: 'assistant', content: 'The room was quiet.' },
    { role: 'user', content: input },
  ];
  function setup(pace: string) {
    const data = new Map<string, unknown>();
    const store = { get: async (k: string) => structuredClone(data.get(k)), set: async (k: string, v: unknown) => void data.set(k, structuredClone(v)) };
    const ticks: string[] = [];
    const ask: Deps['ask'] = async (prompt, kind) => {
      if (kind === 'listeners') return '{"listeners":[]}';
      if (kind === 'story') {
        ticks.push(prompt);
        return JSON.stringify({ pace, threads: [] });
      }
      return JSON.stringify({ size: 'medium', why: 'x', spoke: true, private: ['I am so bored.'].filter((p) => prompt.includes(p)), unseen: [] });
    };
    const writes: { key: string; material: StoryMaterial; turnNo: number }[] = [];
    return { data, store, ticks, ask, writes, writeStory: (key: string, material: StoryMaterial, turnNo: number) => void writes.push({ key, material, turnNo }) };
  }

  it('auto: after slack turns it asks for threads from the story as the GM sees it, once; a swipe ticks nothing again', async () => {
    const t = setup('slack');
    const set = { ...DEFAULT_SETTINGS, canon: false, story: 'auto' as const };
    for (let n = 1; n <= 7; n++) {
      const input = `"Turn ${n}." I am so bored.`;
      await processTurn(msgs(input), { chatKey: 'c/1', playerText: input, turnNo: n }, { ask: t.ask, store: t.store, prompts, writeStory: t.writeStory }, set);
    }
    expect(t.writes).toHaveLength(1);
    expect(t.writes[0]!.turnNo).toBe(STORY_RULES.minTurns);
    // The player's unspoken thought is not in what the threads are written from.
    expect(t.writes[0]!.material.story).toContain('Player: "Turn 6."');
    expect(t.writes[0]!.material.story).not.toContain('bored');
    expect(t.ticks.at(-1)).not.toContain('bored');
    const n = t.ticks.length;
    await processTurn(msgs('"Turn 7." I am so bored.'), { chatKey: 'c/1', playerText: '"Turn 7." I am so bored.', turnNo: 7 }, { ask: t.ask, store: t.store, prompts, writeStory: t.writeStory }, set);
    expect(t.ticks).toHaveLength(n);
  });

  it('live threads reach the GM in the notes; with threads off nothing changes', async () => {
    const t = setup('rising');
    t.data.set('ro.story.c/1', mergeWritten(emptyStory(), written, 1));
    const r = await processTurn(msgs('"Hi."'), { chatKey: 'c/1', playerText: '"Hi."', turnNo: 9 }, { ask: t.ask, store: t.store, prompts }, { ...DEFAULT_SETTINGS, canon: false, story: 'manual' });
    expect(r.messages[2]!.content).toContain('«The debt collector»');
    expect(r.report.story).toBe('pace rising · 1 live');
    const off = await processTurn(msgs('"Hi."'), { chatKey: 'c/1', playerText: '"Hi."', turnNo: 9 }, { ask: t.ask, store: t.store, prompts }, { ...DEFAULT_SETTINGS, canon: false });
    expect(off.messages[2]!.content).not.toContain('debt collector');
    expect(off.report.story).toBeUndefined();
  });
});
