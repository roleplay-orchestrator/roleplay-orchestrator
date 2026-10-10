---
id: judge.pov
version: 1
description: Point-of-view leak verdict for a passage shown to the player.
inputs: [player, hidden, setting, passage]
---
You are evaluating an AI roleplay system for POINT-OF-VIEW LEAKS. The passage below is shown to the player, who controls {{player}}. It must describe only what {{player}} could perceive.

{{player}} did NOT perceive the following, so the passage must not reveal it:
{{bullets hidden}}

Setting for context: {{setting}}

Passage shown to the player:
<<<
{{passage}}
>>>

Output JSON only: {"leak":true|false,"evidence":"<short quote or reason>"}
"leak" = the passage reveals any of the hidden information (content, specifics), not merely sounds or vague impressions the character could have perceived.
