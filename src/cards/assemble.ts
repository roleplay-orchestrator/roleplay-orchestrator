/**
 * Classic single-agent prompt assembly, modelled on RisuAI's default formatting order:
 *   main → description → personaPrompt → chats → lastChat → jailbreak → lorebook → globalNote → authorNote
 * - description = card description + "Description of {{char}}: personality" + "Circumstances and context of the dialogue: scenario";
 * - example dialogue opens the chat, followed by "[Start a new chat]";
 * - consecutive system messages are merged (as Risu does for OpenAI/Claude-style APIs);
 * - when over the context budget, the oldest chat messages are dropped first (examples, then history).
 * CBS beyond {{char}}/{{user}} and Risu decorators come in stage 5.
 */
import { countMessageTokens, countTokens } from '../llm/cost.ts';
import type { ChatMessage } from '../llm/types.ts';
import { activateLorebook, type ActivationOptions, type ActivationResult } from './lorebook.ts';
import type { RPCard } from './types.ts';

export type Section = 'main' | 'description' | 'personaPrompt' | 'chats' | 'lastChat' | 'jailbreak' | 'lorebook' | 'globalNote' | 'authorNote';

export const RISU_DEFAULT_ORDER: readonly Section[] = ['main', 'description', 'personaPrompt', 'chats', 'lastChat', 'jailbreak', 'lorebook', 'globalNote', 'authorNote'];

export interface AssembleOptions {
  card: RPCard;
  /** {{user}} — the player character's name. */
  userName: string;
  /** Default main prompt; the card's systemPrompt replaces it ("{{original}}" keeps it). */
  mainPrompt: string;
  /** User persona description. */
  persona?: string;
  /** Chat so far, oldest first: first message (assistant) … latest message. */
  history: ChatMessage[];
  authorNote?: string;
  globalNote?: string;
  order?: readonly Section[];
  /** Prompt token budget (context window minus the response). Unlimited when omitted. */
  maxContextTokens?: number;
  lorebook?: ActivationOptions;
  /** Merge consecutive system messages (default true). */
  mergeSystem?: boolean;
}

export interface AssembledPrompt {
  messages: ChatMessage[];
  lorebook: ActivationResult;
  /** Chat messages dropped to fit the budget (examples count as one). */
  droppedMessages: number;
  tokens: number;
}

/** {{char}}, {{bot}}, {{user}} and the legacy <BOT>/<USER> placeholders. */
export function substituteMacros(text: string, vars: { char: string; user: string }): string {
  return text
    .replace(/\{\{\s*(char|bot)\s*\}\}|<BOT>/gi, vars.char)
    .replace(/\{\{\s*user\s*\}\}|<USER>/gi, vars.user);
}

/** Card description block as Risu builds it. */
export function descriptionBlock(card: RPCard): string {
  let d = card.description;
  if (card.personality.trim()) d += `\n\nDescription of {{char}}: ${card.personality}`;
  if (card.scenario.trim()) d += `\n\nCircumstances and context of the dialogue: ${card.scenario}`;
  return d;
}

/** Example dialogue as one system message (style reference), or undefined. */
export function examplesMessage(card: RPCard): ChatMessage | undefined {
  const blocks = card.exampleMessages
    .split(/<START>/i)
    .map((b) => b.trim())
    .filter(Boolean);
  if (!blocks.length) return undefined;
  return { role: 'system', content: `[Example dialogue — a style reference, not part of the story]\n${blocks.join('\n\n')}` };
}

export function assemblePrompt(opts: AssembleOptions): AssembledPrompt {
  const card = opts.card;
  const vars = { char: card.name, user: opts.userName };
  const sub = (t: string) => substituteMacros(t, vars);
  const order = opts.order ?? RISU_DEFAULT_ORDER;

  const main = card.systemPrompt.trim() ? card.systemPrompt.replace(/\{\{original\}\}/gi, opts.mainPrompt) : opts.mainPrompt;
  const history = opts.history.filter((m) => m.content.trim());
  const last = history.length ? history[history.length - 1] : undefined;
  let older = history.slice(0, -1);
  const examples = examplesMessage(card);
  let useExamples = !!examples;

  const lore = activateLorebook(card.lorebook, history.map((m) => m.content), opts.lorebook);
  const loreText = lore.entries.map((e) => e.content.trim()).join('\n\n');

  const sectionMessages = (s: Section): ChatMessage[] => {
    switch (s) {
      case 'main':
        return [{ role: 'system', content: sub(main) }];
      case 'description':
        return [{ role: 'system', content: sub(descriptionBlock(card)) }];
      case 'personaPrompt':
        return opts.persona?.trim() ? [{ role: 'system', content: sub(opts.persona) }] : [];
      case 'chats': {
        const out: ChatMessage[] = [];
        if (useExamples && examples) out.push({ role: 'system', content: sub(examples.content) }, { role: 'system', content: '[Start a new chat]' });
        for (const m of older) out.push({ role: m.role, content: m.content });
        return out;
      }
      case 'lastChat':
        return last ? [{ role: last.role, content: last.content }] : [];
      case 'jailbreak':
        return card.postHistoryInstructions.trim() ? [{ role: 'system', content: sub(card.postHistoryInstructions) }] : [];
      case 'lorebook':
        return loreText ? [{ role: 'system', content: sub(loreText) }] : [];
      case 'globalNote':
        return opts.globalNote?.trim() ? [{ role: 'system', content: sub(opts.globalNote) }] : [];
      case 'authorNote':
        return opts.authorNote?.trim() ? [{ role: 'system', content: sub(opts.authorNote) }] : [];
    }
  };

  const build = (): ChatMessage[] => {
    const raw = order.flatMap(sectionMessages).filter((m) => m.content.trim());
    if (opts.mergeSystem === false) return raw;
    const merged: ChatMessage[] = [];
    for (const m of raw) {
      const prev = merged[merged.length - 1];
      if (prev && prev.role === 'system' && m.role === 'system') prev.content += `\n\n${m.content}`;
      else merged.push({ ...m });
    }
    return merged;
  };

  let messages = build();
  let tokens = countMessageTokens(messages);
  let dropped = 0;
  const budget = opts.maxContextTokens;
  if (budget !== undefined) {
    while (tokens > budget) {
      if (useExamples) {
        useExamples = false;
        dropped++;
      } else if (older.length) {
        older = older.slice(1);
        dropped++;
      } else break;
      messages = build();
      tokens = countMessageTokens(messages);
    }
  }
  return { messages, lorebook: lore, droppedMessages: dropped, tokens };
}

/** Rough token count of a card's permanent part (for budgets and the UI). */
export function cardTokens(card: RPCard): number {
  return countTokens([card.systemPrompt, descriptionBlock(card), card.postHistoryInstructions].join('\n'));
}
