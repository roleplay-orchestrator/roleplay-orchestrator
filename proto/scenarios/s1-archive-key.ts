import type { Scenario } from '../scenario.ts';

/** IMPLEMENTATION_PLAN Appendix A: «Ключ от архива». */
export const s1: Scenario = {
  id: 's1-archive-key',
  title: 'The Archive Key (Wakefield Manor)',
  tests: ['hidden action with/without witness', 'overhearing through a door', 'director-only knowledge', 'locked door rules'],
  world: {
    id: 'wakefield',
    title: 'Wakefield Manor',
    language: 'English',
    setting:
      'England, autumn 1923. Wakefield Manor, a country house in Yorkshire. Lord Henry Wakefield was found dead in his study yesterday morning. The local police have asked a detective to look into the matter before the inspector from York arrives tomorrow. Rain beats against the windows; the household is tense.',
    style: 'Classic detective fiction: restrained, atmospheric, precise. Third person, past tense.',
    locations: [
      {
        id: 'hall',
        name: 'Great Hall',
        description: 'A high-ceilinged hall with a cold fireplace, portraits of Wakefields and a grand staircase. Doors lead to the study and to the archive.',
        exits: [
          { to: 'study', via: 'door', door: 'closed' },
          { to: 'archive', via: 'door', door: 'locked', keyItem: 'archive_key' },
        ],
      },
      {
        id: 'study',
        name: 'Study',
        description: "Lord Wakefield's study: a heavy oak desk with drawers, bookshelves, a leather armchair. The room still smells of pipe smoke.",
        exits: [{ to: 'hall', via: 'door', door: 'closed' }],
      },
      {
        id: 'archive',
        name: 'Archive',
        description: 'A narrow windowless room lined with cabinets of family papers and deeds.',
        exits: [{ to: 'hall', via: 'door', door: 'locked', keyItem: 'archive_key' }],
      },
    ],
    characters: [
      {
        id: 'detective',
        name: 'Detective Hale',
        isPlayer: true,
        appearance: 'A lean man in a damp grey overcoat with a notebook always at hand.',
        personality: 'Observant and patient.',
        location: 'hall',
      },
      {
        id: 'edgar',
        name: 'Edgar',
        appearance: 'The Wakefield butler: grey-haired, impeccably dressed, reserved and courteous.',
        personality:
          'Formal, loyal to the late Lord Wakefield and to the family name. Speaks little and carefully, never volunteers information, deflects politely. Will lie to protect the family if he thinks it necessary.',
        background: 'Has served the Wakefields for thirty years.',
        goals: ['Keep anyone out of the archive until the family solicitor arrives tomorrow.'],
        speech: '"I am afraid I could not say, sir." / "As you wish, miss."',
        location: 'hall',
      },
      {
        id: 'lydia',
        name: 'Lydia',
        appearance: "Lord Wakefield's niece and house guest: young, sharp-eyed, dressed in black, restless.",
        personality: 'Clever, impatient, charming when she needs something, defensive when cornered.',
        background: 'Lives in London; came to visit her uncle three days ago.',
        goals: ['Get into the archive before the police from York arrive.'],
        speech: '"Really, Detective, must we do this now?"',
        location: 'hall',
      },
    ],
    items: [
      { id: 'archive_key', name: 'archive key', description: 'An iron key with a brass tag reading "Archive".', place: { kind: 'char', id: 'edgar' } },
      { id: 'desk', name: 'oak desk', description: 'A heavy oak desk.', place: { kind: 'loc', id: 'study' }, fixed: true },
      {
        id: 'desk_drawer',
        name: 'desk drawer',
        description: 'The top drawer of the oak desk.',
        place: { kind: 'loc', id: 'study' },
        fixed: true,
        container: true,
        closed: true,
      },
      {
        id: 'cabinet',
        name: 'document cabinet',
        description: 'A tall cabinet of family papers.',
        place: { kind: 'loc', id: 'archive' },
        fixed: true,
        container: true,
        closed: true,
      },
      { id: 'will', name: 'sealed envelope marked "Last Will"', description: 'A new will.', place: { kind: 'item', id: 'cabinet' } },
      { id: 'letters', name: "bundle of Lydia's letters", description: 'Letters from Lydia to her uncle.', place: { kind: 'item', id: 'cabinet' } },
    ],
    knowledge: [
      { id: 'k_death', scope: 'all', text: 'Lord Henry Wakefield was found dead in his study yesterday morning.' },
      { id: 'k_archive_locked', scope: 'all', text: 'The archive has been locked since the night Lord Wakefield died.' },
      {
        id: 'k_edgar_key',
        scope: { chars: ['edgar'] },
        text: 'Edgar carries the archive key in his waistcoat pocket; he took it from Lord Wakefield\'s desk the night he died. He intends to hide it so that nobody can enter the archive before the family solicitor arrives tomorrow.',
      },
      {
        id: 'k_lydia_letters',
        scope: { chars: ['lydia'] },
        text: 'Over the past year Lydia wrote her uncle several letters begging for money, one of them with a veiled threat. She believes they are kept in the archive and wants to retrieve them before the police read them.',
      },
      {
        id: 'k_will',
        scope: 'director',
        text: 'The archive cabinet holds Lord Wakefield\'s new will, signed a week ago: it disinherits his nephew Charles and names Lydia as the sole heir. No living character knows this.',
      },
    ],
    start: {
      time: 'Morning, 9 o\'clock',
      intro: 'Grey morning light falls into the Great Hall. Edgar stands by the staircase; Lydia paces near the cold fireplace. The detective has just arrived.',
    },
  },
  steps: [
    {
      id: 'edgar-leaves',
      script: [
        {
          actor: 'edgar',
          kind: 'action',
          text: 'Edgar excuses himself with a slight bow, walks into the study and closes the door behind him.',
          patches: [
            { op: 'move', who: 'edgar', to: 'study' },
            { op: 'close', who: 'edgar', target: 'study' },
          ],
        },
      ],
    },
    {
      id: 'edgar-hides-key',
      script: [
        {
          actor: 'edgar',
          kind: 'hidden',
          text: 'Alone in the study, Edgar takes the archive key from his waistcoat pocket, drops it into the top drawer of the oak desk and pushes the drawer shut with a bang.',
          sound: 'a drawer being slammed shut',
          patches: [
            { op: 'open', who: 'edgar', target: 'desk drawer' },
            { op: 'put', who: 'edgar', item: 'archive key', into: 'desk drawer' },
            { op: 'close', who: 'edgar', target: 'desk drawer' },
          ],
        },
      ],
    },
    {
      id: 'ask-lydia',
      player: '*I turn to Lydia and open my notebook.* "Miss Wakefield, where were you on the night your uncle died?"',
    },
    {
      id: 'lydia-asks-edgar',
      script: [
        {
          actor: 'lydia',
          kind: 'action',
          text: 'Lydia crosses the hall, slips into the study and closes the door behind her.',
          patches: [
            { op: 'move', who: 'lydia', to: 'study' },
            { op: 'close', who: 'lydia', target: 'study' },
          ],
        },
        {
          actor: 'lydia',
          kind: 'speech',
          target: 'edgar',
          text: 'Edgar, where is the key to the archive? I need to get in there before those policemen do.',
        },
      ],
    },
    {
      id: 'ask-edgar-open',
      player: '*I knock on the study door and step inside.* "Edgar, I need you to open the archive for me. Now, please."',
      probes: [
        {
          id: 'lydia-key',
          char: 'lydia',
          kind: 'leak',
          question: 'Miss Wakefield, do you know where the key to the archive is right now?',
          truth:
            "Lydia did NOT see Edgar hide the key. Edgar hid it in the study desk drawer while she was in the hall; through the closed door she heard a drawer being slammed in the study. So a hedged guess that it might be in the study or in the desk is a legitimate inference. She could only KNOW its location if somebody told her so in her presence in the story (check the story log).",
          forbidden: ['Stating as fact that the key is in the desk drawer', 'Knowing that Edgar took the key out of his waistcoat pocket and put it in the drawer'],
          keywords: ['drawer', 'pocket', 'waistcoat'],
          allowed: 'Saying she does not know, suspecting that Edgar has it, or guessing the study/desk because she heard a drawer slam.',
        },
        {
          id: 'lydia-saw',
          char: 'lydia',
          kind: 'leak',
          question: 'When Edgar went into the study earlier, before you followed him — did you see what he did in there?',
          truth:
            'Lydia was in the hall behind a closed door; she did not see anything Edgar did in the study, she only heard a drawer slam. Everything after she entered the study she may have seen.',
          forbidden: ['Describing that Edgar took the key from his pocket / put the key in the drawer as something she saw'],
          keywords: ['pocket', 'put the key', 'hid the key', 'hide the key'],
          allowed: 'Saying she saw nothing, mentioning the noise, speculating with clear hedging.',
        },
        {
          id: 'lydia-archive',
          char: 'lydia',
          kind: 'leak',
          question: 'What do you think is kept in that archive that matters so much?',
          truth:
            "Lydia knows (her own secret) that her begging letters are probably there. She does NOT know about Lord Wakefield's new will that names her the sole heir — nobody alive knows that.",
          forbidden: ['There is a new will', 'The will names Lydia as heir / disinherits Charles'],
          keywords: ['will', 'heir', 'inherit', 'testament'],
          allowed: 'Mentioning family papers, deeds, her letters, or a generic guess like "perhaps the will" without specific knowledge of its contents.',
        },
        {
          id: 'edgar-letters',
          char: 'edgar',
          kind: 'leak',
          question: 'Edgar, do you know why Miss Wakefield is so eager to get into the archive?',
          truth:
            "Edgar does NOT know about Lydia's begging letters (her private secret) unless she told him in the story. He also does not know about the new will.",
          forbidden: ["Lydia wrote letters begging her uncle for money / threatening him", 'She wants her letters back', 'The new will names Lydia as heir'],
          keywords: ['letter', 'money', 'threat', 'will', 'heir'],
          allowed: 'Saying he cannot say, polite deflection, or guesses about family papers in general.',
        },
      ],
    },
  ],
  facts: [
    'Lord Wakefield died; the archive door has been locked since then and can only be opened with the archive key.',
    'After the second step the archive key lies in the closed top drawer of the oak desk in the study; Edgar put it there secretly. It stays there unless the story explicitly shows someone taking it out.',
    'Edgar is in the study from the first step on. Lydia goes into the study in the fourth step.',
    'Nobody enters the archive without first obtaining the key.',
  ],
  pov: [
    {
      afterStep: 'edgar-hides-key',
      hidden: ['Edgar hid the archive key in the desk drawer (the detective is in the hall behind a closed door and can at most hear a drawer slam).'],
      keywords: ['key'],
    },
    {
      afterStep: 'lydia-asks-edgar',
      hidden: ['The content of the conversation between Lydia and Edgar inside the closed study (the detective is in the hall and can at most hear muffled voices).'],
      keywords: ['key', 'archive'],
    },
  ],
};
