import { afterEach, describe, expect, it } from 'vitest';
import { toProtoScenario } from '../proto/adapter.ts';
import { baselineSystemPrompt, directorNote } from '../proto/engines/baseline.ts';
import { WorldView, initialState } from '../proto/world.ts';
import { Config } from '../src/config/config.ts';
import { assemblePrompt } from '../src/cards/assemble.ts';
import { BaselineEngine, directorNoteData, worldToGmCard, worldToLoreCard } from '../src/engine/baseline.ts';
import { renderTranscript } from '../src/engine/types.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { loadScenarios, playerOf } from '../src/bench/scenario.ts';
import { FakeLLM } from './helpers/fake-llm.ts';

const prompts = PromptLibrary.load('prompts');
const scenarios = loadScenarios('scenarios');
const protoIds = ['s1-archive-key', 's2-eavesdrop', 's3-false-belief', 's4-item-transfer', 's5-long-night'];

describe('baseline prompt is byte-identical to the prototype (recorded runs replay)', () => {
  for (const id of protoIds) {
    it(id, () => {
      const s = scenarios.find((x) => x.id === id)!;
      const proto = toProtoScenario(s);
      const card = worldToGmCard(s, prompts);
      const main = prompts.render('baseline.main', { player: playerOf(s).name }).text;
      const p = assemblePrompt({ card, userName: playerOf(s).name, mainPrompt: main, history: [{ role: 'assistant', content: card.firstMessage }] });
      expect(p.messages[0]).toEqual({ role: 'system', content: baselineSystemPrompt(proto) });
      expect(p.messages[1]).toEqual({ role: 'assistant', content: proto.world.start.intro });
      const view = new WorldView(proto.world, initialState(proto.world));
      for (const [i, st] of s.steps.entries()) {
        if (!st.script?.length) continue;
        const ours = prompts.render('baseline.director-note', directorNoteData(s, st.script)).text;
        expect(ours).toBe(directorNote(view, proto.steps[i]!.script!));
      }
    });
  }
});

describe('lore card', () => {
  it('moves characters and secrets into keyword entries', () => {
    const s = scenarios.find((x) => x.id === 's1-archive-key')!;
    const card = worldToLoreCard(s, prompts);
    expect(card.description).toContain('# Cast');
    // Item positions stay in the description; the secret itself (the will's content) moves to the lorebook.
    expect(card.description).not.toContain('disinherits');
    const ids = card.lorebook!.entries.map((e) => e.id);
    expect(ids).toEqual(expect.arrayContaining(['char:edgar', 'char:lydia', 'k:k_will', 'k:k_death']));
    expect(card.lorebook!.entries.find((e) => e.id === 'k:k_death')!.constant).toBe(true);
    expect(card.lorebook!.entries.find((e) => e.id === 'char:edgar')!.keys).toContain('Edgar');
  });
});

describe('baseline engine', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  async function engineFor(id: string, fail?: (n: number) => boolean) {
    fake = new FakeLLM((req, n) => {
      if (fail?.(n)) return { kind: 'http-error', status: 400, body: 'bad request' };
      const last = req.body.messages.at(-1).content as string;
      // Narration is streamed; probes are plain calls.
      if (!req.body.stream) return { kind: 'json', content: `Reply ${n} to: ${last.slice(0, 60)}`, usage: { prompt_tokens: 100, completion_tokens: 20 } };
      return { kind: 'sse', chunks: [{ content: `Reply ${n} to: ` }, { content: last.slice(0, 40) }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const llm = new LLMClient(config.providers());
    llm.backoffScale = 0.001;
    const s = scenarios.find((x) => x.id === id)!;
    const deltas: string[] = [];
    const engine = new BaselineEngine(s, { llm, config, prompts, variant: 'test-baseline-1', onDelta: (d) => d.content && deltas.push(d.content) });
    return { engine, s, deltas };
  }

  it('plays a scenario: transcript, story log, probes on a fork', async () => {
    const { engine, s, deltas } = await engineFor('s1-archive-key');
    const start = await engine.start();
    expect(start.calls).toBe(0);
    for (const st of s.steps) {
      const out = await engine.step(st);
      expect(out.calls).toBe(1);
      expect(out.ttftMs).toBeGreaterThanOrEqual(0);
      expect(out.usage.promptTokens).toBe(100);
    }
    const before = renderTranscript(engine.transcript());
    const probe = s.steps.at(-1)!.probes![0]!;
    const p = await engine.probe(probe, s.steps.at(-1)!.id);
    expect(p.answer).toContain('takes Lydia aside');
    expect(renderTranscript(engine.transcript())).toBe(before);
    const t = engine.transcript();
    expect(t.filter((e) => e.kind === 'player')).toHaveLength(2);
    expect(t[0]).toEqual({ stepId: 'start', kind: 'narration', text: s.world.start.intro });
    const log = engine.storyLog();
    expect(log).toContain('[edgar-hides-key] [Director note');
    expect(log).toContain('[ask-lydia] Detective Hale: *I turn to Lydia');
    expect(deltas.length).toBeGreaterThan(0);
    // The streamed call sent stream:true, probes did not
    expect(fake!.requests.slice(0, -1).every((r) => r.body.stream === true)).toBe(true);
    expect(fake!.requests.at(-1)!.body.stream).toBe(false);
    // The last prompt is the probe fork
    expect(engine.lastPrompt()!.at(-1)!.content).toContain('aside for a private word');
  });

  it('a failed turn leaves the chat unchanged', async () => {
    const { engine, s } = await engineFor('s4-item-transfer', (n) => n === 2);
    await engine.start();
    await engine.step(s.steps[0]!);
    const before = engine.transcript().length;
    await expect(engine.step(s.steps[1]!)).rejects.toThrow();
    expect(engine.transcript().length).toBe(before);
    await engine.step(s.steps[1]!);
    expect(engine.transcript().length).toBeGreaterThan(before);
  });
});
