import { describe, expect, it } from 'vitest';
import { cardFromJson } from '../src/cards/import.ts';

describe('card import', () => {
  it('reads a CCv3 card with its lorebook and keeps Risu data in extensions', () => {
    const card = cardFromJson({
      spec: 'chara_card_v3',
      data: {
        name: 'Conor',
        description: '{{char}} runs liquor for {{user}}.',
        first_mes: 'Rain on the window.',
        alternate_greetings: ['Another night.'],
        system_prompt: '',
        post_history_instructions: 'Stay in period.',
        extensions: { risuai: { customScripts: [{ type: 'editdisplay' }] } },
        character_book: { scan_depth: 3, entries: [{ keys: ['Arlingster'], content: 'A port city.', insertion_order: 5, constant: false, enabled: true }, { keys: [], content: 'Always on.', constant: true }] },
      },
    });
    expect(card.name).toBe('Conor');
    expect(card.alternateGreetings).toEqual(['Another night.']);
    expect(card.postHistoryInstructions).toBe('Stay in period.');
    expect(card.lorebook?.scanDepth).toBe(3);
    expect(card.lorebook?.entries.map((e) => [e.keys, e.constant, e.insertionOrder])).toEqual([[['Arlingster'], false, 5], [[], true, undefined]]);
    expect((card.extensions?.risuai as { customScripts: unknown[] }).customScripts).toHaveLength(1);
  });

  it('reads a CCv2-style object without the data wrapper', () => {
    const card = cardFromJson({ name: 'Old', description: 'd', first_mes: 'hi', mes_example: '<START>' });
    expect([card.name, card.firstMessage, card.exampleMessages, card.lorebook]).toEqual(['Old', 'hi', '<START>', undefined]);
  });
});
