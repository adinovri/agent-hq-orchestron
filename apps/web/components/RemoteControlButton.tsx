'use client'

import type { SessionMetadata } from '@agent-hq-orchestron/shared'
import { Radio } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { remoteButtonTitle } from '@/lib/remote-control'
import { useRemoteControl } from '@/lib/use-remote-control'

/** The Remote Control switch, beside the keep-awake padlock. */
export function RemoteControlButton({ session, hideWhenBlocked }: {
  session: SessionMetadata
  /** On the list, a button that can't be pressed on every unnamed session is
   *  noise. The detail page shows it, with the reason. */
  hideWhenBlocked?: boolean
}) {
  const { state, flip, flipping } = useRemoteControl(session)
  if (!state.show) return null
  const blocked = !state.on && state.blocked !== null
  if (blocked && hideWhenBlocked) return null
  const title = remoteButtonTitle(state)
  return (
    // On the wrapper: a disabled button shows no tooltip in some browsers.
    <span title={title}>
      <Button
        variant="ghost"
        size="sm"
        className={`h-8 w-8 p-0 ${state.on ? 'text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-950' : 'text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}
        disabled={flipping || blocked}
        aria-label={title}
        aria-pressed={state.on}
        onClick={(e) => {
          // The card is a link.
          e.preventDefault()
          e.stopPropagation()
          flip(!state.on)
        }}
      >
        <Radio className="w-4 h-4" />
      </Button>
    </span>
  )
}
