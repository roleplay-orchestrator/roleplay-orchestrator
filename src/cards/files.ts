/**
 * Card files as players download them (RisuRealm, chub, SillyTavern exports): a CCv3/CCv2 JSON, a PNG with the card in
 * its ccv3/chara text chunk, or a CHARX (zip with card.json). Card files are untrusted: they are only parsed, nothing
 * in them runs, and sizes are bounded. Asset names (emotion images a card's scripts show) are read for checks.
 */
import { readFileSync, statSync } from 'node:fs';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { cardFromJson } from './import.ts';
import type { RPCard } from './types.ts';

const MAX_FILE = 300 * 1024 * 1024;
const MAX_ENTRY = 64 * 1024 * 1024;

export interface CardFile {
  card: RPCard;
  /** Names of the card's assets (CCv3 data.assets, Risu additionalAssets and emotions), as its tags use them. */
  assets: string[];
}

type Json = Record<string, unknown>;

/** Reads a card file by its content (PNG, zip or JSON), whatever its extension. */
export function readCardFile(path: string): CardFile {
  if (statSync(path).size > MAX_FILE) throw new Error(`${path}: larger than ${MAX_FILE >> 20} MB`);
  return parseCard(readFileSync(path));
}

export function parseCard(data: Buffer): CardFile {
  const png = data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const zipEnd = png ? -1 : endOfZip(data);
  const json = png ? pngCard(data) : zipEnd >= 0 ? zipCard(data, zipEnd) : JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
  return { card: cardFromJson(json), assets: assetNames(json) };
}

function pngCard(data: Buffer): unknown {
  const chunks = new Map<string, string>();
  for (let pos = 8; pos + 8 <= data.length; ) {
    const n = data.readUInt32BE(pos);
    const type = data.toString('latin1', pos + 4, pos + 8);
    const body = data.subarray(pos + 8, pos + 8 + n);
    pos += 12 + n;
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const z = body.indexOf(0);
      const key = body.toString('latin1', 0, z).toLowerCase();
      if (key !== 'ccv3' && key !== 'chara') continue;
      let value: Buffer;
      if (type === 'tEXt') value = body.subarray(z + 1);
      else if (type === 'zTXt') value = inflateSync(body.subarray(z + 2), { maxOutputLength: MAX_ENTRY });
      else {
        // iTXt: keyword\0 compressed-flag method language\0 translated\0 text
        const compressed = body[z + 1] === 1;
        let p = body.indexOf(0, z + 3) + 1;
        p = body.indexOf(0, p) + 1;
        value = compressed ? inflateSync(body.subarray(p), { maxOutputLength: MAX_ENTRY }) : body.subarray(p);
      }
      chunks.set(key, value.toString('latin1'));
    }
    if (type === 'IEND') break;
  }
  const b64 = chunks.get('ccv3') ?? chunks.get('chara');
  if (!b64) throw new Error('PNG without a character card (no ccv3 or chara chunk)');
  return JSON.parse(Buffer.from(b64.trim(), 'base64').toString('utf8'));
}

/** Position of a zip's end record, or -1: CHARX files may also start with an image (a JPEG with the zip after it). */
function endOfZip(data: Buffer): number {
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) if (data.readUInt32LE(i) === 0x06054b50) return i;
  return -1;
}

/** card.json of a zip (CHARX), read through the central directory. */
function zipCard(data: Buffer, end: number): unknown {
  const count = data.readUInt16LE(end + 10);
  // Offsets count from the start of the zip, which follows the image in a JPEG-fronted CHARX.
  const shift = end - data.readUInt32LE(end + 12) - data.readUInt32LE(end + 16);
  let p = data.readUInt32LE(end + 16) + shift;
  for (let k = 0; k < count && p + 46 <= data.length; k++) {
    if (data.readUInt32LE(p) !== 0x02014b50) break;
    const method = data.readUInt16LE(p + 10);
    const size = data.readUInt32LE(p + 20);
    const nameLen = data.readUInt16LE(p + 28);
    const extraLen = data.readUInt16LE(p + 30);
    const commentLen = data.readUInt16LE(p + 32);
    const local = data.readUInt32LE(p + 42) + shift;
    const name = data.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name !== 'card.json') continue;
    if (data.readUInt32LE(local) !== 0x04034b50) break;
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const raw = data.subarray(start, start + size);
    const body = method === 0 ? raw : method === 8 ? inflateRawSync(raw, { maxOutputLength: MAX_ENTRY }) : undefined;
    if (!body) throw new Error(`card.json packed with method ${method}`);
    return JSON.parse(body.toString('utf8'));
  }
  throw new Error('zip without card.json (not a CHARX card)');
}

function assetNames(json: unknown): string[] {
  const root = json as Json;
  const d = ((root.data as Json | undefined) ?? root) as Json;
  const names = new Set<string>();
  for (const a of (d.assets as Json[] | undefined) ?? []) if (typeof a?.name === 'string' && a.name && a.type !== 'icon') names.add(a.name);
  const risu = ((d.extensions as Json | undefined)?.risuai as Json | undefined) ?? {};
  for (const key of ['additionalAssets', 'emotions']) for (const a of (risu[key] as unknown[][] | undefined) ?? []) if (Array.isArray(a) && typeof a[0] === 'string') names.add(a[0]);
  names.delete('main');
  return [...names];
}
