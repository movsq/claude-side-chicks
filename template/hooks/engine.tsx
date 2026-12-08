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
// Only once someone typed in this session, or another session started it (the desktop app's parent record, or a first prompt
// from shape.spawnedOrigins); never in scheduled, background or SDK runs. Each check's tokens go to $.store "checks".
// Sessions drawn on one of shape.skipSurfaces are left alone.
// /<name> off mutes this session only; nothing is saved. Topics already shown are kept in $.store and listed to the fork, so a
// note doesn't come back next turn or next session.
//
// Where the person isn't looking (all off unless the shape turns them on): $.store is shared by every session of the mod, and
// "active" names the session the person last typed in. A note found anywhere else also goes to the store's "inbox", addressed
// to the session that started this one, else to the active one, which shows it marked with where it came from (shape.relay).
// It can also raise a native notification, dropped if the person comes back to that session first (shape.notifyAfterMs). A
// subagent's final report that claims something done is checked against the subagent's own last steps (shape.workerGate).
// Ported from a fork of this repo (relay, notifications, started sessions, subagent reports), onto this engine's rhythm.

// `explain`: the fork's own longer explainer (markdown), only when the shape asks for one (Shape.explain).
// `from`: the session a relayed note was found in.
export type Note = { tag: string; topic: string; note: string; explain?: string; from?: { sessionId: string; place: string } }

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
  // Prompt origin kinds that mean another session started or drives this one (a peer's message): such a session is checked
  // although nobody typed in it, where a person can see it, and so is one the desktop app records as started by another.
  // [] = only sessions someone typed in. Never 'sdk', 'scheduled-trigger' or 'task-notification': those are automated runs.
  spawnedOrigins: string[]
  // A subagent's final report matching this is checked against the subagent's own last steps. null = never.
  workerGate: RegExp | null
  // Show a note found in another session in the band of the session the person last typed in (or the one that started it).
  relay: boolean
  // A note found outside the session the person last typed in raises a native notification after this many ms, dropped if
  // the person comes back to it first. null = never.
  notifyAfterMs: number | null
}

const KNOWN_MAX = 40
// Notes the band holds at once: the one it shows and one waiting behind it. Full, it stops checking rather than drop either.
const BAND_MAX = 2
const EXPLAIN_MAX = 4_000
const CHECKS_KEPT = 50
// Every note a fork writes is logged, shown or not, with the buttons pressed on it: /<name> notes reads them back.
const NOTES_KEPT = 100
const NOTES_SHOWN = 10
// Prompt origins remembered for /<name> (which kinds this machine sends), relayed notes kept in the inbox, and how long one waits.
const ORIGINS_KEPT = 40
const INBOX_MAX = 20
const RELAY_TTL_MS = 6 * 3_600_000
const RELAY_POLL_MS = 15_000
// A subagent's last rows read for a worker check, and the most of them the prompt carries.
const WORKER_ROWS = 12
const WORKER_STEPS_MAX = 12_000
// Each worker check forks the whole main conversation (read from the cache): an orchestration's many reports get two at most.
const WORKER_CHECKS_PER_TURN = 2
// Surfaces a person looks at: a session nobody typed in and no app session started is checked only where it is drawn on one.
const PERSON_SURFACES: readonly string[] = ['desktop', 'terminal', 'vscode', 'mobile']
// The desktop app's record of a session, and how far up a chain of started sessions to look for a scheduled task's run.
const SESSION_TOOL = 'mcp__ccd_session_mgmt__get_session'
const ANCESTORS_MAX = 5

// A note on its way to another session. `loggedAt`: the source session's log entry ($.store is shared), so buttons pressed
// where it is shown mark that entry. `to`: the desktop app id of the session it is for; none = whoever is active.
type Relay = { from: string; place: string; at: number; note: Note; to?: string; loggedAt?: number }

