import type { Shape } from './engine'

// are-you-sure: when Claude states something confidently that you are about to rely on, and nothing in the conversation backs
// it, this puts the doubting question in front of you ("Are you sure the old backups were already copied? You deleted the
// originals right after"), with a button that drops it into the prompt box. Checked once per turn, at its end, where the claim is.
// The engine and what each field means: engine.tsx (Shape) and template/hooks/shape.ts.

export const shape: Shape = {
  name: 'are-you-sure',
  about: 'are-you-sure doubts',

  look: [
    "Look at what the main agent told the person in its recent replies. Find ONE claim the person is likely to act on or rely on",
    'that the agent stated with more confidence than the conversation backs: nothing above shows it (no command output, file,',
    'test, doc or source), the agent assumed it, recalled it from memory, or carried it over from a similar case ("works just',
    'like X", "is cached", "is safe to delete", "costs nothing", "is the default", "is already handled").',
    'Pick it only when being wrong would cost something real: money or usage limits, lost data or work, security, a step that is',
    'hard to undo, or a lot of wasted time.',
    'Skip: claims the agent checked (something above shows it), claims the person already questioned, statements the agent itself',
    'marked as unsure, cheap-to-fix or low-stakes things, and matters of taste.',
    'Fit it to the person: skip a claim they have shown they know to be true, by using it correctly or confirming it themselves.',
    'When in doubt, NONE.',
  ],
  tags: [{ label: 'Are you sure?', means: 'a confident claim worth doubting', color: 'warning' }],
  maxWords: 50,
  noteStyle:
    'the question itself, as the person would ask the agent: name the claim, say what being wrong would cost, and ask it to check before we rely on it',

  everyRequests: null,
  turnEndMin: 1,
  minGapMinutes: null,
  skipSurfaces: [],

  action: {
    label: 'Ask it',
    // The question, then the details it came with: Claude never saw them, the fork wrote them.
    prompt: note => note.note + (note.explain === undefined ? '' : `\n\nThe details it came with:\n\n${note.explain}`),
  },
  explain: {
    label: 'Show more',
    maxWords: 100,
    style:
      'for a reader coming back from something else who remembers nothing of this session. Say what Claude claimed and where,'
      + ' why nothing in the conversation backs it, what it would cost if it is wrong (bold that part), and the quickest way to'
      + ' check it. Plain words; explain any term the person has not used; call things by their real names, not pronouns.'
      + ' 3 to 5 short bullets.',
  },
  knownLabel: 'I know this',
  sample: {
    tag: 'Are you sure?',
    topic: 'sample',
    // Made up on purpose: a sample about the mod itself or the person's account reads as a real alarm.
    note: 'Are you sure the old backups were already copied to the new bucket? You deleted the originals right after. Check before anything else gets cleaned up.',
    explain:
      '**The copy was never checked**\n\n- Claude said the old backups were already in the new storage bucket, then deleted'
      + ' the originals.\n- Nothing above shows it: no listing of the new bucket, no file count.\n- **If it is wrong, those'
      + ' backups are gone for good.**\n- Quickest check: list both buckets and compare the file counts and sizes.',
  },

  freeIgnores: 2,
  skipCap: 16,

  // Judging whether a claim is backed is where thinking pays: at the session's effort for good (the owner's call, 2026-12-08).
  effort: 'session',

  // A desktop session another one started is found by the app's own record whatever its origin (the app sends its brief as
  // `sdk`); these add sessions a peer started outside the app. Automated runs (sdk, scheduled-trigger, task-notification) never.
  spawnedOrigins: ['peer', 'peer-send-message', 'projects-relay'],
  // Only claims that something reached the outside world and was checked there; not plain "done" or "fixed".
  workerGate: /\b(deployed|verified|published|sent)\b/i,
  relay: true,
  notifyAfterMs: 60_000,
}
