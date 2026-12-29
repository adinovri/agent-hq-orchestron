import type { SessionMetadata } from '@agent-hq-orchestron/shared'

/** What `PATCH /api/sessions/:id` answers to a rename. */
export type RenameResult = Pick<SessionMetadata, 'name'> & {
  /** The open agent could not be told, and takes the name at its next launch. */
  renamePending?: boolean
}

/** Whether there is a change to send. The server settles what the name
 *  becomes, so anything but the present name goes. */
export function canRename(current: string | undefined, typed: string): boolean {
  return typed.trim() !== '' && typed.trim() !== current
}

/** What to tell after a rename, or null when the new title says it all. */
export function renameNotice(result: RenameResult): { text: string; detail: string } | null {
  if (!result.renamePending) return null
  return {
    text: `Renamed to ${result.name}.`,
    detail: 'Claude could not be told while it is open, so it shows the old name until this session is next reopened or wakes from sleep.',
  }
}
