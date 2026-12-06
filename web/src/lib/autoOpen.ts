// Opens a session window by itself for every added computer that comes online, so the
// admin sees each team PC in its own window without clicking Connect.
//
// - A computer whose window the admin closes by hand stays closed until it next goes
//   offline and comes back.
// - Browsers block windows a page opens without a click unless the site is allowed to
//   show pop-ups; `blocked` lists the computers that could not be opened for that reason.
// - The setting is per browser (localStorage), off by default: a connected computer shows
//   in the panel and opens in its own window only when the admin asks (Open in window /
//   fullscreen), or turns this on.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SupportSession } from './api'
import { openSessionWindow, openSessionWindows } from './windows'

const KEY = 'rt_auto_open'
const RETRY_MS = 8000 // a new window takes a moment to announce itself; don't open it twice

export function useAutoOpen(sessions: SupportSession[], openWindows: Set<number>) {
  const [enabled, setEnabledState] = useState(() => localStorage.getItem(KEY) === 'on')
  const [blocked, setBlocked] = useState<number[]>([])
  const state = useRef({ attempted: new Map<number, number>(), wasOpen: new Set<number>(), dismissed: new Set<number>() })

  const online = useMemo(
    () => sessions.filter((s) => s.mode === 'unattended' && !s.ended_at && s.device_online).map((s) => s.id),
    [sessions],
  )

  useEffect(() => {
    const st = state.current
    const isOnline = new Set(online)
    // A computer that went offline opens again the next time it comes online.
    for (const id of [...st.dismissed]) if (!isOnline.has(id)) st.dismissed.delete(id)
    // A window that closed while its computer is still online was closed by the admin.
    for (const id of [...st.wasOpen]) {
      if (!openWindows.has(id)) {
        st.wasOpen.delete(id)
        if (isOnline.has(id)) st.dismissed.add(id)
      }
    }
    for (const id of openWindows) st.wasOpen.add(id)
    if (!enabled) return

    const failed: number[] = []
    for (const id of online) {
      if (openWindows.has(id) || st.dismissed.has(id)) continue
      if (Date.now() - (st.attempted.get(id) ?? 0) < RETRY_MS) {
        if (blocked.includes(id)) failed.push(id)
        continue
      }
      st.attempted.set(id, Date.now())
      const w = openSessionWindow(id)
      if (!w || w.closed) failed.push(id)
    }
    setBlocked((b) => (b.length === failed.length && b.every((id, i) => id === failed[i]) ? b : failed))
  }, [online, openWindows, enabled, blocked])

  const setEnabled = useCallback((on: boolean) => {
    localStorage.setItem(KEY, on ? 'on' : 'off')
    setEnabledState(on)
    if (!on) setBlocked([])
  }, [])

  /** Opens the blocked windows from a click. While pop-ups are blocked a click opens only
   *  one window, so the ones that did not open stay listed for the next click. */
  const openBlocked = useCallback(() => {
    const now = Date.now()
    for (const id of blocked) state.current.attempted.set(id, now)
    setBlocked(openSessionWindows(blocked, new Set()))
  }, [blocked])

  return { enabled, setEnabled, blocked, openBlocked }
}
