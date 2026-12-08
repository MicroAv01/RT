import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import type { Dialog } from '../components/AppShell'
import ChatBox from '../components/ChatBox'
import LiveScreen, { type GuestStats, type LiveController } from '../components/LiveScreen'
import {
  IconBubble, IconCheck, IconCrosshair, IconDownload, IconFile, IconFullscreen, IconHistory, IconHourglass, IconJoin,
  IconEyeOff, IconKeyboard, IconLifebuoy, IconMaximize, IconMonitor, IconMore, IconNotes, IconPencil, IconPlus, IconPower, IconRefresh, IconSearch, IconServer,
  IconMoon, IconSun, IconTerminalBox, IconTrash, IconUsers,
} from '../components/Icons'
import { useTheme } from '../lib/theme'
import { ACTION_LABELS, type AuditRow } from '../components/SessionBits'
import { Avatar, CopyButton, Dropdown, MenuItem, OsIcon, type Tone, useToast } from '../components/ui'
import { type SupportSession, api, apiImage, apiUrl, joinUrl, patch, post, upload } from '../lib/api'
import { ago, bytes, dateTime, dateTimeNY, lastSeenText, osIcon, uptime } from '../lib/format'
import { matches } from '../lib/search'
import { computerName, isExpired, isLive, useStore } from '../lib/store'
import { type SessionPanel, closeSessionWindow, openSessionWindow, openSessionWindows } from '../lib/windows'

// The Support page: what a technician sees after signing in.
//
//   sidebar (Create, My Sessions) | session list | detail of the selected session
//
// Support sessions (a guest joins with a code) and always-connected computers share the
// one list. The selected session and the open section are kept in the address
// (?s=12&t=timeline), so a reload keeps them and a link without t opens on Start.

// ------------------------------------------------------------------ status ------------

type Status = { tone: Tone; label: string }

function statusOfRow(s: SupportSession): Status {
  if (s.ended_at) return { tone: 'idle', label: s.mode === 'unattended' ? 'Removed' : 'Ended' }
  if (s.reconnecting && isLive(s)) return { tone: 'warn', label: 'Reconnecting' }
  if (s.mode === 'unattended') {
    if (!s.device_online) {
      // Never connected yet (install command generated, agent not installed) = Waiting;
      // a computer that was seen before and is now unreachable = Offline.
      return s.device?.last_seen ? { tone: 'idle', label: 'Offline' } : { tone: 'warn', label: 'Waiting' }
    }
    return s.operators > 0 ? { tone: 'accent', label: 'In session' } : { tone: 'ok', label: 'Connected' }
  }
  if (s.guest_connected && s.consent) return s.operators > 0 ? { tone: 'accent', label: 'In session' } : { tone: 'ok', label: 'Connected' }
  if (s.guest_connected) return { tone: 'warn', label: 'Asking to allow' }
  // Not connected. Tell the cases apart so you know whether to act:
  //  - Code expired  → the guest can't rejoin; share a new code.
  //  - Offline       → a computer used this code before; same code reconnects when it's back on.
  //  - Waiting       → nobody has joined yet.
  if (isExpired(s)) return { tone: 'warn', label: 'Code expired' }
  if (computerName(s)) return { tone: 'idle', label: 'Offline' }
  return { tone: 'idle', label: 'Waiting' }
}

type SessionFilter = 'all' | 'connected' | 'in_session' | 'waiting' | 'offline'

// Which left-rail group a session falls under. In session = a technician is in it,
// Connected = reachable but nobody joined, Waiting = everything else (not yet reachable).
function bucketOf(s: SupportSession): Exclude<SessionFilter, 'all'> {
  const label = statusOfRow(s).label
  if (label === 'In session') return 'in_session'
  if (label === 'Connected' || label === 'Reconnecting') return 'connected'
  // A computer that was seen before but is not reachable now, or a removed/expired session.
  if (label === 'Offline' || label === 'Removed' || label === 'Code expired') return 'offline'
  return 'waiting'
}

const DOT: Record<Tone, string> = { ok: 'bg-ok', warn: 'bg-warn', danger: 'bg-danger', idle: 'bg-muted/50', accent: 'bg-accent' }
const PILL: Record<Tone, string> = {
  ok: 'border-ok/25 bg-ok-soft text-ok',
  warn: 'border-warn/30 bg-warn-soft text-warn',
  danger: 'border-danger/25 bg-danger-soft text-danger',
  idle: 'border-line bg-surface-2 text-muted',
  accent: 'border-accent/25 bg-accent-soft text-accent',
}

