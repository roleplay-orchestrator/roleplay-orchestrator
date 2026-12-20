import { describe, expect, it } from 'vitest';
import { ALL_DICTS, detectLang, resolveLang, translator, type Key } from '../plugin/src/i18n.ts';

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('plugin i18n', () => {
  it('every language has every key, with the same placeholders as English', () => {
    const keys = Object.keys(ALL_DICTS.en) as Key[];
    for (const [lang, dict] of Object.entries(ALL_DICTS)) {
      expect(Object.keys(dict).sort(), lang).toEqual([...keys].sort());
      for (const k of keys) {
        expect(dict[k].trim().length, `${lang}:${k}`).toBeGreaterThan(0);
        expect(placeholders(dict[k]), `${lang}:${k}`).toEqual(placeholders(ALL_DICTS.en[k]));
      }
    }
  });

  it('keeps the RisuAI comment syntax intact in every language', () => {
    for (const dict of Object.values(ALL_DICTS)) expect(dict['chat.notesHint']).toContain('<code>{{comment::…}}</code>');
  });

  it('follows the browser language for "auto", English otherwise', () => {
    expect(detectLang({ language: 'ko-KR' })).toBe('ko');
    expect(detectLang({ languages: ['ru-RU', 'en-US'], language: 'ru-RU' })).toBe('ru');
    expect(detectLang({ languages: ['ja-JP', 'ko'] })).toBe('ko');
    expect(detectLang({ language: 'de-DE' })).toBe('en');
    expect(detectLang(undefined)).toBe('en');
    expect(resolveLang('ru', { language: 'ko-KR' })).toBe('ru');
    expect(resolveLang('auto', { language: 'ko-KR' })).toBe('ko');
  });

  it('fills placeholders and leaves unknown ones', () => {
    expect(translator('ko')('turns.calls', { n: 3, s: '1.5' })).toBe('호출 3회, 1.5초');
    expect(translator('ru')('settings.keep', { input: '<i>' })).toBe('Хранить последние <i> ходов');
    expect(translator('en')('turns.cut')).toBe('cut {n}');
  });
});
