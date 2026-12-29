'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RemoteStatus, SessionMetadata } from '@agent-hq-orchestron/shared'
import { apiFetch, fetchJson } from '@/lib/fetcher'
import { throwIfNotOk, mutationErrorMessage } from '@/lib/api-error'
import { noticeMutationError } from '@/lib/notice'
import { useRemoteControlEnabled } from '@/lib/server-config'
import { remoteSwitch } from '@/lib/remote-control'

/** A session's Remote Control switch: what to show, and how to flip it. */
export function useRemoteControl(session: SessionMetadata) {
  const qc = useQueryClient()
  const state = remoteSwitch(session, useRemoteControlEnabled())
  const flip = useMutation({
    mutationFn: async (on: boolean) => {
      await throwIfNotOk(await apiFetch(`/api/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remoteControl: on }),
      }))
    },
    onError: (err) => noticeMutationError('Remote Control', mutationErrorMessage(err)),
    // Returned, so the button stays disabled until the record on screen is
    // the one the server now has.
    onSettled: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['sessions'] }),
      qc.invalidateQueries({ queryKey: ['session', session.id] }),
      qc.invalidateQueries({ queryKey: ['remote', session.id] }),
    ]),
  })
  return { state, flip: (on: boolean) => { if (!flip.isPending) flip.mutate(on) }, flipping: flip.isPending }
}

/** Live connection state. Asked for on the detail page only: every answer
 *  makes the server read the session's terminal. */
export function useRemoteStatus(session: SessionMetadata): RemoteStatus | undefined {
  // Also after switching off, while that is still waiting for a turn to end.
  const relevant = session.remoteControl != null && !['succeeded', 'failed', 'killed'].includes(session.status)
  const { data } = useQuery<RemoteStatus>({
    queryKey: ['remote', session.id],
    queryFn: () => fetchJson(`/api/sessions/${session.id}/remote`),
    enabled: relevant,
    refetchInterval: 5_000,
  })
  return relevant ? data : undefined
}
