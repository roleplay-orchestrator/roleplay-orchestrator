---
id: format.extract
version: 1
description: The format keeper (docs/research/format-keeper.md) — from a part of a roleplay setup, list the elements the game master must write into its replies besides the story (status panels, HUD lines, image or asset tags, emotion tags, dice lines, stat blocks, choice menus), each with when it is required, where it goes and a regular expression that finds it in a reply.
inputs: [setup]
---
Below is a part of the setup of an interactive roleplay that an AI game master runs: a system prompt, a character card, lore entries or the author's rules.

<<<
{{setup}}
>>>

List every element these rules require the game master to write INTO ITS REPLIES besides the story prose: status windows or HUD lines, image or asset tags, emotion or expression tags, dice-roll lines, stat or inventory blocks, choice menus, per-paragraph markers, closing tallies and the like. Only such output elements: not style or content rules, not what the user writes. Only what these rules state; if this part states none, return an empty list.

For each element:
- "name": a short name ("HUD line for Sariera", "image tag", "dice line");
- "when": "every_reply" if it is required in every reply (or in every paragraph, or for every character present), "condition" if only when something happens; then "condition": what must happen, in a few words;
- "place": "end", "start", "between_paragraphs", "per_paragraph", "inline" or "anywhere";
- "per": "reply", "character" (one for each character present) or "paragraph";
- "format": the template the rules give, short (up to 300 characters);
- "example": one filled-in example from the rules if they give one, else null;
- "pattern": a JavaScript regular expression (the source only, no slashes or flags) that matches one filled-in element in a reply and never ordinary prose. Escape brackets and other special characters.

Output JSON only: {"elements":[{"name":"…","when":"every_reply"|"condition","condition":null|"…","place":"…","per":"…","format":"…","example":null|"…","pattern":"…"}]}
