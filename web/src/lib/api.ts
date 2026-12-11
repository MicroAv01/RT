// The sign-in token is kept in localStorage (not sessionStorage) so session
// windows opened with window.open share the console's sign-in.
const TOKEN_KEY = 'rt_token'
const USER_KEY = 'rt_user'

export type User = { id: number; email: string; name: string; role: 'admin' | 'technician' }

export type GuestInfo = {
  hostname?: string
  os?: string
  os_version?: string
  arch?: string
  cpu?: string
  cpu_count?: number
  ram_total?: number
  user?: string
  boot_time?: number
  local_ips?: string[]
  disks?: { mount: string; total: number; used: number }[]
  agent_version?: string
}

export type SupportSession = {
  id: number
  name: string
  mode: 'attended' | 'unattended'
  code: string | null
  created_at: string
  expires_at: string | null
  used_at: string | null
  reconnecting: boolean
  ended_at: string | null
  created_by: string
  notes: string
  guest_ip: string
  guest_info: GuestInfo
  guest_connected: boolean
  consent: boolean
  operators: number
  connected_since: string | null
  device: null | { id: number; name: string; hostname: string; os: string; agent_version: string; last_seen: string | null }
  device_online: boolean
  /** Messages from the person at the computer that this technician has not read. */
  chat_unread: number
  /** Id of the newest chat line in the session (0 if none): changes when anyone writes. */
  chat_last_id: number
}

/** One chat line, as GET/POST /api/sessions/{id}/chat return it. */
export type ChatMessage = {
  id: number
  at: string
  from: 'guest' | 'technician'
  user_id: number | null
  name: string
  text: string
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}

export function getUser(): User | null {
  const raw = localStorage.getItem(USER_KEY)
  return raw ? (JSON.parse(raw) as User) : null
}

export function setAuth(token: string | null, user?: User) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token)
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user))
  } else {
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(USER_KEY)
  }
}

/** Sign out: tell the server to invalidate this token, then clear it locally.
 *  The local clear happens even if the server call fails (offline / already expired). */
export async function logout(): Promise<void> {
  try {
    await api('/auth/logout', { method: 'POST' })
  } catch {
    /* ignore - we clear locally regardless */
  }
  setAuth(null)
}

// Backend address. Empty means the same domain as the console (nginx, or the Vite dev proxy).
// Set VITE_API_URL (e.g. https://api.example.com) only if the console is served from a different domain.
export const API_BASE = ((import.meta.env.VITE_API_URL as string | undefined) ?? '').replace(/\/+$/, '')

/** Address of the backend server, as the connector needs it. */
export const serverOrigin = () => API_BASE || location.origin

/** Full URL for a backend path that starts with /api. */
export const apiUrl = (path: string) => `${API_BASE}${path}`

export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body) headers.set('Content-Type', 'application/json')
  const token = getToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(apiUrl(`/api${path}`), { ...init, headers })
  if (!res.ok) {
    let message = res.statusText
    try {
      const body = await res.json()
      if (body?.detail) message = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)
    } catch {
      /* not JSON */
    }
    if (res.status === 401) {
      setAuth(null)
      if (!location.pathname.startsWith('/login') && !location.pathname.startsWith('/join')) {
        location.href = `/login?next=${encodeURIComponent(location.pathname)}`
      }
    }
    throw new ApiError(res.status, message)
  }
  return (await res.json()) as T
}

/** A picture from the backend, as an object URL (revoke it when done), or null if there is none. */
export async function apiImage(path: string): Promise<string | null> {
  const token = getToken()
  const res = await fetch(apiUrl(`/api${path}`), { cache: 'no-store', headers: token ? { Authorization: `Bearer ${token}` } : {} })
  if (!res.ok) return null
  return URL.createObjectURL(await res.blob())
}

/** POST multipart form data (e.g. a file upload). Lets the browser set the Content-Type boundary. */
export async function upload<T = unknown>(path: string, form: FormData): Promise<T> {
  const headers = new Headers()
  const token = getToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const res = await fetch(apiUrl(`/api${path}`), { method: 'POST', body: form, headers })
  if (!res.ok) {
    let message = res.statusText
    try {
      const body = await res.json()
      if (body?.detail) message = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)
    } catch {
      /* not JSON */
    }
    throw new ApiError(res.status, message)
  }
  return (await res.json()) as T
}

export const post = <T,>(path: string, body: unknown = {}) => api<T>(path, { method: 'POST', body: JSON.stringify(body) })
export const patch = <T,>(path: string, body: unknown) => api<T>(path, { method: 'PATCH', body: JSON.stringify(body) })

export function joinUrl(code: string) {
  return `${location.origin}/join?code=${code}`
}

export function operatorSocketUrl(sessionId: number) {
  const base = new URL(serverOrigin())
  return `${base.protocol === 'https:' ? 'wss' : 'ws'}://${base.host}/api/ws/operator/${sessionId}`
}
