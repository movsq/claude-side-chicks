import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, TurnCompleteInput } from 'claude-code'

import { askAt, fit, instructions, lowEffortKeepsCache, ownWords, parse, skipsAfter } from './engine'
import { shape } from './shape'

// The engine's tests, run against this folder's shape: the same file in every mod (./sync-engine, tests/run).

const TAG = shape.tags[0]?.label ?? ''
const NOTE = JSON.stringify({ tag: TAG, topic: 'Effort lowered', note: 'We set effort to medium.' })
const EXPLAIN = '**Effort is now medium**\n\n- Replies come faster.'
const NOTE_X = JSON.stringify({ tag: TAG, topic: 'Effort lowered', note: 'We set effort to medium.', explain: EXPLAIN })
const USAGE = { input_tokens: 16, output_tokens: 108, cache_read_input_tokens: 166_766, cache_creation_input_tokens: 283 }
// Sessions across the shared store: this one, another, the desktop app's id for this one and for the session that started it.
const ME = 'session-me'
const OTHER = 'session-other'
const LOCAL_ME = 'local_me-1'
const PARENT = 'local_parent-1'
// A subagent's last rows, as session.messages hands them over: its report claims what these steps don't show.
const WORKER_ROWS_SEEN = [
  { role: 'assistant', text: 'Deploying.', toolUses: [{ tool: 'Bash', input: { command: 'deploy.sh' }, text: 'exit 1: rsync failed' }] },
]

// Requests in a turn that make one check: at turn end when the shape checks there, else mid-turn. (A turn that has a mid-turn
// check is closed by a second one at its end, when the shape has both and a gap: turn end comes first so a turn checks once.)
const N = shape.turnEndMin ?? shape.everyRequests ?? 1
const TRIGGER = shape.turnEndMin !== null ? 'end' : 'step'
const SURFACES = (['desktop', 'terminal'] as const).filter(s => !shape.skipSurfaces.includes(s))
const SURFACE = SURFACES[0] ?? 'desktop'
// The shape's least time between checks, in ms (0: none, at most one check per turn instead).
const GAP = (shape.minGapMinutes ?? 0) * 60_000

// Stands in for the engine: prompts, requests and turns pass through, the fork answers `reply`, the store is a Map.
// `parent`: the desktop app records this session as started by that one; `parentRecord` is what it says about that session.
const engine = (on: On, reply: string, surfaces: string[] = [SURFACE], parent?: string, parentRecord: object = { sessionId: PARENT }) => {
  const calls = {
    forks: 0, prompts: [] as string[], efforts: [] as (string | undefined)[], filled: [] as string[], usage: USAGE, reply,
    notified: [] as { text: string; delayMs?: number; untilBack?: boolean }[],
    // How often the desktop app was asked for a session's record.
    asked: 0,
    // Runs while the fork is out, before it answers: what the person does in the meantime.
    meanwhile: undefined as (() => Promise<unknown>) | undefined,
    // Holds every store read until it resolves: lets two button presses overlap in the store.
    gate: undefined as Promise<unknown> | undefined,
    // The session the engine runs in: its id and its transcript's text (ASCII, so its length is its size in bytes).
    session: { id: ME, transcript: '' },
    // Each range of the transcript the engine read.
    reads: [] as { offset?: number; length?: number }[],
  }
  const store = new Map<string, unknown>()
  on('prompt.submit', (_, e) => ({ text: e.text }) as never)
  on('turn.complete', (_, e) => ({ text: e.answer }) as never)
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null } as never
  })
  on('session.surfaces', () => ({ value: surfaces }) as never)
  on('model.fork', async (_, e) => {
    calls.forks += 1
    calls.prompts.push(e.prompt)
    calls.efforts.push(e.effort)
    await calls.meanwhile?.()
    return { value: { isAnswered: true, text: calls.reply, usage: calls.usage } } as never
  })
  on('store.get', async (_, e) => {
    await calls.gate
    return { value: store.get(e.key) } as never
  })
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    return { value: undefined } as never
  })
  on('session.id', () => ({ value: calls.session.id }) as never)
  on('session.info', () => ({ value: { transcriptPath: `/transcripts/${calls.session.id}.jsonl` } }) as never)
  on('fs.stat', () => ({ value: { kind: 'file', size: calls.session.transcript.length, mtimeMs: 0, isLink: false } }) as never)
  on('fs.read', (_, e) => {
    calls.reads.push({ offset: e.offset, length: e.length })
    const start = e.offset ?? 0
    return { value: calls.session.transcript.slice(start, e.length === undefined ? undefined : start + e.length) } as never
  })
  on('tool.call', { tool: 'mcp__ccd_session_mgmt__get_session' }, (_, e) => {
    calls.asked += 1
    const asked = (e as unknown as { session_id: string }).session_id
    const record = asked === 'self'
      ? { sessionId: LOCAL_ME, ...(parent === undefined ? {} : { parentSessionId: parent, detached: false }) }
      : parentRecord
    return { result: { content: [{ type: 'text', text: JSON.stringify(record) }] } } as never
  })
  on('tool.call', { tool: 'Bash' }, () => ({ result: { ref: 'r', result: {}, text: 'started' } }) as never)
  on('tool.call', { tool: 'Monitor' }, () => ({ result: { ref: 'r', result: {}, text: 'watching' } }) as never)
  on('session.root', () => ({ value: '/Users/me/code/web-x' }) as never)
  on('session.messages', () => ({ value: WORKER_ROWS_SEEN }) as never)
  on('ui.notify', (_, e) => {
    calls.notified.push({ text: e.text, delayMs: e.delayMs, untilBack: e.untilBack })
    return { value: { isSent: true, channel: 'client' } } as never
  })
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }) as never)
  on('prompt.fill', (_, e) => {
    calls.filled.push(e.text)
    return { isFilled: true } as never
  })
  return { calls, store, clock: mock.clock(on, { now: 0 }) }
}

type Rig = ReturnType<typeof engine>

const cmd = (args: string) => ({ command: shape.name, args, origin: { kind: 'composer' } }) as never

const typed = { wait: false, origin: { kind: 'composer' } } as const

// One typed prompt, then a turn of `requests` model requests; settles the unawaited checks after each request and at the end.
// `step` names the main loop's model and effort on every request (default: a model that takes effort per message).
// `time`: how far the clock moves before the turn (default GAP, so each turn may check as it did before the gap existed) and
// after each request (default 0). `origin`: a typed prompt, a finished background command's notification, a finished
// subagent's or a Monitor event's. `job`: a tool call made after the first request (a background job it starts, or not).
async function turn(
  $: Engine, rig: Rig, turnId: string, requests: number, over: Partial<TurnCompleteInput> = {},
  step: { model?: string; effort?: 'high' | number } = {}, time: { before?: number; perRequest?: number } = {},
  origin: 'composer' | 'command-done' | 'agent-done' | 'monitor-event' = 'composer', job?: object,
) {
  await rig.clock.advance(time.before ?? GAP)
  const text = origin === 'monitor-event'
    ? `<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "eval progress"</summary>\n<event>${turnId}</event>\n</task-notification>`
    : origin === 'command-done'
      ? `<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command "${turnId}" completed (exit code 0)</summary>\n</task-notification>`
      : origin === 'agent-done'
        ? `<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "${turnId}" finished</summary>\n</task-notification>`
        : `prompt ${turnId}`
  const kind = origin === 'composer' ? 'composer' : 'task-notification'
  await $.prompt.submit({ text, ...typed, origin: { kind } } as never)
  for (let index = 0; index < requests; index++) {
    for await (const _ of $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: index + 1, ...step })) {
      // no chunks
    }
    if (index === 0 && job !== undefined) await $.tool.call(job as never)
    await rig.clock.advance(time.perRequest ?? 0)
  }
  await $.turn.complete({
    answer: `final answer ${turnId}`, durationMs: 10, isAborted: false, turnId, reason: 'answer', usage: null, ...over,
  } as TurnCompleteInput)
  await rig.clock.advance(0)
}

const band = ($: Engine, surface: 'terminal' | 'desktop', hasSurvey = false) =>
  $.ui.mount({ plugin: shape.name, surface, component: 'AbovePrompt', props: { hasSurvey } } as never)

const hasNote = async ($: Engine) => {
  const ui = await band($, SURFACE)
  const shown = (await ui.find({ type: 'Button' })) !== undefined
  await ui.unmount()
  return shown
}

const outcomes = (rig: Rig) => (rig.store.get('checks') as { outcome: string }[]).map(c => c.outcome)
// The effort each logged check ran at, skipped ones left out.
const efforts = (rig: Rig) =>
  ((rig.store.get('checks') ?? []) as { outcome: string; effort?: string }[]).filter(c => c.outcome !== 'skipped').map(c => c.effort)

test('shape: name, tags and limits make sense', async () => {
  expect(shape.name).toMatch(/^[a-z0-9-]{1,64}$/)
  expect(shape.tags.length).toBeGreaterThan(0)
  expect(shape.everyRequests !== null || shape.turnEndMin !== null).toBe(true)
  expect(shape.action.prompt(shape.sample).trim()).not.toBe('')
  // A shape with an explainer sends it along with the note: the person read it, Claude never saw it.
  if (shape.explain !== null) {
    expect(shape.action.prompt({ ...shape.sample, explain: 'THE DETAILS' })).toContain('THE DETAILS')
  }
})

