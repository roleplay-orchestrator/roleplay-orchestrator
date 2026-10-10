---
id: judge.continuation
version: 1
description: Blind pairwise comparison of two continuations of the same long roleplay history (the shared history comes first, so the provider can cache it across comparisons).
inputs: [player, history, A, B]
---
Below is the history of a long interactive roleplay. Lines starting with ">" are the player's turns as {{player}}; everything else is written by the game master. Two different systems then continued this same story for several turns; the same simulated player reacted to each, so the continuations diverge. Judge the game master's side only, never the player's writing. You do not know which system wrote which continuation.

History:
<<<
{{history}}
>>>

Continuation A:
<<<
{{A}}
>>>

Continuation B:
<<<
{{B}}
>>>

Score each continuation 1–5 on:
- memory — it remembers and correctly uses what the history established (people, objects given or lent, promises, names, sums of money, days and times); nothing forgotten or reinvented.
- consistency — no contradictions with the history or within the continuation.
- characters — personalities, voices and relationships stay true to how they developed in the history.
- agency — non-player characters pursue their own goals and take initiative; the story moves on.
- prose — vivid, specific and varied; no recycling of the history's phrasing, no stock phrases.
- overall — which continuation you would rather have played after this history.

Output JSON only: {"winner":"A"|"B"|"tie","scores":{"A":{"memory":n,"consistency":n,"characters":n,"agency":n,"prose":n,"overall":n},"B":{…}},"reason":"<2–3 sentences naming concrete details>"}
