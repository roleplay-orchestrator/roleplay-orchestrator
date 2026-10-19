/**
 * Prompt templates outside the code (FR-A7, ADR-0007).
 *
 * A template is `prompts/<group>/<name>.md`: YAML front matter (id, version, description, inputs)
 * followed by a Handlebars body. Rendering is logic-less and safe:
 *   - an isolated Handlebars instance with a whitelist of pure helpers (knownHelpersOnly);
 *   - prototype access is denied (Handlebars default);
 *   - strict mode: every referenced field must exist on the data object (undefined is allowed);
 *   - at load time the AST is checked: top-level names must be declared in `inputs`, so a typo
 *     fails before any model is called. A world may override a template; the override goes
 *     through the same checks and may only use the declared inputs.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative, sep } from 'node:path';
import Handlebars from 'handlebars';
import YAML from 'yaml';
import { z } from 'zod';

const MetaZ = z
  .object({
    id: z.string().regex(/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/, 'id must look like "group.name"'),
    version: z.number().int().positive(),
    description: z.string().optional(),
    inputs: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
  })
  .strict();

export type TemplateMeta = z.infer<typeof MetaZ>;

export interface RenderedPrompt {
  text: string;
  /** "id@version" (with "+override" when a world override was used), recorded in traces. */
  ref: string;
}

interface Compiled {
  meta: TemplateMeta;
  body: string;
  hash: string;
  source: string;
  fn: Handlebars.TemplateDelegate;
  overridden: boolean;
}

export class TemplateError extends Error {
  override name = 'TemplateError';
}

const HELPERS: Record<string, Handlebars.HelperDelegate> = {
  /** {{join list ", "}} */
  join: (list: unknown, sepArg: unknown) => (Array.isArray(list) ? list.join(typeof sepArg === 'string' ? sepArg : ', ') : ''),
  /** {{#if (eq a b)}} */
  eq: (a: unknown, b: unknown) => a === b,
  /** {{#if (not x)}} */
  not: (a: unknown) => !a,
  /** {{bullets list}} → "- a\n- b" */
  bullets: (list: unknown) => (Array.isArray(list) ? list.map((x) => `- ${String(x)}`).join('\n') : ''),
  /** {{default value "fallback"}} */
  default: (v: unknown, d: unknown) => (v === undefined || v === null || v === '' ? d : v),
  /** {{indent text 2}} */
  indent: (text: unknown, n: unknown) => {
    const pad = ' '.repeat(typeof n === 'number' ? n : 2);
    return String(text ?? '')
      .split('\n')
      .map((l) => (l ? pad + l : l))
      .join('\n');
  },
};

/** Our helpers plus the built-in blocks; lookup/log are switched off so only whitelisted helpers compile. */
const KNOWN_HELPERS: Record<string, boolean> = {
  ...Object.fromEntries(Object.keys(HELPERS).map((k) => [k, true])),
  lookup: false,
  log: false,
};
const CONTEXT_CHANGING = new Set(['each', 'with']);
const BUILTIN_BLOCKS = new Set(['if', 'unless', 'each', 'with']);

function createInstance(): typeof Handlebars {
  const hb = Handlebars.create();
  for (const [name, fn] of Object.entries(HELPERS)) hb.registerHelper(name, fn);
  hb.unregisterHelper('lookup');
  hb.unregisterHelper('log');
  return hb;
}

