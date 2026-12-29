'use client'

import { useState, useEffect, useRef, useId, DragEvent } from 'react'
import { Button } from '@/components/ui/button'
import { apiFetch, fetchJson } from '@/lib/fetcher'
import { X, Paperclip, FileText, Image as ImageIcon, FileCode, File as FileIcon } from 'lucide-react'
import { modelsFor, effortsFor } from '@/lib/models'
import { useHeadlessEnabled, useHealthDetail, useRemoteControlEnabled } from '@/lib/server-config'
import { throwIfNotOk } from '@/lib/api-error'
import { noticeIfCoerced } from '@/lib/notice'
import { ProjectInfoPanel } from '@/components/ProjectInfoPanel'
import { projectFieldDefaults, defaultRowLabel, type ProjectFormOption } from '@/lib/project-info'
import { useDialogDismiss } from '@/lib/use-dialog-dismiss'
import { useFocusReturn } from '@/lib/use-focus-return'
import { DialogCloseButton } from '@/components/ui/dialog-close-button'
import { DialogError } from '@/components/ui/dialog-error'

interface AttachedFile {
  id: string
  file: File
  preview?: string
}

function fileIcon(mime: string, name: string) {
  if (mime.startsWith('image/')) return <ImageIcon className="w-4 h-4" />
  if (/\.(ts|tsx|js|jsx|py|go|rs|java|c|cpp|h|sh|rb|md|json|yaml|yml|toml|html|css)$/i.test(name)) {
    return <FileCode className="w-4 h-4" />
  }
  if (mime === 'application/pdf' || /\.pdf$/i.test(name)) return <FileText className="w-4 h-4" />
  return <FileIcon className="w-4 h-4" />
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

interface TemplateInfo {
  name: string
  description?: string
  variables?: Record<string, { type: string; required: boolean; prompt?: string; default?: string | number | boolean }>
}

interface Props {
  open: boolean
  onClose: () => void
  projects: ProjectFormOption[]
  templates: TemplateInfo[]
  /** The created session record, straight off the `201` body. The dashboard
   *  needs the id to navigate; it is passed rather than refetched because the
   *  list query is invalidated in the same callback and would race. */
  onSpawned: (session: unknown) => void
}

// Model + effort options are harness-aware — computed inside the component
// once the user picks a project. See lib/models.ts for the curated catalogs.

export function SpawnDialog({ open, onClose, projects, templates, onSpawned }: Props) {
  /* Ids for the label/control pairs below. Every `<select>` in this app was
   * labelled only by an adjacent `<label>` with no `for`, so a screen reader
   * announced an unnamed combobox (NF33, axe `select-name`, critical).
   * `useId` rather than a literal: this is a component, and a literal id is a
   * duplicate the moment one is mounted twice — at which point every label
   * silently points at the first copy's control. It is also what keeps the id
   * stable across the server render Next does before hydration. */
  const uid = useId()
  const [projectId, setProjectId] = useState('')
  const currentProject = projects.find((p) => p.id === projectId)
  const selectedAgentType = currentProject?.agentType
  // What "Default" resolves to at spawn: project.defaultModel > harness default.
  const defaults = projectFieldDefaults(currentProject)
  const DEFAULT_MODEL_ROW = { value: '', label: defaultRowLabel(defaults.model, defaults.modelSource) }
  const DEFAULT_EFFORT_ROW = { value: '', label: defaultRowLabel(defaults.effort, defaults.effortSource) }
  const [template, setTemplate] = useState('')
  const [prompt, setPrompt] = useState('')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  // null = untouched, so the selected project's default shows through and
  // keeps updating if the user switches project. Derived rather than mirrored
  // into state via an effect — no cascading render, no stale value.
  // `?? true`: a project with no stored preference means tmux.
  const [useTmuxOverride, setUseTmuxOverride] = useState<boolean | null>(null)
  const [keepAwake, setKeepAwake] = useState(false)
  const [name, setName] = useState('')
  const [remoteControl, setRemoteControl] = useState(false)
  const instanceLabel = useHealthDetail().data?.instanceLabel
  const remoteEnabled = useRemoteControlEnabled()
  const headlessEnabled = useHeadlessEnabled()
  const projectDefaultUseTmux = defaults.useTmux
  // With the global switch off, tmux is the only reachable value — force it
  // over both the user's override and a headless project default. The
  // checkbox is hidden in that state, so this only feeds the helper text
  // and (via the payload below) what gets submitted.
  const useTmux = headlessEnabled ? (useTmuxOverride ?? projectDefaultUseTmux) : true
  // Offered where the server would accept it. Without a name it is shown but
  // can't be ticked, and what was ticked before the name went is not sent.
  const remoteOffered = remoteEnabled && useTmux && (selectedAgentType ?? 'claude') === 'claude'
  const wantsRemote = remoteOffered && remoteControl && name.trim() !== ''
  const [vars, setVars] = useState<Record<string, string>>({})
  const [attachments, setAttachments] = useState<AttachedFile[]>([])
  const [dragOver, setDragOver] = useState(false)
  const [spawning, setSpawning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const addFiles = (files: FileList | File[]) => {
    const arr = Array.from(files)
    if (arr.length === 0) return
    const next: AttachedFile[] = arr.map(f => ({
      id: crypto.randomUUID(),
      file: f,
      preview: f.type.startsWith('image/') ? URL.createObjectURL(f) : undefined,
    }))
    setAttachments(prev => [...prev, ...next].slice(0, 10))
  }

  const removeFile = (id: string) => {
    setAttachments(prev => {
      const target = prev.find(a => a.id === id)
      if (target?.preview) URL.revokeObjectURL(target.preview)
      return prev.filter(a => a.id !== id)
    })
  }

  // Cleanup preview URLs on close.
  //
  // This one stays an effect, deliberately. Revoking an object URL is a side
  // effect, so it cannot move into render with the other resets below — and
  // the revoke has to read the list *before* it is emptied, which rules out
  // clearing the state in render and revoking here on a later commit: by then
  // `attachments` is already `[]` and every blob leaks for the life of the
  // document. Keeping both halves in one effect is what keeps them ordered.
  /* eslint-disable react-hooks/set-state-in-effect -- the reset is sequenced
     with the revoke above it; splitting them leaks every blob. */
  useEffect(() => {
    if (!open) {
      attachments.forEach(a => a.preview && URL.revokeObjectURL(a.preview))
      setAttachments([])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  /* eslint-enable react-hooks/set-state-in-effect */

  const selectedTemplate = templates.find((t) => t.name === template)
  const varSpec = selectedTemplate?.variables ?? {}

  // Open and close transitions, handled during render rather than in two
  // effects that each cost a second pass before the user saw the result.
  // Opening with exactly one project picks it; closing clears the error and
  // the tmux override so the next open starts neutral.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      if (!projectId && projects.length === 1) setProjectId(projects[0]!.id)
    } else {
      setError(null)
      setUseTmuxOverride(null)
    }
  }

  // Body scroll lock while open
  useEffect(() => {
    if (open) {
      document.body.style.overflow = 'hidden'
      return () => { document.body.style.overflow = '' }
    }
  }, [open])

  // Cancel is disabled while the spawn POST is out; Escape, the backdrop and
  // the × are held to the same decision (NF25).
  const dismiss = useDialogDismiss(open && !spawning, onClose)

  // Whatever closed this dialog, focus does not get left on <body> (NF28).
  // The confirm button disables itself while the mutation runs, so the
  // browser has already dropped focus by the time `onSuccess` closes us.
  useFocusReturn(open)

  async function handleSpawn() {
    if (!projectId) { setError('Select a project'); return }
    if (!prompt.trim() && !template && attachments.length === 0) {
      setError('Enter a prompt, select a template, or attach files')
      return
    }
    setSpawning(true)
    setError(null)
    try {
      const payload = {
        projectId,
        prompt: prompt || undefined,
        template: template || undefined,
        vars: Object.keys(vars).length > 0 ? vars : undefined,
        model: model || undefined,
        effort: effort || undefined,
        // Send only when it differs from the project default, so the
        // project stays the single place to change the default later.
        // Must not use `||` anywhere near this — false is the payload.
        //
        // With the switch off, send nothing at all rather than an explicit
        // `true`. The project default may itself be headless, and letting
        // the server do that coercion is what puts `coerced` on the
        // response — which is how the user finds out the mode they had
        // configured was overridden. Forcing `true` here would spawn the
        // identical session and say nothing.
        useTmux: !headlessEnabled || useTmux === projectDefaultUseTmux
          ? undefined
          : useTmux,
        keepAwake: keepAwake || undefined,
        name: name.trim() || undefined,
        remoteControl: wantsRemote || undefined,
      }
      let res: Response
      if (attachments.length > 0) {
        // Multipart — spawn endpoint accepts `body` field as JSON blob + files
        const fd = new FormData()
        fd.append('body', JSON.stringify(payload))
        attachments.forEach(a => fd.append('file', a.file, a.file.name))
        res = await apiFetch('/api/sessions', { method: 'POST', body: fd })
      } else {
        res = await apiFetch('/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
      }
      await throwIfNotOk(res)
      // The whole record comes back on `201`, id included. Parsing failure is
      // not a failed spawn: the session exists either way, so the body is
      // handed on as-is and the caller decides what it can do with it.
      const created = await res.json().catch(() => null) as unknown
      // The dialog closes right after this, so the notice has to be raised
      // from the app-level toast stack rather than shown inline here.
      noticeIfCoerced(created)
      // Clear + close
      setPrompt('')
      setTemplate('')
      setVars({})
      setModel('')
      setEffort('')
      setUseTmuxOverride(null)
      setName('')
      setRemoteControl(false)
      onSpawned(created)
      onClose()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSpawning(false)
    }
  }

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm"
      onClick={dismiss.onBackdropClick}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-lg bg-white dark:bg-zinc-900 rounded-xl shadow-2xl border border-zinc-200 dark:border-zinc-800 max-h-[calc(100vh-2rem)] overflow-y-auto"
        onClick={dismiss.onPanelClick}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-200 dark:border-zinc-800">
          <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Spawn New Session</h2>
          <DialogCloseButton
            guard={dismiss.closeButton}
            onClick={dismiss.onCloseButtonClick}
            className="text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300"
          />
        </div>

        <div className="px-4 py-4 space-y-4">
          {/* Project */}
          <div>
            <label htmlFor={`${uid}-project`} className="text-sm font-medium block mb-1 text-zinc-700 dark:text-zinc-300">Project</label>
            {projects.length === 0 ? (
              <p className="text-sm text-zinc-500">
                No projects registered.{' '}
                <a href="/projects" className="underline text-blue-600 hover:text-blue-700" onClick={onClose}>
                  Register a project first →
                </a>
              </p>
            ) : (
              <select
                id={`${uid}-project`}
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="w-full h-9 px-2 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-blue-400"
              >
                <option value="">Select project…</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            )}
            <ProjectInfoPanel project={currentProject} className="mt-2" />
          </div>

          {/* Name. The server has the rules and says which one was broken;
              the hint covers the two that change what was typed. */}
          <div>
            <label htmlFor={`${uid}-name`} className="text-sm font-medium block mb-1 text-zinc-700 dark:text-zinc-300">Name (optional)</label>
            <input
              id={`${uid}-name`}
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="tax-report"
              maxLength={48}
              autoComplete="off"
              spellCheck={false}
              className="w-full h-9 px-3 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-blue-400"
            />
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-1 leading-snug">
              Unique for good: no other session can have it later. Spaces become dashes
              {instanceLabel && <>, and <span className="font-mono">{instanceLabel}-</span> goes in front</>}.
            </p>
          </div>

          {/* Template (only if any exist) */}
          {templates.length > 0 && (
            <div>
              <label htmlFor={`${uid}-template`} className="text-sm font-medium block mb-1 text-zinc-700 dark:text-zinc-300">Template (optional)</label>
              <select
                id={`${uid}-template`}
                value={template}
                onChange={(e) => { setTemplate(e.target.value); setVars({}) }}
                className="w-full h-9 px-2 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-sm text-zinc-900 dark:text-zinc-100"
              >
                <option value="">None — use prompt directly</option>
                {templates.map((t) => (
                  <option key={t.name} value={t.name}>{t.name}{t.description ? ` — ${t.description}` : ''}</option>
                ))}
              </select>
            </div>
          )}

          {/* Template variables */}
          {Object.entries(varSpec).map(([key, spec]) => (
            <div key={key}>
              <label className="text-sm font-medium block mb-1 text-zinc-700 dark:text-zinc-300">
                {spec.prompt ?? key}
                {spec.required && <span className="text-red-500 ml-1">*</span>}
              </label>
              <input
                type="text"
                placeholder={String(spec.default ?? '')}
                value={vars[key] ?? ''}
                onChange={(e) => setVars({ ...vars, [key]: e.target.value })}
                className="w-full h-9 px-3 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-sm text-zinc-900 dark:text-zinc-100"
              />
            </div>
          ))}

          {/* Prompt */}
          <div>
            <label className="text-sm font-medium block mb-1 text-zinc-700 dark:text-zinc-300">
              {template ? 'Additional prompt (appended to template)' : 'Prompt'}
            </label>
            <textarea
              rows={5}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData.files)
                if (items.length > 0) { e.preventDefault(); addFiles(items) }
              }}
              placeholder="Describe the task Claude should work on…"
              autoFocus
              className="w-full px-3 py-2 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-sm text-zinc-900 dark:text-zinc-100 resize-none focus:outline-none focus:ring-2 focus:ring-blue-400"
            />
            <p className="text-[10px] text-zinc-400 mt-1">
              {prompt.length} chars · drag/paste/📎 to attach files
            </p>
          </div>

          {/* Model + Effort */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor={`${uid}-model`} className="text-sm font-medium block mb-1 text-zinc-700 dark:text-zinc-300">Model</label>
              <select
                id={`${uid}-model`}
                value={model}
                onChange={(e) => setModel(e.target.value)}
                className="w-full h-9 px-2 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-sm text-zinc-900 dark:text-zinc-100"
              >
                {[DEFAULT_MODEL_ROW, ...modelsFor(selectedAgentType)].map((o) => (<option key={o.value} value={o.value}>{o.label}</option>))}
              </select>
            </div>
            <div>
              <label htmlFor={`${uid}-effort`} className="text-sm font-medium block mb-1 text-zinc-700 dark:text-zinc-300">Effort</label>
              <select
                id={`${uid}-effort`}
                value={effort}
                onChange={(e) => setEffort(e.target.value)}
                className="w-full h-9 px-2 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-sm text-zinc-900 dark:text-zinc-100"
              >
                {[DEFAULT_EFFORT_ROW, ...effortsFor(selectedAgentType)].map((o) => (<option key={o.value} value={o.value}>{o.label}</option>))}
              </select>
            </div>
          </div>

          {/* Run mode. Hidden outright while the global switch is off — with
              headless unavailable there is exactly one mode left, and a
              checked-and-disabled box just asks the user to wonder what it
              would have done. The surrounding stack is `space-y`, so the
              row collapsing takes its gap with it. */}
          {headlessEnabled && (
            <div>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={useTmux}
                  onChange={(e) => setUseTmuxOverride(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-zinc-300 dark:border-zinc-700 accent-blue-600"
                />
                <span>
                  <span className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Use tmux</span>
                  <span className="block text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">
                    {useTmux
                      ? 'Interactive session — live transcript, attach to the TUI, sleeps when idle.'
                      : `Headless — each turn runs as its own ${selectedAgentType === 'codex' ? 'codex exec' : 'claude -p'} process, then the session waits in idle for the next one and sleeps once left alone. Takes follow-up input; no live TUI, and the sleep releases nothing.`}
                    {useTmux !== projectDefaultUseTmux && (
                      <span className="italic"> Overrides the project default.</span>
                    )}
                  </span>
                </span>
              </label>
            </div>
          )}

          {/* Keep awake toggle */}
          <div>
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={keepAwake}
                onChange={(e) => setKeepAwake(e.target.checked)}
                className="mt-0.5 w-4 h-4 rounded border-zinc-300 dark:border-zinc-700 accent-blue-600"
              />
              <span>
                <span className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Keep awake</span>
                <span className="block text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">
                  Prevent idle sweep after this session starts.
                </span>
              </span>
            </label>
          </div>

          {/* Remote Control. Hidden while the server has it turned off. */}
          {remoteOffered && (
            <div>
              <label className={`flex items-start gap-2 ${name.trim() ? 'cursor-pointer' : 'cursor-default opacity-70'}`}>
                <input
                  type="checkbox"
                  checked={wantsRemote}
                  disabled={!name.trim()}
                  onChange={(e) => setRemoteControl(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-zinc-300 dark:border-zinc-700 accent-blue-600"
                />
                <span>
                  <span className="text-sm font-medium text-zinc-700 dark:text-zinc-300">Remote Control</span>
                  <span className="block text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">
                    {name.trim()
                      ? 'Lets claude.ai, the Claude app and your other Claude sessions prompt this one, and keeps it awake.'
                      : 'Needs a name.'}
                  </span>
                </span>
              </label>
            </div>
          )}

          {/* Attachments */}
          <div
            onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e: DragEvent<HTMLDivElement>) => {
              e.preventDefault()
              setDragOver(false)
              if (e.dataTransfer.files.length > 0) addFiles(e.dataTransfer.files)
            }}
            className={`rounded-md border border-dashed p-2 transition-colors ${
              dragOver
                ? 'border-blue-400 bg-blue-50 dark:bg-blue-950/40'
                : 'border-zinc-300 dark:border-zinc-700'
            }`}
          >
            <div className="flex items-center justify-between mb-1">
              <label className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
                Attachments <span className="text-xs text-zinc-400 font-normal">({attachments.length}/10 · max 20MB each)</span>
              </label>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-300 dark:border-zinc-700"
              >
                <Paperclip className="w-3 h-3" /> Choose
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files) addFiles(e.target.files)
                  e.target.value = ''
                }}
              />
            </div>
            {attachments.length === 0 ? (
              <p className="text-xs text-zinc-400 dark:text-zinc-500 text-center py-2">
                Drag files here, paste from clipboard, or click Choose
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {attachments.map(a => (
                  <div key={a.id} className="relative inline-flex items-center gap-1.5 pl-1.5 pr-6 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs">
                    {a.preview ? (
                      <img src={a.preview} alt={a.file.name} className="w-6 h-6 object-cover rounded" />
                    ) : (
                      <span className="text-zinc-500 dark:text-zinc-400">{fileIcon(a.file.type, a.file.name)}</span>
                    )}
                    <span className="text-zinc-700 dark:text-zinc-300 max-w-[140px] truncate" title={a.file.name}>{a.file.name}</span>
                    <span className="text-zinc-400 text-[10px]">{formatSize(a.file.size)}</span>
                    <button
                      onClick={() => removeFile(a.id)}
                      type="button"
                      className="absolute right-0.5 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-red-100 dark:hover:bg-red-950 text-zinc-400 hover:text-red-600"
                      title="Remove"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <DialogError message={error} className="mx-0 mb-0" />
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950">
          <Button variant="outline" onClick={onClose} disabled={spawning}>Cancel</Button>
          <Button onClick={handleSpawn} disabled={spawning || !projectId || (!prompt.trim() && !template && attachments.length === 0)}>
            {spawning ? 'Spawning…' : 'Spawn'}
          </Button>
        </div>
      </div>
    </div>
  )
}
