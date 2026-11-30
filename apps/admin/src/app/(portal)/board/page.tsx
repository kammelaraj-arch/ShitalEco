'use client'
import { useState, useEffect } from 'react'
import Link from 'next/link'
import { motion } from 'framer-motion'
import { apiFetch } from '@/lib/api'

interface Rules {
  id: string
  quorum_min: number
  quorum_fraction_numerator: number
  quorum_fraction_denominator: number
  chair_casting_vote_enabled: boolean
  written_resolution_requires_unanimous: boolean
  active_trustees: number
  effective_quorum: number
  notice_period_days: number
}

interface Meeting {
  id: string
  meeting_type: string
  mode: string
  title: string
  scheduled_at: string
  status: string
}

interface Trustee {
  id: string
  full_name: string
  role: string
  is_active: boolean
}

function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
  } catch { return iso }
}

export default function BoardOverviewPage() {
  const [rules, setRules] = useState<Rules | null>(null)
  const [trustees, setTrustees] = useState<Trustee[]>([])
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    (async () => {
      try {
        const [r, t, m] = await Promise.all([
          apiFetch<{ rules: Rules }>('/admin/board/governing-rules'),
          apiFetch<{ items: Trustee[]; total: number }>('/admin/board/trustees?is_active=true&limit=100'),
          apiFetch<{ items: Meeting[]; total: number }>('/admin/board/meetings?upcoming_only=true&limit=10'),
        ])
        setRules(r.rules)
        setTrustees(t.items)
        setMeetings(m.items)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to load board overview')
      } finally { setLoading(false) }
    })()
  }, [])

  const officersByRole = {
    CHAIR:     trustees.filter(t => t.role === 'CHAIR'),
    TREASURER: trustees.filter(t => t.role === 'TREASURER'),
    SECRETARY: trustees.filter(t => t.role === 'SECRETARY'),
  }

  return (
    <div className="space-y-6 animate-fade-in">
      <div>
        <h1 className="text-3xl font-black text-white">Board &amp; Resolutions</h1>
        <p className="text-white/40 mt-1">Trustee directory, meetings, governing rules — Charity Commission aligned</p>
      </div>

      {error && <div className="bg-red-500/10 border border-red-500/30 text-red-300 px-4 py-3 rounded-xl text-sm">{error}</div>}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: 'Active Trustees', value: trustees.length, icon: '👥', href: '/board/trustees', color: 'from-blue-600 to-indigo-500' },
          { label: 'Effective Quorum', value: rules?.effective_quorum ?? '—', icon: '🎯', href: '/board/rules', color: 'from-saffron-400 to-amber-500' },
          { label: 'Upcoming Meetings', value: meetings.length, icon: '📅', href: '/board/meetings', color: 'from-green-600 to-emerald-500' },
          { label: 'Notice Period', value: rules ? `${rules.notice_period_days} days` : '—', icon: '⏰', href: '/board/rules', color: 'from-violet-600 to-purple-500' },
          { label: 'Elections', value: '🗳️ Open', icon: '🗳️', href: '/board/elections', color: 'from-rose-600 to-pink-500' },
        ].map((s, i) => (
          <Link key={s.label} href={s.href}>
            <motion.div initial={{ opacity: 0, y: 15 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}
              className="glass rounded-2xl p-5 relative overflow-hidden hover:bg-white/5 transition-colors cursor-pointer">
              <div className={`absolute top-0 right-0 w-20 h-20 rounded-full bg-gradient-to-br ${s.color} opacity-10 blur-xl`} />
              <div className={`w-10 h-10 rounded-xl bg-gradient-to-br ${s.color} flex items-center justify-center text-lg mb-3`}>{s.icon}</div>
              <p className="text-white/50 text-xs font-medium">{s.label}</p>
              <p className="text-3xl font-black text-white mt-1">{loading ? '—' : s.value}</p>
            </motion.div>
          </Link>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="glass rounded-2xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-black text-white">Officers</h2>
            <Link href="/board/trustees" className="text-saffron-400 text-xs font-bold hover:underline">Manage trustees →</Link>
          </div>
          <div className="space-y-3">
            {(['CHAIR', 'TREASURER', 'SECRETARY'] as const).map(role => (
              <div key={role} className="flex items-center justify-between gap-3 p-3 rounded-xl bg-white/3 border border-white/5">
                <div>
                  <p className="text-white/60 text-xs font-bold uppercase tracking-widest">{role.toLowerCase()}</p>
                  {officersByRole[role].length > 0
                    ? officersByRole[role].map(t => <p key={t.id} className="text-white text-sm font-semibold">{t.full_name}</p>)
                    : <p className="text-white/30 text-sm italic">— Not appointed —</p>}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="glass rounded-2xl p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-black text-white">Upcoming Meetings</h2>
            <Link href="/board/meetings" className="text-saffron-400 text-xs font-bold hover:underline">All meetings →</Link>
          </div>
          {meetings.length === 0
            ? <p className="text-white/30 text-sm italic py-3">No upcoming meetings scheduled.</p>
            : (
              <div className="space-y-3">
                {meetings.slice(0, 5).map(m => (
                  <Link key={m.id} href={`/board/meetings`}>
                    <div className="p-3 rounded-xl bg-white/3 border border-white/5 hover:bg-white/5 cursor-pointer transition-colors">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-white text-sm font-bold">{m.title || `${m.meeting_type.replace(/_/g, ' ')} (${m.mode})`}</p>
                          <p className="text-white/50 text-xs mt-0.5">{fmtDate(m.scheduled_at)} · {m.mode}</p>
                        </div>
                        <span className="px-2 py-0.5 rounded-full text-xs font-bold border bg-amber-500/15 text-amber-300 border-amber-500/30 flex-shrink-0">
                          {m.status}
                        </span>
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
            )}
        </div>
      </div>

      <BoardManagementHub />
    </div>
  )
}

// ────────────────────────────────────────────────────────────────────
// Board Management hub — 6 collapsible groups mapping onto Charity
// Commission CC3: People, Meetings, Decisions, Governance, Risk &
// Compliance, Reporting. Each item links to the already-built page;
// we deliberately keep the existing URLs so bookmarks don't break.
// Items marked `comingSoon: true` get a dim "soon" badge and a
// disabled link.
// ────────────────────────────────────────────────────────────────────

interface NavItem {
  label:    string
  href:     string
  icon:     string
  comingSoon?: boolean
}

interface NavGroup {
  key:         string
  label:       string
  icon:        string
  description: string
  color:       string
  items:       NavItem[]
}

const BOARD_GROUPS: NavGroup[] = [
  {
    key: 'people', label: 'People', icon: '👥',
    description: 'Trustees, members, elections, succession',
    color: 'from-blue-600 to-indigo-500',
    items: [
      { label: 'Trustees',             icon: '👥', href: '/board/trustees' },
      { label: 'Members (CIO/CLG)',    icon: '🧾', href: '/members' },
      { label: 'Succession Planning',  icon: '🌱', href: '/succession' },
      { label: 'Elections',            icon: '🗳️', href: '/board/elections' },
      { label: 'Interests + Related',  icon: '⚠️', href: '/board/trustees' },
      { label: 'Induction + DBS',      icon: '📋', href: '/board/trustees' },
    ],
  },
  {
    key: 'meetings', label: 'Meetings', icon: '📅',
    description: 'Schedule, minutes, attendance, skills',
    color: 'from-green-600 to-emerald-500',
    items: [
      { label: 'All Meetings',         icon: '📅', href: '/board/meetings' },
      { label: 'Attendance',           icon: '📝', href: '/attendance' },
      { label: 'Skills Matrix',        icon: '🎯', href: '/skills-matrix' },
    ],
  },
  {
    key: 'decisions', label: 'Decisions', icon: '📜',
    description: 'Resolutions and formal delegations',
    color: 'from-saffron-500 to-amber-600',
    items: [
      { label: 'Resolutions',          icon: '📜', href: '/board/resolutions' },
      { label: 'Delegations',          icon: '🤝', href: '/delegations' },
    ],
  },
  {
    key: 'governance', label: 'Governance', icon: '⚖️',
    description: 'Rules, structure, conflicts',
    color: 'from-violet-600 to-purple-500',
    items: [
      { label: 'Rules (quorum, notice)', icon: '📐', href: '/board/rules' },
      { label: 'Structure (roles)',    icon: '🏛️', href: '/board/structure' },
      { label: 'Policies',             icon: '📄', href: '/policies' },
    ],
  },
  {
    key: 'risk', label: 'Risk & Compliance', icon: '🛡️',
    description: 'Risk register, SIR, compliance calendar, reserves',
    color: 'from-red-600 to-rose-500',
    items: [
      { label: 'Risk Register',        icon: '⚠️', href: '/risk-register' },
      { label: 'SIR Register',         icon: '🚨', href: '/sir' },
      { label: 'Compliance Calendar',  icon: '🗓️', href: '/compliance-calendar' },
      { label: 'Reserves',             icon: '🏦', href: '/reserves' },
    ],
  },
  {
    key: 'reporting', label: 'Reporting', icon: '📊',
    description: 'Annual report, audit log',
    color: 'from-teal-600 to-cyan-500',
    items: [
      { label: 'Annual Report',        icon: '📄', href: '/annual-report' },
      { label: 'Audit Log',            icon: '🗂️', href: '/audit' },
      { label: 'Compliance Report',    icon: '📊', href: '/compliance' },
    ],
  },
]

function BoardManagementHub() {
  const [open, setOpen] = useState<Record<string, boolean>>(() => {
    // Default: People + Meetings open, rest collapsed. 90% of day-to-day
    // trustee work lives in those two sections.
    if (typeof window === 'undefined') return { people: true, meetings: true }
    try {
      const raw = localStorage.getItem('shital_board_groups_open')
      if (raw) return JSON.parse(raw) as Record<string, boolean>
    } catch { /* ignore */ }
    return { people: true, meetings: true }
  })

  useEffect(() => {
    try { localStorage.setItem('shital_board_groups_open', JSON.stringify(open)) }
    catch { /* ignore */ }
  }, [open])

  return (
    <div className="glass rounded-2xl p-5">
      <div className="flex items-center justify-between mb-4">
        <h2 className="font-black text-white text-lg">📋 Board Management</h2>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setOpen(Object.fromEntries(BOARD_GROUPS.map(g => [g.key, true])))}
            className="text-xs text-white/60 hover:text-white underline">Expand all</button>
          <span className="text-white/30 text-xs">·</span>
          <button
            type="button"
            onClick={() => setOpen({})}
            className="text-xs text-white/60 hover:text-white underline">Collapse all</button>
        </div>
      </div>
      <div className="space-y-2">
        {BOARD_GROUPS.map(g => {
          const isOpen = !!open[g.key]
          return (
            <div key={g.key} className="rounded-2xl border border-white/10 bg-white/3 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpen(p => ({ ...p, [g.key]: !p[g.key] }))}
                className="w-full flex items-center justify-between gap-3 p-3 hover:bg-white/5 transition-colors text-left">
                <div className="flex items-center gap-3 min-w-0">
                  <div className={`w-9 h-9 rounded-xl bg-gradient-to-br ${g.color} flex items-center justify-center text-base shrink-0`}>
                    {g.icon}
                  </div>
                  <div className="min-w-0">
                    <p className="font-black text-white text-sm">{g.label}</p>
                    <p className="text-white/40 text-xs truncate">{g.description}</p>
                  </div>
                </div>
                <span className={`text-white/40 text-sm transition-transform ${isOpen ? 'rotate-90' : ''}`}>›</span>
              </button>
              {isOpen && (
                <div className="px-3 pb-3 pt-1 grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {g.items.map(it => it.comingSoon ? (
                    <div key={it.label}
                      className="flex items-center gap-2 rounded-lg border border-white/5 bg-white/3 px-3 py-2 opacity-40">
                      <span className="text-sm">{it.icon}</span>
                      <span className="text-white text-xs font-semibold flex-1 truncate">{it.label}</span>
                      <span className="text-[9px] uppercase text-white/50 font-bold tracking-wide">soon</span>
                    </div>
                  ) : (
                    <Link key={it.label} href={it.href}
                      className="flex items-center gap-2 rounded-lg border border-white/10 bg-white/3 px-3 py-2 hover:bg-white/5 hover:border-saffron-400/40 transition-colors">
                      <span className="text-sm">{it.icon}</span>
                      <span className="text-white text-xs font-semibold flex-1 truncate">{it.label}</span>
                      <span className="text-saffron-400/80 text-xs">›</span>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
