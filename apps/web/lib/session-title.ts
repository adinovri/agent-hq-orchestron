import type { SessionMetadata } from '@agent-hq-orchestron/shared'

type Named = Pick<SessionMetadata, 'id' | 'name'>
type Titled = Named & Pick<SessionMetadata, 'initialPrompt'>

/** How to point at a session in a few characters: its name, or the short id
 *  every card shows. */
export function sessionLabel(session: Named): string {
  return session.name ?? session.id.slice(0, 8)
}

/** Hover text for the chip on a child that points at its parent. `parent` is
 *  missing when its record is gone or not loaded yet. */
export function parentTooltip(parentId: string, parent?: Titled): string {
  const prompt = (parent?.initialPrompt ?? '').trim()
  const preview = prompt.length > 100 ? `${prompt.slice(0, 100)}…` : prompt
  const who = `Child of parent session ${parent?.name ? `${parent.name} (${parentId.slice(0, 8)})` : parentId.slice(0, 8)}`
  return preview ? `${who} — "${preview}"` : who
}

/** Letters in order, gaps allowed. */
export function fuzzyMatch(haystack: string, needle: string): boolean {
  const h = haystack.toLowerCase()
  let from = 0
  for (const c of needle.toLowerCase()) {
    from = h.indexOf(c, from) + 1
    if (from === 0) return false
  }
  return true
}

/** The dashboard search. In a name, spaces, `-` and `_` are the same thing,
 *  as they are everywhere else a session is looked up by name. */
export function matchesSearch(session: Titled, query: string): boolean {
  const plain = (s: string) => s.replace(/[\s_-]+/g, '-')
  return fuzzyMatch(plain(session.name ?? ''), plain(query.trim())) ||
    fuzzyMatch(session.initialPrompt ?? '', query) ||
    fuzzyMatch(session.id, query)
}
