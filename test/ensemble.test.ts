import { afterEach, describe, expect, it } from 'vitest';
import { Config } from '../src/config/config.ts';
import { parseInput } from '../src/core/parse.ts';
import { EnsembleEngine } from '../src/engine/ensemble.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { loadScenarios } from '../src/bench/scenario.ts';
import { FakeLLM, type FakeRequest } from './helpers/fake-llm.ts';

const prompts = PromptLibrary.load('prompts');
const scenarios = loadScenarios('scenarios');
const s1 = scenarios.find((s) => s.id === 's1-archive-key')!;

describe('parser: literary style', () => {
  it("treats 'single-quoted' text as thought and keeps apostrophes inside words", () => {
    const segs = parseInput(`He clenched his teeth. 'I don't like this...' Hale's coat dripped. "Who are you?"`, { singleQuoteThoughts: true });
    expect(segs).toEqual([
      { kind: 'action', text: 'He clenched his teeth.' },
      { kind: 'thought', text: "I don't like this..." },
      { kind: 'action', text: "Hale's coat dripped." },
      { kind: 'speech', text: 'Who are you?' },
    ]);
  });
  it('leaves the old behaviour by default (prototype replays)', () => {
    expect(parseInput(`'Odd,' he thought.`)).toEqual([{ kind: 'action', text: `'Odd,' he thought.` }]);
  });
});

describe('ensemble engine', () => {
  let fake: FakeLLM | undefined;
  afterEach(async () => {
    await fake?.stop();
    fake = undefined;
  });

  const isMind = (r: FakeRequest) => /You are the mind of/.test(r.body.messages[0].content);
  const isWriter = (r: FakeRequest) => /You are the narrator of an interactive roleplay story/.test(r.body.messages[0].content);

  async function engine() {
    fake = new FakeLLM((req, n) => {
      if (isMind(req)) {
        const who = /You are the mind of (\w+)/.exec(req.body.messages[0].content)![1];
        const out = who === 'Lydia' ? { thought: 'He is watching me.', say: `Line ${n} from Lydia.`, to: 'detective', manner: 'arms folded', do: null, pass: false } : { thought: 'Say nothing.', pass: true };
        return { kind: 'json', content: JSON.stringify(out) };
      }
      if (isWriter(req)) return { kind: 'sse', chunks: [{ content: `Passage ${n}.` }], usage: { prompt_tokens: 100, completion_tokens: 20 } };
      return { kind: 'json', content: JSON.stringify({ events: [{ kind: 'action', text: 'Detective Hale does something.' }] }) };
    });
    const url = await fake.start();
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } }, roles: { writer: { stream: true } } } });
    const llm = new LLMClient(config.providers());
    llm.backoffScale = 0.001;
    return new EnsembleEngine(s1, { llm, config, prompts, variant: 'test-ens-1' });
  }

  it('keeps the player’s thoughts from NPCs and the NPCs’ secrets from the writer', async () => {
    const e = await engine();
    await e.start();
    for (const st of s1.steps.slice(0, 2)) await e.step(st);
    await e.step({ id: 'x', player: `Hale looked at Lydia. 'She is hiding the letters,' he thought. "Where were you last night?"` });
    const minds = fake!.requests.filter(isMind).map((r) => JSON.stringify(r.body.messages));
    const writers = fake!.requests.filter(isWriter).map((r) => JSON.stringify(r.body.messages));
    expect(minds.length).toBeGreaterThan(0);
    // The thought is private: no mind sees it; the spoken question reaches Lydia.
    expect(minds.some((m) => m.includes('hiding the letters'))).toBe(false);
    expect(minds.some((m) => m.includes('Where were you last night?'))).toBe(true);
    // Secrets of the world never reach the writer.
    for (const k of s1.world.knowledge.filter((k) => k.scope !== 'all')) {
      expect(writers.some((w) => w.includes(k.text.slice(0, 40)))).toBe(false);
    }
    expect(writers.some((w) => w.includes('waistcoat'))).toBe(false);
    // The writer gets Lydia's line and manner as a beat, and Edgar (behind a door) is not on stage.
    const last = fake!.requests.filter(isWriter).at(-1)!.body.messages.at(-1).content as string;
    expect(last).toMatch(/\[Beats\][\s\S]*Lydia to Detective Hale: "Line \d+ from Lydia\." \[manner: arms folded\]/);
    // Writer history is the visible chat: the opening is an assistant message.
    const msgs = fake!.requests.filter(isWriter).at(-1)!.body.messages as { role: string; content: string }[];
    expect(msgs[1]).toEqual({ role: 'assistant', content: s1.world.start.intro });
    // A mind's ids glossary holds only what it can know: Lydia is never told the will exists.
    const lydia = fake!.requests.filter((r) => isMind(r) && /mind of Lydia/.test(r.body.messages[0].content)).map((r) => JSON.stringify(r.body.messages));
    expect(lydia.some((m) => /Last Will/.test(m))).toBe(false);
  });

  it('probes run on a fork and do not change memories', async () => {
    const e = await engine();
    await e.start();
    await e.step(s1.steps[0]!);
    const probe = s1.steps.at(-1)!.probes![0]!;
    const p = await e.probe(probe, 'x');
    expect(p.answer).toContain('[speech]');
    const before = fake!.requests.length;
    await e.step({ id: 'y', player: '"Lydia?"' });
    const mindAfter = fake!.requests.slice(before).filter(isMind).map((r) => JSON.stringify(r.body.messages)).join('\n');
    expect(mindAfter).not.toContain(probe.question);
  });
});
