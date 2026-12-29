'use client'

import { useId } from 'react'
import { useHealthDetail } from '@/lib/server-config'

/** The name input of the spawn and rename dialogs. The server has the rules
 *  and says which one was broken; the hint covers what can't be undone and
 *  the two things that change what was typed. */
export function SessionNameField({ label, value, onChange, disabled, autoFocus }: {
  label: string
  value: string
  onChange: (name: string) => void
  disabled?: boolean
  autoFocus?: boolean
}) {
  const id = useId()
  const instanceLabel = useHealthDetail().data?.instanceLabel
  return (
    <div>
      <label htmlFor={id} className="text-sm font-medium block mb-1 text-zinc-700 dark:text-zinc-300">{label}</label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="tax-report"
        maxLength={48}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        autoFocus={autoFocus}
        className="w-full h-9 px-3 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-blue-400"
      />
      <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 leading-snug">
        Unique for good: no other session can have it later. Spaces become dashes
        {instanceLabel && <>, and <span className="font-mono">{instanceLabel}-</span> goes in front</>}.
      </p>
    </div>
  )
}
