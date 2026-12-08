import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { type SupportSession, apiImage } from '../lib/api'
import { useStore } from '../lib/store'
import { lastSeenText, uptime } from '../lib/format'
import { IconGrid, IconList, IconMonitor } from '../components/Icons'

/** Does this computer have a live screen right now (so the wall shows its picture)? */
function connectedNow(s: SupportSession): boolean {
  return s.mode === 'unattended' ? s.device_online : s.guest_connected && s.consent
}

type WallKey = 'in_session' | 'connected' | 'waiting' | 'offline'
function wallStatus(s: SupportSession): { key: WallKey; label: string } {
  if (connectedNow(s)) return s.operators > 0 ? { key: 'in_session', label: 'In session' } : { key: 'connected', label: 'Live' }
  if (s.mode === 'attended' && s.guest_connected && !s.consent) return { key: 'waiting', label: 'Waiting' }
  if (!connectedNow(s) && (s.device || s.guest_connected)) return { key: 'offline', label: 'Offline' }
  return { key: 'waiting', label: 'Waiting' }
}

const DOT: Record<WallKey, string> = {
  in_session: 'bg-accent',
  connected: 'bg-ok',
  waiting: 'bg-warn',
  offline: 'bg-muted/50',
}

/** The latest small picture of one computer, refreshed every few seconds. Read-only: it polls
 *  the preview the connector already sends, so it opens no session and the person is not notified. */
function useWallThumb(sessionId: number, on: boolean) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!on) { setUrl(null); return }
    let alive = true
    const load = async () => {
      if (document.hidden) return
      const next = await apiImage(`/sessions/${sessionId}/thumb`).catch(() => null)
      if (!alive) { if (next) URL.revokeObjectURL(next); return }
      if (next) setUrl(next)
    }
    load()
    const t = window.setInterval(load, 3000)
    return () => { alive = false; window.clearInterval(t) }
  }, [sessionId, on])
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  return url
}

