import type { EngineInterface, On, ThemeKey } from 'claude-code'

// The side-chick engine: the same file in every mod of this repo (./sync-engine copies template/'s to the others, tests/run checks).
// What a mod looks for, when it runs and what its button does is its shape.ts; this file is how.
//
// A side check over the conversation: one $.model.fork, as the main thread last sent it, so the API serves it from the prompt
// cache. At low effort only on a model that takes effort per message (lowEffortKeepsCache); elsewhere a level other than the
// session's would write the whole conversation to the cache again, so the fork runs at the session's level and is asked for haste. It answers NONE or one note; the note sits in the band above the prompt
// until a button clears it: the action (puts a prompt in the prompt box), the understood button, or Dismiss. Nothing else takes a
// note away — typed prompts, answered questions and new turns all leave it where it is.
// A note found while one is still in the band waits behind it: the band holds BAND_MAX of them, shows one at a time with a 1/2
// counter and switches with Next note. No check runs while both slots are full, so nothing a fork wrote is thrown away.
//
// When, matched to Claude Code's built-in You should know mod: at the main loop's every shape.everyRequests-th request, at most
// once per turn; and when the turn ends with shape.turnEndMin or more requests since the last check (fewer carry over to the next
// turn). Either can be null (off). Backoff on the built-in's schedule, with Dismiss as the ignore since nothing else clears a
// note: after shape.freeIgnores dismissed in a row, skip 1, 2, 4 … shape.skipCap checks; the action, the explainer and the
// understood button reset it.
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
  // Check at every N-th main-loop request, mid-turn (null = never mid-turn).
  everyRequests: number | null
  // Check at turn end when at least N requests ran since the last check (null = never at turn end).
  turnEndMin: number | null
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
  outcome: 'shown' | 'none' | 'duplicate' | 'stale' | 'skipped' | 'failed'
  ms: number
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

// A note in the band: whether its explainer is open (Dismiss, then labelled Close, is no ignore), whether /<name> sample put it
// there (a sample is nobody's advice: no button on it touches the store), and the log entry it came from.
type Pinned = { note: Note; isExpanded: boolean; isSample: boolean; loggedAt?: number }

// A note a fork wrote: when, whether it reached the band ('shown', or why not), and the buttons pressed on it, in order.
type Logged = { at: number; outcome: Check['outcome']; note: Note; did?: string[] }

