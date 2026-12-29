'use client'

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { SessionMetadata } from '@agent-hq-orchestron/shared'
import { Button } from '@/components/ui/button'
import { DialogCloseButton } from '@/components/ui/dialog-close-button'
import { DialogError } from '@/components/ui/dialog-error'
import { SessionNameField } from '@/components/SessionNameField'
import { apiFetch } from '@/lib/fetcher'
import { throwIfNotOk, mutationErrorMessage } from '@/lib/api-error'
import { pushNotice } from '@/lib/notice'
import { canRename, renameNotice, type RenameResult } from '@/lib/rename-session'
import { useDialogDismiss } from '@/lib/use-dialog-dismiss'
import { useFocusReturn } from '@/lib/use-focus-return'

interface Props {
  open: boolean
  session: Pick<SessionMetadata, 'id' | 'name'>
  onClose: () => void
}

/** Change a session's name, or give one to a session that has none. A refusal
 *  (taken, invalid, turn running) keeps the dialog open with the reason. */
export function RenameSessionDialog({ open, session, onClose }: Props) {
  const qc = useQueryClient()
  const [name, setName] = useState('')
  const rename = useMutation({
    mutationFn: async (next: string) => {
      const res = await throwIfNotOk(await apiFetch(`/api/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: next }),
      }))
      return res.json() as Promise<RenameResult>
    },
    onSuccess: (result) => {
      const notice = renameNotice(result)
      if (notice) pushNotice(notice.text, { detail: notice.detail })
      qc.invalidateQueries({ queryKey: ['session'] })
      qc.invalidateQueries({ queryKey: ['sessions'] })
      onClose()
    },
  })

  // Filled in on opening only, so that a poll can't overwrite what is typed.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setName(session.name ?? '')
      rename.reset()
    }
  }

  const dismiss = useDialogDismiss(open && !rename.isPending, onClose)
  useFocusReturn(open)

  if (!open) return null

  const ready = canRename(session.name, name) && !rename.isPending
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50" onClick={dismiss.onBackdropClick}>
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-md bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-lg shadow-lg"
        onClick={dismiss.onPanelClick}
      >
        <form onSubmit={(e) => { e.preventDefault(); if (ready) rename.mutate(name.trim()) }}>
          <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-200 dark:border-zinc-800">
            <h2 className="text-base font-semibold">{session.name ? 'Rename session' : 'Name this session'}</h2>
            <DialogCloseButton guard={dismiss.closeButton} onClick={dismiss.onCloseButtonClick} className="text-zinc-500" />
          </div>
          <div className="px-4 py-3">
            <SessionNameField label="Name" value={name} onChange={setName} disabled={rename.isPending} autoFocus />
          </div>
          <DialogError message={rename.error ? mutationErrorMessage(rename.error) : null} />
          <div className="px-4 py-3 border-t border-zinc-200 dark:border-zinc-800 flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={rename.isPending}>Cancel</Button>
            <Button type="submit" size="sm" disabled={!ready}>{rename.isPending ? 'Saving…' : 'Save'}</Button>
          </div>
        </form>
      </div>
    </div>
  )
}
