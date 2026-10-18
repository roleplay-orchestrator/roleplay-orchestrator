/**
 * Reading a frontend's setup (card, preset, lorebook entries) once per paragraph. The text is split into paragraphs,
 * paragraphs not read before go to `read` in chunks, and every item found is kept for the paragraphs of its chunk it
 * belongs to (`owns`; all of the chunk when none matches). The answer lists the items of the paragraphs present now, so
 * a lorebook entry that comes and goes costs a read only the first time, and a preset shared by many cards never
 * carries one card's findings into another. A chunk that fails is not cached (read again next time).
 */
import { createHash } from 'node:crypto';

export interface ParagraphRead<T> {
  /** Items of the paragraphs present, each with the paragraph it came from (an item may repeat across paragraphs). */
  found: { item: T; paragraph: string }[];
  /** Chunks read now (0 when everything came from the cache). */
  read: number;
}

export async function readByParagraph<T>(
  setup: string,
  read: (chunk: string) => Promise<T[]>,
  o: { cache: Map<string, T[]>; owns: (item: T, paragraph: string) => boolean; chunkChars?: number; rethrow?: (e: unknown) => boolean; maxCache?: number },
): Promise<ParagraphRead<T>> {
  const chunkChars = o.chunkChars ?? 12000;
  const key = (b: string) => createHash('sha1').update(b).digest('hex');
  const paragraphs = [...new Set(setup.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean))];
  const fresh = paragraphs.filter((b) => !o.cache.has(key(b)));
  const chunks: string[][] = [];
  for (const b of fresh) {
    const last = chunks.at(-1);
    if (last && last.join('\n\n').length + b.length < chunkChars) last.push(b);
    else chunks.push([b]);
  }
  await Promise.all(
    chunks.map(async (c) => {
      try {
        const items = await read(c.join('\n\n').slice(0, chunkChars * 2));
        const own = new Map<string, T[]>(c.map((b) => [b, []]));
        for (const x of items) {
          const where = c.filter((b) => o.owns(x, b));
          for (const b of where.length ? where : c) own.get(b)!.push(x);
        }
        for (const b of c) o.cache.set(key(b), own.get(b)!);
      } catch (e) {
        if (o.rethrow?.(e)) throw e;
      }
    }),
  );
  const max = o.maxCache ?? 50000;
  if (o.cache.size > max) for (const k of [...o.cache.keys()].slice(0, o.cache.size - max)) o.cache.delete(k);
  return { found: paragraphs.flatMap((b) => (o.cache.get(key(b)) ?? []).map((item) => ({ item, paragraph: b }))), read: chunks.length };
}
