/**
 * Where the player's turn is in a request a frontend assembled (docs/adr/0010-mechanisms-into-the-client.md). RisuAI
 * sends lorebook entries and notes after the player's message as system messages, and presets add their own user and
 * assistant blocks: a request to the narrator after the input (Cupcake), a message ender after a prefill (Nemo), a whole
 * fake dialogue (Memorandum), even the preset itself as user messages before the greeting.
 */

export interface TurnMessage {
  role: string;
  content: unknown;
}

export interface TurnLayout {
  /** The player's message this answer replies to; -1 when there is none (the answer continues). */
  at: number;
  /** A trailing assistant message: a preset's prefill to continue from (or the answer being continued). */
  tail: number;
  /** The story's first message, the first assistant one (the greeting); -1 when there is none. */
  start: number;
}

const text = (m: TurnMessage) => (typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p) => (p && typeof p === 'object' && 'text' in p ? String((p as { text: unknown }).text ?? '') : '')).join('') : '');
const roleOf = (m: TurnMessage) => (m.role === 'developer' ? 'system' : m.role);
const norm = (s: string) => s.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();

/**
 * The player's message by the shape of the request alone: the one that closes an exchange — it follows an answer (or
 * the greeting) and no answer follows it. A chat history has one such message, the newest; a preset's blocks can add
 * later ones, so the first is the player's. With no assistant message at all (a chat without a greeting), the last
 * user message.
 */
export function turnLayout(messages: TurnMessage[]): TurnLayout {
  const story = messages.flatMap((m, i) => (roleOf(m) === 'user' || roleOf(m) === 'assistant' ? [i] : []));
  const last = story.at(-1);
  const tail = last !== undefined && roleOf(messages[last]!) === 'assistant' ? last : -1;
  const body = tail >= 0 ? story.slice(0, -1) : story;
  const start = story.find((i) => roleOf(messages[i]!) === 'assistant') ?? -1;
  const role = (i: number | undefined) => (i === undefined ? undefined : roleOf(messages[i]!));
  const closing = body.filter((i, k) => role(i) === 'user' && k > 0 && role(body[k - 1]) === 'assistant' && role(body[k + 1]) !== 'assistant');
  const users = body.filter((i) => role(i) === 'user');
  const at = closing[0] ?? (start >= 0 ? -1 : (users.at(-1) ?? -1));
  return { at, tail, start };
}

/**
 * The player's message when the client also tells us what the player wrote (a RisuAI plugin reads the chat): the last
 * user message that contains the start of it (scripts may wrap or rewrite the text a little), else the shape alone.
 */
export function findPlayerTurn(messages: TurnMessage[], playerText?: string): TurnLayout {
  const shape = turnLayout(messages);
  const want = norm(playerText ?? '').slice(0, 80);
  if (!want) return shape;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (roleOf(m) !== 'user') continue;
    const got = norm(text(m));
    if (got.includes(want) || (got.length >= 20 && want.includes(got.slice(0, 80)))) return { ...shape, at: i };
  }
  return shape;
}

/** True when the turn notes can stay with the player's message: no preset blocks after it and little text. */
export function notesNear(messages: TurnMessage[], at: number, skip = -1, maxChars = 4000): boolean {
  let chars = 0;
  for (let i = at + 1; i < messages.length; i++) {
    if (i === skip) continue;
    const m = messages[i]!;
    if (roleOf(m) === 'user' || roleOf(m) === 'assistant') return false;
    chars += text(m).length;
  }
  return chars <= maxChars;
}
