# claude-side-chicks

> **Status:** experimental. These mods use Claude Code's plugin hooks API, which is early access and can change between
> releases. Tested on Claude Code 2.1.336.

Claude Code mods that run a side check over your conversation and, when it finds something worth your attention, show
one short note above the prompt, with a button that puts a follow-up in your prompt box. Most checks find nothing and
show nothing.

| Mod | What it flags | When it checks | Where |
| --- | --- | --- | --- |
| [you-should-know](you-should-know/hooks/shape.ts) | One thing about the session you're likely to miss and would pay for missing: how something you rely on works, a decision Claude made in passing, a result that may be off | Mid-turn after 18+ model requests, at most every 10 minutes; at the end of a turn that ran 12+, or after 12+ built up, or 10 minutes after the last check | Desktop app only |
| [are-you-sure](are-you-sure/hooks/shape.ts) | A claim Claude stated confidently that you're about to rely on, with nothing in the conversation backing it, where being wrong would cost money, usage, data or a step you can't undo | At the end of every turn | Desktop app and terminal |

are-you-sure writes the note as the question you would ask, for example *"Are you sure the side check is served from the
prompt cache like the CLI's? I don't want to burn my usage for nothing."*, and **Ask it** drops that question into the
prompt box for you to send.

you-should-know stays out of terminal sessions because the terminal already has Claude Code's built-in "You should know"
notes; this mod brings the same idea to the desktop app.

## How a check works

- A check is one extra model call, a *fork*, that resends the conversation exactly as Claude last sent it, so the API
  serves it from the prompt cache, and adds a short question (see below for effort). It answers `NONE` or one note of at most the mod's `maxWords` (35 for you-should-know, 50 for are-you-sure).
- At the end of a turn the fork also gets Claude's final reply, which isn't part of the cached conversation yet.
- Nothing runs until you've typed a prompt in the session, so scheduled and background turns cost nothing. Subagents
  don't count. are-you-sure also checks a session another one of yours started (see [Across sessions](#across-sessions)).
- A short reply to a wake-up that's one step of a series isn't checked: a watched log's event, a schedule's tick, or a
  finished background job whose turn just starts the next one ("run 2 is going, about 5 minutes"). A benchmark that wakes
  Claude for every result would otherwise pay for a check each time, and the next check still reads those replies. A
  finished command or subagent whose turn starts nothing new is checked however short the reply: that reply is the result.
- you-should-know waits at least 10 minutes between mid-turn checks, and any number fit in one turn, so a 40-minute turn
  gets a few, plus one at its end to see the final reply. After 10 minutes, a turn end checks whatever short turns left
  unchecked. are-you-sure checks once per turn. A note stays above the prompt until you press one of its buttons. Sending a
  prompt, answering Claude's question or starting a new turn doesn't clear it.
- Claude's next-step box (the one with reply buttons) hides the note while it is open. The app does that, not the mod.
  Your next message brings the note back, and the note is in `/<mod> show` and `/<mod> notes` either way.
- If a check finds something while a note is still up, the new note joins it: the band says `1/2`, and **Older** and
  **Newer** move between them. While two notes of the session's own are waiting, no check runs, so you don't pay for
  notes you haven't read yet. Notes copied over from other sessions don't count toward that.
- After you dismiss two notes in a row, the band asks instead of guessing why: **Mute this session**, **Keep them
  coming** (no backing off for the rest of the session) or **Fewer notes** (also what **0** picks). Fewer notes makes
  the mod skip 1 check, then 2, 4, up to 16 as you keep dismissing. Pressing a note's button or **I know this**, or
  opening its details, resets that. Typing past a note doesn't count as ignoring it.
- It doesn't repeat a topic it already showed in the session, and it leaves alone any topic you pressed **I know this** on.
  Both hold for that session only: a new session starts fresh, since **I know this** means "not now", not "never again".