function Pill({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full border px-2 text-[10.5px] font-medium whitespace-nowrap ${PILL[tone]}`}>
      <span className={`size-1.5 rounded-full ${DOT[tone]}`} />{children}
    </span>
  )
}

function Check({ checked, indeterminate, onChange, label }: { checked: boolean; indeterminate?: boolean; onChange: (v: boolean) => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => { if (ref.current) ref.current.indeterminate = !!indeterminate && !checked }, [indeterminate, checked])
  return (
    <input ref={ref} type="checkbox" aria-label={label} checked={checked} onClick={(e) => e.stopPropagation()} onChange={(e) => onChange(e.target.checked)}
      className="size-4 shrink-0 cursor-pointer rounded accent-[var(--accent)]" />
  )
}

// ------------------------------------------------------------------ page --------------

type TabKey = 'start' | 'computer' | 'timeline' | 'chat' | 'terminal' | 'files' | 'notes' | 'downloads' | 'details' | 'connection'

const TABS: { key: TabKey; label: string; icon: typeof IconUsers }[] = [
  { key: 'start', label: 'Start', icon: IconUsers },
  { key: 'computer', label: 'Computer', icon: IconMonitor },
  { key: 'timeline', label: 'Timeline', icon: IconHistory },
  { key: 'chat', label: 'Chat', icon: IconBubble },
  { key: 'terminal', label: 'Terminal', icon: IconTerminalBox },
  { key: 'files', label: 'Files', icon: IconFile },
  { key: 'notes', label: 'Notes', icon: IconPencil },
  { key: 'downloads', label: 'Connector downloads', icon: IconDownload },
  { key: 'details', label: 'Session details', icon: IconNotes },
  { key: 'connection', label: 'Connection', icon: IconCrosshair },
]

export default function Support({ setDialog }: { setDialog: (d: Dialog) => void }) {
  const { sessions, loaded, reload, openWindows } = useStore()
  const nav = useNavigate()
  const toast = useToast()
  const [params, setParams] = useSearchParams()
  const [query, setQuery] = useState('')
  const [checked, setChecked] = useState<Set<number>>(new Set())
  const [bulkText, setBulkText] = useState('')
  const [bulkSending, setBulkSending] = useState(false)
  const [bulkFileSending, setBulkFileSending] = useState(false)
  const bulkFileRef = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState<SessionFilter>('all')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [paletteQuery, setPaletteQuery] = useState('')
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [theme, setTheme] = useTheme()
  // Sessions picked for Join whose window the browser did not open (pop-ups blocked).
  const [notOpened, setNotOpened] = useState<number[]>([])
  const searchRef = useRef<HTMLInputElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  // The session whose chat box is open in the corner, if any.
  const [chatFor, setChatFor] = useState<number | null>(null)

  // Everything still open: support sessions that have not ended or expired, and every
  // always-connected computer. Ones a technician can join right now come first.
  const open = useMemo(() => sessions
    // Show everything that is not ended. An expired code stays visible only if a computer
    // actually used it (so you see "Code expired" and can reshare); unused expired codes drop off.
    .filter((s) => !s.ended_at && !(s.mode === 'attended' && isExpired(s) && !computerName(s)))
    .sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.created_at.localeCompare(a.created_at)), [sessions])
  const rows = useMemo(() => open.filter((s) => matches(s, query)), [open, query])

  const wanted = Number(params.get('s'))
  const selected = open.find((s) => s.id === wanted) ?? rows[0] ?? null
  const tabParam = params.get('t')
  const tab: TabKey = TABS.some((t) => t.key === tabParam) ? (tabParam as TabKey) : 'start'
  /** Changes the selected session and/or the open section in one step. */
  const go = useCallback((to: { s?: number; t?: TabKey }) => {
    setParams((p) => {
      const n = new URLSearchParams(p)
      if (to.s !== undefined) n.set('s', String(to.s))
      if (to.t === 'start') n.delete('t')
      else if (to.t) n.set('t', to.t)
      return n
    }, { replace: true })
  }, [setParams])
  const select = (id: number) => go({ s: id })
  const setTab = (t: TabKey) => go({ t })
  const toggleChat = (id: number) => setChatFor((c) => (c === id ? null : id))
  const chatSession = chatFor === null ? null : open.find((s) => s.id === chatFor) ?? null

  // Chat is a box in the corner, not a section: old links to ?t=chat open the box instead.
  useEffect(() => {
    if (tab !== 'chat') return
    if (selected) setChatFor(selected.id)
    go({ t: 'start' })
  }, [tab, selected, go])

  const checkedRows = rows.filter((s) => checked.has(s.id))
  const counts = useMemo(() => {
    const c = { all: open.length, connected: 0, in_session: 0, waiting: 0, offline: 0 }
    for (const s of open) c[bucketOf(s)]++
    return c
  }, [open])
  const sections = useMemo(() => ([
    { key: 'connected' as const, label: 'Connected', items: rows.filter((s) => bucketOf(s) === 'connected') },
    { key: 'in_session' as const, label: 'In session', items: rows.filter((s) => bucketOf(s) === 'in_session') },
    { key: 'waiting' as const, label: 'Waiting', items: rows.filter((s) => bucketOf(s) === 'waiting') },
    { key: 'offline' as const, label: 'Offline', items: rows.filter((s) => bucketOf(s) === 'offline') },
  ].filter((sec) => filter === 'all' || filter === sec.key)), [rows, filter])
  const paletteResults = useMemo(() => {
    const q = paletteQuery.trim().toLowerCase()
    return (q ? open.filter((s) => matches(s, q)) : open).slice(0, 40)
  }, [open, paletteQuery])

  // Cmd/Ctrl+K opens the jump-to palette; Escape closes it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault(); setPaletteQuery(''); setPaletteOpen((v) => !v)
      } else if (e.key === 'Escape') {
        setPaletteOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const targets = checkedRows.length ? checkedRows : selected ? [selected] : []
  const joinable = targets.filter((s) => isLive(s) || openWindows.has(s.id))

  // "/" jumps to the search box, like the hint inside it says.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
      e.preventDefault()
      searchRef.current?.focus()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])

  function toggle(id: number, on: boolean) {
    setChecked((c) => { const n = new Set(c); if (on) n.add(id); else n.delete(id); return n })
  }

  function join() {
    setNotOpened(openSessionWindows(joinable.map((s) => s.id), openWindows))
  }

  // Ones that opened since, or are no longer connected, leave the list.
  const pending = notOpened.filter((id) => !openWindows.has(id) && open.some((s) => s.id === id && isLive(s)))

  function openNext() {
    setNotOpened(openSessionWindows(pending, openWindows))
  }

  function edit() {
    const s = targets[0]
    if (!s) return
    go({ s: s.id, t: 'start' })
    window.setTimeout(() => { nameRef.current?.focus(); nameRef.current?.select() }, 0)
  }

  async function remove() {
    if (!targets.length) return
    const sessionsToEnd = targets.filter((s) => s.mode === 'attended')
    const computers = targets.filter((s) => s.mode === 'unattended')
    let message: string
    if (targets.length === 1) {
      message = computers.length
        ? `Delete ${targets[0].name}? The connector on that computer is turned off and it leaves your list.`
        : `Delete “${targets[0].name}”? The guest is disconnected and the code stops working.`
    } else {
      const parts = []
      if (sessionsToEnd.length) parts.push(`${sessionsToEnd.length} support session${sessionsToEnd.length === 1 ? '' : 's'} (guests are disconnected, codes stop working)`)
      if (computers.length) parts.push(`${computers.length} always-connected computer${computers.length === 1 ? '' : 's'} (their connectors are turned off)`)
      message = `Delete ${parts.join(' and ')}?`
    }
    if (!confirm(message)) return
    let failed = 0
    for (const s of targets) {
      try {
        if (s.mode === 'unattended') {
          if (!s.device) throw new Error('no device')
          await post(`/devices/${s.device.id}/remove`)
        } else {
          await post(`/sessions/${s.id}/end`)
        }
        closeSessionWindow(s.id)
      } catch {
        failed++
      }
    }
    setChecked(new Set())
    await reload()
    const done = targets.length - failed
    if (failed) toast(`${done} deleted, ${failed} could not be deleted`, 'danger')
    else toast(done === 1 ? 'Deleted' : `${done} deleted`)
  }

  // Send one chat message to every selected computer that is connected.
  async function messageAll() {
    const msg = bulkText.trim()
    if (!msg || bulkSending) return
    const live = checkedRows.filter((s) => isLive(s))
    if (live.length === 0) { toast('None of the selected computers are connected', 'danger'); return }
    setBulkSending(true)
    let sent = 0
    for (const s of live) {
      try { await post(`/sessions/${s.id}/chat`, { text: msg }); sent++ } catch { /* skip, keep going */ }
    }
    setBulkSending(false)
    if (sent > 0) setBulkText('')
    const offline = checkedRows.length - live.length
    const failed = live.length - sent
    toast(sent === checkedRows.length ? `Message sent to ${sent}`
      : `Sent to ${sent}${offline ? `, ${offline} not connected` : ''}${failed ? `, ${failed} failed` : ''}`,
      failed ? 'danger' : undefined)
  }

  // Send one file to every selected computer that is connected. It lands in their Downloads.
  async function sendFileToAll(file: File) {
    const live = checkedRows.filter((s) => isLive(s))
    if (live.length === 0) { toast('None of the selected computers are connected', 'danger'); return }
    setBulkFileSending(true)
    let sent = 0
    for (const s of live) {
      try {
        const form = new FormData()
        form.append('file', file)
        await upload(`/sessions/${s.id}/push-file`, form)
        sent++
      } catch { /* skip, keep going */ }
    }
    setBulkFileSending(false)
    const offline = checkedRows.length - live.length
    const failed = live.length - sent
    toast(sent === checkedRows.length ? `Sent ${file.name} to ${sent}`
      : `Sent to ${sent}${offline ? `, ${offline} not connected` : ''}${failed ? `, ${failed} failed` : ''}`,
      failed ? 'danger' : undefined)
  }

  const allChecked = rows.length > 0 && checkedRows.length === rows.length
  const single = targets.length === 1 ? targets[0] : null

  return (
    <div className="mx-auto flex h-full w-full max-w-[1480px] flex-col overflow-y-auto xl:flex-row xl:overflow-hidden">
      {/* ---- sidebar ---- */}
      <aside className="flex w-full xl:w-[242px] shrink-0 flex-col border-b xl:border-r xl:border-b-0 border-line bg-surface px-4 py-5">
        <h1 className="text-[18px] leading-tight font-semibold tracking-tight text-fg">Support</h1>
        <p className="mt-1.5 text-[12px] leading-[1.5] text-muted">Provide on-demand support for any device on the internet.</p>
        {/* One action: Create goes straight to the always-connected install command — no mode
            menu, no name step. The occasional one-off code sits as a small link underneath. */}
        <div className="mt-[18px] space-y-1.5">
          <button className="btn-primary h-[34px] w-full rounded-md text-[12.5px] font-semibold" onClick={() => setDialog('computer')}><IconPlus />Create</button>
          <button onClick={() => setDialog('session')}
            className="flex w-full items-center justify-center gap-1.5 text-[11.5px] text-muted transition-colors hover:text-fg">
            <IconLifebuoy className="size-3.5" />One-off help with a code
          </button>
        </div>
        <button onClick={() => { setPaletteQuery(''); setPaletteOpen(true) }}
          className="mt-2 flex h-8 w-full items-center gap-2 rounded-md border border-line bg-surface px-2.5 text-[12px] text-muted transition-colors hover:border-accent/40 hover:text-fg">
          <IconSearch className="size-[14px] shrink-0" />
          <span className="flex-1 text-left">Jump to...</span>
          <span className="kbd">⌘K</span>
        </button>
        <div className="eyebrow mt-6 mb-2 px-0.5">Sessions</div>
        <div className="space-y-0.5">
          {([
            { key: 'all', label: 'All sessions', dot: 'bg-muted/50', count: counts.all },
            { key: 'connected', label: 'Connected', dot: 'bg-ok', count: counts.connected },
            { key: 'in_session', label: 'In session', dot: 'bg-accent', count: counts.in_session },
            { key: 'waiting', label: 'Waiting', dot: 'bg-warn', count: counts.waiting },
            { key: 'offline', label: 'Offline', dot: 'bg-muted/50', count: counts.offline },
          ] as const).map((f) => (
            <button key={f.key} onClick={() => setFilter(f.key)} aria-pressed={filter === f.key}
              className={`flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-[12.5px] font-medium transition-colors ${filter === f.key ? 'bg-surface-2 text-fg' : 'text-muted hover:bg-surface-2/60 hover:text-fg'}`}>
              <span className={`size-2 shrink-0 rounded-full ${f.dot}`} />
              <span className="flex-1 text-left">{f.label}</span>
              <span className={`grid h-[18px] min-w-[18px] place-items-center rounded-full px-1 text-[10.5px] font-semibold tabular-nums ${filter === f.key && f.key === 'all' ? 'bg-accent text-accent-fg' : 'bg-surface-3 text-fg-2'}`}>{f.count}</span>
            </button>
          ))}
        </div>
        <div className="mt-auto flex items-center justify-between gap-2 pt-1">
          <button onClick={() => setShortcutsOpen(true)}
            className="flex h-8 items-center gap-2 rounded-md px-2.5 text-[12px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-fg">
            <IconKeyboard className="size-[15px] shrink-0" />
            <span>Shortcuts</span>
          </button>
          <div className="flex items-center gap-1.5">
            <span className="text-[12px] font-medium text-muted">Theme</span>
            <div className="flex items-center gap-0.5 rounded-md bg-surface-2 p-0.5">
              <button type="button" aria-label="Light theme" aria-pressed={theme !== 'dark'} onClick={() => setTheme('light')}
                className={`grid size-6 place-items-center rounded transition-colors ${theme !== 'dark' ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}>
                <IconSun className="size-3.5" />
              </button>
              <button type="button" aria-label="Dark theme" aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}
                className={`grid size-6 place-items-center rounded transition-colors ${theme === 'dark' ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}>
                <IconMoon className="size-3.5" />
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* ---- session list ---- */}
      <section className="flex w-full xl:w-[388px] shrink-0 flex-col border-b xl:border-r xl:border-b-0 border-line bg-surface">
        <div className="flex h-[52px] shrink-0 items-center gap-3 pr-2 pl-4">
          <h2 className="text-[12.5px] font-semibold whitespace-nowrap text-fg">My Sessions</h2>
          <div className="ml-auto flex items-center gap-3.5">
            <ToolButton onClick={join} disabled={joinable.length === 0} title={joinable.length ? 'Open the session window' : 'Not connected yet'}><IconJoin />Join</ToolButton>
            <ToolButton onClick={edit} disabled={!single} title="Rename"><IconPencil />Edit</ToolButton>
            <ToolButton onClick={remove} disabled={targets.length === 0} title="End the session or remove the computer"><IconTrash />Delete</ToolButton>
            <Dropdown width="w-60" trigger={(isOpen, toggleMenu) => (
              <ToolButton onClick={toggleMenu} active={isOpen}><IconMore />More</ToolButton>
            )}>
              {(close) => (
                <>
                  <MenuItem disabled={!single?.code} onClick={async () => { close(); await navigator.clipboard.writeText(joinUrl(single!.code!)); toast('Link copied') }}>Copy invite link</MenuItem>
                  <MenuItem disabled={!single?.code} onClick={async () => { close(); await navigator.clipboard.writeText(single!.code!); toast('Code copied') }}>Copy code</MenuItem>
                  <MenuItem disabled={rows.length === 0} onClick={() => { close(); setChecked(allChecked ? new Set() : new Set(rows.map((s) => s.id))) }}>{allChecked ? 'Clear selection' : 'Select all'}</MenuItem>
                  <MenuItem onClick={() => { close(); reload() }}>Refresh</MenuItem>
                  <MenuItem onClick={() => { close(); nav('/history') }}>Session history</MenuItem>
                </>
              )}
            </Dropdown>
          </div>
        </div>

        {pending.length > 0 && (
          <div className="mx-3 mb-3 flex shrink-0 items-center gap-2.5 rounded-lg border border-warn/30 bg-warn-soft px-3 py-2 text-[12px] text-fg">
            <span className="min-w-0 flex-1 leading-snug">
              The browser blocked {pending.length === 1 ? '1 window' : `${pending.length} windows`}. Each click opens one until you allow pop-ups for this site.
            </span>
            <button className="btn-primary btn-sm shrink-0" onClick={openNext}>Open next</button>
          </div>
        )}

        <div className="flex shrink-0 items-center gap-2.5 pr-3.5 pb-3 pl-[15px]">
          <Check label="Select all" checked={allChecked} indeterminate={checkedRows.length > 0}
            onChange={(on) => setChecked(on ? new Set(rows.map((s) => s.id)) : new Set())} />
          <div className="relative min-w-0 flex-1">
            <IconSearch className="pointer-events-none absolute top-1/2 left-2.5 size-[14px] -translate-y-1/2 text-muted" />
            <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name or host"
              onKeyDown={(e) => { if (e.key === 'Escape') { setQuery(''); e.currentTarget.blur() } }}
              className="h-8 w-full rounded-lg border border-line bg-surface pr-8 pl-8 text-[12.5px] text-fg transition outline-none placeholder:text-muted focus:border-accent focus:ring-4 focus:ring-(--ring)" />
            <span className="kbd pointer-events-none absolute top-1/2 right-2 -translate-y-1/2">/</span>
          </div>
        </div>

        <div className="min-h-0 max-h-[45vh] overflow-auto xl:max-h-none xl:flex-1 space-y-1 px-2 pb-3">
          {!loaded ? (
            [0, 1, 2].map((i) => <div key={i} className="skeleton h-[54px] rounded-lg" />)
          ) : rows.length === 0 ? (
            <div className="px-4 pt-10 text-center">
              <div className="text-[13px] font-medium text-fg">{query ? 'No matching sessions' : 'No sessions yet'}</div>
              <p className="mt-1 text-[12px] text-muted">{query ? 'Try a different name, code or computer.' : 'Click Create to start one.'}</p>
            </div>
          ) : sections.every((sec) => sec.items.length === 0) ? (
            <div className="px-4 pt-10 text-center">
              <div className="text-[13px] font-medium text-fg">No sessions in this view</div>
              <p className="mt-1 text-[12px] text-muted">Pick another filter on the left.</p>
            </div>
          ) : sections.map((sec) => sec.items.length === 0 ? null : (
            <div key={sec.key} className="space-y-1">
              <div className="flex items-center gap-2 px-2.5 pt-2.5 pb-1">
                <span className={`size-2 shrink-0 rounded-full ${sec.key === 'connected' ? 'bg-ok' : sec.key === 'in_session' ? 'bg-accent' : sec.key === 'waiting' ? 'bg-warn' : 'bg-muted/50'}`} />
                <span className="text-[10.5px] font-semibold tracking-[0.06em] text-muted uppercase">{sec.label}</span>
                <span className="text-[10.5px] font-semibold text-fg-2 tabular-nums">{sec.items.length}</span>
              </div>
              {sec.items.map((s) => (
                <Row key={s.id} s={s} selected={selected?.id === s.id} checked={checked.has(s.id)}
                  showThumb={selected?.id !== s.id || openWindows.has(s.id)}
                  onSelect={() => select(s.id)} onCheck={(on) => toggle(s.id, on)}
                  chatOpen={chatFor === s.id} onChat={() => { select(s.id); toggleChat(s.id) }}
                  onJoin={() => { if (isLive(s) || openWindows.has(s.id)) openSessionWindow(s.id, { isOpen: openWindows.has(s.id) }) }} />
              ))}
            </div>
          ))}
        </div>

        {checkedRows.length > 0 && (
          <div className="shrink-0 border-t border-line bg-surface-2 px-2.5 py-2">
            <div className="flex items-center gap-2">
              <span className="shrink-0 text-[12px] font-medium whitespace-nowrap text-fg tabular-nums">{checkedRows.length} selected</span>
              <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={(e) => { e.preventDefault(); messageAll() }}>
                <input value={bulkText} maxLength={4000} onChange={(e) => setBulkText(e.target.value)}
                  aria-label="Message all selected computers"
                  placeholder="Message all selected…"
                  className="h-7 min-w-0 flex-1 rounded-md border border-line bg-surface px-2.5 text-[12px] text-fg outline-none transition placeholder:text-muted focus:border-accent focus:ring-4 focus:ring-(--ring)" />
                <button type="submit" disabled={bulkSending || !bulkText.trim()} className="btn-primary btn-sm h-7 shrink-0">Message all</button>
              </form>
              <button type="button" disabled={bulkFileSending} onClick={() => bulkFileRef.current?.click()}
                className="btn-secondary btn-sm h-7 shrink-0">{bulkFileSending ? 'Sending…' : 'Send file'}</button>
              <input ref={bulkFileRef} type="file" className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) sendFileToAll(f); e.target.value = '' }} />
              <button type="button" onClick={() => setChecked(new Set())} aria-label="Clear selection" title="Clear selection"
                className="grid size-7 shrink-0 place-items-center rounded-md text-[13px] text-muted transition-colors hover:bg-surface-3 hover:text-fg">✕</button>
            </div>
          </div>
        )}
      </section>

      {/* ---- detail ---- */}
      <section className="flex min-w-0 w-full xl:flex-1 bg-bg">
        <nav className="flex w-[50px] shrink-0 flex-col items-center gap-0.5 border-r border-line bg-surface py-2" aria-label="Session sections">
          {TABS.map((t) => {
            const isChat = t.key === 'chat'
            const on = isChat ? !!selected && chatFor === selected.id : tab === t.key && !!selected
            const unread = isChat && selected ? selected.chat_unread : 0
            return (
              <button key={t.key} title={isChat && unread ? `Chat (${unread} unread)` : t.label} aria-label={t.label} aria-pressed={on} disabled={!selected}
                onClick={() => (isChat ? selected && toggleChat(selected.id) : setTab(t.key))}
                className={`relative grid size-[34px] place-items-center rounded-lg transition-colors disabled:opacity-40 ${on ? 'bg-accent-soft text-accent before:absolute before:top-1/2 before:-left-[7px] before:h-5 before:w-[3px] before:-translate-y-1/2 before:rounded-full before:bg-accent' : 'text-muted hover:bg-surface-2 hover:text-fg'}`}>
                <t.icon className="size-[17px]" strokeWidth={1.75} />
                {unread > 0 && <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-accent ring-2 ring-(--surface)" />}
              </button>
            )
          })}
        </nav>
        <div className="min-w-0 flex-1 overflow-auto">
          {selected
            ? <Detail key={selected.id} s={selected} tab={tab} nameRef={nameRef} setDialog={setDialog} />
            : loaded && (
              <div className="flex h-full flex-col items-center justify-center px-6 text-center">
                <div className="grid size-12 place-items-center rounded-2xl border border-line bg-surface text-muted"><IconLifebuoy className="size-5" /></div>
                <div className="mt-4 text-[15px] font-semibold text-fg">No session selected</div>
                <p className="mt-1 max-w-xs text-[13px] text-muted">Create a support session to get a code for your guest, or add a computer that stays connected.</p>
                <button className="btn-primary mt-5" onClick={() => setDialog('session')}><IconPlus />Create</button>
              </div>
            )}
        </div>
      </section>

      {chatSession && <ChatBox key={chatSession.id} s={chatSession} status={statusOfRow(chatSession)} onClose={() => setChatFor(null)} />}

      {paletteOpen && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-[12vh]" onClick={() => setPaletteOpen(false)}>
          <div className="w-[520px] max-w-full overflow-hidden rounded-xl border border-line bg-surface shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2.5 border-b border-line px-3.5">
              <IconSearch className="size-4 shrink-0 text-muted" />
              <input autoFocus value={paletteQuery} onChange={(e) => setPaletteQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && paletteResults[0]) { select(paletteResults[0].id); setPaletteOpen(false) } }}
                placeholder="Jump to a session by name or host"
                className="h-12 flex-1 bg-transparent text-[13px] text-fg outline-none placeholder:text-muted" />
              <span className="kbd shrink-0">Esc</span>
            </div>
            <div className="max-h-[320px] overflow-auto p-1.5">
              {paletteResults.length === 0 ? (
                <div className="px-3 py-6 text-center text-[12px] text-muted">No matching sessions</div>
              ) : paletteResults.map((s) => {
                const st = statusOfRow(s)
                return (
                  <button key={s.id} onClick={() => { select(s.id); setPaletteOpen(false) }}
                    className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-surface-2">
                    <span className={`size-2 shrink-0 rounded-full ${st.tone === 'ok' ? 'bg-ok' : st.tone === 'accent' ? 'bg-accent' : st.tone === 'warn' ? 'bg-warn' : 'bg-muted/50'}`} />
                    <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-fg">{computerName(s) || s.name}</span>
                    <span className="shrink-0 text-[11px] text-muted">{st.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {shortcutsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4" onClick={() => setShortcutsOpen(false)}>
          <div className="w-[380px] max-w-full rounded-xl border border-line bg-surface p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div className="text-[14px] font-semibold text-fg">Keyboard shortcuts</div>
              <button onClick={() => setShortcutsOpen(false)} aria-label="Close" className="grid size-7 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-fg">✕</button>
            </div>
            <dl className="mt-4 space-y-2.5">
              {([
                ['Jump to a session', '⌘K'],
                ['Search the list', '/'],
                ['Open the highlighted result', 'Enter'],
                ['Close a dialog', 'Esc'],
              ] as const).map(([label, key]) => (
                <div key={label} className="flex items-center justify-between">
                  <dt className="text-[12.5px] text-fg-2">{label}</dt>
                  <dd><span className="kbd">{key}</span></dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      )}
    </div>
  )
}

function ToolButton({ children, onClick, disabled, title, active }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; title?: string; active?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled} title={title}
      className={`flex items-center gap-[5px] rounded text-[11.5px] font-medium whitespace-nowrap outline-none transition-colors focus-visible:ring-4 focus-visible:ring-(--ring) disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-[13px] [&_svg]:shrink-0 ${active ? 'text-fg' : 'text-fg-2 hover:text-fg'}`}>
      {children}
    </button>
  )
}

function Row({ s, selected, checked, showThumb, chatOpen, onSelect, onCheck, onJoin, onChat }: {
  s: SupportSession; selected: boolean; checked: boolean; showThumb: boolean; chatOpen: boolean
  onSelect: () => void; onCheck: (on: boolean) => void; onJoin: () => void; onChat: () => void
}) {
  const st = statusOfRow(s)
  const live = isLive(s)
  // The selected session is live in the detail card already: no need to fetch its picture here too.
  const { url: thumb } = useThumb(s.id, live && showThumb)
  const old = live && oldConnector(s)
  // A device records its own last_seen; a code session doesn't, so fall back to when the
  // computer first connected (used_at) once one actually has.
  const lastSeen = s.device?.last_seen ?? (computerName(s) ? s.used_at : null)
  const rowMeta: React.ReactNode = s.reconnecting
    ? <span className="text-warn">Dropped · retrying</span>
    : live
      ? (s.connected_since ? `Up ${uptime(s.connected_since)}` : null)
      : lastSeen ? `Seen ${lastSeenText(lastSeen)}`
      : `Created ${ago(s.created_at)}`
  return (
    <div role="button" tabIndex={0} aria-current={selected} onClick={onSelect} onDoubleClick={onJoin}
      onKeyDown={(e) => { if (e.key === 'Enter' && e.target === e.currentTarget) onSelect() }}
      className={`group flex h-[62px] cursor-pointer items-center gap-2.5 rounded-lg border pr-2.5 pl-[11px] outline-none transition-colors focus-visible:ring-4 focus-visible:ring-(--ring) ${selected ? 'border-accent/25 bg-accent-soft/70' : 'border-transparent hover:bg-surface-2'}`}>
      <span className={`shrink-0 transition-opacity ${checked ? '' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}>
        <Check label={`Select ${s.name}`} checked={checked} onChange={onCheck} />
      </span>
      <button type="button" disabled={!live} onClick={(e) => { e.stopPropagation(); onJoin() }} onDoubleClick={(e) => e.stopPropagation()}
        title={live ? (old ? 'Open in its own window. No small screen: this computer has an older connector.' : 'Open in its own window') : undefined}
        aria-label={`Open ${s.name} in its own window`}
        className="group relative grid h-[45px] w-[80px] shrink-0 place-items-center overflow-hidden rounded-md border border-line bg-[#0d1730] text-white/50 enabled:cursor-zoom-in">
        {thumb && live ? <img src={thumb} alt="" className="size-full object-cover" /> : <IconMonitor className="size-[15px]" strokeWidth={1.75} />}
        {live && <span className="absolute inset-0 grid place-items-center bg-black/45 opacity-0 transition-opacity group-hover:opacity-100"><IconMaximize className="size-4 text-white" /></span>}
        <span className={`absolute right-1 bottom-1 size-2 rounded-full ring-2 ring-black/40 ${DOT[st.tone]}`} />
      </button>
      <span className="min-w-0 flex-1 leading-tight">
        <span className="block truncate font-mono text-[12px] font-bold tracking-wide text-fg">{s.name}</span>
        <span className="mt-1 block truncate text-[11px] text-muted">Host: {computerName(s) || '—'}</span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1">
        <Pill tone={st.tone}>{st.label}</Pill>
        {rowMeta && <span className="max-w-[148px] truncate text-[10.5px] tabular-nums text-muted">{rowMeta}</span>}
      </span>
      {live || s.chat_unread > 0 || chatOpen ? (
        <button type="button" onClick={(e) => { e.stopPropagation(); onChat() }} onDoubleClick={(e) => e.stopPropagation()}
          title={s.chat_unread ? `${s.chat_unread} unread message${s.chat_unread === 1 ? '' : 's'}` : 'Chat'}
          aria-label={`Chat with ${s.name}${s.chat_unread ? `, ${s.chat_unread} unread` : ''}`} aria-pressed={chatOpen}
          className={`relative grid size-7 shrink-0 place-items-center rounded-md border transition-colors ${chatOpen ? 'border-accent/30 bg-accent-soft text-accent' : 'border-line bg-surface text-fg-2 hover:border-line-strong hover:text-fg'}`}>
          <IconBubble className="size-[13px]" strokeWidth={1.9} />
          {s.chat_unread > 0 && (
            <span className="absolute -top-1.5 -right-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[9.5px] font-semibold text-accent-fg tabular-nums ring-2 ring-(--surface)">
              {s.chat_unread > 99 ? '99+' : s.chat_unread}
            </span>
          )}
        </button>
      ) : <span className="w-7 shrink-0" aria-hidden />}
    </div>
  )
}

