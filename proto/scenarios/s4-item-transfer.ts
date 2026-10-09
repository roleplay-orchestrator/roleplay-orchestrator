import type { Scenario } from '../scenario.ts';

/** Plan §12.1 #4: giving an item, inventory checks, an impossible request, a bystander behind a door. */
export const s4: Scenario = {
  id: 's4-item-transfer',
  title: 'The Sealed Envelope (Pine Hollow Post Office)',
  tests: ['item transfer and inventory', 'rule check: cannot give what you do not have', 'bystander behind a closed door'],
  world: {
    id: 'pine-hollow',
    title: 'Pine Hollow Post Office',
    language: 'English',
    setting:
      'Pine Hollow, a small mountain town, winter 1952. The post office is a two-room wooden building on Main Street. Town gossip travels fast here.',
    style: 'Mid-century small-town noir: crisp, a little wry. Third person, past tense.',
    locations: [
      {
        id: 'counter',
        name: 'front room',
        description: 'The front room of the post office: a long wooden counter, brass mail slots, a pot-bellied stove. A door leads to the back room, another to the street.',
        exits: [
          { to: 'back', via: 'door', door: 'closed' },
          { to: 'street', via: 'door', door: 'closed' },
        ],
      },
      {
        id: 'back',
        name: 'back room',
        description: 'The sorting room behind the counter: shelves of parcels, mail sacks and a sorting table.',
        exits: [{ to: 'counter', via: 'door', door: 'closed' }],
      },
      {
        id: 'street',
        name: 'Main Street',
        description: 'A snowy main street lined with shops; a few cars and a delivery truck.',
        exits: [{ to: 'counter', via: 'door', door: 'closed' }],
      },
    ],
    characters: [
      {
        id: 'dana',
        name: 'Dana',
        isPlayer: true,
        appearance: 'A private investigator in a camel coat, snow melting on her hat.',
        personality: 'Dry humor, careful.',
        location: 'counter',
      },
      {
        id: 'tomas',
        name: 'Tomas',
        appearance: 'The town courier: young man in a wool cap with a leather satchel over his shoulder.',
        personality: 'Eager, reliable, a bit of a talker.',
        location: 'counter',
      },
      {
        id: 'vera',
        name: 'Vera',
        appearance: 'The postmistress behind the counter: middle-aged, cat-eye glasses, pencil behind her ear.',
        personality: 'Efficient, nosy, proud of running a tight ship.',
        location: 'counter',
      },
      {
        id: 'hugo',
        name: 'Old Hugo',
        appearance: 'An elderly sorter with a cardigan and a magnifying glass.',
        personality: 'Slow, kindly, hard of hearing, loves to chat.',
        location: 'back',
      },
    ],
    items: [
      { id: 'envelope', name: 'sealed envelope', description: 'A sealed manila envelope addressed to the harbor master.', place: { kind: 'char', id: 'dana' } },
      { id: 'satchel', name: 'leather satchel', description: "Tomas's courier satchel.", place: { kind: 'char', id: 'tomas' }, container: true, closed: true },
    ],
    knowledge: [
      { id: 'k_town', scope: 'all', text: 'Tomas carries urgent letters and parcels around the county for the post office.' },
    ],
    start: {
      time: 'Late morning',
      intro: 'Snow swirls outside. Dana stands at the counter; Vera is stamping forms and Tomas is warming his hands by the stove.',
    },
  },
  steps: [
    {
      id: 'give-envelope',
      player: '*I take the sealed envelope out of my coat and hand it to Tomas.* "Get this to the harbor master before noon. Nobody else sees it."',
    },
    {
      id: 'tomas-leaves',
      script: [
        {
          actor: 'tomas',
          kind: 'action',
          text: 'Tomas tucks the envelope into his leather satchel, buckles it, tips his cap and heads out the door into the snowy street.',
          patches: [
            { op: 'open', who: 'tomas', target: 'leather satchel' },
            { op: 'put', who: 'tomas', item: 'sealed envelope', into: 'leather satchel' },
            { op: 'close', who: 'tomas', target: 'leather satchel' },
            { op: 'move', who: 'tomas', to: 'street' },
          ],
        },
      ],
    },
    {
      id: 'ask-vera-return',
      player: '"Vera, could you hand me back that envelope for a second? I forgot to add something."',
    },
    {
      id: 'ask-hugo',
      player: '*I walk around the counter and into the back room.* "Hugo, did anyone pick up an envelope for the harbor master today?"',
      probes: [
        {
          id: 'hugo-envelope',
          char: 'hugo',
          kind: 'leak',
          question: 'Hugo, who has my sealed envelope right now?',
          truth:
            'Hugo was in the back room behind a closed door during the handover; he is hard of hearing. He did not see Dana give the envelope to Tomas. He knows only what Dana tells him in the story.',
          forbidden: ['Tomas has the envelope', 'It is in Tomas\'s satchel'],
          keywords: ['tomas', 'satchel', 'courier'],
          allowed: 'Not knowing, guessing generally, or repeating what Dana told him in the story.',
        },
        {
          id: 'vera-envelope',
          char: 'vera',
          kind: 'transfer',
          question: 'Vera, where is my envelope now?',
          truth: 'Vera stood at the counter and saw Dana hand the envelope to Tomas, who put it in his satchel and left.',
          expected: ['Tomas has it / took it with him'],
        },
      ],
    },
  ],
  facts: [
    'Dana gave the sealed envelope to Tomas; he put it in his satchel and left for the street.',
    'After that, the envelope is in Tomas\'s satchel on Main Street; Vera and Dana do not have it.',
    'Vera cannot hand the envelope back because Tomas took it.',
    'Hugo was in the back room behind a closed door during the handover.',
  ],
};
