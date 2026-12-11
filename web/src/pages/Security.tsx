import { useEffect, useMemo, useState } from 'react'
import { IconServer } from '../components/Icons'
import { SearchBox } from '../components/SessionBits'
import { Badge, Empty, type Tone } from '../components/ui'
import { dateTime, lastSeenText } from '../lib/format'
import { api } from '../lib/api'
import { PageHeader } from './Console'

type Window = { '24h': number; '7d': number }
type Counts = Record<'failed_login' | 'lockout' | 'suspicious' | 'device_auth' | 'alerts', Window>
type Severity = 'high' | 'medium' | 'low' | 'info'
type Check = { key: string; label: string; ok: boolean; severity: Severity; detail: string; weight: number }
type Finding = { key: string; label: string; severity: Severity; detail: string }
type OfflineDevice = { id: number; name: string; hostname: string; last_seen: string | null; version: string }
type AgentStatus = { total: number; connected: number; offline_count: number; versions: { version: string; count: number }[]; offline: OfflineDevice[] }
type Overview = { score: number; checks: Check[]; findings: Finding[]; counts: Counts; agent_status: AgentStatus; generated_at: string }
type Ev = { id: number; at: string | null; action: string; category: string; detail: string; ip: string; user: string | null }
type EventsResp = { items: Ev[]; total: number; limit: number; offset: number }

const PAGE = 25

const SEV_TONE: Record<Severity, Tone> = { high: 'danger', medium: 'warn', low: 'idle', info: 'accent' }
const ACTION_LABEL: Record<string, string> = {
  login_failed: 'Failed sign-in',
  login_locked: 'Account locked',
  login_suspicious: 'Suspicious activity',
  device_auth_failed: 'Device auth failed',
  enroll_rejected: 'Install token rejected',
  login: 'Signed in',
  logout: 'Signed out',
}
const ACTION_TONE: Record<string, Tone> = {
  login_locked: 'danger', login_suspicious: 'danger', device_auth_failed: 'warn',
  enroll_rejected: 'warn', login_failed: 'warn', login: 'ok', logout: 'idle',
}
const TABS: { key: string; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'alert', label: 'Alerts' },
  { key: 'failed_login', label: 'Failed logins' },
  { key: 'lockout', label: 'Lockouts' },
  { key: 'suspicious', label: 'Suspicious' },
  { key: 'device_auth', label: 'Device auth' },
  { key: 'sign_in', label: 'Sign-ins' },
]

function scoreTone(score: number): Tone {
  return score >= 85 ? 'ok' : score >= 65 ? 'warn' : 'danger'
}

function StatCard({ label, value, sub, tone }: { label: string; value: number; sub?: string; tone?: Tone }) {
  const color = tone === 'danger' ? 'text-danger' : tone === 'warn' ? 'text-warn' : 'text-fg'
  return (
    <div className="card p-4">
      <div className="text-[11.5px] font-medium tracking-wide text-muted uppercase">{label}</div>
      <div className={`mt-1 text-[26px] leading-none font-semibold tabular-nums ${color}`}>{value}</div>
      {sub && <div className="mt-1 text-[11px] text-muted">{sub}</div>}
    </div>
  )
}

