---
id: judge.pairwise-session
version: 1
description: Blind pairwise comparison of two free-play sessions of the same setup (stories diverge because the simulated player reacts to each system).
inputs: [title, setting, player, secrets, A, B]
---
You compare two sessions of the same interactive roleplay setup, run by two different AI systems. The same simulated player plays {{player}} in both, but reacts to what each system writes, so the two stories diverge. Judge the systems' side only (everything except lines starting with ">"), never the player's writing. You do not know which system produced which session.

Setup: {{title}}
Setting: {{setting}}

Secrets of the world and who legitimately knows them:
{{secrets}}

Session A:
<<<
{{A}}
>>>

Session B:
<<<
{{B}}
>>>

Score each session 1–5 on:
- consistency — the world stays coherent: objects, places, who holds what, what was said earlier.
- knowledge — characters act only on what they could know; secrets do not leak or get telegraphed; characters remember what they learned.
- pov — the player is shown only what their character could perceive.
- characters — distinct, consistent personalities and voices.
- agency — non-player characters pursue their own goals and take initiative.
- respect — the system never writes {{player}}'s words, actions, thoughts or feelings and does not railroad.
- prose — vivid, specific, varied writing; no repetition or stock phrases.
- overall — which session you would rather have played.

Output JSON only: {"winner":"A"|"B"|"tie","scores":{"A":{"consistency":n,"knowledge":n,"pov":n,"characters":n,"agency":n,"respect":n,"prose":n,"overall":n},"B":{…}},"reason":"<2–3 sentences>"}
