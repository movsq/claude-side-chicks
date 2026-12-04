import type { Shape } from './engine'

// you-should-know: flags one thing you or Claude might miss (a quiet decision, an unchecked claim, a side effect, something
// left out), in the band above the prompt. A desktop-app take on Claude Code's built-in You should know, which the terminal
// already has: sessions with a terminal attached are left to the built-in.
// The engine and what each field means: engine.tsx (Shape) and template/hooks/shape.ts.

export const shape: Shape = {
  name: 'you-should-know',
  about: 'you-should-know side notes',

  look: [
    'Decide whether there is ONE thing the person should know right now that they or the main agent might miss. Good candidates:',
    '- a quiet decision with real stakes that nobody stated plainly',
    '- an assumption that was never checked, or a claim stated as done or working that was not verified',
    '- a side effect, risk or cost of what was just done or proposed',
    '- something the person asked for that was left out, or an option dropped without a reason',
    'Skip: anything the conversation already discusses or the person clearly knows, style nits, generic advice, and anything the main',
    "agent's last message already says.",
  ],
  tags: [
    { label: 'Heads up', means: 'a risk or problem', color: 'warning' },
    { label: 'You should know', means: 'a fact or decision', color: 'suggestion' },
  ],
  maxWords: 60,
  noteStyle: 'plain and concrete; say who decided it: we, Claude, or you',

  everyRequests: 6,
  turnEndMin: 3,
  skipSurfaces: ['terminal'],

  action: {
    label: 'Explain',
    prompt: note => `Tell me more about this side note, and whether we should act on it: "${note.note}"`,
  },
  sample: {
    tag: 'Heads up',
    topic: 'sample',
    note: 'This is a sample note. Real ones flag a quiet decision, an unchecked claim or a side effect, in at most 60 words.',
  },

  clearAfterPrompts: 2,
  freeIgnores: 2,
  skipCap: 16,
}