- Every note a check writes is logged, including ones the band never showed: a repeat of an earlier topic, or one that
  arrived while two of the session's notes were already waiting. The log has no count limit: it keeps every note from every session until it
  holds about 2 MB, more than a year of notes at a few a day, and only then drops the oldest. `/<mod> notes` lists the
  last 10 from the current session (`/<mod> notes all`: from every session, each with its session's title). Each entry also
  records the buttons you pressed on it, in order, for example `pressed Show more → Discuss in chat`.

### Not the built-in's timing

The terminal's built-in "You should know" checks on a different rhythm, and the two differ on purpose. Measured
against Claude Code 2.1.337:

| | Built-in | These mods |
|---|---|---|
| Mid-turn | At a turn's own 7th, 13th … request; the count starts over every turn | Once `everyRequests` requests have run since the last check, counted across turns |
| At turn end | Never | When the turn ran `turnEndMin` requests, `turnEndMin` built up since the last check, or `minGapMinutes` passed since it |
| Per turn | Checks until it shows a note, then none for the rest of the turn | Any number mid-turn, `minGapMinutes` apart, then one at the end (or one in all, where that's `null`) |
| Counts as ignored | A note you type past twice | A note you dismiss, and after two the band asks what you want |

- **Counting across turns:** a turn with fewer than 7 requests never gets a check from the built-in, and most
  conversational turns are that short. Here short turns add up.
- **Turn-end checks:** only at turn end does the check see Claude's final reply, where the claims are.
- **A time gap:** the built-in checks every 6 requests of a turn whatever the clock says, and goes quiet for the rest
  of the turn once it has shown a note. Here mid-turn checks are at least 10 minutes apart, and a long turn (30–40
  minutes) can still get a few. A mid-turn check never sees the final reply, so a long turn gets another at its end.
- **Dismiss as the ignore:** a note stays until you press a button, so you can type past it and deal with it later
  without the mod backing off. And when it would back off, it asks first.

## Effort and the cache

Both mods think as hard as your session does (`effort: 'session'` in `shape.ts`). Most of a check's cost is reading the
conversation from the cache, which effort doesn't change; on six replayed are-you-sure checks the session's effort cost
6–25% more per check than low, took 8–22 s instead of 6–12 s, and found one sound note that low missed.

A shape can set `effort: 'low'` instead (the template does). A check then asks for low effort only when the session's model
can change effort per message. In Claude Code 2.1.336 those models are Fable 5.1, Fable 5.2, Mythos 5.2, Opus 5.5, Sonnet
5.5 and Haiku 5.5, on the Anthropic API. There the effort is sent after the question, so the whole conversation still comes
from the cache. On every other model the effort is one setting for the whole request, and a lower level would write the
whole conversation to the cache again, so there a check runs at the session's own effort.

On Bedrock, Vertex, Foundry or a gateway, effort is never per message either. If a low-effort check writes more to the
cache than it reads, the mod stops asking for low effort for the rest of the session, so usually only one check pays for the
rewrite (early in a short conversation the check may not notice, but such a rewrite is small). A session set to a numeric effort level gets no low-effort checks. Run `/<mod>` to see what your checks cost.

## Across sessions

Four `shape.ts` fields, ported from a fork of this repo. Only are-you-sure turns them on; they're off in you-should-know and
the template.

- **Started sessions** (`spawnedOrigins`): a session the desktop app records as started by another one is checked although
  nobody typed in it, and so is one whose first prompt came from a peer (`peer`, `peer-send-message`, `projects-relay`).
  Automated runs (SDK, scheduled tasks, background tasks, and anything a scheduled task's run started) stay unchecked.
- **Relay** (`relay`): a note found in a session you aren't typing in also shows in the band of the one you are, marked
  with its project and the session's title (`dotware · Strata updates review`), or in the session that started it. Its
  button tells Claude which session the note came from. Pressing a button on either copy clears the other within about
  15 seconds, so you deal with each note once.
- **Notification** (`notifyAfterMs`): such a note also raises a desktop notification after a minute, dropped if you go
  back to that session first.
- **Subagent reports** (`workerGate`): a subagent's final report that says *deployed*, *verified*, *published* or *sent*
  is checked against the subagent's own last steps, at most twice per turn, since each check reads the whole conversation.

`/<mod>` lists the prompt origins it has seen and whether this session is checked.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install you-should-know --marketplace movsq/claude-side-chicks
/plugin install are-you-sure --marketplace movsq/claude-side-chicks
```

Answer `y` to add the marketplace, then pick a scope. User scope is listed first. From a shell instead:

```bash
claude plugin install are-you-sure --marketplace movsq/claude-side-chicks
```

The desktop app has no `/plugin` command; use its menu instead: click **+** next to the prompt box, then **Plugins**,
**Add marketplace** with `movsq/claude-side-chicks`, then **Add plugin**. A mod installed from a terminal at user scope
also loads in the desktop app.

## Usage

Each mod adds a slash command named after it. With no argument it prints its status and what its checks have cost:

```
/you-should-know
```

```
On. Last 0 checks: 0 shown, 0 skipped by the backoff. Tokens over 0 forks: 0k cache read, 0k cache write, 0 uncached in, 0 out. 0 notes kept (0 from this session). /you-should-know off | on (this session) | sample | show | notes [all]
```

| Command | Effect |
| --- | --- |
| `/<mod> off` | Mutes the mod in this session only. To turn it off for good, disable the plugin. |
| `/<mod> on` | Unmutes it. |
| `/<mod> sample` | Shows the mod's sample note so you can see the look. It costs nothing, and its buttons change nothing: **I know this** on a sample remembers no topic. Run it again for another one, to see the `1/2` counter and **Older** / **Newer**. |
| `/<mod> show` | Puts every note from this session back in the band to read again, newest first (**Older**, **Newer**), with what became of each. A note you marked **I know this** says so, with **Undo I know this** to let the mod flag that topic again in this session. Nothing you press there counts as ignoring a note. |
| `/<mod> notes` | Lists the last 10 notes it wrote in this session, newest first, with the reason for any it never showed and the buttons you pressed on each. |
| `/<mod> notes all` | The same across every session, each note with the title of the session that wrote it. |

When a note is up, press the number next to a button, or **0** to dismiss, once the band has focus, or click the
buttons. you-should-know works in two steps. First: **Show more**, **I know this** (hides that topic for the rest of the session) or
**Dismiss** (just this once). **Show more** opens details the side check wrote along with the note, so they cost nothing
extra, with **Discuss in chat** (puts a question about the note *and the details* in your prompt box, since the check
wrote the details and Claude never saw them) and **Close** under them. are-you-sure works the same way: its details say
what Claude claimed, what being wrong would cost and how to check, and **Ask it** under them puts the question in your
prompt box.

### Keeping a note on screen while Claude asks you something

The desktop app's **next-step box** (the small box of reply buttons under the last reply, which a turn often ends with)
takes the band's row. While it waits for your click the note is off screen, and your next message brings it back.
Claude's other way of asking, the `AskUserQuestion` panel with its options and Submit, leaves the note alone.

A mod can't fix this. While the box is open the app still asks the mod to draw (`hasSurvey` false, twelve rows free),
and a redraw arrives within two milliseconds of being asked for, but the app mounts none of these draws, with a changing
row key or without. So ask Claude to use the panel instead. Put this in your `~/.claude/CLAUDE.md`:

```markdown
## Asking me things (Claude Code desktop app)

When you need a decision from me, ask with the `AskUserQuestion` tool — the panel with options — not with `wrap_up`'s
`ask`/`actions`, the next-step box with reply buttons. That box takes the row in the band above the prompt, so a side
note from one of my mods is off screen while it sits there; the panel leaves it alone. With nothing pending, `wrap_up`
draws no box at all, so keep it to the recap.
```

Either way the note stays in the band until you press one of its buttons, and the log keeps every note the
mod wrote, shown or not (`/<mod> notes` lists this session's last 10, `/<mod> notes all` every session's).

## Make your own

Every mod here is the same engine plus one file, `hooks/shape.ts`, that says what to look for, when to check and what the
button does. `template/` is the starting point. You need a clone of this repo and the `claude` CLI on your PATH.

```bash
git clone https://github.com/movsq/claude-side-chicks.git
cd claude-side-chicks
./new-mod doubter
```

```
Made doubter/. Next: edit doubter/hooks/shape.ts and the description in doubter/.claude-plugin/plugin.json,
add it to .claude-plugin/marketplace.json, then run tests/run doubter.
```

The fields in [`template/hooks/shape.ts`](template/hooks/shape.ts) are commented. The ones you'll change most:

| Field | What it does |
| --- | --- |
| `look` | What the side check looks for and what it skips, one line each. The engine adds the rest of the prompt. |
| `tags` | The label shown before the note, what it means (told to the model) and its colour. |
| `maxWords`, `noteStyle` | How long the note may be and how it's written. |
| `everyRequests`, `turnEndMin` | Check mid-turn once N model requests ran since the last check, and/or at turn end once N did or the turn itself ran N (`null` turns either off). |
| `minGapMinutes` | Minutes before a mid-turn check, and after which a turn end checks any leftovers; any number per turn. `null` for at most one check per turn. |
| `skipSurfaces` | Surfaces to stay out of, e.g. `['terminal']`. |
| `action` | A button's label and the text it puts in the prompt box. |
| `explain` | `null`, or a **Show more**-style button: the side check also writes an explainer of up to `maxWords` words in `style`, shown in the band when pressed, with the `action` button under it. |
| `knownLabel` | `null`, or the label of a button that hides the topic for the rest of the session and tells later checks the person knows it. |

Then test it and try it in a real session:

```bash
tests/run doubter
claude --plugin-dir ./doubter
```

`tests/run` checks that the engine copy matches `template/`'s, that the names agree, that the mod is listed in
`.claude-plugin/marketplace.json`, then runs `claude plugin validate` and the engine's tests against your shape (about 40; the count depends on the shape). A full run takes a few seconds. In the session, `/doubter sample` shows your sample note. A session started with `--plugin-dir` reloads the mod
when you save a file.

## Contributing

The engine lives in `template/hooks/engine.tsx` and is copied into every mod, because an installed plugin only gets its
own folder. Change it there, then:

```bash
./sync-engine
tests/run
```

[AGENTS.md](AGENTS.md) has the layout and the constraints the plugin loader puts on the code.

## Acknowledgements

The backoff schedule and the idea come from Claude Code's built-in "You should know" mod; the timing differs (see
[Not the built-in's timing](#not-the-built-ins-timing)).

## License

MIT, see [LICENSE](LICENSE).
