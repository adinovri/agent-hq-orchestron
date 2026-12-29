/**
 * Session names: the rules, in one place, for every layer that touches one.
 *
 * A name is an alias for a session id. It is spoken aloud as often as it is
 * typed ("run this in session X"), so two spellings that sound the same have
 * to be the same name — see `sessionNameKey`.
 */

export const SESSION_NAME_MAX = 48

/** What a stored name looks like. Starts with a letter, so a name can never be
 *  mistaken for a CLI flag; URL-safe, so it can sit in a route unescaped. */
const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/

/** Anything shaped like an id is an id, never a name. */
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Path segments that already mean something under `/api/sessions/`. */
const RESERVED = new Set(['adopt', 'import'])

/** `instanceLabel` in the config. No separators: it has to be recognisable as
 *  the part of a name before the first dash. */
export const INSTANCE_LABEL_RE = /^[A-Za-z][A-Za-z0-9]{0,15}$/

export function isSessionId(ref: string): boolean {
  return GUID_RE.test(ref)
}

/** The comparison form. Case, spaces, `-` and `_` do not tell names apart. */
export function sessionNameKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_-]+/g, '-')
}

export type SessionNameResult = { ok: true; name: string } | { ok: false; error: string }

/**
 * Turn what the caller typed into the name that gets stored: spaces become
 * dashes, and the instance label goes in front unless it is already there.
 */
export function buildSessionName(raw: string, instanceLabel?: string): SessionNameResult {
  const base = raw.trim().replace(/\s+/g, '-')
  if (GUID_RE.test(base)) return { ok: false, error: 'Invalid session name: it looks like a session id' }
  if (!NAME_RE.test(base) || base.length < 2) {
    return {
      ok: false,
      error: 'Invalid session name: use at least 2 letters, digits, "-" or "_", starting with a letter',
    }
  }
  if (RESERVED.has(sessionNameKey(base))) {
    return { ok: false, error: `Invalid session name: "${base}" is reserved` }
  }
  const labelled = instanceLabel && !sessionNameKey(base).startsWith(`${sessionNameKey(instanceLabel)}-`)
    ? `${instanceLabel}-${base}`
    : base
  if (labelled.length > SESSION_NAME_MAX) {
    return { ok: false, error: `Invalid session name: longer than ${SESSION_NAME_MAX} characters (${labelled})` }
  }
  return { ok: true, name: labelled }
}

/** Keys to try when looking a name up, best first: exactly what was asked for,
 *  then the same with this instance's label. */
export function sessionNameLookupKeys(ref: string, instanceLabel?: string): string[] {
  const key = sessionNameKey(ref)
  if (!key) return []
  return instanceLabel ? [key, sessionNameKey(`${instanceLabel}-${ref}`)] : [key]
}
