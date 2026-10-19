/** Card macros a frontend substitutes before the model reads the card ({{char}}, {{user}}, <BOT>, <USER>). */
export function substituteMacros(text: string, vars: { char: string; user: string }): string {
  return text
    .replace(/\{\{\s*(char|bot)\s*\}\}|<BOT>/gi, vars.char)
    .replace(/\{\{\s*user\s*\}\}|<USER>/gi, vars.user);
}
