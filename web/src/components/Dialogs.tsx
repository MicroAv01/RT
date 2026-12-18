import { useEffect, useState } from 'react'
import { type SupportSession, joinUrl, post, serverOrigin } from '../lib/api'
import { IconArrowRight, IconCheck, IconCopy, IconLink, IconShield } from './Icons'
import { PasswordInput } from './PasswordInput'
import { CopyField, Modal, OsIcon, useToast } from './ui'

export function NewSessionDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (s: SupportSession) => void }) {
  const [name, setName] = useState('')
  const [created, setCreated] = useState<SupportSession | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const toast = useToast()

  async function create(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      const s = await post<SupportSession>('/sessions', { name })
      setCreated(s)
      onCreated(s)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the session')
    } finally {
      setBusy(false)
    }
  }

  if (created?.code) {
    const link = joinUrl(created.code)
    const invite = `Hi, to let me help you remotely:\n1. Open ${link}\n2. Download and run the connector\n3. Enter the code ${created.code} and click Allow\nYou can end the session at any time.`
    const copy = async (text: string, msg: string) => { await navigator.clipboard.writeText(text); toast(msg) }
    return (
      <Modal title="Session ready" description="Share the code or the link with your team member." onClose={onClose}>
        <div className="space-y-5">
          <div className="rounded-xl border border-line bg-surface-2/60 p-5 text-center">
            <div className="eyebrow">Session code</div>
            <div className="mt-3 flex justify-center gap-1.5">
              {created.code.split('').map((ch, i) => (
                <span key={i} className="grid h-14 w-11 place-items-center rounded-lg border border-line-strong bg-surface font-mono text-[28px] font-semibold text-fg shadow-card">{ch}</span>
              ))}
            </div>
            <div className="mt-3 text-xs text-muted">Valid for 24 hours · works once</div>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <button className="btn-secondary" onClick={() => copy(created.code!, 'Code copied')}><IconCopy />Code</button>
            <button className="btn-secondary" onClick={() => copy(link, 'Link copied')}><IconLink />Link</button>
            <button className="btn-secondary" onClick={() => copy(invite, 'Invite message copied')}><IconCopy />Invite</button>
          </div>
          <CopyField value={link} />
          <div className="flex items-start gap-3 rounded-xl bg-accent-soft p-4 text-[13px] text-fg-2">
            <IconShield className="mt-0.5 size-4 shrink-0 text-accent" />
            <span>The team member is asked to allow the connection. Once they do, the session shows <b className="text-fg">Connected</b> and you can open it in its own window.</span>
          </div>
          <div className="flex justify-end"><button className="btn-primary" onClick={onClose}>Done</button></div>
        </div>
      </Modal>
    )
  }

  return (
    <Modal title="New support session" description="Creates a one-time code for an attended session." onClose={onClose}>
      <form onSubmit={create} className="space-y-5">
        <div>
          <label className="label" htmlFor="sname">Session name</label>
          <input id="sname" className="input" autoFocus placeholder="e.g. Jane Cooper · printer not working" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
          <p className="mt-1.5 text-xs text-muted">Optional. Helps you find it later.</p>
        </div>
        {error && <p className="rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy}>{busy ? 'Creating…' : 'Create session'}</button>
        </div>
      </form>
    </Modal>
  )
}