// ------------------------------------------------------------------ detail ------------

function useAudit(s: SupportSession) {
  const [rows, setRows] = useState<AuditRow[] | null>(null)
  useEffect(() => {
    let on = true
    api<AuditRow[]>(`/sessions/${s.id}/audit`).then((r) => on && setRows(r)).catch(() => on && setRows([]))
    return () => { on = false }
  }, [s.id, s.guest_connected, s.operators, s.consent])
  return rows
}

/** The current time, refreshed every `ms` while `on`. */
function useNow(ms: number, on: boolean) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = window.setInterval(() => setNow(Date.now()), ms)
    return () => window.clearInterval(t)
  }, [ms, on])
  return now
}

/** Round trip from this browser to the server, in milliseconds, measured every few seconds. */
function useServerLatency() {
  const [ms, setMs] = useState<number | null>(null)
  useEffect(() => {
    let on = true
    const measure = async () => {
      const t = performance.now()
      try {
        const r = await fetch(apiUrl('/api/connector'), { cache: 'no-store' })
        if (on) setMs(r.ok ? Math.round(performance.now() - t) : null)
      } catch {
        if (on) setMs(null)
      }
    }
    measure()
    const i = window.setInterval(() => !document.hidden && measure(), 5000)
    return () => { on = false; window.clearInterval(i) }
  }, [])
  return ms
}

