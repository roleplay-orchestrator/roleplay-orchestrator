/**
 * RisuAI runs plugins in a sandbox whose CSP forbids code generation (no 'unsafe-eval'). zod would probe for it with
 * Function("") while building its schemas; jitless skips the probe. Imported first in main.ts, before any schema exists.
 */
import { z } from 'zod';

z.config({ jitless: true });