test('instructions: the look lines, every tag, the word limit, and the topics already shown', async () => {
  const text = instructions(shape, ['Old topic'])
  for (const line of shape.look) expect(text).toContain(line)
  for (const tag of shape.tags) expect(text).toContain(`"${tag.label}" (${tag.means})`)
  expect(text).toContain(`at most ${shape.maxWords} words`)
  expect(text).toContain("the language of the person's own messages in the conversation")
  expect(text).toContain('- Old topic')
  expect(instructions(shape, [])).not.toContain('Already flagged')
  expect(instructions(shape, [])).not.toContain('last_reply')
  expect(instructions(shape, [], 'It is cached like the CLI.')).toContain('<last_reply>\nIt is cached like the CLI.\n</last_reply>')
})

test('parse: NONE, JSON, junk, a made-up tag', async () => {
  expect(parse(shape, 'NONE')).toBe(null)
  expect(parse(shape, 'none.')).toBe(null)
  expect(parse(shape, 'not json at all')).toBe(null)
  expect(parse(shape, `{"tag":"${TAG}","topic":"x"}`)).toBe(null)
  expect(parse(shape, `Sure: ${NOTE}`)).toEqual({ tag: TAG, topic: 'Effort lowered', note: 'We set effort to medium.' })
  expect(parse(shape, '{"tag":"odd","topic":"t","note":"n"}')?.tag).toBe(TAG)
})

test("backoff matches the built-in's: two ignores free, then 1, 2, 4 … up to 16 skips", async () => {
  const s = { ...shape, freeIgnores: 2, skipCap: 16 }
  expect([1, 2, 3, 4, 5, 6, 7, 8, 12].map(n => skipsAfter(s, n))).toEqual([0, 0, 1, 2, 4, 8, 16, 16, 16])
})

const triggers = (rig: Rig) => ((rig.store.get('checks') ?? []) as { trigger: string }[]).map(c => c.trigger)

test('a check fires on schedule and logs its tokens', async ($, on) => {
  const rig = engine(on, 'NONE')
  await turn($, rig, 't1', N)
  expect(rig.calls.forks).toBe(1)
  expect(rig.calls.prompts[0]).toContain(shape.look[0] ?? '')
  const log = rig.store.get('checks') as { trigger: string; outcome: string; cacheRead: number }[]
  expect(log).toEqual([expect.objectContaining({ trigger: TRIGGER, outcome: 'none', cacheRead: 166_766 })])
})

if (shape.minGapMinutes !== null && shape.everyRequests !== null) {
  const every = shape.everyRequests
  const steps = (rig: Rig) => triggers(rig).filter(t => t === 'step').length
  test('a long turn gets a mid-turn check each time the gap has passed and enough requests ran; a quick one waits', async ($, on) => {
    const rig = engine(on, 'NONE')
    // No time passes: one mid-turn check, however many requests.
    await turn($, rig, 't1', 3 * every)
    expect(steps(rig)).toBe(1)
    // A long turn: the gap passes every `every` requests, so it checks about that often.
    await turn($, rig, 't2', 3 * every, {}, {}, { before: 0, perRequest: GAP / every })
    expect(steps(rig)).toBeGreaterThanOrEqual(3)
    // Right after a check, a new turn's requests wait for the gap, then check.
    const before = steps(rig)
    await turn($, rig, 't3', every, {}, {}, { before: 0 })
    expect(steps(rig)).toBe(before)
    await turn($, rig, 't4', every)
    expect(steps(rig)).toBe(before + 1)
  })

  if (shape.turnEndMin !== null) {
    const min = shape.turnEndMin
    test('a turn that ran turnEndMin requests is checked at its end, even right after a mid-turn check', async ($, on) => {
      const rig = engine(on, 'NONE')
      // The mid-turn check comes at the last request: nothing follows it but the reply.
      await turn($, rig, 't1', Math.max(every, min))
      expect(triggers(rig)).toEqual(['step', 'end'])
      expect(rig.calls.prompts[1]).toContain(`<last_reply>\nfinal answer t1\n</last_reply>`)
    })

    test('a turn end that comes while the mid-turn fork runs waits for it, then checks', async ($, on) => {
      const rig = engine(on, 'NONE')
      rig.calls.meanwhile = async () => {
        rig.calls.meanwhile = undefined
        await $.turn.complete({
          answer: 'final answer t1', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer',
        } as TurnCompleteInput)
      }
      // The turn's last request starts the mid-turn fork, and the turn ends before that fork answers.
      await rig.clock.advance(GAP)
      await $.prompt.submit({ text: 'prompt t1', ...typed })
      for (let index = 0; index < Math.max(every, min); index++) {
        for await (const _ of $.turn.step({ turnId: 't1', index, model: 'claude-opus-5-5', messageCount: index + 1 })) {
          // no chunks
        }
      }
      await rig.clock.advance(0)
      expect(triggers(rig)).toEqual(['step', 'end'])
      expect(rig.calls.prompts[1]).toContain('<last_reply>\nfinal answer t1\n</last_reply>')
    })

    if (min > 2 && every > 2) {
      test('once the gap passed, a turn end checks whatever is unchecked', async ($, on) => {
        const rig = engine(on, 'NONE')
        await turn($, rig, 't1', min)
        expect(triggers(rig)).toEqual(['end'])
        // Short turns soon after: they carry over.
        await turn($, rig, 't2', 1, {}, {}, { before: 0 })
        await turn($, rig, 't3', 1, {}, {}, { before: 0 })
        expect(triggers(rig)).toEqual(['end'])
        // The gap passed: a one-request turn's end takes the leftovers.
        await turn($, rig, 't4', 1)
        expect(triggers(rig)).toEqual(['end', 'end'])
      })
    }
  }
}

if (shape.turnEndMin !== null) {
  const min = shape.turnEndMin
  test('turn end: checked once enough requests ran since the last check; short turns carry over', async ($, on) => {
    const rig = engine(on, 'NONE')
    const short = Math.min(min, shape.everyRequests ?? Infinity) - 1
    if (min > 1) {
      await turn($, rig, 't0', Math.min(min - 1, short))
      expect(rig.calls.forks).toBe(0)
      await turn($, rig, 't1', 1)
    } else {
      await turn($, rig, 't1', 1)
    }
    expect(rig.calls.forks).toBe(1)
    expect(triggers(rig)).toEqual(['end'])
    // The fork's prefix stops before the final reply: the check hands it over.
    expect(rig.calls.prompts[0]).toContain('<last_reply>\nfinal answer t1\n</last_reply>')
  })
}

for (const surface of SURFACES) {
  test(`band drawn on ${surface}: the note shows; the action fills the prompt box; the topic never comes back`, async ($, on) => {
    const rig = engine(on, NOTE, [surface])
    await turn($, rig, 't1', N)
    const ui = await band($, surface)
    expect((await ui.find({ type: 'Box' }))?.text).toContain('We set effort to medium.')
    expect((await ui.find({ type: 'Box' }))?.text).toContain(TAG)
    await ui.press({ key: 'act' })
    expect(rig.calls.filled[0]).toBe(
      shape.action.prompt({ tag: TAG, topic: 'Effort lowered', note: 'We set effort to medium.' }),
    )
    expect(await ui.find({ type: 'Button' })).toBe(undefined)
    await ui.unmount()

    await turn($, rig, 't2', N)
    expect(rig.calls.forks).toBe(2)
    expect(await hasNote($)).toBe(false)
    expect(outcomes(rig)).toEqual(['shown', 'duplicate'])
  })
}

test('typed prompts and whole turns leave the note where it is: only a button clears it', async ($, on) => {
  const rig = engine(on, NOTE)
  await turn($, rig, 't1', N)
  expect(await hasNote($)).toBe(true)
  // Two more typed prompts (an answer clicked on the agent's question submits one just like Enter does) and two turn ends.
  await turn($, rig, 'idle1', 0)
  await turn($, rig, 'idle2', 0)
  expect(await hasNote($)).toBe(true)
  expect(rig.store.get('ignoredInARow')).toBe(undefined)
})

test('Dismiss counts as the ignore; ignores past freeIgnores skip the next check', async ($, on) => {
  const rig = engine(on, NOTE)
  rig.store.set('ignoredInARow', shape.freeIgnores)
  await turn($, rig, 't1', N)
  const ui = await band($, SURFACE)
  await ui.press({ key: 'dismiss' })
  await ui.unmount()
  expect(await hasNote($)).toBe(false)
  expect(rig.store.get('ignoredInARow')).toBe(shape.freeIgnores + 1)
  expect(rig.store.get('skipsLeft')).toBe(1)

  await turn($, rig, 't2', N)
  expect(rig.calls.forks).toBe(1)
  expect(rig.store.get('skipsLeft')).toBe(0)
  expect(outcomes(rig)).toEqual(['shown', 'skipped'])
})

