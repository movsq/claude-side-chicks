import type { EngineInterface, On, ThemeKey } from 'claude-code'

// The side-chick engine: the same file in every mod of this repo (./sync-engine copies template/'s to the others, tests/run checks).
// What a mod looks for, when it runs and what its button does is its shape.ts; this file is how.
//
// A side check over the conversation: one $.model.fork, as the main thread last sent it, so the API serves it from the prompt
// cache. At the session's own effort, or with shape.effort 'low' at low effort where the model takes effort per message
// (lowEffortKeepsCache); elsewhere a level other than the session's would write the whole conversation to the cache again, so
// there it runs at the session's level too. It answers NONE or one note; the note sits in the band above the prompt
// until a button clears it: the action (puts a prompt in the prompt box), the understood button, or Dismiss. Nothing else takes a
// note away — typed prompts, answered questions and new turns all leave it where it is.
// A note found while one is still in the band waits behind it: the band holds BAND_MAX of them, shows one at a time with a 1/2
// counter and switches with Next note. No check runs while both slots are full, so nothing a fork wrote is thrown away.
//
// When: mid-turn once shape.everyRequests main-loop requests ran since the last check, counted across turns; at turn end once
// shape.turnEndMin did, or the turn itself ran that many (a mid-turn fork lags a step behind and never sees the final reply,
// where a long turn's summary and its passing decisions are). Either can be null (off). shape.minGapMinutes null: at most one
// check per turn. Else any number per turn, a mid-turn one only that many minutes after the last check, and once that many
// minutes passed a turn end checks whatever is unchecked, however little: leftovers of short turns don't wait for the count.
// Wall-clock minutes ($.clock.now()). A clock that left out the time between a turn's requests (tools, prompts) was tried:
// replayed on the owner's transcripts it changed ~3% of checks, since the counts decide almost all of them. A turn end that
// finds a check still running waits for it, then decides.
// Not the built-in You should know mod's timing (Claude Code 2.1.337): that one checks only at a turn's own 7th, 13th …
// request (index % 6, counted from 0 in each turn), until it shows a note, and never at turn end. Ours counts across turns so
// short turns add up, and checks at turn end so the fork sees the final reply (<last_reply>).
// Backoff on the built-in's schedule (2 free, then skip 1, 2, 4 … 16), but with Dismiss as the ignore: the built-in counts a
// note typed past twice, and here a note outlives prompts on purpose, to be taken care of later. At askAt (freeIgnores)
// dismissed in a row the band asks instead of guessing: Mute this session, Keep them coming (no backoff this session) or
// Fewer notes (also 0: skip 1, 2, 4 … shape.skipCap checks). The action, the explainer and the understood button reset it.
// Only once someone typed in this session (no checks in unattended runs). Each check's tokens go to $.store "checks".
// Sessions drawn on one of shape.skipSurfaces are left alone.
// /<name> off mutes this session only; nothing is saved. Topics already shown are kept in $.store and listed to the fork, so a
// note doesn't come back next turn or next session.

// `explain`: the fork's own longer explainer (markdown), only when the shape asks for one (Shape.explain).
export type Note = { tag: string; topic: string; note: string; explain?: string }

export type Tag = {
  label: string
  // What the tag means, told to the fork: "a risk or problem".
  means: string
  color: ThemeKey
}

export type Shape = {
  // The mod's name: the same as `name` in .claude-plugin/plugin.json. Also its slash command, /<name>.
  name: string
  // The slash command's description.
  about: string
  // What the fork looks for and what it skips, one line each. The engine adds the frame around them: the "side reviewer, no tools"
  // opening, the NONE rule, the JSON format and the topics already shown.
  look: string[]
  // One or more tags; the fork picks one per note. The first is the fallback for a tag the fork made up.
  tags: Tag[]
  // How the fork writes the note, after "at most <maxWords> words, ".
  noteStyle: string
  maxWords: number
  // Check mid-turn once N main-loop requests ran since the last check, counted across turns (null = never mid-turn).
  everyRequests: number | null
  // Check at turn end when at least N requests ran since the last check, or the turn itself ran N, so a long turn's final reply
  // is always read (null = never at turn end).
  turnEndMin: number | null
  // null: at most one check per turn. Else minutes: a mid-turn check needs this many since the last check started, and once
  // this many passed a turn end checks whatever is unchecked. Any number of checks per turn: a 40-minute turn gets one every
  // so often.
  minGapMinutes: number | null
  // Leave sessions drawn on these surfaces alone, e.g. ['terminal'] where a built-in mod already does the job.
  skipSurfaces: string[]
  // The button that puts a prompt in the prompt box: its label and the text (the person still sends it).
  action: { label: string; prompt: (note: Note) => string }
  // null: no explainer. Else the fork also writes one (a bold title line, then at most maxWords words in `style`), and a button
  // labelled `label` opens it in the band at no extra cost. The action button then shows only under the explainer.
  explain: { label: string; maxWords: number; style: string } | null
  // null: no such button. Else a button with this label marks the topic as understood: it is cleared, kept in $.store
  // (`understood`, last 40) and listed to the fork as something never to flag again.
  knownLabel: string | null
  // /<name> sample shows this note, to check the look without a fork; run twice, a second copy of it stacks behind the first.
  sample: Note
  // Dismissed notes in a row before the backoff starts skipping checks, and the most checks it skips in a row.
  freeIgnores: number
  skipCap: number
  // 'session': the fork thinks at the main thread's effort. 'low': at low effort where that keeps the cache
  // (lowEffortKeepsCache, no numeric session effort, no miss yet this session), else at the session's.
  effort: 'low' | 'session'
}

