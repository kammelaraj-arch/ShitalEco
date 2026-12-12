'use client'
import { useState, useEffect, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { apiFetch } from '@/lib/api'
import { BranchSelect, SearchSelect } from '@/components/ui/SearchSelect'
import { DeviceOnboardingWizard } from '@/components/DeviceOnboardingWizard'

// ── Types ─────────────────────────────────────────────────────────────────────
type KioskThemeId = 'lotus' | 'saffron' | 'royal' | 'peacock' | 'jasmine' | 'crimson'

interface KioskDevice {
  id: string
  name: string
  description: string
  device_type: 'KIOSK' | 'QUICK_DONATION' | 'SMART_DISPLAY'
  branch_id: string
  location: string
  latitude: number | null
  longitude: number | null
  status: 'ACTIVE' | 'INACTIVE' | 'MAINTENANCE'
  screen_profile_id: string | null
  peak_start: string
  peak_end: string
  off_peak_playlist_id: string | null
  default_donate_amount: number
  card_reader_id: string | null
  serial_number: string
  ip_address: string
  device_token: string
  // 4-digit PIN auto-generated at create time; printed on the back of
  // the physical kiosk. Required to re-pair a reader to this kiosk.
  pairing_pin: string
  profile_version: number
  last_seen_at: string | null
  notes: string
  kiosk_theme: KioskThemeId
  org_name: string
  org_logo_url: string
  device_username: string | null
  donate_title?: string
  monthly_giving_text?: string
  monthly_giving_amount?: number
  confirmation_text?: string
  bg_color?: string
  show_monthly_giving: boolean
  enable_gift_aid: boolean
  tap_and_go: boolean
  menu_profile_id: string | null
  menu_options?: { test_print?: boolean; theme_cycle?: boolean; refresh?: boolean; admin?: boolean }
  // Project donation mode (per-device): 'quick' keeps today's amount tiles
  // unchanged; 'project' renders a 9-tile category grid on the kiosk.
  donation_mode?: 'quick' | 'project'
  linked_project_ids?: string[]
  gupt_daan_enabled?: boolean
  enabled_tiles?: string[]
  tier_profile_id?: string | null
  created_at: string
  updated_at: string
}

interface TierProfile {
  id: string
  name: string
  branch_id: string | null
  device_count: number
}

interface MenuProfile {
  id: string
  app_id: string
  name: string
  description: string
  is_default: boolean
  item_count: number
}

const KIOSK_THEMES: { id: KioskThemeId; name: string; emoji: string; bg: string; accent: string }[] = [
  { id: 'lotus',   name: 'Lotus Light',    emoji: '🪷', bg: '#FFF3E0', accent: '#FF9933' },
  { id: 'saffron', name: 'Saffron Temple', emoji: '🪔', bg: '#1C0000', accent: '#FF9933' },
  { id: 'royal',   name: 'Royal Gold',     emoji: '👑', bg: '#0D0D2B', accent: '#FFD700' },
  { id: 'peacock', name: 'Peacock Blue',   emoji: '🦚', bg: '#003333', accent: '#4DD0E1' },
  { id: 'jasmine', name: 'Jasmine Breeze', emoji: '🌸', bg: '#FFF8E1', accent: '#FF8F00' },
  { id: 'crimson', name: 'Crimson Fire',   emoji: '🔴', bg: '#5C0000', accent: '#DC143C' },
]

interface CardReader {
  id: string
  label: string
  branch_id: string
  provider: string
  status: string
  is_active: boolean
}

interface Branch { id: string; branch_id: string; name: string; city: string }
interface ScreenProfile { id: string; name: string; location: string; branch_id: string }
interface Playlist { id: string; name: string; branch_id: string }

type DeviceType = 'KIOSK' | 'QUICK_DONATION' | 'SMART_DISPLAY'
type DeviceStatus = 'ACTIVE' | 'INACTIVE' | 'MAINTENANCE'

const EMPTY_FORM = {
  name: '', description: '', device_type: 'KIOSK' as DeviceType,
  branch_id: 'main', location: '', latitude: '' as string | number, longitude: '' as string | number, status: 'ACTIVE' as DeviceStatus,
  screen_profile_id: '', peak_start: '09:00', peak_end: '21:00',
  off_peak_playlist_id: '', default_donate_amount: 5,
  card_reader_id: '',
  serial_number: '', ip_address: '', notes: '',
  kiosk_theme: 'lotus' as KioskThemeId,
  org_name: '', org_logo_url: '',
  device_username: '', device_password: '',
  show_monthly_giving: false, enable_gift_aid: false, tap_and_go: true,
  donate_title: 'Tap & Donate',
  monthly_giving_text: 'Make a big impact from just £5/month',
  monthly_giving_amount: 5,
  confirmation_text: '',
  bg_color: '',
  menu_profile_id: '',
  menu_options: { test_print: true, theme_cycle: true, refresh: true, admin: true },
  // Project donation mode (QUICK_DONATION devices only)
  donation_mode: 'quick' as 'quick' | 'project',
  linked_project_ids: [] as string[],
  gupt_daan_enabled: false,
  enabled_tiles: [] as string[],
  tier_profile_id: '' as string,
  // Typed into the UI only when the admin is changing the card reader on
  // an existing kiosk; backend ignores it on create and on an edit that
  // doesn't touch card_reader_id.
  pairing_pin_input: '',
  // Set by openClone to the source kiosk's id. Tells the backend the
  // POST is a clone and must verify pairing_pin_input matches the
  // source kiosk's PIN. Empty on a plain "+ Add Device".
  cloned_from_device_id: '',
}

// ── Constants ─────────────────────────────────────────────────────────────────
const DEVICE_TYPES: { id: DeviceType; icon: string; label: string; desc: string; color: string }[] = [
  { id: 'KIOSK',          icon: '🖥️', label: 'Kiosk',          desc: 'Full self-service (donations, shop, services)',    color: '#6366F1' },
  { id: 'QUICK_DONATION', icon: '💳', label: 'Quick Donation',  desc: 'Tap-and-go donation-only (7"+ touchscreen)',      color: '#F59E0B' },
  { id: 'SMART_DISPLAY',  icon: '📺', label: 'Smart Display',   desc: 'Lobby/prayer-room screen driven by profile',     color: '#10B981' },
]

const STATUS_META: Record<DeviceStatus, { label: string; color: string; bg: string }> = {
  ACTIVE:      { label: 'Active',      color: '#16A34A', bg: '#DCFCE7' },
  INACTIVE:    { label: 'Inactive',    color: '#6B7280', bg: '#F3F4F6' },
  MAINTENANCE: { label: 'Maintenance', color: '#D97706', bg: '#FEF3C7' },
}

const inp = 'w-full bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 text-white text-sm outline-none focus:border-amber-500/50 transition-colors'
const lbl = 'block text-white/50 text-xs font-semibold uppercase tracking-wide mb-1.5'
const row = 'grid grid-cols-2 gap-3'

// ── Main page ─────────────────────────────────────────────────────────────────
export default function DevicesPage() {
  const [devices, setDevices]           = useState<KioskDevice[]>([])
  const [branches, setBranches]         = useState<Branch[]>([])
  const [profiles, setProfiles]         = useState<ScreenProfile[]>([])
  const [playlists, setPlaylists]       = useState<Playlist[]>([])
  const [cardReaders, setCardReaders]   = useState<CardReader[]>([])
  const [menuProfiles, setMenuProfiles] = useState<MenuProfile[]>([])
  // Fundraising projects, loaded for the project-mode multi-select below.
  // Shape: { id (uuid), name, branch_id }. Filtered to the device's branch.
  const [projects, setProjects] = useState<{ id: string; name: string; branch_id: string }[]>([])
  const [tierProfiles, setTierProfiles] = useState<TierProfile[]>([])
  const [loading, setLoading]           = useState(true)
  const [drawerOpen, setDrawerOpen]     = useState(false)
  const [editing, setEditing]           = useState<KioskDevice | null>(null)
  const [form, setForm]                 = useState(EMPTY_FORM)
  const [saving, setSaving]             = useState(false)
  const [error, setError]               = useState('')
  const [tokenMap, setTokenMap]         = useState<Record<string, string>>({}) // id → revealed token
  const [regenning, setRegenning]       = useState<string | null>(null)
  const [copied, setCopied]             = useState<string | null>(null)
  const [filterType, setFilterType]     = useState('')
  const [filterBranch, setFilterBranch] = useState('')
  const [filterStatus, setFilterStatus] = useState('')
  const [deleting, setDeleting]         = useState<string | null>(null)
  // The guided create-flow runs through <DeviceOnboardingWizard /> instead
  // of the flat drawer. Edit still uses the drawer — edits are small
  // corrections where the extra hand-holding isn't warranted.
  const [wizardOpen, setWizardOpen]     = useState(false)

  // ── Load data ───────────────────────────────────────────────────────────────
  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [devData, brData, profData, plData, crData, mpData, prjData, tpData] = await Promise.all([
        apiFetch<{ devices: KioskDevice[] }>('/kiosk-devices'),
        apiFetch<{ branches: Branch[] }>('/branches').catch(() => ({ branches: [] })),
        apiFetch<{ profiles: ScreenProfile[] }>('/screen/profiles').catch(() => ({ profiles: [] })),
        apiFetch<{ playlists: Playlist[] }>('/screen/playlists').catch(() => ({ playlists: [] })),
        apiFetch<{ devices: CardReader[] }>('/terminal-devices/?active_only=true').catch(() => ({ devices: [] })),
        apiFetch<{ profiles: MenuProfile[] }>('/admin/menu-profiles?app_id=kiosk').catch(() => ({ profiles: [] })),
        apiFetch<{ projects: { id: string; name: string; branch_id: string }[] }>('/projects').catch(() => ({ projects: [] })),
        apiFetch<{ profiles: TierProfile[] }>('/settings/tier-profiles').catch(() => ({ profiles: [] })),
      ])
      setDevices(devData.devices || [])
      setBranches(brData.branches || [])
      setProfiles(profData.profiles || [])
      setPlaylists(plData.playlists || [])
      setCardReaders(crData.devices || [])
      setMenuProfiles(mpData.profiles || [])
      setProjects(prjData.projects || [])
      setTierProfiles(tpData.profiles || [])
    } catch (e: unknown) {
      setError(String(e))
    }
    setLoading(false)
  }, [])

  useEffect(() => { load() }, [load])

  // ── Filtered list ───────────────────────────────────────────────────────────
  const filtered = devices.filter(d =>
    (!filterType   || d.device_type === filterType) &&
    (!filterBranch || d.branch_id === filterBranch) &&
    (!filterStatus || d.status === filterStatus)
  )

  // ── Open drawer ─────────────────────────────────────────────────────────────
  const openCreate = () => {
    setEditing(null)
    setForm(EMPTY_FORM)
    setError('')
    setDrawerOpen(true)
  }
  const openEdit = (d: KioskDevice) => {
    setEditing(d)
    setForm({
      name: d.name, description: d.description, device_type: d.device_type,
      branch_id: d.branch_id, location: d.location,
      latitude:  d.latitude  ?? '',
      longitude: d.longitude ?? '',
      status: d.status,
      screen_profile_id: d.screen_profile_id || '',
      peak_start: d.peak_start, peak_end: d.peak_end,
      off_peak_playlist_id: d.off_peak_playlist_id || '',
      default_donate_amount: d.default_donate_amount,
      card_reader_id: d.card_reader_id || '',
      serial_number: d.serial_number, ip_address: d.ip_address, notes: d.notes,
      kiosk_theme: (d.kiosk_theme || 'lotus') as KioskThemeId,
      org_name: d.org_name || '', org_logo_url: d.org_logo_url || '',
      device_username: d.device_username || '', device_password: '',
      show_monthly_giving: d.show_monthly_giving ?? false,
      enable_gift_aid: d.enable_gift_aid ?? false,
      tap_and_go: d.tap_and_go ?? true,
      donate_title: d.donate_title || 'Tap & Donate',
      monthly_giving_text: d.monthly_giving_text || 'Make a big impact from just £5/month',
      monthly_giving_amount: d.monthly_giving_amount ?? 5,
      confirmation_text: d.confirmation_text || '',
      bg_color: d.bg_color || '',
      menu_profile_id: d.menu_profile_id || '',
      menu_options: {
        test_print:  d.menu_options?.test_print  ?? true,
        theme_cycle: d.menu_options?.theme_cycle ?? true,
        refresh:     d.menu_options?.refresh     ?? true,
        admin:       d.menu_options?.admin       ?? true,
      },
      donation_mode:      (d.donation_mode === 'project' ? 'project' : 'quick') as 'quick' | 'project',
      linked_project_ids: d.linked_project_ids || [],
      gupt_daan_enabled:  d.gupt_daan_enabled ?? false,
      enabled_tiles:      d.enabled_tiles || [],
      tier_profile_id:    d.tier_profile_id || '',
      pairing_pin_input: '',
      cloned_from_device_id: '',
    })
    setError('')
    setDrawerOpen(true)
  }

  // ── Clone ────────────────────────────────────────────────────────────────────
  // Pre-fills the create drawer with every setting from the source device
  // except the fields that must stay unique or get re-chosen manually: name
  // (nudged to "<name> (copy)"), card reader (blank so the operator picks a
  // different physical reader), serial, IP, location, device username/
  // password. Form state uses the create path (editing=null) so pressing
  // Save POSTs a new record, including the device token the backend
  // generates — same flow as pressing "+ Add Device" with every option
  // already filled in.
  const openClone = (d: KioskDevice) => {
    // Clone requires the SOURCE kiosk's pairing PIN — same physical-
    // access proof as swap-reader and delete. Without it, pressing
    // Clone + Save silently snapshots another kiosk's config. Prompt
    // BEFORE opening the drawer so the operator reads the PIN off the
    // source kiosk first.
    const sourcePin = prompt(
      `Enter the pairing PIN written on the back of kiosk "${d.name}".\n\n` +
      `Cloning copies every setting from "${d.name}" (branch, theme, ` +
      `Gift Aid, project links, confirmation text, bg colour, org logo). ` +
      `The PIN proves you're physically at the source kiosk.`
    )
    if (!sourcePin || !sourcePin.trim()) return
    setEditing(null)
    setForm({
      name: `${d.name} (copy)`,
      description: d.description,
      device_type: d.device_type,
      branch_id: d.branch_id,
      location: '',
      latitude:  d.latitude  ?? '',
      longitude: d.longitude ?? '',
      status: d.status,
      screen_profile_id: d.screen_profile_id || '',
      peak_start: d.peak_start, peak_end: d.peak_end,
      off_peak_playlist_id: d.off_peak_playlist_id || '',
      default_donate_amount: d.default_donate_amount,
      // Reader intentionally cleared — the whole point of cloning is to
      // attach a DIFFERENT reader to the new device.
      card_reader_id: '',
      serial_number: '', ip_address: '',
      notes: d.notes,
      kiosk_theme: (d.kiosk_theme || 'lotus') as KioskThemeId,
      org_name: d.org_name || '', org_logo_url: d.org_logo_url || '',
      device_username: '', device_password: '',
      show_monthly_giving: d.show_monthly_giving ?? false,
      enable_gift_aid: d.enable_gift_aid ?? false,
      tap_and_go: d.tap_and_go ?? true,
      donate_title: d.donate_title || 'Tap & Donate',
      monthly_giving_text: d.monthly_giving_text || 'Make a big impact from just £5/month',
      monthly_giving_amount: d.monthly_giving_amount ?? 5,
      confirmation_text: d.confirmation_text || '',
      bg_color: d.bg_color || '',
      menu_profile_id: d.menu_profile_id || '',
      menu_options: {
        test_print:  d.menu_options?.test_print  ?? true,
        theme_cycle: d.menu_options?.theme_cycle ?? true,
        refresh:     d.menu_options?.refresh     ?? true,
        admin:       d.menu_options?.admin       ?? true,
      },
      donation_mode:      (d.donation_mode === 'project' ? 'project' : 'quick') as 'quick' | 'project',
      linked_project_ids: d.linked_project_ids || [],
      gupt_daan_enabled:  d.gupt_daan_enabled ?? false,
      enabled_tiles:      d.enabled_tiles || [],
      tier_profile_id:    d.tier_profile_id || '',
      // Seeded from the Clone prompt — the backend verifies it against
      // the source kiosk's stored PIN when cloned_from_device_id is set.
      pairing_pin_input: sourcePin.trim(),
      cloned_from_device_id: d.id,
    })
    setError('')
    setDrawerOpen(true)
  }

  // ── Save ─────────────────────────────────────────────────────────────────────
  const handleSave = async () => {
    if (!form.name.trim()) { setError('Device name is required'); return }

    // On edit: if the admin is changing which reader is paired to this
    // kiosk, the backend requires the kiosk's pairing PIN. Catch the
    // missing-PIN case here with a clearer message than a 428 bounce.
    const readerChanged = !!editing && (form.card_reader_id || null) !== (editing.card_reader_id || null)
    if (readerChanged && !form.pairing_pin_input.trim()) {
      setError("Enter this kiosk's 4-digit pairing PIN to change the paired card reader. The PIN is written on the back of the physical kiosk.")
      return
    }

    setSaving(true); setError('')
    try {
      const body = {
        ...form,
        screen_profile_id: form.screen_profile_id || null,
        off_peak_playlist_id: form.off_peak_playlist_id || null,
        device_username: form.device_username.trim() || null,
        device_password: form.device_password.trim() || null,
        // Lat/long: empty input → null (clears the value); else parse as number.
        latitude:  form.latitude  === '' ? null : Number(form.latitude),
        longitude: form.longitude === '' ? null : Number(form.longitude),
      }
      // Send pairing_pin when the backend expects one: either the admin
      // is swapping a reader on an existing kiosk, OR the drawer was
      // opened by the Clone button (cloned_from_device_id set, the PIN
      // seeded at Clone-prompt time proves physical access to the source).
      const isClone = !editing && !!form.cloned_from_device_id
      const sendPin = readerChanged || isClone
      const bodyWithReader = {
        ...body,
        card_reader_id: form.card_reader_id || null,
        menu_profile_id: form.menu_profile_id || null,
        // Empty string → send null so the backend clears the FK (device
        // falls back to hardcoded tier defaults).
        tier_profile_id: form.tier_profile_id || null,
        pairing_pin: sendPin ? form.pairing_pin_input.trim() : null,
        // Only set on a Clone POST — the backend ignores it on PUT.
        cloned_from_device_id: isClone ? form.cloned_from_device_id : null,
      }
      // `pairing_pin_input` is a UI-only field name; the server expects
      // `pairing_pin`. Strip the UI-only alias from the body.
      delete (bodyWithReader as Record<string, unknown>).pairing_pin_input
      if (editing) {
        await apiFetch<{ ok: boolean }>(`/kiosk-devices/${editing.id}`, { method: 'PUT', body: JSON.stringify(bodyWithReader) })
      } else {
        const created = await apiFetch<{ ok: boolean; id: string; device_token: string; pairing_pin: string }>('/kiosk-devices', { method: 'POST', body: JSON.stringify(bodyWithReader) })
        if (created.device_token) {
          setTokenMap(m => ({ ...m, [created.id]: created.device_token }))
        }
      }
      await load()
      setDrawerOpen(false)
    } catch (e: unknown) {
      setError(String(e))
    }
    setSaving(false)
  }

  // ── Delete ───────────────────────────────────────────────────────────────────
  // Requires the pairing PIN written on the back of the physical kiosk —
  // the backend enforces this so a delete + re-create can't be used to
  // silently swap the paired card reader.
  const handleDelete = async (id: string) => {
    if (!confirm('Delete this device? This cannot be undone.')) return
    const pairingPin = prompt(
      'Enter the pairing PIN written on the back of this kiosk.\n\n' +
      'This is the same 4-digit PIN used when swapping its card reader. ' +
      'It stops delete + re-create being used to silently change which ' +
      'reader this kiosk is paired to.'
    )
    if (!pairingPin) return
    setDeleting(id)
    try {
      await apiFetch(`/kiosk-devices/${id}?pairing_pin=${encodeURIComponent(pairingPin.trim())}`, {
        method: 'DELETE',
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      alert(`Delete refused.\n\n${msg}`)
    }
    await load()
    setDeleting(null)
  }

  // ── Regen token ──────────────────────────────────────────────────────────────
  const handleRegen = async (id: string) => {
    if (!confirm('Regenerate token? The device will need reconfiguring with the new token.')) return
    setRegenning(id)
    const res = await apiFetch<{ device_token: string }>(`/kiosk-devices/${id}/regen-token`, { method: 'POST' })
    setTokenMap(m => ({ ...m, [id]: res.device_token }))
    setRegenning(null)
  }

  // ── Copy to clipboard ────────────────────────────────────────────────────────
  const copy = (text: string, key: string) => {
    navigator.clipboard.writeText(text).catch(() => {})
    setCopied(key)
    setTimeout(() => setCopied(null), 2000)
  }

  // ── Last seen + live-status helpers ─────────────────────────────────────────
  const lastSeen = (ts: string | null) => {
    if (!ts) return 'Never'
    const diff = Date.now() - new Date(ts).getTime()
    if (diff < 60000) return 'Just now'
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`
    return `${Math.floor(diff / 86400000)}d ago`
  }

  // Live-status derivation. Thresholds match the kiosk heartbeat cadence
  // (`UPDATE kiosk_devices SET last_seen_at = NOW()` fires every ~30 s on
  // the device, see backend/src/shital/api/routers/kiosk.py :3664).
  //   < 90 s  → 🟢 online (device is actively heart-beating)
  //   < 10 m  → 🟡 idle   (missed a few heartbeats, usually a sleeping tablet)
  //   else    → ⚫ offline / never seen
  type LiveStatus =
    | { kind: 'online';  label: 'Online';       color: '#22C55E'; bg: 'rgba(34,197,94,0.15)'  }
    | { kind: 'idle';    label: 'Idle';         color: '#FACC15'; bg: 'rgba(250,204,21,0.15)' }
    | { kind: 'offline'; label: 'Offline';      color: '#94A3B8'; bg: 'rgba(148,163,184,0.15)' }
    | { kind: 'never';   label: 'Never seen';   color: '#94A3B8'; bg: 'rgba(148,163,184,0.15)' }
  const liveStatus = (ts: string | null): LiveStatus => {
    if (!ts) return { kind: 'never',   label: 'Never seen', color: '#94A3B8', bg: 'rgba(148,163,184,0.15)' }
    const diff = Date.now() - new Date(ts).getTime()
    if (diff < 90_000)   return { kind: 'online',  label: 'Online',  color: '#22C55E', bg: 'rgba(34,197,94,0.15)' }
    if (diff < 600_000)  return { kind: 'idle',    label: 'Idle',    color: '#FACC15', bg: 'rgba(250,204,21,0.15)' }
    return               { kind: 'offline', label: 'Offline', color: '#94A3B8', bg: 'rgba(148,163,184,0.15)' }
  }

  // Tick every second so the badges re-derive — a device that was Online a
  // moment ago flips to Idle without the caller refetching.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  // Satisfy the exhaustive-deps lint — liveStatus/lastSeen read Date.now()
  // but the lint sees them as pure. We depend on `now` for the badge
  // colour to animate in; the formatter helpers still read Date.now()
  // live, so this is just the handle.
  void now

  // Poll the /kiosk-devices endpoint every 15 s so last_seen_at updates
  // land in the UI without a page reload.
  useEffect(() => {
    const id = setInterval(() => {
      apiFetch<{ devices: KioskDevice[] }>('/kiosk-devices')
        .then(d => setDevices(d.devices || []))
        .catch(() => { /* silent — keep last snapshot on transient failure */ })
    }, 15_000)
    return () => clearInterval(id)
  }, [])

  // ── Branch name ──────────────────────────────────────────────────────────────
  const branchName = (id: string) => branches.find(b => b.branch_id === id || b.id === id)?.name || id

  const branchOptions = branches.map(b => ({ value: b.branch_id || b.id, label: `${b.name} — ${b.city}` }))
  // Show every active reader — including the auto-imported ones that have
  // no branch assigned yet (branch_id === ''). Previously the dropdown
  // filtered to r.branch_id === form.branch_id which hid newly imported
  // SumUp/Stripe readers from the list. If a reader IS pinned to a
  // specific branch, we still show it but tag mismatched ones so the
  // operator can see what they're picking.
  const cardReaderOptions = [
    { value: '', label: '— None (no card reader) —' },
    ...cardReaders
      .filter(r => r.is_active)
      .map(r => {
        const sameBranch = !r.branch_id || !form.branch_id || r.branch_id === form.branch_id
        const branchTag = r.branch_id && r.branch_id !== form.branch_id
          ? ` — at ${r.branch_id}`
          : (!r.branch_id ? ' — unassigned' : '')
        return {
          value: r.id,
          label: `${r.label} (${r.provider.replace('_', ' ')})${branchTag}`,
          _sameBranch: sameBranch,
        }
      })
      // Prefer same-branch readers at the top of the list
      .sort((a, b) => (a._sameBranch === b._sameBranch ? 0 : a._sameBranch ? -1 : 1)),
  ]
  const profileOptions = [
    { value: '', label: '— None —' },
    ...profiles.filter(p => !form.branch_id || p.branch_id === form.branch_id)
               .map(p => ({ value: p.id, label: `${p.name}${p.location ? ` (${p.location})` : ''}` })),
  ]
  const playlistOptions = [
    { value: '', label: '— None (idle) —' },
    ...playlists.filter(p => !form.branch_id || p.branch_id === form.branch_id)
                .map(p => ({ value: p.id, label: p.name })),
  ]

  const selectedType = DEVICE_TYPES.find(t => t.id === form.device_type)!

  return (
    <div className="min-h-screen" style={{ background: '#0D0404', fontFamily: 'Inter, sans-serif' }}>

      {/* ── Page header ─────────────────────────────────────────────────── */}
      <div className="px-6 pt-6 pb-4 flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-black text-white">Kiosk Devices</h1>
          <p className="text-white/40 text-sm mt-0.5">Manage kiosks, quick donation terminals & smart displays</p>
        </div>
        <button
          onClick={() => setWizardOpen(true)}
          className="flex items-center gap-2 px-4 py-2.5 rounded-xl text-white font-bold text-sm transition-all active:scale-95"
          style={{ background: 'linear-gradient(135deg,#B91C1C,#7f1010)', boxShadow: '0 4px 14px rgba(185,28,28,0.35)' }}
        >
          + Add Device
        </button>
      </div>

      {/* When editing, the list hides entirely and the edit form takes over
          the main content. One click Edit → inline details tab; one click
          Back → back to the list. Matches the operator's ask: "better is
          add details tab on this page when you click edit show the tab." */}
      {!drawerOpen && <>
      {/* ── Filters ─────────────────────────────────────────────────────── */}
      <div className="px-6 pb-4 flex flex-wrap gap-2">
        {/* Type filter */}
        <div className="flex rounded-xl overflow-hidden border border-white/10">
          <button onClick={() => setFilterType('')} className={`px-3 py-1.5 text-xs font-bold transition-colors ${!filterType ? 'bg-white/10 text-white' : 'text-white/40 hover:text-white/70'}`}>All</button>
          {DEVICE_TYPES.map(t => (
            <button key={t.id} onClick={() => setFilterType(filterType === t.id ? '' : t.id)}
              className={`px-3 py-1.5 text-xs font-bold transition-colors flex items-center gap-1.5 ${filterType === t.id ? 'bg-white/10 text-white' : 'text-white/40 hover:text-white/70'}`}>
              <span>{t.icon}</span>{t.label}
            </button>
          ))}
        </div>
        {/* Status filter */}
        <div className="flex rounded-xl overflow-hidden border border-white/10">
          {(['', 'ACTIVE', 'INACTIVE', 'MAINTENANCE'] as const).map(s => (
            <button key={s} onClick={() => setFilterStatus(s as DeviceStatus | '')}
              className={`px-3 py-1.5 text-xs font-bold transition-colors ${filterStatus === s ? 'bg-white/10 text-white' : 'text-white/40 hover:text-white/70'}`}>
              {s || 'Any Status'}
            </button>
          ))}
        </div>
        <span className="text-white/20 text-xs self-center ml-auto">{filtered.length} device{filtered.length !== 1 ? 's' : ''}</span>
      </div>

      {/* ── Device grid ─────────────────────────────────────────────────── */}
      <div className="px-6 pb-10">
        {loading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {[1,2,3].map(i => <div key={i} className="h-52 rounded-2xl animate-pulse" style={{ background: 'rgba(255,255,255,0.04)' }} />)}
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-20">
            <p className="text-5xl mb-4">🖥️</p>
            <p className="text-white/40 font-semibold">No devices registered yet</p>
            <button onClick={() => setWizardOpen(true)} className="mt-4 text-amber-400 hover:text-amber-300 text-sm font-bold">+ Add your first device</button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filtered.map(d => {
              const typeMeta = DEVICE_TYPES.find(t => t.id === d.device_type)!
              const statusMeta = STATUS_META[d.status] || STATUS_META.INACTIVE
              const revealedToken = tokenMap[d.id]
              return (
                <motion.div
                  key={d.id}
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  className="rounded-2xl p-4 flex flex-col gap-3"
                  style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.07)' }}
                >
                  {/* Card header */}
                  <div className="flex items-start gap-3">
                    <div className="w-11 h-11 rounded-xl flex items-center justify-center text-2xl flex-shrink-0"
                      style={{ background: `${typeMeta.color}20`, border: `1px solid ${typeMeta.color}40` }}>
                      {typeMeta.icon}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-white font-black text-sm truncate">{d.name}</h3>
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full flex-shrink-0"
                          style={{ background: statusMeta.bg, color: statusMeta.color }}>
                          {statusMeta.label}
                        </span>
                      </div>
                      <p className="text-white/40 text-xs">{typeMeta.label} · {branchName(d.branch_id)}</p>
                      {d.location && <p className="text-white/30 text-xs">📍 {d.location}</p>}
                    </div>
                  </div>

                  {/* Description */}
                  {d.description && <p className="text-white/50 text-xs line-clamp-2">{d.description}</p>}

                  {/* Type-specific info */}
                  <div className="flex flex-wrap gap-2">
                    {d.device_type === 'SMART_DISPLAY' && (
                      <span className="text-[10px] font-medium px-2 py-1 rounded-lg" style={{ background: 'rgba(16,185,129,0.12)', color: '#34D399' }}>
                        ⏰ Peak {d.peak_start}–{d.peak_end}
                      </span>
                    )}
                    {d.device_type === 'QUICK_DONATION' && (
                      <span className="text-[10px] font-medium px-2 py-1 rounded-lg" style={{ background: 'rgba(245,158,11,0.12)', color: '#FCD34D' }}>
                        💷 Default £{d.default_donate_amount}
                      </span>
                    )}
                    {d.card_reader_id && (cardReaders.find(r => r.id === d.card_reader_id)) && (
                      <span className="text-[10px] font-medium px-2 py-1 rounded-lg" style={{ background: 'rgba(99,102,241,0.12)', color: '#A5B4FC' }}>
                        💳 {cardReaders.find(r => r.id === d.card_reader_id)?.label}
                      </span>
                    )}
                    {/* Live-status pill — derived from last_seen_at every
                        second via the `now` ticker above. Pulses when the
                        device is actively heart-beating. */}
                    {(() => {
                      const ls = liveStatus(d.last_seen_at)
                      return (
                        <span
                          title={`Live status · ${lastSeen(d.last_seen_at)}`}
                          className="text-[10px] font-bold px-2 py-1 rounded-lg inline-flex items-center gap-1.5"
                          style={{ background: ls.bg, color: ls.color }}
                        >
                          <span
                            className={`inline-block w-1.5 h-1.5 rounded-full ${ls.kind === 'online' ? 'animate-pulse' : ''}`}
                            style={{
                              background: ls.color,
                              boxShadow: ls.kind === 'online' ? `0 0 6px ${ls.color}` : 'none',
                            }}
                          />
                          {ls.label}
                          <span className="opacity-60 font-normal">· {lastSeen(d.last_seen_at)}</span>
                        </span>
                      )
                    })()}
                  </div>

                  {/* Device token */}
                  <div className="rounded-xl px-3 py-2" style={{ background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <p className="text-white/30 text-[10px] font-semibold uppercase tracking-wide mb-1">Device Token</p>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 text-[10px] font-mono text-amber-300/80 truncate">
                        {revealedToken || d.device_token.slice(0, 8) + '••••••••••••••••••••••••••••••••••••••••'}
                      </code>
                      <button
                        onClick={() => copy(revealedToken || d.device_token, `copy-${d.id}`)}
                        className="text-[10px] text-white/40 hover:text-amber-300 transition-colors flex-shrink-0"
                        title="Copy token"
                      >
                        {copied === `copy-${d.id}` ? '✓' : '📋'}
                      </button>
                      <button
                        onClick={() => handleRegen(d.id)}
                        disabled={regenning === d.id}
                        className="text-[10px] text-white/30 hover:text-red-400 transition-colors flex-shrink-0"
                        title="Regenerate token"
                      >
                        {regenning === d.id ? '…' : '🔄'}
                      </button>
                    </div>
                    {/* Copy Device URL — for KIOSK + QUICK_DONATION */}
                    {(d.device_type === 'KIOSK' || d.device_type === 'QUICK_DONATION') && (
                      <button
                        onClick={() => {
                          const base = d.device_type === 'QUICK_DONATION'
                            ? 'https://donate.shital.org.uk'
                            : 'https://kiosk.shital.org.uk'
                          const token = revealedToken || d.device_token
                          copy(`${base}/?token=${token}`, `url-${d.id}`)
                        }}
                        className="mt-2 w-full py-1.5 rounded-lg text-[10px] font-bold transition-colors flex items-center justify-center gap-1"
                        style={{ background: 'rgba(255,153,51,0.12)', color: copied === `url-${d.id}` ? '#22C55E' : '#FF9933', border: '1px solid rgba(255,153,51,0.2)' }}
                      >
                        {copied === `url-${d.id}` ? '✓ URL Copied!' : '📱 Copy Device URL'}
                      </button>
                    )}
                  </div>

                  {/* Actions */}
                  <div className="flex gap-2 pt-1">
                    <button
                      onClick={() => openEdit(d)}
                      className="flex-1 py-2 rounded-xl text-xs font-bold text-white/70 hover:text-white hover:bg-white/8 transition-colors text-center"
                      style={{ border: '1px solid rgba(255,255,255,0.1)' }}
                    >
                      Edit
                    </button>
                    {/* Open — launches the matching kiosk app URL in a new
                        tab so the admin can jump straight to the device's
                        login screen without typing the URL by hand. QD →
                        donate.shital.org.uk/donate/, full kiosk → kiosk.
                        shital.org.uk, smart display → screen.shital.org.uk.
                        Hidden for device types that have no public URL. */}
                    {(d.device_type === 'KIOSK' || d.device_type === 'QUICK_DONATION' || d.device_type === 'SMART_DISPLAY') && (() => {
                      const url =
                        d.device_type === 'QUICK_DONATION' ? 'https://donate.shital.org.uk/donate/' :
                        d.device_type === 'KIOSK'          ? 'https://kiosk.shital.org.uk/'         :
                                                             'https://screen.shital.org.uk/'
                      return (
                        <a
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`Open ${d.device_type.replace('_', ' ').toLowerCase()} in a new tab`}
                          className="px-3 py-2 rounded-xl text-xs font-bold text-amber-400/80 hover:text-amber-300 hover:bg-amber-900/20 transition-colors inline-flex items-center gap-1"
                          style={{ border: '1px solid rgba(245,158,11,0.25)' }}
                        >
                          ↗ Open
                        </a>
                      )
                    })()}
                    <button
                      onClick={() => openClone(d)}
                      title="Make a copy of this device — opens the new-device drawer pre-filled with every setting from this one. Reader, serial, IP and device credentials are intentionally blank for the clone."
                      className="px-3 py-2 rounded-xl text-xs font-bold text-sky-300/80 hover:text-sky-200 hover:bg-sky-900/20 transition-colors inline-flex items-center gap-1"
                      style={{ border: '1px solid rgba(56,189,248,0.25)' }}
                    >
                      ⧉ Clone
                    </button>
                    <button
                      onClick={() => handleDelete(d.id)}
                      disabled={deleting === d.id}
                      className="px-3 py-2 rounded-xl text-xs font-bold text-red-400/70 hover:text-red-400 hover:bg-red-900/20 transition-colors"
                      style={{ border: '1px solid rgba(220,38,38,0.15)' }}
                    >
                      {deleting === d.id ? '…' : 'Delete'}
                    </button>
                  </div>
                </motion.div>
              )
            })}
          </div>
        )}
      </div>

      </>}

      {/* ── Onboarding wizard (new-device create flow) ────────────────────── */}
      <AnimatePresence>
        {wizardOpen && (
          <DeviceOnboardingWizard
            onClose={() => setWizardOpen(false)}
            onCreated={() => load()}
          />
        )}
      </AnimatePresence>

      {/* ── Inline edit panel (no popup, no drawer — same page tab) ──────── */}
      <AnimatePresence>
        {drawerOpen && (
          <>
            {/* Inline panel in place of the list. No backdrop, no fixed
                positioning — the browser's own scroll handles a long form,
                and the "← Back to devices" button in the header returns
                to the list view. */}
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit   ={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="px-6 pb-10"
            >
              {/* Inline edit header + body wrapped in a rounded panel so it
                  reads as a distinct "tab" within the devices page. */}
              <div className="rounded-2xl overflow-hidden" style={{ background: '#130606', border: '1px solid rgba(185,28,28,0.25)' }}>
                {/* Header */}
                <div className="px-6 py-4 flex items-center justify-between gap-3" style={{ borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                  <div className="flex items-center gap-3 min-w-0">
                    <button onClick={() => setDrawerOpen(false)}
                            title="Back to devices"
                            className="w-9 h-9 rounded-xl bg-white/5 hover:bg-white/10 flex items-center justify-center text-white/70 hover:text-white transition-colors text-lg flex-shrink-0">
                      ←
                    </button>
                    <div className="min-w-0">
                      <h2 className="text-white font-black text-lg truncate">
                        {editing ? `Edit · ${editing.name}` : 'Add Device'}
                      </h2>
                      <p className="text-white/30 text-xs truncate">
                        {editing ? `ID: ${editing.id.slice(0, 8)}…` : 'Register a new kiosk or display'}
                      </p>
                    </div>
                  </div>
                  <button onClick={() => setDrawerOpen(false)}
                          className="px-3 py-2 rounded-xl text-xs font-bold text-white/70 hover:text-white hover:bg-white/5 transition-colors">
                    Back to devices
                  </button>
                </div>

                {/* Body */}
                <div className="px-6 py-5 space-y-5">

                {/* ── Device type ─────────────────────────────────────── */}
                <div>
                  <p className={lbl}>Device Type</p>
                  <div className="grid grid-cols-3 gap-2">
                    {DEVICE_TYPES.map(t => {
                      const active = form.device_type === t.id
                      return (
                        <button
                          key={t.id} type="button"
                          onClick={() => setForm(f => ({ ...f, device_type: t.id }))}
                          className="rounded-2xl p-3 text-left transition-all"
                          style={{
                            background: active ? `${t.color}20` : 'rgba(255,255,255,0.04)',
                            border: active ? `1.5px solid ${t.color}60` : '1.5px solid rgba(255,255,255,0.08)',
                            boxShadow: active ? `0 0 0 1px ${t.color}30` : 'none',
                          }}
                        >
                          <div className="text-2xl mb-1">{t.icon}</div>
                          <p className="text-white font-bold text-xs">{t.label}</p>
                          <p className="text-white/40 text-[10px] mt-0.5 leading-snug">{t.desc}</p>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* ── Basic info ──────────────────────────────────────── */}
                <div>
                  <p className={lbl}>Device Name *</p>
                  <input className={inp} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Lobby Kiosk 1" />
                </div>

                <div>
                  <p className={lbl}>Description</p>
                  <textarea className={`${inp} resize-none`} rows={2} value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} placeholder="Optional notes about this device" />
                </div>

                {/* ── Branch ─────────────────────────────────────────── */}
                <div>
                  <p className={lbl}>Branch *</p>
                  <BranchSelect
                    value={form.branch_id}
                    onChange={v => setForm(f => ({ ...f, branch_id: v, screen_profile_id: '', off_peak_playlist_id: '', card_reader_id: '' }))}
                    placeholder="Search branch…"
                  />
                </div>

                {/* ── Card Reader ─────────────────────────────────────── */}
                {(form.device_type === 'KIOSK' || form.device_type === 'QUICK_DONATION') && (
                  <div>
                    <p className={lbl}>Card Reader</p>
                    <SearchSelect
                      options={cardReaderOptions}
                      value={form.card_reader_id}
                      onChange={v => setForm(f => ({ ...f, card_reader_id: v }))}
                      placeholder="— None (no card reader) —"
                    />
                    {cardReaderOptions.length <= 1 && (
                      <p className="text-white/30 text-[10px] mt-1">No active card readers for this branch. Register one in Card Readers first.</p>
                    )}
                  </div>
                )}

                {/* ── Pairing PIN prompt ─ shown only when editing an existing kiosk
                       AND the Card Reader selection has changed. The PIN is the
                       4-digit code written on the back of the physical kiosk;
                       requiring it before accepting the re-pair is a non-automatic
                       sanity check that the admin is standing at the right device.
                       Without a change, the field is hidden — regular edits of
                       name/theme/etc don't need the PIN. ──────────────────────── */}
                {editing && (form.card_reader_id || null) !== (editing.card_reader_id || null) && (
                  <div className="rounded-xl p-3" style={{ background: 'rgba(249,115,22,0.08)', border: '1px solid rgba(249,115,22,0.35)' }}>
                    <p className={lbl} style={{ color: '#FDBA74' }}>Enter Kiosk Pairing PIN *</p>
                    <input
                      className={inp}
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={10}
                      value={form.pairing_pin_input}
                      onChange={e => setForm(f => ({ ...f, pairing_pin_input: e.target.value }))}
                      placeholder="4-digit code from the back of this kiosk"
                    />
                    <p className="text-amber-200/60 text-[10px] mt-1.5 leading-snug">
                      Read the PIN written on the back of the physical kiosk with a marker.
                      Required because you're changing the paired card reader.
                    </p>
                  </div>
                )}

                {/* ── Pairing PIN display (edit mode, read-only). Shown so the
                       admin can read + Copy the kiosk's PIN if they lost the
                       sticker, and so they know what to write on a replacement
                       sticker. Hidden during Create — the PIN is generated by
                       the backend on save, and only visible once the row loads
                       back into the edit drawer. ──────────────────────────────── */}
                {editing && editing.pairing_pin && (
                  <div className="rounded-xl p-3" style={{ background: 'rgba(255,153,51,0.06)', border: '1px solid rgba(255,153,51,0.25)' }}>
                    <p className={lbl} style={{ color: '#FDBA74' }}>Kiosk Pairing PIN (on the back)</p>
                    <div className="flex items-center gap-2 mt-0.5">
                      <code className="text-amber-300 text-xl font-mono tracking-widest flex-1">{editing.pairing_pin}</code>
                      <button
                        type="button"
                        onClick={async () => {
                          try { await navigator.clipboard.writeText(editing.pairing_pin); setCopied(editing.id); setTimeout(() => setCopied(null), 1200) } catch {}
                        }}
                        className="px-3 py-1 text-xs rounded-md bg-amber-500/20 text-amber-200 hover:bg-amber-500/30 transition-colors border border-amber-500/30"
                      >
                        {copied === editing.id ? '✓ Copied' : 'Copy'}
                      </button>
                    </div>
                    <p className="text-amber-200/50 text-[10px] mt-1.5 leading-snug">
                      Write this on the back of the kiosk with a marker. Anyone re-pairing a card reader to this kiosk must enter it.
                    </p>
                  </div>
                )}

                {form.device_type === 'KIOSK' && (
                  <div>
                    <p className={lbl}>Menu Profile</p>
                    <select
                      className={inp}
                      value={form.menu_profile_id}
                      onChange={e => setForm(f => ({ ...f, menu_profile_id: e.target.value }))}
                    >
                      <option value="">— Default (all menus) —</option>
                      {menuProfiles.map(p => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.item_count} item{p.item_count === 1 ? '' : 's'})
                          {p.is_default ? ' · default' : ''}
                        </option>
                      ))}
                    </select>
                    <p className="text-white/30 text-[10px] mt-1">
                      Controls which menus (Donations, Shop, Services, etc.) appear in the kiosk bottom nav.
                      Manage profiles at <a href="/menu-profiles" className="underline text-amber-400/70 hover:text-amber-400">Menu Profiles</a>.
                    </p>
                  </div>
                )}

                <div className={row}>
                  <div>
                    <p className={lbl}>Location</p>
                    <input className={inp} value={form.location} onChange={e => setForm(f => ({ ...f, location: e.target.value }))} placeholder="e.g. Main Entrance" />
                  </div>
                  <div>
                    <p className={lbl}>Status</p>
                    <select className={inp} value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value as DeviceStatus }))}>
                      <option value="ACTIVE">Active</option>
                      <option value="INACTIVE">Inactive</option>
                      <option value="MAINTENANCE">Maintenance</option>
                    </select>
                  </div>
                </div>

                {/* GPS coordinates — paired with the human-readable Location.
                    Clearing both inputs unsets the value (column allows NULL).
                    "Use my location" calls the browser's Geolocation API and
                    fills both fields with 6-decimal precision (~10 cm). */}
                <div className={row}>
                  <div>
                    <p className={lbl}>Latitude</p>
                    <input className={inp} type="number" step="any" min={-90} max={90}
                      value={form.latitude}
                      onChange={e => setForm(f => ({ ...f, latitude: e.target.value }))}
                      placeholder="e.g. 51.557030" />
                  </div>
                  <div>
                    <p className={lbl}>Longitude</p>
                    <input className={inp} type="number" step="any" min={-180} max={180}
                      value={form.longitude}
                      onChange={e => setForm(f => ({ ...f, longitude: e.target.value }))}
                      placeholder="e.g. -0.291940" />
                  </div>
                </div>
                <div className="-mt-2">
                  <button
                    type="button"
                    onClick={() => {
                      if (!navigator.geolocation) {
                        alert('Geolocation is not available in this browser')
                        return
                      }
                      navigator.geolocation.getCurrentPosition(
                        pos => setForm(f => ({
                          ...f,
                          latitude:  pos.coords.latitude.toFixed(6),
                          longitude: pos.coords.longitude.toFixed(6),
                        })),
                        err => alert(`Could not get location: ${err.message}`),
                        { enableHighAccuracy: true, timeout: 10000 },
                      )
                    }}
                    className="text-xs px-3 py-1.5 rounded-lg bg-white/5 border border-white/10 text-white/70 hover:bg-white/10"
                  >
                    📍 Use my current location
                  </button>
                  {form.latitude && form.longitude && (
                    <a
                      href={`https://www.google.com/maps?q=${form.latitude},${form.longitude}`}
                      target="_blank" rel="noreferrer"
                      className="ml-2 text-xs px-3 py-1.5 rounded-lg bg-white/5 border border-white/10 text-saffron-300 hover:bg-white/10"
                    >
                      View on map ↗
                    </a>
                  )}
                </div>

                {/* ── Smart Display: profile + peak hours ────────────── */}
                {form.device_type === 'SMART_DISPLAY' && (
                  <div className="rounded-2xl p-4 space-y-4" style={{ background: 'rgba(16,185,129,0.06)', border: '1px solid rgba(16,185,129,0.18)' }}>
                    <p className="text-emerald-400 text-xs font-bold uppercase tracking-wide">📺 Smart Display Settings</p>

                    <div>
                      <p className={lbl}>Screen Profile</p>
                      <SearchSelect
                        options={profileOptions}
                        value={form.screen_profile_id}
                        onChange={v => setForm(f => ({ ...f, screen_profile_id: v }))}
                        placeholder="Search profile…"
                      />
                      <p className="text-white/30 text-[10px] mt-1">Content shown during peak hours</p>
                    </div>

                    <div className={row}>
                      <div>
                        <p className={lbl}>Peak Start</p>
                        <input type="time" className={inp} value={form.peak_start} onChange={e => setForm(f => ({ ...f, peak_start: e.target.value }))} />
                      </div>
                      <div>
                        <p className={lbl}>Peak End</p>
                        <input type="time" className={inp} value={form.peak_end} onChange={e => setForm(f => ({ ...f, peak_end: e.target.value }))} />
                      </div>
                    </div>

                    <div>
                      <p className={lbl}>Off-Peak Playlist</p>
                      <SearchSelect
                        options={playlistOptions}
                        value={form.off_peak_playlist_id}
                        onChange={v => setForm(f => ({ ...f, off_peak_playlist_id: v }))}
                        placeholder="Search playlist…"
                      />
                      <p className="text-white/30 text-[10px] mt-1">Shown outside peak hours (idle screensaver)</p>
                    </div>
                  </div>
                )}

                {/* ── Quick Donation: settings + feature flags ────────── */}
                {form.device_type === 'QUICK_DONATION' && (
                  <div className="rounded-2xl p-4 space-y-4" style={{ background: 'rgba(245,158,11,0.06)', border: '1px solid rgba(245,158,11,0.18)' }}>
                    <p className="text-amber-400 text-xs font-bold uppercase tracking-wide">💳 Quick Donation Settings</p>

                    <div>
                      <p className={lbl}>Default Pre-selected Amount (£)</p>
                      <input
                        type="number" min="1" step="1"
                        className={inp}
                        value={form.default_donate_amount}
                        onChange={e => setForm(f => ({ ...f, default_donate_amount: parseFloat(e.target.value) || 5 }))}
                      />
                      <p className="text-white/30 text-[10px] mt-1">This tile is pre-selected when the device starts up</p>
                    </div>

                    {/* Screen title */}
                    <div>
                      <p className={lbl}>Screen Title</p>
                      <input
                        className={inp}
                        value={form.donate_title}
                        onChange={e => setForm(f => ({ ...f, donate_title: e.target.value }))}
                        placeholder="Tap & Donate"
                      />
                      <p className="text-white/30 text-[10px] mt-1">Shown as the main heading on the donation screen</p>
                    </div>

                    {/* Confirmation screen message */}
                    <div>
                      <p className={lbl}>Confirmation Message</p>
                      <input
                        className={inp}
                        value={form.confirmation_text}
                        onChange={e => setForm(f => ({ ...f, confirmation_text: e.target.value }))}
                        placeholder="Jay Shri Krishna (default)"
                      />
                      <p className="text-white/30 text-[10px] mt-1">Shown on the thank-you screen after a successful donation</p>
                    </div>

                    {/* Monthly Giving text + amount — shown when toggle is on */}
                    {form.show_monthly_giving && (
                      <div className="space-y-3 pt-1 pl-1" style={{ borderLeft: '2px solid rgba(74,222,128,0.25)' }}>
                        <div>
                          <p className={lbl}>Banner Text</p>
                          <input
                            className={inp}
                            value={form.monthly_giving_text}
                            onChange={e => setForm(f => ({ ...f, monthly_giving_text: e.target.value }))}
                            placeholder="Make a big impact from just £5/month"
                          />
                        </div>
                        <div>
                          <p className={lbl}>Monthly Amount (£)</p>
                          <input
                            type="number" min="1" step="0.5"
                            className={inp}
                            value={form.monthly_giving_amount}
                            onChange={e => setForm(f => ({ ...f, monthly_giving_amount: parseFloat(e.target.value) || 5 }))}
                          />
                          <p className="text-white/30 text-[10px] mt-1">Shown as the starting price in the banner</p>
                        </div>
                      </div>
                    )}

                    {/* Feature toggles */}
                    <div className="space-y-2.5 pt-1">
                      {([
                        { key: 'show_monthly_giving' as const, label: 'Display Monthly Giving banner', desc: 'Show monthly giving promo above tiles' },
                        { key: 'enable_gift_aid'      as const, label: 'Enable Gift Aid collection',   desc: 'Ask UK taxpayers to claim Gift Aid after tapping a tile' },
                        { key: 'tap_and_go'           as const, label: 'Just Tap & Go (no extras)',    desc: 'Tap tile → tap card directly — no gift aid, no extras' },
                      ] as const).map(({ key, label, desc }) => (
                        <label key={key} className="flex items-start gap-3 cursor-pointer p-3 rounded-xl transition-colors hover:bg-white/5">
                          <div className="relative flex-shrink-0 mt-0.5">
                            <input
                              type="checkbox"
                              className="sr-only"
                              checked={form[key]}
                              onChange={e => setForm(f => ({ ...f, [key]: e.target.checked }))}
                            />
                            <div
                              className="w-9 h-5 rounded-full transition-colors"
                              style={{ background: form[key] ? '#F59E0B' : 'rgba(255,255,255,0.12)' }}
                            >
                              <div
                                className="w-4 h-4 bg-white rounded-full shadow absolute top-0.5 transition-transform"
                                style={{ transform: form[key] ? 'translateX(18px)' : 'translateX(2px)' }}
                              />
                            </div>
                          </div>
                          <div>
                            <p className="text-white/80 text-xs font-bold">{label}</p>
                            <p className="text-white/35 text-[10px] mt-0.5">{desc}</p>
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {/* ── Project Donation Mode (Quick Donation devices only) ─────
                     Flips the Quick Donation client from the tap-and-go amount
                     tiles to a 9-tile category grid. Gated to QUICK_DONATION
                     device_type because that's the only app that reads the
                     donation_mode flag; Kiosk and Smart Display ignore it. */}
                {form.device_type === 'QUICK_DONATION' && (
                <div className="rounded-2xl p-4 space-y-3" style={{ background: 'rgba(255,153,51,0.08)', border: '1px solid rgba(255,153,51,0.35)' }}>
                  <p className="text-amber-400 text-xs font-bold uppercase tracking-wide">🪔 Donation Mode</p>
                  <p className="text-white/35 text-[10px]">Choose how the start screen looks on this kiosk. Quick Donation keeps today&apos;s amount tiles. Project Donation shows a category grid (Brick / Sq Ft / Materials / Volunteering / Pro Services / Business / General / Any Amount) with an optional anonymous tile.</p>

                  <div className="grid grid-cols-2 gap-2">
                    {([
                      { v: 'quick',   title: 'Quick Donation', desc: 'Today\'s tap-and-go amount tiles' },
                      { v: 'project', title: 'Project Donation', desc: 'Category tiles → tier picker → contact form' },
                    ] as const).map(opt => (
                      <button key={opt.v} type="button"
                        onClick={() => setForm(f => ({ ...f, donation_mode: opt.v }))}
                        className="rounded-xl p-3 text-left transition-all"
                        style={{
                          background: form.donation_mode === opt.v ? 'rgba(255,153,51,0.2)' : 'rgba(255,255,255,0.03)',
                          border: form.donation_mode === opt.v ? '1.5px solid #FF9933' : '1.5px solid rgba(255,255,255,0.08)',
                        }}>
                        <p className="text-white font-bold text-sm">{opt.title}</p>
                        <p className="text-white/50 text-[11px] mt-0.5">{opt.desc}</p>
                      </button>
                    ))}
                  </div>

                  {form.donation_mode === 'project' && (
                    <>
                      {/* Project multi-select: checkbox list of fundraising
                          projects, filtered to the device's branch (fallback:
                          all projects). Admin ticks up to 6; the tick order
                          becomes the ordered linked_project_ids array. */}
                      <div>
                        <p className={lbl} style={{ color: '#FDBA74' }}>
                          Linked Projects ({form.linked_project_ids.length}/6)
                        </p>
                        <div className="rounded-xl p-2 max-h-56 overflow-y-auto space-y-1"
                             style={{ background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.08)' }}>
                          {(() => {
                            const branchProjects = projects.filter(p => {
                              const pb = p.branch_id || ''
                              return pb && (pb === (form.branch_id || '') || pb === 'main')
                            })
                            if (projects.length === 0) {
                              return <p className="text-white/40 text-xs p-3 text-center">No projects yet. Create one at <a className="text-amber-400 underline" href="/projects">Admin → Projects</a>.</p>
                            }
                            if (branchProjects.length === 0) {
                              return <p className="text-white/40 text-xs p-3 text-center">No projects at branch <span className="font-mono text-amber-300">{form.branch_id || '(unset)'}</span> or at &apos;main&apos;. Create one at <a className="text-amber-400 underline" href="/projects">Admin → Projects</a>.</p>
                            }
                            return null
                          })()}
                          {projects
                            // Show projects at the device's branch, PLUS
                            // projects marked 'main' which the operator
                            // uses as the organisation-wide catch-all.
                            // Projects with an empty branch_id are still
                            // hidden (unassigned back-office rows).
                            .filter(p => {
                              const pb = p.branch_id || ''
                              const db = form.branch_id || ''
                              if (!pb) return false
                              return pb === db || pb === 'main'
                            })
                            .map(p => {
                              const checked = form.linked_project_ids.includes(p.id)
                              const atMax = !checked && form.linked_project_ids.length >= 6
                              return (
                                <label key={p.id}
                                       className={`flex items-center gap-3 p-2 rounded-lg cursor-pointer ${atMax ? 'opacity-40 cursor-not-allowed' : 'hover:bg-white/5'}`}>
                                  <input type="checkbox" className="w-4 h-4 accent-amber-500"
                                    disabled={atMax}
                                    checked={checked}
                                    onChange={e => setForm(f => {
                                      const list = e.target.checked
                                        ? [...f.linked_project_ids, p.id].slice(0, 6)
                                        : f.linked_project_ids.filter(id => id !== p.id)
                                      return { ...f, linked_project_ids: list }
                                    })} />
                                  <span className="text-white/80 text-sm flex-1 truncate">{p.name}</span>
                                  {checked && (
                                    <span className="text-amber-400 text-[10px] font-mono">
                                      #{form.linked_project_ids.indexOf(p.id) + 1}
                                    </span>
                                  )}
                                </label>
                              )
                            })}
                        </div>
                        <p className="text-white/30 text-[10px] mt-1">Numbered chips show the order on the kiosk. Tick in the order you want them to appear.</p>
                      </div>

                      {/* Tile picker: checkbox list of built-in tile types,
                          user ticks in the order they want them to appear. */}
                      <div>
                        <p className={lbl} style={{ color: '#FDBA74' }}>
                          Tiles shown on the start screen ({form.enabled_tiles.length || 8}/8)
                        </p>
                        <div className="rounded-xl p-2 space-y-1"
                             style={{ background: 'rgba(0,0,0,0.25)', border: '1px solid rgba(255,255,255,0.08)' }}>
                          {([
                            { id: 'brick',    label: '🧱 Brick' },
                            { id: 'sqft',     label: '📏 Square Feet' },
                            { id: 'material', label: '🗿 Materials' },
                            { id: 'volunt',   label: '🤝 Volunteering' },
                            { id: 'services', label: '🛠️ Professional Services' },
                            { id: 'business', label: '💼 Business Sponsorship' },
                            { id: 'general',  label: '🪔 General Donation' },
                            { id: 'any',      label: '£ Any Amount' },
                          ] as const).map(t => {
                            const list = form.enabled_tiles.length ? form.enabled_tiles : ['brick','sqft','material','volunt','services','business','general','any']
                            const checked = list.includes(t.id)
                            return (
                              <label key={t.id} className="flex items-center gap-3 p-2 rounded-lg cursor-pointer hover:bg-white/5">
                                <input type="checkbox" className="w-4 h-4 accent-amber-500"
                                  checked={checked}
                                  onChange={e => setForm(f => {
                                    const cur = f.enabled_tiles.length ? f.enabled_tiles : ['brick','sqft','material','volunt','services','business','general','any']
                                    const next = e.target.checked
                                      ? [...cur, t.id]
                                      : cur.filter(id => id !== t.id)
                                    return { ...f, enabled_tiles: next }
                                  })} />
                                <span className="text-white/80 text-sm flex-1">{t.label}</span>
                                {checked && (
                                  <span className="text-amber-400 text-[10px] font-mono">#{list.indexOf(t.id) + 1}</span>
                                )}
                              </label>
                            )
                          })}
                        </div>
                        <p className="text-white/30 text-[10px] mt-1">Leave everything ticked for the default layout. Untick to hide a tile.</p>
                      </div>

                      {/* Gupt Daan toggle */}
                      <label className="flex items-start gap-3 cursor-pointer p-3 rounded-xl transition-colors hover:bg-white/5">
                        <input type="checkbox" className="w-5 h-5 accent-amber-500 mt-0.5"
                          checked={form.gupt_daan_enabled}
                          onChange={e => setForm(f => ({ ...f, gupt_daan_enabled: e.target.checked }))} />
                        <div>
                          <p className="text-white font-bold text-sm">ॐ Enable Gupt Daan (anonymous) tile</p>
                          <p className="text-white/50 text-[11px] mt-0.5">A 9th tile that takes a card tap without asking for name / email / Gift Aid — donation saves anonymously with no receipt. Traditional temple practice.</p>
                        </div>
                      </label>

                      {/* Tier profile picker — shared across devices. Editable
                          at Settings → Tier Profiles. Empty = hardcoded defaults. */}
                      <div>
                        <p className={lbl} style={{ color: '#FDBA74' }}>
                          Tier Profile (brick labels, prices, images)
                        </p>
                        <select
                          className={inp}
                          value={form.tier_profile_id}
                          onChange={e => setForm(f => ({ ...f, tier_profile_id: e.target.value }))}>
                          <option value="">— Use defaults —</option>
                          {tierProfiles
                            .filter(p => !p.branch_id || p.branch_id === form.branch_id)
                            .map(p => (
                              <option key={p.id} value={p.id}>
                                {p.name}{p.branch_id ? '' : ' (global)'} · {p.device_count} device{p.device_count === 1 ? '' : 's'}
                              </option>
                            ))}
                        </select>
                        <p className="text-white/30 text-[10px] mt-1">
                          Attach a shared Tier Profile so this device uses admin-edited tier labels, prices and images instead of the hardcoded brick catalog. Manage profiles at <a href="/settings/tier-profiles" className="underline">Settings → Tier Profiles</a>.
                        </p>
                      </div>
                    </>
                  )}
                </div>
                )}

                {/* ── Device Login Credentials (all types) ────────────── */}
                {(form.device_type === 'KIOSK' || form.device_type === 'QUICK_DONATION' || form.device_type === 'SMART_DISPLAY') && (
                  <div className="rounded-2xl p-4 space-y-3" style={{ background: 'rgba(99,102,241,0.06)', border: '1px solid rgba(99,102,241,0.2)' }}>
                    <p className="text-indigo-400 text-xs font-bold uppercase tracking-wide">🔐 Device Login</p>
                    <p className="text-white/35 text-[10px]">Set credentials staff use to log in to this device. Used by Kiosk, Quick Donation, and Smart Display apps.</p>
                    <div className={row}>
                      <div>
                        <p className={lbl}>Username</p>
                        <input className={inp} value={form.device_username}
                          onChange={e => setForm(f => ({ ...f, device_username: e.target.value.trim() }))}
                          placeholder="e.g. wembley-1" autoComplete="off" />
                      </div>
                      <div>
                        <p className={lbl}>Password{editing && ' (leave blank to keep)'}</p>
                        <input type="password" className={inp} value={form.device_password}
                          onChange={e => setForm(f => ({ ...f, device_password: e.target.value }))}
                          placeholder={editing ? '••••••••' : 'Set password'}
                          autoComplete="new-password" />
                      </div>
                    </div>
                    {form.device_username && (
                      <p className="text-indigo-400/60 text-[10px]">
                        Login: <span className="font-mono font-bold">{form.device_username}</span> / {form.device_password ? '(new password set)' : '(existing password)'}
                      </p>
                    )}
                  </div>
                )}

                {/* ── Kiosk Branding ─────────────────────────────────── */}
                {(form.device_type === 'KIOSK' || form.device_type === 'QUICK_DONATION') && (
                  <div className="rounded-2xl p-4 space-y-4" style={{ background: 'rgba(255,153,51,0.06)', border: '1px solid rgba(255,153,51,0.18)' }}>
                    <p className="text-amber-400 text-xs font-bold uppercase tracking-wide">🎨 Kiosk Appearance</p>

                    <div>
                      <p className={lbl}>Theme</p>
                      <div className="grid grid-cols-3 gap-2">
                        {KIOSK_THEMES.map(t => {
                          const active = form.kiosk_theme === t.id
                          return (
                            <button
                              key={t.id} type="button"
                              onClick={() => setForm(f => ({ ...f, kiosk_theme: t.id }))}
                              className="rounded-xl p-2.5 text-left transition-all flex flex-col items-center gap-1"
                              style={{
                                background: active ? `${t.accent}20` : 'rgba(255,255,255,0.04)',
                                border: active ? `1.5px solid ${t.accent}80` : '1.5px solid rgba(255,255,255,0.08)',
                              }}
                            >
                              <div className="w-8 h-8 rounded-lg flex items-center justify-center text-lg" style={{ background: t.bg }}>
                                {t.emoji}
                              </div>
                              <p className="text-white text-[10px] font-bold text-center leading-tight">{t.name}</p>
                              {active && <span className="text-[9px] font-black" style={{ color: t.accent }}>✓ Active</span>}
                            </button>
                          )
                        })}
                      </div>
                      <p className="text-white/30 text-[10px] mt-1">Theme applied when device loads via token URL</p>
                    </div>

                    {/* Per-device staff-menu options — gear icon ⚙️ on the kiosk */}
                    <div>
                      <p className={lbl}>⚙️ Staff Menu (gear icon)</p>
                      <p className="text-white/30 text-[10px] mb-2">
                        Tick the actions you want visible in the kiosk gear menu on this device.
                        Hide an option if a particular kiosk shouldn't expose it (e.g. no admin link
                        on customer-facing displays).
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        {[
                          { key: 'test_print',  label: '🖨️ Test print receipt' },
                          { key: 'theme_cycle', label: '🎨 Cycle theme' },
                          { key: 'refresh',     label: '🔄 Refresh site' },
                          { key: 'admin',       label: '🔧 Admin settings' },
                        ].map(opt => {
                          const checked = form.menu_options?.[opt.key as keyof typeof form.menu_options] ?? true
                          return (
                            <label
                              key={opt.key}
                              className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer transition"
                              style={{
                                background: checked ? 'rgba(255,153,51,0.12)' : 'rgba(255,255,255,0.04)',
                                border: checked ? '1px solid rgba(255,153,51,0.4)' : '1px solid rgba(255,255,255,0.08)',
                              }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={e => setForm(f => ({
                                  ...f,
                                  menu_options: { ...(f.menu_options || {}), [opt.key]: e.target.checked },
                                }))}
                                className="accent-amber-500"
                              />
                              <span className="text-white/80 text-xs">{opt.label}</span>
                            </label>
                          )
                        })}
                      </div>
                    </div>

                    <div>
                      <p className={lbl}>Organisation Name</p>
                      <input className={inp} value={form.org_name} onChange={e => setForm(f => ({ ...f, org_name: e.target.value }))} placeholder="e.g. Shital (leave blank to use default)" />
                    </div>

                    <div>
                      <p className={lbl}>Logo URL</p>
                      <input className={inp} value={form.org_logo_url} onChange={e => setForm(f => ({ ...f, org_logo_url: e.target.value }))} placeholder="https://… (leave blank for Om symbol)" />
                      {form.org_logo_url && (
                        <div className="mt-2 flex items-center gap-3">
                          <img src={form.org_logo_url} alt="Logo preview" className="w-12 h-12 rounded-xl object-contain"
                            style={{ background: 'rgba(255,255,255,0.08)' }}
                            onError={e => { (e.currentTarget as HTMLImageElement).style.opacity = '0.3' }} />
                          <p className="text-white/30 text-[10px]">Logo preview</p>
                        </div>
                      )}
                    </div>

                    {/* Background colour override */}
                    <div>
                      <p className={lbl}>Background Colour Override</p>
                      <div className="flex flex-wrap gap-2 mb-2">
                        {[
                          { label: 'None (use theme)', value: '' },
                          { label: 'Deep Saffron',    value: '#1a0a00' },
                          { label: 'Crimson Night',   value: '#5C0000' },
                          { label: 'Royal Indigo',    value: '#0D0D2B' },
                          { label: 'Peacock Teal',    value: '#003333' },
                          { label: 'Lotus Cream',     value: '#FFF3E0' },
                          { label: 'Jasmine White',   value: '#FFF8E1' },
                          { label: 'Midnight Black',  value: '#0a0a0a' },
                          { label: 'Forest Green',    value: '#0d2b0d' },
                        ].map(opt => {
                          const active = form.bg_color === opt.value
                          return (
                            <button
                              key={opt.value} type="button"
                              onClick={() => setForm(f => ({ ...f, bg_color: opt.value }))}
                              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[10px] font-bold transition-all"
                              style={{
                                background: active ? 'rgba(255,153,51,0.2)' : 'rgba(255,255,255,0.05)',
                                border: active ? '1.5px solid rgba(255,153,51,0.6)' : '1.5px solid rgba(255,255,255,0.1)',
                                color: active ? '#FF9933' : 'rgba(255,255,255,0.6)',
                              }}
                            >
                              {opt.value && (
                                <span
                                  className="w-3.5 h-3.5 rounded-full flex-shrink-0"
                                  style={{ background: opt.value, border: '1px solid rgba(255,255,255,0.2)' }}
                                />
                              )}
                              {opt.label}
                            </button>
                          )
                        })}
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="color"
                          value={form.bg_color || '#1a0a00'}
                          onChange={e => setForm(f => ({ ...f, bg_color: e.target.value }))}
                          className="w-8 h-8 rounded-lg cursor-pointer border-0 bg-transparent"
                          title="Pick custom colour"
                        />
                        <input
                          className={`${inp} flex-1`}
                          value={form.bg_color}
                          onChange={e => setForm(f => ({ ...f, bg_color: e.target.value }))}
                          placeholder="e.g. #1a0a00 or linear-gradient(…) — blank = use theme"
                        />
                      </div>
                      <p className="text-white/30 text-[10px] mt-1">Overrides the theme background with a solid colour or CSS gradient</p>
                    </div>
                  </div>
                )}

                {/* ── Hardware info ───────────────────────────────────── */}
                <div className={row}>
                  <div>
                    <p className={lbl}>Serial Number</p>
                    <input className={inp} value={form.serial_number} onChange={e => setForm(f => ({ ...f, serial_number: e.target.value }))} placeholder="Optional" />
                  </div>
                  <div>
                    <p className={lbl}>IP Address</p>
                    <input className={inp} value={form.ip_address} onChange={e => setForm(f => ({ ...f, ip_address: e.target.value }))} placeholder="e.g. 192.168.1.50" />
                  </div>
                </div>

                <div>
                  <p className={lbl}>Notes</p>
                  <textarea className={`${inp} resize-none`} rows={2} value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} placeholder="Internal notes" />
                </div>

                {error && (
                  <div className="rounded-xl px-4 py-3 text-sm font-medium" style={{ background: '#7f1d1d30', border: '1px solid #7f1d1d80', color: '#FCA5A5' }}>
                    {error}
                  </div>
                )}
              </div>

              {/* Drawer footer */}
              <div className="px-6 py-4 flex gap-3 flex-shrink-0" style={{ borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                <button
                  onClick={() => setDrawerOpen(false)}
                  className="flex-1 py-3 rounded-xl text-white/60 hover:text-white font-bold text-sm transition-colors"
                  style={{ border: '1px solid rgba(255,255,255,0.1)' }}
                >
                  Cancel
                </button>
                <button
                  onClick={handleSave}
                  disabled={saving}
                  className="flex-2 px-8 py-3 rounded-xl text-white font-black text-sm transition-all active:scale-95 disabled:opacity-50"
                  style={{ background: 'linear-gradient(135deg,#B91C1C,#7f1010)', boxShadow: '0 4px 14px rgba(185,28,28,0.3)', flex: 2 }}
                >
                  {saving ? 'Saving…' : editing ? 'Save Changes' : 'Create Device'}
                </button>
              </div>
              </div>{/* ← close rounded-2xl panel */}
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  )
}