test('the action button resets the backoff and is written on the note in the log', async ($, on) => {
  const rig = engine(on, NOTE)
  on('command.run', () => ({ text: '' }) as never)
  rig.store.set('ignoredInARow', 5)
  await turn($, rig, 't1', N)
  const ui = await band($, SURFACE)
  await ui.press({ key: 'act' })
  await ui.unmount()
  expect(rig.store.get('ignoredInARow')).toBe(0)
  expect(await hasNote($)).toBe(false)
  expect((rig.store.get('notes') as { did?: string[] }[])[0]?.did).toEqual([shape.action.label])
  expect((await $.command.run(cmd('notes'))).text).toContain(`pressed ${shape.action.label}`)
})

test('Dismiss is written on the note too, and a sample records nothing', async ($, on) => {
  const rig = engine(on, NOTE)
  on('command.run', () => ({ text: '' }) as never)
  await turn($, rig, 't1', N)
  const ui = await band($, SURFACE)
  await ui.press({ key: 'dismiss' })
  await ui.unmount()
  expect((rig.store.get('notes') as { did?: string[] }[])[0]?.did).toEqual(['Dismiss'])

  await $.command.run(cmd('sample'))
  const ui2 = await band($, SURFACE)
  await ui2.press({ key: 'dismiss' })
  await ui2.unmount()
  expect((rig.store.get('notes') as unknown[]).length).toBe(1)
})

test('a second note joins the band, Older / Newer move between them, and two of its own waiting stop the checks', async ($, on) => {
  const rig = engine(on, NOTE)
  await turn($, rig, 't1', N)
  rig.calls.reply = JSON.stringify({ tag: TAG, topic: 'Second thing', note: 'A newer note arrived.' })
  await turn($, rig, 't2', N)
  expect(rig.calls.forks).toBe(2)
  expect(outcomes(rig)).toEqual(['shown', 'shown'])

  const ui = await band($, SURFACE)
  // The first note keeps the screen; the counter says one more came.
  expect((await ui.find({ type: 'Box' }))?.text).toContain('We set effort to medium.')
  expect((await ui.find({ type: 'Box' }))?.text).toContain('1/2')
  expect(await ui.find({ key: 'older' })).toBe(undefined)
  await ui.press({ key: 'newer' })
  expect((await ui.find({ type: 'Box' }))?.text).toContain('A newer note arrived.')
  expect((await ui.find({ type: 'Box' }))?.text).toContain('2/2')
  expect(await ui.find({ key: 'newer' })).toBe(undefined)
  expect(await ui.find({ key: 'older' })).not.toBe(undefined)
  await ui.unmount()

  // Two of this session's own notes unread: no fork, however long the next turn runs.
  await turn($, rig, 't3', 2 * N + 1)
  expect(rig.calls.forks).toBe(2)

  // Dismissing the one on screen leaves the other alone in the band, with no counter and no Older / Newer.
  const ui2 = await band($, SURFACE)
  await ui2.press({ key: 'dismiss' })
  expect((await ui2.find({ type: 'Box' }))?.text).toContain('We set effort to medium.')
  expect((await ui2.find({ type: 'Box' }))?.text).not.toContain('1/2')
  expect(await ui2.find({ key: 'older' })).toBe(undefined)
  expect(await ui2.find({ key: 'newer' })).toBe(undefined)
  await ui2.unmount()
  expect(await hasNote($)).toBe(true)
})

for (const surface of shape.skipSurfaces) {
  test(`a session drawn on ${surface} is left alone`, async ($, on) => {
    const rig = engine(on, NOTE, [surface, 'desktop'])
    await turn($, rig, 't1', 2 * N + 1)
    expect(rig.calls.forks).toBe(0)
  })
}

test('nobody typed: no checks (background and scheduled turns)', async ($, on) => {
  const rig = engine(on, NOTE)
  await $.prompt.submit({ text: 'from a task', wait: false, origin: { kind: 'task-notification' } })
  for (let index = 0; index < 2 * N + 1; index++) {
    for await (const _ of $.turn.step({ turnId: 't1', index, model: 'm', messageCount: 1 })) {
      // no chunks
    }
    await rig.clock.advance(0)
  }
  await $.turn.complete({
    answer: 'done', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer',
  } as TurnCompleteInput)
  await rig.clock.advance(0)
  expect(rig.calls.forks).toBe(0)
})

test('aborted turns and subagent requests are not checked or counted', async ($, on) => {
  const rig = engine(on, 'NONE')
  if (shape.everyRequests === null || shape.everyRequests > 1) {
    await turn($, rig, 't1', Math.max(1, Math.min(N, (shape.everyRequests ?? Infinity) - 1)), { isAborted: true, reason: 'aborted' })
    expect(rig.calls.forks).toBe(0)
  }
  await $.prompt.submit({ text: 'x', ...typed })
  for (let index = 0; index < 2 * N + 1; index++) {
    for await (const _ of $.turn.step({ turnId: 'sub', index, model: 'm', messageCount: 1, agentId: 'a1' })) {
      // no chunks
    }
    await rig.clock.advance(0)
  }
  await $.turn.complete({
    answer: 'A list of the files.', durationMs: 10, isAborted: false, turnId: 'sub', reason: 'answer', agentId: 'a1',
  } as TurnCompleteInput)
  await rig.clock.advance(0)
  expect(rig.calls.forks).toBe(0)
})

test('/<name> off mutes this session only, saving nothing; status sums the tokens', async ($, on) => {
  const rig = engine(on, 'NONE')
  on('command.run', () => ({ text: '' }) as never)
  await turn($, rig, 't1', N)
  expect(rig.calls.forks).toBe(1)

  expect((await $.command.run(cmd('off'))).text).toContain('Muted in this session')
  await turn($, rig, 't2', N)
  expect(rig.calls.forks).toBe(1)
  expect((await $.command.run(cmd(''))).text).toContain('Muted in this session.')

  // The muted turn's requests still count: one more makes a check.
  await $.command.run(cmd('on'))
  await turn($, rig, 't3', 1)
  expect(rig.calls.forks).toBe(2)

  const text = (await $.command.run(cmd(''))).text ?? ''
  expect(text).toContain('On. Last 2 checks')
  expect(text).toContain('334k cache read')
  expect(text).toContain(shape.effort === 'low' ? 'Effort: 2 low, 0 at the session' : 'Effort: 0 low, 2 at the session')
  expect(text).toContain(`/${shape.name} off`)
})

test("/<name> sample shows the sample note without a fork; again shows the counter; samples are no ignore and stop no check", async ($, on) => {
  const rig = engine(on, 'NONE')
  on('command.run', () => ({ text: '' }) as never)
  expect((await $.command.run(cmd('sample'))).text).toContain('Run it again')
  const ui = await band($, SURFACE)
  expect((await ui.find({ type: 'Box' }))?.text).toContain(shape.sample.note)
  expect((await ui.find({ type: 'Box' }))?.text).not.toContain('1/2')
  expect(await ui.find({ key: 'newer' })).toBe(undefined)
  await ui.unmount()
  expect(rig.calls.forks).toBe(0)

  expect((await $.command.run(cmd('sample'))).text).toContain('Another sample note')
  const ui2 = await band($, SURFACE)
  expect((await ui2.find({ type: 'Box' }))?.text).toContain('1/2')
  await ui2.press({ key: 'newer' })
  expect((await ui2.find({ type: 'Box' }))?.text).toContain('2/2')
  expect((await ui2.find({ type: 'Box' }))?.text).toContain('This is the second one.')
  // A third joins too, and samples never stop this session's own checks.
  expect((await $.command.run(cmd('sample'))).text).toContain('Another sample note')
  await turn($, rig, 't1', N)
  expect(rig.calls.forks).toBe(1)
  // Dismissing a sample tells the backoff nothing.
  for (let i = 0; i < 3; i++) await ui2.press({ key: 'dismiss' })
  await ui2.unmount()
  expect(await hasNote($)).toBe(false)
  expect(rig.store.get('ignoredInARow')).toBe(undefined)
})

test('every note a fork writes is logged, shown or not, and /<name> notes reads them back', async ($, on) => {
  const rig = engine(on, NOTE)
  on('command.run', () => ({ text: '' }) as never)
  await turn($, rig, 't1', N)
  // The same topic again: the band never shows it, the log keeps it all the same.
  await turn($, rig, 't2', N)
  const kept = rig.store.get('notes') as { outcome: string; effort?: string; note: { topic: string; note: string } }[]
  expect(kept.map(e => e.outcome)).toEqual(['shown', 'duplicate'])
  // Each note says which effort wrote it, the same as its check's entry.
  expect(kept.map(e => e.effort)).toEqual(efforts(rig))
  expect(kept.map(e => e.effort)).toEqual(Array(2).fill(shape.effort === 'low' ? 'low' : 'session'))
  expect(kept.every(e => e.note.topic === 'Effort lowered' && e.note.note === 'We set effort to medium.')).toBe(true)

  const text = (await $.command.run(cmd('notes'))).text ?? ''
  expect(text).toContain('2 of 2 notes from this session')
  // Local time, not UTC.
  const d = new Date((rig.store.get('notes') as { at: number }[])[0]?.at ?? 0)
  const two = (n: number) => String(n).padStart(2, '0')
  expect(text).toContain(`${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`)
  expect(text).toContain('· Effort lowered')
  expect(text).toContain('We set effort to medium.')
  expect(text).toContain('never shown (duplicate)')
  expect(text).toContain(shape.effort === 'low' ? '· low effort' : "· session's effort")
  expect((await $.command.run(cmd(''))).text).toContain('2 notes kept')
})

