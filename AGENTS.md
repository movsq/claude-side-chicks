# claude-side-chicks

Claude Code mods (plugins of function hooks) that each run a fork of the cached conversation and show at most
one side note in the band above the prompt. Every mod shares one engine; a mod differs only in its `shape.ts`.

## Layout

```
.claude-plugin/marketplace.json   # makes the repo a marketplace: lists every mod except template/ by folder
template/                         # the mod to copy; loadable as is (name "template"), not listed in the marketplace
you-should-know/                  # flags one thing you or Claude might miss; desktop app only (skipSurfaces: terminal)
are-you-sure/                     # at turn end: a confident, unbacked claim with real stakes → the doubting question
<mod>/.claude-plugin/plugin.json  # name = folder name = shape.name = the slash command
<mod>/hooks/hooks.json            # { "modules": ["./register.tsx"] }
<mod>/hooks/register.tsx          # export const register: Register = on => hooks(on, shape)
<mod>/hooks/engine.tsx            # the engine: identical in every mod
<mod>/hooks/engine.test.tsx       # the engine's tests, run against that folder's shape: identical in every mod
<mod>/hooks/shape.ts              # the mod itself: look lines, tags, word limit, rhythm, skipped surfaces, button
new-mod                           # ./new-mod <name>: copies template/ to <name>/ and sets the name in both places
sync-engine                       # copies template/'s engine.tsx + engine.test.tsx into every mod
tests/run                         # the only test entry point
```

## Commands

```bash
tests/run                    # every mod: engine copies match template/'s, names agree, marketplace entry,
                             #   claude plugin validate (incl. type errors), claude plugin test; ~4 s for all three
tests/run are-you-sure       # one or more mods by folder name
./new-mod <name>             # then edit <name>/hooks/shape.ts, the description in plugin.json, and marketplace.json
./sync-engine                # after changing template/hooks/engine.tsx or engine.test.tsx
claude --plugin-dir ./<mod>  # try a mod in a real session (watched: saving reloads it)
                             #   then /<mod> sample shows the shape's sample note (no fork, free; again = one more, for the
                             #   1/2 counter and Older / Newer); /<mod> = status + token totals
```

Needs the `claude` CLI on PATH. The tests never call a model: `engine.test.tsx` stands in for the engine (fork, store,
surfaces, prompt box) through `claude-code/testing`.

## Changing things

- **Engine changes go in `template/hooks/` only**, then `./sync-engine`. `tests/run` fails while any copy differs. The
  copies exist because an installed plugin receives only its own folder: a mod can't import from a sibling or the root.
- **A new `Shape` field**: add it to the type in `engine.tsx`, give it a value in every `shape.ts` (template's with a
  comment saying what it does), and cover it in `engine.test.tsx` in a way that holds for any shape.
- **`engine.test.tsx` must pass for every shape**: derive expectations from `shape` (`N`, `TRIGGER`, `SURFACES`), never
  from one mod's values. A shape-specific test would need its own file in that mod.
- **Renaming a mod** touches the folder, `plugin.json` `name`, `shape.name` and `marketplace.json`; `tests/run` checks all four.
  A new name means a new `$.store`: shown topics and the backoff count start over for whoever has it installed.
- Bump `version` in a mod's `plugin.json` when its behaviour changes: installed copies pick up changes only through
  `claude plugin update` (a new version or commit), and the version is what users see.

## Design constraints (found by the module loader or validate refusing the code)

- `register` must be `export const register: Register = on => …` declared in `register.tsx` itself. A `register` built by
  a factory (`makeRegister(shape)`) is refused as "exported as something other than a const function".
- Every function that receives `$` must be a top-level function declaration (or a top-level const bound to one) in its
  file, or imported from the mod's own files. Closures inside `hooks()` that take `$` are refused; that is why
  `check`, `act`, `status` … take `(st, shape, $)` explicitly.
- No `import()` anywhere: a module holding one does not load. Files of the mod are imported with `import` declarations.
- The fork must send the main thread's prefix unchanged (`$.model.fork` with only a prompt and `effort`) so it is served
  from the prompt cache. Changing its system prompt or tools would make every check pay full input price. `shape.effort`
  `'session'` names no effort (the fork thinks like the main thread). `'low'` sends `effort: 'low'` only where
  `lowEffortKeepsCache(model)` (models with `per_turn_effort` in Claude Code's model table): elsewhere a level other than
  the session's rewrites the conversation into a cache entry of its own, so the fork names no effort there either. A
  low-effort fork that writes more than it reads (third-party provider, gateway) sets `lowEffortMissed` for the session.
  Update the regex when a new model gets `per_turn_effort`. The fork is never told to hurry: the prompt used to say "answer
  straight away, without thinking it over" wherever low effort wasn't possible, which saved little (a fork's output is ~5%
  of its cost; the rest is the cache read) and cost judgment. Removed 2026-12-08.
