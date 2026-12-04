import type { EngineInterface, On, ThemeKey } from 'claude-code'

// The side-chick engine: the same file in every mod of this repo (./sync-engine copies template/'s to the others, tests/run checks).
// What a mod looks for, when it runs and what its button does is its shape.ts; this file is how.
//
// A side check over the conversation: one $.model.fork, as the main thread last sent it, so the API serves it from the prompt
// cache. At low effort only on a model that takes effort per message (lowEffortKeepsCache); elsewhere a level other than the
// session's would write the whole conversation to the cache again, so the fork runs at the session's level and is asked for haste. It answers NONE or one note; the note sits in the band above the prompt
// until the action button (puts a prompt in the prompt box), Dismiss, or shape.clearAfterPrompts typed prompts (counted as ignored).
//
// When, matched to Claude Code's built-in You should know mod: at the main loop's every shape.everyRequests-th request, at most
// once per turn; and when the turn ends with shape.turnEndMin or more requests since the last check (fewer carry over to the next
// turn). Either can be null (off). Backoff as the built-in's: after shape.freeIgnores notes ignored in a row, skip 1, 2, 4 …
// shape.skipCap checks; pressing the action or Dismiss resets it.
// Only once someone typed in this session (no checks in unattended runs). Each check's tokens go to $.store "checks".
// Sessions drawn on one of shape.skipSurfaces are left alone.
// /<name> off mutes this session only; nothing is saved. Topics already shown are kept in $.store and listed to the fork, so a
// note doesn't come back next turn or next session.

export type Note = { tag: string; topic: string; note: string }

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
  // The band's first button (hotkey 1): its label and the text it puts in the prompt box.
  action: { label: string; prompt: (note: Note) => string }
  // /<name> sample shows this note, to check the look without a fork.
  sample: Note
  // A note shown through this many typed prompts is cleared and counts as ignored.
  clearAfterPrompts: number
  // Ignored notes in a row before the backoff starts skipping checks, and the most checks it skips in a row.
  freeIgnores: number
  skipCap: number
}

const KNOWN_MAX = 40
const CHECKS_KEPT = 50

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

// Per session (one register call); a reload starts it over, $.store keeps the rest.
type State = {
  current: Note | null
  promptsSurvived: number
  // Bumped by every typed prompt: a check that finishes after a newer one was sent is stale and dropped.
  generation: number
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
  current: null,
  promptsSurvived: 0,
  generation: 0,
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

export const instructions = (shape: Shape, known: string[], reply = '', isHasty = false) =>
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
    `"note": "at most ${shape.maxWords} words, ${shape.noteStyle}"}`,
    "Write topic and note in the language the person writes in. Don't use links unless the exact URL appeared in the conversation.",
    known.length === 0
      ? ''
      : `Already flagged earlier (never repeat these, even reworded):\n${known.map(t => `- ${t}`).join('\n')}`,
  ].filter(line => line !== '').join('\n')

export const parse = (shape: Shape, text: string): Note | null => {
  const line = text.trim()
  if (line === '' || /^NONE\b/i.test(line)) return null
  const json = line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1)
  try {
    const raw: unknown = JSON.parse(json)
    if (typeof raw !== 'object' || raw === null) return null
    const { tag, topic, note } = raw as Record<string, unknown>
    if (typeof topic !== 'string' || typeof note !== 'string' || note.trim() === '') return null
    const known = shape.tags.find(t => t.label === tag)
    return { tag: (known ?? shape.tags[0])?.label ?? '', topic: topic.trim(), note: note.trim() }
  } catch {
    return null
  }
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

async function readKnown($: EngineInterface): Promise<string[]> {
  const raw = await $.store.get('known').catch(() => undefined)
  return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string') : []
}

async function log($: EngineInterface, check: Check) {
  const raw = await $.store.get('checks').catch(() => undefined)
  const list = Array.isArray(raw) ? raw : []
  await $.store.set('checks', [...list, check].slice(-CHECKS_KEPT))
}

