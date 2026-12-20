# Builds

Ready-to-import RisuAI plugins (plugin API 3.0). Each file is rebuilt byte-for-byte by `npm run plugin` at the git tag of the same version (`plugin-v0.1.1`, `plugin-v0.2.0`, `plugin-v0.3.0`); checksums are in `SHA256SUMS`.

| File | What it is | Use it? |
| --- | --- | --- |
| `roleplay_orchestrator-0.3.0.js` | The plugin, last version: 0.2.0 with the panel in English, Korean (한국어) and Russian (Русский) | Yes: this is the one to install |
| `roleplay_orchestrator-0.2.0.js` | Same features, English-only panel | Only to compare |
| `roleplay_orchestrator-0.1.1.js` | First version that works inside RisuAI's sandbox (desk, thought cutting, first-contact canon; no panel tabs, no trace) | Only to compare with 0.2.0 |
| `ro_probe-0.2.0.js` | Read-only probe: shows the RisuAI plugin API version, whether `runLLMModel` exists and how the last requests looked. Changes nothing | To check what your RisuAI or PocketRisu build supports |

0.1.0 is not provided: it fails on every turn in RisuAI (the sandbox forbids code generation from strings, and 0.1.0 compiled its prompt templates at run time).

## What the plugin can and cannot do

Audited on the files above:

- **No network access of its own.** RisuAI runs plugins in a sandboxed iframe with `connect-src 'none'`. The builds contain no `fetch`, `XMLHttpRequest`, `WebSocket` or `nativeFetch` calls.
- **No keys.** Models are called only through RisuAI's own `runLLMModel`, with the auxiliary (or main) model and key you configured in RisuAI. Your chat text goes to that provider, as it already does when you play.
- **No database writes.** Reads the current character, chat and lorebook. Stores its own data in RisuAI's plugin storage; 0.2.0 and later also keep a per-turn trace in device-local plugin storage (last 30 turns by default).
- **Asks before it acts.** RisuAI asks once whether the plugin may modify requests. Recent RisuAI and PocketRisu builds (from late October 2026) bind permissions to the plugin's code, so a new version asks again.

**Privacy note:** an exported trace (`Trace` tab → Download .jsonl) contains your chat text and, at the "Everything" level, full requests. Keys are masked, but do not publish traces you would not publish as chats.
