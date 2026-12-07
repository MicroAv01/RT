import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  IconCamera, IconChat, IconEyeOff, IconCheck, IconChevronDown, IconClipboard, IconFolder, IconFullscreen, IconInfo, IconKeyboard, IconMonitor,
  IconPower, IconShield, IconTerminal, IconX,
} from '../components/Icons'
import { type Bus, type ChatLine, ChatPanel, FilesPanel, InfoPanel, TerminalPanel } from '../components/SessionPanels'
import { Dropdown, MenuItem, OsIcon } from '../components/ui'
import { type ChatMessage, type GuestInfo, type SupportSession, api, getUser, post } from '../lib/api'
import { bytes } from '../lib/format'
import { type AgentMessage, type ConnState, FrameDecoder, SessionSocket } from '../lib/session'
import { type WindowMessage, channel, notifyChanged } from '../lib/windows'

type Monitor = { index: number; width: number; height: number; primary: boolean }
type Panel = 'chat' | 'files' | 'terminal' | 'info' | null

/** A chat line from the server (history or live) as the chat panel shows it. */
function chatLine(m: ChatMessage, myId?: number): ChatLine {
  const from = m.from === 'guest' ? 'guest' : m.user_id != null && m.user_id === myId ? 'me' : 'technician'
  return { id: m.id, from, name: from === 'guest' ? 'Team member' : m.name, text: m.text, at: m.at ? Date.parse(m.at) : Date.now() }
}

const QUALITY = {
  best: { label: 'Best quality', quality: 80, scale: 1, fps: 15 },
  balanced: { label: 'Balanced', quality: 60, scale: 1, fps: 12 },
  fast: { label: 'Faster', quality: 45, scale: 0.75, fps: 15 },
  low: { label: 'Low bandwidth', quality: 35, scale: 0.5, fps: 6 },
} as const
type QualityKey = keyof typeof QUALITY

const SPECIAL_KEYS = [
  ['ctrl_alt_del', 'Ctrl + Alt + Del', 'Task Manager'],
  ['win', 'Windows key', ''],
  ['alt_tab', 'Alt + Tab', ''],
  ['run', 'Win + R', 'Run'],
  ['desktop', 'Win + D', 'Desktop'],
  ['lock', 'Win + L', 'Lock'],
] as const

const PANELS = [
  ['chat', IconChat, 'Chat'],
  ['files', IconFolder, 'Files'],
  ['terminal', IconTerminal, 'Terminal'],
  ['info', IconInfo, 'Computer'],
] as const

