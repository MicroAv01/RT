import { useEffect, useMemo, useRef, useState } from 'react'
import { NavLink, useNavigate } from 'react-router-dom'
import { api, getUser, logout } from '../lib/api'
import { useAutoOpen } from '../lib/autoOpen'
import { ago } from '../lib/format'
import { computerName, isLive, statusOf, useStore } from '../lib/store'
import { type ThemePref, useTheme } from '../lib/theme'
import { openSessionWindow } from '../lib/windows'
import { AddComputerDialog, NewSessionDialog } from './Dialogs'
import {
  IconArrowRight, IconBell, IconGrid, IconHistory, IconLaptop, IconLifebuoy, IconLogout, IconMoon, IconPlus, IconSearch, IconServer,
  IconShield, IconSun, IconUsers,
} from './Icons'
import { ACTION_LABELS } from './SessionBits'
import { Avatar, MenuItem, OsIcon } from './ui'

export type Dialog = 'session' | 'computer' | { kind: 'computer'; label: string } | null

export function Logo({ size = 30 }: { size?: number }) {
  return (
    <span className="grid shrink-0 place-items-center rounded-[9px] bg-accent font-bold text-accent-fg shadow-[0_4px_12px_-4px_var(--ring)] select-none"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.47) }} aria-label="Remote Support">
      R
    </span>
  )
}

/**
 * The frame every signed-in page sits in: a narrow rail on the left (logo, Support,
 * notifications, account) and the page beside it. The Support page fills the rest with
 * its own three columns.
 */
