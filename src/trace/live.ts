/**
 * Wires the live log to a tracer (docs/logging.md): the readable view of the trace, filtered by category, written
 * to the terminal (stderr) or to a file. The full trace (JSONL) is written by the tracer itself.
 * Settings: --log-show / RO_LOG_SHOW ("brief", "debug", "all", "off" or categories), --log-out / RO_LOG_OUT
 * ("stderr", "stdout", "none" or a file path).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Tracer } from './trace.ts';
import { PrettyLog, parseShow } from './pretty.ts';

export function attachLiveLog(tracer: Tracer, o: { show?: string; out?: string; fallbackShow?: string }): string {
  const show = parseShow(o.show ?? process.env.RO_LOG_SHOW, o.fallbackShow ?? 'brief');
  const out = o.out ?? process.env.RO_LOG_OUT ?? 'stderr';
  if (!show.size || out === 'none') return 'off';
  let write: (t: string) => void;
  let color = false;
  if (out === 'stderr' || out === 'stdout') {
    const stream = out === 'stderr' ? process.stderr : process.stdout;
    color = !!stream.isTTY && !process.env.NO_COLOR;
    write = (t) => stream.write(t);
  } else {
    mkdirSync(dirname(out), { recursive: true });
    write = (t) => appendFileSync(out, t);
  }
  tracer.on(new PrettyLog(write, { show, color }).listen);
  return `${[...show].join(',')} → ${out}`;
}