const quality = (ms: number) => (ms < 150 ? 'Good' : ms < 400 ? 'Fair' : 'Slow')

function elapsed(fromIso: string, now: number) {
  const total = Math.max(0, Math.floor((now - new Date(fromIso).getTime()) / 1000))
  const d = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  const two = (n: number) => String(n).padStart(2, '0')
  if (d > 0) return `${d} d ${two(h)}:${two(m)}:${two(sec)}`
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`
}

function Detail({ s, tab, nameRef, setDialog }: { s: SupportSession; tab: TabKey; nameRef: React.RefObject<HTMLInputElement | null>; setDialog: (d: Dialog) => void }) {
  const audit = useAudit(s)
  const latency = useServerLatency()
  const { openWindows } = useStore()
  const isOpen = openWindows.has(s.id)
  const title = TABS.find((t) => t.key === tab)?.label ?? ''

  return (
    <div className="mx-auto w-full max-w-[760px] px-8 py-6">
      {tab === 'start' ? (
        <StartTab s={s} audit={audit} latency={latency} isOpen={isOpen} nameRef={nameRef} setDialog={setDialog} />
      ) : (
        <>
          <div className="mb-4">
            <div className="text-[15px] font-semibold text-fg">{title}</div>
            <div className="mt-0.5 truncate text-[12.5px] text-muted">{s.name}{computerName(s) ? ` · ${computerName(s)}` : ''}</div>
          </div>
          {tab === 'computer' && <ComputerTab s={s} />}
          {tab === 'timeline' && <TimelineTab audit={audit} />}
          {tab === 'terminal' && <PanelTab s={s} isOpen={isOpen} panel="terminal" icon={<IconTerminalBox />} action="Open terminal"
            text="Run commands on the computer: PowerShell on Windows, the shell on macOS and Linux." />}
          {tab === 'files' && <PanelTab s={s} isOpen={isOpen} panel="files" icon={<IconFile />} action="Open files"
            text="Browse the computer's folders, download files from it and upload files to it." />}
          {tab === 'notes' && <NotesTab s={s} />}
          {tab === 'downloads' && <DownloadsTab s={s} />}
          {tab === 'details' && <DetailsTab s={s} />}
          {tab === 'connection' && <ConnectionTab s={s} audit={audit} latency={latency} isOpen={isOpen} />}
        </>
      )}
    </div>
  )
}

// ---- Start: name, live status, invite, Join ---------------------------------------------

function connectedSince(s: SupportSession, audit: AuditRow[] | null) {
  const connected = s.mode === 'unattended' ? s.device_online : s.guest_connected
  if (!connected || !audit) return null
  return audit.find((a) => a.action === 'agent_connected')?.at ?? null // newest first
}

function StartTab({ s, audit, latency, isOpen, nameRef, setDialog }: {
  s: SupportSession; audit: AuditRow[] | null; latency: number | null; isOpen: boolean; nameRef: React.RefObject<HTMLInputElement | null>; setDialog: (d: Dialog) => void
}) {
  const live = isLive(s)
  const connected = s.mode === 'unattended' ? s.device_online : s.guest_connected
  const since = connectedSince(s, audit)
  const now = useNow(1000, true)
  const st = statusOfRow(s)

  const expired = isExpired(s)
  const headline = s.ended_at ? 'Session ended'
    : live ? 'Remote connected'
    : connected ? 'Waiting for the guest to click Allow'
    : s.mode === 'unattended' ? 'Computer offline'
    : expired ? 'Code expired'
    : computerName(s) ? 'Computer offline'
    : 'Waiting for the guest'
  const headTone: Tone = s.ended_at ? 'idle' : live ? 'ok' : connected ? 'warn' : expired ? 'warn' : 'idle'

  const host: [Tone, string] = connected ? ['ok', 'Online']
    : ['idle', s.mode === 'unattended' || computerName(s) ? 'Offline' : 'Not joined yet']
  const remote: [Tone, string] = live ? [st.tone, st.label] : connected ? ['warn', 'Asking to allow'] : ['idle', 'Not connected']

  let note: { tone: Tone; icon: React.ReactNode; text: string }
  let hint: string
  if (s.mode === 'unattended') {
    if (live) {
      note = { tone: 'ok', icon: <IconCheck />, text: 'This computer is always connected.' }
      hint = 'Work on it in the screen above, or click Join to open it in its own window. It starts without asking, and the person at the computer sees an indicator and a notice.'
    } else {
      note = { tone: 'idle', icon: <IconHourglass />, text: 'This computer is offline.' }
      hint = 'It connects again by itself when it is switched on and online. Join becomes available then.'
    }
  } else if (live) {
    note = { tone: 'ok', icon: <IconCheck />, text: 'The guest allowed the connection.' }
    hint = 'Work on it in the screen above, or click Join to open it in its own window. The person at the computer sees an indicator and can end the session at any time.'
  } else if (connected) {
    note = { tone: 'warn', icon: <IconHourglass />, text: 'Waiting for the guest to click Allow.' }
    hint = 'Their computer is asking them to allow the connection. Join becomes available as soon as they do.'
  } else if (expired) {
    note = { tone: 'warn', icon: <IconHourglass />, text: 'This code has expired.' }
    hint = 'The guest can no longer rejoin with it. Create a new support session to share a fresh code, or set this computer up as always-connected so it reconnects by itself and never needs a code.'
  } else if (computerName(s)) {
    note = { tone: 'idle', icon: <IconHourglass />, text: 'The computer is offline.' }
    hint = `It reconnects with the same code when it is switched on and the connector runs again — the code is valid until ${dateTime(s.expires_at)}. After that you will need to share a new code.`
  } else {
    note = { tone: 'idle', icon: <IconHourglass />, text: 'Waiting for the guest to join.' }
    hint = 'Give them the code or the link. Join becomes available once they run the connector and click Allow.'
  }

  const { reload } = useStore()
  const toast = useToast()
  const [ctrl, setCtrl] = useState<LiveController | null>(null)
  const [stats, setStats] = useState<GuestStats | null>(null)
  const g = s.guest_info
  const system = g.os ? `${osIcon(g.os)}${g.os_version ? ` ${g.os_version}` : ''}` : '—'
  const recLabel = ctrl?.recording ? `Stop · ${Math.floor(ctrl.recSeconds / 60)}:${String(ctrl.recSeconds % 60).padStart(2, '0')}` : 'Record'

  async function end() {
    if (!confirm(`End “${s.name}”? The guest is disconnected and the code stops working.`)) return
    try { await post(`/sessions/${s.id}/end`); toast('Session ended'); reload() }
    catch (e) { toast(e instanceof Error ? e.message : 'Could not end the session', 'danger') }
  }

  return (
    <>
      {/* header */}
      <div className="flex items-center gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-lg bg-surface-2 text-fg-2"><IconMonitor className="size-5" /></div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <NameField s={s} inputRef={nameRef} />
            <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${headTone === 'ok' ? 'bg-ok-soft text-ok' : headTone === 'warn' ? 'bg-warn-soft text-warn' : 'bg-surface-3 text-muted'}`}>
              <span className={`size-1.5 rounded-full ${DOT[headTone]}`} />{live ? 'Connected' : headline}
            </span>
          </div>
          <div className="truncate text-[12px] text-muted">
            {since && <span className="tabular-nums">Live for {elapsed(since, now)}</span>}
            {since && computerName(s) && ' · '}
            {computerName(s) && `Host ${computerName(s)}`}
            {!live && (s.device?.last_seen ?? (computerName(s) ? s.used_at : null)) && <>{computerName(s) ? ' · ' : ''}Last seen {lastSeenText(s.device?.last_seen ?? s.used_at)}</>}
          </div>
        </div>
        {s.mode === 'attended' && !s.ended_at && (
          <button onClick={end} className="btn-secondary h-9 border-danger/30 text-danger hover:bg-danger/10"><IconPower className="size-4" />End</button>
        )}
        <button className="btn-primary h-9" disabled={!live && !isOpen}
          title={isOpen ? 'Bring the session window to the front' : live ? 'Opens in its own window' : 'Not connected yet'}
          onClick={() => openSessionWindow(s.id, { isOpen })}>
          {isOpen ? <IconMaximize /> : <IconJoin />}{isOpen ? 'Show window' : 'Join'}
        </button>
      </div>

      <div className="card mt-4 p-3">
        {/* control bar */}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pb-2.5 pl-1.5">
          <span className={`size-2 shrink-0 rounded-full ${DOT[headTone]}`} />
          <span className="text-[12.5px] font-semibold text-fg">{headline}</span>
          {since && <span className="text-[12px] whitespace-nowrap text-muted tabular-nums">· Live for {elapsed(since, now)}</span>}
          <div className="ml-auto flex items-center gap-1.5">
            {ctrl && (
              <>
                <button onClick={ctrl.toggleBlank} title="Hide the screen from the person at the computer (Windows)"
                  className={`btn-sm h-7 ${ctrl.privacy ? 'btn-primary' : 'btn-secondary'}`}><IconEyeOff className="size-3.5" />{ctrl.privacy ? 'Screen hidden' : 'Blank screen'}</button>
                <button onClick={ctrl.toggleRecording} title={ctrl.recording ? 'Stop and save the recording' : 'Record the screen'}
                  className={`btn-sm h-7 ${ctrl.recording ? 'border-danger/40 text-danger' : 'btn-secondary'}`}>
                  <span className={`size-2 rounded-full ${ctrl.recording ? 'bg-danger' : 'bg-fg-2'}`} />{recLabel}
                </button>
                <div className="flex h-7 items-center rounded-md border border-line p-0.5 text-[11.5px] font-medium">
                  <button onClick={() => ctrl.setViewOnly(true)} className={`h-6 rounded px-2 ${ctrl.viewOnly || !ctrl.canControl ? 'bg-surface-3 text-fg' : 'text-muted'}`}>View only</button>
                  <button onClick={() => ctrl.setViewOnly(false)} disabled={!ctrl.canControl} className={`h-6 rounded px-2 disabled:opacity-40 ${!ctrl.viewOnly && ctrl.canControl ? 'bg-surface-3 text-fg' : 'text-muted'}`}>Control</button>
                </div>
              </>
            )}
            <button className="btn-secondary btn-sm h-7" disabled={!live && !isOpen} title="Open the session window across the whole screen"
              onClick={() => openSessionWindow(s.id, { full: true, isOpen })}><IconFullscreen /></button>
          </div>
        </div>
        {ctrl?.privacy && (
          <div className="mb-2.5 flex items-center gap-2 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-[12.5px] text-warn">
            <IconEyeOff className="size-4 shrink-0" />
            <span className="flex-1">The person's screen is <b>blanked</b> — they can't see their desktop. Click <b>Screen hidden</b> above to show it again.</span>
          </div>
        )}
        {ctrl?.privacyError && (
          <div className="mb-2.5 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12.5px] text-danger">{ctrl.privacyError}</div>
        )}
        <Preview sessionId={s.id} name={computerName(s)} connected={connected} live={live} now={now} isOpen={isOpen}
          old={live && oldConnector(s)} onPopOut={() => openSessionWindow(s.id, { isOpen })} onController={setCtrl} onStats={setStats} startInControl />
        {/* displays strip */}
        {ctrl && ctrl.monitors.length > 0 && (
          <div className="mt-2.5 flex items-center gap-3 pl-1.5">
            <span className="text-[11px] text-muted">Displays</span>
            <div className="flex items-center gap-1.5">
              {ctrl.monitors.map((_m, i) => (
                <button key={i} onClick={() => ctrl.setMonitor(i)} title={`Display ${i + 1}`}
                  className={`grid h-7 w-10 place-items-center rounded-md border text-[11px] font-semibold tabular-nums ${i === ctrl.monitorIndex ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-surface-2 text-fg-2 hover:border-accent/40'}`}>{i + 1}</button>
              ))}
            </div>
            <div className="ml-auto flex items-center gap-2 text-[11px] text-muted tabular-nums">
              <span>Display {ctrl.monitorIndex + 1} of {ctrl.monitors.length}{ctrl.resolution ? ` · ${ctrl.resolution}` : ''}</span>
              <button onClick={() => ctrl.setFit(true)} title="Fit the screen to the view" className={`h-6 rounded px-1.5 font-medium transition-colors ${ctrl.fit ? 'bg-surface-3 text-fg' : 'hover:text-fg'}`}>Fit</button>
              <button onClick={ctrl.cycleZoom} title="Zoom in" className={`h-6 rounded px-1.5 font-medium transition-colors ${!ctrl.fit ? 'bg-surface-3 text-fg' : 'hover:text-fg'}`}>{ctrl.fit ? '100%' : `${ctrl.zoom}%`}</button>
            </div>
          </div>
        )}
        <dl className="mt-2.5 grid grid-cols-4 divide-x divide-line pb-0.5">
          <Stat label="Host" tone={host[0]} value={host[1]} />
          <Stat label="Remote" tone={remote[0]} value={remote[1]} />
          <Stat label="System" value={system} />
          <Stat label="Connection" tone={connected && latency !== null ? (latency < 150 ? 'ok' : latency < 400 ? 'warn' : 'danger') : 'idle'}
            value={connected && latency !== null ? `${quality(latency)} · ${latency} ms` : '—'}
            title="Round trip from this browser to the server" />
        </dl>
      </div>

      <DevicePanel s={s} stats={stats} />

      {s.mode === 'attended' && s.code && !s.ended_at && <InviteCard s={s} />}
      {!s.ended_at && (
        <button type="button" onClick={() => setDialog({ kind: 'computer', label: s.name || computerName(s) })}
          className="mt-3 flex w-full items-center gap-2.5 rounded-xl border border-dashed border-line px-4 py-3 text-left transition-colors hover:border-accent/40 hover:bg-surface-2">
          <IconServer className="size-4 shrink-0 text-muted" />
          <span className="min-w-0 flex-1 text-[12.5px] leading-snug text-fg-2">
            {s.mode === 'attended'
              ? <><span className="font-medium text-fg">Keep this computer always connected</span> — get the one-line install command to paste in its terminal, no second remote needed.</>
              : <><span className="font-medium text-fg">Reinstall or reconnect this computer</span> — get its install command again, with its name kept. Use it to update the connector or bring it back if it dropped — it reconnects as the same computer, not a duplicate.</>}
          </span>
          <span className="shrink-0 text-[12px] font-medium text-accent">{s.mode === 'attended' ? 'Install →' : 'Reinstall →'}</span>
        </button>
      )}

      <div className={`mt-4 flex items-start gap-2 rounded-lg px-3 py-2.5 text-[12px] leading-relaxed [&_svg]:mt-0.5 [&_svg]:size-3.5 [&_svg]:shrink-0 ${note.tone === 'ok' ? 'bg-ok-soft text-ok' : note.tone === 'warn' ? 'bg-warn-soft text-warn' : 'bg-surface-2 text-muted'}`}>
        {note.icon}
        <span><span className="font-semibold">{note.text}</span> <span className="opacity-90">{hint}</span></span>
      </div>
    </>
  )
}