type Check = {
  at: number
  trigger: 'step' | 'end' | 'worker'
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
type Logged = { at: number; outcome: Check['outcome']; note: Note; effort?: Check['effort']; did?: string[] }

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
  // The session's first prompt came from one of shape.spawnedOrigins; only the first decides.
  isSpawned: boolean
  firstOrigin: string | undefined
  // Relayed notes waiting for room in the band, oldest first.
  queue: Pinned[]
  // Who this session is, looked up once: its id, the desktop app's id for it and for the session that started it (none when
  // detached, outside the app, or under a scheduled task's run), and its project folder's name, shown beside a relayed note.
  identity: Promise<string> | undefined
  sessionId: string
  localId: string | undefined
  parentLocalId: string | undefined
  place: string
  // Subagent reports checked since the main loop's last turn ended.
  workerChecks: number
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
  isSpawned: false,
  firstOrigin: undefined,
  queue: [],
  identity: undefined,
  sessionId: '',
  localId: undefined,
  parentLocalId: undefined,
  place: '',
  workerChecks: 0,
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

// A subagent's final report and its last steps (workerSteps): what a worker check judges.
export type Worker = { report: string; steps: string }

export const instructions = (
  shape: Shape, known: string[], reply = '', understood: string[] = [], theirs = '', worker?: Worker,
) =>
  [
    'Stop being the assistant for this one reply: you are now a side reviewer reading the conversation above. Use no tools.',
    reply.trim() === ''
      ? ''
      : "The main agent's last reply, written after the request you are reading, so it is not in the conversation above:\n"
        + `<last_reply>\n${reply.trim().slice(0, REPLY_MAX)}\n</last_reply>`,
    worker === undefined
      ? ''
      : 'A subagent the main agent dispatched has just finished. The main agent reads its report next and is likely to pass its'
        + " claims on as fact. Judge the claims in the report against the subagent's own last steps (its commands and their"
        + ' output), not only the conversation above. Here "the agent" means this subagent:\n'
        + `<subagent_report>\n${worker.report.trim().slice(0, REPLY_MAX)}\n</subagent_report>\n`
        + `<subagent_steps>\n${worker.steps.trim().slice(-WORKER_STEPS_MAX)}\n</subagent_steps>`,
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
// and /<name> notes is the only way back to one the band no longer shows.
async function logNote($: EngineInterface, entry: Logged) {
  await inQueue(notesQueue, async () => {
    const raw = await $.store.get('notes').catch(() => undefined)
    const list = Array.isArray(raw) ? raw : []
    await $.store.set('notes', [...list, entry].slice(-NOTES_KEPT))
  })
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

// Started sessions are checked only by a shape that names spawnedOrigins; the desktop app's record is read only by a shape that
// needs it (that, or relay's addressing), so a shape with all four across-session fields off asks the app nothing.
const watchesStarted = (shape: Shape) => shape.spawnedOrigins.length > 0

// Who this session is, looked up once (concurrent callers share the lookup).
async function me(st: State, shape: Shape, $: EngineInterface): Promise<string> {
  st.identity ??= identify(st, shape, $)
  return st.identity
}

async function identify(st: State, shape: Shape, $: EngineInterface): Promise<string> {
  st.sessionId = await $.session.id().catch(() => '')
  const root = await $.session.root().catch(() => '')
  st.place = root.split('/').filter(part => part !== '').slice(-1)[0] ?? ''
  if (watchesStarted(shape) || shape.relay) await lookUp(st, $)
  return st.sessionId
}

// The desktop app's own record of this session: its id there and, for a session another one started, that session's.
// A session outside the app (a terminal, an SDK run) has no such tool and keeps both undefined. A chain of started sessions
// that goes back to a scheduled task's run is automated: no parent is kept, so nobody typed and nothing is checked.
async function lookUp(st: State, $: EngineInterface) {
  try {
    const self = await sessionRecord($, 'self')
    if (self === undefined) return
    st.localId = recordField(self, 'sessionId')
    let parent = parentOf(self)
    let up = parent
    for (let depth = 0; up !== undefined && depth < ANCESTORS_MAX; depth++) {
      const record = await sessionRecord($, up)
      if (record === undefined) break
      if (isScheduled(record)) parent = undefined
      up = parentOf(record)
    }
    if (isScheduled(self)) parent = undefined
    st.parentLocalId = parent
  } catch {
    // no desktop app here
  }
}

async function sessionRecord($: EngineInterface, sessionId: string): Promise<string | undefined> {
  const r = await $.tool.call({ tool: SESSION_TOOL, session_id: sessionId } as never)
  return r.deny !== undefined ? undefined : JSON.stringify(r.result ?? '')
}

// The record comes back as JSON, possibly inside a JSON string (escaped quotes): read the fields with that in mind.
const recordField = (raw: string, name: string) =>
  new RegExp(`${name}\\\\?"\\s*:\\s*\\\\?"(local_[0-9A-Za-z_-]+)`).exec(raw)?.[1]

const parentOf = (raw: string) => (/detached\\?"\s*:\s*true/.test(raw) ? undefined : recordField(raw, 'parentSessionId'))

const isScheduled = (raw: string) => /scheduledTaskId\\?"\s*:\s*\\?"[^"\\]/.test(raw)

// Someone typed here, or another session started this one (shape willing): never a scheduled, background or SDK run.
const isWatched = (st: State, shape: Shape) =>
  st.hasTyped || (watchesStarted(shape) && (st.isSpawned || st.parentLocalId !== undefined))

type Active = { sessionId?: unknown; localId?: unknown }

async function activeSession($: EngineInterface): Promise<Active | undefined> {
  const raw = await $.store.get('active').catch(() => undefined)
  return typeof raw === 'object' && raw !== null ? (raw as Active) : undefined
}

const relays = (raw: unknown): Relay[] =>
  Array.isArray(raw)
    ? raw.filter((r): r is Relay => typeof r === 'object' && r !== null && typeof r.from === 'string' && typeof r.note === 'object')
    : []

// Read, change and write `key`. Two sessions writing the same key in the same instant can lose one write: fine for these.
async function edit($: EngineInterface, key: string, change: (value: unknown) => unknown) {
  await $.store.set(key, change(await $.store.get(key)))
}

// Each prompt's origin kind, for /<name>: which kinds this machine sends (what spawnedOrigins can name).
async function remember(st: State, shape: Shape, $: EngineInterface, kind: string) {
  const session = await me(st, shape, $)
  const entry = { at: Date.now(), kind, session, parent: st.parentLocalId ?? null }
  await edit($, 'origins', raw => [...(Array.isArray(raw) ? raw : []), entry].slice(-ORIGINS_KEPT))
}

async function markActive(st: State, shape: Shape, $: EngineInterface) {
  const sessionId = await me(st, shape, $)
  await $.store.set('active', { sessionId, localId: st.localId ?? null, at: Date.now() })
  await pull(st, shape, $)
}

// A note shown while the person last typed elsewhere: a notification, and the note to the session that started this one (else
// to the one they typed in).
async function spread(st: State, shape: Shape, $: EngineInterface, note: Note, loggedAt: number) {
  if (!shape.relay && shape.notifyAfterMs === null) return
  const id = await me(st, shape, $)
  const active = await activeSession($)
  if (active?.sessionId === id) return
  if (shape.notifyAfterMs !== null) {
    void $.ui.notify(note.note, {
      title: st.place === '' ? note.tag : `${note.tag} · ${st.place}`,
      key: note.topic,
      delayMs: shape.notifyAfterMs,
      untilBack: true,
    }).catch(() => undefined)
  }
  if (!shape.relay || (st.parentLocalId === undefined && active === undefined)) return
  const relay: Relay = {
    from: id, place: st.place, at: Date.now(), note, loggedAt, ...(st.parentLocalId === undefined ? {} : { to: st.parentLocalId }),
  }
  await edit($, 'inbox', raw => [...relays(raw), relay].slice(-INBOX_MAX))
}

// Takes the relayed notes meant for this session: those addressed to it, and the unaddressed ones when the person last typed here.
async function pull(st: State, shape: Shape, $: EngineInterface) {
  if (!shape.relay || st.isMuted) return
  const id = await me(st, shape, $)
  const isActive = (await activeSession($))?.sessionId === id
  const now = Date.now()
  const isMine = (r: Relay) => r.from !== id && (r.to === undefined ? isActive : r.to === st.localId)
  const all = relays(await $.store.get('inbox'))
  const fresh = all.filter(r => now - r.at < RELAY_TTL_MS)
  const taken = fresh.filter(isMine)
  // This session's own unaddressed notes waited for the person; they are back here, where those notes already show.
  const kept = fresh.filter(r => !isMine(r) && !(isActive && r.from === id && r.to === undefined))
  if (kept.length !== all.length) await $.store.set('inbox', kept)
  if (taken.length === 0) return
  st.queue.push(...taken.map(r => ({
    note: { ...r.note, from: { sessionId: r.from, place: r.place } }, isExpanded: false, isSample: false, loggedAt: r.loggedAt,
  })))
  fill(st, $)
}

// Relayed notes move into the band as it has room, oldest first.
function fill(st: State, $: EngineInterface) {
  if (st.isMuted || st.queue.length === 0 || st.band.length >= BAND_MAX) return
  while (st.band.length < BAND_MAX && st.queue.length > 0) st.band.push(st.queue.shift() as Pinned)
  $.ui.invalidate('ui.render')
}

const brief = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

// A subagent's last rows as plain lines: what it said, each tool it called with the input, and what came back.
async function workerSteps($: EngineInterface, agentId: string): Promise<string> {
  const rows = await $.session.messages({ agentId, last: WORKER_ROWS })
  if ('deny' in rows) return ''
  const lines: string[] = []
  for (const row of rows) {
    if (row.role !== 'assistant') continue
    if (row.text.trim() !== '') lines.push(`said: ${brief(row.text.trim(), 600)}`)
    for (const use of row.toolUses) {
      const out = brief((use.text ?? '').trim(), 600)
      lines.push(`ran ${use.tool} ${brief(JSON.stringify(use.input), 300)}\n  ${use.isError === true ? 'ERROR: ' : '=> '}${out}`)
    }
  }
  return lines.join('\n')
}

// A subagent's report that claims something done: checked on its own, outside the main loop's rhythm (no gap, no count), at
// most WORKER_CHECKS_PER_TURN per main turn.
async function checkWorker(st: State, shape: Shape, $: EngineInterface, agentId: string, report: string) {
  await me(st, shape, $)
  if (!isWatched(st, shape) || st.isMuted || st.isChecking || st.band.length >= BAND_MAX) return
  if (st.workerChecks >= WORKER_CHECKS_PER_TURN) return
  st.workerChecks += 1
  const steps = await workerSteps($, agentId)
  await check(st, shape, $, 'worker', `agent:${agentId}`, '', { report, steps })
}

async function check(
  st: State, shape: Shape, $: EngineInterface, trigger: Check['trigger'], turnId: string, lastReply = '', worker?: Worker,
) {
  if (st.isMuted || st.isChecking || st.band.length >= BAND_MAX) return
  if (trigger !== 'worker' && shape.minGapMinutes === null && st.checkedTurn === turnId) return
  // Claimed before the first await, so a second trigger in the meantime returns above.
  st.isChecking = true
  try {
    // Whether anyone is watching needs the desktop app's record (a started session): looked up once.
    await me(st, shape, $)
    if (!isWatched(st, shape)) return
    // Too soon after the last check: the requests stay counted, and the next request or turn end asks again. Turn ends don't
    // wait for the gap here (endDue weighs it). A worker check stands apart: it neither waits for the gap nor resets it.
    if (trigger !== 'worker') {
      const now = await clockNow($)
      const gap = shape.minGapMinutes === null || trigger === 'end' ? 0 : shape.minGapMinutes * 60_000
      if (st.lastCheckAt !== undefined && now - st.lastCheckAt < gap) return
      st.lastCheckAt = now
      st.checkedTurn = turnId
      st.unchecked = 0
    }
    const startedAt = Date.now()
    const surfaces = await $.session.surfaces()
    if (surfaces.some(s => shape.skipSurfaces.includes(s))) return
    // Nobody typed here and no session of the desktop app started it: check it only where a person can see it, never headless.
    // A started one stays undrawn until someone opens it, which is the case the parent record is for.
    if (!st.hasTyped && st.parentLocalId === undefined && !surfaces.some(s => PERSON_SURFACES.includes(s))) return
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
    const prompt = instructions(shape, known, lastReply, understood, st.theirs, worker)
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
    if (outcome === 'shown' && found !== null) {
      await $.store.set('known', [...known, found.topic].slice(-KNOWN_MAX))
      await spread(st, shape, $, found, startedAt)
    }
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

// Empty the band: /<name> off. Relayed notes still waiting stay queued for /<name> on.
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
  fill(st, $)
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
  const { note } = pinned
  // A relayed note: say where it came from, or Claude would look for it in this session.
  const ask = note.from === undefined
    ? shape.action.prompt(note)
    : `From another Claude session (project ${note.from.place || '?'}, session ${note.from.sessionId}), not this one:\n`
      + shape.action.prompt(note)
  const box = await $.prompt.read().catch(() => undefined)
  const draft = box?.text.trim() ?? ''
  await $.prompt.fill({ text: draft === '' ? ask : `${box?.text ?? ''}\n\n${ask}` }).catch(() => undefined)
  if (pinned.isSample) return
  await resetBackoff($)
  await mark($, pinned.loggedAt, shape.action.label)
}

// /<name> notes: the notes themselves, newest first — including the ones the band never showed.
async function listNotes(shape: Shape, $: EngineInterface) {
  const kept = await readLog($)
  if (kept.length === 0) return `No notes yet. Every note a fork writes is kept, shown or not; the last ${NOTES_KEPT} stay.`
  // The person's own clock: toISOString would print UTC.
  const two = (n: number) => String(n).padStart(2, '0')
  const when = (at: number) => {
    const d = new Date(at)
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
  }
  const lines = kept.slice(-NOTES_SHOWN).reverse().map(e => {
    const why = e.outcome === 'shown' ? '' : ` · never shown (${e.outcome})`
    const more = e.note.explain === undefined ? '' : ' · came with details'
    const did = e.did === undefined || e.did.length === 0 ? '' : ` · pressed ${e.did.join(' → ')}`
    const effort = e.effort === undefined ? '' : e.effort === 'low' ? ' · low effort' : " · session's effort"
    return `- ${when(e.at)} · ${e.note.topic}${why}${effort}${more}${did}\n  ${e.note.note}`
  })
  return [
    `${Math.min(NOTES_SHOWN, kept.length)} of ${kept.length} notes kept, newest first (/${shape.name} keeps ${NOTES_KEPT}):`,
    ...lines,
  ].join('\n')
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
  const workers = checks.filter(c => c.trigger === 'worker').length
  const seen = await $.store.get('origins').catch(() => undefined)
  const kinds = new Map<string, number>()
  for (const o of Array.isArray(seen) ? seen : []) {
    const kind = typeof o === 'object' && o !== null ? String((o as Record<string, unknown>).kind) : '?'
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
  }
  const watched = st.hasTyped ? '' : isWatched(st, shape)
    ? `This session was started by another (${st.parentLocalId ?? 'by its first prompt'}).`
    : 'Nobody typed in this session: not checked.'
  return [
    `${state}. Last ${checks.length} checks: ${checks.filter(c => c.outcome === 'shown').length} shown,`,
    `${checks.filter(c => c.outcome === 'skipped').length} skipped by the backoff`
      + `${workers === 0 ? '' : `, ${workers} on subagent reports`}. Tokens over ${forks.length} forks:`,
    `${k(sum('cacheRead'))} cache read, ${k(sum('cacheWrite'))} cache write, ${sum('input')} uncached in, ${sum('output')} out.`,
    low + session === 0 ? '' : `Effort: ${low} low, ${session} at the session's.`,
    kinds.size === 0 ? '' : `Prompt origins seen: ${[...kinds].map(([kind, n]) => `${kind} ${n}`).join(', ')}.`,
    watched,
    `${(await readLog($)).length} notes kept. /${shape.name} off | on (this session) | sample | notes`,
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
      description: `${shape.about}: off/on (this session), sample, notes, or status with no argument`,
      argumentHint: '[on|off|sample|notes]',
    })
    if (shape.relay) $.clock.every(RELAY_POLL_MS, () => void pull(st, shape, $).catch(() => undefined))
    return next(e)
  })

  on('command.run', { command: shape.name }, async ($, e) => {
    const arg = (e.args ?? '').trim().toLowerCase()
    if (arg === 'off' || arg === 'on') {
      st.isMuted = arg === 'off'
      if (st.isMuted) clear(st, $)
      else fill(st, $)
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
    if (arg === 'notes') return { text: await listNotes(shape, $) }
    return { text: await status(st, shape, $) }
  })

  // A typed prompt opens the session to checks, and the first with words of the person's own is the fork's language sample. It never
  // touches the band: an answer clicked on the agent's question submits a prompt like any other, and the note the person was
  // reading has to survive it.
  on('prompt.submit', async ($, e, next) => {
    try {
      void remember(st, shape, $, e.origin.kind).catch(() => undefined)
      // Only the first prompt decides: an automated session (SDK run, schedule, background task) stays unchecked even when
      // another session later messages it.
      if (st.firstOrigin === undefined) {
        st.firstOrigin = e.origin.kind
        st.isSpawned = shape.spawnedOrigins.includes(e.origin.kind)
      }
      if (e.origin.kind === 'composer' || e.origin.kind === 'bridge') {
        st.hasTyped = true
        if (st.theirs === '' && e.isMeta !== true) st.theirs = ownWords(e.text)
        void markActive(st, shape, $).catch(() => undefined)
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
    if (e.agentId === undefined) {
      st.workerChecks = 0
      void pull(st, shape, $).catch(() => undefined)
    }
    // A subagent's report that claims it is done: checked against its own last steps (workerGate). Its turn end is no main one.
    if (e.agentId !== undefined) {
      if (!e.isAborted && e.reason !== 'refusal' && shape.workerGate !== null && shape.workerGate.test(e.answer)) {
        void checkWorker(st, shape, $, e.agentId, e.answer).catch(() => undefined)
      }
      return result
    }
    if (!e.isAborted && e.reason !== 'refusal' && shape.turnEndMin !== null) {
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
            <Text color="subtle">{note.from === undefined ? ' · ' : ` · ${note.from.place || 'another session'} · `}</Text>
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
