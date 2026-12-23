import { useEffect, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { IconArrowRight } from '../components/Icons'
import { PasswordInput } from '../components/PasswordInput'
import { type User, apiUrl, post, setAuth } from '../lib/api'

type Tab = 'technician' | 'admin'

export default function Login() {
  const nav = useNavigate()
  const [params] = useSearchParams()
  const [tab, setTab] = useState<Tab>('technician')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [hint, setHint] = useState(false)
  const [busy, setBusy] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const res = await post<{ token: string; user: User }>('/auth/login', { email, password })
      setAuth(res.token, res.user)
      const next = params.get('next')
      nav(next && next.startsWith('/') ? next : '/', { replace: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not sign in')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid min-h-full bg-bg lg:grid-cols-[1.25fr_1fr]">
      <ProductPanel />

      {/* form */}
      <div className="relative flex items-center justify-center p-6 sm:p-12">
        <ServerStatus />
        <div className="w-full max-w-[420px]">
          <div className="mb-8 flex items-center gap-3 lg:hidden"><BrandMark size={34} /><span className="font-semibold">Remote Support</span></div>

          {/* role tabs */}
          <div role="tablist" className="grid grid-cols-3 gap-1 rounded-xl bg-surface-3/70 p-1">
            {([['technician', 'Technician'], ['admin', 'Admin']] as const).map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
                className={`h-10 rounded-[9px] text-[14px] font-medium transition ${tab === id ? 'bg-surface text-fg shadow-card' : 'text-muted hover:text-fg'}`}>
                {label}
              </button>
            ))}
            <button type="button" role="tab" aria-selected={false} onClick={() => nav('/join')}
              className="h-10 rounded-[9px] text-[14px] font-medium text-muted transition hover:text-fg">
              Join
            </button>
          </div>

          <h1 className="mt-9 text-[28px] font-semibold tracking-tight text-fg">Welcome back</h1>
          <p className="mt-1.5 text-[15px] text-muted">Sign in to your {tab === 'admin' ? 'admin' : 'technician'} console.</p>

          <form onSubmit={submit} className="mt-7 space-y-5">
            <div>
              <label className="label text-[13px]" htmlFor="email">Email</label>
              <div className="relative">
                <IconMail className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted" />
                <input id="email" className="input h-12 rounded-xl pl-10 text-[15px]" type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" />
              </div>
            </div>
            <div>
              <div className="flex items-baseline justify-between">
                <label className="label text-[13px]" htmlFor="password">Password</label>
                <button type="button" onClick={() => setHint(true)} className="text-[13px] font-medium text-accent hover:underline">Forgot?</button>
              </div>
              <div className="relative">
                <IconLock className="pointer-events-none absolute top-1/2 left-3.5 z-10 size-4 -translate-y-1/2 text-muted" />
                <PasswordInput id="password" className="input h-12 rounded-xl pl-10 text-[15px]" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••••" />
              </div>
            </div>
            <label className="flex cursor-pointer items-center gap-2.5 text-[14px] text-fg-2 select-none">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="size-[18px] rounded accent-[var(--accent)]" />
              Keep me signed in on this device
            </label>
            {error && <p className="animate-enter rounded-lg border border-danger/20 bg-danger-soft px-3 py-2.5 text-[13px] text-danger">{error}</p>}
            {hint && !error && <p className="animate-enter rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-[13px] text-fg-2">Ask an admin on your team to reset your password.</p>}
            <button className="btn-primary h-12 w-full rounded-xl bg-[#2f6bff] text-[15px] shadow-[0_10px_24px_-10px_#2f6bff] hover:bg-[#2459e6]" disabled={busy}>
              {busy ? <span className="size-4 animate-spin rounded-full border-2 border-white/30 border-t-white" /> : <>Sign in<IconArrowRight /></>}
            </button>
          </form>

          <p className="mt-6 flex items-center justify-center gap-1.5 text-[13px] text-muted">
            <IconLock className="size-3.5" />Secured &amp; audit-logged ·
            <button type="button" onClick={() => setHint(true)} className="font-medium text-accent hover:underline">Contact your admin</button>
          </p>
        </div>
      </div>
    </div>
  )
}