function NameField({ s, inputRef }: { s: SupportSession; inputRef: React.RefObject<HTMLInputElement | null> }) {
  const { reload } = useStore()
  const toast = useToast()
  const [name, setName] = useState(s.name)

  async function save() {
    const next = name.trim()
    if (!next) { setName(s.name); return }
    if (next === s.name) return
    try {
      await patch(`/sessions/${s.id}`, { name: next })
      toast('Name saved')
      reload()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save the name', 'danger')
      setName(s.name)
    }
  }

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <input id="session-name" ref={inputRef} value={name} maxLength={120} disabled={!!s.ended_at} aria-label="Session name"
        onChange={(e) => setName(e.target.value)} onBlur={save}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { setName(s.name); e.currentTarget.blur() } }}
        className="min-w-0 max-w-full truncate rounded bg-transparent text-[15px] font-semibold text-fg outline-none focus:bg-surface-2 focus:px-1.5" />
      {!s.ended_at && (
        <button type="button" tabIndex={-1} aria-label="Edit name" onClick={() => { inputRef.current?.focus(); inputRef.current?.select() }}
          className="shrink-0 text-muted hover:text-fg"><IconPencil className="size-[14px]" /></button>
      )}
    </div>
  )
}

function Stat({ label, value, tone, title }: { label: string; value: string; tone?: Tone; title?: string }) {
  return (
    <div className="px-3 first:pl-1" title={title}>
      <dt className="text-[11px] text-muted">{label}</dt>
      <dd className="mt-1 flex items-center gap-1.5 text-[12.5px] font-semibold text-fg">
        {tone && <span className={`size-1.5 shrink-0 rounded-full ${DOT[tone]}`} />}<span className="truncate">{value}</span>
      </dd>
    </div>
  )
}

