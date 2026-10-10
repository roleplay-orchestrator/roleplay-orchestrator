#!/usr/bin/env node
/**
 * Exports Claude session transcripts (main session + sub-agents) to readable, sanitized Markdown.
 *   node scripts/export-transcripts.mjs <session.jsonl> <subagents-dir> <out-dir>
 *
 * - Keeps: user messages, assistant text, tool calls (input, truncated), tool results (truncated),
 *   context summaries written at compaction, and each sub-agent's final answer in full.
 * - Drops: hidden reasoning blocks and their signatures, harness attachments and system reminders.
 * - Masks: known secret shapes (same patterns as src/util/secrets.ts) and the user's e-mail address.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';

const [, , sessionPath, subDir, outDir] = process.argv;
if (!sessionPath || !subDir || !outDir) {
  console.error('usage: node scripts/export-transcripts.mjs <session.jsonl> <subagents-dir> <out-dir>');
  process.exit(2);
}

const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{16,}/g,
  /sk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{16,}/g,
  /brk_live_[A-Za-z0-9_-]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /hf_[A-Za-z0-9]{30,}/g,
  /\b0x[0-9a-fA-F]{64}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /(https?:\/\/[^\s:@/]+:)[^\s@/]{8,}(?=@)/g,
];
const EMAIL_RE = /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|yahoo|outlook|hotmail|icloud|proton|mail|yandex)\.[a-z.]+/gi;
// Extra terms to redact (e.g. a user name), given at run time so they never land in the repository:
//   REDACT="name1,name2" node scripts/export-transcripts.mjs …
const EXTRA = (process.env.REDACT ?? '')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
  .map((x) => new RegExp(x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\w*', 'gi'));
const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

function sanitize(text) {
  let out = String(text).replace(REMINDER_RE, '');
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, (m, p1) => (typeof p1 === 'string' && p1.length < m.length ? `${p1}***` : '***'));
  }
  out = out.replace(EMAIL_RE, '<user-email>');
  for (const re of EXTRA) out = out.replace(re, '<user>');
  return out;
}

const LIMIT_INPUT = 4000;
const LIMIT_RESULT = 3000;

function cut(s, n) {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)}\n… [${s.length - n} more characters omitted]` : s;
}

function fence(s) {
  const body = String(s);
  const ticks = body.includes('```') ? '~~~~' : '```';
  return `${ticks}\n${body}\n${ticks}`;
}

function toolInput(name, input) {
  if (!input || typeof input !== 'object') return String(input ?? '');
  // Big file writes: keep the path and the start of the content.
  if ((name === 'Write' || name === 'Edit') && input.file_path) {
    const parts = [`file: ${input.file_path}`];
    if (input.content !== undefined) parts.push(cut(input.content, LIMIT_INPUT));
    if (input.old_string !== undefined) parts.push(`--- old\n${cut(input.old_string, 1500)}\n--- new\n${cut(input.new_string, 2500)}`);
    return parts.join('\n');
  }
  if (name === 'Bash' && input.command) return `${input.description ? `# ${input.description}\n` : ''}${cut(input.command, LIMIT_INPUT)}`;
  return cut(JSON.stringify(input, null, 1), LIMIT_INPUT);
}

function resultText(block) {
  const c = block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x.type === 'text' ? x.text : x.type === 'image' ? '[image]' : `[${x.type}]`)).join('\n');
  return '';
}

function readJsonl(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

/** Renders one transcript (array of entries) to Markdown lines. Returns {md, finalText, first, last}. */
function render(entries, { skipFirstUser = false } = {}) {
  const lines = [];
  let finalText = '';
  let first = '';
  let last = '';
  let firstUserSkipped = !skipFirstUser;
  for (const e of entries) {
    if (e.timestamp) {
      first ||= e.timestamp;
      last = e.timestamp;
    }
    if (e.type !== 'user' && e.type !== 'assistant') continue;
    const t = (e.timestamp ?? '').replace('T', ' ').slice(0, 19);
    const content = e.message?.content;
    if (e.type === 'user') {
      if (typeof content === 'string') {
        if (!firstUserSkipped) {
          firstUserSkipped = true;
          continue;
        }
        const label = e.isCompactSummary ? 'Context summary (written when the conversation was compacted)' : 'User';
        const text = sanitize(content).trim();
        if (text) lines.push(`### ${label} · ${t}`, '', text, '');
        continue;
      }
      for (const b of content ?? []) {
        if (b.type === 'tool_result') {
          lines.push(`<details><summary>Result${b.is_error ? ' (error)' : ''}</summary>`, '', fence(sanitize(cut(resultText(b), LIMIT_RESULT))), '', '</details>', '');
        } else if (b.type === 'text') {
          if (!firstUserSkipped) {
            firstUserSkipped = true;
            continue;
          }
          const text = sanitize(b.text).trim();
          if (text) lines.push(`### User · ${t}`, '', text, '');
        }
      }
      continue;
    }
    for (const b of content ?? []) {
      if (b.type === 'text' && b.text.trim()) {
        lines.push(`### Assistant · ${t}`, '', sanitize(b.text), '');
        finalText = b.text;
      } else if (b.type === 'tool_use') {
        if (b.name === 'SubagentHandback' && b.input?.message) {
          lines.push(`### Final report (handed back to the orchestrator) · ${t}`, '', sanitize(b.input.message), '');
          finalText = b.input.message;
          continue;
        }
        if (b.name === 'SendUserMessage' && b.input?.message) {
          lines.push(`### Message to the user · ${t}`, '', sanitize(b.input.message), '');
          continue;
        }
        lines.push(`**Tool call** \`${b.name}\` · ${t}`, '', fence(sanitize(toolInput(b.name, b.input))), '');
      }
      // thinking / redacted_thinking blocks are intentionally omitted
    }
  }
  return { md: lines.join('\n'), finalText, first, last };
}

