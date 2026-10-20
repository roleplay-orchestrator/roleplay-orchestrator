import { describe, expect, it } from 'vitest';
import { partsOf, setupText, sourceFromRisu, writePrimer } from '../plugin/src/world.ts';
import { PromptLibrary } from '../src/prompts/library.ts';

const prompts = PromptLibrary.load('prompts');

const risuChar = {
  chaId: 'c1',
  name: 'Aniel',
  desc: '{{char}} is the Saintess of Crestia. {{user}} is a traveller.',
  firstMessage: 'Aniel looked up from her prayer.',
  globalLore: [
    { key: 'crestia', comment: 'Crestia', content: 'Crestia is a holy kingdom ruled by the Pope.' },
    { key: 'secret', comment: 'Aniel secret', content: 'SECRET: Aniel is the lost princess of the demon king.' },
    { key: 'empty', content: '   ' },
  ],
};

describe('the world as a local knows it', () => {
  it('reads a RisuAI character and its lorebook into one setup, macros resolved', () => {
    const src = sourceFromRisu(risuChar);
    expect(src.lore.map((e) => e.title)).toEqual(['Crestia', 'Aniel secret']);
    const text = setupText(src);
    expect(text).toContain('Aniel is the Saintess of Crestia. the player is a traveller.');
    expect(text).toContain('[Crestia]\nCrestia is a holy kingdom');
    expect(text).toContain('Opening of the story:\nAniel looked up');
    // The lorebook RisuAI holds now (chat and modules too) replaces the character's own when given.
    expect(sourceFromRisu(risuChar, [{ comment: 'Module', content: 'From a module.' }]).lore).toEqual([{ title: 'Module', content: 'From a module.' }]);
  });

  it('cuts a setup into parts between paragraphs, a long paragraph into pieces', () => {
    const parts = partsOf(['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(100)].join('\n\n'), 64);
    expect(parts.every((p) => p.length <= 64)).toBe(true);
    expect(parts.join('').replace(/\n/g, '')).toBe('a'.repeat(30) + 'b'.repeat(30) + 'c'.repeat(100));
  });

  it('quick: one call over the setup; careful: facts part by part, then the guide from the facts only', async () => {
    const seen: { role: string; prompt: string }[] = [];
    const ask = async (prompt: string, role: string) => {
      seen.push({ role, prompt });
      if (role === 'world:facts') return prompt.includes('holy kingdom') ? '- Crestia is a holy kingdom ruled by the Pope.\n- The Pope lives in the capital.' : 'NONE';
      return 'Crestia\nA holy kingdom.';
    };
    const src = sourceFromRisu(risuChar);
    const quick = await writePrimer(src, ask, prompts, { mode: 'quick', who: 'a baker of the capital', language: 'Russian' });
    expect(quick).toMatchObject({ mode: 'quick', calls: 1, text: 'Crestia\nA holy kingdom.' });
    expect(seen[0]!.prompt).toContain('A human player is about to play a baker of the capital');
    expect(seen[0]!.prompt).toContain('Write in Russian');
    expect(seen[0]!.prompt).toContain('SECRET: Aniel is the lost princess');
    seen.length = 0;
    const progress: number[] = [];
    const careful = await writePrimer(src, ask, prompts, { mode: 'careful', partChars: 60, parallel: 2, progress: (d) => progress.push(d) });
    const facts = seen.filter((x) => x.role === 'world:facts');
    expect(facts.length).toBeGreaterThan(1);
    expect(careful.facts).toEqual(['Crestia is a holy kingdom ruled by the Pope.', 'The Pope lives in the capital.']);
    const writer = seen.find((x) => x.role === 'world')!.prompt;
    expect(writer).toContain('- The Pope lives in the capital.');
    expect(writer).not.toContain('lost princess');
    expect(careful.calls).toBe(facts.length + 1);
    expect(progress.at(-1)).toBe(facts.length);
  });

  it('careful with no common knowledge at all writes nothing', async () => {
    const r = await writePrimer(sourceFromRisu({ name: 'X', desc: 'GM rules only.' }), async () => 'NONE', prompts, { mode: 'careful' });
    expect(r).toMatchObject({ text: '', calls: 1, facts: [] });
  });
});
