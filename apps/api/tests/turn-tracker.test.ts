import { describe, expect, it } from 'vitest'
import { TurnTracker, promptOf } from '../src/domain/turn-tracker.js'

// Lines as Claude Code 2.1.358 writes them, cut to what matters.
const prompt = { type: 'user', promptSource: 'typed', message: { content: 'hello' } }
const answer = { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } }
const end = { type: 'system', subtype: 'turn_duration', isMeta: false }
const context = [
  { type: 'system', subtype: 'local_command', content: '<command-name>/context</command-name>\n<command-message>context</command-message>' },
  { type: 'system', subtype: 'local_command', content: '<local-command-stdout>Context usage</local-command-stdout>' },
  { type: 'user', isMeta: true, message: { content: '## Context Usage' } },
]
const model = [
  { type: 'user', isMeta: true, message: { content: '<local-command-caveat>The command below was run directly' } },
  { type: 'user', message: { content: '<command-name>/model</command-name>\n<command-message>model</command-message>' } },
  { type: 'user', message: { content: '<local-command-stdout>Set model to x</local-command-stdout>' } },
]
const skill = [
  { type: 'user', message: { content: '<command-message>hello</command-message>\n<command-name>/hello</command-name>' } },
  { type: 'user', isMeta: true, message: { content: [{ type: 'text', text: 'Base directory for this skill: /x' }] } },
]

const run = (lines: unknown[], open = false) => {
  const turn = new TurnTracker(open)
  return lines.map((l) => turn.feed(l)).filter(Boolean)
}

describe('TurnTracker', () => {
  it('ends a turn with turn_duration', () => {
    expect(run([prompt, answer, end])).toEqual(['turn'])
  })

  it.each([['/context', context], ['/model', model]])('ends %s, which has no turn, with its output', (_, lines) => {
    expect(run(lines)).toEqual(['command'])
  })

  it('ends a command that does not exist', () => {
    expect(run([{ type: 'system', subtype: 'informational', content: 'Unknown command: /nope' }])).toEqual(['command'])
    expect(run([{ type: 'system', subtype: 'informational', content: 'Something else' }])).toEqual([])
  })

  it('ends /compact with its output, not with the summary above it', () => {
    const summary = { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued' } }
    expect(run([{ type: 'system', subtype: 'compact_boundary' }, summary, ...model])).toEqual(['command'])
  })

  it('waits for the turn a skill starts', () => {
    expect(run(skill)).toEqual([])
    expect(run([...skill, answer, end])).toEqual(['turn'])
  })

  it.each([['prompt', prompt], ['skill', skill[0]]])('lets a command in the middle of a turn pass (%s)', (_, start) => {
    expect(run([start, ...context, ...model, answer, ...context, end])).toEqual(['turn'])
  })

  it('does so too when it joins halfway', () => {
    expect(run([...context, end], true)).toEqual(['turn'])
  })

  it('takes a command after a turn as over again', () => {
    expect(run([prompt, answer, end, ...context])).toEqual(['turn', 'command'])
  })

  const queue = (operation: string) => ({ type: 'queue-operation', operation })
  const queued = { type: 'user', promptSource: 'queued', message: { content: 'next' } }
  const interrupted = { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }

  it('waits for what is in the queue', () => {
    // Two that run as one turn. The lines are in the order Claude wrote them.
    const lines = [prompt, queue('enqueue'), queue('enqueue'), queue('dequeue'), queue('dequeue'), answer, end, queued, queued]
    expect(run(lines)).toEqual([])
    expect(run([...lines, answer, end])).toEqual(['turn'])
  })

  it('does not wait for what joined the turn or was taken back', () => {
    const result = { type: 'user', message: { content: [{ type: 'tool_result', content: 'done' }] } }
    const joined = { type: 'attachment', attachment: { type: 'queued_command', prompt: 'next' } }
    expect(run([prompt, answer, queue('enqueue'), queue('remove'), result, joined, answer, end])).toEqual(['turn'])
    expect(run([prompt, queue('enqueue'), queue('enqueue'), queue('popAll'), answer, end])).toEqual(['turn'])
  })

  it('waits for commands in the queue, and for what is behind them', () => {
    expect(run([prompt, queue('enqueue'), queue('dequeue'), answer, end, ...context])).toEqual(['command'])
    const unknown = { type: 'system', subtype: 'informational', content: 'Unknown command: /nope' }
    const lines = [
      prompt, queue('enqueue'), queue('enqueue'), queue('enqueue'), queue('dequeue'), answer, end,
      queue('dequeue'), unknown, queue('dequeue'), { type: 'system', subtype: 'compact_boundary' }, ...model, queued,
    ]
    expect(run(lines)).toEqual([])
    expect(run([...lines, answer, end])).toEqual(['turn'])
  })

  it('takes an interrupt as the end, unless something is in the queue', () => {
    expect(run([prompt, interrupted])).toEqual(['turn'])
    expect(run([prompt, queue('enqueue'), queue('dequeue'), interrupted, queued])).toEqual([])
    expect(run([prompt, queue('enqueue'), queue('dequeue'), interrupted, queued, answer, end])).toEqual(['turn'])
  })

  it('waits for a prompt that was announced, be it queued or not', () => {
    const turn = new TurnTracker(true)
    turn.expect()
    expect([end, prompt, answer].map((l) => turn.feed(l))).toEqual([null, null, null])
    expect(turn.pending).toBe(false)
    expect(turn.feed(end)).toBe('turn')
    turn.expect()
    turn.feed(queue('enqueue'))
    turn.feed(queue('remove'))
    expect(turn.pending).toBe(false)
  })

  it('survives lines it does not know', () => {
    expect(run([null, 3, {}, { type: 'user' }, { type: 'system' }, { type: 'mode' }])).toEqual([])
  })
})

describe('promptOf', () => {
  it('gives prompts and commands as they were typed', () => {
    expect(promptOf(prompt)).toBe('hello')
    expect(promptOf({ type: 'user', message: { content: [{ type: 'image' }, { type: 'text', text: 'look' }] } })).toContain('look')
    expect(promptOf(skill[0])).toBe('/hello')
    const withArgs = '<command-message>greet</command-message>\n<command-name>/greet</command-name>\n<command-args>the world</command-args>'
    expect(promptOf({ type: 'user', message: { content: withArgs } })).toBe('/greet the world')
  })

  it('gives nothing for other lines', () => {
    const others = [
      answer, end, skill[1], model[0], model[2], null, { type: 'user' },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } },
      { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
      { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued' } },
    ]
    expect(others.map(promptOf)).toEqual(others.map(() => null))
  })
})
