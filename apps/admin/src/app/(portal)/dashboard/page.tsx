'use client'
import { useState, useEffect } from 'react'
import { motion } from 'framer-motion'
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts'
import { apiFetch } from '@/lib/api'

interface Stats {
  total_items: number
  live_items: number
  total_orders: number
  completed_orders: number
  today_orders: number
  total_revenue: number
  total_employees: number
  monthly_revenue: { month: string; amount: number }[]
  recent_orders: {
    reference: string
    customer_name: string | null
    total_amount: number
    status: string
    created_at: string
  }[]
}

// ── Monthly-giving Stripe health widget ─────────────────────────────────────
// Lives under the top stat row. Polls /admin/giving/stripe-diagnostic every
// 60 s so the operator sees how many Checkout sessions Stripe created,
// how many were paid, and whether any paid session is still orphan in our
// DB (which would mean the self-heal loop has something left to fix). Same
// numbers the yellow banner on the Monthly Giving page shows — just surfaced
// on the home screen so nobody has to hunt for them.
interface StripeHealth {
  stripe_api_key_present: boolean
  stripe_session_count?: number
  stripe_session_breakdown?: Record<string, number>
  paid_sessions_with_rgs?: number
  paid_but_unlinked?: { rgs_id: string; reason: string }[]
  verdict?: string
  days_window?: number
}

function fmt(n: number) {
  return `£${n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function timeAgo(iso: string) {
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000)
  if (diff < 60) return `${diff}s ago`
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)} hr ago`
  return `${Math.floor(diff / 86400)} day ago`
}

