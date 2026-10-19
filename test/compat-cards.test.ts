import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { Server } from 'node:http';
import { parseCard } from '../src/cards/files.ts';
import { AssetStream, CardShelf, fixAssets } from '../src/server/cards.ts';
import { Config } from '../src/config/config.ts';
import { LLMClient } from '../src/llm/client.ts';
import { PromptLibrary } from '../src/prompts/library.ts';
import { CompatServer } from '../src/server/compat.ts';
import { FakeLLM } from './helpers/fake-llm.ts';

const greeting = 'The rain had not stopped for three days when the angel finally knocked on the door of your small apartment, wings dripping onto the mat.';
const cardJson = {
  spec: 'chara_card_v3',
  data: {
    name: 'Sariera',
    description: 'Sariera is an angel of the Salvation Office who can hear every thought of the people near her.',
    first_mes: greeting,
    character_book: { entries: [{ keys: ['halo'], content: 'Halos are the badges of office; only angels of the second rank wear them.', enabled: true }] },
    assets: [
      { type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' },
      { type: 'emotion', uri: 'embeded://a.png', name: 'Sariera_Sleepy', ext: 'png' },
      { type: 'emotion', uri: 'embeded://b.png', name: 'Sariera_surprised', ext: 'png' },
    ],
  },
};

function png(json: unknown): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), body, Buffer.alloc(4)]);
  };
  const text = Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(Buffer.from(JSON.stringify(json)).toString('base64'), 'latin1')]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.alloc(13)), chunk('tEXt', text), chunk('IEND', Buffer.alloc(0))]);
}

/** A zip with one deflated card.json, after `prefix` (a CHARX may start with a JPEG). */
function charx(json: unknown, prefix = Buffer.alloc(0)): Buffer {
  const name = Buffer.from('card.json');
  const raw = Buffer.from(JSON.stringify(json));
  const data = deflateRawSync(raw);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(raw.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const body = Buffer.concat([local, name, data]);
  const cd = Buffer.concat([central, name]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([prefix, body, cd, end]);
}

describe('cards for the compat server', () => {
  it('reads cards from JSON, PNG and CHARX (also after a JPEG), with asset names', () => {
    for (const data of [Buffer.from(JSON.stringify(cardJson)), png(cardJson), charx(cardJson), charx(cardJson, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]))]) {
      const c = parseCard(data);
      expect(c.card.name).toBe('Sariera');
      expect(c.card.lorebook!.entries).toHaveLength(1);
      expect(c.assets).toEqual(['Sariera_Sleepy', 'Sariera_surprised']);
    }
    expect(() => parseCard(Buffer.from('not a card'))).toThrow();
  });

  it('matches a chat to a card by its greeting or description, and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ro-cards-'));
    writeFileSync(join(dir, 'sariera.json'), JSON.stringify(cardJson));
    writeFileSync(join(dir, 'other.png'), png({ data: { name: 'Bram', description: 'Bram keeps a lighthouse on a cold northern coast and talks to the gulls about the weather.', first_mes: 'The lamp turned slowly above the black water while Bram counted the ships that never came.' } }));
    writeFileSync(join(dir, 'notes.json'), '{ broken');
    const shelf = new CardShelf(dir);
    const r = shelf.load();
    expect(r.loaded.map((c) => c.name).sort()).toEqual(['Bram', 'Sariera']);
    expect(r.errors).toHaveLength(1);
    expect(shelf.match(greeting, 'You are a novelist.')).toMatchObject({ by: 'greeting', card: { name: 'Sariera' } });
    expect(shelf.match('', `Main prompt.\n\n${cardJson.data.description}`)).toMatchObject({ by: 'description', card: { name: 'Sariera' } });
    expect(shelf.match('A completely different opening about a desert caravan crossing the dunes at night.', 'Some other card entirely, about a desert caravan.')).toBeUndefined();
  });

  it('puts image names right against the assets, also while streaming', () => {
    const assets = ['Sariera_Sleepy', 'Sariera_surprised', 'Ficus_surprised', 'Ficus_Wake-Up.png'];
    const text = 'Sariera yawned. <img src="sariera_sleepy">\n\nFicus jumped. <img src="surprised"> {{img::ficus_wake_up}} <img src="Ficus_serious">';
    const r = fixAssets(text, assets);
    expect(r.text).toBe('Sariera yawned. <img src="Sariera_Sleepy">\n\nFicus jumped. <img src="Ficus_surprised"> {{img::Ficus_Wake-Up}} <img src="Ficus_serious">');
    expect(r.unknown).toEqual(['Ficus_serious']);
    for (const step of [1, 3, 7, 50]) {
      const s = new AssetStream(assets);
      let out = '';
      for (let i = 0; i < text.length; i += step) out += s.push(text.slice(i, i + step));
      expect(out + s.end()).toBe(r.text);
    }
  });
});

