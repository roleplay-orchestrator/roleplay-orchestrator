import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Config, ConfigError, deepMerge, interpolate } from '../src/config/config.ts';

function tmp(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'ro-cfg-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

describe('config', () => {
  it('reads .env next to the config; variables already in the environment win', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ro-env-'));
    writeFileSync(join(dir, '.env'), 'RO_TEST_FROM_DOTENV=file\nRO_TEST_SET_TWICE=file\n');
    process.env.RO_TEST_SET_TWICE = 'env';
    try {
      Config.load({ dir });
      expect(process.env.RO_TEST_FROM_DOTENV).toBe('file');
      expect(process.env.RO_TEST_SET_TWICE).toBe('env');
    } finally {
      delete process.env.RO_TEST_FROM_DOTENV;
      delete process.env.RO_TEST_SET_TWICE;
    }
  });

  it('works with built-in defaults only', () => {
    const c = Config.load({ noFiles: true, env: {} });
    const p = c.providers().find((x) => x.id === 'claw')!;
    expect(p.baseUrl).toBe('http://localhost:8402/v1');
    expect(p.apiKey).toBe('x402');
    const r = c.role('baseline');
    expect(r.spec.model).toBe('free/deepseek-v4-flash');
    expect(r.template).toBe('baseline.main');
    expect(r.stream).toBe(true);
    expect(r.params.temperature).toBe(0.8);
  });

  it('interpolates ${VAR} and ${VAR:-default}, reports missing variables', () => {
    const missing: string[] = [];
    expect(interpolate('a ${X} b ${Y:-dy} ${Z}', { X: '1' }, missing)).toBe('a 1 b dy ');
    expect(missing).toEqual(['Z']);
  });

  it('merges layers: file, local file, overrides; arrays replace', () => {
    const dir = tmp({
      'ro.config.yaml': 'roles:\n  judge:\n    fallbacks: [qwen35]\n    params: { max_tokens: 1000 }\n',
      'ro.config.local.yaml': 'roles:\n  judge:\n    model: mistral-l3\n',
    });
    const c = Config.load({ dir, env: {}, overrides: { roles: { judge: { params: { temperature: 0.1 } } } } });
    const r = c.role('judge');
    expect(r.spec.model).toBe('free/mistral-large-3-675b');
    expect(r.fallbacks.map((f) => f.model)).toEqual(['free/qwen3.5-122b-a10b']);
    expect(r.params).toMatchObject({ max_tokens: 1000, temperature: 0.1 });
    expect(c.sources).toHaveLength(2);
  });

  it('namespaced roles inherit: judge:leak → judge → default', () => {
    const c = Config.load({ noFiles: true, env: {}, overrides: { roles: { 'judge:leak': { params: { max_tokens: 500 } } } } });
    const r = c.role('judge:leak');
    expect(r.spec.model).toBe('free/glm-4.7');
    expect(r.params).toMatchObject({ temperature: 0, max_tokens: 500 });
    expect(r.refusal).toBe('error');
    // Unknown roles fall back to default
    expect(c.role('narrator').spec.model).toBe('free/deepseek-v4-flash');
  });

  it('RO_MODEL picks the default model by alias or by model id', () => {
    expect(Config.load({ noFiles: true, env: { RO_MODEL: 'glm47' } }).role('x').spec.model).toBe('free/glm-4.7');
    expect(Config.load({ noFiles: true, env: { RO_MODEL: 'free/qwen3.5-122b-a10b' } }).role('x').spec.provider).toBe('claw');
  });

  it('accepts provider:model and bare ids with a slash', () => {
    const c = Config.load({ noFiles: true, env: {} });
    expect(c.model('queue:claude-haiku')).toMatchObject({ provider: 'queue', model: 'claude-haiku' });
    expect(c.model('free/some-new-model')).toMatchObject({ provider: 'claw', model: 'free/some-new-model' });
    expect(() => c.model('nonsense')).toThrow(ConfigError);
  });

  it('routes <prefix>/<model> and openai-compat/<model>/<provider>; a prefix may not shadow an OpenRouter vendor', () => {
    const providers = { or: { baseUrl: 'https://openrouter.ai/api/v1' }, studio: { baseUrl: 'http://g', prefix: 'aistudio' }, local: { baseUrl: 'http://l' } };
    const c = Config.load({ noFiles: true, env: {}, overrides: { defaultProvider: 'or', providers } });
    expect(c.model('aistudio/gemini-3.8-flash')).toMatchObject({ provider: 'studio', model: 'gemini-3.8-flash' });
    expect(c.model('google/gemini-3.8-flash')).toMatchObject({ provider: 'or', model: 'google/gemini-3.8-flash' });
    // The model id may itself hold slashes; the provider is the last part.
    expect(c.model('openai-compat/org/model-7b/local')).toMatchObject({ provider: 'local', model: 'org/model-7b' });
    expect(() => c.model('openai-compat/model-7b/nowhere')).toThrow(/openai-compat\/<model>\/<provider>/);
    const load = (extra: Record<string, unknown>) => () => Config.load({ noFiles: true, env: {}, overrides: { providers: { ...providers, ...extra } } });
    expect(load({ g: { baseUrl: 'http://g', prefix: 'google' } })).toThrow(/collides with a vendor of OpenRouter/);
    expect(load({ g: { baseUrl: 'http://g', prefix: 'openai-compat' } })).toThrow(/collides with the openai-compat/);
    expect(load({ g: { baseUrl: 'http://g', prefix: 'aistudio' } })).toThrow(/used by two providers/);
  });

  it('refuses inline api keys and secret-looking values', () => {
    const fake = 'sk-' + 'a'.repeat(30);
    const dir = tmp({ 'ro.config.yaml': `providers:\n  openrouter:\n    baseUrl: https://openrouter.ai/api/v1\n    apiKey: ${fake}\n` });
    expect(() => Config.load({ dir, env: {} })).toThrow(/apiKey looks like a real key/);
    const dir2 = tmp({ 'ro.config.yaml': `providers:\n  x:\n    baseUrl: http://a\n    headers: { Authorization: Bearer abcdefghijklmnopqrstuvwx }\n` });
    expect(() => Config.load({ dir: dir2, env: {} })).toThrow(ConfigError);
    const dir3 = tmp({ 'ro.config.yaml': 'providers:\n  openrouter:\n    baseUrl: https://openrouter.ai/api/v1\n    apiKey: ${OPENROUTER_API_KEY}\n' });
    const c = Config.load({ dir: dir3, env: { OPENROUTER_API_KEY: fake } });
    expect(c.providers().find((p) => p.id === 'openrouter')!.apiKey).toBe(fake);
    expect(JSON.stringify(c.snapshot())).not.toContain(fake);
  });

  it('rejects unknown fields and unknown model aliases in roles', () => {
    const dir = tmp({ 'ro.config.yaml': 'roles:\n  judge:\n    modle: glm47\n' });
    expect(() => Config.load({ dir, env: {} })).toThrow(/Invalid configuration/);
    const dir2 = tmp({ 'ro.config.yaml': 'roles:\n  judge:\n    model: nope\n' });
    expect(() => Config.load({ dir: dir2, env: {} })).toThrow(/unknown model "nope"/);
  });

  it('loads the repository ro.config.default.yaml', () => {
    const c = Config.load({ dir: process.cwd(), env: {} });
    expect(c.role('judge').fallbacks.length).toBeGreaterThan(0);
    expect(c.prices().get('free/glm-4.7')).toEqual({ input: 0, output: 0 });
    expect(c.role('npc').params.temperature).toBe(0.9);
  });

  it('deepMerge keeps base keys and replaces arrays', () => {
    expect(deepMerge({ a: { b: 1, c: [1, 2] } }, { a: { c: [3] } })).toEqual({ a: { b: 1, c: [3] } });
  });
});