export default function DashboardPage() {
  const [stats, setStats] = useState<Stats | null>(null)
  const [loading, setLoading] = useState(true)
  const [health, setHealth] = useState<StripeHealth | null>(null)
  const [healthErr, setHealthErr] = useState<string>('')

  useEffect(() => {
    apiFetch<Stats>('/admin/stats')
      .then(setStats)
      .catch(() => setStats(null))
      .finally(() => setLoading(false))
  }, [])

  // Monthly-giving health poll — initial fetch + every 60 s thereafter.
  // Non-blocking: if the endpoint errors (rare), we show the error without
  // taking down the rest of the dashboard.
  useEffect(() => {
    let alive = true
    async function tick() {
      try {
        const r = await apiFetch<StripeHealth>('/admin/giving/stripe-diagnostic?days=30')
        if (alive) { setHealth(r); setHealthErr('') }
      } catch (e: unknown) {
        if (alive) setHealthErr(e instanceof Error ? e.message : 'Could not load health')
      }
    }
    tick()
    const iv = setInterval(tick, 60_000)
    return () => { alive = false; clearInterval(iv) }
  }, [])

  const now = new Date()
  const hour = now.getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'

  const statCards = stats
    ? [
        {
          // Operator: 'should only [count what] we received, not include
          // failed or other reasons'. The sub-line now reads the
          // completed-order count so it's obvious which denominator
          // produced this number. 'XYZ of N' makes the exclusion visible.
          label: 'Total Revenue',
          value: fmt(stats.total_revenue),
          sub: `${stats.completed_orders.toLocaleString('en-GB')} of ${stats.total_orders.toLocaleString('en-GB')} orders settled`,
          icon: '💰',
          color: 'from-amber-600 to-orange-500',
        },
        {
          label: "Today's Orders",
          value: String(stats.today_orders),
          sub: `${stats.total_orders} all time`,
          icon: '🧾',
          color: 'from-blue-600 to-indigo-500',
        },
        {
          label: 'Live Catalog Items',
          value: String(stats.live_items),
          sub: `${stats.total_items} total items`,
          icon: '📦',
          color: 'from-green-600 to-emerald-500',
        },
        {
          label: 'Employees',
          value: String(stats.total_employees || '—'),
          sub: 'Active staff',
          icon: '👥',
          color: 'from-purple-600 to-violet-500',
        },
      ]
    : []

  return (
    <div className="space-y-8 animate-fade-in">
      <div>
        <h1 className="text-3xl font-black text-white">{greeting} 🙏</h1>
        <p className="text-white/40 mt-1">Here&apos;s what&apos;s happening at Shital today</p>
      </div>

      <MyTasksPanel />

      {loading ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-5">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="glass rounded-2xl p-6 animate-pulse h-36" />
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-5">
          {statCards.map((stat, i) => (
            <motion.div
              key={stat.label}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: i * 0.07 }}
              className="glass rounded-2xl p-6 stat-card relative overflow-hidden"
            >
              <div className={`absolute top-0 right-0 w-24 h-24 rounded-full bg-gradient-to-br ${stat.color} opacity-10 blur-2xl`} />
              <div className={`w-11 h-11 rounded-2xl bg-gradient-to-br ${stat.color} flex items-center justify-center text-xl mb-4 shadow-lg`}>
                {stat.icon}
              </div>
              <p className="text-white/50 text-sm font-medium mb-1">{stat.label}</p>
              <p className="text-3xl font-black text-white mb-2">{stat.value}</p>
              <p className="text-white/30 text-xs">{stat.sub}</p>
            </motion.div>
          ))}
        </div>
      )}

      {/* ── Monthly-giving Stripe health (live from /admin/giving/stripe-diagnostic) ── */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.25 }}
        className="glass rounded-2xl p-6"
      >
        <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
          <div>
            <h2 className="text-white font-bold text-lg">Monthly Giving — Stripe Health</h2>
            <p className="text-white/40 text-sm">
              Live from Stripe · last {health?.days_window ?? 30} days · refreshes every 60 s
            </p>
          </div>
          <a href="/recurring-giving" className="text-saffron-400 text-sm hover:text-saffron-300 transition-colors">
            Manage subscriptions →
          </a>
        </div>

        {!health && !healthErr && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {[...Array(4)].map((_, i) => (
              <div key={i} className="rounded-xl bg-white/5 animate-pulse h-24" />
            ))}
          </div>
        )}

        {healthErr && (
          <p className="text-sm text-red-400 py-6 text-center">
            Could not load Stripe health — {healthErr}
          </p>
        )}

        {health && !health.stripe_api_key_present && (
          <p className="text-sm text-amber-400 py-6 text-center">
            ⚠ STRIPE_SECRET_KEY not readable by the backend — set it in Admin → System Ops → API Keys.
          </p>
        )}

        {health && health.stripe_api_key_present && (
          <>
            {/* Four tiles: total sessions, paid, abandoned, orphans. Colours
                make the health status readable at a glance — green when
                orphans == 0, amber when > 0 (self-heal has work to do). */}
            {(() => {
              const sessions   = health.stripe_session_count ?? 0
              const paid       = health.paid_sessions_with_rgs ?? 0
              const abandoned  = Math.max(0, sessions - paid)
              const orphans    = (health.paid_but_unlinked ?? []).length
              const orphansOk  = orphans === 0
              const tiles = [
                { label: 'Checkout sessions', value: sessions,  icon: '🛒', color: 'from-blue-600 to-indigo-500',
                  sub: 'Opened by donors' },
                { label: 'Paid',              value: paid,      icon: '✅', color: 'from-green-600 to-emerald-500',
                  sub: 'Stripe charged the card' },
                { label: 'Abandoned',         value: abandoned, icon: '⏸',  color: 'from-slate-600 to-slate-500',
                  sub: 'Donor closed before paying' },
                { label: 'Orphan (unlinked)', value: orphans,   icon: orphansOk ? '🟢' : '⚠',
                  color: orphansOk ? 'from-green-600 to-emerald-500' : 'from-amber-600 to-orange-500',
                  sub: orphansOk ? 'All paid sessions linked' : 'Self-heal will fix within 60 s' },
              ]
              return (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {tiles.map((t) => (
                    <div key={t.label}
                      className="rounded-xl p-4 relative overflow-hidden border border-white/5"
                      style={{ background: 'rgba(255,255,255,0.03)' }}>
                      <div className={`absolute top-0 right-0 w-16 h-16 rounded-full bg-gradient-to-br ${t.color} opacity-10 blur-xl`} />
                      <div className={`w-9 h-9 rounded-xl bg-gradient-to-br ${t.color} flex items-center justify-center text-base mb-2 shadow`}>
                        {t.icon}
                      </div>
                      <p className="text-white/50 text-xs font-medium">{t.label}</p>
                      <p className="text-2xl font-black text-white">{t.value}</p>
                      <p className="text-white/30 text-[11px]">{t.sub}</p>
                    </div>
                  ))}
                </div>
              )
            })()}

            {/* Verdict line from the backend — plain English, same as the
                banner on the Monthly Giving page. */}
            {health.verdict && (
              <p className="text-xs text-white/60 mt-4 leading-relaxed">
                <span className="font-semibold text-saffron-400">Verdict:</span> {health.verdict}
              </p>
            )}
          </>
        )}
      </motion.div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-5">
        {/* Revenue chart */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.3 }}
          className="col-span-2 glass rounded-2xl p-6"
        >
          <div className="flex items-center justify-between mb-6">
            <div>
              <h2 className="text-white font-bold text-lg">Donation Revenue</h2>
              <p className="text-white/40 text-sm">Last 12 months — live from database</p>
            </div>
          </div>
          {stats?.monthly_revenue && stats.monthly_revenue.length > 0 ? (
            <ResponsiveContainer width="100%" height={200}>
              <AreaChart data={stats.monthly_revenue}>
                <defs>
                  <linearGradient id="donGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#FF9933" stopOpacity={0.3} />
                    <stop offset="100%" stopColor="#FF9933" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <XAxis dataKey="month" tick={{ fill: 'rgba(255,255,255,0.3)', fontSize: 11 }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fill: 'rgba(255,255,255,0.3)', fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={(v) => `£${(v / 1000).toFixed(0)}k`} />
                <Tooltip
                  contentStyle={{ background: '#1a0a00', border: '1px solid rgba(255,153,51,0.2)', borderRadius: '12px', color: '#fff' }}
                  formatter={(v: number) => [`£${v.toLocaleString()}`, 'Revenue']}
                />
                <Area type="monotone" dataKey="amount" stroke="#FF9933" strokeWidth={2} fill="url(#donGrad)" />
              </AreaChart>
            </ResponsiveContainer>
          ) : (
            <div className="h-[200px] flex items-center justify-center text-white/30">
              <div className="text-center">
                <p className="text-4xl mb-2">📊</p>
                <p className="text-sm">No revenue data yet — process orders to see the chart</p>
              </div>
            </div>
          )}
        </motion.div>

        {/* Quick links */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.35 }}
          className="glass rounded-2xl p-6"
        >
          <h2 className="text-white font-bold text-lg mb-4">Quick Actions</h2>
          <div className="space-y-2">
            {[
              { href: '/kiosk/items', icon: '📦', label: 'Manage Catalog Items' },
              { href: '/kiosk/orders', icon: '🧾', label: 'View Kiosk Orders' },
              { href: '/kiosk/services', icon: '🛕', label: 'Manage Services' },
              { href: '/settings/users', icon: '🔐', label: 'Users & Roles' },
              { href: '/finance', icon: '💰', label: 'Finance Accounts' },
              { href: '/hr', icon: '👥', label: 'HR Employees' },
              { href: 'https://service.shital.org.uk', icon: '🙏', label: 'Service Portal (Donations)' },
            ].map((link) => (
              <a key={link.href} href={link.href}
                target={link.href.startsWith('http') ? '_blank' : undefined}
                rel={link.href.startsWith('http') ? 'noopener noreferrer' : undefined}
                className="flex items-center gap-3 p-3 rounded-xl hover:bg-white/5 transition-all group">
                <span className="text-xl">{link.icon}</span>
                <span className="text-white/70 text-sm font-medium group-hover:text-white transition-colors">{link.label}</span>
                <span className="ml-auto text-white/20 group-hover:text-saffron-400 transition-colors">→</span>
              </a>
            ))}
          </div>
        </motion.div>
      </div>

      {/* Recent orders */}
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.4 }}
        className="glass rounded-2xl p-6"
      >
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-white font-bold text-lg">Recent Orders</h2>
          <a href="/kiosk/orders" className="text-saffron-400 text-sm hover:text-saffron-300 transition-colors">View all →</a>
        </div>
        {stats?.recent_orders && stats.recent_orders.length > 0 ? (
          <div className="space-y-2">
            {stats.recent_orders.map((order) => (
              <div key={order.reference} className="flex items-center gap-4 p-3 rounded-xl hover:bg-white/5 transition-all">
                <div className="w-10 h-10 rounded-full bg-saffron-gradient flex items-center justify-center text-white text-xs font-bold flex-shrink-0">
                  {(order.customer_name || '?').slice(0, 2).toUpperCase()}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-white font-semibold text-sm">{order.customer_name || 'Anonymous'}</p>
                  <p className="text-white/40 text-xs font-mono">{order.reference}</p>
                </div>
                <div className="text-right">
                  <p className="text-saffron-400 font-bold text-sm">{fmt(order.total_amount)}</p>
                  <p className="text-white/30 text-xs">{timeAgo(order.created_at)}</p>
                </div>
                <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                  order.status === 'PAID' ? 'bg-green-500/20 text-green-400' :
                  order.status === 'PENDING' ? 'bg-yellow-500/20 text-yellow-400' :
                  'bg-white/10 text-white/40'}`}>
                  {order.status}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-center py-8 text-white/30">
            <p className="text-3xl mb-2">🧾</p>
            <p className="text-sm">No orders yet — kiosk transactions will appear here</p>
          </div>
        )}
      </motion.div>
    </div>
  )
}


// ─── My Tasks panel ──────────────────────────────────────────────────────
// Pulls /admin/me/tasks and groups by kind. Chips filter the list.
// Click a row → navigate to the entity's page.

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

function MyTasksPanel() {
  const [items, setItems] = useState<MyTask[]>([])
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<string>('ALL')

  useEffect(() => {
    let alive = true
    apiFetch<{ items: MyTask[]; counts: Record<string, number>; total: number }>('/admin/me/tasks')
      .then(r => { if (alive) { setItems(r.items || []); setCounts(r.counts || {}) } })
      .catch(() => {})
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [])

  const filtered = filter === 'ALL' ? items : items.filter(i => i.kind === filter)
  const total = items.length

  return (
    <section className="glass rounded-2xl p-5">
      <div className="flex items-center justify-between gap-3 mb-3">
        <div>
          <h2 className="text-white font-black text-lg">📌 My tasks</h2>
          <p className="text-white/40 text-xs">Votes you need to cast, drafts to finish, deferred items to decide on.</p>
        </div>
        <span className="text-white/50 text-xs font-bold">{total} task{total === 1 ? '' : 's'}</span>
      </div>

      {loading ? (
        <p className="text-white/40 text-sm italic">Loading…</p>
      ) : total === 0 ? (
        <p className="text-white/40 text-sm italic">Nothing waiting on you — enjoy. 🌿</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5 mb-3 text-[11px]">
            <button onClick={() => setFilter('ALL')}
              className={`px-2.5 py-1 rounded-full border ${filter === 'ALL'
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
                  className={`px-2.5 py-1 rounded-full border ${filter === k
                    ? `${meta.color} font-bold`
                    : 'border-white/10 text-white/60 hover:bg-white/5'}`}>
                  {meta.icon} {meta.label} ({n})
                </button>
              )
            })}
          </div>
          <ul className="space-y-1.5">
            {filtered.map(t => {
              const meta = KIND_META[t.kind] || { label: t.kind, icon: '•', color: 'bg-white/5 text-white/60 border-white/10' }
              return (
                <li key={`${t.kind}:${t.entity_id}`}>
                  <a href={t.href}
                    className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/3 px-3 py-2 hover:bg-white/8 transition">
                    <span className="text-lg">{meta.icon}</span>
                    <div className="flex-1 min-w-0">
                      <p className="text-white text-sm font-bold truncate">{t.title}</p>
                      <p className="text-white/50 text-[11px] truncate">{t.sub}</p>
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
    </section>
  )
}
