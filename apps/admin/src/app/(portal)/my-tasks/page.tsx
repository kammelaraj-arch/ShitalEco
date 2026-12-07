'use client'
// My Tasks — dedicated page pulled out of the dashboard so it has its
// own sidebar entry below Dashboard. Shows votes you need to cast,
// drafts to finish, deferred items to decide on, and anything else
// the backend adds to /admin/me/tasks later.

import { useState, useEffect } from 'react'
import { apiFetch } from '@/lib/api'

interface MyTask {
  kind: string
  entity_id: string
  title: string
  status: string
  action: string
  due_at: string | null
  href: string
  created_at: string
  sub: string
  opened: boolean
}

const KIND_META: Record<string, { label: string; icon: string; color: string }> = {
  election_vote:     { label: 'Vote on election',       icon: '🗳️', color: 'bg-saffron-500/15 text-saffron-300 border-saffron-500/30' },
  resolution_vote:   { label: 'Vote on resolution',     icon: '📋', color: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  election_draft:    { label: 'Finish election setup',  icon: '📝', color: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' },
  resolution_draft:  { label: 'Finish resolution draft',icon: '📝', color: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' },
  election_deferred: { label: 'Deferred election',      icon: '⏸️', color: 'bg-zinc-500/15 text-zinc-300 border-zinc-500/30' },
}

export default function MyTasksPage() {
  const [items, setItems] = useState<MyTask[]>([])
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<string>('ALL')
  const [error, setError] = useState('')

  const reload = async () => {
    setLoading(true); setError('')
    try {
      const r = await apiFetch<{ items: MyTask[]; counts: Record<string, number>; total: number }>('/admin/me/tasks')
      setItems(r.items || []); setCounts(r.counts || {})
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load tasks')
    } finally { setLoading(false) }
  }

  useEffect(() => { void reload() }, [])

  const filtered = filter === 'ALL' ? items : items.filter(i => i.kind === filter)
  const total = items.length

  return (
    <div className="min-h-screen p-6 space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-black text-white">📌 My Tasks</h1>
          <p className="text-white/50 text-sm">Votes you need to cast, drafts to finish, deferred items to decide on.</p>
        </div>
        <button onClick={reload}
          className="text-xs px-3 py-1.5 rounded-lg border border-white/10 text-white/70 hover:bg-white/5">
          ↻ Refresh
        </button>
      </header>

      {error && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 text-red-300 px-4 py-2 text-sm">{error}</div>
      )}

      {loading ? (
        <p className="text-white/40 italic">Loading…</p>
      ) : total === 0 ? (
        <div className="rounded-2xl border border-white/10 bg-white/3 p-10 text-center">
          <p className="text-5xl mb-3">🌿</p>
          <h2 className="text-white font-bold text-lg mb-1">Nothing waiting on you</h2>
          <p className="text-white/50 text-sm">You&rsquo;ve voted on everything open and have no drafts to finish.</p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2 text-xs">
            <button onClick={() => setFilter('ALL')}
              className={`px-3 py-1.5 rounded-full border ${filter === 'ALL'
                ? 'bg-white/15 border-white/40 text-white font-bold'
                : 'border-white/10 text-white/60 hover:bg-white/5'}`}>
              All ({total})
            </button>
            {Object.keys(KIND_META).map(k => {
              const n = counts[k] || 0
              if (n === 0) return null
              const meta = KIND_META[k]
              return (
                <button key={k} onClick={() => setFilter(k)}
                  className={`px-3 py-1.5 rounded-full border ${filter === k
                    ? `${meta.color} font-bold`
                    : 'border-white/10 text-white/60 hover:bg-white/5'}`}>
                  {meta.icon} {meta.label} ({n})
                </button>
              )
            })}
          </div>

          <ul className="space-y-2">
            {filtered.map(t => {
              const meta = KIND_META[t.kind] || { label: t.kind, icon: '•', color: 'bg-white/5 text-white/60 border-white/10' }
              return (
                <li key={`${t.kind}:${t.entity_id}`}>
                  <a href={t.href}
                    className="flex items-center gap-3 rounded-2xl border border-white/10 bg-white/3 px-4 py-3 hover:bg-white/8 transition">
                    <span className="text-2xl">{meta.icon}</span>
                    <div className="flex-1 min-w-0">
                      <p className="text-white text-sm font-bold truncate">{t.title}</p>
                      <p className="text-white/50 text-xs truncate">{t.sub}</p>
                      <p className="text-white/30 text-[10px] mt-0.5">
                        Status: <span className="text-white/60">{t.status}</span>
                        {t.due_at && <> · Due <b className="text-white/70">{t.due_at}</b></>}
                        {t.created_at && <> · Opened {new Date(t.created_at).toLocaleDateString('en-GB')}</>}
                      </p>
                    </div>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border whitespace-nowrap ${meta.color}`}>
                      {t.action}
                    </span>
                  </a>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </div>
  )
}
