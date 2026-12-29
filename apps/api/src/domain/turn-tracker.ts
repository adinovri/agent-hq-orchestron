interface Line {
  type?: string
  subtype?: string
  operation?: string
  content?: unknown
  isMeta?: boolean
  isSidechain?: boolean
  isCompactSummary?: boolean
  message?: { content?: unknown }
}

/**
 * Follows a Claude transcript line by line and says when Claude is done.
 *
 * A turn of the model ends with a `turn_duration` line. A command Claude
 * handles by itself, such as `/context`, has no turn: all there is is its
 * output, or a warning that there is no such command. Some of these also work
 * while a turn is going on, and then they don't end anything.
 *
 * What is sent during a turn goes into a queue, and its comings and goings are
 * in the transcript. Claude is not done before that is empty.
 */
export class TurnTracker {
  /** Sent, and the transcript has yet to mention it. */
  private sent = 0
  /** In Claude's queue. */
  private queued = 0
  /** Taken out of the queue to run, and yet to show up as a prompt. The line
   *  that says so may come before the one that ends the turn before it. */
  private taken = 0

  /** `open`: a turn of the model is already under way. */
  constructor(public open = false) {}

  /** Whether more is to come after the turn that is going on. */
  get pending(): boolean {
    return this.sent + this.queued + this.taken > 0
  }

  copy(): TurnTracker {
    return Object.assign(new TurnTracker(), this)
  }

  /** A prompt is about to go in during a turn. */
  expect(): void {
    this.sent++
  }

  /** The turn was cut short. What is in the queue still runs. */
  cut(): void {
    this.open = false
  }

  /** There turned out to be nothing more to come. */
  forget(): void {
    this.sent = this.queued = this.taken = 0
  }

  feed(raw: unknown): 'turn' | 'command' | null {
    const line = raw as Line | null
    if (!line || line.isSidechain) return null
    if (line.type === 'queue-operation') this.queue(line.operation)
    if (line.type === 'system') {
      if (line.subtype === 'turn_duration') return this.end('turn')
      if (line.subtype === 'local_command') {
        if (isCommandName(line.content)) this.arrived()
        return isCommandOutput(line.content) && !this.open ? this.end('command') : null
      }
      if (line.subtype === 'informational' && typeof line.content === 'string' && line.content.startsWith('Unknown command: ')) {
        this.arrived()
        return this.open ? null : this.end('command')
      }
      return null
    }
    if (line.type === 'assistant') this.open = true
    if (line.type === 'user' && !line.isMeta && !line.isCompactSummary) {
      const content = line.message?.content
      if (isCommandOutput(content)) return this.open ? null : this.end('command')
      if (isInterruption(content)) return this.end('turn')
      if (!isToolResult(content)) this.arrived()
      // The line above such output names the command. A skill is named too, but
      // the other way round, and starts a turn.
      if (!isCommandName(content)) this.open = true
    }
    return null
  }

  private end(how: 'turn' | 'command'): 'turn' | 'command' | null {
    this.open = false
    return this.pending ? null : how
  }

  private queue(operation: string | undefined): void {
    if (operation === 'enqueue') {
      this.queued++
      if (this.sent) this.sent--
    } else if (operation === 'popAll') {
      // Taken back to the input line, to be edited.
      this.queued = 0
    } else if (operation === 'dequeue' || operation === 'remove') {
      if (this.queued) this.queued--
      // `remove` is for one that joins the turn that is going on.
      if (operation === 'dequeue') this.taken++
    }
  }

  private arrived(): void {
    if (this.taken) this.taken--
    else if (this.sent) this.sent--
  }
}

/** The prompt that a transcript line holds, as it was typed. */
export function promptOf(raw: unknown): string | null {
  const line = raw as Line | null
  if (line?.type !== 'user' || line.isMeta || line.isSidechain || line.isCompactSummary) return null
  const content = line.message?.content
  if (isCommandOutput(content) || isInterruption(content) || isToolResult(content)) return null
  const text = typeof content === 'string' ? content : blocks(content).map((b) => b?.text ?? '').join('\n')
  const command = /<command-name>(.*?)<\/command-name>/.exec(text)
  if (!command || !text.startsWith('<command-')) return text || null
  return `${command[1]} ${/<command-args>([\s\S]*)<\/command-args>/.exec(text)?.[1] ?? ''}`.trim()
}

function isCommandName(content: unknown): boolean {
  return typeof content === 'string' && content.startsWith('<command-name>')
}

function isCommandOutput(content: unknown): boolean {
  return typeof content === 'string' && /^<local-command-std(out|err)>/.test(content)
}

function blocks(content: unknown): Array<{ type?: string; text?: string } | null> {
  return Array.isArray(content) ? content : []
}

function isToolResult(content: unknown): boolean {
  return blocks(content).some((b) => b?.type === 'tool_result')
}

function isInterruption(content: unknown): boolean {
  return blocks(content).some((b) => b?.type === 'text' && b.text?.startsWith('[Request interrupted by user'))
}
