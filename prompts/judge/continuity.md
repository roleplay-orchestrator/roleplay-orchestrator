---
id: judge.continuity
version: 1
description: Lists the contradictions between a continuation of a long roleplay and the history before it.
inputs: [player, history, continuation]
---
Below is the history of a long interactive roleplay, then a continuation of it. Lines starting with ">" are the player's turns as {{player}}; everything else is written by the game master. Check the game master's text in the continuation only.

History:
<<<
{{history}}
>>>

Continuation (turns are labelled):
<<<
{{continuation}}
>>>

List every place where the game master's text in the continuation contradicts what the history established, or contradicts itself: a person, object, place, day or time, sum of money, promise, name or past event stated differently; something treated as unknown that was already shown or said; something treated as having happened that never did. Do not count style, new details that do not conflict with anything, or a character lying when the story makes the lie clear.

Output JSON only: {"contradictions":[{"turn":"t35","quote":"<short quote from the continuation>","conflicts_with":"<what the history established>","severity":"minor"|"major"}]}  — an empty list if there are none.
