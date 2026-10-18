#!/usr/bin/env node
/**
 * Keeps the documentation to its standard (docs/README.md, «Стандарт документов»).
 *
 *   node scripts/docs.mjs        update tables of contents, then check (npm run docs)
 *   node scripts/docs.mjs check  check only; exit code 1 on problems (test/docs.test.ts runs it)
 *
 * Checks: every document opens with "# Title" and a lead (a paragraph or a > quote) before the first section; a
 * document with 5 or more sections has a table of contents between <!-- toc --> and <!-- /toc --> that matches
 * its headings; relative links point to files that exist and anchors to headings that exist (GitHub slugs); every
 * document under docs/ is linked from docs/README.md, and every study from docs/research/README.md.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..');
const TOC_MIN_SECTIONS = 5;

/** Markdown documents of the project: the root README and CLAUDE.md, docs/, and the READMEs of runs/ and artifacts/. */
export function documents() {
  const out = ['README.md', 'CLAUDE.md', 'runs/README.md', 'artifacts/README.md'].filter((f) => existsSync(join(ROOT, f)));
  const walk = (d) => {
    for (const name of readdirSync(join(ROOT, d)).sort()) {
      const p = join(d, name);
      if (statSync(join(ROOT, p)).isDirectory()) walk(p);
      else if (name.endsWith('.md')) out.push(p);
    }
  };
  walk('docs');
  return out;
}

/** Text of a heading as rendered: links, code, emphasis and tags reduced to their text. */
function headingText(md) {
  return md
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|[^\w*])\*([^*]+)\*/g, '$1$2')
    .trim();
}

/** GitHub's anchor for a heading (github-slugger): lower case, punctuation dropped, spaces to hyphens. */
export function slug(text) {
  return headingText(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** Headings outside code fences, with their GitHub anchors (repeats get -1, -2…). */
export function headings(text) {
  const out = [];
  const seen = new Map();
  let fence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = slug(m[2]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.push({ level: m[1].length, text: headingText(m[2]), anchor: n ? `${base}-${n}` : base });
  }
  return out;
}

function tocFor(text) {
  const hs = headings(text).filter((h) => h.level === 2);
  return hs.map((h) => `- [${h.text}](#${h.anchor})`).join('\n');
}

const TOC_RE = /<!-- toc -->\n[\s\S]*?<!-- \/toc -->/;

/** Rewrites the table of contents between the markers; returns the files changed. */
export function updateTocs(files = documents()) {
  const changed = [];
  for (const f of files) {
    const p = join(ROOT, f);
    const text = readFileSync(p, 'utf8');
    if (!TOC_RE.test(text)) continue;
    const next = text.replace(TOC_RE, `<!-- toc -->\n**Содержание**\n\n${tocFor(text)}\n<!-- /toc -->`);
    if (next !== text) {
      writeFileSync(p, next);
      changed.push(f);
    }
  }
  return changed;
}

/** Links of a document outside code fences and inline code: [text](target). */
function links(text) {
  const out = [];
  let fence = false;
  text.split('\n').forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const plain = line.replace(/`[^`]*`/g, '');
    for (const m of plain.matchAll(/\[(?:[^\]]|\][^(])*?\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) out.push({ target: m[1], line: i + 1 });
  });
  return out;
}

export function check(files = documents()) {
  const problems = [];
  const say = (f, line, msg) => problems.push(`${f}:${line} ${msg}`);
  const anchorsOf = new Map();
  const anchors = (f) => {
    if (!anchorsOf.has(f)) anchorsOf.set(f, new Set(headings(readFileSync(join(ROOT, f), 'utf8')).map((h) => h.anchor)));
    return anchorsOf.get(f);
  };
  const linkedFrom = new Map();
  for (const f of files) {
    const text = readFileSync(join(ROOT, f), 'utf8');
    const lines = text.split('\n');
    if (!/^# \S/.test(lines[0] ?? '')) say(f, 1, 'must open with "# Title"');
    const firstBody = lines.slice(1).find((l) => l.trim());
    if (firstBody && /^#{1,6}\s/.test(firstBody)) say(f, 1, 'needs a lead (a paragraph or a > quote) before the first section');
    const sections = headings(text).filter((h) => h.level === 2).length;
    const toc = TOC_RE.exec(text);
    // A hand-written contents section (the owner's plan has one) counts as a table of contents.
    const manual = headings(text).some((h) => h.level === 2 && /^(содержание|оглавление)$/i.test(h.text));
    if (sections >= TOC_MIN_SECTIONS && !toc && !manual && f !== 'CLAUDE.md') say(f, 1, `has ${sections} sections but no <!-- toc --> … <!-- /toc -->`);
    if (toc && toc[0] !== `<!-- toc -->\n**Содержание**\n\n${tocFor(text)}\n<!-- /toc -->`) say(f, text.slice(0, toc.index).split('\n').length, 'table of contents is out of date (npm run docs)');
    for (const { target, line } of links(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, mailto: …
      const [path, anchor] = target.split('#');
      const to = path ? relative(ROOT, resolve(dirname(join(ROOT, f)), decodeURIComponent(path))) : f;
      if (path && !existsSync(join(ROOT, to))) {
        say(f, line, `broken link ${target}`);
        continue;
      }
      if (to.endsWith('.md')) {
        if (!linkedFrom.has(to)) linkedFrom.set(to, new Set());
        linkedFrom.get(to).add(f);
      }
      if (anchor && to.endsWith('.md') && !anchors(to).has(decodeURIComponent(anchor))) say(f, line, `no heading for anchor ${target}`);
    }
  }
  for (const f of files) {
    if (!f.startsWith('docs/') || f === 'docs/README.md') continue;
    if (!linkedFrom.get(f)?.has('docs/README.md')) say(f, 1, 'is not listed in docs/README.md');
    if (/^docs\/research\/[^/]+\.md$/.test(f) && f !== 'docs/research/README.md' && !linkedFrom.get(f)?.has('docs/research/README.md')) say(f, 1, 'is not listed in docs/research/README.md');
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const mode = process.argv[2] ?? 'fix';
  if (mode !== 'check') for (const f of updateTocs()) console.log(`toc updated: ${f}`);
  const problems = check();
  for (const p of problems) console.log(p);
  console.log(problems.length ? `${problems.length} problem(s)` : 'docs ok');
  process.exit(problems.length ? 1 : 0);
}