describe('compat server with a card', () => {
  let fake: FakeLLM | undefined;
  let server: Server | undefined;
  afterEach(async () => {
    server?.close();
    await fake?.stop();
  });

  it('plays a matching chat with the card: lore the client did not send reaches canon, image names are fixed, the card is shown', async () => {
    const prompts: string[] = [];
    fake = new FakeLLM((req) => {
      const last = (req.body.messages as { content: string }[]).at(-1)!.content;
      if (/You prepare one turn of an interactive roleplay/.test(last)) return { kind: 'json', content: JSON.stringify({ size: 'short', spoke: true, private: [], unseen: [], things: [{ term: 'halo', said: true }] }) };
      if (/You keep the canon/.test(last)) {
        prompts.push(last);
        return { kind: 'json', content: JSON.stringify({ things: [{ term: 'halo', status: 'exists', fact: 'Every angel knows halos.', confidence: 'high' }] }) };
      }
      if (/listeners|hears|thoughts of/i.test(last) && /JSON/.test(last)) return { kind: 'json', content: JSON.stringify({ listeners: [] }) };
      return req.body.stream ? { kind: 'sse', chunks: [{ content: 'She blinked. <img src="sar' }, { content: 'iera_sleepy">' }] } : { kind: 'json', content: 'She blinked. <img src="sariera_sleepy">' };
    });
    const url = await fake.start();
    const dir = mkdtempSync(join(tmpdir(), 'ro-cardmode-'));
    writeFileSync(join(dir, 'sariera.charx'), charx(cardJson));
    const config = Config.load({ noFiles: true, env: {}, overrides: { providers: { claw: { baseUrl: url } } } });
    const compat = new CompatServer({ config, llm: new LLMClient(config.providers()), prompts: PromptLibrary.load('prompts'), defaultModel: 'claw:test-model', canon: 'auto', cardsDir: dir, chatsDir: join(dir, 'chats'), displayDetails: 'brief' });
    compat.cards.load();
    server = await compat.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const messages = [{ role: 'system', content: 'You are a novelist.' }, { role: 'assistant', content: greeting }, { role: 'user', content: '"Where is your halo?"' }];
    const res = (await (await fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages }) })).json()) as { choices: { message: { content: string; reasoning_content?: string } }[] };
    expect(res.choices[0]!.message.content).toBe('She blinked. <img src="Sariera_Sleepy">');
    expect(res.choices[0]!.message.reasoning_content).toContain('Card: Sariera (2 images)');
    expect(prompts[0]).toContain('only angels of the second rank wear them');
    expect(compat.chats.list()[0]!.cardName).toBe('Sariera');
    const sse = await (await fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages, stream: true }) })).text();
    const content = sse
      .split('\n')
      .filter((l) => l.startsWith('data: {'))
      .map((l) => (JSON.parse(l.slice(6)) as { choices: { delta: { content?: string } }[] }).choices[0]!.delta.content ?? '')
      .join('');
    expect(content).toBe('She blinked. <img src="Sariera_Sleepy">');
  });
});

describe('what the player is told when the provider says no', () => {
  it('tells a key problem from a network block, moderation and an empty key', async () => {
    const { upstreamError } = await import('../src/server/compat.ts');
    const { LLMError } = await import('../src/llm/types.ts');
    const err = (status: number, body: string) => new LLMError(`HTTP ${status}: ${body}`, 'client', status);
    expect(upstreamError(err(401, '{"error":{"message":"No cookie auth credentials found","code":401}}')).message).toMatch(/refused the key.*OPENROUTER_API_KEY/);
    const blocked = upstreamError(err(403, '{ "success": false, "error": "Access denied by security policy." }'));
    expect(blocked.message).toMatch(/blocked before it reached the model.*not from your key/);
    expect(blocked.status).toBe(502);
    expect(upstreamError(err(403, '{"error":{"message":"Your input was flagged by moderation"}}')).status).toBe(422);
    expect(upstreamError(err(402, '{"error":{"message":"Insufficient credits"}}'))).toMatchObject({ status: 402, type: 'insufficient_quota' });
  });
});
