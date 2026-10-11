import { describe, expect, it } from 'vitest';
import { recall, terms, turnsOf } from '../src/engine/recall.ts';

describe('recall over the hidden chat', () => {
  const chat = [
    { role: 'assistant' as const, content: 'The ferry leaves at dawn. Brother Mira will wait at the pier.' },
    { role: 'user' as const, content: '"What is the password?"' },
    { role: 'assistant' as const, content: 'Mira leans close. "Heron. Say heron to the ferryman."' },
    { role: 'user' as const, content: '"And the bell?"' },
    { role: 'assistant' as const, content: 'The bell is called Old Constance, cast in the year 412.' },
  ];

  it('stems words and drops stop words', () => {
    expect(terms('The ferrymen were waiting at the piers')).toEqual(['ferrymen', 'wait', 'pier']);
  });

  it('splits the chat into turns and returns the best ones in story order', () => {
    expect(turnsOf(chat).map((t) => [t.turn, t.player ?? null])).toEqual([[0, null], [1, '"What is the password?"'], [2, '"And the bell?"']]);
    expect(recall(chat, 'what was the password for the ferry', 2).map((h) => h.turn)).toEqual([0, 1]);
    expect(recall(chat, 'Old Constance bell', 1)[0]!.gm).toContain('412');
    expect(recall(chat, 'heron', 1)).toEqual([{ turn: 1, player: '"What is the password?"', gm: 'Mira leans close. "Heron. Say heron to the ferryman."' }]);
    expect(recall(chat, 'dragon')).toEqual([]);
  });
});
