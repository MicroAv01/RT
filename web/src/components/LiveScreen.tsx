import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FrameDecoder, SessionSocket } from '../lib/session'
import { post, upload } from '../lib/api'
import { IconCamera, IconKeyboard, IconMonitor, IconUpload } from './Icons'

type Monitor = { index: number; width: number; height: number; primary?: boolean }

/** Live resource usage the connector streams while connected. */
export type GuestStats = { cpu_percent?: number; ram_used?: number; ram_total?: number }

/** Live-screen state and actions, lifted so the detail pane can place controls around it. */
export type LiveController = {
  hasFrame: boolean
  canControl: boolean
  viewOnly: boolean
  privacy: boolean
  privacyError: string | null
  monitors: Monitor[]
  monitorIndex: number
  resolution: string
  recording: boolean
  recSeconds: number
  fit: boolean
  zoom: number
  setFit: (v: boolean) => void
  cycleZoom: () => void
  setViewOnly: (v: boolean) => void
  toggleBlank: () => void
  setMonitor: (i: number) => void
  sendSpecial: (name: string) => void
  screenshot: () => void
  toggleRecording: () => void
}

/**
 * The computer's screen, live, inside the console. It owns the technician connection
 * (the person at the computer sees the banner) and handles mouse and keyboard once
 * clicked. It renders the screen plus the LIVE / REC / View only badges; the control bar
 * and the displays strip are rendered by the parent through onController.
 */