export default function AppShell({ children, dialog, setDialog }: { children: React.ReactNode; dialog: Dialog; setDialog: (d: Dialog) => void }) {
  const user = getUser()
  const nav = useNavigate()
  const { sessions, reload, error, openWindows } = useStore()
  const [theme, setTheme] = useTheme()
  const [palette, setPalette] = useState(false)
  const autoOpen = useAutoOpen(sessions, openWindows)
  const blockedNames = autoOpen.blocked.map((id) => { const s = sessions.find((x) => x.id === id); return s ? computerName(s) || s.name : '' }).filter(Boolean)
  // A guest who clicked Allow and has no technician with them yet.
  const waiting = useMemo(() => sessions.filter((s) => s.mode === 'attended' && isLive(s) && s.operators === 0), [sessions])

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette((p) => !p)
      }
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [])

  const initial = (user?.name ?? '?').trim().charAt(0).toUpperCase() || '?'

  return (
    <div className="h-full overflow-x-auto">
      <div className="flex h-full min-w-0">
        <aside className="flex w-[57px] shrink-0 flex-col items-center border-r border-line bg-surface py-3.5">
          <Logo />
          <nav className="mt-5 flex flex-col items-center gap-1">
            <NavLink to="/" end title="Support" className="group flex w-[46px] flex-col items-center gap-1 rounded-lg py-1 outline-none">
              {({ isActive }) => (
                <>
                  <span className={`grid h-[30px] w-9 place-items-center rounded-lg transition-colors ${isActive ? 'bg-accent-soft text-accent' : 'text-muted group-hover:bg-surface-2 group-hover:text-fg'}`}>
                    <IconLifebuoy className="size-[17px]" />
                  </span>
                  <span className={`text-[10px] leading-none font-semibold ${isActive ? 'text-accent' : 'text-muted group-hover:text-fg'}`}>Support</span>
                </>
              )}
            </NavLink>
            <NavLink to="/watch" title="Group watch" className="group flex w-[46px] flex-col items-center gap-1 rounded-lg py-1 outline-none">
              {({ isActive }) => (
                <>
                  <span className={`grid h-[30px] w-9 place-items-center rounded-lg transition-colors ${isActive ? 'bg-accent-soft text-accent' : 'text-muted group-hover:bg-surface-2 group-hover:text-fg'}`}>
                    <IconGrid className="size-[17px]" />
                  </span>
                  <span className={`text-[10px] leading-none font-semibold ${isActive ? 'text-accent' : 'text-muted group-hover:text-fg'}`}>Watch</span>
                </>
              )}
            </NavLink>
          </nav>

          <div className="mt-auto flex flex-col items-center gap-3">
            <RailPopover width="w-[340px]" trigger={(open, toggle) => (
              <button onClick={toggle} title="Notifications" aria-label="Notifications"
                className={`relative grid size-9 place-items-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-fg ${open ? 'bg-surface-2 text-fg' : ''}`}>
                <IconBell className="size-[17px]" />
                {(waiting.length > 0 || autoOpen.blocked.length > 0) && <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-danger ring-2 ring-surface" />}
              </button>
            )}>
              {(close) => (
                <Notifications waiting={waiting.map((s) => ({ id: s.id, name: s.name }))}
                  onOpen={(id) => { close(); const s = sessions.find((x) => x.id === id); nav(s && !s.ended_at ? `/?s=${id}` : '/history') }} />
              )}
            </RailPopover>

            <RailPopover width="w-[248px]" trigger={(open, toggle) => (
              <button onClick={toggle} title={user?.name ?? 'Account'} aria-label="Account"
                className={`grid size-9 place-items-center rounded-full bg-[#1b2437] text-[12.5px] font-semibold text-white ring-offset-2 ring-offset-surface transition hover:ring-2 hover:ring-line-strong ${open ? 'ring-2 ring-line-strong' : ''}`}>
                {initial}
              </button>
            )}>
              {(close) => (
                <>
                  <div className="flex items-center gap-2.5 px-2.5 pt-2 pb-2.5">
                    <Avatar name={user?.name ?? '?'} size={32} />
                    <div className="min-w-0 leading-tight">
                      <div className="truncate text-[13px] font-medium text-fg">{user?.name}</div>
                      <div className="truncate text-[11.5px] text-muted">{user?.email}</div>
                    </div>
                  </div>
                  <div className="border-t border-line pt-1">
                    <MenuItem onClick={() => { close(); nav('/history') }}><IconHistory />Session history</MenuItem>
                    {user?.role === 'admin' && <MenuItem onClick={() => { close(); nav('/team') }}><IconUsers />Team</MenuItem>}
                    {user?.role === 'admin' && <MenuItem onClick={() => { close(); nav('/security') }}><IconShield />Security</MenuItem>}
                    <MenuItem onClick={() => { close(); setPalette(true) }} hint="Ctrl K"><IconSearch />Search and commands</MenuItem>
                  </div>
                  <div className="mt-1 space-y-2.5 border-t border-line px-2.5 py-2.5">
                    <ThemeSwitch value={theme} onChange={setTheme} />
                    <button onClick={() => autoOpen.setEnabled(!autoOpen.enabled)} role="switch" aria-checked={autoOpen.enabled}
                      title="Open a window by itself for every always-connected computer that comes online"
                      className="flex w-full items-center gap-2.5 text-left text-[12.5px] text-fg-2">
                      <span className={`relative h-4 w-7 shrink-0 rounded-full transition ${autoOpen.enabled ? 'bg-accent' : 'bg-surface-3'}`}>
                        <span className={`absolute top-0.5 size-3 rounded-full bg-white transition-all ${autoOpen.enabled ? 'left-3.5' : 'left-0.5'}`} />
                      </span>
                      Auto-open windows
                    </button>
                  </div>
                  <div className="border-t border-line pt-1">
                    <MenuItem onClick={() => { close(); void logout().finally(() => nav('/login')) }}><IconLogout />Sign out</MenuItem>
                  </div>
                </>
              )}
            </RailPopover>
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          {error && (
            <div className="flex shrink-0 items-center gap-2.5 border-b border-danger/25 bg-danger-soft px-5 py-2 text-[12.5px] text-danger">
              <span className="size-2 rounded-full bg-danger" />The server is not answering. Showing the last known state and trying again.
            </div>
          )}
          {autoOpen.blocked.length > 0 && (
            <div className="flex shrink-0 items-center gap-3 border-b border-warn/25 bg-warn-soft px-5 py-2.5 text-[13px] text-fg">
              <IconServer className="size-4 shrink-0 text-warn" />
              <span className="min-w-0 flex-1">
                <b className="font-semibold">{blockedNames.join(', ') || 'A computer'}</b> {autoOpen.blocked.length === 1 ? 'is' : 'are'} online, but the browser blocked {autoOpen.blocked.length === 1 ? 'its window' : 'their windows'}.
                {' '}<span className="text-fg-2">Allow pop-ups for this site (icon at the right of the address bar) so windows open by themselves.{autoOpen.blocked.length > 1 && ' Until then, each click opens one window.'}</span>
              </span>
              <button className="btn-primary btn-sm shrink-0" onClick={autoOpen.openBlocked}>
                {autoOpen.blocked.length > 1 ? `Open next (${autoOpen.blocked.length} left)` : 'Open now'}
              </button>
            </div>
          )}
          <main className="min-h-0 flex-1">{children}</main>
        </div>
      </div>

      {palette && <CommandPalette onClose={() => setPalette(false)} setDialog={setDialog} setTheme={setTheme} />}
      {dialog === 'session' && <NewSessionDialog onClose={() => setDialog(null)} onCreated={(s) => { reload(); nav(`/?s=${s.id}`) }} />}
      {dialog === 'computer' && <AddComputerDialog onClose={() => setDialog(null)} />}
      {dialog && typeof dialog === 'object' && dialog.kind === 'computer' && <AddComputerDialog onClose={() => setDialog(null)} initialLabel={dialog.label} />}
    </div>
  )
}

