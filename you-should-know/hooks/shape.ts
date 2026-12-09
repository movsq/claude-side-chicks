import type { Shape } from './engine'

// you-should-know: flags one thing you or Claude might miss (a quiet decision, an unchecked claim, a side effect, something
// left out), in the band above the prompt. A desktop-app take on Claude Code's built-in You should know, which the terminal
// already has: sessions with a terminal attached are left to the built-in.
// The engine and what each field means: engine.tsx (Shape) and template/hooks/shape.ts.

export const shape: Shape = {
  name: 'you-should-know',
  about: 'you-should-know side notes',

  look: [
    'Decide whether there is ONE thing the person should understand about this session right now and is likely to miss: how a',
    'system, design or decision their work rests on actually behaves, a choice Claude made in passing, a result that may be off,',
    'or a cost or risk of what was just done.',
    'The bar is high. Missing it must cost them something concrete: money or usage, time, lost or wasted work, a wrong result, or',
    'a decision they are in the middle of. "They would understand it more deeply" is not enough: curious is not consequential.',
    'Fit it to the person. Skip what they have shown they know: they asked about it, answered it, or use its terms correctly. A',
    'sharp question can still rest on a wrong belief, and that is worth a note.',
    'Skip what the person is already discussing, what they asked about, and what was the main point of a reply. Something said',
    'only in passing, deep in a long reply or a long run of tool calls, still counts: people skim.',
    'The main agent is still working and may say it next. Flag only what is likely to stay unsaid or unread.',
    'Skip what the conversation does not back, trivia a senior engineer would shrug at (file layout, naming, how things are',
    'registered), style nits and generic advice. When in doubt, NONE.',
  ],
  tags: [
    {
      label: 'You should know',
      means: 'how something works that their work depends on; the default',
      color: 'suggestion',
    },
    {
      label: 'Heads up',
      means: "this session's work: a decision Claude made, something it left unsaid, or a result that may be off, where missing it costs something soon",
      color: 'warning',
    },
  ],
  maxWords: 35,
  noteStyle:
    'one or two plain sentences that give enough context to judge it cold: name the actual thing, use no term the agent coined, and say who decided it: we, Claude, or you',

  everyRequests: 18,
  turnEndMin: 12,
  minGapMinutes: 10,
  skipSurfaces: ['terminal'],

  action: {
    label: 'Discuss in chat',
    // The details go into the prompt too: the person read them before pressing, and Claude has never seen them — the fork
    // wrote them, in a reply of its own that the main thread knows nothing about.
    prompt: note =>
      `Tell me more about this side note, and whether we should act on it: "${note.note}"`
      + (note.explain === undefined ? '' : `\n\nThe details it came with:\n\n${note.explain}`),
  },
  explain: {
    label: 'Show more',
    maxWords: 120,
    style:
      'for a reader coming back from something else who remembers nothing of this session. Plain words; explain any term the'
      + ' person has not used; call things by their real names, not pronouns. Two plain sentences for a simple point, 3 to 6 short bullets'
      + ' for a complex one, bold for the one fact that matters most. Say where you are unsure.',
  },
  knownLabel: 'I know this',
  sample: {
    tag: 'Heads up',
    topic: 'sample',
    note: 'This is a sample note. Real ones flag something about the session you are likely to miss, in at most 35 words.',
    explain:
      '**Show more opens details the side check already wrote**\n\n- It costs nothing extra: they came with the note.'
      + '\n- **Discuss in chat** puts a question about the note, with these details, in your prompt box.\n- **Close** hides the note.'
      + ' **I know this**, on the first screen, hides the topic for the rest of the session.',
  },

  freeIgnores: 2,
  skipCap: 16,

  // On trial from 2026-12-08: was 'low'. It runs far more often than are-you-sure, so compare the checks' cost and notes
  // (/you-should-know shows the effort split) before keeping it.
  effort: 'session',

  // Across sessions: off here; are-you-sure has them (template/hooks/shape.ts says what each does).
  spawnedOrigins: [],
  workerGate: null,
  relay: false,
  notifyAfterMs: null,
}
