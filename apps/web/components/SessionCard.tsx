'use client'

import Link from 'next/link'
import { useState } from 'react'
import { SessionMetadata } from '@agent-hq-orchestron/shared'
import { Button } from '@/components/ui/button'
import { StatusPill } from '@/components/StatusPill'
import { formatRelative, formatDuration } from '@/lib/time'
import { isActive } from '@/lib/status'
import { useHeadlessBadgeVisible, useIdleTimeoutMs, useRemoteControlEnabled } from '@/lib/server-config'
import { remoteSwitch } from '@/lib/remote-control'
import { useIdleChip } from '@/lib/use-idle-chip'
import { Sparkles, Terminal, Bot, X, GitBranch, Zap, Lock, Unlock, Radio } from 'lucide-react'
import { RemoteControlButton } from '@/components/RemoteControlButton'
import { implicitDefaultModel, implicitDefaultEffort } from '@/lib/models'
import { apiFetch } from '@/lib/fetcher'

interface Props {
  session: SessionMetadata
  onKill: (id: string) => void
  killing: boolean
  projectName?: string
  projectDefaultModel?: string
  projectDefaultEffort?: string
  /** Number of direct children — surfaced as a `⑃ N` chip on the parent
   *  card so the list-level tree is visible. Computed by the caller from
   *  the full session list. */
  descendantCount?: number
  /** The parent's name, or its 8-char id slice (matches the id-chip
   *  convention on every card) — surfaced as a `⑃ parent: <…>` chip on
   *  child cards. */
  parentLabel?: string
  /** Hover-title override for the parent chip. When set, shows the
   *  parent's prompt preview on hover for context. */
  parentTitle?: string
}

const AGENT_ICON: Record<string, React.ReactNode> = {
  claude: <Sparkles className="w-4 h-4" />,
  codex: <Bot className="w-4 h-4" />,
  opencode: <Terminal className="w-4 h-4" />,
}