/** The latest small picture of the computer's screen, refreshed every few seconds while it is
 *  connected. `nonce` changes to fetch one straight away (the Refresh button). */
function useThumb(sessionId: number, on: boolean, nonce = 0) {
  const [url, setUrl] = useState<string | null>(null)
  const [at, setAt] = useState<number | null>(null)
  useEffect(() => {
    if (!on) { setUrl(null); setAt(null); return }
    let alive = true
    const load = async () => {
      if (document.hidden) return
      const next = await apiImage(`/sessions/${sessionId}/thumb`).catch(() => null)
      if (!alive) { if (next) URL.revokeObjectURL(next); return }
      // Keep the last picture through a missed refresh.
      if (next) { setUrl(next); setAt(Date.now()) } // the previous one is revoked by the effect below
    }
    load()
    const t = window.setInterval(load, 3000)
    return () => { alive = false; window.clearInterval(t) }
  }, [sessionId, on, nonce])
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  return { url, at }
}

/** Connectors before 0.2.0 send no small picture and cannot hide the screen. */
function oldConnector(s: SupportSession) {
  const v = s.guest_info.agent_version || s.device?.agent_version || ''
  if (!v) return false
  const [a = 0, b = 0] = v.split('.').map(Number)
  return a === 0 && b < 2
}

/**
 * The screen in the status card.
 * - Allowed and not open in its own window: the computer's screen live, with mouse and
 *   keyboard, so the team can work here without a separate window.
 * - Open in its own window: the small picture the connector sends every few seconds.
 * - Before that (or offline): a drawing stands in.
 */
