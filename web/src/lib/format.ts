export function bytes(n?: number): string {
  if (n === undefined || n === null) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

export function ago(iso?: string | null): string {
  if (!iso) return '—'
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

/** Compact connection uptime, e.g. "58m", "2h 14m", "3d 5h". Minute granularity. */
export function uptime(iso?: string | null): string {
  if (!iso) return ''
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`
  return `${m}m`
}

export function dateTime(iso?: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString()
}

// "Last seen" is shown in New York time for the whole team, whatever the viewer's own zone.
const NY_TZ = 'America/New_York'

function nyAbbrev(d: Date): string {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: NY_TZ, timeZoneName: 'short' })
    .formatToParts(d).find((x) => x.type === 'timeZoneName')
  return p?.value ?? ''
}
const nyTime = (d: Date) => d.toLocaleTimeString('en-US', { timeZone: NY_TZ, hour: 'numeric', minute: '2-digit', hour12: true })
const nyDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: NY_TZ }) // YYYY-MM-DD in New York

/** WhatsApp-style "last seen", always in New York time: "just now", "5 min ago",
 *  "today 11:18 PM EST", "yesterday 11:18 PM EST", "Thursday 11:18 PM EST", then "Dec 5, 11:18 PM EST". */
export function lastSeenText(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  const diff = Math.round((Date.now() - d.getTime()) / 1000)
  if (diff < 60) return 'just now'
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`
  const t = `${nyTime(d)} ${nyAbbrev(d)}`.trim()
  const that = nyDay(d)
  if (that === nyDay(new Date())) return `today ${t}`
  if (that === nyDay(new Date(Date.now() - 86400000))) return `yesterday ${t}`
  if (diff < 7 * 86400) return `${d.toLocaleDateString('en-US', { timeZone: NY_TZ, weekday: 'long' })} ${t}`
  return `${d.toLocaleDateString('en-US', { timeZone: NY_TZ, month: 'short', day: 'numeric' })}, ${t}`
}

/** Full absolute timestamp in New York time, e.g. "Thu, Dec 5, 2026, 11:18 PM EST". */
export function dateTimeNY(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  const s = d.toLocaleString('en-US', { timeZone: NY_TZ, weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
  return `${s} ${nyAbbrev(d)}`.trim()
}

export function osIcon(os?: string): string {
  const o = (os ?? '').toLowerCase()
  if (o.includes('windows')) return 'Windows'
  if (o.includes('darwin') || o.includes('mac')) return 'macOS'
  if (o.includes('linux')) return 'Linux'
  return os || 'Unknown'
}
