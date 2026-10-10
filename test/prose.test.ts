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

describe('EQ-Bench slop score port', () => {
  it('counts slop words, trigrams and not-X-but-Y contrasts like slop-score', async () => {
    const { slopCounts } = await import('../src/bench/slop-score.ts');
    const c = slopCounts('Her voice barely whisper. It was not fear, but something older. The candlelight flickered.');
    expect(c.slopTrigrams).toBe(1);
    expect(c.hits['flickered']).toBe(1);
    expect(c.contrasts).toBe(1);
    expect(slopCounts('He walked to the shop and bought bread.').slopWords + slopCounts('He walked to the shop and bought bread.').contrasts).toBe(0);
  });

  it('measures dashes, question endings and echo of the player input', async () => {
    const { proseMetrics, endsWithQuestion, echoOf } = await import('../src/bench/prose.ts');
    expect(endsWithQuestion('She waited. "Will you come with me?"')).toBe(true);
    expect(endsWithQuestion('She waited. *What will you do?*')).toBe(true);
    expect(endsWithQuestion('She left.')).toBe(false);
    expect(echoOf('"You want to see the archive," she repeated. "You want to see the archive?"', 'I want to see the archive')).toBeGreaterThan(0.3);
    const m = proseMetrics(['A door opened — slowly — and closed.', 'Who is there?'], 3, ['', 'Who is there']);
    expect(m.questionEnds).toBe(0.5);
    expect(m.dashesPer1k).toBeGreaterThan(0);
    expect(m.echo).toBeGreaterThan(0);
  });
});