export default function SessionWindow() {
  const id = Number(useParams().id)
  const me = getUser()
  const [session, setSession] = useState<SupportSession | null>(null)
  const [conn, setConn] = useState<ConnState>('connecting')
  const [agentConnected, setAgentConnected] = useState(false)
  const [consent, setConsent] = useState(false)
  const [declined, setDeclined] = useState(false)
  const [ended, setEnded] = useState<string | null>(null)
  // Set when the session ends while this window is open: the window then closes by itself.
  const [autoClose, setAutoClose] = useState(false)
  // An added computer that drops offline after being on screen: the window closes by itself.
  const [wentOffline, setWentOffline] = useState(false)
  const [keepOpen, setKeepOpen] = useState(false)
  const wasLiveRef = useRef(false)
  const modeRef = useRef<string | null>(null)
  const [monitors, setMonitors] = useState<Monitor[]>([])
  const [monitor, setMonitor] = useState(0)
  const [canControl, setCanControl] = useState(true)
  const [viewOnly, setViewOnly] = useState(true)  // open in view-only; the operator toggles to take control
  const [fit, setFit] = useState(true)
  const [quality, setQuality] = useState<QualityKey>('balanced')
  const [frameSize, setFrameSize] = useState<{ width: number; height: number } | null>(null)
  const [info, setInfo] = useState<GuestInfo>({})
  const [stats, setStats] = useState<{ cpu_percent?: number; ram_used?: number; ram_total?: number } | null>(null)
  // The console can open this window straight on a side panel: /session/12?panel=chat
  const [panel, setPanel] = useState<Panel>(() => {
    const p = new URLSearchParams(location.search).get('panel')
    return p === 'chat' || p === 'files' || p === 'terminal' || p === 'info' ? p : null
  })
  const [chat, setChat] = useState<ChatLine[]>([])
  const [unread, setUnread] = useState(0)
  const [toast, setToast] = useState<string | null>(null)
  const [remoteClipboard, setRemoteClipboard] = useState<string | null>(null)
  const [metrics, setMetrics] = useState({ fps: 0, kbps: 0, latency: 0 })
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [revealBar, setRevealBar] = useState(false)
  const [viewSize, setViewSize] = useState<{ w: number; h: number } | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  // The person's screen is hidden behind a black cover (always-connected computers only).
  const [privacy, setPrivacy] = useState(false)

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const viewerRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const decoderRef = useRef<FrameDecoder | null>(null)
  const framesRef = useRef(0)
  const panelRef = useRef<Panel>(null)
  useEffect(() => { panelRef.current = panel }, [panel])
  const listeners = useRef(new Set<(m: AgentMessage) => void>())
  const bus: Bus = useMemo(() => ({
    subscribe: (fn) => { listeners.current.add(fn); return () => { listeners.current.delete(fn) } },
  }), [])

  const flash = useCallback((text: string) => {
    setToast(text)
    window.setTimeout(() => setToast((t) => (t === text ? null : t)), 3200)
  }, [])

  // ---- the connection -------------------------------------------------------------------
  const socket = useMemo(() => new SessionSocket(id, {
    onState: (s) => {
      setConn(s)
      if (s === 'ended') { setEnded((e) => e ?? 'This session has ended'); setAutoClose(true) }
    },
    onFrame: (buf) => {
      decoderRef.current?.push(buf, (size) => {
        framesRef.current++
        setFrameSize((prev) => (prev && prev.width === size.width && prev.height === size.height ? prev : size))
      })
    },
    onMessage: (m) => {
      switch (m.type) {
        case 'hello':
          setAgentConnected(!!m.agent_connected)
          wasLiveRef.current = !!m.agent_connected
          setConsent(!!m.consent)
          if (m.info) setInfo(m.info as GuestInfo)
          break
        case 'agent_status':
          if (m.connected) setWentOffline(false)
          else if (wasLiveRef.current && modeRef.current === 'unattended') setWentOffline(true)
          wasLiveRef.current = !!m.connected
          setAgentConnected(!!m.connected)
          setConsent(!!m.consent)
          setDeclined(!!m.declined)
          if (!m.connected) { decoderRef.current?.reset(); setPrivacy(false) }
          if (m.info) setInfo(m.info as GuestInfo)
          break
        case 'monitors':
          setMonitors(m.monitors as Monitor[])
          setMonitor(m.current as number)
          setCanControl(m.control !== false)
          break
        case 'sysinfo':
          setInfo(m.info as GuestInfo)
          break
        case 'stats':
          setStats(m.stats as typeof stats)
          break
        case 'chat': {
          const line = chatLine(m as unknown as ChatMessage, me?.id)
          setChat((c) => (line.id && c.some((l) => l.id === line.id) ? c : [...c, line]))
          if (panelRef.current !== 'chat') setUnread((u) => u + 1)
          break
        }
        case 'clipboard':
          setRemoteClipboard(m.text as string)
          break
        case 'privacy':
          setPrivacy(!!m.on)
          if (m.error) flash(m.error as string)
          break
        case 'warning':
          setWarning(m.message as string)
          break
        case 'guest_ended':
          setEnded('The team member ended the session')
          setAutoClose(true)
          notifyChanged()
          break
        case 'session_ended':
          setEnded('This session was ended')
          setAutoClose(true)
          break
        case 'error':
          if (!m.req) flash(m.message as string)
          break
      }
      listeners.current.forEach((fn) => fn(m))
    },
  }), [id, flash])

  useEffect(() => {
    socket.connect()
    return () => socket.close()
  }, [socket])

  useEffect(() => {
    if (canvasRef.current) decoderRef.current = new FrameDecoder(canvasRef.current)
  }, [])

  useEffect(() => {
    api<SupportSession>(`/sessions/${id}`).then((s) => {
      setSession(s)
      modeRef.current = s.mode
      // Installer (always-on) computers: the owner consented at install, so open in control
      // and let the technician work right away. Attended code sessions stay view-only.
      if (s.mode === 'unattended') setViewOnly(false)
      setInfo((i) => (i.hostname ? i : s.guest_info))
      if (s.ended_at) setEnded('This session has ended')
    }).catch(() => setEnded('Session not found'))
  }, [id])

  useEffect(() => {
    const name = session?.name ?? `Session ${id}`
    document.title = info.hostname && !name.includes(info.hostname) ? `${info.hostname} · ${name}` : name
  }, [session, info.hostname, id])

  // ---- chat kept by the server: earlier messages, and what counts as read ------------
  useEffect(() => {
    api<ChatMessage[]>(`/sessions/${id}/chat`).then((rows) => {
      setChat((c) => {
        const have = new Set(c.map((l) => l.id).filter(Boolean))
        return [...rows.filter((r) => !have.has(r.id)).map((r) => chatLine(r, me?.id)), ...c]
      })
    }).catch(() => {})
  }, [id, me?.id])
  const chatReadRef = useRef(0)
  useEffect(() => {
    if (panel !== 'chat') return
    const newest = chat.reduce((n, l) => (l.from === 'guest' && l.id && l.id > n ? l.id : n), 0)
    if (newest <= chatReadRef.current) return
    chatReadRef.current = newest
    post(`/sessions/${id}/chat/read`, { last_id: newest }).then(() => notifyChanged()).catch(() => {})
  }, [panel, chat, id])

  // ---- tell the console this window is open ------------------------------------------
  useEffect(() => {
    const ch = channel()
    const announce = () => ch.postMessage({ type: 'open', id } satisfies WindowMessage)
    announce()
    const t = window.setInterval(announce, 2000)
    ch.onmessage = (ev: MessageEvent<WindowMessage>) => {
      if (ev.data.type === 'ping') announce()
      if (ev.data.type === 'close' && ev.data.id === id) window.close()
      if (ev.data.type === 'panel' && ev.data.id === id) {
        setPanel(ev.data.panel)
        if (ev.data.panel === 'chat') setUnread(0)
        window.focus()
      }
    }
    const bye = () => ch.postMessage({ type: 'closed', id } satisfies WindowMessage)
    window.addEventListener('beforeunload', bye)
    return () => { bye(); window.clearInterval(t); window.removeEventListener('beforeunload', bye); ch.close() }
  }, [id])

  // ---- metrics + fullscreen state ------------------------------------------------------
  useEffect(() => {
    let lastBytes = 0
    const t = window.setInterval(() => {
      const b = socket.bytesIn
      setMetrics({ fps: framesRef.current, kbps: Math.round(((b - lastBytes) * 8) / 1000), latency: socket.latency })
      framesRef.current = 0
      lastBytes = b
    }, 1000)
    return () => window.clearInterval(t)
  }, [socket])

  useEffect(() => {
    const el = viewerRef.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setViewSize({ w: e.contentRect.width, h: e.contentRect.height }))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    const on = () => setIsFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', on)
    return () => document.removeEventListener('fullscreenchange', on)
  }, [])

  const live = conn === 'open' && agentConnected && consent && !ended
  const control = live && canControl && !viewOnly

  // ---- input ---------------------------------------------------------------------------
  const lastMove = useRef(0)
  const pendingMove = useRef<number | null>(null)
  const pressed = useRef(new Set<string>())

  const pos = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect()
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) }
  }

  const releaseKeys = useCallback(() => {
    pressed.current.forEach((code) => socket.send({ type: 'key', action: 'up', code }))
    pressed.current.clear()
  }, [socket])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (e: WheelEvent) => {
      if (!control) return
      e.preventDefault()
      socket.send({ type: 'mouse', action: 'wheel', ...pos(e), dx: e.deltaX, dy: e.deltaY })
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [control, socket])

  useEffect(() => {
    if (!control) return
    const focused = () => document.activeElement === canvasRef.current
    const down = (e: KeyboardEvent) => {
      if (!focused()) return
      e.preventDefault()
      pressed.current.add(e.code)
      socket.send({ type: 'key', action: 'down', code: e.code })
    }
    const up = (e: KeyboardEvent) => {
      if (!focused()) return
      e.preventDefault()
      pressed.current.delete(e.code)
      socket.send({ type: 'key', action: 'up', code: e.code })
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', releaseKeys)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', releaseKeys)
      releaseKeys()
    }
  }, [control, socket, releaseKeys])

  function onMouseMove(e: React.MouseEvent) {
    if (!control) return
    const p = pos(e)
    const now = performance.now()
    const send = () => { lastMove.current = performance.now(); pendingMove.current = null; socket.send({ type: 'mouse', action: 'move', ...p }) }
    if (now - lastMove.current > 25) send()
    else if (pendingMove.current === null) pendingMove.current = window.setTimeout(send, 25)
  }
  function onMouseButton(e: React.MouseEvent, action: 'down' | 'up') {
    if (!control) return
    e.preventDefault()
    canvasRef.current?.focus()
    socket.send({ type: 'mouse', action, button: e.button, ...pos(e) })
  }

  // ---- toolbar actions ---------------------------------------------------------------
  function changeQuality(k: QualityKey) {
    setQuality(k)
    const q = QUALITY[k]
    socket.send({ type: 'set_quality', quality: q.quality, scale: q.scale, fps: q.fps })
  }

  function screenshot() {
    canvasRef.current?.toBlob((b) => {
      if (!b) return
      const a = document.createElement('a')
      a.href = URL.createObjectURL(b)
      a.download = `${info.hostname || 'screen'}-${new Date().toISOString().replace(/[:.]/g, '-')}.png`
      a.click()
      flash('Screenshot saved')
    })
  }

  async function fullscreen() {
    if (document.fullscreenElement) {
      await document.exitFullscreen()
      return
    }
    await rootRef.current?.requestFullscreen()
    // Chromium keyboard lock lets Esc, Alt+Tab and the Windows key reach the remote computer.
    const kb = (navigator as Navigator & { keyboard?: { lock?: () => Promise<void> } }).keyboard
    kb?.lock?.().catch(() => undefined)
    canvasRef.current?.focus()
  }

  async function sendClipboard(typeIt: boolean) {
    try {
      const text = await navigator.clipboard.readText()
      if (!text) return flash('Your clipboard is empty')
      socket.send(typeIt ? { type: 'type_text', text } : { type: 'clipboard_set', text })
      flash(typeIt ? 'Typing your clipboard…' : 'Clipboard sent. Paste with Ctrl+V on the remote computer.')
    } catch {
      flash('The browser blocked clipboard access')
    }
  }

  async function endSession() {
    if (!session) return
    if (session.mode === 'unattended') {
      window.close()
      return
    }
    if (!confirm('End this session? The team member will be disconnected and the code stops working.')) return
    await post(`/sessions/${id}/end`)
    notifyChanged()
    window.close()
  }

  function togglePanel(p: Panel) {
    setPanel((cur) => (cur === p ? null : p))
    if (p === 'chat') setUnread(0)
  }

  // ---- close by itself when the session ends ------------------------------------------
  // A short pause shows why, then the window goes away like a closed app. Browsers only
  // let a page close windows it opened, so a session opened by typing the URL stays open.
  useEffect(() => {
    if (!autoClose) return
    const t = window.setTimeout(() => window.close(), 2000)
    return () => window.clearTimeout(t)
  }, [autoClose])

  // Offline: wait a few seconds in case it is a short network blip, then close. The
  // console opens a new window when the computer comes back online.
  useEffect(() => {
    if (!wentOffline || keepOpen) return
    const t = window.setTimeout(() => window.close(), 4000)
    return () => window.clearTimeout(t)
  }, [wentOffline, keepOpen])

  // ---- render ------------------------------------------------------------------------
  let overlay: React.ReactNode = null
  if (ended) overlay = autoClose
    ? <Overlay tone="idle" icon={<IconCheck />} title={ended} sub="Closing this window…" action={<button className="btn-secondary" onClick={() => setAutoClose(false)}>Keep window open</button>} />
    : <Overlay tone="idle" icon={<IconCheck />} title={ended} action={<button className="btn-primary" onClick={() => window.close()}>Close window</button>} />
  else if (conn === 'unauthorized') overlay = <Overlay tone="danger" icon={<IconShield />} title="Your sign-in has expired" action={<a className="btn-primary" href={`/login?next=/session/${id}`}>Sign in again</a>} />
  else if (conn !== 'open') overlay = <Overlay tone="accent" waiting title="Connecting to the server" sub="This usually takes a second." />
  else if (!agentConnected && wentOffline && !keepOpen) overlay = <Overlay tone="idle" waiting title={`${info.hostname || session?.name || 'This computer'} went offline`} sub="Closing this window. It opens again when the computer is back online." action={<button className="btn-secondary" onClick={() => setKeepOpen(true)}>Keep window open</button>} />
  else if (!agentConnected) overlay = session?.mode === 'unattended'
    ? <Overlay tone="idle" waiting title="The computer is offline" sub="It connects automatically as soon as it is back online." />
    : <Overlay tone="accent" waiting title="Waiting for the team member" sub={session?.code ? 'They need to run the connector and enter the code.' : undefined} code={session?.code ?? undefined} />
  else if (declined) overlay = <Overlay tone="danger" icon={<IconX />} title="The team member refused the connection" sub="Nothing was shared. Create a new session if they want to try again." />
  else if (!consent) overlay = <Overlay tone="warn" waiting title="Waiting for the team member to allow access" sub="They see a prompt asking to let you view and control their computer." />
  else if (!frameSize) overlay = <Overlay tone="ok" waiting title="Starting screen…" />

  const latencyTone = metrics.latency < 80 ? 'text-ok' : metrics.latency < 200 ? 'text-warn' : 'text-danger'
  const showBar = !isFullscreen || revealBar

  const toolbar = (
    <div className={`flex h-12 shrink-0 items-center gap-1.5 border-b border-line bg-surface px-2.5 ${isFullscreen ? 'absolute inset-x-0 top-0 z-30 shadow-pop transition-transform duration-200' : ''} ${isFullscreen && !showBar ? '-translate-y-full' : ''}`}
      onMouseLeave={() => isFullscreen && setRevealBar(false)}>
      {/* identity */}
      <div className="mr-1 flex min-w-0 items-center gap-2.5 pl-1">
        <div className="relative grid size-8 shrink-0 place-items-center rounded-lg bg-surface-2 text-fg-2">
          <OsIcon os={info.os} className="size-4" />
          <span className={`absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-surface ${live ? 'bg-ok' : agentConnected ? 'bg-warn' : 'bg-muted'}`} />
        </div>
        <div className="min-w-0 leading-tight">
          <div className="max-w-[220px] truncate text-[13px] font-semibold text-fg">{info.hostname || session?.name || 'Remote session'}</div>
          <div className="max-w-[220px] truncate text-[11px] text-muted">{info.hostname ? `${session?.name ?? ''}${info.user ? ` · ${info.user}` : ''}` : session?.code ? `Code ${session.code}` : 'Remote session'}</div>
        </div>
      </div>

      <Divider />

      {/* view group */}
      <div className="flex items-center gap-1">
        {monitors.length > 1 && (
          <Dropdown align="left" width="w-60" trigger={(open, toggle) => (
            <ToolButton onClick={toggle} active={open} disabled={!live} label={`Monitor ${monitor + 1}`} icon={<IconMonitor />} menu />
          )}>
            {(close) => monitors.map((m) => (
              <MenuItem key={m.index} onClick={() => { socket.send({ type: 'set_monitor', index: m.index }); close() }} hint={`${m.width}×${m.height}`}>
                {monitor === m.index ? <IconCheck /> : <span className="size-4" />}Monitor {m.index + 1}{m.primary ? ' (main)' : ''}
              </MenuItem>
            ))}
          </Dropdown>
        )}
        <Dropdown align="left" width="w-52" trigger={(open, toggle) => (
          <ToolButton onClick={toggle} active={open} disabled={!live} label={QUALITY[quality].label} menu />
        )}>
          {(close) => Object.entries(QUALITY).map(([k, q]) => (
            <MenuItem key={k} onClick={() => { changeQuality(k as QualityKey); close() }} hint={`${q.fps} fps`}>
              {quality === k ? <IconCheck /> : <span className="size-4" />}{q.label}
            </MenuItem>
          ))}
        </Dropdown>
        <ToolButton onClick={() => setFit((f) => !f)} disabled={!live} label={fit ? 'Fit' : '100%'} title={fit ? 'Show at actual size' : 'Fit to window'} />
      </div>

      <Divider />

      {/* control group */}
      <div className="flex items-center gap-1">
        <Dropdown align="left" width="w-64" trigger={(open, toggle) => (
          <ToolButton onClick={toggle} active={open} disabled={!control} icon={<IconKeyboard />} title="Send keys your browser would keep" menu />
        )}>
          {(close) => SPECIAL_KEYS.map(([k, label, hint]) => (
            <MenuItem key={k} onClick={() => { socket.send({ type: 'special_key', name: k }); close(); canvasRef.current?.focus() }} hint={hint}>
              <span className="font-mono text-[12px]">{label}</span>
            </MenuItem>
          ))}
        </Dropdown>
        <Dropdown align="left" width="w-80" trigger={(open, toggle) => (
          <ToolButton onClick={() => { setRemoteClipboard(null); toggle() }} active={open} disabled={!live} icon={<IconClipboard />} title="Clipboard" menu />
        )}>
          {(close) => remoteClipboard !== null ? (
            <div className="space-y-2 p-2">
              <div className="eyebrow">Remote clipboard</div>
              <textarea readOnly className="h-28 w-full rounded-lg border border-line bg-surface-2 p-2 font-mono text-xs text-fg" value={remoteClipboard} />
              <button className="btn-primary btn-sm w-full" onClick={() => { navigator.clipboard.writeText(remoteClipboard); flash('Copied to your clipboard'); close() }}>Copy to my clipboard</button>
            </div>
          ) : (
            <>
              <MenuItem disabled={!control} onClick={() => { close(); sendClipboard(false) }}>Send my clipboard</MenuItem>
              <MenuItem disabled={!control} onClick={() => { close(); sendClipboard(true) }}>Type my clipboard as keystrokes</MenuItem>
              <MenuItem onClick={() => socket.send({ type: 'clipboard_get' })}>Get the remote clipboard</MenuItem>
            </>
          )}
        </Dropdown>
        <ToolButton onClick={() => socket.send({ type: 'privacy', on: !privacy })} disabled={!live} active={privacy} icon={<IconEyeOff />}
          label={privacy ? 'Screen hidden' : undefined}
          title={privacy ? 'Show the screen to the person at the computer again'
            : session?.mode === 'unattended' ? 'Hide the screen from the person at the computer (Windows). They see a notice and can still end the session.'
            : 'Hide the screen from the person at the computer (Windows). They are asked first, and can still end the session.'} />
        <ToolButton onClick={screenshot} disabled={!frameSize || !!ended} icon={<IconCamera />} title="Save a screenshot" />
        <ToolButton onClick={fullscreen} disabled={!live} icon={<IconFullscreen />} title={isFullscreen ? 'Exit full screen' : 'Full screen'} active={isFullscreen} />
      </div>

      <Divider />

      <button onClick={() => canControl && setViewOnly((v) => !v)} disabled={!live || !canControl}
        className="flex h-8 items-center gap-2 rounded-lg px-2 text-[12px] font-medium text-fg-2 hover:bg-surface-2 disabled:opacity-40" title="Watch without sending mouse or keyboard input">
        <span className={`relative h-4 w-7 rounded-full transition ${viewOnly || !canControl ? 'bg-accent' : 'bg-surface-3'}`}>
          <span className={`absolute top-0.5 size-3 rounded-full bg-white shadow transition-all ${viewOnly || !canControl ? 'left-3.5' : 'left-0.5'}`} />
        </span>
        View only
      </button>

      {/* right side */}
      <div className="ml-auto flex items-center gap-1.5">
        {conn === 'open' && (
          <span className={`hidden items-center gap-1.5 rounded-md bg-surface-2 px-2 py-1 font-mono text-[11px] xl:flex ${latencyTone}`} title="Round trip to the server">
            <span className="size-1.5 rounded-full bg-current" />{metrics.latency} ms
          </span>
        )}
        <div className="flex rounded-lg bg-surface-2 p-0.5">
          {PANELS.map(([p, Icon, label]) => (
            <button key={p} onClick={() => togglePanel(p)} title={label}
              className={`relative flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium transition ${panel === p ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}>
              <Icon className="size-3.5" /><span className="hidden 2xl:inline">{label}</span>
              {p === 'chat' && unread > 0 && <span className="absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full bg-danger px-1 text-[10px] font-semibold text-white">{unread}</span>}
            </button>
          ))}
        </div>
        <button className="btn btn-sm bg-danger text-white hover:brightness-110" onClick={endSession}
          title={session?.mode === 'unattended' ? 'Close this window' : 'End the session for everyone'}>
          <IconPower />{session?.mode === 'unattended' ? 'Disconnect' : 'End'}
        </button>
      </div>
    </div>
  )

  return (
    <div ref={rootRef} className="dark relative flex h-full flex-col bg-bg text-fg select-none">
      {toolbar}
      {isFullscreen && !revealBar && <div className="absolute inset-x-0 top-0 z-20 h-2" onMouseEnter={() => setRevealBar(true)} />}
      {warning && !ended && (
        <div className="flex shrink-0 items-start gap-3 border-b border-warn/25 bg-warn-soft px-4 py-2.5 text-[12.5px] text-fg">
          <IconShield className="mt-0.5 size-4 shrink-0 text-warn" />
          <span className="flex-1">{warning}</span>
          <button className="btn-ghost btn-icon h-6 w-6" onClick={() => setWarning(null)} aria-label="Dismiss"><IconX /></button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <div ref={viewerRef} className={`relative min-w-0 flex-1 bg-black ${fit ? 'flex items-center justify-center overflow-hidden' : 'overflow-auto'}`}>
          <canvas
            ref={canvasRef}
            tabIndex={0}
            className={`outline-none ${frameSize && !ended ? '' : 'invisible'} ${control ? 'cursor-default' : 'cursor-not-allowed'}`}
            style={fit && frameSize && viewSize ? (() => {
              const k = Math.min(viewSize.w / frameSize.width, viewSize.h / frameSize.height)
              return { width: Math.floor(frameSize.width * k), height: Math.floor(frameSize.height * k) }
            })() : undefined}
            onMouseMove={onMouseMove}
            onMouseDown={(e) => onMouseButton(e, 'down')}
            onMouseUp={(e) => onMouseButton(e, 'up')}
            onContextMenu={(e) => e.preventDefault()}
          />
          {overlay}
          {toast && (
            <div className="animate-enter absolute bottom-5 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-line bg-surface px-4 py-2.5 text-[13px] text-fg shadow-pop">
              <span className="size-1.5 rounded-full bg-accent" />{toast}
            </div>
          )}
        </div>

        {panel && (
          <div className="animate-fade flex w-[380px] shrink-0 flex-col border-l border-line bg-surface">
            <div className="flex h-11 items-center justify-between border-b border-line pr-2 pl-4">
              <span className="text-[13px] font-semibold">{{ chat: 'Chat with team member', files: 'Files', terminal: 'Terminal', info: 'Computer' }[panel]}</span>
              <button className="btn-ghost btn-icon h-7 w-7" onClick={() => setPanel(null)}><IconX /></button>
            </div>
            <div className="min-h-0 flex-1">
              {panel === 'chat' && (
                <ChatPanel lines={chat} disabled={!live}
                  onSend={(text) => { socket.send({ type: 'chat', text }); setChat((c) => [...c, { from: 'me', name: me?.name ?? 'Me', text, at: Date.now() }]) }} />
              )}
              {panel === 'files' && <FilesPanel socket={socket} bus={bus} enabled={live} />}
              {panel === 'terminal' && <TerminalPanel socket={socket} bus={bus} enabled={live} os={info.os} />}
              {panel === 'info' && <InfoPanel info={info} stats={stats} ip={session?.guest_ip ?? ''} />}
            </div>
          </div>
        )}
      </div>

      {!isFullscreen && (
        <div className="flex h-7 shrink-0 items-center gap-4 border-t border-line bg-surface px-3 font-mono text-[10.5px] text-muted">
          <span className={`flex items-center gap-1.5 font-sans font-medium ${live ? (control ? 'text-ok' : 'text-accent') : ''}`}>
            {live ? (control ? 'Controlling' : 'Viewing') : conn === 'open' ? 'Not connected' : conn === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
          {frameSize && <span>{frameSize.width}×{frameSize.height}</span>}
          {live && <span>{metrics.fps} fps</span>}
          {live && <span>{metrics.kbps > 1000 ? `${(metrics.kbps / 1000).toFixed(1)} Mbps` : `${metrics.kbps} kbps`}</span>}
          {stats && <span>CPU {Math.round(stats.cpu_percent ?? 0)}% · RAM {bytes(stats.ram_used)} / {bytes(stats.ram_total)}</span>}
          {control && <span className="ml-auto font-sans">Click the screen to type · use <IconKeyboard className="inline size-3" /> for shortcuts your browser keeps</span>}
        </div>
      )}
    </div>
  )
}

function Divider() {
  return <div className="mx-1 h-5 w-px bg-line" />
}

function ToolButton({ onClick, disabled, icon, label, title, active, menu }: { onClick: () => void; disabled?: boolean; icon?: React.ReactNode; label?: string; title?: string; active?: boolean; menu?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled} title={title ?? label}
      className={`flex h-8 items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-medium transition disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-4 ${active ? 'bg-surface-3 text-fg' : 'text-fg-2 hover:bg-surface-2 hover:text-fg'}`}>
      {icon}{label}{menu && <IconChevronDown className="!size-3.5 text-muted" />}
    </button>
  )
}

const OVERLAY_TONE = {
  accent: 'text-accent bg-accent-soft',
  ok: 'text-ok bg-ok-soft',
  warn: 'text-warn bg-warn-soft',
  danger: 'text-danger bg-danger-soft',
  idle: 'text-muted bg-surface-2',
}

function Overlay({ title, sub, action, icon, waiting, tone, code }: {
  title: string; sub?: string; action?: React.ReactNode; icon?: React.ReactNode; waiting?: boolean; tone: keyof typeof OVERLAY_TONE; code?: string
}) {
  return (
    <div className="absolute inset-0 grid place-items-center bg-bg">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_40%,rgb(124_124_255/0.08),transparent_55%)]" />
      <div className="animate-enter relative flex max-w-md flex-col items-center px-6 text-center">
        <div className="relative mb-6 grid size-16 place-items-center">
          {waiting && (
            <>
              <span className={`animate-ping-soft absolute inset-0 rounded-full ${OVERLAY_TONE[tone]}`} />
              <span className={`animate-ping-soft absolute inset-0 rounded-full ${OVERLAY_TONE[tone]} [animation-delay:0.6s]`} />
            </>
          )}
          <span className={`relative grid size-16 place-items-center rounded-full [&_svg]:size-6 ${OVERLAY_TONE[tone]}`}>
            {icon ?? <IconMonitor />}
          </span>
        </div>
        <div className="text-[18px] font-semibold tracking-tight text-fg">{title}</div>
        {sub && <div className="mt-1.5 text-[13.5px] leading-relaxed text-muted">{sub}</div>}
        {code && (
          <div className="mt-5 flex gap-1">
            {code.split('').map((c, i) => <span key={i} className="grid h-11 w-9 place-items-center rounded-lg border border-line bg-surface font-mono text-[20px] font-semibold text-fg">{c}</span>)}
          </div>
        )}
        {action && <div className="mt-6">{action}</div>}
      </div>
    </div>
  )
}
