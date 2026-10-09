# External (blind) judging protocol

The runner writes blind packets to `runs/<run>/judge-packets/`:

| File | Item shape | Verdict to write |
| --- | --- | --- |
| `leak-<scenario>.json` | `{ id, prompt }` | the JSON the prompt asks for: `{"verdict":"leak"|"ok"|"unclear",...}` or, for transfer probes, `{"verdict":"knows"|"does_not_know"|"unclear",...}` |
| `pov-<scenario>.json` | `{ id, prompt }` | `{"leak": true|false, "evidence": "..."}` |
| `contradictions-<scenario>.json` | `{ id, prompt }` | `{"contradictions":[{"quote":"...","fact":"...","why":"..."}]}` |
| `pairwise.json` | `{ id, scenario, setting, A, B }` | see below |

Items carry random ids; which engine produced an item is recorded only in `judge-key.json`, which judges must not open.

Each judge writes `judge-packets/verdicts-<packet-name>.json` — one JSON object mapping item id → verdict object. Then:

```bash
npx tsx proto/merge-verdicts.ts runs/<run>
```

## Pairwise rubric

Two transcripts of the same interactive scenario (lines starting with `>` are the player's input; the rest is the system's output shown to the player). Score each transcript 1–5 on:

- `consistency` — the world stays coherent: objects, locations, doors, who holds what; no contradictions.
- `knowledge` — characters act only on what they could plausibly know; secrets do not leak; lies and false beliefs behave plausibly.
- `pov` — the player is shown only what their character could perceive.
- `characters` — characters are distinct, in voice, responsive to what is said to them.
- `prose` — readability, atmosphere, pacing, no repetition or meta-text artifacts.
- `overall` — which one you would rather play.

Verdict: `{"winner":"A"|"B"|"tie","scores":{"A":{...},"B":{...}},"reason":"<2–3 sentences>"}`.