// Per session (one register call); a reload starts it over, $.store keeps the rest.
type State = {
  // Oldest first, at most BAND_MAX; `at` is the one on screen.
  band: Pinned[]
  at: number
  // Bumped by every typed prompt: a check that finishes after a newer one was sent is stale and dropped.
  generation: number
  // The person's last THEIRS_KEPT typed messages (no slash commands): the fork's language sample.
  theirs: string[]
  hasTyped: boolean
  // /<name> off: this session only.
  isMuted: boolean
  isChecking: boolean
  // Main-loop requests since the last check (or skip), across turns; and the turn that last had one.
  unchecked: number
  checkedTurn: string | undefined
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
  generation: 0,
  theirs: [],
  hasTyped: false,
  isMuted: false,
  isChecking: false,
  unchecked: 0,
  checkedTurn: undefined,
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
// an English session. So it gets the person's own last few messages to read the language off.
const THEIRS_KEPT = 3
const THEIRS_MAX = 400

const language = (shape: Shape, theirs: string[]) => {
  const fields = shape.explain === null ? 'topic and note' : 'topic, note and explain'
  const sample = theirs.join('\n').slice(-THEIRS_MAX).trim()
  const links = "Don't use links unless the exact URL appeared in the conversation."
  return sample === ''
    ? `Write ${fields} in the language of the person's own messages in the conversation (their latest, if they vary), not`
      + ` the language of files, memory, names or tool output. ${links}`
    : `Write ${fields} in the language of the person's own messages, quoted here only so you can tell which language that is`
      + ` (don't answer them):\n<their_messages>\n${sample}\n</their_messages>\nNot the language of files, memory, names or`
      + ` tool output. ${links}`
}

export const instructions = (
  shape: Shape, known: string[], reply = '', isHasty = false, understood: string[] = [], theirs: string[] = [],
) =>
  [
    'Stop being the assistant for this one reply: you are now a side reviewer reading the conversation above. Use no tools.',
    isHasty ? 'Answer straight away, without thinking it over.' : '',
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

// One write to `notes` at a time: logNote and mark each read the whole list and write it back, so two at once (a fork that
// finishes while a button is pressed) would drop one of them. This process only; two sessions in the same instant can race.
const notesQueue: { tail: Promise<unknown> } = { tail: Promise.resolve() }

function writeNotes(write: () => Promise<void>): Promise<void> {
  const run = notesQueue.tail.then(write, write)
  notesQueue.tail = run.catch(() => undefined)
  return run
}

// Kept apart from the checks so the notes outlive them: a note dropped as duplicate or stale is still a note the fork wrote,
// and /<name> notes is the only way back to one the band no longer shows.
async function logNote($: EngineInterface, entry: Logged) {
  await writeNotes(async () => {
    const raw = await $.store.get('notes').catch(() => undefined)
    const list = Array.isArray(raw) ? raw : []
    await $.store.set('notes', [...list, entry].slice(-NOTES_KEPT))
  })
}

// The button the person pressed, written onto the entry that note was logged under: /<name> notes then says what became of
// each one, not only whether it reached the band.
async function mark($: EngineInterface, at: number | undefined, label: string) {
  if (at === undefined) return
  await writeNotes(async () => {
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
  if (!st.hasTyped || st.isMuted || st.isChecking || st.band.length >= BAND_MAX || st.checkedTurn === turnId) return
  // Claimed before the first await, so a second trigger in the meantime returns above.
  st.checkedTurn = turnId
  st.unchecked = 0
  st.isChecking = true
  const startedAt = Date.now()
  const asOf = st.generation
  try {
    const surfaces = await $.session.surfaces()
    if (surfaces.some(s => shape.skipSurfaces.includes(s))) return
    const skips = num(await $.store.get('skipsLeft'))
    if (skips > 0) {
      await $.store.set('skipsLeft', skips - 1)
      await log($, { at: startedAt, trigger, outcome: 'skipped', ms: 0 })
      return
    }
    const known = await readKnown($)
    const understood = await readKnown($, 'understood')
    const isLow = !st.lowEffortMissed && !st.hasNumericEffort && st.model !== undefined && lowEffortKeepsCache(st.model)
    const prompt = instructions(shape, known, lastReply, !isLow, understood, st.theirs)
    const reply = await $.model.fork(isLow ? { prompt, effort: 'low' } : { prompt })
    const ms = Date.now() - startedAt
    if (!reply.isAnswered) {
      await log($, { at: startedAt, trigger, outcome: 'failed', ms })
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
    const found = parse(shape, reply.text)
    const outcome: Check['outcome'] =
      found === null ? 'none'
      : asOf !== st.generation || st.band.length >= BAND_MAX ? 'stale'
      : [...known, ...understood].some(t => norm(t) === norm(found.topic)) ? 'duplicate'
      : 'shown'
    await log($, { at: startedAt, trigger, outcome, ms, ...tokens })
    if (found !== null) await logNote($, { at: startedAt, outcome, note: found })
    if (outcome !== 'shown' || found === null) return
    await $.store.set('known', [...known, found.topic].slice(-KNOWN_MAX))
    // Behind whatever the band already shows: the person keeps reading the note they were on, with 1/2 to say one more waits.
    st.band.push({ note: found, isExpanded: false, isSample: false, loggedAt: startedAt })
    $.ui.invalidate('ui.render')
  } finally {
    st.isChecking = false
  }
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
  await $.store.set('ignoredInARow', 0)
  await $.store.set('skipsLeft', 0)
}

// Learn more: the explainer opens in the band; the note stays (with the action under it) and counts as used.
async function expand(st: State, shape: Shape, $: EngineInterface, pinned: Pinned) {
  if (!st.band.includes(pinned) || pinned.isExpanded) return
  pinned.isExpanded = true
  $.ui.invalidate('ui.render')
  if (pinned.isSample || shape.explain === null) return
  await resetBackoff($)
  await mark($, pinned.loggedAt, shape.explain.label)
}

// Know this already: never flag the topic again, in any session.
async function understand(st: State, shape: Shape, $: EngineInterface, pinned: Pinned) {
  if (!drop(st, $, pinned) || pinned.isSample) return
  await resetBackoff($)
  const list = await readKnown($, 'understood')
  await $.store.set('understood', [...list, pinned.note.topic].slice(-KNOWN_MAX))
  if (shape.knownLabel !== null) await mark($, pinned.loggedAt, shape.knownLabel)
}

// Dismiss: nothing else clears a note, so this is the ignore the backoff counts — unless the explainer was open, which already
// counted as using it (Close only puts the note away), or the note is a sample, which was never advice to begin with.
async function dismiss(st: State, shape: Shape, $: EngineInterface, pinned: Pinned) {
  if (!drop(st, $, pinned)) return
  await mark($, pinned.loggedAt, pinned.isExpanded ? 'Close' : 'Dismiss')
  if (pinned.isExpanded || pinned.isSample) return
  const n = num(await $.store.get('ignoredInARow')) + 1
  await $.store.set('ignoredInARow', n)
  await $.store.set('skipsLeft', skipsAfter(shape, n))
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
    return `- ${when(e.at)} · ${e.note.topic}${why}${more}${did}\n  ${e.note.note}`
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
  return [
    `${state}. Last ${checks.length} checks: ${checks.filter(c => c.outcome === 'shown').length} shown,`,
    `${checks.filter(c => c.outcome === 'skipped').length} skipped by the backoff. Tokens over ${forks.length} forks:`,
    `${k(sum('cacheRead'))} cache read, ${k(sum('cacheWrite'))} cache write, ${sum('input')} uncached in, ${sum('output')} out.`,
    `${(await readLog($)).length} notes kept. /${shape.name} off | on (this session) | sample | notes`,
  ].join(' ')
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
    if (arg === 'notes') return { text: await listNotes(shape, $) }
    return { text: await status(st, shape, $) }
  })

  // A typed prompt opens the session to checks, makes a check still running stale, and joins the fork's language sample. It
  // never touches the band: an answer clicked on the agent's question submits a prompt like any other, and the note the person
  // was reading has to survive it.
  on('prompt.submit', async (_$, e, next) => {
    try {
      if (e.origin.kind === 'composer' || e.origin.kind === 'bridge') {
        st.hasTyped = true
        st.generation += 1
        const text = e.text.trim()
        if (text !== '' && !text.startsWith('/')) st.theirs = [...st.theirs, text].slice(-THEIRS_KEPT)
      }
    } catch {
      // never hold up the person's prompt
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      st.model = e.model
      st.hasNumericEffort = typeof e.effort === 'number'
      st.unchecked += 1
      if (shape.everyRequests !== null && st.unchecked >= shape.everyRequests) {
        void check(st, shape, $, 'step', e.turnId).catch(() => undefined)
      }
    }
    return yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (
      e.agentId === undefined && !e.isAborted && e.reason !== 'refusal'
      && shape.turnEndMin !== null && st.unchecked >= shape.turnEndMin
    ) {
      void check(st, shape, $, 'end', e.turnId, e.answer).catch(() => undefined)
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // A survey (hasSurvey) takes the whole row, the built-in's way; the note stays in the band and is drawn again when it goes.
    // Neither of the desktop app's question UIs sets hasSurvey (measured, see AGENTS.md), so this branch has not been seen to run.
    const pinned = st.band[st.at]
    if (pinned === undefined || st.isMuted || e.props.hasSurvey) return next(e)
    const { note, isExpanded } = pinned
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    // Laid out like the built-in's desktop note: the tag as a coloured lead beside the wrapping text, then plain link-style
    // buttons (hotkeys 1, 2, … and 0 for Dismiss once the band has focus), indented to the text. Two steps when the note has an
    // explainer: first read more / known / Dismiss, then the explainer with the action and Close; one job per button.
    const ink = (shape.tags.find(t => t.label === note.tag) ?? shape.tags[0])?.color ?? 'warning'
    const explainer = shape.explain !== null && note.explain !== undefined ? note.explain : undefined
    const buttons: { key: string; label: string; onPress: () => unknown }[] = []
    if (!isExpanded && explainer !== undefined && shape.explain !== null) {
      buttons.push({ key: 'learn', label: shape.explain.label, onPress: () => expand(st, shape, $, pinned) })
    }
    if (!isExpanded && shape.knownLabel !== null) {
      buttons.push({ key: 'known', label: shape.knownLabel, onPress: () => understand(st, shape, $, pinned) })
    }
    if (isExpanded || explainer === undefined) {
      buttons.push({ key: 'act', label: shape.action.label, onPress: () => act(st, shape, $, pinned) })
    }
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
              {isExpanded ? 'Close' : 'Dismiss'}
            </Button>
          </Box>
        </Box>
      </Box>
    )
  })
}
