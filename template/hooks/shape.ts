import type { Shape } from './engine'

// The part of the mod you shape. Start a new mod with `./new-mod <name>` at the repo root (it copies template/ and sets the
// name), then edit this file. engine.tsx is shared by every mod: leave it alone, or change template/'s and run ./sync-engine.
//
// The fork reads the whole conversation as Claude last sent it, at the effort `effort` picks, and answers NONE or one note.
// What it sees, in order: the engine's opening ("you are now a side reviewer … use no tools"), your `look` lines, the NONE rule, the JSON
// format built from `tags`, `maxWords` and `noteStyle`, and the topics it already flagged.

export const shape: Shape = {
  // Must match `name` in .claude-plugin/plugin.json. Also the slash command: /template.
  name: 'template',
  about: 'template side notes',

  // What to look for and what to skip. Be concrete: name the kinds of things worth a note, and what isn't.
  look: [
    'Decide whether there is ONE thing the person should know right now that they or the main agent might miss.',
    'Skip anything the conversation already discusses, style nits and generic advice.',
  ],

  // The label shown in the band before the note, what it means (told to the fork) and its colour. One tag is fine.
  // Colours: 'warning', 'suggestion', 'claude', 'success', 'error', 'remember', 'permission', 'planMode', … (ThemeKey).
  tags: [{ label: 'Side note', means: 'anything worth a look', color: 'suggestion' }],
  maxWords: 60,
  noteStyle: 'plain and concrete',

  // When it checks. Each check is one fork: mostly a cache read of the conversation, a few hundred tokens out.
  everyRequests: 12, // mid-turn, once 12 model requests ran since the last check, across turns (null = never mid-turn)
  turnEndMin: 6, // at turn end, when 6+ requests ran since the last check or in the turn itself (null = never at turn end)
  // A mid-turn check needs 10 minutes since the last check, and after 10 a turn end checks whatever is unchecked. Any number
  // of checks per turn (null = at most one per turn, no clock). Keep everyRequests above turnEndMin, or short turns pay for two
  // checks (mid-turn, then the end) where one would do.
  minGapMinutes: 10,
  skipSurfaces: [], // e.g. ['terminal'] to stay out of terminal sessions

  // The first button: what it puts in the prompt box (the person still sends it).
  action: {
    label: 'Explain',
    // Where the shape has an explainer, send it along: the person read it before pressing, and Claude has never seen it.
    prompt: note =>
      `Tell me more about this side note, and whether we should act on it: "${note.note}"`
      + (note.explain === undefined ? '' : `\n\nThe details it came with:\n\n${note.explain}`),
  },
  // An explainer the fork writes with the note, opened by a button in the band (no extra cost):
  // { label: 'Learn more', maxWords: 120, style: 'plain words, …' }. null = none.
  explain: null,
  // A button that hides the topic for the rest of the session, e.g. 'Know this already'. null = none.
  knownLabel: null,
  sample: { tag: 'Side note', topic: 'sample', note: 'This is a sample note, to check the look. Real ones come from the fork.' },

  freeIgnores: 2,
  skipCap: 16,

  // How hard the fork thinks. 'session': as hard as the main conversation. 'low': low effort where the model takes effort per
  // message (elsewhere the session's: another level would rewrite the cache). Low saves little: a fork's cost is mostly the
  // cache read of the conversation, and its output ~5% of it at low. Measured 2026-12-08 on 6 replayed are-you-sure checks:
  // the session's effort cost 6–25% more per check, took 8–22 s instead of 6–12 s, and found one sound note low missed.
  // The template stays at 'low' so engine.test.tsx covers that path in tests/run; the mods run at 'session'.
  effort: 'low',

  // Sessions nobody typed in are checked when the desktop app records another session as their parent, or when their first
  // prompt came from one of these origin kinds, e.g. ['peer', 'projects-relay'] for sessions a peer started. Never 'sdk',
  // 'scheduled-trigger' or 'task-notification': those are automated runs. `/template` lists the kinds this machine has seen.
  spawnedOrigins: [],
  // Check a subagent's final report when it matches, e.g. /\b(done|verified|deployed)\b/i. null = never.
  workerGate: null,
  // Also show notes from other sessions in the band of the session the person last typed in (or the one that started them).
  relay: false,
  // Native notification for a note found outside the session the person last typed in, after this many ms (dropped if they
  // come back to it first). null = never.
  notifyAfterMs: null,
}
