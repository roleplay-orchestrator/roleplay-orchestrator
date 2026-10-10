import { describe, expect, it } from 'vitest';
import { activateLorebook } from '../src/cards/lorebook.ts';
import { assemblePrompt, descriptionBlock, substituteMacros } from '../src/cards/assemble.ts';
import { emptyCard, type Lorebook, type RPCard } from '../src/cards/types.ts';

const book = (entries: Lorebook['entries'], extra: Partial<Lorebook> = {}): Lorebook => ({ entries, ...extra });

describe('lorebook activation', () => {
  it('matches keys case-insensitively within the scan depth; constant entries always', () => {
    const b = book([
      { id: 'a', keys: ['Edgar'], content: 'Edgar is the butler.' },
      { id: 'b', keys: ['archive'], content: 'The archive is locked.' },
      { id: 'c', keys: [], constant: true, content: 'Rain.' },
      { id: 'd', keys: ['edgar'], content: 'Disabled.', enabled: false },
    ]);
    const r = activateLorebook(b, ['old message about the ARCHIVE', 'x', 'y', 'z', 'Where is edgar?'], { scanDepth: 2 });
    expect(r.entries.map((e) => e.id)).toEqual(['a', 'c']);
    expect(activateLorebook(b, ['the ARCHIVE'], {}).entries.map((e) => e.id)).toEqual(['b', 'c']);
  });

  it('selective entries need a secondary key; case-sensitive entries respect case', () => {
    const b = book([
      { id: 's', keys: ['key'], secondaryKeys: ['drawer'], selective: true, content: 'The key is in the drawer.' },
      { id: 'cs', keys: ['Will'], caseSensitive: true, content: 'The new Will.' },
    ]);
    expect(activateLorebook(b, ['where is the key?']).entries).toEqual([]);
    expect(activateLorebook(b, ['the key and the drawer']).entries.map((e) => e.id)).toEqual(['s']);
    expect(activateLorebook(b, ['I will go']).entries).toEqual([]);
    expect(activateLorebook(b, ['the Will']).entries.map((e) => e.id)).toEqual(['cs']);
  });

  it('regex keys, recursion and the token budget with priorities', () => {
    const b = book(
      [
        { id: 'r', keys: ['/arch(ive|ivist)/'], useRegex: true, content: 'Mentions the vault.', insertionOrder: 2 },
        { id: 'v', keys: ['vault'], content: 'The vault holds the will. '.repeat(5), insertionOrder: 1, priority: 1 },
        { id: 'low', keys: ['vault'], content: 'Low priority filler. '.repeat(40), insertionOrder: 3, priority: 0 },
      ],
      { recursiveScanning: true },
    );
    const all = activateLorebook(b, ['the archivist']);
    expect(all.entries.map((e) => e.id)).toEqual(['v', 'r', 'low']);
    const budgeted = activateLorebook(b, ['the archivist'], { tokenBudget: 60 });
    expect(budgeted.entries.map((e) => e.id)).toEqual(['v', 'r']);
    expect(budgeted.overBudget.map((e) => e.id)).toEqual(['low']);
    expect(activateLorebook({ ...b, entries: [{ id: 'bad', keys: ['(unclosed'], useRegex: true, content: 'x' }] }, ['(unclosed']).entries).toEqual([]);
  });
});

describe('prompt assembly (Risu order)', () => {
  const card: RPCard = {
    ...emptyCard('Mira'),
    description: '{{char}} is a ferrywoman. She distrusts {{user}}.',
    personality: 'gruff',
    scenario: 'a foggy river crossing',
    exampleMessages: '<START>\n{{user}}: Hello\n{{char}}: Hmph.',
    postHistoryInstructions: 'Stay in character as {{char}}.',
    lorebook: { entries: [{ id: 'fog', keys: ['fog'], content: 'The fog hides river spirits.' }] },
  };

  it('orders sections, merges system messages, substitutes macros', () => {
    const p = assemblePrompt({
      card,
      userName: 'Ash',
      mainPrompt: 'You are {{char}}.',
      history: [
        { role: 'assistant', content: 'The ferry waits.' },
        { role: 'user', content: 'Is the fog thick today?' },
      ],
      authorNote: 'Keep it short.',
    });
    expect(p.messages.map((m) => m.role)).toEqual(['system', 'assistant', 'user', 'system']);
    expect(p.messages[0]!.content).toBe(
      'You are Mira.\n\nMira is a ferrywoman. She distrusts Ash.\n\nDescription of Mira: gruff\n\nCircumstances and context of the dialogue: a foggy river crossing\n\n[Example dialogue — a style reference, not part of the story]\nAsh: Hello\nMira: Hmph.\n\n[Start a new chat]',
    );
    expect(p.messages[3]!.content).toBe('Stay in character as Mira.\n\nThe fog hides river spirits.\n\nKeep it short.');
    expect(p.lorebook.entries.map((e) => e.id)).toEqual(['fog']);
  });

  it('system prompt override keeps {{original}}', () => {
    const p = assemblePrompt({ card: { ...card, systemPrompt: '{{original}} Be poetic.' }, userName: 'Ash', mainPrompt: 'Main.', history: [] });
    expect(p.messages[0]!.content.startsWith('Main. Be poetic.')).toBe(true);
  });

  it('drops examples, then the oldest messages, never the last one', () => {
    const history = Array.from({ length: 10 }, (_, i) => ({ role: (i % 2 ? 'user' : 'assistant') as 'user' | 'assistant', content: `message number ${i} `.repeat(20) }));
    const full = assemblePrompt({ card, userName: 'Ash', mainPrompt: 'M', history });
    const cut = assemblePrompt({ card, userName: 'Ash', mainPrompt: 'M', history, maxContextTokens: full.tokens - 200 });
    expect(cut.tokens).toBeLessThanOrEqual(full.tokens - 200);
    expect(cut.droppedMessages).toBeGreaterThanOrEqual(2);
    expect(cut.messages.some((m) => m.content.includes('[Example dialogue'))).toBe(false);
    expect(cut.messages.at(-2)!.content).toContain('message number 9');
    const tiny = assemblePrompt({ card, userName: 'Ash', mainPrompt: 'M', history, maxContextTokens: 10 });
    expect(tiny.messages.some((m) => m.content.includes('message number 9'))).toBe(true);
  });

  it('macros and description block', () => {
    expect(substituteMacros('{{char}}/{{ user }}/<BOT>/<USER>/{{Char}}', { char: 'C', user: 'U' })).toBe('C/U/C/U/C');
    expect(descriptionBlock({ ...emptyCard('x'), description: 'D' })).toBe('D');
  });
});