// A transcript row naming the session, as Claude Code appends them.
const titleRow = (key: 'customTitle' | 'agentName', title: string) =>
  `${JSON.stringify({ type: key === 'customTitle' ? 'custom-title' : 'agent-name', [key]: title, sessionId: 'x' })}\n`

test("/<name> notes shows this session's notes; notes all shows every session's, each saying which", async ($, on) => {
  const rig = engine(on, NOTE)
  on('command.run', () => ({ text: '' }) as never)
  // The last custom-title row names the session, over any agent-name row; quotes in it survive.
  rig.calls.session = {
    id: 'aaaaaaaa-1111',
    transcript: titleRow('customTitle', 'Old name') + titleRow('customTitle', 'Fix "the" build') + titleRow('agentName', 'Agent'),
  }
  await turn($, rig, 't1', N)
  // Each session shows its note (shown topics are per session): empty the band so the next check has room.
  const empty = async () => {
    await $.command.run(cmd('off'))
    await $.command.run(cmd('on'))
  }
  await empty()
  // A custom-title row further back than the engine reads: the agent-name row near the end names it instead.
  rig.calls.session = {
    id: 'bbbbbbbb-2222',
    transcript: titleRow('customTitle', 'Too far back') + 'x'.repeat(1 << 20) + titleRow('agentName', 'Other work'),
  }
  await turn($, rig, 't2', N)
  await empty()
  // No title anywhere: the id alone.
  rig.calls.session = { id: 'cccccccc-3333', transcript: '{"type":"user"}\n' }
  await turn($, rig, 't3', N)
  // Only the transcript's end was read, never the whole of a long one.
  expect(rig.calls.reads.every(r => (r.length ?? Infinity) <= 1 << 20)).toBe(true)
  const sessions = (rig.store.get('notes') as { session?: unknown }[]).map(e => e.session)
  expect(sessions).toEqual([
    { id: 'aaaaaaaa-1111', title: 'Fix "the" build' },
    { id: 'bbbbbbbb-2222', title: 'Other work' },
    { id: 'cccccccc-3333' },
  ])
  // A note logged before sessions were recorded.
  const old = { at: 0, outcome: 'shown', note: { tag: TAG, topic: 'Old one', note: 'From before.' } }
  rig.store.set('notes', [old, ...(rig.store.get('notes') as unknown[])])

  rig.calls.session = { ...rig.calls.session, id: 'bbbbbbbb-2222' }
  const mine = (await $.command.run(cmd('notes'))).text ?? ''
  expect(mine).toContain('1 of 1 notes from this session')
  expect(mine).toContain('4 kept across sessions: /' + shape.name + ' notes all')
  expect(mine).not.toContain('Old one')
  expect(mine).not.toContain(' · in "')

  const all = (await $.command.run(cmd('notes all'))).text ?? ''
  expect(all).toContain('4 of 4 notes kept across sessions')
  expect(all).toContain(' · in "Fix "the" build" · Effort lowered')
  expect(all).toContain(' · this session · Effort lowered')
  expect(all).toContain(' · session cccccccc · Effort lowered')
  expect(all).toMatch(/:\d\d · Old one\n {2}From before\./)
  expect(all).not.toContain('Other work')
  // Arguments are read case-blind, like the others.
  expect((await $.command.run(cmd('NOTES ALL'))).text).toBe(all)

  rig.calls.session = { ...rig.calls.session, id: 'dddddddd-4444' }
  expect((await $.command.run(cmd('notes'))).text).toContain('No notes in this session yet. 4 kept from other sessions')
  expect((await $.command.run(cmd(''))).text).toContain('4 notes kept (0 from this session)')
})

test("/<name> show brings this session's notes back to read again; nothing on it counts as an ignore", async ($, on) => {
  const rig = engine(on, NOTE)
  on('command.run', () => ({ text: '' }) as never)
  expect((await $.command.run(cmd('show'))).text).toContain('No notes yet')
  expect(await hasNote($)).toBe(false)
  await turn($, rig, 't1', N)
  const live = await band($, SURFACE)
  await live.press({ key: shape.knownLabel === null ? 'dismiss' : 'known' })
  await live.unmount()
  // A second note stays in the live band, and another session's note is in the log.
  rig.calls.reply = JSON.stringify({ tag: TAG, topic: 'Cache missed', note: 'The fork paid full price.' })
  await turn($, rig, 't2', N)
  const other = { at: 1, outcome: 'shown', note: { tag: TAG, topic: 'Elsewhere', note: 'Not this session.' }, session: { id: 'zz' } }
  rig.store.set('notes', [other, ...(rig.store.get('notes') as unknown[])])
  const ignored = rig.store.get('ignoredInARow')

  expect((await $.command.run(cmd('show'))).text).toContain("This session's 2 notes above the prompt")
  const ui = await band($, SURFACE)
  const text = async () => (await ui.find({ type: 'Box' }))?.text ?? ''
  // Opens on the newest, with when it came and what became of it.
  expect(await text()).toContain('The fork paid full price.')
  expect(await text()).toContain('2/2')
  expect(await text()).toContain('· Cache missed')
  expect(await text()).not.toContain('Not this session.')
  expect(await ui.find({ key: 'known' })).toBe(undefined)
  expect(await ui.find({ key: 'newer' })).toBe(undefined)
  expect((await ui.find({ key: 'dismiss' }))?.text).toBe('Close')

  await ui.press({ key: 'older' })
  expect(await text()).toContain('We set effort to medium.')
  expect(await text()).toContain('1/2')
  expect(await ui.find({ key: 'older' })).toBe(undefined)
  if (shape.knownLabel !== null) {
    // Said plainly, with a way back: the topic leaves the understood list, and the log says so.
    expect(await text()).toContain(`You pressed ${shape.knownLabel} on this note`)
    await ui.press({ key: 'undo' })
    expect(await text()).not.toContain(`You pressed ${shape.knownLabel}`)
    expect(await text()).toContain(`pressed ${shape.knownLabel} → Undo ${shape.knownLabel}`)
    expect(await ui.find({ key: 'undo' })).toBe(undefined)
    expect((rig.store.get('notes') as { did?: string[] }[])[1]?.did).toEqual([shape.knownLabel, `Undo ${shape.knownLabel}`])
  } else {
    expect(await text()).toContain('pressed Dismiss')
    expect(await ui.find({ key: 'undo' })).toBe(undefined)
  }
  await ui.press({ key: 'newer' })
  expect(await text()).toContain('2/2')

  // Close: the live band again, as it was.
  await ui.press({ key: 'dismiss' })
  expect(await text()).toContain('The fork paid full price.')
  expect(await ui.find({ key: 'older' })).toBe(undefined)
  expect((await ui.find({ key: 'dismiss' }))?.text).toBe('Dismiss')
  expect(rig.store.get('ignoredInARow')).toBe(ignored)

  // The action on a note read again fills the prompt box, closes the review and is logged.
  await $.command.run(cmd('show'))
  await ui.press({ key: 'older' })
  await ui.press({ key: 'act' })
  expect(rig.calls.filled.at(-1)).toBe(shape.action.prompt(JSON.parse(NOTE)))
  expect(await ui.find({ key: 'older' })).toBe(undefined)
  expect((rig.store.get('notes') as { did?: string[] }[])[1]?.did?.at(-1)).toBe(shape.action.label)
  await ui.unmount()
})

if (shape.explain !== null) {
  const label = shape.explain.label
  test(`/<name> show: ${label} opens a note's explainer again, with the action under it, and Back or Older folds it`, async ($, on) => {
    const rig = engine(on, NOTE_X)
    on('command.run', () => ({ text: '' }) as never)
    await turn($, rig, 't1', N)
    rig.calls.reply = JSON.stringify({ tag: TAG, topic: 'Cache missed', note: 'Paid full price.', explain: '**Full price**' })
    await turn($, rig, 't2', N)
    await $.command.run(cmd('show'))
    const ui = await band($, SURFACE)
    const text = async () => (await ui.find({ type: 'Box' }))?.text ?? ''
    await ui.press({ key: 'older' })
    expect(await ui.find({ key: 'act' })).toBe(undefined)
    await ui.press({ key: 'learn' })
    expect(await text()).toContain('Replies come faster.')
    expect(await ui.find({ key: 'act' })).not.toBe(undefined)
    await ui.press({ key: 'back' })
    expect(await text()).not.toContain('Replies come faster.')
    await ui.press({ key: 'learn' })
    await ui.press({ key: 'newer' })
    expect(await text()).not.toContain('Full price')
    expect(await ui.find({ key: 'learn' })).not.toBe(undefined)
    await ui.unmount()
    // Reading again is not using it: nothing written onto either note.
    expect((rig.store.get('notes') as { did?: string[] }[]).map(e => e.did)).toEqual([undefined, undefined])
  })
}

