import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { readJsonlFrom } from '@agent-hq-orchestron/file-store'

export interface TailerEvent {
  type: string
  sessionUuid: string
  event: unknown
}

const OFFSET_DEBOUNCE_MS = 50
/** How often to look without being told. `fs.watch` can't watch a folder that
 *  doesn't exist yet, which is where Claude puts the first transcript of a
 *  workspace, and on Linux it drops events now and then. */
const POLL_MS = 2_000

export interface TranscriptTailerOptions {
  /** Force starting offset (default: 0). */
  startOffset?: number
  /** Whether to persist offset to disk for restart resilience (default: true). */
  persistOffset?: boolean
  pollMs?: number
}

export class TranscriptTailer extends EventEmitter {
  private readonly offsetPath: string
  private offset = 0
  private watcher: fs.FSWatcher | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private readonly pollMs: number
  private draining: Promise<void> | null = null
  private drainAgain = false
  private closed = false
  private readonly persistOffsetEnabled: boolean

  constructor(
    private readonly sessionUuid: string,
    private readonly jsonlPath: string,
    private readonly dataDir: string,
    optionsOrStartOffset: TranscriptTailerOptions | number = {},
  ) {
    super()
    const opts: TranscriptTailerOptions =
      typeof optionsOrStartOffset === 'number'
        ? { startOffset: optionsOrStartOffset }
        : optionsOrStartOffset
    this.offset = opts.startOffset ?? 0
    this.persistOffsetEnabled = opts.persistOffset ?? true
    this.pollMs = opts.pollMs ?? POLL_MS
    this.offsetPath = path.join(dataDir, 'sessions', `${sessionUuid}.offset`)
  }

  async start(): Promise<void> {
    // Restore persisted offset only if enabled AND caller did not pin startOffset explicitly
    if (this.persistOffsetEnabled && this.offset === 0) {
      try {
        const raw = await fsPromises.readFile(this.offsetPath, 'utf8')
        this.offset = parseInt(raw.trim(), 10) || 0
      } catch {
        // no prior offset — start from 0
      }
    }

    // Drain any existing content first
    await this.drain()
    // A listener may have closed it over what it was just given.
    if (this.closed) return

    // Watch for new content
    try {
      this.watcher = fs.watch(path.dirname(this.jsonlPath), { persistent: false }, async (event, filename) => {
        if (this.closed) return
        if (filename && !this.jsonlPath.endsWith(filename)) return
        this.scheduleDrain()
      })
      this.watcher.on('error', () => { this.watcher?.close(); this.watcher = null })
    } catch { /* the poll below has it covered */ }

    this.pollTimer = setInterval(() => this.drain().catch(() => {}), this.pollMs)
    this.pollTimer.unref()
  }

  private scheduleDrain() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => this.drain().catch(() => {}), OFFSET_DEBOUNCE_MS)
  }

  /** One at a time, or two readers would hand out the same lines twice. */
  private drain(): Promise<void> {
    this.drainAgain = true
    this.draining ??= (async () => {
      try {
        while (this.drainAgain && !this.closed) {
          this.drainAgain = false
          await this.readNew()
        }
      } finally {
        this.draining = null
      }
    })()
    return this.draining
  }

  private async readNew(): Promise<void> {
    const { lines, newOffset } = await readJsonlFrom(this.jsonlPath, this.offset)

    for (const line of lines) {
      if (this.closed) break
      this.emit('event', { type: 'transcript', sessionUuid: this.sessionUuid, event: line } satisfies TailerEvent)
    }

    if (newOffset !== this.offset) {
      this.offset = newOffset
      if (this.persistOffsetEnabled) {
        await this.persistOffset()
      }
    }
  }

  private async persistOffset(): Promise<void> {
    const dir = path.dirname(this.offsetPath)
    await fsPromises.mkdir(dir, { recursive: true })
    await fsPromises.writeFile(this.offsetPath, String(this.offset), 'utf8')
  }

  close(): void {
    this.closed = true
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    if (this.pollTimer) clearInterval(this.pollTimer)
    if (this.watcher) {
      this.watcher.close()
      this.watcher = null
    }
  }
}