function WallCard({ s, compact }: { s: SupportSession; compact: boolean }) {
  const nav = useNavigate()
  const status = wallStatus(s)
  const off = status.key === 'offline'
  const host = s.guest_info.hostname || s.device?.hostname || ''
  const meta = off
    ? s.device?.last_seen ? `Seen ${lastSeenText(s.device.last_seen)}` : 'Offline'
    : s.connected_since ? `Up ${uptime(s.connected_since)}` : status.label
  const thumb = useWallThumb(s.id, connectedNow(s))
  const open = () => nav(`/?s=${s.id}`)

  if (compact) {
    return (
      <button onClick={open} className={`flex w-full items-center gap-3 rounded-lg border border-line bg-surface px-3 py-2 text-left transition-colors hover:border-accent/40 ${off ? 'opacity-55' : ''}`}>
        <span className="relative grid h-11 w-[72px] shrink-0 place-items-center overflow-hidden rounded bg-gradient-to-br from-[#182746] to-[#0d1730]">
          {thumb ? <img src={thumb} alt="" className="size-full object-cover" /> : <IconMonitor className="size-4 text-muted/70" strokeWidth={1.75} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-semibold text-fg">{s.name}</span>
          <span className="block truncate text-[11px] text-muted">{host}</span>
        </span>
        <span className="flex items-center gap-1.5 text-[11px] text-muted"><span className={`size-1.5 rounded-full ${DOT[status.key]}`} />{status.label}</span>
        <span className="ml-3 shrink-0 text-[11px] text-muted tabular-nums">{meta}</span>
      </button>
    )
  }

  return (
    <button onClick={open} className={`group overflow-hidden rounded-xl border border-line bg-surface text-left transition-colors hover:border-accent/50 ${off ? 'opacity-60' : ''}`}>
      <div className={`relative aspect-[16/10] overflow-hidden bg-gradient-to-br from-[#182746] to-[#0d1730] ${off ? 'grayscale' : ''}`}>
        {thumb
          ? <img src={thumb} alt="" className="absolute inset-0 size-full object-cover" />
          : <div className="absolute inset-0 grid place-items-center"><IconMonitor className="size-8 text-white/15" strokeWidth={1.5} /></div>}
        <span className="absolute top-2 left-2 inline-flex items-center gap-1.5 rounded-full bg-black/55 py-[3px] pr-2.5 pl-2 font-mono text-[9.5px] font-semibold tracking-wider text-white uppercase backdrop-blur">
          <span className={`size-1.5 rounded-full ${status.key === 'in_session' ? 'bg-accent' : status.key === 'connected' ? 'bg-[#22c55e]' : status.key === 'waiting' ? 'bg-warn' : 'bg-white/40'}`} />{status.label}
        </span>
      </div>
      <div className="flex items-center justify-between gap-2 px-3 py-2.5">
        <span className="min-w-0">
          <span className="block truncate text-[13px] font-semibold text-fg">{s.name}</span>
          <span className="block truncate text-[11px] text-muted">{host}</span>
        </span>
        <span className="shrink-0 text-[11px] text-muted tabular-nums">{meta}</span>
      </div>
    </button>
  )
}

export default function GroupWatch() {
  const { sessions } = useStore()
  const [filter, setFilter] = useState<'all' | 'connected' | 'in_session' | 'waiting' | 'offline'>('all')
  const [compact, setCompact] = useState(false)

  const rows = useMemo(() => sessions.filter((s) => !s.ended_at), [sessions])
  const counts = useMemo(() => {
    const c = { all: rows.length, connected: 0, in_session: 0, waiting: 0, offline: 0 }
    for (const s of rows) {
      const k = wallStatus(s).key
      if (k === 'in_session') c.in_session++
      else if (k === 'connected') c.connected++
      else if (k === 'waiting') c.waiting++
      else if (k === 'offline') c.offline++
    }
    return c
  }, [rows])
  const liveNow = counts.connected + counts.in_session

  // Live first, waiting next, offline last — so the team sees who's inactive at the bottom.
  const rank = (s: SupportSession) => { const k = wallStatus(s).key; return k === 'offline' ? 2 : k === 'waiting' ? 1 : 0 }
  const shown = useMemo(() => rows.filter((s) => {
    if (filter === 'all') return true
    return wallStatus(s).key === filter
  }).sort((a, b) => rank(a) - rank(b)), [rows, filter])
  const offlineShown = shown.filter((s) => wallStatus(s).key === 'offline')
  const activeShown = shown.filter((s) => wallStatus(s).key !== 'offline')

  const gridOf = (list: SupportSession[]) => compact
    ? <div className="space-y-2">{list.map((s) => <WallCard key={s.id} s={s} compact />)}</div>
    : <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">{list.map((s) => <WallCard key={s.id} s={s} compact={false} />)}</div>
  const sectionHead = (label: string, n: number, dot: string) => (
    <div className="mb-3 flex items-center gap-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
      <span className={`size-1.5 rounded-full ${dot}`} />{label}<span className="tabular-nums opacity-70">{n}</span>
      <span className="ml-1 h-px flex-1 bg-line" />
    </div>
  )

  const tabs = [
    { key: 'all' as const, label: 'All', count: counts.all },
    { key: 'connected' as const, label: 'Connected', count: counts.connected },
    { key: 'in_session' as const, label: 'In session', count: counts.in_session },
    { key: 'waiting' as const, label: 'Waiting', count: counts.waiting },
    { key: 'offline' as const, label: 'Offline', count: counts.offline },
  ]

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex flex-wrap items-center gap-3 px-6 pt-5 pb-4">
        <div>
          <h1 className="text-[18px] font-semibold tracking-tight text-fg">Group watch</h1>
          <p className="text-[12px] text-muted">Every connected computer, live — read-only, no one is interrupted.</p>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-ok/30 bg-ok-soft px-2.5 py-1 text-[11.5px] font-medium text-ok">
          <span className="size-1.5 rounded-full bg-ok" />{liveNow} live now
        </span>
        <div className="ml-auto flex items-center gap-2">
          <div className="flex items-center rounded-lg border border-line p-0.5">
            {tabs.map((t) => (
              <button key={t.key} onClick={() => setFilter(t.key)}
                className={`h-7 rounded-md px-2.5 text-[12px] font-medium transition-colors ${filter === t.key ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'}`}>
                {t.label} <span className="tabular-nums opacity-70">{t.count}</span>
              </button>
            ))}
          </div>
          <div className="flex items-center rounded-lg border border-line p-0.5">
            <button onClick={() => setCompact(false)} title="Grid" className={`grid size-7 place-items-center rounded-md ${!compact ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'}`}><IconGrid className="size-4" /></button>
            <button onClick={() => setCompact(true)} title="List" className={`grid size-7 place-items-center rounded-md ${compact ? 'bg-surface-3 text-fg' : 'text-muted hover:text-fg'}`}><IconList className="size-4" /></button>
          </div>
        </div>
      </header>

      <div className="flex-1 overflow-auto px-6 pb-6">
        {shown.length === 0 ? (
          <div className="grid h-full place-items-center text-[13px] text-muted">
            <div className="flex flex-col items-center gap-2"><IconMonitor className="size-7 text-muted/50" /><span>No computers here right now.</span></div>
          </div>
        ) : filter === 'all' ? (
          <>
            {activeShown.length > 0 && <section>{sectionHead('Online', activeShown.length, 'bg-ok')}{gridOf(activeShown)}</section>}
            {offlineShown.length > 0 && <section className={activeShown.length ? 'mt-7' : ''}>{sectionHead('Offline', offlineShown.length, 'bg-muted/50')}{gridOf(offlineShown)}</section>}
          </>
        ) : (
          gridOf(shown)
        )}
      </div>
    </div>
  )
}
