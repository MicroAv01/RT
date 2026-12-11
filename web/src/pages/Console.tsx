import { useState } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import AppShell, { type Dialog } from '../components/AppShell'
import { ToastProvider } from '../components/ui'
import { StoreProvider } from '../lib/store'
import GroupWatch from './GroupWatch'
import History from './History'
import Security from './Security'
import Support from './Support'
import Team from './Team'

export default function Console() {
  const [dialog, setDialog] = useState<Dialog>(null)
  return (
    <ToastProvider>
      <StoreProvider>
        <AppShell dialog={dialog} setDialog={setDialog}>
          <Routes>
            <Route index element={<Support setDialog={setDialog} />} />
            <Route path="watch" element={<GroupWatch />} />
            <Route path="security" element={<div className="h-full overflow-auto"><Security /></div>} />
            <Route path="history" element={<div className="h-full overflow-auto"><History /></div>} />
            <Route path="team" element={<div className="h-full overflow-auto"><Team /></div>} />
            {/* Old addresses (/sessions, /computers) land on the Support page. */}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </AppShell>
      </StoreProvider>
    </ToastProvider>
  )
}

export function PageHeader({ title, description, children }: { title: string; description?: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4 pb-6">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight text-fg">{title}</h1>
        {description && <p className="mt-1 text-[13px] text-muted">{description}</p>}
      </div>
      {children && <div className="flex items-center gap-2">{children}</div>}
    </div>
  )
}