/** A menu that opens to the right of a button in the rail. */
function RailPopover({ trigger, children, width }: {
  trigger: (open: boolean, toggle: () => void) => React.ReactNode; children: (close: () => void) => React.ReactNode; width: string
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const on = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false)
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    window.addEventListener('mousedown', on)
    window.addEventListener('keydown', key)
    return () => { window.removeEventListener('mousedown', on); window.removeEventListener('keydown', key) }
  }, [open])
  return (
    <div className="relative" ref={ref}>
      {trigger(open, () => setOpen((o) => !o))}
      {open && (
        <div className={`animate-enter absolute bottom-0 left-full z-40 ml-3 ${width} rounded-xl border border-line bg-surface p-1 shadow-pop`}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  )
}

type Activity = { at: string; action: string; user: string; detail: string; session_id: number; session: string }

function Notifications({ waiting, onOpen }: { waiting: { id: number; name: string }[]; onOpen: (sessionId: number) => void }) {
  const [items, setItems] = useState<Activity[] | null>(null)
  useEffect(() => {
    let on = true
    api<Activity[]>('/activity?limit=30').then((r) => on && setItems(r)).catch(() => on && setItems([]))
    return () => { on = false }
  }, [])
  return (
    <div>
      <div className="px-3 pt-2.5 pb-2 text-[13px] font-semibold text-fg">Notifications</div>
      {waiting.length > 0 && (
        <div className="mx-1 mb-1 space-y-1">
          {waiting.map((w) => (
            <button key={w.id} onClick={() => onOpen(w.id)} className="flex w-full items-center gap-2.5 rounded-lg bg-ok-soft px-3 py-2 text-left text-[12.5px] text-fg">
              <span className="size-2 shrink-0 rounded-full bg-ok" />
              <span className="min-w-0 flex-1 truncate"><b className="font-semibold">{w.name}</b> is connected and waiting for you</span>
              <IconArrowRight className="size-3.5 shrink-0 text-muted" />
            </button>
          ))}
        </div>
      )}
      <div className="max-h-[52vh] overflow-auto">
        {items === null ? (
          <div className="space-y-2.5 p-3">{[0, 1, 2, 3].map((i) => <div key={i} className="skeleton h-8" />)}</div>
        ) : items.length === 0 ? (
          <p className="px-3 pt-1 pb-4 text-[12.5px] text-muted">Nothing has happened yet.</p>
        ) : (
          <ol className="space-y-0.5 pb-1">
            {items.map((a, i) => (
              <li key={i}>
                <button onClick={() => onOpen(a.session_id)} className="flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-surface-2">
                  {a.user ? <Avatar name={a.user} size={24} /> : <span className="grid size-6 shrink-0 place-items-center rounded-full bg-surface-2"><span className="size-1.5 rounded-full bg-muted" /></span>}
                  <span className="min-w-0 flex-1 text-[12.5px] leading-snug">
                    <span className="block text-fg-2">
                      {a.user && <b className="font-medium text-fg">{a.user} </b>}
                      {ACTION_LABELS[a.action] ?? a.action}
                      <span className="text-muted"> · {a.session}</span>
                    </span>
                    <span className="block text-[11px] text-muted">{ago(a.at)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  )
}

function ThemeSwitch({ value, onChange }: { value: ThemePref; onChange: (t: ThemePref) => void }) {
  const opts: [ThemePref, typeof IconSun, string][] = [['light', IconSun, 'Light'], ['dark', IconMoon, 'Dark'], ['system', IconLaptop, 'System']]
  return (
    <div className="grid grid-cols-3 gap-0.5 rounded-lg bg-surface-2 p-0.5">
      {opts.map(([v, Icon, label]) => (
        <button key={v} title={label} onClick={() => onChange(v)}
          className={`flex h-7 items-center justify-center gap-1.5 rounded-md text-[11px] font-medium transition ${value === v ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}>
          <Icon className="size-3.5" />{label}
        </button>
      ))}
    </div>
  )
}

// ------------------------------------------------------------------ command palette --

type Cmd = { id: string; group: string; label: string; hint?: string; icon: React.ReactNode; run: () => void; keywords?: string }

function CommandPalette({ onClose, setDialog, setTheme }: { onClose: () => void; setDialog: (d: Dialog) => void; setTheme: (t: ThemePref) => void }) {
  const nav = useNavigate()
  const user = getUser()
  const { sessions, openWindows } = useStore()
  const [q, setQ] = useState('')
  const [idx, setIdx] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  const cmds: Cmd[] = useMemo(() => {
    const go = (to: string) => () => { nav(to); onClose() }
    const list: Cmd[] = []
    for (const s of sessions.filter((x) => !x.ended_at)) {
      const st = statusOf(s)
      list.push({
        id: `s${s.id}`, group: s.mode === 'unattended' ? 'Always-connected computers' : 'Support sessions',
        label: s.name, hint: isLive(s) ? 'Join' : st.label,
        icon: <span className="relative"><OsIcon os={s.guest_info.os} className="size-4 text-muted" /></span>,
        keywords: `${s.code ?? ''} ${computerName(s)} ${s.guest_ip} ${s.guest_info.user ?? ''}`,
        run: () => { if (isLive(s)) openSessionWindow(s.id, { isOpen: openWindows.has(s.id) }); nav(`/?s=${s.id}`); onClose() },
      })
    }
    list.push(
      { id: 'new', group: 'Actions', label: 'New support session', icon: <IconPlus className="size-4" />, run: () => { onClose(); setDialog('session') } },
      { id: 'add', group: 'Actions', label: 'Add an always-connected computer', icon: <IconServer className="size-4" />, run: () => { onClose(); setDialog('computer') } },
      { id: 'light', group: 'Actions', label: 'Switch to light theme', icon: <IconSun className="size-4" />, run: () => { setTheme('light'); onClose() } },
      { id: 'dark', group: 'Actions', label: 'Switch to dark theme', icon: <IconMoon className="size-4" />, run: () => { setTheme('dark'); onClose() } },
      { id: 'g-s', group: 'Go to', label: 'Support', icon: <IconLifebuoy className="size-4" />, run: go('/') },
      { id: 'g-h', group: 'Go to', label: 'Session history', icon: <IconHistory className="size-4" />, run: go('/history') },
    )
    if (user?.role === 'admin') list.push({ id: 'g-t', group: 'Go to', label: 'Team', icon: <IconUsers className="size-4" />, run: go('/team') })
    if (user?.role === 'admin') list.push({ id: 'g-sec', group: 'Go to', label: 'Security', icon: <IconShield className="size-4" />, run: go('/security') })
    return list
  }, [sessions, openWindows, nav, onClose, setDialog, setTheme, user?.role])

  const filtered = useMemo(() => {
    const t = q.trim().toLowerCase()
    if (!t) return cmds
    return cmds.filter((c) => `${c.label} ${c.keywords ?? ''} ${c.group}`.toLowerCase().includes(t))
  }, [cmds, q])

  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${idx}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [idx])

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setIdx((i) => Math.min(filtered.length - 1, i + 1)) }
    if (e.key === 'ArrowUp') { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)) }
    if (e.key === 'Enter') { e.preventDefault(); filtered[idx]?.run() }
    if (e.key === 'Escape') onClose()
  }

  let lastGroup = ''
  return (
    <div className="animate-fade fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px]" onMouseDown={onClose}>
      <div className="animate-enter mx-auto mt-[12vh] w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-surface shadow-pop" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 border-b border-line px-4">
          <IconSearch className="size-[18px] text-muted" />
          <input autoFocus value={q} onChange={(e) => { setQ(e.target.value); setIdx(0) }} onKeyDown={onKey}
            placeholder="Type a name, code, computer or command…" className="h-13 flex-1 bg-transparent text-[14px] text-fg outline-none placeholder:text-muted" />
          <span className="kbd">Esc</span>
        </div>
        <div ref={listRef} className="max-h-[50vh] overflow-auto p-1.5">
          {filtered.length === 0 && <div className="px-3 py-10 text-center text-[13px] text-muted">No results for “{q}”</div>}
          {filtered.map((c, i) => {
            const header = c.group !== lastGroup ? c.group : null
            lastGroup = c.group
            return (
              <div key={c.id}>
                {header && <div className="eyebrow px-2.5 pt-2.5 pb-1.5">{header}</div>}
                <button data-idx={i} onMouseMove={() => setIdx(i)} onClick={c.run}
                  className={`flex h-10 w-full items-center gap-3 rounded-lg px-2.5 text-left text-[13px] ${i === idx ? 'bg-surface-2 text-fg' : 'text-fg-2'}`}>
                  <span className="text-muted">{c.icon}</span>
                  <span className="flex-1 truncate">{c.label}</span>
                  {c.hint && <span className="text-[11px] text-muted">{c.hint}</span>}
                  {i === idx && <IconArrowRight className="size-3.5 text-muted" />}
                </button>
              </div>
            )
          })}
        </div>
        <div className="flex items-center gap-4 border-t border-line bg-surface-2/50 px-4 py-2 text-[11px] text-muted">
          <span className="flex items-center gap-1"><span className="kbd">↑</span><span className="kbd">↓</span> navigate</span>
          <span className="flex items-center gap-1"><span className="kbd">Enter</span> open</span>
        </div>
      </div>
    </div>
  )
}