async function check(st: State, shape: Shape, $: EngineInterface, trigger: Check['trigger'], turnId: string, lastReply = '') {
  if (!st.hasTyped || st.isMuted || st.isChecking || st.current !== null || st.checkedTurn === turnId) return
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
    const isLow = !st.lowEffortMissed && !st.hasNumericEffort && st.model !== undefined && lowEffortKeepsCache(st.model)
    const prompt = instructions(shape, known, lastReply, !isLow)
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
      : asOf !== st.generation || st.current !== null ? 'stale'
      : known.some(t => norm(t) === norm(found.topic)) ? 'duplicate'
      : 'shown'
    await log($, { at: startedAt, trigger, outcome, ms, ...tokens })
    if (outcome !== 'shown' || found === null) return
    await $.store.set('known', [...known, found.topic].slice(-KNOWN_MAX))
    st.current = found
    st.promptsSurvived = 0
    $.ui.invalidate('ui.render')
  } finally {
    st.isChecking = false
  }
}

function clear(st: State, $: EngineInterface) {
  st.current = null
  $.ui.invalidate('ui.render')
}

// The person used the note: forget earlier ignores, as the built-in does on any answer.
async function engaged(st: State, $: EngineInterface) {
  clear(st, $)
  await $.store.set('ignoredInARow', 0)
  await $.store.set('skipsLeft', 0)
}

async function ignored(st: State, shape: Shape, $: EngineInterface) {
  clear(st, $)
  const n = num(await $.store.get('ignoredInARow')) + 1
  await $.store.set('ignoredInARow', n)
  await $.store.set('skipsLeft', skipsAfter(shape, n))
}

async function act(st: State, shape: Shape, $: EngineInterface, note: Note) {
  await engaged(st, $)
  const ask = shape.action.prompt(note)
  const box = await $.prompt.read().catch(() => undefined)
  const draft = box?.text.trim() ?? ''
  await $.prompt.fill({ text: draft === '' ? ask : `${box?.text ?? ''}\n\n${ask}` }).catch(() => undefined)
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
    `/${shape.name} off | on (this session) | sample`,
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
      description: `${shape.about}: off/on (this session), sample, or status with no argument`,
      argumentHint: '[on|off|sample]',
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
      st.current = shape.sample
      st.promptsSurvived = 0
      $.ui.invalidate('ui.render')
      return { text: 'Sample note shown above the prompt.' }
    }
    return { text: await status(st, shape, $) }
  })

  on('prompt.submit', async ($, e, next) => {
    try {
      if (e.origin.kind === 'composer' || e.origin.kind === 'bridge') {
        st.hasTyped = true
        st.generation += 1
        if (st.current !== null) {
          st.promptsSurvived += 1
          if (st.promptsSurvived >= shape.clearAfterPrompts) void ignored(st, shape, $).catch(() => undefined)
        }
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
    const note = st.current
    if (note === null || st.isMuted || e.props.hasSurvey) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    // Laid out like the built-in's desktop note: the tag as a coloured lead beside the wrapping text, then plain link-style
    // buttons (hotkeys 1 and 0 once the band has focus), indented to the text.
    const ink = (shape.tags.find(t => t.label === note.tag) ?? shape.tags[0])?.color ?? 'warning'
    return (
      <Box flexDirection="column" marginTop={1}>
        <Box flexDirection="row" alignItems="flex-start">
          <Box flexShrink={0}>
            <Text color={ink} bold>
              {note.tag}
            </Text>
            <Text color="subtle"> · </Text>
          </Box>
          <Text wrap="wrap">{note.note}</Text>
        </Box>
        <Box flexWrap="wrap" marginTop={1}>
          <Box marginRight={3}>
            <Button key="act" hotkey="1" plain onPress={() => act(st, shape, $, note)}>
              {shape.action.label}
            </Button>
          </Box>
          <Box marginRight={3}>
            <Button key="dismiss" hotkey="0" plain dimColor role="dismiss" onPress={() => engaged(st, $)}>
              Dismiss
            </Button>
          </Box>
        </Box>
      </Box>
    )
  })
}
