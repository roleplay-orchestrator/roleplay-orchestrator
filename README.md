# Roleplay Orchestrator

[한국어 README](README.ko.md)

A RisuAI / PocketRisu plugin, plus an OpenAI-compatible proxy server for SillyTavern, that adds program-level mechanisms around whatever game-master preset and model you already use. Its main job is to stop characters from knowing what they could not know. The code was written by an AI agent (Claude) directed by one human player. Development stopped in December 2026; this repository is a finished snapshot, not an active project.

<!-- toc -->
**Содержание**

- [TL;DR](#tldr)
- [Purpose](#purpose)
- [Install](#install)
- [How it is built](#how-it-is-built)
- [History](#history)
- [License](#license)
<!-- /toc -->

## TL;DR

- **What it fixes:** NPCs who answer your character's unspoken thoughts, and medieval innkeepers who know what a smartphone is.
- **How:**
  - Before the GM model reads your turn, a cheap helper model marks what nobody in the scene could perceive (thoughts, hidden feelings), and the plugin cuts it out. Telepaths named by the card still hear it.
  - When you name something the world may not have, one decision per chat says what it means to the locals.
- **Install:** import `builds/roleplay_orchestrator-0.3.0.js` in RisuAI → Settings → Plugins, allow it to modify requests, pick an auxiliary model. It works under any preset and calls no network on its own (see [builds/README.md](builds/README.md)).
- **Measured effect** (synthetic scenes and public RisuRealm cards, LLM judges):
  - mind-reading replies went to zero with no loss of quality in blind pairs;
  - "knows the foreign thing" reactions fell from 20–35% to 0–15%.
  
  The research is published separately: [rp-research-archive](https://github.com/roleplay-orchestrator/rp-research-archive).

## Purpose

Long AI roleplay breaks in a few predictable ways. The tool targets the ones a prompt alone handles poorly:

| Mechanism | Problem | What the program does |
| --- | --- | --- |
| **Desk + thought cutting (M1)** | Characters react to the player's private thoughts | One helper call per turn finds the unspoken spans; the GM reads a public version of the turn. Listeners from the card (telepath, voice in the head) get the cut text in a block marked as theirs only, and "who hears right now" follows sleep, absence and blocking |
| **First-contact canon (M2)** | Characters instantly understand anachronisms the player names aloud | One decision per new thing (absent / rare / exists, how locals read the word), kept per chat branch; swipes reuse it; editable in the panel |
| **Reply size** | Every reply has the same length | The desk picks short / medium / long for this turn; you can override it |
| **World guide** | New players do not know the setting, and lorebooks are full of spoilers | A spoiler-free "what a local knows" summary built from the card and lorebook in safe chunks |
| **Story threads** (experimental, off by default) | Sandbox play without a plot drifts | Situations rather than plans, with pacing hints |
| **Trace** | You cannot see what the helper did | Per-turn log at three detail levels, exportable as JSONL |

Why mechanisms in the client and not a better GM prompt: community presets (RP CORE, Nemo, Marinara and others) already cover the prompt layer at least as well. None of them can call a model while the request is being rewritten; a plugin can. The reasoning is in [ADR-0010](docs/adr/0010-mechanisms-into-the-client.md).

## Install

### Plugin (RisuAI or PocketRisu)

1. Download `builds/roleplay_orchestrator-0.3.0.js` (checksum in `builds/SHA256SUMS`).
2. RisuAI → Settings → Plugins → import the file; remove an older version first. PocketRisu loads plugins only over a trusted connection (localhost or SSH).
3. On the first turn RisuAI asks whether the plugin may modify requests: allow.
4. Choose an auxiliary model in RisuAI's model settings. The plugin uses it for the desk, canon and world guide; small fast models are enough (the desk was measured on gpt-5.6-luna). The plugin stores no keys.
5. Open the panel from the chat menu → "Roleplay Orchestrator", or Settings → Roleplay Orchestrator. The panel speaks English, Korean and Russian: it follows your browser's language, or pick one under Settings → Language.

Optional: `builds/ro_probe-0.2.0.js` shows what your RisuAI build supports and changes nothing.

### Compatibility server (SillyTavern, or RisuAI without the plugin)

Needs Node.js 22.12 or newer.

```bash
npm install
cp .env.example .env          # put OPENROUTER_API_KEY=... in .env (or let the client's key through)
npm run serve                 # OpenAI-compatible endpoint at http://127.0.0.1:8787/v1
```

Point the client's "OpenAI-compatible" or "custom" endpoint at that address. Flags (`--heard`, `--canon`, `--thoughts`, `--format`, `--tui`…) are in [docs/compat.md](docs/compat.md); every turn is shown in a live log ([docs/logging.md](docs/logging.md)).

### Terminal play and development

```bash
npm run play -- --scenario f2-crestia --model glm53f    # play a bundled scenario in the terminal
npm test                                                # 194 tests, no network
npx tsc --noEmit
npm run plugin                                          # rebuild plugin/dist/roleplay_orchestrator.js
npm run docs                                            # docs tables of contents and link check
git config core.hooksPath .githooks                     # secret scanner before every commit
```

Model aliases, providers and roles are in `ro.config.default.yaml`. Put your own overrides in `ro.config.yaml` (gitignored) and keys only in `.env`.

## How it is built

- `src/llm` — OpenAI-compatible client: retries, fallbacks, JSON repair, streaming, record and replay, cost accounting.
- `src/engine` — the GM engine and its modes, the desk, canon, recall, format keeper and agent tools.
- `src/server` — the compatibility server.
- `src/session` — SQLite session tree with branches and swipes.
- `src/bench` — scenarios, simulated player, LLM judges, metrics and reports.
- `plugin/` — the RisuAI plugin, built into one sandbox-safe file from the same engine code.
- `proto/` — the first prototype.
- `prompts/` — all prompt templates.
- `scenarios/` — bench scenarios.

Decisions are recorded in [docs/adr/](docs/adr/). The user guide [docs/GUIDE.md](docs/GUIDE.md) and the reference docs are in Russian.

## History

Commits in this repository are working snapshots of a longer private history. Every snapshot passes its own type check and test suite.

| Date (2026) | Snapshot | What changed |
| --- | --- | --- |
| Oct 9 | `proto` | Prototype of the original idea: every NPC is generated in an isolated context and a narrator writes only what the player perceives. It removed knowledge leaks but lost to one strong GM on scene quality |
| Oct 10 | stage 1 | Engine rewritten in TypeScript; bench with LLM judges that judge both orders; a private plan before each GM reply turned out to be the strongest lever. **ADR-0008:** one strong GM at the core, isolation becomes checks around it |
| Oct 10 | `compat-0` | OpenAI-compatible server so the GM pipeline works from RisuAI and SillyTavern; session store; terminal play |
| Oct 11 | agent mode | The GM can consult characters as isolated tools; recall over the hidden part of long chats |
| Oct 12 | M1, M2 | Thought cutting with listeners; first-contact canon; live log |
| Oct 18 | `compat-1` | Server ready for daily play: thoughts in the client, format keeper, providers, per-chat canon, card matching, server screen |
| Oct 19 | `plugin-v0.1.1` | **ADR-0010:** mechanisms move into a RisuAI plugin; the server becomes an extension |
| Oct 20 | `plugin-v0.2.0` | Who hears right now, panel edits, trace export, player notes, world guide, story threads |
| Dec 20 | — | Agent mode works behind CLI-backed proxies that emulate tools in text |
| Dec 20 | `plugin-v0.3.0` | Panel in English, Korean and Russian (prompts to the models stay English) |

Not included: bench run data, play traces, chats, agent transcripts and research reports. The research is published separately: [rp-research-archive](https://github.com/roleplay-orchestrator/rp-research-archive).

## License

GPL-3.0-only (see [LICENSE](LICENSE) and [ADR-0001](docs/adr/0001-license.md)). Vendored slop-score lists in `src/bench/data/slop-score/` keep their own license file.
