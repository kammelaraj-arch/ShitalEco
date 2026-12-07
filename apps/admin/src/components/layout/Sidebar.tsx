'use client'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { useState, useEffect } from 'react'
import { motion } from 'framer-motion'
import { clsx } from 'clsx'
import { useBranding } from '@/lib/branding'
import { useKeyboardEnabled } from '@/components/ui/AdminKeyboard'

interface NavItem { href: string; icon: string; label: string; external?: boolean }
interface NavSection { label: string; items: NavItem[] }

const NAV_SECTIONS: NavSection[] = [
  {
    label: 'Overview',
    items: [
      { href: '/dashboard',         icon: '🏗️', label: 'Dashboard' },
      { href: '/my-tasks',          icon: '📌', label: 'My Tasks' },
      { href: '/ai',                icon: '🧠', label: 'Digital Brain' },
      { href: '/ai/inbox',          icon: '📥', label: 'AI Inbox' },
      { href: '/ai/functions',      icon: '⚙️', label: 'Function Registry' },
    ],
  },
  {
    label: 'Finance',
    items: [
      { href: '/finance',                 icon: '💰', label: 'Accounts' },
      { href: '/finance/accounts',        icon: '🏦', label: 'Accounts (Bank / Safe / Hundi)' },
      { href: '/finance/invoices',        icon: '🧾', label: 'Invoices & Supplier Docs' },
      { href: '/finance/transactions',    icon: '💳', label: 'Transactions (Stripe + SumUp)' },
      { href: '/finance/donor-wall',      icon: '🏛', label: 'Donor Wall (Future Legacy)' },
      { href: '/finance/incoming-funds',  icon: '💸', label: 'Incoming Funds' },
      { href: '/finance/reimbursements',  icon: '🧾', label: 'Reimbursements' },
      { href: '/finance/purchase-orders',   icon: '📦', label: 'Purchase Orders' },
      { href: '/finance/purchase-invoices', icon: '🧾', label: 'Bills (Purchase Invoices)' },
      { href: '/finance/sales-invoices',    icon: '💷', label: 'Sales Invoices (hall hire / fees)' },
      { href: '/finance/journal',         icon: '📒', label: 'Journal' },
      { href: '/finance/projects',        icon: '🏗', label: 'Project Costing' },
      { href: '/finance/reports',         icon: '📈', label: 'Reports' },
      { href: '/finance/recurring',       icon: '🔄', label: 'Recurring Payments' },
      { href: '/finance/hosting',         icon: '🖥️', label: 'Hosting Costs' },
      { href: '/recurring-giving',  icon: '💝', label: 'Monthly Giving' },
      { href: '/recurring-giving?tab=tiers', icon: '🎚️', label: 'Monthly Giving Tiers' },
      { href: '/donations',         icon: '🙏', label: 'Donations' },
      { href: '/gift-aid',          icon: '🇬🇧', label: 'Gift Aid' },
      { href: '/budgets',           icon: '📊', label: 'Budgets' },
      { href: '/bank-accounts',     icon: '🏦', label: 'Bank & Cash' },
    ],
  },
  {
    label: 'People',
    items: [
      { href: '/hr',                icon: '👥', label: 'Employees' },
      { href: '/hr/leave',          icon: '🌴', label: 'Leave' },
      { href: '/hr/timesheets',     icon: '⏱️', label: 'Timesheets' },
      { href: '/attendance',        icon: '🕐', label: 'Attendance (Check-in)' },
      { href: '/activities',        icon: '📋', label: 'Activities' },
      { href: '/hr/alerts',         icon: '🚨', label: 'HR Alerts' },
      { href: '/payroll',           icon: '💷', label: 'Payroll' },
      { href: '/volunteers',        icon: '🤝', label: 'Volunteers' },
      { href: '/seva',              icon: '🪔', label: 'Seva Shifts' },
      { href: '/volunteers/reference-requests', icon: '📨', label: 'Reference Requests' },
    ],
  },
  {
    label: 'Operations',
    items: [
      { href: '/assets',            icon: '🏗️', label: 'Assets' },
      { href: '/key-register',      icon: '🔐', label: 'Key Register' },
      { href: '/bookings',          icon: '📅', label: 'Bookings' },
      { href: '/documents',         icon: '📁', label: 'Documents' },
      { href: '/media',             icon: '🖼️', label: 'Image Library' },
      { href: '/broadcast',         icon: '📺', label: 'TV Channel' },
    ],
  },
  {
    label: 'Governance',
    items: [
      { href: '/compliance',        icon: '⚖️', label: 'Compliance' },
      { href: '/compliance/daily',  icon: '📋', label: 'Daily Checklist' },
      { href: '/audit',             icon: '🔍', label: 'Audit Log' },
      { href: '/board',             icon: '🏛️', label: 'Board & Resolutions' },
      { href: '/board/structure',   icon: '🗂️', label: 'Org Structure' },
      { href: '/board/trustees',    icon: '👤', label: 'Trustees' },
      { href: '/board/meetings',    icon: '📅', label: 'Meetings' },
      { href: '/board/resolutions', icon: '📜', label: 'Resolutions & Voting' },
      { href: '/board/elections',   icon: '🗳️', label: 'Elections (Chair, officers)' },
      { href: '/board/rules',       icon: '📐', label: 'Governing Rules' },
      { href: '/risk-register',     icon: '🛡️', label: 'Risk Register' },
      { href: '/policies',          icon: '📑', label: 'Policies' },
      { href: '/reserves',          icon: '💷', label: 'Reserves (CC19)' },
      { href: '/delegations',       icon: '🗝️', label: 'Delegations' },
      { href: '/skills-matrix',     icon: '🧩', label: 'Skills Matrix' },
      { href: '/annual-report',     icon: '📅', label: 'Annual Report (TAR)' },
      { href: '/sir',               icon: '🚨', label: 'Serious Incidents (CC28)' },
      { href: '/compliance-calendar', icon: '📆', label: 'Compliance Calendar' },
      { href: '/succession',        icon: '🧭', label: 'Succession' },
      { href: '/members',           icon: '🧑‍🤝‍🧑', label: 'Members' },
    ],
  },
  {
    label: 'CRM',
    items: [
      { href: '/accounts',   icon: '🏢', label: 'Accounts' },
      { href: '/contacts',   icon: '👤', label: 'Contacts' },
      { href: '/addresses',  icon: '📍', label: 'Addresses' },
    ],
  },
  {
    label: 'Kiosk',
    items: [
      { href: '/kiosk/projects',     icon: '🏗️', label: 'Projects' },
      { href: '/kiosk/services',     icon: '🛕', label: 'Services' },
      { href: '/kiosk/items',        icon: '📦', label: 'Catalog Items' },
      { href: '/kiosk/orders',       icon: '🧾', label: 'Orders' },
      { href: '/kiosk/order-items',  icon: '🛒', label: 'Order Items' },
      { href: '/kiosk/receipt-test', icon: '🖨️', label: 'Receipt Printer Test' },
      { href: '/devices',            icon: '🖥️', label: 'Devices' },
      { href: '/menu-profiles',      icon: '🗂️', label: 'Menu Profiles' },
      { href: '/terminal-devices',   icon: '💳', label: 'Card Readers' },
    ],
  },
  {
    label: 'Smart Screen',
    items: [
      { href: '/screen',            icon: '📺', label: 'Screen Profiles' },
      { href: '/screen/content',    icon: '🎬', label: 'Content Library' },
      { href: '/screen/playlists',  icon: '▶️', label: 'Playlists' },
    ],
  },
  {
    label: 'Portals',
    items: [
      { href: 'https://service.shital.org.uk', icon: '🙏', label: 'Service Portal', external: true },
      { href: 'https://kiosk.shital.org.uk',   icon: '🖥️', label: 'Kiosk',          external: true },
      { href: 'https://screen.shital.org.uk',  icon: '📺', label: 'Smart Screen',   external: true },
    ],
  },
  {
    label: 'System',
    items: [
      { href: '/settings/branding',         icon: '🎨', label: 'Branding' },
      { href: '/settings/email-templates',  icon: '📧', label: 'Email Templates' },
      { href: '/settings/sent-emails',      icon: '📨', label: 'Sent Emails' },
      { href: '/downloads',                 icon: '📥', label: 'Software Downloads' },
      { href: '/help/glossary',             icon: '📖', label: 'Glossary' },
      { href: '/settings/volunteer-form',   icon: '✍️', label: 'Volunteer Form Text' },
      { href: '/settings/branches',         icon: '🌿', label: 'Branches' },
      { href: '/settings/nominal-codes',    icon: '📚', label: 'Nominal Codes' },
      { href: '/settings/users',            icon: '🔐', label: 'Users & Roles' },
      { href: '/settings/azure-ad',         icon: '🔷', label: 'Azure AD / SSO' },
      { href: '/settings/address-lookup',   icon: '📮', label: 'Address Lookup' },
      { href: '/settings/app-permissions',    icon: '🗂️', label: 'App Permissions' },
      { href: '/settings/app-access',         icon: '🎫', label: 'App Access (per user)' },
      { href: '/settings/api-keys',         icon: '🔑', label: 'API Keys' },
      { href: '/settings/azure-backup',       icon: '☁️', label: 'Azure Backups' },
      { href: '/settings/system/audit',       icon: '📜', label: 'Audit Log' },
      { href: '/settings/system/ops',         icon: '🛠️', label: 'System Ops' },
      { href: '/settings/system',             icon: '🛡️', label: 'System & Backups' },
    ],
  },
]

