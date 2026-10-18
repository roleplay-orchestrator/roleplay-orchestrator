import { describe, expect, it } from 'vitest';
// @ts-expect-error — a plain ES module script without types
import { check, headings, slug } from '../scripts/docs.mjs';

describe('documentation standard (docs/README.md, «Стандарт документов»)', () => {
  it('makes GitHub anchors from headings', () => {
    expect(slug('2.1. Запуск')).toBe('21-запуск');
    expect(slug('Подключение PocketRisu / RisuAI')).toBe('подключение-pocketrisu--risuai');
    expect(slug('Канон «в моменте»')).toBe('канон-в-моменте');
    expect(slug('Мысли ГМ: `--thoughts`')).toBe('мысли-гм---thoughts');
    expect(headings('# A\n## B\n```\n## not a heading\n```\n## B').map((h: { anchor: string }) => h.anchor)).toEqual(['a', 'b', 'b-1']);
  });

  it('holds for every document: title, lead, table of contents, links, anchors, listed in the guide', () => {
    expect(check()).toEqual([]);
  });
});
