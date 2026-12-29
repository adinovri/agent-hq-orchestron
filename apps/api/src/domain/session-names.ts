import path from 'node:path'
import { readJson, writeJson } from '@agent-hq-orchestron/file-store'
import { sessionNameKey } from '@agent-hq-orchestron/shared'

interface NameEntry {
  name: string
  sessionId: string
  claimedAt: string
}

interface NameLedger {
  version: 1
  names: Record<string, NameEntry>
}

export class SessionNameInvalidError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionNameInvalidError'
  }
}

export class SessionNameTakenError extends Error {
  constructor(readonly sessionName: string, readonly ownerId: string) {
    super(`Session name "${sessionName}" has already been used by session ${ownerId}. A name is never reused — pick another.`)
    this.name = 'SessionNameTakenError'
  }
}

/**
 * Every name this instance has ever handed out, and to which session.
 *
 * A ledger of its own, rather than a scan of the session records, because a
 * name stays spent after its session is renamed or its record is deleted.
 * Handing it to someone else would send "open X again" to the wrong session.
 *
 * Serialised in-process only, like SessionManager's own locks.
 */
export class SessionNameLedger {
  private readonly file: string
  private seeded = false
  private tail: Promise<unknown> = Promise.resolve()

  /** `listNamed` supplies names already on session records, so a ledger that
   *  went missing is rebuilt instead of quietly freeing every name. */
  constructor(
    dataDir: string,
    private readonly listNamed: () => Promise<Array<{ id: string; name?: string }>>,
  ) {
    this.file = path.join(dataDir, 'session-names.json')
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.catch(() => {})
    return run
  }

  private async load(): Promise<NameLedger> {
    const ledger = await readJson<NameLedger>(this.file, { version: 1, names: {} })
    if (!this.seeded) {
      let recovered = false
      for (const s of await this.listNamed()) {
        if (!s.name) continue
        const key = sessionNameKey(s.name)
        if (ledger.names[key]) continue
        ledger.names[key] = { name: s.name, sessionId: s.id, claimedAt: new Date().toISOString() }
        recovered = true
      }
      // Written back at once: every later load starts from the file again.
      if (recovered) await writeJson(this.file, ledger)
      this.seeded = true
    }
    return ledger
  }

  /** Take `name` for `sessionId`. Returns whether this call added it — false
   *  means the session already owned it. */
  claim(name: string, sessionId: string): Promise<boolean> {
    return this.serial(async () => {
      const ledger = await this.load()
      const key = sessionNameKey(name)
      const owner = ledger.names[key]
      if (owner && owner.sessionId !== sessionId) throw new SessionNameTakenError(owner.name, owner.sessionId)
      ledger.names[key] = { name, sessionId, claimedAt: owner?.claimedAt ?? new Date().toISOString() }
      await writeJson(this.file, ledger)
      return !owner
    })
  }

  /** Undo a claim whose session never came to exist. Not for renames or
   *  deletes: those leave the name spent. */
  release(name: string, sessionId: string): Promise<void> {
    return this.serial(async () => {
      const ledger = await this.load()
      const key = sessionNameKey(name)
      if (ledger.names[key]?.sessionId !== sessionId) return
      delete ledger.names[key]
      await writeJson(this.file, ledger)
    })
  }

  find(key: string): Promise<{ name: string; sessionId: string } | undefined> {
    return this.serial(async () => (await this.load()).names[key])
  }
}
