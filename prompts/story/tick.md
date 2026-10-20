---
id: story.tick
version: 1
description: The pace of the scene and what happened to each story thread this turn (docs/research/storylines.md) — a cheap call beside the desk, so the desk's cutting is untouched. Tension decides how hard a thread may press, never whether one is written.
inputs: [last, input, threads]
---
You watch the pace of an interactive roleplay for its game master. A human plays the user's character; an AI game master plays everyone else.

The game master's last passage:
<<<
{{last}}
>>>

The player's turn now:
<<<
{{input}}
>>>
{{#if threads}}

Story threads in play:
{{threads}}
{{/if}}

1. pace — the scene right now: "slack" (nothing is at stake, the scene repeats or drifts), "rising" (something is building), "peak" (a confrontation, a danger or a strong emotion right now), "after" (things just calmed after a peak).
{{#if threads}}
2. threads — for each thread above, by its id: "advanced" (the passage or the turn touched it or one of its signs), "resolved" (its question was answered), or "untouched".
{{/if}}

{{#if threads}}
Output JSON only: {"pace":"slack"|"rising"|"peak"|"after","threads":[{"id":"…","status":"advanced"|"resolved"|"untouched"}]}
{{else}}
Output JSON only: {"pace":"slack"|"rising"|"peak"|"after"}
{{/if}}