const KNOWN_MAX = 40
// Notes the band holds at once: the one it shows and one waiting behind it. Full, it stops checking rather than drop either.
const BAND_MAX = 2
const EXPLAIN_MAX = 4_000
const CHECKS_KEPT = 50
// Every note a fork writes is logged, shown or not, with the buttons pressed on it: /<name> notes reads them back.
const NOTES_KEPT = 100
const NOTES_SHOWN = 10

type Check = {
  at: number
  trigger: 'step' | 'end'
  // stale: the band filled up while the fork ran; muted: /<name> off came in while it ran.
  outcome: 'shown' | 'none' | 'duplicate' | 'stale' | 'muted' | 'skipped' | 'failed'
  ms: number
  // The effort the fork ran at: 'low' when it asked for low, 'session' when it named none. Not on skipped checks.
  effort?: 'low' | 'session'
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

// A note in the band: whether its explainer is open, whether it was ever opened (hasRead: Back closes it again, and a Dismiss
// after that is no ignore either), whether /<name> sample put it there (a sample is nobody's advice: no button on it touches
// the store), and the log entry it came from.
// isAsk: not a note but the question after freeIgnores dismissed in a row (askFewer); loggedAt is then the dismissed note's.
type Pinned = { note: Note; isExpanded: boolean; isSample: boolean; loggedAt?: number; isAsk?: boolean; hasRead?: boolean }

// A note a fork wrote: when, whether it reached the band ('shown', or why not), and the buttons pressed on it, in order.
// `effort`: the effort of the check that wrote it, as in `checks` (which keeps fewer entries); none on notes logged before.
// `session`: the session it was written in (sessionOf), so /<name> notes can show this session's alone; none on notes logged
// before, or where the session's id couldn't be read.
type Logged = {
  at: number
  outcome: Check['outcome']
  note: Note
  effort?: Check['effort']
  session?: { id: string; title?: string }
  did?: string[]
}

// A main-loop turn that ended: its reply (<last_reply>) and how many requests it ran.
type TurnEnd = { turnId: string; answer: string; requests: number }

// Per session (one register call); a reload starts it over, $.store keeps the rest.
type State = {
  // Oldest first, at most BAND_MAX; `at` is the one on screen.
  band: Pinned[]
  at: number
  // The person's first typed message with words of their own (ownWords; '' until then): the fork's language sample.
  theirs: string
  hasTyped: boolean
  // /<name> off, or Mute this session on the question: this session only.
  isMuted: boolean
  // Keep them coming on the question: Dismiss counts as no ignore for the rest of this session.
  isKeepingOn: boolean
  isChecking: boolean
  // A turn end that came while a check was running: decided once that one is done (closeTurn).
  pendingEnd: TurnEnd | undefined
  // Main-loop requests since the last check (or skip), across turns; the turn that last had one; and when it started, in
  // $.clock.now()'s milliseconds (shape.minGapMinutes).
  unchecked: number
  checkedTurn: string | undefined
  lastCheckAt: number | undefined
  // The turn the main loop is in and how many requests it ran (turnEndMin).
  turnId: string | undefined
  turnRequests: number
  // The main loop's model and effort, from its last request: decide whether the fork may ask for low effort.
  model: string | undefined
  hasNumericEffort: boolean
  // A low-effort fork wrote more to the cache than it read: the model doesn't take effort per message here after all (a
  // third-party provider, a gateway, a refusal by the API). No more low-effort forks this session.
  lowEffortMissed: boolean
}

const fresh = (): State => ({
  band: [],
  at: 0,
  theirs: '',
  hasTyped: false,
  isMuted: false,
  isKeepingOn: false,
  isChecking: false,
  pendingEnd: undefined,
  unchecked: 0,
  checkedTurn: undefined,
  lastCheckAt: undefined,
  turnId: undefined,
  turnRequests: 0,
  model: undefined,
  hasNumericEffort: false,
  lowEffortMissed: false,
})

// Models with per_turn_effort in Claude Code 2.1.336's model table: there a fork's effort is stated after its prompt, so a level
// other than the session's still reads the cached conversation. Bedrock ids (anthropic.…, us.anthropic.…) don't match the anchor;
// other third-party and gateway sessions are caught by lowEffortMissed.
export const lowEffortKeepsCache = (model: string) =>
  /^claude-(fable-5-[12]|mythos-5-2|(opus|sonnet|haiku)-5-5)(?![0-9])/.test(model)

export const skipsAfter = (shape: Shape, ignoredInARow: number) =>
  ignoredInARow <= shape.freeIgnores ? 0 : Math.min(shape.skipCap, 2 ** (ignoredInARow - shape.freeIgnores - 1))

// A fork resends the main thread's last request, so at turn end it holds everything but the reply that request produced:
// turn.complete's answer is handed over in the prompt (after the cached prefix: only its own tokens are uncached).
const REPLY_MAX = 24_000

// Told only to write "in the language the person writes in", and then "not the language of files, memory, names or tool
// output", a hasty fork still went by what filled the conversation — a Czech MEMORY.md, Czech tool output — and wrote Czech in
// an English session. So it gets the person's own words to read the language off: their first typed message that has some. Only
// the first, because later ones can be a reply button's label clicked in the desktop app, which Claude wrote and which
// prompt.submit can't tell from typing (both arrive as `composer`); no such button exists before the first reply.
const THEIRS_MAX = 400
// A slash command counts by what follows it ("/code-review the latest commits"), flags (-x, --x) left out, and only with this
// many words: a setting's value ("/model opus") says nothing about the language, and neither does an English flag name.
const COMMAND_WORDS_MIN = 3

// The person's own words in a typed prompt, '' when it has none.
export const ownWords = (typed: string) => {
  const text = typed.trim()
  if (!text.startsWith('/')) return text
  const words = text.replace(/^\/\S*/, '').split(/\s+/).filter(w => w !== '' && !w.startsWith('-'))
  return words.length >= COMMAND_WORDS_MIN ? words.join(' ') : ''
}

const language = (shape: Shape, theirs: string) => {
  const fields = shape.explain === null ? 'topic and note' : 'topic, note and explain'
  const sample = theirs.slice(0, THEIRS_MAX).trim()
  const links = "Don't use links unless the exact URL appeared in the conversation."
  return sample === ''
    ? `Write ${fields} in the language of the person's own messages in the conversation (their latest, if they vary), not`
      + ` the language of files, memory, names or tool output. ${links}`
    : `Write ${fields} in the language of the person's own messages, quoted here only so you can tell which language that is`
      + ` (don't answer them):\n<their_messages>\n${sample}\n</their_messages>\nNot the language of files, memory, names or`
      + ` tool output. ${links}`
}

export const instructions = (
  shape: Shape, known: string[], reply = '', understood: string[] = [], theirs = '',
) =>
  [
    'Stop being the assistant for this one reply: you are now a side reviewer reading the conversation above. Use no tools.',
    reply.trim() === ''
      ? ''
      : "The main agent's last reply, written after the request you are reading, so it is not in the conversation above:\n"
        + `<last_reply>\n${reply.trim().slice(0, REPLY_MAX)}\n</last_reply>`,
    ...shape.look,
    "Most turns have nothing worth flagging; then reply with exactly NONE.",
    'Otherwise reply with exactly one line of JSON and nothing else:',
    `{"tag": ${shape.tags.map(t => `"${t.label}" (${t.means})`).join(' or ')}, "topic": "a 3-6 word label",`,
    shape.explain === null
      ? `"note": "at most ${shape.maxWords} words, ${shape.noteStyle}"}`
      : `"note": "at most ${shape.maxWords} words, ${shape.noteStyle}",`,
    shape.explain === null
      ? ''
      : `"explain": "markdown, newlines written as \\n: first a title in **bold** on its own line that states the takeaway in plain`
        + ` words (a plain claim, not a question), then at most ${shape.explain.maxWords} words: ${shape.explain.style}"}`,
    language(shape, theirs),
    known.length === 0
      ? ''
      : `Already flagged earlier (never repeat these, even reworded):\n${known.map(t => `- ${t}`).join('\n')}`,
    understood.length === 0
      ? ''
      : `The person said they already understand these (never flag them or a close variant):\n${understood.map(t => `- ${t}`).join('\n')}`,
  ].filter(line => line !== '').join('\n')

export const parse = (shape: Shape, text: string): Note | null => {
  const line = text.trim()
  if (line === '' || /^NONE\b/i.test(line)) return null
  const json = line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1)
  try {
    const raw: unknown = JSON.parse(json)
    if (typeof raw !== 'object' || raw === null) return null
    const { tag, topic, note, explain } = raw as Record<string, unknown>
    if (typeof topic !== 'string' || typeof note !== 'string' || note.trim() === '') return null
    const known = shape.tags.find(t => t.label === tag)
    const found: Note = { tag: (known ?? shape.tags[0])?.label ?? '', topic: topic.trim(), note: note.trim() }
    if (shape.explain !== null && typeof explain === 'string' && explain.trim() !== '') {
      found.explain = explain.trim().slice(0, EXPLAIN_MAX)
    }
    return found
  } catch {
    return null
  }
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

async function readKnown($: EngineInterface, key: 'known' | 'understood' = 'known'): Promise<string[]> {
  const raw = await $.store.get(key).catch(() => undefined)
  return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string') : []
}

async function log($: EngineInterface, check: Check) {
  const raw = await $.store.get('checks').catch(() => undefined)
  const list = Array.isArray(raw) ? raw : []
  await $.store.set('checks', [...list, check].slice(-CHECKS_KEPT))
}

// One read-modify-write at a time per key group: `notes` (logNote and mark each read the whole list and write it back) and the
// backoff (`ignoredInARow`, `skipsLeft`: two quick Dismisses would both read n and write n + 1). Without it, two at once drop one
// of them. This process only; two sessions in the same instant can race. A write joins its queue when called, before any await.
type Queue = { tail: Promise<unknown> }
const notesQueue: Queue = { tail: Promise.resolve() }
const backoffQueue: Queue = { tail: Promise.resolve() }

function inQueue<T>(queue: Queue, write: () => Promise<T>): Promise<T> {
  const run = queue.tail.then(write, write)
  queue.tail = run.catch(() => undefined)
  return run
}

// Kept apart from the checks so the notes outlive them: a note dropped as duplicate or stale is still a note the fork wrote,
// and /<name> notes is the only way back to one the band no longer shows. The session is looked up inside the queue: a press
// on the note (mark) queued behind it then finds the entry written.
async function logNote($: EngineInterface, entry: Logged) {
  await inQueue(notesQueue, async () => {
    const session = await sessionOf($)
    const raw = await $.store.get('notes').catch(() => undefined)
    const list = Array.isArray(raw) ? raw : []
    await $.store.set('notes', [...list, session === undefined ? entry : { ...entry, session }].slice(-NOTES_KEPT))
  })
}

// How much of the transcript's end titleOf reads. The title rows are appended again and again as the session goes on: in the
// owner's largest transcripts (37–112 MB) the last one sat 2–26 KB from the end.
const TITLE_TAIL = 1 << 20
const TITLE_MAX = 80

// The session's id and title, read each time a note is logged (the title can change: the desktop app names a session after
// its first prompt, /rename renames it). Undefined when the id can't be read: the note is then logged without a session.
async function sessionOf($: EngineInterface): Promise<Logged['session']> {
  const id = await $.session.id().catch(() => undefined)
  if (id === undefined || id === '') return undefined
  const title = await titleOf($)
  return title === undefined ? { id } : { id, title }
}

// The session's title is in no API, only in its transcript: the last `custom-title` row (the desktop app's name for the
// session, or /rename's), else the last `agent-name` row. Undefined when the transcript has neither near its end, or can't
// be read.
async function titleOf($: EngineInterface): Promise<string | undefined> {
  try {
    const { transcriptPath } = await $.session.info()
    if (transcriptPath === '') return undefined
    const { size } = await $.fs.stat(transcriptPath)
    const offset = Math.max(0, size - TITLE_TAIL)
    const tail = await $.fs.read(transcriptPath, { as: 'text', offset, length: size - offset })
    // The value as a JSON string literal, escapes and all; JSON.parse below reads it.
    const last = (row: RegExp) => [...tail.matchAll(row)].at(-1)?.[1]
    const raw = last(/"customTitle":("(?:[^"\\]|\\.)*")/g) ?? last(/"agentName":("(?:[^"\\]|\\.)*")/g)
    if (raw === undefined) return undefined
    const title = String(JSON.parse(raw)).replace(/\s+/g, ' ').trim()
    return title === '' ? undefined : title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title
  } catch {
    return undefined
  }
}

// The button the person pressed, written onto the entry that note was logged under: /<name> notes then says what became of
// each one, not only whether it reached the band.
async function mark($: EngineInterface, at: number | undefined, label: string) {
  if (at === undefined) return
  await inQueue(notesQueue, async () => {
    const kept = await readLog($)
    await $.store.set('notes', kept.map(e => (e.at === at ? { ...e, did: [...(e.did ?? []), label] } : e)))
  })
}

async function readLog($: EngineInterface): Promise<Logged[]> {
  const raw = await $.store.get('notes').catch(() => undefined)
  return (Array.isArray(raw) ? raw : []).filter(
    (e): e is Logged => typeof e === 'object' && e !== null && 'note' in e,
  )
}

async function check(st: State, shape: Shape, $: EngineInterface, trigger: Check['trigger'], turnId: string, lastReply = '') {
  if (!st.hasTyped || st.isMuted || st.isChecking || st.band.length >= BAND_MAX) return
  if (shape.minGapMinutes === null && st.checkedTurn === turnId) return
  // Claimed before the first await, so a second trigger in the meantime returns above.
  st.isChecking = true
  try {
    // Too soon after the last check: the requests stay counted, and the next request or turn end asks again. Turn ends don't
    // wait for the gap here (endDue weighs it).
    const now = await clockNow($)
    const gap = shape.minGapMinutes === null || trigger === 'end' ? 0 : shape.minGapMinutes * 60_000
    if (st.lastCheckAt !== undefined && now - st.lastCheckAt < gap) return
    st.lastCheckAt = now
    st.checkedTurn = turnId
    st.unchecked = 0
    const startedAt = Date.now()
    const surfaces = await $.session.surfaces()
    if (surfaces.some(s => shape.skipSurfaces.includes(s))) return
    const isSkipped = await inQueue(backoffQueue, async () => {
      const skips = num(await $.store.get('skipsLeft'))
      if (skips > 0) await $.store.set('skipsLeft', skips - 1)
      return skips > 0
    })
    if (isSkipped) {
      await log($, { at: startedAt, trigger, outcome: 'skipped', ms: 0 })
      return
    }
    const known = await readKnown($)
    const understood = await readKnown($, 'understood')
    const isLow = shape.effort === 'low' && !st.lowEffortMissed && !st.hasNumericEffort && st.model !== undefined
      && lowEffortKeepsCache(st.model)
    const effort = isLow ? 'low' : 'session'
    const prompt = instructions(shape, known, lastReply, understood, st.theirs)
    const reply = await $.model.fork(isLow ? { prompt, effort: 'low' } : { prompt })
    const ms = Date.now() - startedAt
    if (!reply.isAnswered) {
      await log($, { at: startedAt, trigger, outcome: 'failed', ms, effort })
      return
    }
    const u = reply.usage
    const tokens = {
      input: num(u?.input_tokens),
      output: num(u?.output_tokens),
      cacheRead: num(u?.cache_read_input_tokens),
      cacheWrite: num(u?.cache_creation_input_tokens),
    }
    if (isLow && tokens.cacheWrite > tokens.cacheRead) st.lowEffortMissed = true
    // A prompt sent while the fork ran doesn't make its note stale: notes outlive prompts anyway, and this one is paid for.
    const found = parse(shape, reply.text)
    const outcome: Check['outcome'] =
      found === null ? 'none'
      : st.isMuted ? 'muted'
      : st.band.length >= BAND_MAX ? 'stale'
      : [...known, ...understood].some(t => norm(t) === norm(found.topic)) ? 'duplicate'
      : 'shown'
    // Into the band with no await since the outcome was decided, so /<name> sample or off can't slip in between and overfill
    // or mute the band. Behind whatever the band already shows: the person keeps reading the note they were on, 1/2 says one
    // more waits.
    if (outcome === 'shown' && found !== null) {
      st.band.push({ note: found, isExpanded: false, isSample: false, loggedAt: startedAt })
      $.ui.invalidate('ui.render')
    }
    // Queued now, before any await, so a button pressed on the new note marks an entry that already exists.
    const noted = found === null ? undefined : logNote($, { at: startedAt, outcome, note: found, effort }).catch(() => undefined)
    await log($, { at: startedAt, trigger, outcome, ms, effort, ...tokens })
    await noted
    if (outcome === 'shown' && found !== null) await $.store.set('known', [...known, found.topic].slice(-KNOWN_MAX))
  } finally {
    st.isChecking = false
    const end = st.pendingEnd
    st.pendingEnd = undefined
    if (end !== undefined) void closeTurn(st, shape, $, end).catch(() => undefined)
  }
}

const clockNow = ($: EngineInterface) => $.clock.now().catch(() => Date.now())

// Whether a turn end checks: turnEndMin requests since the last check or in the turn itself, or (with minGapMinutes) that many
// minutes since the last check and anything unchecked. No check yet in this session: the counts decide.
async function endDue(st: State, shape: Shape, $: EngineInterface, end: TurnEnd) {
  if (shape.turnEndMin === null) return false
  if (st.unchecked >= shape.turnEndMin || end.requests >= shape.turnEndMin) return true
  if (shape.minGapMinutes === null || st.unchecked === 0 || st.lastCheckAt === undefined) return false
  return (await clockNow($)) - st.lastCheckAt >= shape.minGapMinutes * 60_000
}

// A turn ended: check it if endDue says so. A check running (often the turn's own mid-turn one, its fork racing the final
// reply) makes it wait: that check's end calls this again.
async function closeTurn(st: State, shape: Shape, $: EngineInterface, end: TurnEnd) {
  if (st.isChecking) {
    st.pendingEnd = end
    return
  }
  if (!(await endDue(st, shape, $, end))) return
  if (st.isChecking) st.pendingEnd = end
  else await check(st, shape, $, 'end', end.turnId, end.answer)
}

// Empty the band: /<name> off.
function clear(st: State, $: EngineInterface) {
  st.band = []
  st.at = 0
  $.ui.invalidate('ui.render')
}

// Take a note out of the band: the one its button was drawn with, not whichever is on screen when the press lands (a press
// between Next note and the redraw would hit the other one). False when it is already gone, so a second press does nothing.
function drop(st: State, $: EngineInterface, pinned: Pinned) {
  const i = st.band.indexOf(pinned)
  if (i === -1) return false
  st.band.splice(i, 1)
  if (i < st.at) st.at -= 1
  st.at = Math.max(0, Math.min(st.at, st.band.length - 1))
  $.ui.invalidate('ui.render')
  return true
}

// Next note: switch between the note on screen and the one waiting behind it.
function flip(st: State, $: EngineInterface) {
  if (st.band.length > 1) st.at = (st.at + 1) % st.band.length
  $.ui.invalidate('ui.render')
}

// The person used a note: forget earlier ignores, as the built-in does on any answer.
async function resetBackoff($: EngineInterface) {
  await inQueue(backoffQueue, async () => {
    await $.store.set('ignoredInARow', 0)
    await $.store.set('skipsLeft', 0)
  })
}

// Learn more: the explainer opens in the band; the note stays (with the action under it) and counts as used.
async function expand(st: State, shape: Shape, $: EngineInterface, pinned: Pinned) {
  if (!st.band.includes(pinned) || pinned.isExpanded) return
  pinned.isExpanded = true
  pinned.hasRead = true
  $.ui.invalidate('ui.render')
  if (pinned.isSample || shape.explain === null) return
  await resetBackoff($)
  await mark($, pinned.loggedAt, shape.explain.label)
}

const BACK = 'Back'

// Back: the explainer folds away and the note is as it was at first (read more, known, Dismiss). Still counts as used.
async function collapse(st: State, $: EngineInterface, pinned: Pinned) {
  if (!st.band.includes(pinned) || !pinned.isExpanded) return
  pinned.isExpanded = false
  $.ui.invalidate('ui.render')
  if (!pinned.isSample) await mark($, pinned.loggedAt, BACK)
}

// Know this already: never flag the topic again, in any session.
async function understand(st: State, shape: Shape, $: EngineInterface, pinned: Pinned) {
  if (!drop(st, $, pinned) || pinned.isSample) return
  await resetBackoff($)
  const list = await readKnown($, 'understood')
  await $.store.set('understood', [...list, pinned.note.topic].slice(-KNOWN_MAX))
  if (shape.knownLabel !== null) await mark($, pinned.loggedAt, shape.knownLabel)
}

// Dismiss: nothing else clears a note, so this is the ignore the backoff counts — unless the explainer was opened, which already
// counted as using it (Close, or Dismiss after Back, only puts the note away), or the note is a sample, which was never advice to begin with.
// The ignore is counted before the log is written, so a failed log write can't skip it. Keep them coming on the question
// stops the counting for the rest of the session.
async function dismiss(st: State, shape: Shape, $: EngineInterface, pinned: Pinned) {
  if (pinned.isAsk === true) return answer(st, shape, $, pinned, 'fewer')
  if (!drop(st, $, pinned)) return
  const n = pinned.hasRead === true || pinned.isSample || st.isKeepingOn ? 0 : await inQueue(backoffQueue, async () => {
    const count = num(await $.store.get('ignoredInARow')) + 1
    await $.store.set('ignoredInARow', count)
    await $.store.set('skipsLeft', skipsAfter(shape, count))
    return count
  })
  if (n === askAt(shape)) askFewer(st, shape, $, n, pinned.loggedAt)
  await mark($, pinned.loggedAt, pinned.isExpanded ? 'Close' : 'Dismiss')
}

// The question's answers. Fewer notes is also what 0 (Dismiss) picks: the backoff, as it was guessed before there was a question.
const ANSWERS = { mute: 'Mute this session', keep: 'Keep them coming', fewer: 'Fewer notes' } as const

// Dismissed notes in a row that bring up the question: freeIgnores, the last dismiss before the backoff would start skipping.
export const askAt = (shape: Shape) => Math.max(1, shape.freeIgnores)

// Ask instead of guessing why the person dismissed: in the band, in front, where the dismissed note was. Not when the band is
// full (a check filled the freed slot meanwhile) or muted: then the guess stands, the backoff as before.
function askFewer(st: State, shape: Shape, $: EngineInterface, n: number, loggedAt: number | undefined) {
  if (st.isMuted || st.band.length >= BAND_MAX) return
  const note = { tag: shape.name, topic: '', note: `You dismissed ${n === 1 ? 'a note' : `${n} notes in a row`}. Fewer notes from now on?` }
  st.band.push({ note, isExpanded: false, isSample: false, loggedAt, isAsk: true })
  st.at = st.band.length - 1
  $.ui.invalidate('ui.render')
}

// Mute this session: as /<name> off. Keep them coming: no backoff, and Dismiss counts nothing for the rest of the session.
// Fewer notes: the backoff starts now, one past the question, so it doesn't ask again until something resets the count.
// Written onto the dismissed note's log entry, after its Dismiss.
async function answer(st: State, shape: Shape, $: EngineInterface, pinned: Pinned, choice: keyof typeof ANSWERS) {
  if (!drop(st, $, pinned)) return
  if (choice === 'mute') {
    st.isMuted = true
    clear(st, $)
  }
  if (choice === 'keep') st.isKeepingOn = true
  await inQueue(backoffQueue, async () => {
    const n = choice === 'fewer' ? askAt(shape) + 1 : 0
    await $.store.set('ignoredInARow', n)
    await $.store.set('skipsLeft', skipsAfter(shape, n))
  })
  await mark($, pinned.loggedAt, ANSWERS[choice])
}

// The action: the prompt box first, so the press shows at once, then the bookkeeping.
async function act(st: State, shape: Shape, $: EngineInterface, pinned: Pinned) {
  if (!drop(st, $, pinned)) return
  const ask = shape.action.prompt(pinned.note)
  const box = await $.prompt.read().catch(() => undefined)
  const draft = box?.text.trim() ?? ''
  await $.prompt.fill({ text: draft === '' ? ask : `${box?.text ?? ''}\n\n${ask}` }).catch(() => undefined)
  if (pinned.isSample) return
  await resetBackoff($)
  await mark($, pinned.loggedAt, shape.action.label)
}

// /<name> notes: the notes themselves, newest first — including the ones the band never showed. This session's alone; with
// `all`, every session's (notes logged before sessions were recorded too), each line saying which session wrote it.
async function listNotes(shape: Shape, $: EngineInterface, isAll: boolean) {
  const kept = await readLog($)
  if (kept.length === 0) return `No notes yet. Every note a fork writes is kept, shown or not; the last ${NOTES_KEPT} stay.`
  const here = await $.session.id().catch(() => undefined)
  const mine = kept.filter(e => e.session?.id === here)
  const list = isAll ? kept : mine
  if (list.length === 0) {
    return `No notes in this session yet. ${kept.length} kept from other sessions: /${shape.name} notes all.`
  }
  // The person's own clock: toISOString would print UTC.
  const two = (n: number) => String(n).padStart(2, '0')
  const when = (at: number) => {
    const d = new Date(at)
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
  }
  const where = (e: Logged) => {
    if (!isAll || e.session === undefined) return ''
    if (e.session.id === here) return ' · this session'
    return e.session.title === undefined ? ` · session ${e.session.id.slice(0, 8)}` : ` · in "${e.session.title}"`
  }
  const lines = list.slice(-NOTES_SHOWN).reverse().map(e => {
    const why = e.outcome === 'shown' ? '' : ` · never shown (${e.outcome})`
    const more = e.note.explain === undefined ? '' : ' · came with details'
    const did = e.did === undefined || e.did.length === 0 ? '' : ` · pressed ${e.did.join(' → ')}`
    const effort = e.effort === undefined ? '' : e.effort === 'low' ? ' · low effort' : " · session's effort"
    return `- ${when(e.at)}${where(e)} · ${e.note.topic}${why}${effort}${more}${did}\n  ${e.note.note}`
  })
  const shown = Math.min(NOTES_SHOWN, list.length)
  const head = isAll
    ? `${shown} of ${kept.length} notes kept across sessions, newest first (/${shape.name} keeps ${NOTES_KEPT}):`
    : `${shown} of ${mine.length} notes from this session, newest first (${kept.length} kept across sessions: /${shape.name} notes all):`
  return [head, ...lines].join('\n')
}

// For the status line: "5 notes kept (2 from this session)".
async function noteCount($: EngineInterface) {
  const kept = await readLog($)
  const here = await $.session.id().catch(() => undefined)
  return `${kept.length} notes kept (${kept.filter(e => e.session?.id === here).length} from this session)`
}

async function status(st: State, shape: Shape, $: EngineInterface) {
  const state = st.isMuted ? 'Muted in this session' : 'On'
  const raw = await $.store.get('checks').catch(() => undefined)
  const checks = (Array.isArray(raw) ? raw : []) as Check[]
  const forks = checks.filter(c => c.outcome !== 'skipped')
  const sum = (k: 'input' | 'output' | 'cacheRead' | 'cacheWrite') => forks.reduce((n, c) => n + num(c[k]), 0)
  const k = (n: number) => `${Math.round(n / 1000)}k`
  // Checks logged before the effort was recorded carry none and aren't counted here.
  const low = forks.filter(c => c.effort === 'low').length
  const session = forks.filter(c => c.effort === 'session').length
  return [
    `${state}. Last ${checks.length} checks: ${checks.filter(c => c.outcome === 'shown').length} shown,`,
    `${checks.filter(c => c.outcome === 'skipped').length} skipped by the backoff. Tokens over ${forks.length} forks:`,
    `${k(sum('cacheRead'))} cache read, ${k(sum('cacheWrite'))} cache write, ${sum('input')} uncached in, ${sum('output')} out.`,
    low + session === 0 ? '' : `Effort: ${low} low, ${session} at the session's.`,
    `${await noteCount($)}. /${shape.name} off | on (this session) | sample | notes [all]`,
  ].filter(part => part !== '').join(' ')
}

// Called from register.tsx (the engine wants `register` declared there as a plain function): adds every hook to `on`.
export function hooks(on: On, shape: Shape) {
  const st = fresh()

  // /<name>: off/on for this session, a status line with what the checks cost so far, and a sample note to check the look
  // (no fork, costs nothing).
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: shape.name,
      description: `${shape.about}: off/on (this session), sample, notes (this session's; all: every session's), or status with no argument`,
      argumentHint: '[on|off|sample|notes [all]]',
      // Runs while a turn is in flight instead of queueing behind it: every answer reads or sets this mod's own state only.
      immediate: true,
    })
    return next(e)
  })

  on('command.run', { command: shape.name }, async ($, e) => {
    const arg = (e.args ?? '').trim().toLowerCase()
    if (arg === 'off' || arg === 'on') {
      st.isMuted = arg === 'off'
      if (st.isMuted) clear(st, $)
      return {
        text: st.isMuted
          ? `Muted in this session. To turn ${shape.name} off for good, disable the plugin.`
          : 'Unmuted in this session.',
      }
    }
    if (arg === 'sample') {
      if (st.band.length >= BAND_MAX) return { text: `The band is full (${BAND_MAX} notes). Dismiss one to make room.` }
      // Run twice to see what two notes look like: the second says so in its text, or Next note would look like it did nothing.
      const isSecond = st.band.length > 0
      const note = isSecond
        ? { ...shape.sample, topic: `${shape.sample.topic} 2`, note: `${shape.sample.note} This is the second one.` }
        : shape.sample
      st.band.push({ note, isExpanded: false, isSample: true })
      $.ui.invalidate('ui.render')
      return {
        text: isSecond
          ? `Second sample note shown: the band says 1/${st.band.length} and Next note switches between them.`
          : 'Sample note shown above the prompt. Run it again for a second one, to see the counter and Next note.',
      }
    }
    const [verb, more] = arg.split(/\s+/)
    if (verb === 'notes') return { text: await listNotes(shape, $, more === 'all') }
    return { text: await status(st, shape, $) }
  })

  // A typed prompt opens the session to checks, and the first with words of the person's own is the fork's language sample. It never
  // touches the band: an answer clicked on the agent's question submits a prompt like any other, and the note the person was
  // reading has to survive it.
  on('prompt.submit', async (_$, e, next) => {
    try {
      if (e.origin.kind === 'composer' || e.origin.kind === 'bridge') {
        st.hasTyped = true
        if (st.theirs === '' && e.isMeta !== true) st.theirs = ownWords(e.text)
      }
    } catch {
      // never hold up the person's prompt
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    if (st.turnId !== e.turnId) {
      st.turnId = e.turnId
      st.turnRequests = 0
    }
    st.turnRequests += 1
    st.model = e.model
    st.hasNumericEffort = typeof e.effort === 'number'
    st.unchecked += 1
    if (shape.everyRequests !== null && st.unchecked >= shape.everyRequests) {
      void check(st, shape, $, 'step', e.turnId).catch(() => undefined)
    }
    return yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && !e.isAborted && e.reason !== 'refusal' && shape.turnEndMin !== null) {
      const requests = st.turnId === e.turnId ? st.turnRequests : 0
      void closeTurn(st, shape, $, { turnId: e.turnId, answer: e.answer, requests }).catch(() => undefined)
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A survey (hasSurvey) takes the whole row, the built-in's way; the note stays in the band and is drawn again when it goes.
    // Neither of the desktop app's question UIs sets hasSurvey (measured, see AGENTS.md), so this branch has not been seen to run.
    const pinned = st.band[st.at]
    if (pinned === undefined || st.isMuted || e.props.hasSurvey) return next(e)
    const { note, isExpanded } = pinned
    const isAsk = pinned.isAsk === true
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    // Laid out like the built-in's desktop note: the tag as a coloured lead beside the wrapping text, then plain link-style
    // buttons (hotkeys 1, 2, … and 0 for Dismiss once the band has focus), indented to the text. Two steps when the note has an
    // explainer: first read more / known / Dismiss, then the explainer with the action, Back and Close; one job per button.
    // The question after dismissed notes: the mod's name as the lead, its two answers, and Fewer notes in Dismiss's place.
    const ink = isAsk ? 'subtle' : (shape.tags.find(t => t.label === note.tag) ?? shape.tags[0])?.color ?? 'warning'
    const explainer = !isAsk && shape.explain !== null && note.explain !== undefined ? note.explain : undefined
    const buttons: { key: string; label: string; onPress: () => unknown }[] = []
    if (isAsk) {
      buttons.push({ key: 'mute', label: ANSWERS.mute, onPress: () => answer(st, shape, $, pinned, 'mute') })
      buttons.push({ key: 'keep', label: ANSWERS.keep, onPress: () => answer(st, shape, $, pinned, 'keep') })
    }
    if (!isAsk && !isExpanded && explainer !== undefined && shape.explain !== null) {
      buttons.push({ key: 'learn', label: shape.explain.label, onPress: () => expand(st, shape, $, pinned) })
    }
    if (!isAsk && !isExpanded && shape.knownLabel !== null) {
      buttons.push({ key: 'known', label: shape.knownLabel, onPress: () => understand(st, shape, $, pinned) })
    }
    if (!isAsk && (isExpanded || explainer === undefined)) {
      buttons.push({ key: 'act', label: shape.action.label, onPress: () => act(st, shape, $, pinned) })
    }
    if (!isAsk && isExpanded) buttons.push({ key: 'back', label: BACK, onPress: () => collapse(st, $, pinned) })
    // One more waits behind this one: switch to it instead of losing it.
    if (st.band.length > 1) buttons.push({ key: 'next', label: 'Next note', onPress: () => flip(st, $) })
    return (
      <Box flexDirection="column" marginTop={1}>
        <Box flexDirection="row" alignItems="flex-start">
          <Box flexShrink={0}>
            <Text color={ink} bold>
              {note.tag}
            </Text>
            {st.band.length > 1 ? <Text color="subtle">{` ${st.at + 1}/${st.band.length}`}</Text> : null}
            <Text color="subtle"> · </Text>
          </Box>
          <Text wrap="wrap">{note.note}</Text>
        </Box>
        {isExpanded && explainer !== undefined ? (
          <Box marginTop={1}>
            <Markdown key="explain" text={explainer} />
          </Box>
        ) : null}
        <Box flexWrap="wrap" marginTop={1}>
          {buttons.map((b, i) => (
            <Box key={`box-${b.key}`} marginRight={3}>
              <Button key={b.key} hotkey={String(i + 1)} plain onPress={b.onPress}>
                {b.label}
              </Button>
            </Box>
          ))}
          <Box marginRight={3}>
            <Button key="dismiss" hotkey="0" plain dimColor role="dismiss" onPress={() => dismiss(st, shape, $, pinned)}>
              {isAsk ? ANSWERS.fewer : isExpanded ? 'Close' : 'Dismiss'}
            </Button>
          </Box>
        </Box>
      </Box>
    )
  })
}