export function SessionCard({ session, onKill, killing, projectName, projectDefaultModel, projectDefaultEffort, descendantCount, parentLabel, parentTitle }: Props) {
  const [keepAwake, setKeepAwake] = useState(session.keepAwake ?? false)
  const [togglingKeepAwake, setTogglingKeepAwake] = useState(false)

  async function toggleKeepAwake(e: React.MouseEvent) {
    e.preventDefault()
    e.stopPropagation()
    if (togglingKeepAwake) return
    setTogglingKeepAwake(true)
    const next = !keepAwake
    try {
      await apiFetch(`/api/sessions/${session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keepAwake: next }),
      })
      setKeepAwake(next)
    } catch { /* ignore */ }
    setTogglingKeepAwake(false)
  }
  const harnessDefaultModel = implicitDefaultModel(session.agentType)
  const harnessDefaultEffort = implicitDefaultEffort(session.agentType)
  const model = session.model ?? projectDefaultModel ?? harnessDefaultModel
  const effort = session.effort ?? projectDefaultEffort ?? harnessDefaultEffort
  const modelFromProject = !session.model && !!projectDefaultModel
  const modelFromHarness = !session.model && !projectDefaultModel && !!harnessDefaultModel
  const effortFromProject = !session.effort && !!projectDefaultEffort
  const effortFromHarness = !session.effort && !projectDefaultEffort && !!harnessDefaultEffort
  const active = isActive(session.status)
  const needsInput = session.status === 'needs_input'
  // Hidden on terminal sessions while the global headless switch is off —
  // see useHeadlessBadgeVisible for why a *running* one keeps it.
  const showHeadlessBadge = useHeadlessBadgeVisible(session.useTmux, session.status)
  const remote = remoteSwitch(session, useRemoteControlEnabled())
  const idleTimeoutMs = useIdleTimeoutMs()
  // Ticks on its own clock — see useIdleChip. `null` when the session is in
  // no state the chip belongs on, which also leaves the interval unarmed.
  const idleChip = useIdleChip(
    session.status === 'idle' || session.status === 'needs_input' ? session.idleSince : null,
    idleTimeoutMs,
  )
  const icon = AGENT_ICON[session.agentType] ?? <Bot className="w-4 h-4" />

  return (
    <Link
      href={`/session/${session.id}`}
      className={`group block bg-white dark:bg-zinc-900 border rounded-lg p-3 sm:p-4 transition-all hover:shadow-sm ${
        needsInput
          ? 'border-amber-300 dark:border-amber-800 ring-1 ring-amber-100 dark:ring-amber-900/40'
          : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
      }`}
    >
      <div className="flex items-start gap-3">
        <div className={`shrink-0 w-9 h-9 rounded-lg flex items-center justify-center ${
          active
            ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-200'
            : 'bg-zinc-50 dark:bg-zinc-900 text-zinc-400 dark:text-zinc-500'
        }`}>
          {icon}
        </div>

        <div className="flex-1 min-w-0">
          {session.name && (
            <h3 className="mb-1 text-sm font-semibold text-zinc-900 dark:text-zinc-100 break-words">{session.name}</h3>
          )}
          <div className="flex items-center gap-2 flex-wrap">
            <StatusPill status={session.status} />
            {projectName && (
              <span className="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300">
                {projectName}
              </span>
            )}
            <span
              className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono uppercase bg-violet-50 dark:bg-violet-950/40 text-violet-700 dark:text-violet-300"
              title={`Agent harness: ${session.agentType}`}
            >
              {session.agentType}
            </span>
            {showHeadlessBadge && (
              <span
                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono uppercase bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                title={`Headless session — each turn runs as its own ${session.agentType === 'codex' ? 'codex exec' : 'claude -p'} process, with no tmux. Takes follow-up input and rests in idle between turns, then sleeps once left alone — symbolically, since it holds nothing to release. No live TUI to attach to.`}
              >
                <Zap className="w-3 h-3" />
                headless
              </span>
            )}
            {descendantCount != null && descendantCount > 0 && (
              <span
                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono bg-violet-100 dark:bg-violet-900/50 text-violet-700 dark:text-violet-300"
                title={`${descendantCount} direct child ${descendantCount === 1 ? 'agent' : 'agents'} spawned from this session · view tree in Graph`}
              >
                <GitBranch className="w-3 h-3" />
                {descendantCount}
              </span>
            )}
            {parentLabel && (
              <span
                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400"
                title={parentTitle ?? `Child of parent session ${parentLabel}`}
              >
                <GitBranch className="w-3 h-3 rotate-180" />
                parent: {parentLabel}
              </span>
            )}
            {model && (
              <span
                className={`text-xs font-mono ${modelFromProject || modelFromHarness ? 'text-zinc-400 dark:text-zinc-500 italic' : 'text-zinc-500 dark:text-zinc-400'}`}
                title={
                  modelFromHarness ? `harness default (${session.agentType})`
                  : modelFromProject ? 'inherited from project default'
                  : undefined
                }
              >
                {model}
              </span>
            )}
            {effort && (
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded font-mono uppercase ${
                  effortFromProject || effortFromHarness
                    ? 'bg-zinc-50 dark:bg-zinc-900 text-zinc-400 dark:text-zinc-500 italic'
                    : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400'
                }`}
                title={
                  effortFromHarness ? `harness default (${session.agentType})`
                  : effortFromProject ? 'inherited from project default'
                  : undefined
                }
              >
                effort:{effort}
              </span>
            )}
            {idleChip && (
              // Threshold comes from the server (`/api/health/detail`), not from
              // the 15-minute schema default this used to hardcode — see NF14.
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${
                  idleChip.nearSleep
                    ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                    : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400'
                }`}
                title={idleChip.title}
              >
                idle {idleChip.idleMin}m
              </span>
            )}
            {keepAwake && (
              <span
                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300"
                title="Keep-awake: idle sweeper disabled for this session"
              >
                <Lock className="w-3 h-3" />
                keep-awake
              </span>
            )}
            {remote.show && remote.on && (
              <span
                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded font-mono bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300"
                title="Remote Control is on: claude.ai, the Claude app and your other Claude sessions can prompt this session"
              >
                <Radio className="w-3 h-3" />
                remote
              </span>
            )}
            <span
              className="text-xs text-zinc-400 dark:text-zinc-500 font-mono"
              title={`orchestron session id: ${session.id}`}
            >
              {session.id.slice(0, 8)}
            </span>
            {session.claudeSessionUuid && (
              <span
                className="text-[10px] text-zinc-400 dark:text-zinc-600 font-mono uppercase tracking-wide"
                title={
                  session.agentType === 'codex'
                    ? `Resume: codex resume ${session.claudeSessionUuid}`
                    : `Resume: claude --resume ${session.claudeSessionUuid}`
                }
              >
                ↳ {session.claudeSessionUuid.slice(0, 8)}
              </span>
            )}
          </div>

          <p className="mt-1.5 text-sm text-zinc-800 dark:text-zinc-200 line-clamp-2 leading-snug">
            {session.initialPrompt || <span className="italic text-zinc-400">no prompt</span>}
          </p>

          <div className="mt-1.5 flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400 flex-wrap">
            <span>{formatRelative(session.startedAt)}</span>
            <span className="text-zinc-300 dark:text-zinc-700">·</span>
            <span>{formatDuration(session.startedAt, session.endedAt)}</span>
            {session.costUsd != null && session.costUsd > 0 && (
              <>
                <span className="text-zinc-300 dark:text-zinc-700">·</span>
                <span>${session.costUsd.toFixed(4)}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {/* Terminal states can't be swept — hide padlock to avoid misleading
           *  UX. sleeping stays shown because it survives a Reopen. */}
          {!['succeeded', 'failed', 'killed'].includes(session.status) && (
            <Button
              variant="ghost"
              size="sm"
              className={`h-8 w-8 p-0 ${keepAwake ? 'text-sky-600 hover:text-sky-700 hover:bg-sky-50 dark:hover:bg-sky-950' : 'text-zinc-400 hover:text-zinc-600 hover:bg-zinc-100 dark:hover:bg-zinc-800'}`}
              disabled={togglingKeepAwake}
              title={keepAwake ? 'Keep-awake ON — click to disable' : 'Keep-awake OFF — click to prevent idle sweep'}
              onClick={toggleKeepAwake}
            >
              {keepAwake ? <Lock className="w-4 h-4" /> : <Unlock className="w-4 h-4" />}
            </Button>
          )}
          <RemoteControlButton session={session} hideWhenBlocked />
          {active && (
            <Button
              variant="ghost"
              size="sm"
              className="text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950 h-8 w-8 p-0"
              disabled={killing}
              title="Kill session"
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                onKill(session.id)
              }}
            >
              <X className="w-4 h-4" />
            </Button>
          )}
        </div>
      </div>
    </Link>
  )
}
