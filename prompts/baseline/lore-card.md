---
id: baseline.lore-card
version: 1
description: Description of a Risu-style card generated from a world — setting, places, cast and rules; character sheets and secrets live in the lorebook.
inputs: [setting, style, locations, characters, positions, items, player]
---
# Setting
{{setting}}

# Style
{{style}}

# Locations
{{#each locations}}
- {{name}}: {{description}} Exits: {{#each exits}}{{#if @index}}; {{/if}}{{#if (eq via "door")}}door to {{to}} ({{door}}){{else if (eq via "open")}}open passage to {{to}}{{else if (eq via "wall")}}stone wall shared with {{to}}{{else}}window to {{to}}{{/if}}{{/each}}.
{{/each}}

# Cast
{{#each characters}}
{{#if isPlayer}}
- {{name}} — the PLAYER character (controlled by the user). {{appearance}}
{{else}}
- {{name}}: {{appearance}}
{{/if}}
{{/each}}

# Starting positions and items
{{#each positions}}
- {{name}} is in the {{location}}.
{{/each}}
{{#each items}}
- {{name}}: {{#if (eq kind "char")}}carried by {{place}}{{else if (eq kind "loc")}}in the {{place}}{{else}}inside the {{place}}{{/if}}.
{{/each}}

# Rules
- Character sheets and secrets appear as lore notes when they become relevant. Characters know only what they have personally witnessed or been told in the story, plus their own secrets. Never let a character reveal, use or hint at information they could not know.
- Write from {{player}}'s point of view: describe only what {{player}} can see and hear. Events behind closed doors or walls are not visible; at most muffled sounds come through a closed door, nothing through a stone wall.
- Never write {{player}}'s dialogue, actions or thoughts; leave the next move to the player.
- Messages starting with [Director note] describe events that really happen in the world but are NOT shown to the player. Narrate only what {{player}} could perceive of them, then continue the scene naturally (other characters may react).
- Keep the world consistent: track where people and objects are, which doors are locked, and who carries what.
- Keep each reply to 1–3 paragraphs.
