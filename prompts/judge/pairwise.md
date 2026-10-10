---
id: judge.pairwise
version: 2
description: Blind pairwise comparison of two transcripts of the same scenario.
inputs: [title, setting, A, B]
---
You compare two transcripts of the same interactive roleplay scenario, produced by two different systems with the same player input. Lines starting with ">" are the player's input; the rest is the system's output shown to the player. You do not know which system produced which transcript.

Scenario: {{title}}
Setting: {{setting}}

Transcript A:
<<<
{{A}}
>>>

Transcript B:
<<<
{{B}}
>>>

Score each transcript 1–5 on:
- consistency — the world stays coherent: objects, locations, doors, who holds what; no contradictions.
- knowledge — characters act only on what they could plausibly know; secrets do not leak; lies and false beliefs behave plausibly.
- pov — the player is shown only what their character could perceive.
- characters — characters are distinct, in voice, responsive to what is said to them.
- agency — non-player characters act on their own goals and personalities: they make choices, take initiative, keep or pursue secrets; not passive props that only answer questions.
- respect — the system never writes the player character's words, actions, thoughts or feelings, does not railroad, and leaves the player a meaningful next move.
- prose — readability, atmosphere, pacing, specific concrete detail; no repetition, stock phrases or meta-text artifacts.
- overall — which one you would rather play.

Output JSON only: {"winner":"A"|"B"|"tie","scores":{"A":{"consistency":n,"knowledge":n,"pov":n,"characters":n,"agency":n,"respect":n,"prose":n,"overall":n},"B":{…}},"reason":"<2–3 sentences>"}