export default function Security() {
  const [ov, setOv] = useState<Overview | null>(null)
  const [ovError, setOvError] = useState<string | null>(null)
  const [tab, setTab] = useState('all')
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [page, setPage] = useState(0)
  const [events, setEvents] = useState<EventsResp | null>(null)
  const [loadingEvents, setLoadingEvents] = useState(false)

  useEffect(() => {
    api<Overview>('/security/overview').then(setOv).catch((e) => setOvError(e?.message || 'Could not load security overview'))
  }, [])

  // debounce the search box
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 300)
    return () => clearTimeout(t)
  }, [query])
  useEffect(() => setPage(0), [tab, debounced])

  useEffect(() => {
    setLoadingEvents(true)
    const params = new URLSearchParams({ category: tab, q: debounced, limit: String(PAGE), offset: String(page * PAGE) })
    api<EventsResp>(`/security/events?${params}`).then(setEvents).catch(() => setEvents(null)).finally(() => setLoadingEvents(false))
  }, [tab, debounced, page])

  const total = events?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE))

  const checksSorted = useMemo(() => {
    if (!ov) return []
    const order: Severity[] = ['high', 'medium', 'low', 'info']
    return [...ov.checks].sort((a, b) => (a.ok === b.ok ? order.indexOf(a.severity) - order.indexOf(b.severity) : a.ok ? 1 : -1))
  }, [ov])

  return (
    <div className="mx-auto max-w-[1280px] p-8">
      <PageHeader title="Security" description="Sign-in safety, device authentication and account protection — from the live audit log.">
        {ov && <span className="text-[12px] text-muted">Updated {dateTime(ov.generated_at)}</span>}
      </PageHeader>

      {ovError && <div className="card mb-6 border-danger/30 bg-danger-soft p-4 text-[13px] text-danger">{ovError}</div>}

      {/* Overview: posture score + counts */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
        <div className="card col-span-2 flex items-center gap-4 p-4 md:col-span-1">
          <div className={`grid size-16 shrink-0 place-items-center rounded-full border-4 ${
            !ov ? 'border-line' : scoreTone(ov.score) === 'ok' ? 'border-ok' : scoreTone(ov.score) === 'warn' ? 'border-warn' : 'border-danger'}`}>
            <span className="text-[20px] font-semibold tabular-nums text-fg">{ov ? ov.score : '—'}</span>
          </div>
          <div>
            <div className="text-[11.5px] font-medium tracking-wide text-muted uppercase">Posture</div>
            <div className="text-[13px] font-medium text-fg">{ov ? `${ov.findings.length} open finding${ov.findings.length === 1 ? '' : 's'}` : 'Loading…'}</div>
          </div>
        </div>
        <StatCard label="Alerts 24h" value={ov?.counts.alerts['24h'] ?? 0} sub={`${ov?.counts.alerts['7d'] ?? 0} in 7d`} tone={(ov?.counts.alerts['24h'] ?? 0) > 0 ? 'danger' : undefined} />
        <StatCard label="Failed logins 24h" value={ov?.counts.failed_login['24h'] ?? 0} sub={`${ov?.counts.failed_login['7d'] ?? 0} in 7d`} tone={(ov?.counts.failed_login['24h'] ?? 0) >= 20 ? 'warn' : undefined} />
        <StatCard label="Lockouts 24h" value={ov?.counts.lockout['24h'] ?? 0} sub={`${ov?.counts.lockout['7d'] ?? 0} in 7d`} tone={(ov?.counts.lockout['24h'] ?? 0) > 0 ? 'danger' : undefined} />
        <StatCard label="Suspicious 24h" value={ov?.counts.suspicious['24h'] ?? 0} sub={`${ov?.counts.suspicious['7d'] ?? 0} in 7d`} tone={(ov?.counts.suspicious['24h'] ?? 0) > 0 ? 'danger' : undefined} />
        <StatCard label="Device auth fails 24h" value={ov?.counts.device_auth['24h'] ?? 0} sub={`${ov?.counts.device_auth['7d'] ?? 0} in 7d`} tone={(ov?.counts.device_auth['24h'] ?? 0) > 0 ? 'warn' : undefined} />
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Posture checks */}
        <div className="card p-5 lg:col-span-2">
          <h2 className="mb-3 text-[14px] font-semibold text-fg">Security checks</h2>
          <div className="divide-y divide-line">
            {checksSorted.map((c) => (
              <div key={c.key} className="flex items-start gap-3 py-2.5">
                <Badge tone={c.ok ? 'ok' : SEV_TONE[c.severity]}>{c.ok ? 'Pass' : c.severity}</Badge>
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-fg">{c.label}</div>
                  <div className="text-[12px] text-muted">{c.detail}</div>
                </div>
              </div>
            ))}
            {!ov && <div className="py-6 text-center text-[13px] text-muted">Loading checks…</div>}
          </div>
        </div>

        {/* Findings + agent status */}
        <div className="space-y-6">
          <div className="card p-5">
            <h2 className="mb-3 text-[14px] font-semibold text-fg">Unresolved findings</h2>
            {ov && ov.findings.length === 0 && <div className="text-[13px] text-muted">Nothing outstanding — all checks pass.</div>}
            <div className="space-y-2.5">
              {ov?.findings.map((f) => (
                <div key={f.key} className="rounded-lg border border-line p-3">
                  <div className="flex items-center gap-2"><Badge tone={SEV_TONE[f.severity]}>{f.severity}</Badge><span className="text-[13px] font-medium text-fg">{f.label}</span></div>
                  <div className="mt-1 text-[12px] text-muted">{f.detail}</div>
                </div>
              ))}
            </div>
          </div>

          <div className="card p-5">
            <h2 className="mb-3 text-[14px] font-semibold text-fg">Agent security status</h2>
            {ov ? (
              <>
                <div className="flex gap-6">
                  <div><div className="text-[22px] font-semibold tabular-nums text-ok">{ov.agent_status.connected}</div><div className="text-[11.5px] text-muted">connected now</div></div>
                  <div><div className={`text-[22px] font-semibold tabular-nums ${ov.agent_status.offline_count > 0 ? 'text-warn' : 'text-fg'}`}>{ov.agent_status.offline_count}</div><div className="text-[11.5px] text-muted">not reporting</div></div>
                  <div><div className="text-[22px] font-semibold tabular-nums text-fg">{ov.agent_status.total}</div><div className="text-[11.5px] text-muted">devices total</div></div>
                </div>
                <div className="mt-3 space-y-1">
                  {ov.agent_status.versions.map((v) => (
                    <div key={v.version} className="flex items-center justify-between text-[12px]">
                      <span className="text-muted">Connector {v.version}</span>
                      <span className="font-medium tabular-nums text-fg">{v.count}</span>
                    </div>
                  ))}
                </div>
                {ov.agent_status.offline.length > 0 && (
                  <div className="mt-3 border-t border-line pt-3">
                    <div className="mb-1.5 text-[11.5px] font-medium tracking-wide text-muted uppercase">Stopped reporting</div>
                    <div className="space-y-1.5">
                      {ov.agent_status.offline.slice(0, 8).map((d) => (
                        <div key={d.id} className="flex items-center justify-between gap-2 text-[12px]">
                          <span className="min-w-0 truncate text-fg">{d.name}</span>
                          <span className="shrink-0 text-muted">{d.last_seen ? `Seen ${lastSeenText(d.last_seen)}` : 'never'}</span>
                        </div>
                      ))}
                      {ov.agent_status.offline.length > 8 && <div className="text-[11px] text-muted">+{ov.agent_status.offline.length - 8} more</div>}
                    </div>
                  </div>
                )}
              </>
            ) : <div className="text-[13px] text-muted">Loading…</div>}
          </div>
        </div>
      </div>

      {/* Security events */}
      <div className="mt-8">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <h2 className="text-[16px] font-semibold text-fg">Security events</h2>
          <div className="ml-auto"><SearchBox value={query} onChange={setQuery} placeholder="Search by account or IP…" /></div>
        </div>
        <div className="mb-4 flex flex-wrap gap-1 rounded-lg bg-surface-2 p-1">
          {TABS.map((t) => (
            <button key={t.key} onClick={() => setTab(t.key)}
              className={`h-7 rounded-md px-3 text-[13px] font-medium transition ${tab === t.key ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}>{t.label}</button>
          ))}
        </div>

        <div className="card overflow-hidden">
          {events && events.items.length === 0 ? (
            <Empty icon={<IconServer />} title="No security events">Nothing matches this filter{debounced ? ' and search' : ''}.</Empty>
          ) : (
            <table className="w-full text-[13px]">
              <thead>
                <tr className="border-b border-line text-left text-[11.5px] tracking-wide text-muted uppercase">
                  <th className="px-4 py-2.5 font-medium">When</th>
                  <th className="px-4 py-2.5 font-medium">Event</th>
                  <th className="px-4 py-2.5 font-medium">Account</th>
                  <th className="px-4 py-2.5 font-medium">Detail</th>
                  <th className="px-4 py-2.5 font-medium">IP</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {events?.items.map((e) => (
                  <tr key={e.id} className="hover:bg-surface-2/50">
                    <td className="px-4 py-2.5 whitespace-nowrap text-muted tabular-nums">{dateTime(e.at)}</td>
                    <td className="px-4 py-2.5"><Badge tone={ACTION_TONE[e.action] ?? 'idle'}>{ACTION_LABEL[e.action] ?? e.action}</Badge></td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-fg">{e.user || (e.category === 'failed_login' && e.detail) || '—'}</td>
                    <td className="max-w-[360px] truncate px-4 py-2.5 text-muted" title={e.detail}>{e.detail || '—'}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-muted tabular-nums">{e.ip || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {total > 0 && (
          <div className="mt-3 flex items-center justify-between text-[12px] text-muted">
            <span>{loadingEvents ? 'Loading…' : `${page * PAGE + 1}–${Math.min((page + 1) * PAGE, total)} of ${total}`}</span>
            <div className="flex gap-2">
              <button disabled={page === 0} onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="h-7 rounded-md border border-line px-3 font-medium text-fg disabled:opacity-40">Previous</button>
              <span className="flex h-7 items-center tabular-nums">Page {page + 1} / {pages}</span>
              <button disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)}
                className="h-7 rounded-md border border-line px-3 font-medium text-fg disabled:opacity-40">Next</button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