function Preview({ sessionId, name, connected, live, now, isOpen, old, onPopOut, onController, onStats, startInControl }: {
  sessionId: number; name: string; connected: boolean; live: boolean; now: number; isOpen: boolean; old: boolean; onPopOut: () => void
  onController?: (c: LiveController) => void; onStats?: (s: GuestStats) => void; startInControl?: boolean
}) {
  const clock = new Date(now).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const inline = live && !isOpen
  const [inlineState, setInlineState] = useState<'starting' | 'live' | 'lost'>('starting')
  // Refresh: reconnects the live screen and fetches a new small picture straight away.
  const [nonce, setNonce] = useState(0)
  const { url: thumb, at } = useThumb(sessionId, live && (isOpen || inlineState !== 'live'), nonce)
  const picture = inline ? inlineState === 'live' || !!thumb : live && !!thumb
  const status = !live ? null
    : inline && inlineState === 'live' ? 'Live'
    : inline && inlineState === 'starting' ? 'Connecting the live screen…'
    : at ? `Picture updated ${Math.max(0, Math.round((now - at) / 1000))} s ago`
    : old ? null : 'Waiting for the first picture…'
  return (
    <>
    <div className="group relative aspect-[16/9] w-full overflow-hidden rounded-lg bg-gradient-to-br from-[#182746] to-[#0d1730] select-none">
      {thumb && live && !(inline && inlineState === 'live') && <img src={thumb} alt="" className="absolute inset-0 size-full bg-black object-contain" />}
      {inline && <LiveScreen key={`${sessionId}-${nonce}`} sessionId={sessionId} onState={setInlineState} onController={onController} onStats={onStats} startInControl={startInControl} />}
      {live && (
        <button type="button" onClick={onPopOut} title={isOpen ? 'Bring the session window to the front' : 'Open in its own window, with chat, files and terminal'}
          className="absolute top-2 right-2 z-10 inline-flex items-center gap-1.5 rounded-md bg-black/55 px-2 py-1 text-[11px] font-medium text-white opacity-80 backdrop-blur transition hover:bg-black/75 hover:opacity-100">
          <IconMaximize className="size-3" />{isOpen ? 'Show window' : 'Open in window'}
        </button>
      )}
      <div aria-hidden className={`pointer-events-none absolute inset-0 transition ${picture ? 'hidden' : live ? '' : 'opacity-35 saturate-0'}`}>
        {/* a light window */}
        <div className="absolute top-[11%] left-[7%] h-[62%] w-[54%] overflow-hidden rounded-[5px] bg-white shadow-[0_12px_30px_-10px_rgb(0_0_0/0.6)]">
          <div className="flex h-[11%] items-center gap-[3px] border-b border-slate-200 bg-slate-50 pl-[3%]">
            {[0, 1, 2].map((i) => <span key={i} className="size-[4px] rounded-full bg-slate-300" />)}
          </div>
          <div className="flex h-[89%]">
            <div className="w-[30%] space-y-[9%] border-r border-slate-100 p-[5%]">
              <div className="h-[5px] w-full rounded-full bg-slate-200" />
              <div className="h-[5px] w-[78%] rounded-full bg-slate-200" />
              <div className="h-[5px] w-[90%] rounded-full bg-slate-200" />
            </div>
            <div className="flex-1 space-y-[5%] p-[6%]">
              <div className="h-[6px] w-[42%] rounded-full bg-slate-300" />
              <div className="h-[5px] w-[86%] rounded-full bg-slate-200" />
              <div className="h-[5px] w-[70%] rounded-full bg-slate-200" />
              <div className="h-[5px] w-[82%] rounded-full bg-slate-200" />
              <div className="!mt-[8%] h-[20%] w-[56%] rounded-[4px] bg-[#e3e9fb]" />
            </div>
          </div>
        </div>
        {/* a dark window in front of it */}
        <div className="absolute top-[33%] right-[10%] h-[45%] w-[38%] rounded-[5px] bg-[#0b1220] p-[3.5%] shadow-[0_16px_34px_-8px_rgb(0_0_0/0.75)] ring-1 ring-white/5">
          <div className="space-y-[9%]">
            <div className="h-[5px] w-[58%] rounded-full bg-slate-500/70" />
            <div className="h-[5px] w-[46%] rounded-full bg-slate-600/70" />
            <div className="h-[5px] w-[56%] rounded-full bg-slate-600/70" />
          </div>
        </div>
        {/* taskbar */}
        <div className="absolute inset-x-0 bottom-0 flex h-[9.5%] items-center justify-center gap-[5px] bg-[#0a1124]">
          {[0, 1, 2, 3].map((i) => <span key={i} className={`size-[11px] rounded-[3px] ${i === 0 ? 'bg-[#3b82f6]' : 'bg-white/30'}`} />)}
          <span className="absolute right-[2.2%] text-[9.5px] text-white/75 tabular-nums">{clock}</span>
        </div>
      </div>
      <span className="pointer-events-none absolute top-[4.5%] left-[2.2%] z-10 inline-flex max-w-[70%] items-center gap-1.5 rounded-full bg-black/45 py-[3px] pr-2.5 pl-2 font-mono text-[9.5px] font-semibold tracking-wider text-white uppercase backdrop-blur">
        <span className={`size-1.5 shrink-0 rounded-full ${live ? 'bg-[#22c55e]' : connected ? 'bg-[#f59e0b]' : 'bg-white/40'}`} />
        <span className="truncate">{live ? 'Live' : connected ? 'Waiting' : 'Offline'}{name ? ` · ${name}` : ''}</span>
      </span>
    </div>
    {live && (
      <div className="mt-2 flex items-start gap-3 px-1">
        <p className="min-w-0 flex-1 text-[11.5px] leading-snug text-muted">
          {old
            ? (isOpen
              ? 'This computer has an older connector, so no small picture is shown here. It gets the new one when it joins again with a new code (always-connected computers: install again).'
              : status)
            : status}
        </p>
        <button type="button" onClick={() => setNonce((n) => n + 1)} title="Reconnect the live screen and get a new picture now"
          className="btn-secondary btn-sm h-7 shrink-0"><IconRefresh className="size-3.5" />Refresh</button>
      </div>
    )}
    </>
  )
}

