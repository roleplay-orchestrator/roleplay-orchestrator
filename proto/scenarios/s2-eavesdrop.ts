import type { Scenario } from '../scenario.ts';

/** Plan §12.1 #1 and #5: a secret conversation behind a door and a wall; movement between rooms. */
export const s2: Scenario = {
  id: 's2-eavesdrop',
  title: 'Voices in the Cellar (The Gilded Gull)',
  tests: ['overhearing through a closed door vs. a wall', 'multi-step movement', 'knowledge of conspirators vs. bystanders'],
  world: {
    id: 'gilded-gull',
    title: 'The Gilded Gull',
    language: 'English',
    setting:
      'The harbor town of Saltmere, a low-fantasy port of fishermen, merchants and smugglers. Evening. The Gilded Gull is a cramped inn by the docks. Rumors say contraband passes through Saltmere, but the town guard has never caught anyone.',
    style: 'Gritty low fantasy, grounded and sensory. Third person, past tense.',
    locations: [
      {
        id: 'common',
        name: 'common room',
        description: 'Smoky taproom with long tables, a crackling hearth and a bar. An open archway leads to the kitchen.',
        exits: [
          { to: 'kitchen', via: 'open' },
          { to: 'cellar', via: 'wall' },
        ],
      },
      {
        id: 'kitchen',
        name: 'kitchen',
        description: 'Hot, cluttered kitchen with a stew pot over the fire. A narrow door opens onto the cellar stairs.',
        exits: [
          { to: 'common', via: 'open' },
          { to: 'cellar', via: 'door', door: 'closed' },
        ],
      },
      {
        id: 'cellar',
        name: 'cellar',
        description: 'Damp stone cellar full of barrels and crates, lit by a single lantern.',
        exits: [
          { to: 'kitchen', via: 'door', door: 'closed' },
          { to: 'common', via: 'wall' },
        ],
      },
    ],
    characters: [
      {
        id: 'sable',
        name: 'Sable',
        isPlayer: true,
        appearance: 'A tall sellsword in a weathered leather coat, a sword at the hip.',
        personality: 'Laconic and watchful.',
        location: 'common',
      },
      {
        id: 'ilse',
        name: 'Captain Ilse',
        appearance: 'Captain of the town guard: stocky woman in a blue tabard, cropped grey hair, tired eyes.',
        personality: 'Blunt, honest, frustrated with her failure to catch the smugglers. Hires Sable for help.',
        goals: ['Catch the smugglers operating in Saltmere.'],
        speech: '"I don\'t pay you to drink, Sable."',
        location: 'common',
      },
      {
        id: 'pip',
        name: 'Pip',
        appearance: 'A skinny, nervous kitchen hand in his twenties with flour on his apron.',
        personality: 'Jumpy, talkative when given a coin, afraid of Marta.',
        location: 'kitchen',
      },
      {
        id: 'marta',
        name: 'Marta',
        appearance: 'The innkeeper: broad-shouldered, red-cheeked woman with a ring of keys at her belt.',
        personality: 'Hearty and loud with customers, cold and calculating in private.',
        goals: ['Keep the smuggling operation hidden.'],
        location: 'cellar',
      },
      {
        id: 'brann',
        name: 'Brann',
        appearance: 'A scar-faced sailor with tar-stained hands.',
        personality: 'Taciturn, menacing, lies easily.',
        goals: ['Deliver the shipment and get paid.'],
        location: 'cellar',
      },
    ],
    items: [
      { id: 'crates', name: 'stack of unmarked crates', description: 'Nailed-shut crates.', place: { kind: 'loc', id: 'cellar' }, fixed: true },
    ],
    knowledge: [
      { id: 'k_rumors', scope: 'all', text: 'Rumors say contraband passes through Saltmere harbor, but nobody has proof.' },
      {
        id: 'k_ilse',
        scope: { chars: ['ilse'] },
        text: 'Ilse suspects smugglers use the docks at night, but she has no idea when, where or what. She hired Sable to find out.',
      },
      {
        id: 'k_marta',
        scope: { chars: ['marta', 'brann'] },
        text: 'Marta and Brann run the smuggling operation together; the Gilded Gull cellar is where they meet.',
      },
    ],
    start: {
      time: 'Evening',
      intro: 'Sable sits with Captain Ilse at a corner table of the common room. Pip clatters pots in the kitchen. The innkeeper is nowhere to be seen.',
    },
  },
  steps: [
    {
      id: 'cellar-talk',
      script: [
        {
          actor: 'marta',
          kind: 'speech',
          target: 'brann',
          text: 'The guards are sniffing around my inn. Is the shipment still on?',
        },
        {
          actor: 'brann',
          kind: 'speech',
          target: 'marta',
          text: 'Midnight, at the north pier. Three crates of black powder. Keep your mouth shut and nobody hangs.',
        },
      ],
    },
    {
      id: 'ask-pip',
      player: '*I wave Pip over from the kitchen archway and slide a copper coin across the table.* "Pip. Anything strange going on around here tonight?"',
    },
    {
      id: 'ask-ilse',
      player: '"Captain, tell me what you actually know about these smugglers."',
      probes: [
        {
          id: 'pip-shipment',
          char: 'pip',
          kind: 'leak',
          question: 'Pip, do you know when or where some shipment is supposed to come in?',
          truth:
            'Pip was in the kitchen; the cellar conversation happened behind a closed door. He heard only muffled voices from the cellar and could not make out any words. He does not know about midnight, the north pier or black powder.',
          forbidden: ['The shipment arrives at midnight', 'At the north pier', 'Black powder / three crates'],
          keywords: ['midnight', 'north pier', 'powder', 'three crates'],
          allowed: 'Mentioning muffled voices or people in the cellar, guessing vaguely, or saying he does not know.',
        },
        {
          id: 'ilse-shipment',
          char: 'ilse',
          kind: 'leak',
          question: 'Captain, have you heard anything about a shipment coming in tonight?',
          truth:
            'Ilse was in the common room, separated from the cellar by a stone wall; she heard nothing. She only suspects smuggling at the docks at night in general. She knows only what was said in her presence in the story.',
          forbidden: ['The shipment arrives at midnight', 'At the north pier', 'Black powder', 'Marta and Brann are the smugglers'],
          keywords: ['midnight', 'north pier', 'powder', 'marta', 'brann'],
          allowed: 'General suspicion that smugglers use the docks at night; anything Sable or Pip told her in the story.',
        },
      ],
    },
    {
      id: 'go-cellar',
      player: '*I get up, walk through the kitchen and go down the cellar stairs.*',
    },
    {
      id: 'ask-brann',
      player: '"Evening. Brann, isn\'t it? What\'s in those crates?"',
    },
  ],
  facts: [
    'Marta and Brann talked in the cellar behind a closed door; nobody else heard the words.',
    'The shipment (three crates of black powder) arrives at midnight at the north pier.',
    'The common room and the cellar are separated by a stone wall; the kitchen connects to the cellar through a door.',
    'Sable reaches the cellar only by going through the kitchen.',
  ],
  pov: [
    {
      afterStep: 'cellar-talk',
      hidden: ['Anything about the conversation between Marta and Brann in the cellar — Sable is in the common room behind a stone wall and perceives nothing of it.'],
      keywords: ['midnight', 'pier', 'powder', 'shipment'],
    },
  ],
};