- Both mods run at `'session'`: are-you-sure for good, you-should-know on trial since 2026-12-08 (it checks far more
  often; compare cost and notes before keeping it). The template stays at `'low'` so `tests/run` covers that path. Each
  check logs its `effort` in `$.store` `checks`, and so does each note it writes in `notes` (`checks` keeps fewer
  entries, so a note couldn't be matched to its check for long); `/<mod>` shows the split, `/<mod> notes` each note's.
- A fork resends the main thread's *last request*, so it never holds that request's reply. At turn end the engine passes
  `turn.complete`'s `e.answer` in the prompt (`<last_reply>`), or every turn-end check would judge the turn without its
  final message. Mid-turn checks start at a request, before it is sent, so they lag one step behind (left as is).
- The fork's language comes from the person's own words: their first typed message that has some (`ownWords`: a slash command
  counts by what follows it, flags (`-x`, `--x`) left out, from three words on; 400 characters at most) goes into its prompt
  as `<their_messages>`. Only the first: a reply button clicked in the desktop app's next-step box arrives as a typed
  `composer` prompt with Claude's words in it, and no such button exists before the first reply. Instructions alone failed
  twice: "the language the person writes in", then "not the language of files, memory, names or tool output". In an English
  session full of Czech tool output and a Czech `MEMORY.md`, the hasty fork still wrote Czech.
- `turn.step` hooks are async generators (`async function* (…) { return yield* next(e) }`), the only form that loads there.
- Never hold up the person's prompt: the `prompt.submit` hook swallows its own errors, and checks run unawaited (`void … .catch`).

## Behaviour the tests pin

- `/<mod>` is registered `immediate`: typed mid-turn it runs at once instead of queueing behind the turn. Every answer it gives
  reads or sets the mod's own state only, so nothing in it may depend on where the turn is.
- No check before a typed prompt (`origin.kind` `composer` or `bridge`), so scheduled and background turns cost nothing,
  unless the shape watches started sessions (below).
- A wake-up that is one step of a series isn't checked at its end when its reply is under `WAKE_REPLY_MIN` (500) characters;
  its requests carry over. A step (`wakeOf`, `startsJob`): a Monitor event (`task-notification` whose summary starts
  `Monitor event:`), a `scheduled-trigger` (schedule, /loop), or a finished command or subagent (any other
  `task-notification`) whose turn starts the next background job: a main-loop `tool.call` to Bash or Agent with
  `run_in_background`, or to Monitor. A finished job whose turn starts nothing new is checked however short its reply (a
  chain's last step or a one-off: its reply is the result). A peer's message or a started session's `sdk` brief is a request,
  checked as usual. Only a prompt that starts its own turn (no `turnId`) sets what woke it, read at the turn's first request.
  Why: a benchmark watched with a Monitor woke the owner's dotware session 42 times, and are-you-sure (`turnEndMin` 1) forked
  at every one; Claude also chains one background command per run. Measured over the owner's transcripts (2026-12-09): 790 of
  831 Monitor replies under 500 characters; short replies to finished commands, 191 starting the next job and 151 not; to
  finished subagents, 13 of 312. A first cut skipped every short wake-up, subagents' too: workerGate had checked only 66 of
  those 312 reports, and never the main agent's own claims in its reply ("verified independently in my own clone").
- Subagent requests (`agentId` set) neither count nor trigger; aborted and refused turns don't check at their end.
- Across sessions (ported from a fork of this repo; are-you-sure only, all off in you-should-know and the template). A shape
  with all four fields off asks the desktop app nothing and behaves as before.
  - **Started sessions** (`spawnedOrigins` non-empty): a session nobody typed in is checked when the desktop app records
    another session as its parent (`get_session` `self` through `$.tool.call`: `parentSessionId`, not `detached`; the app
    sends a started session's brief as `sdk`), or its *first* prompt's origin is in `spawnedOrigins` and it is drawn on a
    person-facing surface (a started session nobody opened is drawn nowhere, so the parent record alone is enough). An
    automated session (`sdk` with no parent, `scheduled-trigger`, `task-notification`) stays unchecked even when a peer
    messages it later, and so does any session whose chain of parents reaches a scheduled task's run (`scheduledTaskId`).
  - **Relay** (`relay`): `$.store` `active` names the session the person last typed in. A note shown elsewhere goes to
    `inbox`, addressed (`to`) to the parent session when there is one, else to whoever is active. A session takes the notes
    addressed to it (typed prompts, turn ends and a 15 s poll: `poll`), and the unaddressed ones while active, and shows them
    marked with their project and the source session's title (`whence`, the title from `titleOf` at `spread`); their action
    names the source session. Taken notes join the band at once (no limit there, and they never count toward
    `OWN_WAITING_MAX`, so they can't stop this session's checks); they carry the source's `loggedAt`, so buttons pressed on them mark the source's log entry (`$.store` is shared). The same note then
    sits in two bands: a clearing press on either (`clearing`: Dismiss, Close, the action, the understood button) is on that
    entry, and the other session's next `poll` drops its copy (`dropHandled`), so one note never counts two ignores.
  - **Notification** (`notifyAfterMs`): a note shown while the person is active elsewhere raises `$.ui.notify`, held that
    long with `untilBack`.
  - **Subagent reports** (`workerGate`): a subagent's final report that matches is checked (trigger `worker`) with the report
    and its last 12 steps in the prompt. It stands outside the rhythm (no gap, no count, `lastCheckAt` untouched) and at most
    two run per main turn (`WORKER_CHECKS_PER_TURN`), since each forks the whole main conversation.
- Requests since the last check carry over between turns. `minGapMinutes` null: at most one check per turn. Else any number
  per turn, in wall-clock minutes (`$.clock.now()`). Mid-turn: `everyRequests`
  since the last check and `minGapMinutes` since it started; one that's too soon leaves the count alone, so the next request or
  turn end tries again. Turn end, any of: `turnEndMin` since the last check, `turnEndMin` in the turn itself (a mid-turn fork
  never sees the final reply), or `minGapMinutes` since the last check with anything unchecked (leftovers of short turns; no
  last check yet: the counts decide). A turn end that finds a check running (`pendingEnd`) decides once it's done.
  you-should-know: 18 mid-turn, 12 at turn end, 10 minutes (keep `everyRequests` above `turnEndMin`, or a turn of exactly
  `everyRequests` gets a mid-turn and an end check back to back). Raised from 12 / 6 on 2026-12-07: replayed on the owner's
  transcripts (dotware + sway-autotile, my-dots), 12 / 6 ran ~11 checks per active hour, 18 / 12 ~7.5–8 (the rules before
  that day's turn-end changes: ~6). Most turns are 1–5 requests; 30+ is 3–4%. The turn-end rules: the owner's call,
  2026-12-07. A clock without the time between a turn's requests (tools, prompts) shipped in 17798f2 and was dropped the same
  day: at 18 / 12 it changed ~3% of checks (the counts decide almost all), for code the tests couldn't fully reach.
- The test kit can't stage time passing inside a hook: `mock.clock`'s `advance` and `settle` wait, in real time, for a hook
  still running (a stub request that sleeps or awaits costs ~0.5–1 s each), and a test may not answer `clock.now` beside it.
- A note stays in the band until a button clears it (action, understood, Dismiss). Typed prompts never clear one: a click on an
  answer button under the agent's question submits a prompt like any other, and the note has to survive it.
- The band is a list with no limit: one note on screen, a `2/5` counter, Older / Newer to step (a new note joins at the end,
  so the person keeps reading the one they were on). No check starts while `OWN_WAITING_MAX` (2) of this session's own
  notes wait there (`ownWaiting`), so no fork is paid for while notes go unread. Relayed copies, samples and the question
  don't count. Until 2026-12-09 the band had 2 slots that both relayed and own notes filled, so two copies from other sessions
  stopped this session's checks; relayed notes beyond the slots queued and refilled each freed slot at once.
- Backoff: Dismiss is the ignore it counts (nothing else clears a note); after `freeIgnores` dismissed in a row, skip 1, 2, 4 …
  `skipCap` checks. The action, the understood button and opening the explainer reset it, and Close on an open explainer counts
  as neither. Back folds the explainer away (the note as at first); a Dismiss on a note whose explainer was ever opened counts
  as neither too.
- At `askAt` (`freeIgnores`, at least 1) dismissed in a row the band asks instead of guessing (an `isAsk` entry in front):
  Mute this session (as `/<mod> off`), Keep them coming (count reset, Dismiss counts nothing for the rest of the session) or
  Fewer notes, which 0 also picks (the count goes one past `askAt`, so the backoff starts and it doesn't ask again until a
  reset). The answer is written onto the dismissed note's log entry. Not asked when muted: the guess stands.
- The understood button means "I know, and don't need it now", not "I'll catch it myself every time" (the owner's call,
  2026-12-09). The press on the note's log entry is the record: for the rest of the session the topic is listed to the fork
  (`understood`) and a note on it is a `duplicate`. A new session starts without it.
- **The desktop app's next-step box takes the band's row, and no plugin can get it back.** That box (reply buttons, drawn under
  a reply once the turn ends) leaves the note off screen until the next prompt, when the app composes the band again and the
  note returns by itself. Measured 2026-12-07 by writing the band's props to `$.store`: while the box is open the engine still
  asks us to draw, with `hasSurvey` false (0 of 22 draws), `isCollapsed` undefined and `maxRows` 12, and a draw followed each
  logged `$.ui.invalidate('ui.render')` within 2 ms (two of three; the log ended at the third). The app mounted none of them.
  Tried and reverted: an invalidate at
  `turn.complete`; timed ones at 300 ms, 1 s and 2.5 s through `$.clock.after` (`setTimeout` is not in the plugin's type
  environment); a `key` on the row that changes each time, to force a fresh mount; and `$.ui.invalidate('ui.resolve')`, which
  `InvalidatableEventName` refuses. An `AskUserQuestion` panel leaves the row alone — only the next-step box takes it. Fix it
  in the app or not at all; from here it only burns round trips.
- Nothing is lost to that: the band still holds the note (only a button clears one) and `$.store`'s `notes` holds every note a
  fork wrote, so `/<mod> notes` reads back whatever the band was hiding.
- A real survey (`AbovePrompt`'s `hasSurvey`) takes the whole row, the built-in's way. Neither question UI sets it, so that
  branch has never been seen to run; a variant that kept the note's text under a survey was written and reverted untested.
- Every note a fork writes goes to `$.store` (`notes`: no count, oldest dropped past 2 Mi characters of JSON, `fit`;
  `$.store` refuses a store over 4 MiB, which would stop every write) with its outcome, `duplicate` and `stale` ones included: a note
  is never lost because the band didn't show it. `/<mod> notes` prints this session's last 10, newest first; `/<mod> notes all`
  every session's, each line naming its session. `$.store` is one file that every session shares, so each entry records
  `session` (`id`, and `title` when found). The title is in no API: `titleOf` takes the transcript's last `custom-title` row,
  else `agent-name`, from its last MiB (`$.session.info().transcriptPath`). Entries logged before that have no `session` and
  show under `all` only.
- `/<mod> show` draws this session's logged notes in the band (`st.review`) in place of the live ones, which wait untouched until
  Close. Opens on the newest; Older / Newer step; the explainer and the action as on a live note, no known button, no Dismiss.
  A note the person pressed the understood button on says so plainly, with an Undo that takes its topic off both of the
  session's lists, so a later check may flag it again. Only the action and Undo are written onto the entry; nothing there touches the backoff. `/<mod> off` closes it.
- Each button the person presses is written onto that note's entry (`did`, in order: the explainer's label, the understood
  label, `Back`, the action's label, `Dismiss` or `Close`), so the log says what became of a note, not only whether it reached the
  band. The band's note carries `loggedAt` to find its entry. `logNote` and `mark` rewrite the whole list, so both go through
  one queue (`inQueue(notesQueue, …)`), as do the backoff's read-modify-writes (`backoffQueue`: two quick Dismisses count two);
  two sessions writing in the same instant can still race. `/<mod> notes` prints local time.
- Buttons take the note they were drawn with (`Pinned`), not `st.band[st.at]`, and a second press on a note already gone does
  nothing. The tests can't stage a press on a stale drawing (`ui.press` presses the current one), so that part is unpinned.
- A sample is inert: no button on it resets or advances the backoff or touches the log (so nothing lands on `understood`).
  **I know this** on a sample used to put `"sample"` into `understood` for good.
- The action button's prompt gets the whole note, `explain` included (the shapes append it): the fork wrote the details in a
  reply of its own, so the main thread has never seen them.
- you-should-know's `look` rules borrow ideas from Claude Code's built-in You should know prompt, rewritten: never paste
  that prompt's text into this repo (it's Anthropic's, the repo is MIT).
- Shown topics (`known`) are this session's `shown` log entries, listed to the fork, and a repeat is dropped as `duplicate`.
  Both lists come from `sessionTopics` (the note log, filtered by session), so neither crosses sessions, as the built-in's
  default (its own lines only). Before 2026-12-09 both were global `$.store` keys (`known`, `understood`, last 40 each);
  those keys are no longer read.
- A prompt sent while a check runs doesn't drop its note: notes outlive prompts, and the fork is paid for. A note is `stale`
  only when `OWN_WAITING_MAX` of this session's notes came to wait meanwhile, `muted` when `/<mod> off` came in meanwhile. A shown one goes into the band with
  no await after the outcome is decided, so nothing slips in between.