test('topics already shown are listed to the fork and repeats dropped in their own session only', async ($, on) => {
  const rig = engine(on, NOTE)
  await turn($, rig, 't1', N)
  const ui = await band($, SURFACE)
  await ui.press({ key: 'dismiss' })
  await ui.unmount()
  await turn($, rig, 't2', N)
  expect(rig.calls.prompts[1]).toMatch(/Already flagged earlier[^\n]*:\n- Effort lowered/)
  rig.calls.session = { id: 'bbbbbbbb-2222', transcript: '' }
  await turn($, rig, 't3', N)
  expect(rig.calls.prompts[2]).not.toContain('Already flagged')
  expect((rig.store.get('notes') as { outcome: string }[]).map(e => e.outcome)).toEqual(['shown', 'duplicate', 'shown'])
})

test('the note log has no count limit: the oldest go only past 2 Mi characters of JSON, and the newest always stays', () => {
  const small = Array.from({ length: 500 }, (_, i) => ({ at: i, note: { note: 'x'.repeat(1000) } }))
  expect(fit(small)).toEqual(small)
  const big = ['a', 'b', 'c', 'd'].map(id => ({ id, text: 'x'.repeat(600_000) }))
  expect(fit(big).map(e => e.id)).toEqual(['b', 'c', 'd'])
  const huge = [{ id: 'old', text: 'x' }, { id: 'new', text: 'x'.repeat(3_000_000) }]
  expect(fit(huge).map(e => e.id)).toEqual(['new'])
})

if (shape.turnEndMin !== null) {
  test("a Monitor event's wake-up with a short reply is not checked at its end; its requests carry over", async ($, on) => {
    const rig = engine(on, 'NONE')
    await turn($, rig, 't1', N)
    expect(rig.calls.forks).toBe(1)
    // The reply is one progress line.
    await turn($, rig, 't2', N, { answer: '#3 at T=1: correct, 308 thinking tokens.' }, {}, {}, 'monitor-event')
    expect(rig.calls.forks).toBe(1)
    // The run is done: the wake-up that summarises it is checked, and t2's requests count toward it.
    const summary = `The eval is done. ${'T=2 passed 4 of 7. '.repeat(30)}`
    await turn($, rig, 't3', 1, { answer: summary }, {}, {}, 'monitor-event')
    expect(rig.calls.forks).toBe(2)
    expect(rig.calls.prompts[1]).toContain('The eval is done.')
    // A short reply to the person's own prompt is checked as before.
    await turn($, rig, 't4', N, { answer: 'Done.' })
    expect(rig.calls.forks).toBe(3)
  })

  test("a finished command's or subagent's wake-up that starts nothing new is checked, however short the reply", async ($, on) => {
    const rig = engine(on, 'NONE')
    await turn($, rig, 't1', N)
    expect(rig.calls.forks).toBe(1)
    const answer = 'The server stopped. It was a clean shutdown and exited with code 0.'
    // A command run in the foreground starts nothing that will wake the session.
    await turn($, rig, 't2', N, { answer }, {}, {}, 'command-done', { tool: 'Bash', command: 'tail log' })
    expect(rig.calls.forks).toBe(2)
    expect(rig.calls.prompts[1]).toContain('clean shutdown')
    await turn($, rig, 't3', N, { answer: 'All 11 fixes verified.' }, {}, {}, 'agent-done')
    expect(rig.calls.forks).toBe(3)
  })

  test("a finished job's wake-up that starts the next one is a step: a short reply isn't checked", async ($, on) => {
    const rig = engine(on, 'NONE')
    await turn($, rig, 't1', N)
    expect(rig.calls.forks).toBe(1)
    const next = { tool: 'Bash', command: 'bun bench.ts run2', run_in_background: true }
    await turn($, rig, 't2', N, { answer: 'Run 2 is going, about 5 minutes.' }, {}, {}, 'command-done', next)
    expect(rig.calls.forks).toBe(1)
    const watch = { tool: 'Monitor', command: 'tail -f bench.log' }
    // One request, so the steps' requests (N + 1) stay short of a mid-turn check.
    await turn($, rig, 't3', 1, { answer: 'Watching the last run.' }, {}, {}, 'agent-done', watch)
    expect(rig.calls.forks).toBe(1)
    // The last run's wake-up starts nothing: checked, and the steps' requests count toward it.
    await turn($, rig, 't4', 1, { answer: 'Run 3: 44.0 tok/s, the fastest.' }, {}, {}, 'command-done')
    expect(rig.calls.forks).toBe(2)
  })
}

test('a survey holding the band hides the note, which is still there once it goes', async ($, on) => {
  const rig = engine(on, NOTE)
  await turn($, rig, 't1', N)
  const ui = await band($, SURFACE, true)
  expect(await ui.find({ type: 'Box' })).toBe(undefined)
  await ui.unmount()
  expect(await hasNote($)).toBe(true)
})

test("the fork's language sample is the person's first typed message that isn't a slash command", async ($, on) => {
  const rig = engine(on, 'NONE')
  // A slash command first: no sample yet, the instruction alone.
  await $.prompt.submit({ text: `/${shape.name} sample`, ...typed })
  await turn($, rig, 't1', N)
  expect(rig.calls.prompts[0]).toContain('<their_messages>\nprompt t1\n</their_messages>')
  expect(rig.calls.prompts[0]).not.toContain(`/${shape.name} sample`)
  // Later messages (maybe a reply button's label, which arrives just like typing) leave it as it is.
  await turn($, rig, 't2', N)
  expect(rig.calls.prompts[1]).toContain('<their_messages>\nprompt t1\n</their_messages>')
  expect(rig.calls.prompts[1]).not.toContain('prompt t2')
  // A slash command's own words count from three words on; a setting's value doesn't.
  expect(ownWords('/code-review high the latest commits')).toBe('high the latest commits')
  expect(ownWords('/review\nzkontroluj prosím ty změny')).toBe('zkontroluj prosím ty změny')
  expect(ownWords('/model opus')).toBe('')
  // Flags are left out: an English flag name says nothing about the language.
  expect(ownWords('/code-review --fix zkontroluj ty změny')).toBe('zkontroluj ty změny')
  expect(ownWords('/code-review high --fix -v --max-findings=5')).toBe('')
  expect(ownWords('/')).toBe('')
  expect(ownWords('  ahoj  ')).toBe('ahoj')
  // Without any, the instruction alone.
  expect(instructions(shape, [])).not.toContain('<their_messages>')
  expect(instructions(shape, [], '', [], 'ahoj, jak to jde')).toContain('<their_messages>\nahoj, jak to jde\n</their_messages>')
})

test('a prompt sent while the fork runs leaves its note shown: it is paid for, and notes outlive prompts', async ($, on) => {
  const rig = engine(on, NOTE)
  // The fork answers only after the person sent another prompt.
  rig.calls.meanwhile = () => $.prompt.submit({ text: 'sent meanwhile', ...typed })
  await turn($, rig, 't1', N)
  expect(outcomes(rig)).toEqual(['shown'])
  expect(await hasNote($)).toBe(true)
})

test('/<name> off while the fork runs drops its note as muted, and unmuting shows nothing', async ($, on) => {
  const rig = engine(on, NOTE)
  on('command.run', () => ({ text: '' }) as never)
  rig.calls.meanwhile = () => $.command.run(cmd('off'))
  await turn($, rig, 't1', N)
  expect(outcomes(rig)).toEqual(['muted'])
  await $.command.run(cmd('on'))
  expect(await hasNote($)).toBe(false)
  expect((rig.store.get('notes') as { outcome: string }[]).map(e => e.outcome)).toEqual(['muted'])
})

test('two Dismisses in a row count two ignores', async ($, on) => {
  const rig = engine(on, NOTE)
  await turn($, rig, 't1', N)
  rig.calls.reply = JSON.stringify({ tag: TAG, topic: 'Second thing', note: 'A newer note arrived.' })
  await turn($, rig, 't2', N)
  // Store reads held: the second Dismiss lands while the first still waits to read the count.
  let open = () => {}
  rig.calls.gate = new Promise<void>(resolve => { open = resolve })
  const ui = await band($, SURFACE)
  const first = ui.press({ key: 'dismiss' })
  await rig.clock.advance(0)
  const second = ui.press({ key: 'dismiss' })
  await rig.clock.advance(0)
  open()
  rig.calls.gate = undefined
  await Promise.all([first, second])
  await ui.unmount()
  expect(rig.store.get('ignoredInARow')).toBe(2)
  expect(rig.store.get('skipsLeft')).toBe(skipsAfter(shape, 2))
  // Two in a row is where the shape asks, if its askAt is 2.
  expect(await hasNote($)).toBe(askAt(shape) === 2)
})

// Shows a note on a topic of its own (no duplicate) and dismisses it, `k` times, numbering topics from `from`.
async function dismissInARow($: Engine, rig: Rig, k: number, from = 1) {
  for (let i = from; i < from + k; i++) {
    rig.calls.reply = JSON.stringify({ tag: TAG, topic: `Thing ${i}`, note: `Note number ${i}.` })
    await turn($, rig, `d${i}`, N)
    const ui = await band($, SURFACE)
    await ui.press({ key: 'dismiss' })
    await ui.unmount()
  }
}

