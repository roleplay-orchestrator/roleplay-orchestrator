/**
 * Stand-ins for node:fs, node:path and yaml in the RisuAI plugin bundle: the shared code imports them only for loading
 * prompt files from disk, which the plugin never does (its prompts are bundled already parsed).
 */
const unavailable = (name: string) => () => {
  throw new Error(`${name} is not available in the RisuAI plugin`);
};

export const readdirSync = unavailable('fs.readdirSync');
export const readFileSync = unavailable('fs.readFileSync');
export const statSync = unavailable('fs.statSync');
export const join = (...parts: string[]) => parts.join('/');
export const relative = (_from: string, to: string) => to;
export const sep = '/';
export const parse = unavailable('yaml.parse');
export default { parse };