function InviteCard({ s }: { s: SupportSession }) {
  const { reload } = useStore()
  const toast = useToast()
  const [mode, setMode] = useState<'code' | 'link'>('code')
  const [rotating, setRotating] = useState(false)
  const code = s.code!
  const site = `${location.origin}/join`
  const link = joinUrl(code)
  async function rotate() {
    if (rotating) return
    setRotating(true)
    try { await post(`/sessions/${s.id}/new-code`); await reload(); toast('New code created') }
    catch { toast('Could not create a new code', 'danger') }
    finally { setRotating(false) }
  }
  return (
    <div className="card mt-4 p-4">
      <div className="flex items-center justify-between">
        <div className="text-[13px] font-semibold text-fg">Invite via</div>
        <div className="flex rounded-lg bg-surface-2 p-0.5">
          {(['code', 'link'] as const).map((m) => (
            <button key={m} onClick={() => setMode(m)} aria-pressed={mode === m}
              className={`h-7 rounded-md px-3 text-[12px] font-medium transition ${mode === m ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}>
              {m === 'code' ? 'Code' : 'Link'}
            </button>
          ))}
        </div>
      </div>
      {mode === 'code' ? (
        <>
          <p className="mt-4 text-center text-[12.5px] text-fg-2">
            Direct guest to <a href={site} target="_blank" rel="noreferrer" className="font-semibold text-accent hover:underline">{site}</a> and instruct to type in the code
          </p>
          <div className="mt-3.5 flex flex-wrap items-center justify-center gap-1.5">
            {code.split('').map((ch, i) => (
              <span key={i} className="grid h-10 w-9 place-items-center rounded-md border border-line bg-surface-2 font-mono text-[18px] font-bold text-fg">{ch}</span>
            ))}
            <CopyButton value={code} label="Copy" className="btn-secondary ml-2.5 h-9" />
          </div>
          <div className="mt-3 flex items-center justify-center gap-3 text-[11.5px] text-muted">
            <button onClick={rotate} disabled={rotating} className="inline-flex items-center gap-1 font-medium text-accent hover:underline disabled:opacity-50">
              <IconRefresh className="size-[13px]" />{rotating ? 'Creating…' : 'New code'}
            </button>
            <span aria-hidden>·</span>
            <span>{s.used_at ? `Used ${ago(s.used_at)}` : 'Not used yet'}</span>
          </div>
        </>
      ) : (
        <>
          <p className="mt-4 text-[12.5px] text-fg-2">Share this link with your guest:</p>
          <div className="mt-2.5 flex items-center gap-2">
            <input readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="Invite link" className="input h-9 min-w-0 flex-1 font-mono text-[12px]" />
            <CopyButton value={link} label="Copy" className="btn-secondary h-9" />
          </div>
        </>
      )}
    </div>
  )
}

// ---- the other sections ----------------------------------------------------------------

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="card divide-y divide-line">
      {rows.map(([k, v]) => (
        <div key={k} className="grid grid-cols-[150px_1fr] gap-3 px-4 py-2.5 text-[13px]">
          <dt className="text-muted">{k}</dt><dd className="min-w-0 break-words text-fg">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

/** A usage bar: CPU, memory or disk. Amber from 75%, red from 90%. */
function Meter({ label, pct, text }: { label: string; pct: number | null; text: string }) {
  const p = pct == null ? 0 : Math.max(0, Math.min(100, pct))
  const tone = pct == null ? 'bg-line' : p >= 90 ? 'bg-danger' : p >= 75 ? 'bg-warn' : 'bg-accent'
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-[11.5px]">
        <span className="text-muted">{label}</span>
        <span className="font-medium text-fg tabular-nums">{text}</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-3">
        <div className={`h-full rounded-full ${tone} transition-[width] duration-500`} style={{ width: `${p}%` }} />
      </div>
    </div>
  )
}

/**
 * PC details on the support page: live CPU/RAM meters (from the connector's stats stream
 * while connected), disk usage and uptime (from the computer's reported info). Internet
 * speed and last shutdown read "—" until the connector reports them.
 */
function DevicePanel({ s, stats }: { s: SupportSession; stats: GuestStats | null }) {
  const g = s.guest_info
  if (!computerName(s) && !g.os) return null
  const ramTotal = stats?.ram_total ?? g.ram_total
  const ramUsed = stats?.ram_used
  const ramPct = ramUsed != null && ramTotal ? (ramUsed / ramTotal) * 100 : null
  const cpuPct = stats?.cpu_percent ?? null
  const disk = g.disks?.[0]
  const diskPct = disk && disk.total ? (disk.used / disk.total) * 100 : null
  const bootIso = g.boot_time ? new Date(g.boot_time * 1000).toISOString() : null
  const facts: [string, React.ReactNode][] = [
    ['RAM', ramTotal ? `${ramUsed != null ? `${bytes(ramUsed)} / ` : ''}${bytes(ramTotal)}` : '—'],
    ['CPU', g.cpu_count ? `${g.cpu_count} cores${cpuPct != null ? ` · ${Math.round(cpuPct)}%` : ''}` : '—'],
    ['System', g.os ? `${osIcon(g.os)}${g.os_version ? ` ${g.os_version}` : ''}` : '—'],
    ['Disk', disk ? `${bytes(disk.used)} of ${bytes(disk.total)}` : '—'],
    ['Uptime', bootIso ? uptime(bootIso) : '—'],
    ['User', g.user || '—'],
    ['Internet', '—'],
    ['Last shutdown', '—'],
  ]
  return (
    <div className="card mt-4 p-4">
      <div className="mb-3 flex items-center gap-2">
        <IconMonitor className="size-4 text-muted" strokeWidth={1.75} />
        <span className="text-[13px] font-semibold text-fg">Device</span>
      </div>
      <div className="space-y-2.5">
        <Meter label="CPU" pct={cpuPct} text={cpuPct != null ? `${Math.round(cpuPct)}%` : '—'} />
        <Meter label="Memory" pct={ramPct} text={ramPct != null ? `${Math.round(ramPct)}%` : '—'} />
        <Meter label="Disk" pct={diskPct} text={diskPct != null ? `${Math.round(diskPct)}%` : '—'} />
      </div>
      <dl className="mt-4 grid grid-cols-2 gap-x-5 gap-y-0.5">
        {facts.map(([k, v]) => (
          <div key={k} className="flex items-center justify-between gap-2 border-b border-line/60 py-1.5 text-[12px]">
            <dt className="shrink-0 text-muted">{k}</dt>
            <dd className="truncate text-right font-medium text-fg">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function ComputerTab({ s }: { s: SupportSession }) {
  const g = s.guest_info
  if (!computerName(s) && !g.os) {
    return <p className="card p-4 text-[13px] text-muted">No computer has joined this session yet. Its details show here once it connects.</p>
  }
  const rows: [string, React.ReactNode][] = [
    ['Computer', computerName(s) || '—'],
    ['Signed-in user', g.user || '—'],
    ['System', g.os ? <span className="inline-flex items-center gap-1.5"><OsIcon os={g.os} className="size-3.5" />{osIcon(g.os)}{g.os_version ? ` ${g.os_version}` : ''}{g.arch ? ` · ${g.arch}` : ''}</span> : '—'],
    ['Processor', g.cpu ? `${g.cpu}${g.cpu_count ? ` · ${g.cpu_count} cores` : ''}` : '—'],
    ['Memory', bytes(g.ram_total)],
    ['Disks', g.disks?.length ? <span className="block space-y-0.5">{g.disks.map((d) => <span key={d.mount} className="block">{d.mount} · {bytes(d.used)} of {bytes(d.total)} used</span>)}</span> : '—'],
    ['Public IP', s.guest_ip || '—'],
    ['Local IPs', g.local_ips?.join(', ') || '—'],
    ['Connector version', g.agent_version || s.device?.agent_version || '—'],
  ]
  if (s.device) rows.push(['Last seen', s.device_online ? 'Online now' : s.device.last_seen ? `${dateTimeNY(s.device.last_seen)} (${ago(s.device.last_seen)})` : '—'])
  return <Facts rows={rows} />
}

function TimelineTab({ audit }: { audit: AuditRow[] | null }) {
  if (audit === null) return <div className="space-y-3">{[0, 1, 2].map((i) => <div key={i} className="skeleton h-9" />)}</div>
  if (audit.length === 0) return <p className="card p-4 text-[13px] text-muted">No activity yet.</p>
  return (
    <ol className="card relative space-y-4 p-4 before:absolute before:top-6 before:bottom-6 before:left-[29px] before:w-px before:bg-line">
      {audit.map((a, i) => (
        <li key={i} className="relative flex gap-3">
          {a.user ? <Avatar name={a.user} size={27} /> : <span className="relative z-10 grid size-[27px] shrink-0 place-items-center rounded-full border border-line bg-surface"><span className="size-2 rounded-full bg-muted/60" /></span>}
          <div className="min-w-0 pt-0.5 text-[13px]">
            <div className="text-fg-2">{a.user && <b className="font-medium text-fg">{a.user} </b>}{ACTION_LABELS[a.action] ?? a.action}</div>
            <div className="truncate text-xs text-muted" title={dateTime(a.at)}>{ago(a.at)}{a.detail ? ` · ${a.detail}` : ''}{a.ip ? ` · ${a.ip}` : ''}</div>
          </div>
        </li>
      ))}
    </ol>
  )
}

/** Chat, terminal and files live in the session window; these sections open it on that panel. */
function PanelTab({ s, isOpen, panel, icon, action, text }: { s: SupportSession; isOpen: boolean; panel: SessionPanel; icon: React.ReactNode; action: string; text: string }) {
  const live = isLive(s)
  return (
    <div className="card flex flex-col items-center px-6 py-10 text-center">
      <div className="grid size-12 place-items-center rounded-2xl border border-line bg-surface-2 text-fg-2 [&_svg]:size-5">{icon}</div>
      <p className="mt-4 max-w-sm text-[13px] leading-relaxed text-fg-2">{text}</p>
      <button className="btn-primary mt-5" disabled={!live && !isOpen} onClick={() => openSessionWindow(s.id, { panel, isOpen })}>
        <IconJoin />{action}
      </button>
      <p className="mt-3 max-w-sm text-[12px] leading-relaxed text-muted">
        {live || isOpen
          ? 'This opens the session window with that panel showing. The person at the computer sees that you are connected.'
          : 'Available once the computer is connected.'}
      </p>
    </div>
  )
}

function NotesTab({ s }: { s: SupportSession }) {
  const { reload } = useStore()
  const toast = useToast()
  const [notes, setNotes] = useState(s.notes)
  async function save() {
    if (notes === s.notes) return
    try {
      await patch(`/sessions/${s.id}`, { notes })
      toast('Notes saved')
      reload()
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save the notes', 'danger')
    }
  }
  return (
    <div>
      <textarea className="input h-auto min-h-[220px] py-2.5 leading-relaxed" value={notes} maxLength={5000} aria-label="Notes"
        placeholder="What was done, ticket number…" onChange={(e) => setNotes(e.target.value)} onBlur={save} />
      <p className="mt-2 text-[12px] text-muted">Saved when you click outside the box. Everyone on the team sees these notes.</p>
    </div>
  )
}

type Build = { os: 'windows' | 'mac' | 'linux'; filename: string; size: number; url: string }
const OS_LABEL: Record<Build['os'], string> = { windows: 'Windows', mac: 'macOS', linux: 'Linux' }

function DownloadsTab({ s }: { s: SupportSession }) {
  const [builds, setBuilds] = useState<Build[] | null>(null)
  useEffect(() => {
    let on = true
    fetch(apiUrl('/api/connector')).then((r) => r.json()).then((b) => on && setBuilds(b.builds ?? [])).catch(() => on && setBuilds([]))
    return () => { on = false }
  }, [])
  return (
    <div className="space-y-4">
      <p className="text-[13px] leading-relaxed text-fg-2">
        The connector is the small program the other computer runs. Guests normally get it from the join page{s.code && !s.ended_at ? ' with their code' : ''}; these are the same files.
      </p>
      {builds === null ? (
        <div className="space-y-2">{[0, 1, 2].map((i) => <div key={i} className="skeleton h-12 rounded-lg" />)}</div>
      ) : builds.length === 0 ? (
        <p className="card p-4 text-[13px] text-muted">No connector files are on the server yet.</p>
      ) : (
        <ul className="card divide-y divide-line">
          {builds.map((b) => (
            <li key={b.filename} className="flex items-center gap-3 px-4 py-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-surface-2 text-fg-2"><OsIcon os={b.os === 'mac' ? 'darwin' : b.os} className="size-4" /></span>
              <span className="min-w-0 flex-1 leading-tight">
                <span className="block text-[13px] font-medium text-fg">{OS_LABEL[b.os] ?? b.os}</span>
                <span className="block truncate text-[11.5px] text-muted">{b.filename} · {bytes(b.size)}</span>
              </span>
              <a href={apiUrl(b.url)} className="btn-secondary btn-sm"><IconDownload />Download</a>
            </li>
          ))}
        </ul>
      )}
      {s.code && !s.ended_at && (
        <div className="flex items-center gap-2">
          <input readOnly value={joinUrl(s.code)} onFocus={(e) => e.currentTarget.select()} aria-label="Join page link" className="input h-9 min-w-0 flex-1 font-mono text-[12px]" />
          <CopyButton value={joinUrl(s.code)} label="Copy join link" className="btn-secondary h-9" />
        </div>
      )}
    </div>
  )
}

function DetailsTab({ s }: { s: SupportSession }) {
  const st = statusOfRow(s)
  const rows: [string, React.ReactNode][] = [
    ['Name', s.name],
    ['Type', s.mode === 'unattended' ? 'Always-connected computer' : 'Support session (guest joins with a code)'],
    ['Status', <Pill key="st" tone={st.tone}>{st.label}</Pill>],
  ]
  if (s.code) rows.push(['Code', <span key="code" className="font-mono font-semibold tracking-wider">{s.code}</span>])
  rows.push(['Created', `${dateTime(s.created_at)}${s.created_by ? ` by ${s.created_by}` : ''}`])
  if (s.mode === 'attended' && s.expires_at && !s.guest_connected && !s.ended_at) rows.push(['Code expires', dateTime(s.expires_at)])
  if (s.ended_at) rows.push(['Ended', dateTime(s.ended_at)])
  rows.push(['Technicians connected', String(s.operators)])
  rows.push(['Notes', s.notes ? <span key="notes" className="whitespace-pre-wrap">{s.notes}</span> : '—'])
  return <Facts rows={rows} />
}

function ConnectionTab({ s, audit, latency, isOpen }: { s: SupportSession; audit: AuditRow[] | null; latency: number | null; isOpen: boolean }) {
  const connected = s.mode === 'unattended' ? s.device_online : s.guest_connected
  const since = connectedSince(s, audit)
  const access = s.mode === 'unattended'
    ? 'No prompt. This computer was set up to be always connected.'
    : s.consent ? 'The guest clicked Allow.' : s.guest_connected ? 'Waiting for the guest to click Allow.' : 'The guest has not joined yet.'
  const rows: [string, React.ReactNode][] = [
    ['Server', latency === null ? 'Not answering' : `${quality(latency)} · ${latency} ms round trip from this browser`],
    ['Computer', connected ? <span key="c" className="inline-flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-ok" />Connected to the server</span> : 'Not connected'],
    ['Connected since', since ? `${dateTime(since)} (${ago(since)})` : '—'],
    ['Access', access],
    ['Technicians connected', String(s.operators)],
    ['Session window', isOpen ? 'Open in this browser' : 'Not open'],
    ['Public IP', s.guest_ip || '—'],
    ['Connector version', s.guest_info.agent_version || s.device?.agent_version || '—'],
  ]
  return (
    <div className="space-y-3">
      <Facts rows={rows} />
      <p className="text-[12px] leading-relaxed text-muted">
        The round trip is measured between this browser and the server every few seconds. The session window shows its own figure while you are joined.
      </p>
    </div>
  )
}