export function AddComputerDialog({ onClose, initialLabel }: { onClose: () => void; initialLabel?: string }) {
  const [label] = useState(initialLabel ?? '')
  const [token, setToken] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [os, setOs] = useState<'windows' | 'mac' | 'linux'>('windows')
  const [busy, setBusy] = useState(false)

  async function create(e?: React.FormEvent, nameOverride?: string) {
    e?.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const r = await post<{ token: string }>('/enrollment-tokens', { label: nameOverride ?? label })
      setToken(r.token)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create an install token')
    } finally {
      setBusy(false)
    }
  }

  // Brand-new computer (opened from Create): no name step — generate the command straight away.
  // One action gets the technician to a ready-to-paste command; the computer can be renamed
  // later from the list. A computer we already know (reinstall) keeps its confirm step below.
  useEffect(() => {
    if (!initialLabel) void create(undefined, '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // When opened for a computer we already know (from inside a session), we keep its existing
  // name — no retyping. We show a confirm step first and wait for the technician to click Next,
  // rather than auto-advancing (which flashed the name form on the way to the command).
  if (initialLabel && !token) {
    return (
      <Modal title={`Install on ${label || 'this computer'}`} description="Set this computer to stay always connected." onClose={onClose} width="max-w-xl">
        <div className="space-y-5">
          {error && <p className="rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
            <button type="button" className="btn-primary" disabled={busy} onClick={() => void create(undefined, label)}>
              {busy ? <><span className="size-4 shrink-0 animate-spin rounded-full border-2 border-white/40 border-t-white" />Generating…</> : <>Next<IconArrowRight /></>}
            </button>
          </div>
        </div>
      </Modal>
    )
  }

  if (token) {
    const server = serverOrigin()
    const dl = (file: string) => `${server}/api/connector/download/${file}`
    // One paste that does everything: download the connector, register this computer with a
    // permanent key, set it to start on its own at login, and start it now. No prior download,
    // no "run it in the right folder" — a technician can paste this straight into PowerShell on
    // the computer, or into that computer's session Terminal here.
    const cmd = os === 'windows'
      ? [
          '[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12',
          '$d="$env:LOCALAPPDATA\\Programs\\RTAgent"; New-Item -Force -ItemType Directory $d | Out-Null',
          '$e="$d\\rt-agent-windows.exe"',
          'Stop-Process -Name rt-agent-windows -Force -ErrorAction SilentlyContinue; Remove-Item $e -Force -ErrorAction SilentlyContinue',
          `$u="${dl('rt-agent-windows.exe')}"`,
          'curl.exe -fL --retry 3 --ssl-no-revoke -o $e $u',
          'if (-not ((Test-Path $e) -and (Get-Item $e).Length -gt 1mb)) { try { Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $e } catch {} }',
          `if ((Test-Path $e) -and (Get-Item $e).Length -gt 1mb) { Start-Process $e -ArgumentList '--server','${server}','--enroll','${token}','--install','--run' } else { Write-Host 'Download failed - check this PC can open ${server} in a browser, then run the command again.' -ForegroundColor Red }`,
        ].join('; ')
      : os === 'linux'
      ? [
          'mkdir -p ~/.local/bin && e=~/.local/bin/rt-agent',
          `curl -fsSL "${dl('rt-agent-linux')}" -o "$e" && chmod +x "$e"`,
          `"$e" --server ${server} --enroll ${token} --install && "$e" --run &`,
        ].join('; ')
      : [
          'd="$HOME/Applications/RTAgent"; mkdir -p "$d"',
          `curl -fsSL "${dl('rt-agent-mac.zip')}" -o /tmp/rt-agent-mac.zip && unzip -oq /tmp/rt-agent-mac.zip -d "$d"`,
          `e="$(find "$d" -type f -perm +111 -name 'rt-agent*' | head -1)"; chmod +x "$e"`,
          `"$e" --server ${server} --enroll ${token} --install && "$e" --run &`,
        ].join('; ')
    const shell = os === 'windows' ? 'PowerShell' : 'Terminal'
    return (
      <Modal title={`Install on ${label || 'the computer'}`} description="One command — paste it once on the computer you are adding." onClose={onClose} width="max-w-xl">
        <div className="space-y-5">
          <div className="grid grid-cols-3 gap-1 rounded-lg bg-surface-2 p-1">
            {(['windows', 'mac', 'linux'] as const).map((o) => (
              <button key={o} onClick={() => setOs(o)}
                className={`flex h-8 items-center justify-center gap-2 rounded-md text-[13px] font-medium ${os === o ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}>
                <OsIcon os={o === 'mac' ? 'darwin' : o} className="size-3.5" />{{ windows: 'Windows', mac: 'macOS', linux: 'Linux' }[o]}
              </button>
            ))}
          </div>
          <ol className="space-y-4 text-[13px]">
            <Step n={1}>
              <div className="mb-2">On that computer, open {shell} — or open the computer's session <b className="text-fg">Terminal</b> here — and paste this. It downloads the agent, registers the computer and sets it to start on its own:</div>
              <CopyField value={cmd} hint="Does everything in one go. The token works once and expires in 7 days." />
              {os === 'windows' && (
                <p className="mt-2 text-[12px] text-muted">If Windows asks for administrator permission, approve it — that step is what lets the computer reconnect on its own after a reboot.</p>
              )}
            </Step>
            <Step n={2}>The computer appears in <b className="text-fg">My Sessions</b> within a few seconds, marked as always connected. You can then delete its old code session.</Step>
          </ol>
          <div className="flex items-start gap-3 rounded-xl bg-warn-soft p-4 text-[13px] text-fg-2">
            <IconShield className="mt-0.5 size-4 shrink-0 text-warn" />
            <span>Unattended access connects without anyone clicking Allow. Only install it on computers you manage, with the owner's agreement.</span>
          </div>
          <div className="flex justify-end"><button className="btn-primary" onClick={onClose}><IconCheck />Done</button></div>
        </div>
      </Modal>
    )
  }

  // Brand-new computer, command not ready yet: generating (or an error with retry). No name form.
  return (
    <Modal title="Add a computer" description="One command sets it up and keeps it always connected." onClose={onClose} width="max-w-xl">
      {error ? (
        <div className="space-y-4">
          <p className="rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
            <button type="button" className="btn-primary" onClick={() => void create(undefined, '')}>Try again</button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-3 py-8 text-[13px] text-muted">
          <span className="size-4 shrink-0 animate-spin rounded-full border-2 border-line border-t-accent" />
          Preparing the install command…
        </div>
      )}
    </Modal>
  )
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-accent">{n}</span>
      <div className="min-w-0 flex-1 pt-0.5 text-fg-2">{children}</div>
    </li>
  )
}

export function AddUserDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [form, setForm] = useState({ email: '', name: '', password: '', role: 'technician' })
  const [error, setError] = useState<string | null>(null)
  const toast = useToast()

  async function create(e: React.FormEvent) {
    e.preventDefault()
    try {
      await post('/users', form)
      toast(`${form.name} added`)
      onCreated()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the user')
    }
  }

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [k]: e.target.value })
  return (
    <Modal title="Add a team member" description="They sign in with this email and password." onClose={onClose}>
      <form onSubmit={create} className="space-y-4">
        <div><label className="label">Full name</label><input className="input" required value={form.name} onChange={set('name')} /></div>
        <div><label className="label">Email</label><input className="input" type="email" required value={form.email} onChange={set('email')} /></div>
        <div><label className="label">Temporary password</label><PasswordInput autoComplete="new-password" placeholder="At least 10 characters" minLength={10} required value={form.password} onChange={set('password')} /></div>
        <div>
          <label className="label">Role</label>
          <div className="grid grid-cols-2 gap-2">
            {[['technician', 'Technician', 'Sessions and computers'], ['admin', 'Admin', 'Also manages the team']].map(([v, t, d]) => (
              <button type="button" key={v} onClick={() => setForm({ ...form, role: v })}
                className={`rounded-lg border p-3 text-left ${form.role === v ? 'border-accent bg-accent-soft' : 'border-line hover:border-line-strong'}`}>
                <div className="text-[13px] font-medium text-fg">{t}</div>
                <div className="text-xs text-muted">{d}</div>
              </button>
            ))}
          </div>
        </div>
        {error && <p className="rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger">{error}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary">Add member</button>
        </div>
      </form>
    </Modal>
  )
}