/** Top-right badge: shows whether the API server is answering. */
function ServerStatus() {
  const [up, setUp] = useState<boolean | null>(null)
  useEffect(() => {
    let alive = true
    // A 5xx (e.g. 502 from a proxy whose API is down) means the server is not answering.
    const check = () => fetch(apiUrl('/api/auth/me'), { cache: 'no-store' }).then((r) => alive && setUp(r.status < 500), () => alive && setUp(false))
    check()
    const id = window.setInterval(check, 30_000)
    return () => { alive = false; window.clearInterval(id) }
  }, [])
  if (up === null) return null
  return (
    <div className="absolute top-6 right-7 flex items-center gap-2 text-[13px] text-muted">
      <span className={`size-2 rounded-full ${up ? 'bg-ok' : 'bg-danger'}`} />
      {up ? 'All systems operational' : "Can't reach the server"}
    </div>
  )
}

function BrandMark({ size = 40 }: { size?: number }) {
  return <img src="/rt-icon-192.png" alt="" width={size} height={size} className="shrink-0 rounded-[10px] shadow-[0_6px_18px_-6px_rgb(37_99_235/0.6)]" />
}

const iconBase = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }
const IconMail = (p: React.SVGProps<SVGSVGElement>) => (
  <svg {...iconBase} {...p}><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></svg>
)
const IconLock = (p: React.SVGProps<SVGSVGElement>) => (
  <svg {...iconBase} {...p}><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
)

/* ------------------------------------------------------------------ product panel ---- */
/* Decorative, pure CSS: a session window as the product looks. */

function ProductPanel() {
  return (
    <div className="relative hidden overflow-hidden bg-[linear-gradient(160deg,#121c33_0%,#0b1222_45%,#080d19_100%)] lg:flex lg:flex-col lg:gap-10 lg:p-14 xl:px-[72px] xl:py-12 [@media(max-height:820px)]:gap-8 [@media(max-height:820px)]:py-10">
      <div className="pointer-events-none absolute -top-40 -left-32 h-[460px] w-[620px] rounded-full bg-[#2f5bd8]/15 blur-[140px]" />

      <header className="relative flex items-center gap-4 text-white">
        <BrandMark size={44} />
        <span className="text-[18px] font-semibold tracking-tight">Remote Support</span>
        <span className="ml-auto rounded-full border border-white/20 px-4 py-1.5 font-mono text-[11.5px] tracking-[0.28em] text-slate-300 uppercase">Technician console</span>
      </header>

      <div className="relative mt-6 [@media(max-height:820px)]:mt-0">
        <h2 className="text-[clamp(34px,3.6vw,68px)] leading-[1.04] font-bold tracking-[-0.035em] text-white">
          Every computer gets<br />
          <span className="text-[#7d8bab]">its own window.</span>
        </h2>
        <p className="mt-6 max-w-[530px] text-[16px] min-[1800px]:text-[18px] leading-[1.65] text-slate-400 [@media(max-height:820px)]:hidden">
          Work on several computers side by side. Chat, files and a terminal sit next to every screen, and the person always sees when they're being viewed.
        </p>
      </div>

      <SessionWindowMock />

      <ol className="relative mt-auto grid max-w-[820px] grid-cols-3 gap-8">
        {[
          ['Consent first', 'Nothing is shared until the person clicks Allow.'],
          ['Always visible', 'A banner shows who is connected.'],
          ['Fully audited', 'Every connection, file and command is logged.'],
        ].map(([title, text], i) => (
          <li key={title}>
            <div className="font-mono text-[12px] text-[#4f7dff]">0{i + 1}</div>
            <div className="mt-1.5 text-[15px] font-semibold text-white">{title}</div>
            <div className="mt-1 text-[13px] leading-snug text-slate-400">{text}</div>
          </li>
        ))}
      </ol>
    </div>
  )
}

