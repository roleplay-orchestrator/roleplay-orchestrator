import { describe, expect, it } from 'vitest';
import { isMetaText, proseMetrics, repetitionOf, slopHits } from '../src/bench/prose.ts';

describe('prose metrics', () => {
  it('finds stock phrases', () => {
    const h = slopHits('A shiver ran down her spine. She smirked, her voice barely above a whisper. A testament to his skill.');
    expect(h).toEqual({ 'shiver down spine': 1, 'barely above a whisper': 1, 'testament to': 1, 'smirk(ed)': 1 });
  });
  it('measures repetition against previous passages', () => {
    const a = 'The cold fireplace and the portraits of the Wakefields watch over the hall.';
    expect(repetitionOf(a, [])).toBe(0);
    expect(repetitionOf(a, [a])).toBe(1);
    expect(repetitionOf('Something entirely new happens in the kitchen tonight.', [a])).toBe(0);
  });
  it('aggregates a run', () => {
    const m = proseMetrics(['One two three four five.', 'One two three four six.', 'Seven eight nine ten.']);
    expect(m.passages).toBe(3);
    expect(m.repetition).toBeCloseTo((0.5 + 0) / 2);
    expect(m.wordsPerPassage).toBeCloseTo(14 / 3);
  });
});

describe('meta-text', () => {
  it('flags leaked reasoning, not story text', () => {
    expect(isMetaText('The user has Detective Hale knock on the study door. Let me track the state.')).toBe(true);
    expect(isMetaText('Okay, so Hale enters the study.')).toBe(true);
    expect(isMetaText('Lydia let me in, she said, and closed the door.')).toBe(false);
    expect(isMetaText('The rain kept on. "Let me through," Edgar said.')).toBe(false);
  });
});
