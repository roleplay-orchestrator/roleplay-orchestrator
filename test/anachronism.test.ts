import { describe, expect, it } from 'vitest';
import { loadLexicon, quoted, scanTranscript, termsIn } from '../src/bench/anachronism.ts';

const lex = loadLexicon();

describe('anachronism scan', () => {
  it('finds modern words and skips period-normal phrases', () => {
    expect(termsIn('A carriage that runs on iron rails, with an engine.', lex).map((x) => x.term)).toEqual(['rail', 'engine']);
    expect(termsIn('She knelt at the altar rail; the siege engine burned to the socket.', lex)).toEqual([]);
    expect(termsIn('Know your station, boy. We follow his tracks in the snow.', lex)).toEqual([]);
    expect(quoted('He said "a train?" and “no rails”.')).toEqual(['a train?', 'no rails']);
  });

  it('sorts words in NPC speech by where they came from', () => {
    const hits = scanTranscript(
      [
        { stepId: 't1', kind: 'player', text: `"I fell asleep on a train." 'Don't mention the phone.'` },
        { stepId: 't1', kind: 'narration', text: `The nun frowned. "A train? Does it run on rails? And your phone — is it broken?" Nao's phone stayed dark.` },
      ],
      lex,
    );
    expect(hits.map((h) => [h.term, h.origin])).toEqual([
      ['train', 'repeated'],
      ['rail', 'introduced'],
      ['phone', 'unspoken'],
    ]);
  });
});
