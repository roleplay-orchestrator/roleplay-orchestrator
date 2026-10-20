/**
 * The player's notes in a chat (docs/plugin.md, "Заметки игрока"). `{{comment::…}}` is RisuAI's own: it shows in the
 * chat and RisuAI drops it from every request it builds (the "comment" function in RisuAI's src/ts/cbs.ts returns
 * nothing outside the display). `{{// …}}` is documented there too but not implemented by the chat parser of the
 * owner's build (October 2026): it stays in the message, so the plugin removes it from every request itself. The
 * plugin collects both, so a note written in the moment ("too long", "she would never say that") lands in the trace
 * next to the turn it is about.
 */
export interface PlayerComment {
  /** Index of the message in the chat (0 = the first message). */
  i: number;
  role: string;
  text: string;
  /** "comment" for {{comment::…}}, "slash" for {{// …}}. */
  kind: 'comment' | 'slash';
  /** The start of the message without its notes, to see what the note is about. */
  excerpt: string;
}

const COMMENT = /\{\{\s*(comment::|\/\/)([\s\S]*?)\}\}/g;

/** The message as the story sees it: the notes removed. */
export function withoutComments(text: string): string {
  return text.replace(COMMENT, '').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function collectComments(messages: { role: string; data: string }[]): PlayerComment[] {
  const out: PlayerComment[] = [];
  messages.forEach((m, i) => {
    if (typeof m?.data !== 'string' || !m.data.includes('{{')) return;
    const excerpt = withoutComments(m.data).replace(/\s+/g, ' ').slice(0, 120);
    for (const x of m.data.matchAll(COMMENT)) {
      const text = x[2]!.trim();
      if (text) out.push({ i, role: m.role, text, kind: x[1] === '//' ? 'slash' : 'comment', excerpt });
    }
  });
  return out;
}

/** Every request without the player's notes RisuAI left in it (any mode: a summary must not read them either). */
export function stripNotes<T extends { content?: unknown }>(messages: T[]): T[] {
  const has = (m: T) => typeof m.content === 'string' && /\{\{\s*(comment::|\/\/)/.test(m.content);
  if (!messages.some(has)) return messages;
  return messages.map((m) => (has(m) ? { ...m, content: withoutComments(m.content as string) } : m));
}

/** A note's identity across turns: the same text on the same message. */
export const commentKey = (c: PlayerComment) => `${c.i}:${c.text}`;