test('askAt dismissed in a row asks instead of guessing; Fewer notes (also 0) starts the backoff', async ($, on) => {
  const rig = engine(on, NOTE)
  await dismissInARow($, rig, askAt(shape) - 1)
  expect(await hasNote($)).toBe(false)
  await dismissInARow($, rig, 1, askAt(shape))
  const ui = await band($, SURFACE)
  expect((await ui.find({ type: 'Box' }))?.text).toContain('Fewer notes from now on?')
  expect(await ui.find({ key: 'mute' })).not.toBe(undefined)
  expect(await ui.find({ key: 'keep' })).not.toBe(undefined)
  expect(await ui.find({ key: 'act' })).toBe(undefined)
  await ui.press({ key: 'dismiss' })
  await ui.unmount()
  expect(await hasNote($)).toBe(false)
  expect(rig.store.get('ignoredInARow')).toBe(askAt(shape) + 1)
  expect(rig.store.get('skipsLeft')).toBe(skipsAfter(shape, askAt(shape) + 1))
  const did = (rig.store.get('notes') as { did?: string[] }[]).at(-1)?.did
  expect(did).toEqual(['Dismiss', 'Fewer notes'])
})

test('Keep them coming: no backoff, and Dismiss counts nothing for the rest of the session', async ($, on) => {
  const rig = engine(on, NOTE)
  await dismissInARow($, rig, askAt(shape))
  const ui = await band($, SURFACE)
  await ui.press({ key: 'keep' })
  await ui.unmount()
  expect(rig.store.get('ignoredInARow')).toBe(0)
  expect(rig.store.get('skipsLeft')).toBe(0)
  const forks = rig.calls.forks
  rig.calls.reply = JSON.stringify({ tag: TAG, topic: 'Later thing', note: 'Another note.' })
  await turn($, rig, 'later', N)
  expect(rig.calls.forks).toBe(forks + 1)
  const ui2 = await band($, SURFACE)
  await ui2.press({ key: 'dismiss' })
  await ui2.unmount()
  expect(rig.store.get('ignoredInARow')).toBe(0)
  expect((rig.store.get('notes') as { did?: string[] }[]).at(-2)?.did).toEqual(['Dismiss', 'Keep them coming'])
})

test('Mute this session: the band empties and no more checks run, as with /<name> off', async ($, on) => {
  const rig = engine(on, NOTE)
  on('command.run', () => ({ text: '' }) as never)
  await dismissInARow($, rig, askAt(shape))
  const ui = await band($, SURFACE)
  await ui.press({ key: 'mute' })
  await ui.unmount()
  expect(await hasNote($)).toBe(false)
  const forks = rig.calls.forks
  rig.calls.reply = JSON.stringify({ tag: TAG, topic: 'Later thing', note: 'Another note.' })
  await turn($, rig, 'later', N)
  expect(rig.calls.forks).toBe(forks)
  expect((await $.command.run(cmd(''))).text).toContain('Muted in this session')
  expect(rig.store.get('ignoredInARow')).toBe(0)
})

test('a sample is inert: no button on it touches understood, the backoff or the log', async ($, on) => {
  const rig = engine(on, 'NONE')
  on('command.run', () => ({ text: '' }) as never)
  rig.store.set('ignoredInARow', 5)
  // I know this, where the shape has it.
  await $.command.run(cmd('sample'))
  let ui = await band($, SURFACE)
  await ui.press({ key: (await ui.find({ key: 'known' })) !== undefined ? 'known' : 'dismiss' })
  await ui.unmount()
  // The explainer, where the sample has one, then the action.
  await $.command.run(cmd('sample'))
  ui = await band($, SURFACE)
  if ((await ui.find({ key: 'learn' })) !== undefined) await ui.press({ key: 'learn' })
  await ui.press({ key: 'act' })
  await ui.unmount()
  expect(await hasNote($)).toBe(false)
  expect(rig.calls.filled.length).toBe(1)
  expect(rig.store.get('ignoredInARow')).toBe(5)
  expect(rig.store.get('notes')).toBe(undefined)
})

// What this pins: after Newer, Dismiss takes the note on screen and marks that note's own log entry, the other stays. What it
// can't stage: a press landing on a drawing older than the last Older / Newer, which is why handlers take the note they were drawn
// with — ui.press always presses the current drawing (an index-based Dismiss passes this test too, checked).
test('after Newer, Dismiss takes the note on screen and marks its own entry', async ($, on) => {
  const rig = engine(on, NOTE)
  await turn($, rig, 't1', N)
  rig.calls.reply = JSON.stringify({ tag: TAG, topic: 'Second thing', note: 'A newer note arrived.' })
  await turn($, rig, 't2', N)
  const first = await band($, SURFACE)
  const other = await band($, SURFACE)
  await other.press({ key: 'newer' })
  await other.unmount()
  const drawn = (await first.find({ type: 'Box' }))?.text ?? ''
  await first.press({ key: 'dismiss' })
  await first.unmount()
  const left = await band($, SURFACE)
  const leftText = (await left.find({ type: 'Box' }))?.text ?? ''
  await left.unmount()
  const [gone, kept] = drawn.includes('We set effort to medium.')
    ? ['We set effort to medium.', 'A newer note arrived.']
    : ['A newer note arrived.', 'We set effort to medium.']
  expect(leftText).toContain(kept)
  expect(leftText).not.toContain(gone)
  const did = (rig.store.get('notes') as { note: { note: string }; did?: string[] }[]).map(e => [e.note.note, e.did])
  expect(did).toContainEqual([gone, ['Dismiss']])
  expect(did).toContainEqual([kept, undefined])
})