export default function LiveScreen({ sessionId, onState, onController, onStats, startInControl }: {
  sessionId: number; onState?: (s: 'starting' | 'live' | 'lost') => void; onController?: (c: LiveController) => void
  onStats?: (s: GuestStats) => void; startInControl?: boolean
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const decoderRef = useRef<FrameDecoder | null>(null)
  const [hasFrame, setHasFrame] = useState(false)
  const [canControl, setCanControl] = useState(true)
  const [focused, setFocused] = useState(false)
  const [monitors, setMonitors] = useState<Monitor[]>([])
  const [monitorIndex, setMonitorIndex] = useState(0)
  const [privacy, setPrivacy] = useState(false)
  const [privacyError, setPrivacyError] = useState<string | null>(null)
  const [viewOnly, setViewOnly] = useState(!startInControl)  // default to control; toggle to view-only
  const [recording, setRecording] = useState(false)
  const [recSeconds, setRecSeconds] = useState(0)
  const [fit, setFit] = useState(true)
  const [zoom, setZoom] = useState(100)
  const cycleZoom = () => {
    if (fit) { setFit(false); setZoom(100) }
    else if (zoom >= 200) setFit(true)
    else setZoom(zoom + 50)
  }
  const recRef = useRef<{ rec: MediaRecorder; timer: number; chunks: Blob[] } | null>(null)
  const stateRef = useRef(onState)
  stateRef.current = onState
  const statsRef = useRef(onStats)
  statsRef.current = onStats

  const socket = useMemo(() => new SessionSocket(sessionId, {
    onState: (s) => { if (s !== 'open') { setHasFrame(false); decoderRef.current?.reset(); stateRef.current?.('lost') } },
    onFrame: (buf) => decoderRef.current?.push(buf, () => { setHasFrame(true); stateRef.current?.('live') }),
    onMessage: (m) => {
      if (m.type === 'monitors') {
        setCanControl(m.control !== false)
        if (Array.isArray(m.monitors)) setMonitors(m.monitors as Monitor[])
        if (typeof m.current === 'number') setMonitorIndex(m.current)
      }
      if (m.type === 'privacy') { setPrivacy(Boolean(m.on)); setPrivacyError(m.error ? String(m.error) : null) }
      if (m.type === 'stats' && m.stats) statsRef.current?.(m.stats as GuestStats)
      if (m.type === 'agent_status' && !m.connected) { setHasFrame(false); decoderRef.current?.reset() }
    },
  }), [sessionId])

  useEffect(() => {
    if (canvasRef.current) decoderRef.current = new FrameDecoder(canvasRef.current)
    stateRef.current?.('starting')
    socket.connect()
    return () => socket.close()
  }, [socket])

  const control = hasFrame && canControl && !viewOnly
  const mon = monitors[Math.min(monitorIndex, Math.max(0, monitors.length - 1))]
  const resolution = mon ? `${mon.width}×${mon.height}` : ''

  const sendSpecial = (name: string) => { socket.send({ type: 'special_key', name }); canvasRef.current?.focus() }
  const setMonitor = (i: number) => { if (i >= 0 && i < monitors.length) socket.send({ type: 'set_monitor', index: i }) }
  const toggleBlank = () => socket.send({ type: 'privacy', on: !privacy })
  const screenshot = () => {
    canvasRef.current?.toBlob((b) => {
      if (!b) return
      const a = document.createElement('a')
      a.href = URL.createObjectURL(b)
      a.download = `screen-${new Date().toISOString().replace(/[:.]/g, '-')}.png`
      a.click()
      URL.revokeObjectURL(a.href)
    })
  }

  const stopRecording = useCallback(() => {
    const r = recRef.current
    if (!r) return
    clearInterval(r.timer)
    try { r.rec.stop() } catch { /* already stopped */ }
  }, [])

  const startRecording = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || recRef.current) return
    let stream: MediaStream
    try { stream = canvas.captureStream(15) } catch { return }
    const type = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm'
    const rec = new MediaRecorder(stream, { mimeType: type })
    const chunks: Blob[] = []
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
    rec.onstop = () => {
      const blob = new Blob(chunks, { type: 'video/webm' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `recording-${new Date().toISOString().replace(/[:.]/g, '-')}.webm`
      a.click()
      URL.revokeObjectURL(a.href)
      recRef.current = null
      setRecording(false)
      setRecSeconds(0)
    }
    const timer = window.setInterval(() => setRecSeconds((s) => s + 1), 1000)
    recRef.current = { rec, timer, chunks }
    rec.start()
    setRecording(true)
    setRecSeconds(0)
    // Notify the person at the computer, matching the "guest notified" badge.
    post(`/sessions/${sessionId}/chat`, { text: 'Screen recording started.' }).catch(() => { /* non-blocking */ })
  }, [sessionId])

  const toggleRecording = () => { if (recording) stopRecording(); else startRecording() }

  const fileRef = useRef<HTMLInputElement>(null)
  const uploadFile = (file: File) => {
    const form = new FormData()
    form.append('file', file)
    upload(`/sessions/${sessionId}/push-file`, form).catch(() => { /* non-blocking */ })
  }

  useEffect(() => () => { const r = recRef.current; if (r) { clearInterval(r.timer); try { r.rec.stop() } catch { /* noop */ } } }, [])

  // Publish state + actions to the parent whenever anything meaningful changes.
  useEffect(() => {
    onController?.({
      hasFrame, canControl, viewOnly, privacy, privacyError, monitors, monitorIndex, resolution, recording, recSeconds, fit, zoom,
      setFit, cycleZoom, setViewOnly, toggleBlank, setMonitor, sendSpecial, screenshot, toggleRecording,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasFrame, canControl, viewOnly, privacy, privacyError, monitors, monitorIndex, resolution, recording, recSeconds, fit, zoom])

  // The picture is letterboxed inside the canvas box (object-fit: contain): map a pointer
  // position to 0..1 of the remote screen.
  const pos = (e: { clientX: number; clientY: number }) => {
    const c = canvasRef.current!
    const r = c.getBoundingClientRect()
    const k = Math.min(r.width / c.width, r.height / c.height)
    const w = c.width * k, h = c.height * k
    const left = r.left + (r.width - w) / 2, top = r.top + (r.height - h) / 2
    return { x: Math.min(1, Math.max(0, (e.clientX - left) / w)), y: Math.min(1, Math.max(0, (e.clientY - top) / h)) }
  }

  const pressed = useRef(new Set<string>())
  const releaseKeys = useCallback(() => {
    pressed.current.forEach((code) => socket.send({ type: 'key', action: 'up', code }))
    pressed.current.clear()
  }, [socket])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !control) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      socket.send({ type: 'mouse', action: 'wheel', ...pos(e), dx: e.deltaX, dy: e.deltaY })
    }
    const down = (e: KeyboardEvent) => {
      if (document.activeElement !== canvas) return
      e.preventDefault()
      pressed.current.add(e.code)
      socket.send({ type: 'key', action: 'down', code: e.code })
    }
    const up = (e: KeyboardEvent) => {
      if (document.activeElement !== canvas) return
      e.preventDefault()
      pressed.current.delete(e.code)
      socket.send({ type: 'key', action: 'up', code: e.code })
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', releaseKeys)
    return () => {
      canvas.removeEventListener('wheel', onWheel)
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', releaseKeys)
      releaseKeys()
    }
  }, [control, socket, releaseKeys])

  const lastMove = useRef(0)
  function onMouseMove(e: React.MouseEvent) {
    if (!control) return
    const now = performance.now()
    if (now - lastMove.current < 30) return
    lastMove.current = now
    socket.send({ type: 'mouse', action: 'move', ...pos(e) })
  }
  function onMouseButton(e: React.MouseEvent, action: 'down' | 'up') {
    if (!control) return
    e.preventDefault()
    canvasRef.current?.focus()
    socket.send({ type: 'mouse', action, button: e.button, ...pos(e) })
  }

  return (
    <>
      <div className="absolute inset-0 overflow-auto bg-black">
        <div className="relative" style={fit ? { width: '100%', height: '100%' } : { width: `${zoom}%`, height: `${zoom}%`, minWidth: '100%', minHeight: '100%' }}>
          <canvas ref={canvasRef} tabIndex={0} aria-label="Live screen of the computer. Click to control it."
            className={`absolute inset-0 size-full object-contain outline-none ${hasFrame ? '' : 'invisible'} ${control ? 'cursor-default' : 'cursor-not-allowed'}`}
            onMouseMove={onMouseMove} onMouseDown={(e) => onMouseButton(e, 'down')} onMouseUp={(e) => onMouseButton(e, 'up')}
            onContextMenu={(e) => e.preventDefault()} onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); releaseKeys() }} />
        </div>
      </div>
      {hasFrame && (
        <>
          {recording && (
            <span className="pointer-events-none absolute top-9 left-2.5 flex items-center gap-1.5 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-white backdrop-blur">
              <span className="size-1.5 rounded-full bg-[#ef4444]" />REC {Math.floor(recSeconds / 60)}:{String(recSeconds % 60).padStart(2, '0')} · guest notified
            </span>
          )}
          {(viewOnly || !canControl) && (
            <span className="pointer-events-none absolute top-2.5 right-2.5 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-semibold text-white backdrop-blur">View only</span>
          )}
          {control && (
            <span className={`pointer-events-none absolute bottom-14 left-1/2 -translate-x-1/2 rounded-full bg-black/60 px-2.5 py-1 text-[10.5px] font-medium text-white backdrop-blur transition-opacity ${focused ? 'opacity-0' : 'opacity-100'}`}>
              Click to control · keyboard goes to the computer while it has focus
            </span>
          )}
          <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-lg bg-black/55 px-1.5 py-1 backdrop-blur">
            <button onClick={() => sendSpecial('ctrl_alt_del')} disabled={!control}
              className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-white transition hover:bg-white/15 disabled:opacity-40" title="Send Ctrl + Alt + Del">
              <IconKeyboard className="size-3.5" />Ctrl+Alt+Del
            </button>
            <button onClick={screenshot} className="grid size-7 place-items-center rounded-md text-white transition hover:bg-white/15" title="Save a screenshot" aria-label="Save a screenshot">
              <IconCamera className="size-4" />
            </button>
            {monitors.length > 1 && (
              <button onClick={() => setMonitor((monitorIndex + 1) % monitors.length)} className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-white transition hover:bg-white/15" title="Switch monitor">
                <IconMonitor className="size-3.5" />Display {monitorIndex + 1}
              </button>
            )}
            <button onClick={() => fileRef.current?.click()} className="grid size-7 place-items-center rounded-md text-white transition hover:bg-white/15" title="Send a file to this computer" aria-label="Send a file to this computer">
              <IconUpload className="size-4" />
            </button>
            <input ref={fileRef} type="file" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadFile(f); e.target.value = '' }} />
          </div>
        </>
      )}
    </>
  )
}
