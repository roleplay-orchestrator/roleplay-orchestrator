/** Prompts bundled by plugin/build.ts: checked and precompiled at build time. */
declare module 'virtual:ro-prompts' {
  const templates: import('../../src/prompts/library.ts').PrecompiledTemplate[];
  export default templates;
}
