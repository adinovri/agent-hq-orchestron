interface Line {
  type?: string
  subtype?: string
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
 */
export class TurnTracker {
  /** `open`: a turn of the model is already under way. */
  constructor(public open = false) {}

  feed(raw: unknown): 'turn' | 'command' | null {
    const line = raw as Line | null
    if (!line || line.isSidechain) return null
    if (line.type === 'system') {
      if (line.subtype === 'turn_duration') {
        this.open = false
        return 'turn'
      }
      const done = line.subtype === 'local_command'
        ? isCommandOutput(line.content)
        : line.subtype === 'informational' && typeof line.content === 'string' && line.content.startsWith('Unknown command: ')
      return done && !this.open ? 'command' : null
    }
    if (line.type === 'assistant') this.open = true
    if (line.type === 'user' && !line.isMeta && !line.isCompactSummary) {
      const content = line.message?.content
      if (isCommandOutput(content)) return this.open ? null : 'command'
      // The line above such output names the command. A skill is named too, but
      // the other way round, and starts a turn.
      if (!(typeof content === 'string' && content.startsWith('<command-name>'))) this.open = true
    }
    return null
  }
}

function isCommandOutput(content: unknown): boolean {
  return typeof content === 'string' && /^<local-command-std(out|err)>/.test(content)
}