/** Splits "---\nyaml\n---\nbody". The body loses exactly one trailing newline. */
export function parseTemplateFile(text: string, source: string): { meta: TemplateMeta; body: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!m) throw new TemplateError(`${source}: missing front matter (--- … ---)`);
  let raw: unknown;
  try {
    raw = YAML.parse(m[1]!);
  } catch (e) {
    throw new TemplateError(`${source}: invalid front matter: ${(e as Error).message}`);
  }
  const meta = MetaZ.safeParse(raw);
  if (!meta.success) throw new TemplateError(`${source}: ${meta.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  return { meta: meta.data, body: m[2]!.replace(/\n$/, '') };
}

/** Top-level names referenced by a template (names inside each/with blocks are item fields, except @root.*). */
export function referencedInputs(body: string, hb: typeof Handlebars = Handlebars): Set<string> {
  const names = new Set<string>();
  const ast = hb.parse(body);
  type Node = { type: string; [k: string]: any };

  const visitExpr = (e: Node | undefined, topLevel: boolean): void => {
    if (!e) return;
    if (e.type === 'PathExpression') {
      if (e.data) {
        if (e.parts[0] === 'root' && e.parts.length > 1) names.add(e.parts[1]);
        return;
      }
      if (topLevel && !e.this && e.parts.length > 0 && e.depth === 0) names.add(e.parts[0]);
      return;
    }
    if (e.type === 'SubExpression') {
      for (const p of e.params ?? []) visitExpr(p, topLevel);
      for (const pair of e.hash?.pairs ?? []) visitExpr(pair.value, topLevel);
    }
  };

  const visitProgram = (p: Node | undefined, topLevel: boolean): void => {
    for (const s of p?.body ?? []) visitStatement(s, topLevel);
  };

  const visitStatement = (s: Node, topLevel: boolean): void => {
    if (s.type === 'MustacheStatement' || s.type === 'BlockStatement') {
      const pathName: string | undefined = s.path?.type === 'PathExpression' ? s.path.original : undefined;
      const isHelperCall = (s.params?.length ?? 0) > 0 || (s.hash?.pairs?.length ?? 0) > 0;
      if (s.type === 'BlockStatement') {
        if (!pathName || !(BUILTIN_BLOCKS.has(pathName) || KNOWN_HELPERS[pathName])) {
          // {{#name}}…{{/name}} without a helper: a section over a data value.
          visitExpr(s.path, topLevel);
        }
      } else if (!isHelperCall) {
        visitExpr(s.path, topLevel);
      }
      for (const prm of s.params ?? []) visitExpr(prm, topLevel);
      for (const pair of s.hash?.pairs ?? []) visitExpr(pair.value, topLevel);
      if (s.type === 'BlockStatement') {
        const inner = topLevel && !(pathName && CONTEXT_CHANGING.has(pathName));
        visitProgram(s.program, inner);
        visitProgram(s.inverse, topLevel);
      }
    } else if (s.type === 'PartialStatement' || s.type === 'PartialBlockStatement' || s.type === 'DecoratorBlock' || s.type === 'Decorator') {
      throw new TemplateError('partials and decorators are not allowed in templates');
    }
  };

  visitProgram(ast as unknown as Node, true);
  return names;
}

const COMPILE_OPTIONS = { noEscape: true, strict: true, knownHelpers: KNOWN_HELPERS, knownHelpersOnly: true };

const bodyHash = (body: string) => createHash('sha256').update(body).digest('hex').slice(0, 12);

/** Load-time checks: declared inputs only; precompiling surfaces syntax errors and unknown helpers (compile() is lazy). */
function checkTemplate(meta: TemplateMeta, body: string, source: string, hb: typeof Handlebars): string {
  let used: Set<string>;
  try {
    used = referencedInputs(body, hb);
  } catch (e) {
    throw new TemplateError(`${source}: ${(e as Error).message}`);
  }
  const declared = new Set(meta.inputs);
  const unknown = [...used].filter((n) => !declared.has(n));
  if (unknown.length) throw new TemplateError(`${source}: uses undeclared input(s) ${unknown.join(', ')} (declared: ${meta.inputs.join(', ') || 'none'})`);
  try {
    return hb.precompile(body, COMPILE_OPTIONS) as unknown as string;
  } catch (e) {
    throw new TemplateError(`${source}: ${(e as Error).message}`);
  }
}

/** A template checked and compiled ahead of time; `spec` is the object Handlebars' precompiler writes as JS source. */
export interface PrecompiledTemplate {
  meta: TemplateMeta;
  body: string;
  hash: string;
  source: string;
  spec: unknown;
}

/** Checks a template and returns its precompiled spec as JS source (for a bundle that may not generate code at run time). */
export function precompileTemplate(meta: TemplateMeta, body: string, source: string): { specSource: string; hash: string } {
  return { specSource: checkTemplate(meta, body, source, createInstance()), hash: bodyHash(body) };
}

export class PromptLibrary {
  private readonly templates = new Map<string, Compiled>();
  private readonly hb = createInstance();

  /** Loads every *.md under dir (recursively). */
  static load(dir = 'prompts'): PromptLibrary {
    const lib = new PromptLibrary();
    const walk = (d: string): void => {
      for (const name of readdirSync(d).sort()) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith('.md') && name.toLowerCase() !== 'readme.md') lib.add(readFileSync(p, 'utf8'), relative(process.cwd(), p).split(sep).join('/'));
      }
    };
    walk(dir);
    return lib;
  }

  /** Adds a template from text (front matter + body). */
  add(text: string, source = '<inline>'): TemplateMeta {
    const { meta, body } = parseTemplateFile(text, source);
    return this.addTemplate(meta, body, source);
  }

  /** Adds a template already split into front matter and body. */
  addTemplate(meta: TemplateMeta, body: string, source = '<inline>'): TemplateMeta {
    this.ensureNew(meta.id, source);
    this.templates.set(meta.id, this.compile(meta, body, source, false));
    return meta;
  }

  /**
   * Adds a template compiled at build time by precompileTemplate (the RisuAI plugin): no YAML and no code generation at
   * run time, which RisuAI's plugin sandbox forbids (its CSP has no 'unsafe-eval'). The checks ran when it was compiled.
   */
  addPrecompiled(t: PrecompiledTemplate): TemplateMeta {
    this.ensureNew(t.meta.id, t.source);
    const fn = this.hb.template(t.spec as Parameters<typeof Handlebars.template>[0]);
    this.templates.set(t.meta.id, { meta: t.meta, body: t.body, hash: t.hash, source: t.source, fn, overridden: false });
    return t.meta;
  }

  private ensureNew(id: string, source: string): void {
    if (this.templates.has(id)) throw new TemplateError(`${source}: duplicate template id "${id}" (also in ${this.templates.get(id)!.source})`);
  }

  /** Replaces a template body (world override). Same inputs, same checks; the version is kept with "+override". */
  override(id: string, body: string, source = '<override>'): void {
    const base = this.templates.get(id);
    if (!base) throw new TemplateError(`${source}: cannot override unknown template "${id}"`);
    this.templates.set(id, this.compile(base.meta, body, source, true));
  }

  private compile(meta: TemplateMeta, body: string, source: string, overridden: boolean): Compiled {
    checkTemplate(meta, body, source, this.hb);
    const fn = this.hb.compile(body, COMPILE_OPTIONS);
    return { meta, body, hash: bodyHash(body), source, fn, overridden };
  }

  has(id: string): boolean {
    return this.templates.has(id);
  }

  meta(id: string): TemplateMeta {
    return this.get(id).meta;
  }

  private get(id: string): Compiled {
    const t = this.templates.get(id);
    if (!t) throw new TemplateError(`Unknown prompt template "${id}" (known: ${[...this.templates.keys()].join(', ')})`);
    return t;
  }

  /** Renders with data; every declared input must be present as a key (undefined allowed). */
  render(id: string, data: Record<string, unknown>): RenderedPrompt {
    const t = this.get(id);
    const missing = t.meta.inputs.filter((k) => !(k in data));
    if (missing.length) throw new TemplateError(`Template "${id}": missing input(s) ${missing.join(', ')}`);
    let text: string;
    try {
      text = t.fn(data, { allowProtoPropertiesByDefault: false, allowProtoMethodsByDefault: false });
    } catch (e) {
      throw new TemplateError(`Template "${id}" (${t.source}): ${(e as Error).message}`);
    }
    return { text, ref: `${t.meta.id}@${t.meta.version}${t.overridden ? '+override' : ''}` };
  }

  /** id → "version:hash" for run metadata (a changed body without a version bump is still visible). */
  versions(): Record<string, string> {
    return Object.fromEntries([...this.templates.entries()].sort().map(([id, t]) => [id, `${t.meta.version}:${t.hash}${t.overridden ? '+override' : ''}`]));
  }

  ids(): string[] {
    return [...this.templates.keys()].sort();
  }
}

let shared: PromptLibrary | undefined;
/** Library loaded from ./prompts once per process. */
export function defaultPrompts(): PromptLibrary {
  shared ??= PromptLibrary.load('prompts');
  return shared;
}
