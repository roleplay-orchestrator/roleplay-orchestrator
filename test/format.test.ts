import { describe, expect, it } from 'vitest';
import { applyInsertions, checkReply, formatReminder, readFormat, type FormatElement } from '../src/engine/format.ts';

const img: FormatElement = { name: 'image tag', when: 'condition', condition: "a character's expression changes", place: 'between_paragraphs', per: 'paragraph', format: '<img src="Character_Tag">', example: '<img src="Sariera_nervous">', pattern: '<img src="[A-Za-z]+_[A-Za-z_()]+">' };
const hud: FormatElement = { name: 'HUD line', when: 'every_reply', place: 'end', per: 'character', format: '[HUD_SARIERA: Time | Location]', example: null, pattern: '\\[HUD_SARIERA:[^\\]]*\\]' };
const broken: FormatElement = { name: 'dice line', when: 'every_reply', place: 'anywhere', per: 'reply', format: '🎲 Check: N vs DC', example: '🎲 Strength Check: 15 vs 14 ✅', pattern: '(unclosed' };

describe('format keeper (docs/research/format-keeper.md)', () => {
  it('keeps each element with the paragraphs that state it; a pattern that does not compile or match its example is not trusted', async () => {
    const setup = 'A preset shared by many cards.\n\nRULE 1: output <img src="Character_Tag"> when the expression changes.\n\nRULE 2: end with [HUD_SARIERA: Time | Location].';
    const r = await readFormat(setup, async () => [img, hud, broken], new Map());
    const byName = (n: string) => r.elements.find((e) => e.name === n)!;
    expect([byName('image tag').verified, byName('HUD line').verified, byName('dice line').verified]).toEqual([true, true, false]);
    // The repair sees the whole chunk the rule came from (its tag lists may sit in another paragraph).
    expect(byName('image tag').rules).toContain('RULE 2');
    // Which paragraphs an element belongs to decides only where it is found later: not in the preset alone.
    const cache = new Map<string, FormatElement[]>();
    await readFormat(setup, async () => [img, hud], cache);
    expect((await readFormat('A preset shared by many cards.', async () => [], cache)).elements).toEqual([]);
    const checks = checkReply(r.elements, 'She froze.\n\n[HUD_SARIERA: 1 AM | flat]');
    expect(Object.fromEntries(checks.map((c) => [c.name, [c.count, c.ok]]))).toEqual({ 'image tag': [0, undefined], 'HUD line': [1, true], 'dice line': [0, undefined] });
    expect(formatReminder(r.elements)).toContain('- HUD line: [HUD_SARIERA: Time | Location] — in every reply, one for each character present (end).');
  });

  it('inserts only what matches an element asked for, keeps the reply and its spacing, and says what goes after the reply', async () => {
    const [i, h] = (await readFormat('x', async () => [img, hud], new Map())).elements;
    const reply = 'She froze.\n\n\n"Hello," she said.\nShe waved.';
    const r = applyInsertions(reply, [{ after: 1, text: '<img src="Sariera_nervous">' }, { after: 2, text: '[HUD_SARIERA: 1 AM | flat]' }, { after: 1, text: 'She smiled warmly.' }], [i!, h!]);
    expect(r.text).toBe('She froze.\n\n<img src="Sariera_nervous">\n\n\n"Hello," she said.\nShe waved.\n\n[HUD_SARIERA: 1 AM | flat]');
    expect(r.dropped).toEqual(['She smiled warmly.']);
    expect(r.appended).toEqual(['[HUD_SARIERA: 1 AM | flat]']);
  });

  it('splits an insertion that bundles several elements and keeps each one that fits', async () => {
    const [i, h] = (await readFormat('x', async () => [img, hud], new Map())).elements;
    const r = applyInsertions('She froze.', [{ after: 1, text: '<img src="Sariera_nervous">\n[HUD_SARIERA: 1 AM | flat]\nShe smiled.' }], [i!, h!]);
    expect(r.added).toEqual(['<img src="Sariera_nervous">', '[HUD_SARIERA: 1 AM | flat]']);
    expect(r.dropped).toEqual(['She smiled.']);
    expect(r.text).toBe('She froze.\n\n<img src="Sariera_nervous">\n\n[HUD_SARIERA: 1 AM | flat]');
  });
});

