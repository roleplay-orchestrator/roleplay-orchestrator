/**
 * Tolerant JSON extraction from model output.
 *
 * Models wrap JSON in code fences, add prose before/after, leave trailing commas,
 * use smart quotes or emit several objects. We try a sequence of increasingly
 * aggressive repairs and return the first value that parses.
 */

export interface ExtractResult {
  value: unknown;
  /** Which strategy succeeded — useful in traces. */
  strategy: string;
}

const THINK_RE = /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi;

/** Removes inline reasoning blocks some providers put into `content`. */
export function stripThinking(text: string): { text: string; thinking?: string } {
  const blocks = text.match(THINK_RE);
  if (!blocks) {
    // Unclosed <think> at the start: everything up to the end is reasoning only if no closing tag.
    return { text };
  }
  return {
    text: text.replace(THINK_RE, '').trim(),
    thinking: blocks.map((b) => b.replace(/<\/?think(?:ing)?>/gi, '')).join('\n'),
  };
}

/** Finds the first balanced {...} or [...] block, respecting strings. */
export function findBalanced(text: string, start = 0): { begin: number; end: number } | null {
  let begin = -1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === '{' || c === '[') {
      begin = i;
      break;
    }
  }
  if (begin < 0) return null;
  const stack: string[] = [];
  let inString = false;
  let escape = false;
  for (let i = begin; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{' || c === '[') stack.push(c);
    else if (c === '}' || c === ']') {
      const open = stack.pop();
      if ((c === '}' && open !== '{') || (c === ']' && open !== '[')) return null;
      if (stack.length === 0) return { begin, end: i + 1 };
    }
  }
  return null;
}

function tryParse(s: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch {
    return { ok: false };
  }
}

/** Light-touch repairs that do not change meaning. */
export function repairJsonText(s: string): string {
  let out = s
    // smart quotes → straight quotes (only when used as JSON delimiters is hard to know; models rarely use them inside)
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    // trailing commas
    .replace(/,\s*([}\]])/g, '$1')
    // JS-style comments
    .replace(/^\s*\/\/.*$/gm, '');
  // Unescaped raw newlines inside strings → \n
  out = escapeNewlinesInStrings(out);
  return out;
}

function escapeNewlinesInStrings(s: string): string {
  let res = '';
  let inString = false;
  let escape = false;
  for (const c of s) {
    if (inString) {
      if (escape) {
        escape = false;
        res += c;
        continue;
      }
      if (c === '\\') {
        escape = true;
        res += c;
        continue;
      }
      if (c === '"') {
        inString = false;
        res += c;
        continue;
      }
      if (c === '\n') {
        res += '\\n';
        continue;
      }
      if (c === '\r') continue;
      if (c === '\t') {
        res += '\\t';
        continue;
      }
      res += c;
    } else {
      if (c === '"') inString = true;
      res += c;
    }
  }
  return res;
}

/**
 * Extracts a JSON value from model text. Returns null if nothing parses.
 */
export function extractJson(raw: string): ExtractResult | null {
  const { text } = stripThinking(raw);
  const trimmed = text.trim();

  // 1. Whole text
  let r = tryParse(trimmed);
  if (r.ok) return { value: r.value, strategy: 'direct' };

  // 2. Code fences ```json ... ```
  const fence = /```(?:json|JSON|javascript|js)?\s*\n?([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(trimmed))) {
    const body = m[1]!.trim();
    r = tryParse(body);
    if (r.ok) return { value: r.value, strategy: 'fence' };
    r = tryParse(repairJsonText(body));
    if (r.ok) return { value: r.value, strategy: 'fence+repair' };
  }

  // 3. First balanced block, then subsequent ones
  let pos = 0;
  for (let guard = 0; guard < 20; guard++) {
    const span = findBalanced(trimmed, pos);
    if (!span) break;
    const slice = trimmed.slice(span.begin, span.end);
    r = tryParse(slice);
    if (r.ok) return { value: r.value, strategy: 'balanced' };
    r = tryParse(repairJsonText(slice));
    if (r.ok) return { value: r.value, strategy: 'balanced+repair' };
    pos = span.begin + 1;
  }

  // 4. Repair the whole text and retry the balanced search (handles raw newlines breaking balance)
  const repaired = repairJsonText(trimmed);
  const span = findBalanced(repaired);
  if (span) {
    r = tryParse(repaired.slice(span.begin, span.end));
    if (r.ok) return { value: r.value, strategy: 'repair+balanced' };
  }

  // 5. Truncated output: try closing open brackets
  const open = trimmed.indexOf('{');
  if (open >= 0) {
    const closed = closeTruncated(repairJsonText(trimmed.slice(open)));
    if (closed) {
      r = tryParse(closed);
      if (r.ok) return { value: r.value, strategy: 'close-truncated' };
    }
  }
  return null;
}

/** Best-effort completion of a truncated JSON document. */
function closeTruncated(s: string): string | null {
  const stack: string[] = [];
  let inString = false;
  let escape = false;
  for (const c of s) {
    if (inString) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') stack.push('}');
    else if (c === '[') stack.push(']');
    else if (c === '}' || c === ']') stack.pop();
  }
  if (stack.length === 0 && !inString) return null;
  let out = s;
  if (inString) out += '"';
  out = out.replace(/,\s*$/, '');
  // Drop a dangling key without value: ,"key": or {"key":
  out = out.replace(/,?\s*"[^"]*"\s*:\s*$/, '');
  return out + stack.reverse().join('');
}