function useClock(startSeconds: number) {
  const [t, setT] = useState(startSeconds)
  useEffect(() => {
    const id = window.setInterval(() => setT((v) => v + 1), 1000)
    return () => window.clearInterval(id)
  }, [])
  const m = Math.floor(t / 60), s = t % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function SessionWindowMock() {
  const clock = useClock(23 * 60 + 39)
  return (
    <div className="relative w-full max-w-[820px] overflow-hidden rounded-2xl border border-white/10 bg-[#0e1527] shadow-[0_40px_80px_-24px_rgb(0_0_0/0.9)]">
      {/* title bar */}
      <div className="flex h-12 items-center gap-3 border-b border-white/[0.07] px-5">
        <span className="flex gap-2">{[0, 1, 2].map((i) => <span key={i} className="size-3 rounded-full bg-white/[0.15]" />)}</span>
        <span className="ml-1 font-mono text-[13px] font-medium tracking-wide text-slate-100">ACCOUNTS-02</span>
        <span className="rounded-md border border-white/15 px-2 py-0.5 text-[11px] text-slate-400">Windows 11</span>
        <span className="ml-auto flex items-center gap-2 font-mono text-[11.5px] text-slate-400">
          <span className="size-2 rounded-full bg-emerald-400" />18 ms <span className="text-slate-600">·</span> {clock}
        </span>
      </div>
      {/* toolbar */}
      <div className="flex h-12 items-center border-b border-white/[0.07] px-4 text-[12px] text-slate-300">
        <span className="flex items-center gap-0.5 rounded-lg border border-white/[0.08] bg-white/[0.03] p-0.5">
          {['Display 1', 'Balanced', 'Ctrl+Alt+Del', 'Clipboard'].map((l, i) => (
            <span key={l} className={`rounded-md px-3 py-1 ${i === 0 ? 'bg-white/[0.08] text-slate-100' : ''}`}>{l}</span>
          ))}
        </span>
        <span className="ml-auto flex items-center gap-0.5 rounded-lg border border-white/[0.08] bg-white/[0.03] p-0.5">
          {['Chat', 'Files', 'Terminal'].map((l, i) => (
            <span key={l} className={`rounded-md px-3 py-1 ${i === 2 ? 'bg-[#2f6bff] font-medium text-white' : ''}`}>{l}</span>
          ))}
        </span>
      </div>
      <div className="flex">
        {/* remote screen: a browser window on the viewed computer */}
        <div className="flex-1 p-5">
          <div className="overflow-hidden rounded-lg border border-white/[0.08] bg-[#111a2e]">
            <div className="flex h-9 items-center gap-2 border-b border-white/[0.07] px-3">
              <span className="flex gap-1.5">{[0, 1, 2].map((i) => <span key={i} className="size-2 rounded-full bg-white/[0.15]" />)}</span>
              <span className="ml-2 font-mono text-[10.5px] text-slate-400">app.avortyx.io/reports</span>
              <span className="ml-auto flex items-center gap-1 text-[10px] text-emerald-400"><span className="size-1.5 rounded-full bg-emerald-400" />live</span>
            </div>
            <div className="relative flex aspect-[16/9.5]">
              <div className="w-[38%] space-y-2.5 border-r border-white/[0.07] p-3">
                {[80, 100, 70, 88, 62, 78].map((w, i) => (
                  <span key={i} className={`block h-1.5 rounded-full ${i === 1 ? 'bg-[#2f6bff]' : 'bg-[#2a3b5e]'}`} style={{ width: `${w}%` }} />
                ))}
              </div>
              <div className="flex-1 space-y-3 p-3 pt-14">
                {[0, 1, 2, 3].map((r) => (
                  <div key={r} className="grid grid-cols-4 gap-2">
                    {[0, 1, 2, 3].map((c) => (
                      <span key={c} className={`h-1.5 rounded-full ${c === 2 && (r === 1 || r === 3) ? 'bg-emerald-600/80' : r === 2 && c > 0 ? 'bg-[#22386b]' : 'bg-[#2a3b5e]'}`} />
                    ))}
                  </div>
                ))}
              </div>
              {/* the viewer banner: always shown while someone is connected */}
              <div className="absolute top-4 left-[46%] flex items-center gap-2 rounded-lg border border-[#ef4444]/70 bg-[#1a1220] py-1 pr-1 pl-2.5 text-[11px] font-medium whitespace-nowrap text-red-200 shadow-lg">
                <span className="size-1.5 rounded-full bg-[#ef4444] motion-safe:animate-pulse" />
                Ama B. is viewing
                <span className="rounded-md bg-[#dc2626] px-2 py-0.5 text-white">End</span>
              </div>
            </div>
          </div>
        </div>
        {/* terminal panel */}
        <div className="hidden w-[44%] shrink-0 border-l border-white/[0.07] px-6 py-5 font-mono text-[12.5px] leading-[1.9] text-slate-300 xl:block">
          <div className="text-slate-500">PowerShell</div>
          <div><span className="text-[#5b8cff]">PS&gt;</span> Get-Service Spooler</div>
          <div className="text-slate-500">Status&nbsp;&nbsp;Name</div>
          <div><span className="text-amber-400">Stopped</span> <span className="text-slate-500">Spooler</span></div>
          <div><span className="text-[#5b8cff]">PS&gt;</span> Restart-Service Spooler</div>
          <div><span className="text-[#5b8cff]">PS&gt;</span> Get-Service Spooler</div>
          <div><span className="text-emerald-400">Running</span> <span className="text-slate-500">Spooler</span></div>
          <div><span className="text-[#5b8cff]">PS&gt;</span> <span className="inline-block h-3.5 w-[3px] translate-y-0.5 bg-slate-300 motion-safe:animate-pulse" /></div>
        </div>
      </div>
    </div>
  )
}