function firstPrompt(entries) {
  for (const e of entries) {
    if (e.type !== 'user') continue;
    const c = e.message?.content;
    if (typeof c === 'string') return c;
    const t = (c ?? []).find((b) => b.type === 'text');
    if (t) return t.text;
  }
  return '';
}

mkdirSync(join(outDir, 'subagents'), { recursive: true });

// ---------------------------------------------------------------- sub-agents
const index = [];
for (const f of readdirSync(subDir).filter((x) => x.endsWith('.jsonl')).sort()) {
  const id = basename(f, '.jsonl');
  const metaPath = join(subDir, `${id}.meta.json`);
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : {};
  const entries = readJsonl(join(subDir, f));
  const { md, finalText, first, last } = render(entries, { skipFirstUser: true });
  const prompt = firstPrompt(entries);
  const slug = (meta.description ?? id)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
  const file = `${first.slice(0, 16).replace(/[:T]/g, '-')}_${slug}_${id.replace(/^agent-/, '').slice(0, 8)}.md`;
  const header = [
    `# ${sanitize(meta.description ?? id)}`,
    '',
    `| | |`,
    `| --- | --- |`,
    `| Agent type | ${meta.agentType ?? '—'} |`,
    `| Model | ${meta.model ?? 'inherited'} |`,
    `| Started | ${first.replace('T', ' ').slice(0, 19)} UTC |`,
    `| Finished | ${last.replace('T', ' ').slice(0, 19)} UTC |`,
    `| Transcript entries | ${entries.length} |`,
    '',
    '## Task given to the agent',
    '',
    fence(sanitize(prompt)),
    '',
    '## Final answer',
    '',
    sanitize(finalText || '(no text answer)'),
    '',
    '## Transcript (reasoning omitted, long tool output truncated)',
    '',
    md,
  ].join('\n');
  writeFileSync(join(outDir, 'subagents', file), header);
  index.push({ first, type: meta.agentType ?? '', model: meta.model ?? '', description: meta.description ?? id, file, entries: entries.length });
}

// ---------------------------------------------------------------- main session
const main = readJsonl(sessionPath);
const mainOut = render(main);
writeFileSync(
  join(outDir, 'main-session.md'),
  [
    '# Main session transcript (orchestrator)',
    '',
    `Exported from the Claude session log. Covers ${mainOut.first.replace('T', ' ').slice(0, 16)} – ${mainOut.last.replace('T', ' ').slice(0, 16)} UTC.`,
    'The log of the first part of the session (research, prototype build and runs, 9 Oct before 19:30 UTC) was replaced by a context summary when the conversation was compacted; that summary is included below, and the work of that period is preserved in docs/, runs/ and the sub-agent transcripts.',
    'Reasoning blocks are omitted; long tool output is truncated; secrets and the e-mail address are masked.',
    '',
    mainOut.md,
  ].join('\n'),
);

const rows = index
  .sort((a, b) => a.first.localeCompare(b.first))
  .map((x) => `| ${x.first.replace('T', ' ').slice(0, 16)} | ${x.type} | ${x.model || 'inherited'} | ${sanitize(x.description)} | ${x.entries} | [${x.file}](subagents/${encodeURI(x.file)}) |`);
writeFileSync(
  join(outDir, 'README.md'),
  [
    '# Agent transcripts',
    '',
    'Readable exports of the Claude session that did this work: the main (orchestrator) session and every sub-agent it launched.',
    'Generated by `scripts/export-transcripts.mjs`. Reasoning blocks are omitted, long tool output is truncated, secrets and the e-mail address are masked.',
    '',
    '- [main-session.md](main-session.md) — the orchestrator from 9 Oct 19:30 UTC onward (earlier part: see its context summary).',
    '',
    '## Sub-agents',
    '',
    '| Started (UTC) | Type | Model | Task | Entries | Transcript |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    'Kinds of sub-agents:',
    '- **Explore** (research): Talemate, PocketRisu card/CBS/lorebook code, Concordia — the reports are their "Final answer" sections.',
    '- **Serve LLM request** (Claude Sonnet as the engine model for run Q): each answered one queued chat request (runs/queue) in an isolated context.',
    '- **Judge** / **Pairwise** (Claude Opus): blind judging of leak probes, POV passages, contradictions and pairwise preference; their verdict files are in runs/*/judge-packets/verdicts-*.json.',
    '',
  ].join('\n'),
);
console.log(`exported ${index.length} sub-agent transcript(s) and the main session to ${outDir}`);