interface SidebarProps {
  open?: boolean
  onClose?: () => void
}

export function Sidebar({ open = true, onClose }: SidebarProps) {
  const pathname = usePathname()
  const router = useRouter()
  const { branding } = useBranding()
  const { enabled: kbEnabled, setEnabled: setKbEnabled } = useKeyboardEnabled()
  const [user, setUser] = useState<{ name?: string; role?: string } | null>(null)

  useEffect(() => {
    try {
      const raw = localStorage.getItem('shital_user')
      if (raw) setUser(JSON.parse(raw))
    } catch { /* ignore */ }
  }, [])

  function handleLogout() {
    localStorage.removeItem('shital_access_token')
    localStorage.removeItem('shital_refresh_token')
    localStorage.removeItem('shital_user')
    document.cookie = 'shital_token=; path=/; max-age=0'
    router.push('/login')
  }

  const displayName = user?.name || 'Admin User'
  const displayRole = user?.role || 'SUPER_ADMIN'
  const initials = displayName.slice(0, 1).toUpperCase()

  return (
    <aside
      className={clsx(
        'w-64 h-screen flex-shrink-0 flex flex-col',
        // Desktop: sticky in flow; Mobile: fixed overlay with slide transition
        'fixed md:sticky top-0 left-0 z-50 md:z-auto',
        'transition-transform duration-300 ease-in-out',
        open ? 'translate-x-0' : '-translate-x-full md:translate-x-0',
      )}
      style={{
        background: 'linear-gradient(180deg,#180a0a 0%,#0d0404 100%)',
        borderRight: '1px solid rgba(185,28,28,0.2)',
      }}
    >
      {/* Logo / Brand */}
      <div
        className="px-5 py-5 flex-shrink-0 flex items-center gap-3"
        style={{ borderBottom: '1px solid rgba(185,28,28,0.15)' }}
      >
        {branding.logoUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={branding.logoUrl}
            alt={branding.orgName}
            className="h-10 w-10 rounded-xl object-contain flex-shrink-0"
            style={{ background: 'rgba(185,28,28,0.15)', padding: '2px' }}
            onError={e => { (e.currentTarget as HTMLImageElement).style.display = 'none' }}
          />
        ) : (
          <div
            className="w-10 h-10 rounded-xl flex items-center justify-center text-white text-xl flex-shrink-0"
            style={{ background: 'linear-gradient(135deg,#B91C1C,#7f1010)' }}
          >
            🛕
          </div>
        )}
        <div className="min-w-0 flex-1">
          <p className="text-white font-black text-base leading-none truncate">{branding.orgName}</p>
          <p className="text-white/40 text-xs mt-0.5">{branding.orgSubtitle}</p>
        </div>
        {/* Mobile close button */}
        <button
          className="md:hidden w-7 h-7 rounded-full flex items-center justify-center text-white/40 hover:text-white transition-colors flex-shrink-0"
          style={{ background: 'rgba(255,255,255,0.06)' }}
          onClick={onClose}
          aria-label="Close menu"
        >
          ✕
        </button>
      </div>

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto py-4 px-3">
        {NAV_SECTIONS.map((section) => (
          <div key={section.label} className="mb-5">
            <p className="text-white/20 text-[10px] font-semibold uppercase tracking-widest px-3 mb-1.5">
              {section.label}
            </p>
            <ul className="space-y-0.5">
              {section.items.map((item) => {
                const isActive = !item.external && (pathname === item.href || pathname.startsWith(item.href + '/'))
                const inner = (
                  <motion.div
                    whileHover={{ x: 2 }}
                    whileTap={{ scale: 0.98 }}
                    className={clsx(
                      'flex items-center gap-3 px-3 py-2.5 rounded-xl transition-all',
                      isActive ? 'text-white' : 'text-white/45 hover:text-white/80 hover:bg-white/5'
                    )}
                    style={isActive ? {
                      background: 'rgba(185,28,28,0.18)',
                      border: '1px solid rgba(185,28,28,0.28)',
                    } : {}}
                  >
                    <span className="text-lg leading-none">{item.icon}</span>
                    <span className="font-medium text-sm flex-1">{item.label}</span>
                    {isActive && (
                      <div className="w-1.5 h-1.5 rounded-full flex-shrink-0" style={{ background: '#E01010' }} />
                    )}
                    {item.external && (
                      <span className="text-white/20 text-xs">↗</span>
                    )}
                  </motion.div>
                )
                return (
                  <li key={item.href}>
                    {item.external ? (
                      <a href={item.href} target="_blank" rel="noopener noreferrer">{inner}</a>
                    ) : (
                      <Link href={item.href}>{inner}</Link>
                    )}
                  </li>
                )
              })}
            </ul>
          </div>
        ))}
      </nav>

      {/* On-screen keyboard toggle */}
      <div className="px-4 py-2 flex-shrink-0" style={{ borderTop: '1px solid rgba(185,28,28,0.10)' }}>
        <button
          onClick={() => setKbEnabled(!kbEnabled)}
          className="w-full flex items-center gap-3 px-3 py-2 rounded-xl transition-all"
          style={{
            background: kbEnabled ? 'rgba(185,28,28,0.15)' : 'rgba(255,255,255,0.04)',
            border: `1px solid ${kbEnabled ? 'rgba(185,28,28,0.3)' : 'rgba(255,255,255,0.06)'}`,
          }}
          title={kbEnabled ? 'Disable on-screen keyboard' : 'Enable on-screen keyboard'}
        >
          <span className="text-base leading-none">{kbEnabled ? '⌨️' : '🖱️'}</span>
          <span className="flex-1 text-left text-xs font-medium" style={{ color: kbEnabled ? '#f87171' : 'rgba(255,255,255,0.35)' }}>
            On-screen keyboard
          </span>
          <span
            className="text-[10px] font-bold px-1.5 py-0.5 rounded"
            style={{
              background: kbEnabled ? 'rgba(185,28,28,0.3)' : 'rgba(255,255,255,0.08)',
              color: kbEnabled ? '#fca5a5' : 'rgba(255,255,255,0.3)',
            }}
          >
            {kbEnabled ? 'ON' : 'OFF'}
          </span>
        </button>
      </div>

      {/* User profile footer */}
      <div className="px-4 py-4 flex-shrink-0" style={{ borderTop: '1px solid rgba(185,28,28,0.15)' }}>
        <div className="flex items-center gap-3 px-2">
          <Link
            href="/my-profile"
            className="flex items-center gap-3 flex-1 min-w-0 group"
            title="Edit my profile"
          >
            <div
              className="w-9 h-9 rounded-full flex items-center justify-center text-sm font-black text-white flex-shrink-0 group-hover:ring-2 group-hover:ring-amber-500/50 transition-all"
              style={{ background: 'linear-gradient(135deg,#B91C1C,#7f1010)' }}
            >
              {initials}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-white text-sm font-semibold truncate group-hover:text-amber-200 transition-colors">{displayName}</p>
              <p className="text-white/30 text-xs truncate">{displayRole}</p>
            </div>
          </Link>
          <Link href="/settings/branding" className="text-white/30 hover:text-white/60 text-sm transition-colors" title="Branding Settings">
            🎨
          </Link>
          <button
            onClick={handleLogout}
            className="text-white/30 hover:text-red-400 text-sm transition-colors"
            title="Sign out"
          >
            ⏏
          </button>
        </div>
      </div>
    </aside>
  )
}
