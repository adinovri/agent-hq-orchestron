/**
 * Hook for sessions with Remote Control on: `remote-hook.js <config> <event>`.
 *
 * A prompt that arrives over Remote Control never passes through the
 * Orchestron API, so without this the session would read `idle` while it
 * works. Claude Code runs this script for every prompt, and when a turn is cut
 * short, and gives it the remote session's id in the environment for as long as
 * the connection is up.
 *
 * Runs in the background and never fails loudly: a missed report costs a
 * status, an error here would show up in the user's conversation.
 */
import fs from 'node:fs'

try {
  const { apiUrl, token, sessionId } = JSON.parse(fs.readFileSync(process.argv[2]!, 'utf8')) as {
    apiUrl: string
    token?: string
    sessionId: string
  }
  await fetch(`${apiUrl}/api/sessions/${sessionId}/remote-event`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ event: process.argv[3], remoteSessionId: process.env['CLAUDE_CODE_BRIDGE_SESSION_ID'] ?? null }),
    signal: AbortSignal.timeout(5_000),
  })
} catch { /* see above */ }
