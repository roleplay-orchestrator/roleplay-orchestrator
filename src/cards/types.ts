/**
 * Character card as the classic single-agent prompt sees it — the common subset of CCv3/CCv2 `data`
 * (and Risu's character), in camelCase. Stage 5 importers (Risu CHARX/.risum/JSON, CCv3, CCv2, PNG)
 * fill this structure; unknown fields stay in `extensions` untouched (FR-C2).
 */

export interface LorebookEntry {
  id?: string | number;
  /** Primary keys: the entry activates when any key appears in the scanned text. */
  keys: string[];
  /** With `selective`, at least one secondary key must also appear. */
  secondaryKeys?: string[];
  selective?: boolean;
  /** Always active. */
  constant?: boolean;
  content: string;
  enabled?: boolean;
  /** Lower first (CCv3 insertion_order). */
  insertionOrder?: number;
  /** Higher survives the token budget first (CCv3 priority). */
  priority?: number;
  caseSensitive?: boolean;
  /** Keys are regular expressions ("/pattern/flags" or bare pattern). */
  useRegex?: boolean;
  name?: string;
  comment?: string;
  extensions?: Record<string, unknown>;
}

export interface Lorebook {
  name?: string;
  /** How many recent messages are scanned for keys (default 4). */
  scanDepth?: number;
  /** Token budget for activated entries (default unlimited). */
  tokenBudget?: number;
  /** Activated entries' content is scanned for further keys. */
  recursiveScanning?: boolean;
  entries: LorebookEntry[];
  extensions?: Record<string, unknown>;
}

export interface RPCard {
  name: string;
  description: string;
  personality: string;
  scenario: string;
  firstMessage: string;
  alternateGreetings?: string[];
  /** Example dialogue (mes_example), "<START>"-separated blocks. */
  exampleMessages: string;
  /** Main prompt override (CCv3 system_prompt); "{{original}}" inserts the default main prompt. */
  systemPrompt: string;
  /** Post-history instructions (CCv3 post_history_instructions; Risu "jailbreak" slot). */
  postHistoryInstructions: string;
  creatorNotes?: string;
  lorebook?: Lorebook;
  /** Format-specific data kept as-is (extensions.risuai, depth_prompt, …). */
  extensions?: Record<string, unknown>;
}

export function emptyCard(name: string): RPCard {
  return {
    name,
    description: '',
    personality: '',
    scenario: '',
    firstMessage: '',
    exampleMessages: '',
    systemPrompt: '',
    postHistoryInstructions: '',
  };
}