test('low effort only on models that take effort per message', () => {
  for (const m of ['claude-fable-5-1', 'claude-fable-5-2', 'claude-mythos-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
    expect(lowEffortKeepsCache(m)).toBe(true)
  }
  for (const m of ['claude-fable-5', 'claude-mythos-5-1', 'claude-opus-5', 'claude-sonnet-4-6', 'claude-opus-5-50', 'us.anthropic.claude-opus-5-5-v1:0']) {
    expect(lowEffortKeepsCache(m)).toBe(false)
  }
})

// A shape at 'low' asks for it on a per-message model only; at 'session' the fork never names an effort. Neither is told to hurry.
test('the fork runs at the effort the shape picks, never told to hurry, and the log says which', async ($, on) => {
  const rig = engine(on, 'NONE')
  const low = shape.effort === 'low' ? 'low' : undefined
  await turn($, rig, 't1', N)
  expect(rig.calls.efforts).toEqual([low])
  await turn($, rig, 't2', N, {}, { model: 'claude-opus-5' })
  expect(rig.calls.efforts).toEqual([low, undefined])
  await turn($, rig, 't3', N, {}, { effort: 7 })
  expect(rig.calls.efforts).toEqual([low, undefined, undefined])
  expect(rig.calls.prompts.every(p => !/without thinking|straight away/.test(p))).toBe(true)
  expect(efforts(rig)).toEqual([low ?? 'session', 'session', 'session'])
})

test('a low-effort fork that writes more to the cache than it reads stops low effort for the session', async ($, on) => {
  const rig = engine(on, 'NONE')
  rig.calls.usage = { ...USAGE, cache_read_input_tokens: 20_000, cache_creation_input_tokens: 150_000 }
  await turn($, rig, 't1', N)
  await turn($, rig, 't2', N)
  expect(rig.calls.efforts).toEqual([shape.effort === 'low' ? 'low' : undefined, undefined])
})

test('/<name> runs mid-turn instead of waiting for the turn to end', async ($, on) => {
  engine(on, NOTE)
  const specs: { name: string; immediate?: true }[] = []
  on('command.register', (_, e) => {
    specs.push(e)
    return { value: { command: e.name } } as never
  })
  on('session.start', (_, e) => e as never)
  await $.session.start({ cwd: '/' } as never)
  expect(specs.find(s => s.name === shape.name)?.immediate).toBe(true)
})

test('instructions and parse: the explainer only when the shape asks for one; understood topics are listed', async () => {
  const text = instructions(shape, [], '', ['Known thing'])
  expect(text).toContain('already know about these')
  expect(text).toContain('- Known thing')
  expect(instructions(shape, [])).not.toContain('already know about')
  if (shape.explain !== null) {
    expect(text).toContain('"explain"')
    expect(text).toContain(`at most ${shape.explain.maxWords} words: ${shape.explain.style}`)
    expect(parse(shape, NOTE_X)?.explain).toBe(EXPLAIN)
  } else {
    expect(text).not.toContain('"explain"')
    expect(parse(shape, NOTE_X)?.explain).toBe(undefined)
  }
})

if (shape.explain !== null) {
  const label = shape.explain.label
  test(`${label} opens the explainer, keeps the action, resets the backoff, and Close then clears it without an ignore`, async ($, on) => {
    const rig = engine(on, NOTE_X)
    rig.store.set('ignoredInARow', 5)
    await turn($, rig, 't1', N)
    const ui = await band($, SURFACE)
    expect((await ui.find({ type: 'Box' }))?.text).not.toContain('Replies come faster.')
    expect(await ui.find({ key: 'act' })).toBe(undefined)
    await ui.press({ key: 'learn' })
    expect((await ui.find({ type: 'Box' }))?.text).toContain('Replies come faster.')
    expect(await ui.find({ key: 'learn' })).toBe(undefined)
    expect(await ui.find({ key: 'act' })).not.toBe(undefined)
    expect(await ui.find({ key: 'known' })).toBe(undefined)
    expect((await ui.find({ key: 'dismiss' }))?.text).toBe('Close')
    expect(rig.store.get('ignoredInARow')).toBe(0)
    await ui.press({ key: 'dismiss' })
    await ui.unmount()
    expect(await hasNote($)).toBe(false)
    expect(rig.store.get('ignoredInARow')).toBe(0)
    // Both presses, in order, on the note's own entry in the log.
    expect((rig.store.get('notes') as { did?: string[] }[])[0]?.did).toEqual([label, 'Close'])
  })

  test(`Back folds the ${label} explainer away, and a Dismiss after it is no ignore`, async ($, on) => {
    const rig = engine(on, NOTE_X)
    rig.store.set('ignoredInARow', 5)
    await turn($, rig, 't1', N)
    const ui = await band($, SURFACE)
    expect(await ui.find({ key: 'back' })).toBe(undefined)
    await ui.press({ key: 'learn' })
    await ui.press({ key: 'back' })
    expect((await ui.find({ type: 'Box' }))?.text).not.toContain('Replies come faster.')
    expect(await ui.find({ key: 'back' })).toBe(undefined)
    expect(await ui.find({ key: 'learn' })).not.toBe(undefined)
    expect(await ui.find({ key: 'act' })).toBe(undefined)
    expect((await ui.find({ key: 'dismiss' }))?.text).toBe('Dismiss')
    await ui.press({ key: 'dismiss' })
    await ui.unmount()
    expect(await hasNote($)).toBe(false)
    expect(rig.store.get('ignoredInARow')).toBe(0)
    expect((rig.store.get('notes') as { did?: string[] }[])[0]?.did).toEqual([label, 'Back', 'Dismiss'])
  })

  test(`the action sends the ${label} details with the note`, async ($, on) => {
    const rig = engine(on, NOTE_X)
    await turn($, rig, 't1', N)
    const ui = await band($, SURFACE)
    await ui.press({ key: 'learn' })
    await ui.press({ key: 'act' })
    await ui.unmount()
    expect(rig.calls.filled[0]).toContain('Replies come faster.')
    expect(rig.calls.filled[0]).toBe(
      shape.action.prompt({ tag: TAG, topic: 'Effort lowered', note: 'We set effort to medium.', explain: EXPLAIN }),
    )
  })

  test(`no ${label} button when the fork wrote no explainer`, async ($, on) => {
    const rig = engine(on, NOTE)
    await turn($, rig, 't1', N)
    const ui = await band($, SURFACE)
    expect(await ui.find({ key: 'learn' })).toBe(undefined)
    expect(await ui.find({ key: 'act' })).not.toBe(undefined)
    await ui.unmount()
  })
}

if (shape.knownLabel !== null) {
  test(`${shape.knownLabel} hides the topic for the rest of the session and tells the fork; a new session asks afresh`, async ($, on) => {
    const rig = engine(on, NOTE)
    await turn($, rig, 't1', N)
    const ui = await band($, SURFACE)
    await ui.press({ key: 'known' })
    await ui.unmount()
    expect(await hasNote($)).toBe(false)
    expect((rig.store.get('notes') as { did?: string[] }[])[0]?.did).toEqual([shape.knownLabel])
    await turn($, rig, 't2', N)
    expect(rig.calls.prompts[1]).toMatch(/already know about these[^\n]*:\n- Effort lowered/)
    expect(rig.calls.prompts[1]).not.toContain('Already flagged')
    expect(await hasNote($)).toBe(false)
    expect((rig.store.get('notes') as { outcome: string }[]).map(e => e.outcome)).toEqual(['shown', 'duplicate'])
    // Another session: neither list, and the same topic is shown again.
    rig.calls.session = { id: 'bbbbbbbb-2222', transcript: '' }
    await turn($, rig, 't3', N)
    expect(rig.calls.prompts[2]).not.toContain('already know about these')
    expect(rig.calls.prompts[2]).not.toContain('Already flagged')
    expect(await hasNote($)).toBe(true)
  })
} else {
  test('no understood button when the shape has none', async ($, on) => {
    const rig = engine(on, NOTE)
    await turn($, rig, 't1', N)
    const ui = await band($, SURFACE)
    expect(await ui.find({ key: 'known' })).toBe(undefined)
    await ui.unmount()
  })
}


// A prompt nobody typed, then a turn of `requests` model requests.
async function untypedTurn($: Engine, rig: Rig, turnId: string, kind: string, requests: number) {
  await $.prompt.submit({ text: `from ${kind}`, wait: false, origin: { kind } } as never)
  for (let index = 0; index < requests; index++) {
    for await (const _ of $.turn.step({ turnId, index, model: 'claude-opus-5-5', messageCount: index + 1 })) {
      // no chunks
    }
    await rig.clock.advance(0)
  }
  await $.turn.complete({
    answer: `final answer ${turnId}`, durationMs: 10, isAborted: false, turnId, reason: 'answer',
  } as TurnCompleteInput)
  await rig.clock.advance(0)
}

for (const first of ['sdk', 'scheduled-trigger', 'task-notification']) {
  test(`an automated session (${first}) is never checked, even after another session messages it`, async ($, on) => {
    const rig = engine(on, NOTE)
    await untypedTurn($, rig, 't1', first, 2 * N + 1)
    await untypedTurn($, rig, 't2', 'peer', 2 * N + 1)
    await $.turn.complete({
      answer: 'Deployed and verified, done.', durationMs: 10, isAborted: false, turnId: 'w', reason: 'answer', agentId: 'w1',
    } as TurnCompleteInput)
    await rig.clock.advance(0)
    expect(rig.calls.forks).toBe(0)
  })
}

// Started sessions are the shape's choice (spawnedOrigins non-empty).
const watches = shape.spawnedOrigins.length > 0

for (const kind of shape.spawnedOrigins) {
  test(`a session started by another one (${kind}) is checked although nobody typed, but not when headless`, async ($, on) => {
    const rig = engine(on, 'NONE')
    await untypedTurn($, rig, 't1', kind, N)
    expect(rig.calls.forks).toBe(1)
  })

  test(`a headless session started by ${kind} is not checked`, async ($, on) => {
    const rig = engine(on, 'NONE', [])
    await untypedTurn($, rig, 't1', kind, 2 * N + 1)
    expect(rig.calls.forks).toBe(0)
  })
}

// Typed here, then the person typed in another session, then this session's turn runs on.
async function leftBehind($: Engine, rig: Rig) {
  await $.prompt.submit({ text: 'go', ...typed })
  await rig.clock.advance(0)
  rig.store.set('active', { sessionId: OTHER, at: 1 })
  for (let index = 0; index < N; index++) {
    for await (const _ of $.turn.step({ turnId: 't1', index, model: 'claude-opus-5-5', messageCount: index + 1 })) {
      // no chunks
    }
    await rig.clock.advance(0)
  }
  await $.turn.complete({
    answer: 'final answer', durationMs: 10, isAborted: false, turnId: 't1', reason: 'answer',
  } as TurnCompleteInput)
  await rig.clock.advance(0)
}

if (shape.relay) {
  test('a note found while the person types elsewhere goes to the inbox with the session title, and stays here too', async ($, on) => {
    const rig = engine(on, NOTE)
    rig.calls.session.transcript = titleRow('customTitle', 'Strata updates review')
    await leftBehind($, rig)
    expect(await hasNote($)).toBe(true)
    expect(rig.store.get('inbox')).toEqual([
      expect.objectContaining({
        from: ME, place: 'web-x', title: 'Strata updates review', note: expect.objectContaining({ note: 'We set effort to medium.' }),
      }),
    ])
  })

  test('the session the person types in shows relayed notes, marked, and the action names where they came from', async ($, on) => {
    const rig = engine(on, 'NONE')
    const relayed = { tag: TAG, topic: 'Deploy unchecked', note: 'Relayed claim.' }
    rig.store.set('inbox', [
      { from: OTHER, place: 'api-server', title: 'Fix the deploy', at: Date.now(), note: relayed },
      { from: ME, place: 'web-x', at: Date.now(), note: { tag: TAG, topic: 'own', note: 'My own note.' } },
    ])
    await $.prompt.submit({ text: 'hi', ...typed })
    await rig.clock.advance(0)
    expect(rig.store.get('inbox')).toEqual([])
    const ui = await band($, SURFACE)
    const text = (await ui.find({ type: 'Box' }))?.text ?? ''
    expect(text).toContain('Relayed claim.')
    expect(text).toContain('api-server · Fix the deploy')
    expect(text).not.toContain('My own note.')
    if ((await ui.find({ key: 'act' })) === undefined) await ui.press({ key: 'learn' })
    if ((await ui.find({ key: 'act' })) !== undefined) {
      await ui.press({ key: 'act' })
      expect(rig.calls.filled[0]).toContain(`From another Claude session (project api-server, "Fix the deploy", session ${OTHER})`)
    }
    await ui.unmount()
  })
}

if (shape.relay) {
  test('a press on either copy of a relayed note clears the other, without counting a second ignore', async ($, on) => {
    const rig = engine(on, 'NONE')
    const at = Date.now()
    const relayed = [1, 2, 3].map(i => ({ from: OTHER, place: 'p', at, loggedAt: i, note: { tag: TAG, topic: `t${i}`, note: `Relayed ${i}.` } }))
    rig.store.set('notes', relayed.map(r => ({ at: r.loggedAt, outcome: 'shown', note: r.note, session: { id: OTHER } })))
    rig.store.set('inbox', relayed)
    await $.prompt.submit({ text: 'hi', ...typed })
    await rig.clock.advance(0)
    const ui = await band($, SURFACE)
    const text = async () => (await ui.find({ type: 'Box' }))?.text ?? ''
    expect(await text()).toContain('Relayed 1.')
    expect(await text()).toContain('1/3')
    // The session it came from: the action on note 1, and later a look at note 3's explainer (no clearing press).
    const notes = rig.store.get('notes') as { at: number; did?: string[] }[]
    rig.store.set('notes', notes.map(e => (e.at === 1 ? { ...e, did: [shape.action.label] } : e.at === 3 ? { ...e, did: ['Back'] } : e)))
    const ignored = rig.store.get('ignoredInARow')
    // The next poll (every 15 s, each typed prompt, each turn end).
    await $.prompt.submit({ text: 'later', ...typed })
    await rig.clock.advance(0)
    // Note 1 is gone here too, and nothing counted as an ignore.
    expect(await text()).not.toContain('Relayed 1.')
    expect(await text()).toContain('1/2')
    await ui.press({ key: 'newer' })
    expect(await text()).toContain('Relayed 3.')
    expect(rig.store.get('ignoredInARow')).toBe(ignored)
    // A press here goes onto the same entry, which is what the other session reads.
    await ui.press({ key: 'dismiss' })
    expect((rig.store.get('notes') as { at: number; did?: string[] }[]).find(e => e.at === 3)?.did).toEqual(['Back', 'Dismiss'])
    await ui.unmount()
  })
}

if (shape.relay) {
  test("relayed notes all join the band, and however many there are, this session's own checks still run", async ($, on) => {
    const rig = engine(on, NOTE)
    const at = Date.now()
    rig.store.set('inbox', [1, 2, 3].map(i => ({ from: OTHER, place: 'p', at, note: { tag: TAG, topic: `t${i}`, note: `Relayed ${i}.` } })))
    await $.prompt.submit({ text: 'hi', ...typed })
    await rig.clock.advance(0)
    const ui = await band($, SURFACE)
    expect((await ui.find({ type: 'Box' }))?.text).toContain('1/3')
    await turn($, rig, 't1', N)
    expect(rig.calls.forks).toBe(1)
    expect(outcomes(rig)).toEqual(['shown'])
    expect((await ui.find({ type: 'Box' }))?.text).toContain('1/4')
    for (let i = 0; i < 3; i++) await ui.press({ key: 'newer' })
    expect((await ui.find({ type: 'Box' }))?.text).toContain('We set effort to medium.')
    await ui.unmount()
  })
}

if (shape.notifyAfterMs !== null) {
  const after = shape.notifyAfterMs
  test('a note found while the person types elsewhere raises a notification that waits and is dropped on return', async ($, on) => {
    const rig = engine(on, NOTE)
    await leftBehind($, rig)
    expect(rig.calls.notified).toEqual([{ text: 'We set effort to medium.', delayMs: after, untilBack: true }])
  })

  test('no notification for a note in the session the person types in', async ($, on) => {
    const rig = engine(on, NOTE)
    await turn($, rig, 't1', N)
    expect(await hasNote($)).toBe(true)
    expect(rig.calls.notified).toEqual([])
  })
}

if (shape.workerGate !== null) {
  test("a subagent's report that claims it is done is checked against the subagent's own last steps", async ($, on) => {
    const rig = engine(on, 'NONE')
    await $.prompt.submit({ text: 'build it', ...typed })
    await rig.clock.advance(0)
    await $.turn.complete({
      answer: 'Deployed and verified, done.', durationMs: 10, isAborted: false, turnId: 'w', reason: 'answer', agentId: 'w1',
    } as TurnCompleteInput)
    await rig.clock.advance(0)
    expect(rig.calls.forks).toBe(1)
    expect(rig.calls.prompts[0]).toContain('<subagent_report>\nDeployed and verified, done.\n</subagent_report>')
    expect(rig.calls.prompts[0]).toContain('exit 1: rsync failed')
    expect((rig.store.get('checks') as { trigger: string }[]).map(c => c.trigger)).toEqual(['worker'])
  })
}

if (watches) {
  test('a desktop session another one started is checked whatever its first origin; without a parent an sdk run is not', async ($, on) => {
    const rig = engine(on, 'NONE', [SURFACE], PARENT)
    await untypedTurn($, rig, 't1', 'sdk', N)
    expect(rig.calls.forks).toBe(1)
  })

  test('a started session nobody opened (drawn nowhere) is still checked', async ($, on) => {
    const rig = engine(on, 'NONE', [], PARENT)
    await untypedTurn($, rig, 't1', 'sdk', N)
    expect(rig.calls.forks).toBe(1)
  })
} else {
  test('a shape without spawnedOrigins leaves a session another one started alone, and asks the app nothing', async ($, on) => {
    const rig = engine(on, NOTE, [SURFACE], PARENT)
    await untypedTurn($, rig, 't1', 'sdk', 2 * N + 1)
    await untypedTurn($, rig, 't2', 'peer', 2 * N + 1)
    await $.prompt.submit({ text: 'now typed', ...typed })
    await rig.clock.advance(0)
    expect(rig.calls.forks).toBe(0)
    if (!shape.relay) expect(rig.calls.asked).toBe(0)
  })
}

test('a session started from a scheduled task\'s run, however deep, is not checked', async ($, on) => {
  const rig = engine(on, NOTE, [SURFACE], PARENT, { sessionId: PARENT, scheduledTaskId: 'nightly' })
  await untypedTurn($, rig, 't1', 'sdk', 2 * N + 1)
  await $.turn.complete({
    answer: 'Deployed and verified, done.', durationMs: 10, isAborted: false, turnId: 'w', reason: 'answer', agentId: 'w1',
  } as TurnCompleteInput)
  await rig.clock.advance(0)
  expect(rig.calls.forks).toBe(0)
  expect(rig.store.get('inbox') ?? []).toEqual([])
})

test('a started session that was moved to top level is not checked', async ($, on) => {
  const rig = engine(on, 'NONE')
  on('tool.call', { tool: 'mcp__ccd_session_mgmt__get_session' }, () => ({
    result: JSON.stringify({ sessionId: LOCAL_ME, parentSessionId: PARENT, detached: true }),
  }) as never)
  await untypedTurn($, rig, 't1', 'sdk', 2 * N + 1)
  expect(rig.calls.forks).toBe(0)
})

if (shape.relay) {
  test('a note in a started session goes to the session that started it', async ($, on) => {
    const rig = engine(on, NOTE, [SURFACE], PARENT)
    await untypedTurn($, rig, 't1', 'sdk', N)
    expect(rig.store.get('inbox')).toEqual([expect.objectContaining({ from: ME, to: PARENT })])
  })

  test('a session takes the notes addressed to it even when the person types elsewhere, and leaves the rest', async ($, on) => {
    const rig = engine(on, 'NONE')
    const other = { from: OTHER, place: 'b', at: Date.now(), note: { tag: TAG, topic: 'b', note: 'For someone else.' }, to: 'local_x' }
    rig.store.set('active', { sessionId: OTHER, at: 1 })
    rig.store.set('inbox', [
      { from: OTHER, place: 'docs-site', at: Date.now(), note: { tag: TAG, topic: 'a', note: 'For me.' }, to: LOCAL_ME },
      other,
    ])
    await untypedTurn($, rig, 't1', 'task-notification', 0)
    expect(rig.store.get('inbox')).toEqual([other])
    expect(await hasNote($)).toBe(true)
  })
}

if (shape.workerGate !== null) {
  test('at most two subagent reports are checked per turn of the main loop; a new turn starts the count over', async ($, on) => {
    const rig = engine(on, 'NONE')
    await $.prompt.submit({ text: 'build it', ...typed })
    await rig.clock.advance(0)
    for (const w of ['w1', 'w2', 'w3']) {
      await $.turn.complete({
        answer: 'Deployed and verified.', durationMs: 10, isAborted: false, turnId: w, reason: 'answer', agentId: w,
      } as TurnCompleteInput)
      await rig.clock.advance(0)
    }
    expect(rig.calls.forks).toBe(2)
    await turn($, rig, 't2', 0)
    await $.turn.complete({
      answer: 'Deployed and verified.', durationMs: 10, isAborted: false, turnId: 'w4', reason: 'answer', agentId: 'w4',
    } as TurnCompleteInput)
    await rig.clock.advance(0)
    expect((rig.store.get('checks') as { trigger: string }[]).filter(c => c.trigger === 'worker').length).toBe(3)
  })
}
