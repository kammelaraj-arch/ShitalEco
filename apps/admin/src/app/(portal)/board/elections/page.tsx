'use client'
// Board Elections — multi-candidate voting for Chairman, Vice Chair, officer posts.
// Resolutions handle single yes/no decisions; this page handles "which of these N
// candidates gets the seat". See backend/board_elections.py for the status flow.

import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'

type ElectionStatus = 'DRAFT' | 'OPEN' | 'VOTING' | 'PENDING_APPROVAL' | 'CLOSED' | 'DEFERRED' | 'CANCELLED' | 'VOID'
type MajorityRule = 'SIMPLE' | 'TWO_THIRDS' | 'ABSOLUTE'

interface CharityRole {
  code: string
  category: string
  label: string
  term_years: number
  default_majority: MajorityRule
  seats: number
  governance: string
}

interface ElectionRow {
  id: string
  title: string
  position: string
  status: ElectionStatus
  secret_ballot: boolean
  opened_at: string | null
  closed_at: string | null
  winner_candidate_id: string | null
  created_at: string
  candidate_count: number
  vote_count: number
  role_code: string
  seats: number
  deferred_to: string | null
}

interface Candidate {
  id: string
  nominee_name: string
  nominee_bio: string
  withdrew_at: string | null
  vote_count: number
}

interface VoteRow {
  id: string
  candidate_id: string
  voter_user_id: string
  voter_name: string
  cast_at: string
}

interface ElectionDetail {
  election: {
    id: string
    title: string
    position: string
    description: string
    status: ElectionStatus
    secret_ballot: boolean
    opened_at: string | null
    closed_at: string | null
    winner_candidate_id: string | null
    resolution_note: string
    role_code: string
    term_years: number
    quorum_required: number
    majority_required: MajorityRule
    seats: number
    returning_officer: string
    deferred_to: string | null
    cancelled_reason: string
    void_reason: string
  }
  candidates: Candidate[]
  votes: VoteRow[]
  my_vote_candidate_id: string
}

interface VoterRow {
  id: string
  voter_kind: string
  source_ref: string
  full_name: string
  email: string
  invite_sent_at: string | null
  opened_at: string | null
  voted_at: string | null
  failed_attempts: number
  locked_until: string | null
  created_at: string
}

interface GoverningDoc {
  id: string
  title: string
  filename: string
  summary: string
  mime: string
  available: boolean
  size_bytes: number
}

export default function BoardElectionsPage() {
  const [list, setList] = useState<ElectionRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [detail, setDetail] = useState<ElectionDetail | null>(null)
  // New-election wizard: 3 steps — Basics & Governance → Candidates → Voters.
  const [showNew, setShowNew] = useState(false)
  const [wizStep, setWizStep] = useState<1 | 2 | 3>(1)
  const [wizCreatedId, setWizCreatedId] = useState<string>('')
  const [roles, setRoles] = useState<CharityRole[]>([])
  const [newForm, setNewForm] = useState({
    title: '', position: '', description: '',
    role_code: 'TRUSTEE' as string,
    term_years: 3 as number,
    quorum_required: 0 as number,
    majority_required: 'SIMPLE' as MajorityRule,
    seats: 1 as number,
    returning_officer: '' as string,
    secret_ballot: false,
  })

  const selectedRole = roles.find(r => r.code === newForm.role_code)
  const rolesByCategory = roles.reduce<Record<string, CharityRole[]>>((acc, r) => {
    (acc[r.category] = acc[r.category] || []).push(r); return acc
  }, {})

  // Load role catalog once on first open of the wizard.
  useEffect(() => {
    if (!showNew || roles.length > 0) return
    apiFetch<{ roles: CharityRole[] }>('/admin/board/elections/roles')
      .then(r => setRoles(r.roles || []))
      .catch(() => {})
  }, [showNew, roles.length])

  function applyRole(code: string) {
    const r = roles.find(x => x.code === code)
    if (!r) { setNewForm(p => ({ ...p, role_code: code })); return }
    setNewForm(p => ({
      ...p,
      role_code:         code,
      term_years:        r.term_years,
      majority_required: r.default_majority,
      seats:             r.seats,
    }))
  }
  // People picker state. Candidates are selected from existing trustees /
  // staff / employees / volunteers rather than typed as free text so
  // two elections for the same person don't end up with slightly
  // different spellings that can't be de-duped.
  const [showPicker, setShowPicker] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const [pickerKind, setPickerKind]   = useState<'all' | 'trustees' | 'staff' | 'employees' | 'volunteers'>('all')
  const [pickerResults, setPickerResults] = useState<Array<{ id: string; full_name: string; email: string; role: string; kind: string }>>([])
  const [pickerBusy, setPickerBusy] = useState(false)
  const [pickBio, setPickBio] = useState('')

  // Voter roster state — the magic-link ballot roster for THIS election.
  const [voters, setVoters] = useState<VoterRow[]>([])
  const [showVoterPicker, setShowVoterPicker] = useState(false)
  const [voterQuery, setVoterQuery] = useState('')
  const [voterKind,  setVoterKind]  = useState<'all' | 'trustees' | 'staff' | 'employees' | 'volunteers'>('all')
  const [voterResults, setVoterResults] = useState<Array<{ id: string; full_name: string; email: string; role: string; kind: string }>>([])
  const [voterBusy, setVoterBusy] = useState(false)
  const [showAddFree, setShowAddFree] = useState(false)
  const [freeForm, setFreeForm] = useState({ full_name: '', email: '', voter_kind: 'TRUSTEE' })
  const [sendingInvites, setSendingInvites] = useState(false)

  // Governing documents — SHITAL Memorandum & Articles, by-laws, etc.
  const [govDocs, setGovDocs] = useState<GoverningDoc[]>([])
  const [emailModalDoc, setEmailModalDoc] = useState<GoverningDoc | null>(null)
  const [emailForm, setEmailForm] = useState({ to_email: '', message: '' })
  const [sendingDoc, setSendingDoc] = useState(false)

  useEffect(() => {
    apiFetch<{ items: GoverningDoc[] }>('/admin/governing-documents')
      .then(r => setGovDocs(r.items || []))
      .catch(() => {})
  }, [])

  function downloadGovDoc(id: string) {
    const token = typeof window !== 'undefined' ? localStorage.getItem('shital_access_token') || '' : ''
    fetch(`/api/v1/admin/governing-documents/${id}/download`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async r => {
        if (!r.ok) throw new Error(`Download failed (${r.status})`)
        const disposition = r.headers.get('content-disposition') || ''
        const m = /filename="?([^";]+)"?/.exec(disposition)
        const filename = m?.[1] || `${id}.pdf`
        const blob = await r.blob()
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url; a.download = filename
        document.body.appendChild(a); a.click(); a.remove()
        URL.revokeObjectURL(url)
      })
      .catch(e => setError(e instanceof Error ? e.message : 'Download failed'))
  }

  async function emailGovDoc() {
    if (!emailModalDoc) return
    const to = emailForm.to_email.trim()
    if (!/^.+@.+\..+$/.test(to)) { setError('Enter a valid email address'); return }
    setSendingDoc(true)
    try {
      await apiFetch(`/admin/governing-documents/${emailModalDoc.id}/email`, {
        method: 'POST',
        body: JSON.stringify({ to_email: to, message: emailForm.message }),
      })
      setEmailModalDoc(null)
      setEmailForm({ to_email: '', message: '' })
      alert(`Sent ${emailModalDoc.title} to ${to}.`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Email failed')
    } finally { setSendingDoc(false) }
  }

  const reload = useCallback(async () => {
    setLoading(true); setError('')
    try {
      const r = await apiFetch<{ items: ElectionRow[] }>('/admin/board/elections')
      setList(r.items || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load elections')
    } finally { setLoading(false) }
  }, [])

  const loadVoters = useCallback(async (id: string) => {
    try {
      const r = await apiFetch<{ items: VoterRow[] }>(`/admin/board/elections/${id}/voters`)
      setVoters(r.items || [])
    } catch {
      setVoters([])
    }
  }, [])

  const openDetail = useCallback(async (id: string) => {
    setPicked(id); setError('')
    try {
      const r = await apiFetch<ElectionDetail>(`/admin/board/elections/${id}`)
      setDetail(r)
      await loadVoters(id)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load election')
    }
  }, [loadVoters])

  const runVoterSearch = useCallback(async () => {
    if (!showVoterPicker) return
    setVoterBusy(true)
    try {
      const qs = new URLSearchParams({ kind: voterKind, limit: '30' })
      if (voterQuery.trim()) qs.set('q', voterQuery.trim())
      const r = await apiFetch<{ items: typeof voterResults }>(`/admin/board/elections/people-picker?${qs}`)
      setVoterResults(r.items || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'People search failed')
    } finally { setVoterBusy(false) }
  }, [showVoterPicker, voterQuery, voterKind])

  useEffect(() => {
    if (!showVoterPicker) return
    const t = setTimeout(() => { void runVoterSearch() }, 250)
    return () => clearTimeout(t)
  }, [showVoterPicker, voterQuery, voterKind, runVoterSearch])

  async function addVoterFromPicker(r: { id: string; full_name: string; email: string; kind: string }) {
    if (!picked) return
    if (!r.email) { setError(`${r.full_name} has no email on file — add one in their register first.`); return }
    try {
      await apiFetch(`/admin/board/elections/${picked}/voters`, {
        method: 'POST',
        body: JSON.stringify({
          full_name:  r.full_name,
          email:      r.email,
          voter_kind: r.kind.toUpperCase(),
          source_ref: `${r.kind}:${r.id}`,
        }),
      })
      await loadVoters(picked)
    } catch (e) { setError(e instanceof Error ? e.message : 'Add voter failed') }
  }

  async function addVoterFreeText() {
    if (!picked) return
    if (!freeForm.full_name.trim() || !freeForm.email.trim()) {
      setError('Name and email are required'); return
    }
    try {
      await apiFetch(`/admin/board/elections/${picked}/voters`, {
        method: 'POST', body: JSON.stringify(freeForm),
      })
      setShowAddFree(false)
      setFreeForm({ full_name: '', email: '', voter_kind: 'TRUSTEE' })
      await loadVoters(picked)
    } catch (e) { setError(e instanceof Error ? e.message : 'Add voter failed') }
  }

  async function importAllTrustees() {
    if (!picked) return
    if (!confirm('Add every active trustee (with an email on file) as a voter?')) return
    try {
      const r = await apiFetch<{ added: number; skipped: number }>(
        `/admin/board/elections/${picked}/voters/import-trustees`,
        { method: 'POST' },
      )
      await loadVoters(picked)
      alert(`${r.added} added, ${r.skipped} skipped (already on roster or missing email).`)
    } catch (e) { setError(e instanceof Error ? e.message : 'Import failed') }
  }

  async function removeVoter(vid: string) {
    if (!picked || !confirm('Remove this voter from the roster?')) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/voters/${vid}`, { method: 'DELETE' })
      await loadVoters(picked)
    } catch (e) { setError(e instanceof Error ? e.message : 'Remove failed') }
  }

  async function sendInvites(resendAll = false) {
    if (!picked) return
    const unsent = voters.filter(v => !v.invite_sent_at).length
    const msg = resendAll
      ? `Re-send a NEW ballot link to ALL ${voters.length} voters? Any previous link they received will be invalidated.`
      : `Send ballot links to ${unsent} voter${unsent === 1 ? '' : 's'} who haven't been emailed yet?`
    if (!confirm(msg)) return
    setSendingInvites(true)
    try {
      const qs = resendAll ? '?resend_all=true' : ''
      const r = await apiFetch<{ sent: number; errors: Array<{ email: string; error: string }> }>(
        `/admin/board/elections/${picked}/send-invites${qs}`, { method: 'POST' },
      )
      await loadVoters(picked)
      if (r.errors && r.errors.length > 0) {
        alert(`Sent ${r.sent}. Failures:\n${r.errors.map(e => `• ${e.email}: ${e.error}`).join('\n')}`)
      } else {
        alert(`Sent ${r.sent} invite${r.sent === 1 ? '' : 's'}.`)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Send invites failed')
    } finally { setSendingInvites(false) }
  }

  async function resendOne(vid: string) {
    if (!picked || !confirm('Re-send a NEW ballot link to this voter? Any previous link will be invalidated.')) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/voters/${vid}/resend`, { method: 'POST' })
      await loadVoters(picked)
    } catch (e) { setError(e instanceof Error ? e.message : 'Resend failed') }
  }

  useEffect(() => { void reload() }, [reload])

  function resetWizard() {
    setWizStep(1)
    setWizCreatedId('')
    setNewForm({
      title: '', position: '', description: '',
      role_code: 'TRUSTEE', term_years: 3, quorum_required: 0,
      majority_required: 'SIMPLE', seats: 1, returning_officer: '',
      secret_ballot: false,
    })
  }

  async function createNew() {
    if (!newForm.title.trim()) { setError('Title is required'); return }
    try {
      const r = await apiFetch<{ id: string }>('/admin/board/elections', {
        method: 'POST', body: JSON.stringify(newForm),
      })
      await reload()
      if (r?.id) {
        setWizCreatedId(r.id)
        setPicked(r.id)
        // Load the detail into the UI so the Candidate/Voter sections
        // the wizard inlines in Steps 2–3 can hit the right election.
        await openDetail(r.id)
        setWizStep(2)
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Create failed') }
  }

  async function deferElection() {
    if (!picked) return
    const date = window.prompt('Postpone to date (YYYY-MM-DD):', '')
    if (!date) return
    const note = window.prompt('Why is it being deferred? (shown on the election record)', '') || ''
    try {
      await apiFetch(`/admin/board/elections/${picked}/defer`, {
        method: 'POST', body: JSON.stringify({ deferred_to: date, note }),
      })
      await openDetail(picked); await reload()
    } catch (e) { setError(e instanceof Error ? e.message : 'Defer failed') }
  }

  async function cancelElection() {
    if (!picked) return
    const reason = window.prompt('Cancel this election permanently. Reason for the audit trail:', '')
    if (reason === null) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/cancel`, {
        method: 'POST', body: JSON.stringify({ reason }),
      })
      await openDetail(picked); await reload()
    } catch (e) { setError(e instanceof Error ? e.message : 'Cancel failed') }
  }

  async function approveResult() {
    if (!picked) return
    if (!confirm('Approve this result and announce it? This is the formal Chair sign-off — the outcome becomes final and is published to voters.')) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/approve-result`, { method: 'POST' })
      await openDetail(picked); await reload()
    } catch (e) { setError(e instanceof Error ? e.message : 'Approval failed') }
  }

  async function rejectResult() {
    if (!picked) return
    const choice = window.prompt('Reject the result. Type "reopen" to resume voting (votes kept), or "void" to mark the election void. Then enter a reason on the next prompt.', 'reopen')
    if (choice === null) return
    const reopen = choice.toLowerCase().trim() === 'reopen'
    const reason = window.prompt('Reason for rejection (audit trail):', '') || ''
    try {
      await apiFetch(`/admin/board/elections/${picked}/reject-result`, {
        method: 'POST', body: JSON.stringify({ reason, reopen }),
      })
      await openDetail(picked); await reload()
    } catch (e) { setError(e instanceof Error ? e.message : 'Rejection failed') }
  }

  async function reopenDeferred() {
    if (!picked) return
    if (!confirm('Move this deferred election back to DRAFT so candidates / voters can be updated and voting re-opened?')) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/reopen-from-deferred`, { method: 'POST' })
      await openDetail(picked); await reload()
    } catch (e) { setError(e instanceof Error ? e.message : 'Reopen failed') }
  }

  function exportCsv() {
    if (!picked) return
    const token = typeof window !== 'undefined' ? localStorage.getItem('shital_access_token') || '' : ''
    // Fetch with Bearer header, then trigger download — can't put the
    // token in the href.
    fetch(`/api/v1/admin/board/elections/${picked}/export.csv`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(r => r.blob())
      .then(b => {
        const url = URL.createObjectURL(b)
        const a = document.createElement('a')
        a.href = url
        a.download = `election-${picked}.csv`
        document.body.appendChild(a); a.click(); a.remove()
        URL.revokeObjectURL(url)
      })
      .catch(e => setError(e instanceof Error ? e.message : 'Export failed'))
  }

  const runPickerSearch = useCallback(async () => {
    if (!showPicker) return
    setPickerBusy(true)
    try {
      const qs = new URLSearchParams({ kind: pickerKind, limit: '30' })
      if (pickerQuery.trim()) qs.set('q', pickerQuery.trim())
      const r = await apiFetch<{ items: typeof pickerResults }>(`/admin/board/elections/people-picker?${qs}`)
      setPickerResults(r.items || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'People search failed')
    } finally { setPickerBusy(false) }
  }, [showPicker, pickerQuery, pickerKind])

  useEffect(() => {
    if (!showPicker) return
    const t = setTimeout(() => { void runPickerSearch() }, 250)
    return () => clearTimeout(t)
  }, [showPicker, pickerQuery, pickerKind, runPickerSearch])

  async function addPickedCandidate(name: string) {
    if (!picked || !name.trim()) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/candidates`, {
        method: 'POST',
        body: JSON.stringify({ nominee_name: name, nominee_bio: pickBio }),
      })
      setPickBio('')
      setShowPicker(false)
      setPickerQuery('')
      await openDetail(picked)
    } catch (e) { setError(e instanceof Error ? e.message : 'Add candidate failed') }
  }

  async function removeCandidate(cid: string) {
    if (!picked || !confirm('Remove this candidate?')) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/candidates/${cid}`, { method: 'DELETE' })
      await openDetail(picked)
    } catch (e) { setError(e instanceof Error ? e.message : 'Remove failed') }
  }

  async function openVoting() {
    if (!picked) return
    if (!confirm('Lock the candidate list and open voting? Candidates can no longer be edited.')) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/open`, { method: 'POST' })
      await openDetail(picked); await reload()
    } catch (e) { setError(e instanceof Error ? e.message : 'Open failed') }
  }

  async function vote(cid: string) {
    if (!picked) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/vote`, {
        method: 'POST', body: JSON.stringify({ candidate_id: cid }),
      })
      await openDetail(picked)
    } catch (e) { setError(e instanceof Error ? e.message : 'Vote failed') }
  }

  async function closeVoting() {
    if (!picked) return
    if (!confirm('Close voting and compute the winner?')) return
    try {
      const r = await apiFetch<{ tied: boolean; winner: string }>(`/admin/board/elections/${picked}/close`, { method: 'POST' })
      if (r.tied) alert('Election tied. Open the election to see the tied candidates and use "Resolve tie" to stamp the final winner.')
      await openDetail(picked); await reload()
    } catch (e) { setError(e instanceof Error ? e.message : 'Close failed') }
  }

  async function resolveTie(cid: string) {
    if (!picked) return
    const note = window.prompt('How was the tie resolved? (e.g. "Chair\'s casting vote", "Coin toss at 15 Dec meeting", "Re-vote at next AGM")', '')
    if (note === null) return
    try {
      await apiFetch(`/admin/board/elections/${picked}/resolve-tie`, {
        method: 'POST',
        body: JSON.stringify({ winner_candidate_id: cid, note }),
      })
      await openDetail(picked)
    } catch (e) { setError(e instanceof Error ? e.message : 'Resolve-tie failed') }
  }

  async function del(id: string) {
    if (!confirm('Delete this election? This cannot be undone.')) return
    try {
      await apiFetch(`/admin/board/elections/${id}`, { method: 'DELETE' })
      if (picked === id) { setPicked(null); setDetail(null) }
      await reload()
    } catch (e) { setError(e instanceof Error ? e.message : 'Delete failed') }
  }

  const statusPill = (s: string) =>
    s === 'DRAFT'            ? 'bg-slate-500/20 text-slate-300 border-slate-500/30' :
    s === 'OPEN' || s === 'VOTING' ? 'bg-amber-500/20 text-amber-300 border-amber-500/30' :
    s === 'PENDING_APPROVAL' ? 'bg-purple-500/20 text-purple-300 border-purple-500/30' :
    s === 'CLOSED'           ? 'bg-green-500/20 text-green-300 border-green-500/30' :
    s === 'DEFERRED'         ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' :
    s === 'CANCELLED'        ? 'bg-zinc-500/20 text-zinc-300 border-zinc-500/30' :
    s === 'VOID'             ? 'bg-red-500/20 text-red-300 border-red-500/30' :
                               'bg-slate-500/20 text-slate-300 border-slate-500/30'

  const statusLabel = (s: string) =>
    s === 'DRAFT'            ? 'DRAFT (setup)' :
    s === 'OPEN' || s === 'VOTING' ? 'VOTING OPEN' :
    s === 'PENDING_APPROVAL' ? '⏳ AWAITING CHAIR APPROVAL' :
    s === 'CLOSED'           ? 'CLOSED (result declared)' :
    s === 'DEFERRED'         ? 'DEFERRED' :
    s === 'CANCELLED'        ? 'CANCELLED' :
    s === 'VOID'             ? 'VOID (quorum/majority not met)' :
                               s

  const majorityLabel = (m: string) =>
    m === 'TWO_THIRDS' ? 'Two-thirds majority' :
    m === 'ABSOLUTE'   ? 'Absolute majority' :
                         'Simple majority'

  return (
    <div className="min-h-screen p-6 space-y-4">
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-3xl font-black text-white">🗳️ Board Elections</h1>
          <p className="text-white/50 text-sm">Multi-candidate voting for Chairman, Vice Chair, and officer posts.</p>
        </div>
        <button onClick={() => setShowNew(true)}
          className="px-4 py-2 rounded-xl bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30">
          + New election
        </button>
      </header>

      {error && <div className="rounded-xl border border-red-500/30 bg-red-500/10 text-red-300 px-4 py-2 text-sm">{error}</div>}

      {/* Governing documents — SHITAL Articles, Memorandum, etc. */}
      {govDocs.length > 0 && (
        <section className="rounded-2xl border border-indigo-500/30 bg-indigo-500/5 p-4">
          <div className="flex items-start justify-between gap-3 mb-2">
            <div>
              <h3 className="text-indigo-200 text-xs font-bold uppercase tracking-widest">📘 Governing documents</h3>
              <p className="text-white/50 text-[11px]">The authoritative source for trustee rules, quorum, notice periods, and majorities cited in every election wizard.</p>
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {govDocs.map(d => (
              <div key={d.id} className={`rounded-xl border p-3 ${d.available ? 'border-white/10 bg-white/5' : 'border-red-500/30 bg-red-500/5'}`}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-white font-bold text-sm">{d.title}</p>
                    <p className="text-white/60 text-[11px] mt-1 leading-relaxed">{d.summary}</p>
                    <p className="text-white/40 text-[10px] mt-1">
                      {d.available ? `${(d.size_bytes / 1024).toFixed(0)} KB · ${d.mime}` : 'file missing on server'}
                    </p>
                  </div>
                  <div className="shrink-0 flex flex-col gap-1">
                    <button onClick={() => downloadGovDoc(d.id)}
                      disabled={!d.available}
                      className="text-[11px] px-3 py-1 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30 disabled:opacity-40 whitespace-nowrap">
                      ⬇ Download
                    </button>
                    <button onClick={() => { setEmailModalDoc(d); setEmailForm({ to_email: '', message: '' }) }}
                      disabled={!d.available}
                      className="text-[11px] px-3 py-1 rounded-lg bg-indigo-500/20 border border-indigo-400/40 text-indigo-300 font-bold hover:bg-indigo-500/30 disabled:opacity-40 whitespace-nowrap">
                      ✉ Email
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <div className="grid grid-cols-12 gap-4">
        {/* ── List ────────────────────────────────── */}
        <aside className="col-span-4 space-y-2">
          <h2 className="text-white/60 text-xs font-bold uppercase tracking-widest">All elections</h2>
          {loading ? <p className="text-white/40">Loading…</p> : list.length === 0 ? (
            <p className="text-white/40 text-sm italic">No elections yet. Create the first one above.</p>
          ) : list.map(e => (
            <button key={e.id} onClick={() => openDetail(e.id)}
              className={`w-full text-left rounded-xl border p-3 transition-colors
                ${picked === e.id ? 'border-saffron-400/40 bg-saffron-400/5' : 'border-white/10 bg-white/3 hover:bg-white/5'}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-bold text-white truncate">{e.title}</p>
                  {e.position && <p className="text-white/50 text-xs">{e.position}</p>}
                </div>
                <span className={`shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full border ${statusPill(e.status)}`}>
                  {statusLabel(e.status)}
                </span>
              </div>
              <div className="flex gap-3 mt-2 text-[11px] text-white/50">
                <span>{e.candidate_count} candidate{e.candidate_count === 1 ? '' : 's'}</span>
                <span>{e.vote_count} vote{e.vote_count === 1 ? '' : 's'}</span>
                {e.secret_ballot && <span className="text-indigo-300">🔒 secret</span>}
              </div>
            </button>
          ))}
        </aside>

        {/* ── Detail ─────────────────────────────── */}
        <main className="col-span-8">
          {!detail ? (
            <div className="rounded-xl border border-dashed border-white/10 p-8 text-center text-white/40 text-sm">
              Pick an election on the left, or create a new one.
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs uppercase tracking-widest text-white/50">{detail.election.position || 'Position'}</p>
                  <h2 className="text-2xl font-black text-white">{detail.election.title}</h2>
                  {detail.election.description && <p className="text-white/60 text-sm mt-1">{detail.election.description}</p>}
                </div>
                <div className="flex flex-col items-end gap-1">
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${statusPill(detail.election.status)}`}>{statusLabel(detail.election.status)}</span>
                  <div className="flex flex-wrap gap-2 justify-end">
                    {detail.election.status === 'DRAFT' && (
                      <button onClick={() => del(detail.election.id)}
                        className="text-xs text-red-400/70 hover:text-red-400 underline">Delete</button>
                    )}
                    {(detail.election.status === 'DRAFT' || detail.election.status === 'OPEN' || detail.election.status === 'VOTING') && (
                      <>
                        <button onClick={deferElection}
                          className="text-xs text-indigo-300/80 hover:text-indigo-300 underline">Defer</button>
                        <button onClick={cancelElection}
                          className="text-xs text-zinc-400/80 hover:text-zinc-300 underline">Cancel</button>
                      </>
                    )}
                    {detail.election.status === 'PENDING_APPROVAL' && (
                      <>
                        <button onClick={approveResult}
                          className="text-xs px-3 py-1 rounded-lg bg-green-500/20 border border-green-400/40 text-green-300 font-bold hover:bg-green-500/30">
                          ✓ Approve result (Chair sign-off)
                        </button>
                        <button onClick={rejectResult}
                          className="text-xs text-red-400/80 hover:text-red-400 underline">Reject / Re-open</button>
                      </>
                    )}
                    {detail.election.status === 'DEFERRED' && (
                      <button onClick={reopenDeferred}
                        className="text-xs text-saffron-300 hover:text-saffron-200 underline">Reopen → DRAFT</button>
                    )}
                    {(detail.election.status === 'CLOSED' || detail.election.status === 'VOID' || detail.election.status === 'CANCELLED') && (
                      <button onClick={exportCsv}
                        className="text-xs text-green-300 hover:text-green-200 underline">⬇ Export CSV</button>
                    )}
                  </div>
                </div>
              </div>

              {/* Governance info ribbon */}
              <section className="rounded-2xl border border-indigo-500/30 bg-indigo-500/5 p-3">
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
                  <span className="text-indigo-300 font-bold">📘 Governance</span>
                  <span className="text-white/70">Role: <b className="text-white">{detail.election.role_code}</b></span>
                  {detail.election.term_years > 0 && (
                    <span className="text-white/70">Term: <b className="text-white">{detail.election.term_years}y</b></span>
                  )}
                  <span className="text-white/70">Seats: <b className="text-white">{detail.election.seats}</b></span>
                  <span className="text-white/70">Majority: <b className="text-white">{majorityLabel(detail.election.majority_required)}</b></span>
                  {detail.election.quorum_required > 0 && (
                    <span className="text-white/70">Quorum: <b className="text-white">{detail.election.quorum_required}</b> voters</span>
                  )}
                  {detail.election.returning_officer && (
                    <span className="text-white/70">Returning officer: <b className="text-white">{detail.election.returning_officer}</b></span>
                  )}
                  {detail.election.secret_ballot && <span className="text-indigo-300 font-bold">🔒 secret ballot</span>}
                </div>
                {detail.election.status === 'DEFERRED' && detail.election.deferred_to && (
                  <p className="text-indigo-200 text-xs mt-2">
                    ⏸ Deferred to <b>{detail.election.deferred_to}</b>
                  </p>
                )}
                {detail.election.status === 'VOID' && detail.election.void_reason && (
                  <p className="text-red-200 text-xs mt-2">
                    ⚠️ Voided: {detail.election.void_reason}
                  </p>
                )}
                {detail.election.status === 'CANCELLED' && detail.election.cancelled_reason && (
                  <p className="text-zinc-300 text-xs mt-2">
                    ✖ Cancelled: {detail.election.cancelled_reason}
                  </p>
                )}
              </section>

              {/* Empty-roster banner — surfaces the "add voters" workflow
                  for elections that were opened before anyone was added */}
              {voters.length === 0 && detail.election.status !== 'CLOSED' && (
                <section className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 space-y-2">
                  <h3 className="text-amber-200 font-bold text-sm">⚠️ No voters on the roster — no one can cast a ballot</h3>
                  <p className="text-amber-100/70 text-xs">
                    Add trustees (or any voters) to this election so they can receive a ballot link. The voters section is further down this page — you can also add them with these shortcuts:
                  </p>
                  <div className="flex gap-2 flex-wrap">
                    <button onClick={importAllTrustees}
                      className="text-xs px-3 py-1.5 rounded-lg bg-indigo-500/30 border border-indigo-400/60 text-indigo-100 font-bold hover:bg-indigo-500/40">
                      ⬇ Import active trustees
                    </button>
                    <button onClick={() => { setShowVoterPicker(true); setVoterQuery(''); setVoterResults([]) }}
                      className="text-xs px-3 py-1.5 rounded-lg bg-saffron-500/30 border border-saffron-400/60 text-saffron-100 font-bold hover:bg-saffron-500/40">
                      🔍 Add from register
                    </button>
                    <button onClick={() => setShowAddFree(true)}
                      className="text-xs px-3 py-1.5 rounded-lg bg-white/10 border border-white/20 text-white/80 hover:bg-white/20">
                      + By name & email
                    </button>
                  </div>
                </section>
              )}

              {/* Candidates */}
              <section className="rounded-2xl border border-white/10 bg-white/3 p-4">
                <div className="flex items-center justify-between mb-3">
                  <h3 className="text-white/70 text-xs uppercase tracking-widest font-bold">Candidates</h3>
                  {detail.election.status === 'DRAFT' && detail.candidates.length >= 2 && (
                    <button onClick={openVoting}
                      className="text-xs px-3 py-1 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-300 font-bold hover:bg-amber-500/30">
                      🔓 Open voting
                    </button>
                  )}
                </div>
                {detail.candidates.length === 0 ? (
                  <p className="text-white/40 text-sm italic">No candidates yet. Add at least 2 to open voting.</p>
                ) : (
                  <ul className="space-y-2">
                    {detail.candidates.map(c => {
                      const isWinner = detail.election.winner_candidate_id === c.id
                      const isMyVote = detail.my_vote_candidate_id === c.id
                      return (
                        <li key={c.id} className={`rounded-xl border p-3 ${
                          isWinner ? 'border-green-400/60 bg-green-400/5' :
                          isMyVote ? 'border-saffron-400/60 bg-saffron-400/5' :
                                     'border-white/10 bg-white/3'
                        }`}>
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                {isWinner && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-green-500/20 text-green-300 border border-green-500/30">★ WINNER</span>}
                                {isMyVote && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-saffron-500/20 text-saffron-300 border border-saffron-500/30">your vote</span>}
                                <p className="font-bold text-white">{c.nominee_name}</p>
                              </div>
                              {c.nominee_bio && <p className="text-white/50 text-xs mt-0.5">{c.nominee_bio}</p>}
                              {(detail.election.status === 'CLOSED' || !detail.election.secret_ballot) && (
                                <p className="text-white/40 text-xs mt-1">{c.vote_count} vote{c.vote_count === 1 ? '' : 's'}</p>
                              )}
                            </div>
                            <div className="shrink-0 flex flex-col gap-1">
                              {detail.election.status === 'DRAFT' && (
                                <button onClick={() => removeCandidate(c.id)}
                                  className="text-[11px] text-red-400/70 hover:text-red-400 underline">Remove</button>
                              )}
                              {detail.election.status === 'OPEN' && (
                                <button onClick={() => vote(c.id)}
                                  disabled={isMyVote}
                                  className="text-xs px-3 py-1 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30 disabled:opacity-40">
                                  {isMyVote ? 'Voted' : 'Vote'}
                                </button>
                              )}
                              {detail.election.status === 'CLOSED' && !detail.election.winner_candidate_id && (
                                <button onClick={() => resolveTie(c.id)}
                                  className="text-xs px-3 py-1 rounded-lg bg-indigo-500/20 border border-indigo-400/40 text-indigo-300 font-bold hover:bg-indigo-500/30">
                                  Mark as winner
                                </button>
                              )}
                            </div>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}

                {detail.election.status === 'DRAFT' && (
                  <div className="mt-3">
                    <button onClick={() => { setShowPicker(true); setPickerQuery(''); setPickerResults([]) }}
                      className="text-xs px-3 py-1.5 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30">
                      🔍 Add candidate — search trustees, staff, volunteers
                    </button>
                  </div>
                )}

                {detail.election.status === 'OPEN' && (
                  <div className="mt-3 pt-3 border-t border-white/10 flex items-center justify-between">
                    <p className="text-white/50 text-xs">
                      {detail.my_vote_candidate_id ? 'You can change your vote while voting is open.' : 'Pick one candidate to cast your vote.'}
                    </p>
                    <button onClick={closeVoting}
                      className="text-xs px-3 py-1 rounded-lg bg-red-500/20 border border-red-400/40 text-red-300 font-bold hover:bg-red-500/30">
                      🔒 Close voting
                    </button>
                  </div>
                )}

                {detail.election.status === 'CLOSED' && detail.election.resolution_note && (
                  <p className="mt-3 text-white/60 text-xs italic">
                    Tie resolved: {detail.election.resolution_note}
                  </p>
                )}
              </section>

              {/* Magic-link voter roster + invites */}
              <section className="rounded-2xl border border-white/10 bg-white/3 p-4">
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <h3 className="text-white/70 text-xs uppercase tracking-widest font-bold">Voter roster & email ballots</h3>
                    <p className="text-white/40 text-[11px] mt-0.5">
                      Voters receive a unique link + 6-digit PIN by email. They confirm the PIN twice (view → cast).
                    </p>
                  </div>
                  {detail.election.status !== 'CLOSED' && (
                    <div className="flex gap-2 flex-wrap">
                      <button onClick={importAllTrustees}
                        className="text-xs px-3 py-1 rounded-lg bg-indigo-500/20 border border-indigo-400/40 text-indigo-300 font-bold hover:bg-indigo-500/30">
                        ⬇ Import active trustees
                      </button>
                      <button onClick={() => { setShowVoterPicker(true); setVoterQuery(''); setVoterResults([]) }}
                        className="text-xs px-3 py-1 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30">
                        🔍 Add from register
                      </button>
                      <button onClick={() => setShowAddFree(true)}
                        className="text-xs px-3 py-1 rounded-lg bg-white/5 border border-white/10 text-white/70 hover:bg-white/10">
                        + By name & email
                      </button>
                    </div>
                  )}
                </div>

                {voters.length === 0 ? (
                  <p className="text-white/40 text-sm italic">
                    {detail.election.status === 'CLOSED'
                      ? 'No voters were on the roster for this election.'
                      : 'No voters on the roster yet. Use the buttons above to add trustees, pick from the register, or add by name & email — then send ballot links.'}
                  </p>
                ) : (
                  <>
                    <ul className="space-y-1">
                      {voters.map(v => {
                        const status =
                          v.voted_at       ? { label: '✓ Voted',   cls: 'text-green-300 bg-green-500/15 border-green-500/30' } :
                          v.opened_at      ? { label: 'Opened',    cls: 'text-saffron-300 bg-saffron-500/15 border-saffron-500/30' } :
                          v.invite_sent_at ? { label: 'Sent',      cls: 'text-indigo-300 bg-indigo-500/15 border-indigo-500/30' } :
                                             { label: 'Not sent',  cls: 'text-white/50 bg-white/5 border-white/10' }
                        const locked = v.locked_until && new Date(v.locked_until) > new Date()
                        return (
                          <li key={v.id} className="flex items-center gap-2 rounded-xl border border-white/5 bg-white/3 px-3 py-1.5 text-sm">
                            <div className="flex-1 min-w-0">
                              <p className="text-white font-bold truncate">{v.full_name} <span className="text-white/40 font-normal">· {v.email}</span></p>
                              <p className="text-[10px] text-white/40 uppercase tracking-wider">
                                {v.voter_kind}
                                {v.voted_at && <> · voted {new Date(v.voted_at).toLocaleString('en-GB')}</>}
                                {!v.voted_at && v.opened_at && <> · opened {new Date(v.opened_at).toLocaleString('en-GB')}</>}
                                {!v.voted_at && !v.opened_at && v.invite_sent_at && <> · sent {new Date(v.invite_sent_at).toLocaleString('en-GB')}</>}
                                {locked && <span className="text-red-300"> · 🔒 PIN locked</span>}
                                {v.failed_attempts > 0 && !v.voted_at && <span className="text-amber-300"> · {v.failed_attempts} wrong PIN</span>}
                              </p>
                            </div>
                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${status.cls}`}>{status.label}</span>
                            {detail.election.status !== 'CLOSED' && (
                              <>
                                {detail.election.status === 'OPEN' && !v.voted_at && (
                                  <button onClick={() => resendOne(v.id)}
                                    className="text-[11px] text-indigo-300 hover:text-indigo-200 underline">Resend</button>
                                )}
                                {!v.voted_at && (
                                  <button onClick={() => removeVoter(v.id)}
                                    className="text-[11px] text-red-400/70 hover:text-red-400 underline">Remove</button>
                                )}
                              </>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                    <div className="mt-3 pt-3 border-t border-white/10 flex items-center justify-between gap-2">
                      <p className="text-white/50 text-[11px]">
                        {voters.filter(v => v.voted_at).length} voted ·{' '}
                        {voters.filter(v => !v.voted_at && v.invite_sent_at).length} invited ·{' '}
                        {voters.filter(v => !v.invite_sent_at).length} not yet invited
                      </p>
                      {detail.election.status !== 'CLOSED' && (
                        <div className="flex gap-2">
                          {voters.some(v => !v.invite_sent_at) && (
                            <button onClick={() => void sendInvites(false)}
                              disabled={sendingInvites}
                              className="text-xs px-3 py-1 rounded-lg bg-green-500/20 border border-green-400/40 text-green-300 font-bold hover:bg-green-500/30 disabled:opacity-40">
                              {sendingInvites ? 'Sending…' : '📧 Send ballot links'}
                            </button>
                          )}
                          {voters.some(v => v.invite_sent_at && !v.voted_at) && (
                            <button onClick={() => void sendInvites(true)}
                              disabled={sendingInvites}
                              className="text-xs px-3 py-1 rounded-lg bg-amber-500/20 border border-amber-400/40 text-amber-300 font-bold hover:bg-amber-500/30 disabled:opacity-40">
                              🔄 Re-send to all (new links)
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </section>

              {/* Voters (admin-cast log) */}
              {(detail.election.status === 'OPEN' || detail.election.status === 'CLOSED') && detail.votes.length > 0 && (
                <section className="rounded-2xl border border-white/10 bg-white/3 p-4">
                  <h3 className="text-white/70 text-xs uppercase tracking-widest font-bold mb-2">
                    {detail.election.secret_ballot ? 'Trustees who voted' : 'Vote log'}
                  </h3>
                  <ul className="space-y-1 text-xs text-white/60">
                    {detail.votes.map(v => (
                      <li key={v.id}>
                        <span className="font-bold text-white/80">{v.voter_name}</span>
                        <span className="text-white/40"> · {new Date(v.cast_at).toLocaleString('en-GB')}</span>
                        {!detail.election.secret_ballot && (() => {
                          const c = detail.candidates.find(x => x.id === v.candidate_id)
                          return c ? <span className="text-saffron-300"> → {c.nominee_name}</span> : null
                        })()}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}
        </main>
      </div>

      {/* People picker modal */}
      {showPicker && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[60]">
          <div className="w-full max-w-xl rounded-2xl bg-slate-900 border border-white/10 p-5 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-white font-bold text-lg">🔍 Add candidate</h2>
                <p className="text-white/50 text-xs">Search existing trustees, staff, employees, volunteers — not free text.</p>
              </div>
              <button onClick={() => { setShowPicker(false); setPickBio('') }}
                className="text-white/40 hover:text-white text-xl leading-none">×</button>
            </div>
            <div className="flex flex-wrap gap-2 text-xs">
              {(['all', 'trustees', 'staff', 'employees', 'volunteers'] as const).map(k => (
                <button key={k} onClick={() => setPickerKind(k)}
                  className={`px-2 py-1 rounded-full border ${pickerKind === k
                    ? 'bg-saffron-400/20 border-saffron-400/60 text-saffron-200 font-bold'
                    : 'border-white/10 text-white/60 hover:bg-white/5'}`}>
                  {k === 'all' ? 'Everyone' : k.charAt(0).toUpperCase() + k.slice(1)}
                </button>
              ))}
            </div>
            <input placeholder="Type a name or email…" autoFocus
              value={pickerQuery}
              onChange={e => setPickerQuery(e.target.value)}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
            <input placeholder="Short bio for this candidate (optional)"
              value={pickBio}
              onChange={e => setPickBio(e.target.value)}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
            <div className="max-h-[260px] overflow-y-auto rounded-lg border border-white/5">
              {pickerBusy ? (
                <p className="text-white/40 text-sm italic p-3">Searching…</p>
              ) : pickerResults.length === 0 ? (
                <p className="text-white/40 text-sm italic p-3">
                  {pickerQuery.trim()
                    ? 'No people matched that search. Try a different term or kind.'
                    : 'Type a name or email above to search.'}
                </p>
              ) : (
                <ul className="divide-y divide-white/5">
                  {pickerResults.map(r => (
                    <li key={`${r.kind}:${r.id}`} className="flex items-center gap-2 p-2 hover:bg-white/5">
                      <div className="flex-1 min-w-0">
                        <p className="text-white text-sm font-bold">{r.full_name || '(no name)'}</p>
                        <p className="text-white/40 text-[11px]">
                          <span className="uppercase tracking-wide text-saffron-300/80">{r.kind}</span>
                          {r.role && <span> · {r.role}</span>}
                          {r.email && <span> · {r.email}</span>}
                        </p>
                      </div>
                      <button onClick={() => addPickedCandidate(r.full_name)}
                        disabled={!r.full_name}
                        className="text-xs px-3 py-1 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30 disabled:opacity-40">
                        Add
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Voter picker modal */}
      {showVoterPicker && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[60]">
          <div className="w-full max-w-xl rounded-2xl bg-slate-900 border border-white/10 p-5 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-white font-bold text-lg">🔍 Add voter from register</h2>
                <p className="text-white/50 text-xs">Search existing trustees, staff, employees, volunteers — their email is pulled from their record.</p>
              </div>
              <button onClick={() => setShowVoterPicker(false)}
                className="text-white/40 hover:text-white text-xl leading-none">×</button>
            </div>
            <div className="flex flex-wrap gap-2 text-xs">
              {(['all', 'trustees', 'staff', 'employees', 'volunteers'] as const).map(k => (
                <button key={k} onClick={() => setVoterKind(k)}
                  className={`px-2 py-1 rounded-full border ${voterKind === k
                    ? 'bg-saffron-400/20 border-saffron-400/60 text-saffron-200 font-bold'
                    : 'border-white/10 text-white/60 hover:bg-white/5'}`}>
                  {k === 'all' ? 'Everyone' : k.charAt(0).toUpperCase() + k.slice(1)}
                </button>
              ))}
            </div>
            <input placeholder="Type a name or email…" autoFocus
              value={voterQuery}
              onChange={e => setVoterQuery(e.target.value)}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
            <div className="max-h-[320px] overflow-y-auto rounded-lg border border-white/5">
              {voterBusy ? (
                <p className="text-white/40 text-sm italic p-3">Searching…</p>
              ) : voterResults.length === 0 ? (
                <p className="text-white/40 text-sm italic p-3">
                  {voterQuery.trim() ? 'No people matched that search.' : 'Type a name or email above to search.'}
                </p>
              ) : (
                <ul className="divide-y divide-white/5">
                  {voterResults.map(r => {
                    const already = voters.some(v => v.email.toLowerCase() === r.email.toLowerCase())
                    return (
                      <li key={`${r.kind}:${r.id}`} className="flex items-center gap-2 p-2 hover:bg-white/5">
                        <div className="flex-1 min-w-0">
                          <p className="text-white text-sm font-bold">{r.full_name || '(no name)'}</p>
                          <p className="text-white/40 text-[11px]">
                            <span className="uppercase tracking-wide text-saffron-300/80">{r.kind}</span>
                            {r.role && <span> · {r.role}</span>}
                            {r.email ? <span> · {r.email}</span> : <span className="text-red-300"> · no email on file</span>}
                          </p>
                        </div>
                        <button onClick={() => void addVoterFromPicker(r)}
                          disabled={!r.email || already}
                          className="text-xs px-3 py-1 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30 disabled:opacity-40">
                          {already ? 'On roster' : 'Add'}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
            <div className="flex justify-end">
              <button onClick={() => setShowVoterPicker(false)}
                className="text-sm text-white/60 px-3 py-1.5 rounded-lg hover:text-white">Done</button>
            </div>
          </div>
        </div>
      )}

      {/* Free-text add voter modal */}
      {showAddFree && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[60]">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-white/10 p-5 space-y-3">
            <h2 className="text-white font-bold text-lg">Add voter by name & email</h2>
            <p className="text-white/50 text-xs">Use this for an external voter not in any register (e.g. honorary member, auditor).</p>
            <input placeholder="Full name" autoFocus
              value={freeForm.full_name}
              onChange={e => setFreeForm(p => ({ ...p, full_name: e.target.value }))}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
            <input placeholder="Email address" type="email"
              value={freeForm.email}
              onChange={e => setFreeForm(p => ({ ...p, email: e.target.value }))}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
            <select value={freeForm.voter_kind}
              onChange={e => setFreeForm(p => ({ ...p, voter_kind: e.target.value }))}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white">
              <option value="TRUSTEE">Trustee</option>
              <option value="STAFF">Staff</option>
              <option value="MEMBER">Member</option>
              <option value="VOLUNTEER">Volunteer</option>
              <option value="EXTERNAL">External</option>
            </select>
            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => setShowAddFree(false)} className="text-sm text-white/60 px-3 py-1.5 rounded-lg hover:text-white">Cancel</button>
              <button onClick={addVoterFreeText}
                className="text-sm px-4 py-1.5 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30">
                Add voter
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New election wizard — 3 steps: Basics & Governance → Candidates → Voters */}
      {showNew && (
        <div className="fixed inset-0 bg-black/60 flex items-start justify-center p-4 z-50 overflow-y-auto">
          <div className="w-full max-w-2xl rounded-2xl bg-slate-900 border border-white/10 p-5 space-y-3 my-6">
            {/* Stepper */}
            <div className="flex items-center gap-2 text-xs">
              {[
                { n: 1, label: 'Basics & Governance' },
                { n: 2, label: 'Candidates' },
                { n: 3, label: 'Voters' },
              ].map((s, i, arr) => (
                <div key={s.n} className="flex items-center gap-2">
                  <span className={`w-6 h-6 rounded-full flex items-center justify-center font-bold text-[11px] ${
                    wizStep === s.n ? 'bg-saffron-500 text-slate-900' :
                    wizStep > s.n   ? 'bg-green-500/80 text-slate-900' :
                                      'bg-white/10 text-white/50'
                  }`}>{wizStep > s.n ? '✓' : s.n}</span>
                  <span className={wizStep === s.n ? 'text-white font-bold' : 'text-white/50'}>{s.label}</span>
                  {i < arr.length - 1 && <span className="text-white/20">→</span>}
                </div>
              ))}
            </div>

            {/* Step 1 — Basics & Governance */}
            {wizStep === 1 && (
              <div className="space-y-3">
                <h2 className="text-white font-bold text-lg">New election</h2>

                {/* Role */}
                <div>
                  <label className="text-white/70 text-xs font-bold uppercase tracking-wider">Role / motion</label>
                  <select value={newForm.role_code} onChange={e => applyRole(e.target.value)}
                    className="w-full mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white">
                    {roles.length === 0 ? (
                      <option value="TRUSTEE">Trustee (ordinary)</option>
                    ) : (
                      Object.keys(rolesByCategory).map(cat => (
                        <optgroup key={cat} label={cat}>
                          {rolesByCategory[cat].map(r => (
                            <option key={r.code} value={r.code}>{r.label}</option>
                          ))}
                        </optgroup>
                      ))
                    )}
                  </select>
                </div>

                {/* Governance info panel */}
                {selectedRole && (
                  <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/10 p-3 space-y-1">
                    <p className="text-indigo-200 text-[11px] font-bold uppercase tracking-wider">
                      📘 Governance notes (CC3 / CC11 / Model Articles)
                    </p>
                    <p className="text-indigo-100/80 text-xs leading-relaxed">{selectedRole.governance}</p>
                    <p className="text-indigo-200/70 text-[11px] pt-1">
                      Defaults applied: {selectedRole.term_years > 0 ? `${selectedRole.term_years}-year term · ` : 'no fixed term · '}
                      {majorityLabel(selectedRole.default_majority)} · {selectedRole.seats} seat{selectedRole.seats === 1 ? '' : 's'}
                    </p>
                  </div>
                )}

                {/* Title / sub-position */}
                <div>
                  <label className="text-white/70 text-xs font-bold uppercase tracking-wider">Title</label>
                  <input placeholder='e.g. "Chair 2026" or "Treasurer re-election"'
                    value={newForm.title}
                    onChange={e => setNewForm(p => ({ ...p, title: e.target.value }))}
                    className="w-full mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
                </div>
                <div>
                  <label className="text-white/70 text-xs font-bold uppercase tracking-wider">Position (free text — e.g. committee name)</label>
                  <input placeholder='e.g. "Finance Committee"'
                    value={newForm.position}
                    onChange={e => setNewForm(p => ({ ...p, position: e.target.value }))}
                    className="w-full mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
                </div>

                {/* Governance parameters grid */}
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-white/70 text-[11px] font-bold uppercase tracking-wider">Term (years)</label>
                    <input type="number" min={0}
                      value={newForm.term_years}
                      onChange={e => setNewForm(p => ({ ...p, term_years: parseInt(e.target.value, 10) || 0 }))}
                      className="w-full mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
                  </div>
                  <div>
                    <label className="text-white/70 text-[11px] font-bold uppercase tracking-wider">Seats to elect</label>
                    <input type="number" min={1}
                      value={newForm.seats}
                      onChange={e => setNewForm(p => ({ ...p, seats: Math.max(1, parseInt(e.target.value, 10) || 1) }))}
                      className="w-full mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
                  </div>
                  <div>
                    <label className="text-white/70 text-[11px] font-bold uppercase tracking-wider">Majority required</label>
                    <select value={newForm.majority_required}
                      onChange={e => setNewForm(p => ({ ...p, majority_required: e.target.value as MajorityRule }))}
                      className="w-full mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white">
                      <option value="SIMPLE">Simple (50% + 1)</option>
                      <option value="TWO_THIRDS">Two-thirds (66.67%)</option>
                      <option value="ABSOLUTE">Absolute (50%+1 of all voters)</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-white/70 text-[11px] font-bold uppercase tracking-wider">
                      Quorum (min voters)
                    </label>
                    <input type="number" min={0}
                      value={newForm.quorum_required}
                      onChange={e => setNewForm(p => ({ ...p, quorum_required: Math.max(0, parseInt(e.target.value, 10) || 0) }))}
                      className="w-full mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
                  </div>
                </div>

                <div>
                  <label className="text-white/70 text-[11px] font-bold uppercase tracking-wider">
                    Returning officer (certifies result — cannot be a candidate)
                  </label>
                  <input placeholder="Name of independent officer"
                    value={newForm.returning_officer}
                    onChange={e => setNewForm(p => ({ ...p, returning_officer: e.target.value }))}
                    className="w-full mt-1 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
                </div>

                <textarea placeholder="Description / context (optional)"
                  value={newForm.description} rows={2}
                  onChange={e => setNewForm(p => ({ ...p, description: e.target.value }))}
                  className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white resize-none" />

                <label className="flex items-center gap-2 text-sm text-white/70">
                  <input type="checkbox" checked={newForm.secret_ballot}
                    onChange={e => setNewForm(p => ({ ...p, secret_ballot: e.target.checked }))} />
                  Secret ballot (hide who voted for whom in UI; still logged for audit)
                </label>

                <div className="flex justify-between items-center gap-2 pt-2 border-t border-white/10">
                  <button onClick={() => { setShowNew(false); resetWizard() }}
                    className="text-sm text-white/60 px-3 py-1.5 rounded-lg hover:text-white">Cancel</button>
                  <button onClick={createNew}
                    disabled={!newForm.title.trim()}
                    className="text-sm px-4 py-1.5 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30 disabled:opacity-40">
                    Create & continue to candidates →
                  </button>
                </div>
              </div>
            )}

            {/* Step 2 — Candidates */}
            {wizStep === 2 && detail && wizCreatedId && (
              <div className="space-y-3">
                <h2 className="text-white font-bold text-lg">Add candidates</h2>
                <p className="text-white/50 text-xs">
                  Add the people standing for <b>{detail.election.title}</b>. You need at least 2 to open voting. Secret ballot stays on in the UI; the audit log keeps the full record.
                </p>
                {detail.candidates.length === 0 ? (
                  <p className="text-white/40 text-sm italic rounded-xl border border-dashed border-white/10 p-3">
                    No candidates yet. Add from the register or type a name.
                  </p>
                ) : (
                  <ul className="space-y-1 max-h-56 overflow-y-auto pr-1">
                    {detail.candidates.map(c => (
                      <li key={c.id} className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/3 px-3 py-1.5 text-sm">
                        <span className="text-white truncate">{c.nominee_name}</span>
                        <button onClick={() => removeCandidate(c.id)}
                          className="text-[11px] text-red-400/70 hover:text-red-400 underline shrink-0">Remove</button>
                      </li>
                    ))}
                  </ul>
                )}
                <button onClick={() => { setShowPicker(true); setPickerQuery(''); setPickerResults([]) }}
                  className="text-xs px-3 py-1.5 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30">
                  🔍 Add candidate from register
                </button>
                <div className="flex justify-between items-center gap-2 pt-2 border-t border-white/10">
                  <button onClick={() => setWizStep(1)}
                    className="text-sm text-white/60 px-3 py-1.5 rounded-lg hover:text-white">← Back</button>
                  <button onClick={() => setWizStep(3)}
                    className="text-sm px-4 py-1.5 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30">
                    Next: voter roster →
                  </button>
                </div>
              </div>
            )}

            {/* Step 3 — Voters */}
            {wizStep === 3 && detail && wizCreatedId && (
              <div className="space-y-3">
                <h2 className="text-white font-bold text-lg">Build the voter roster</h2>
                <p className="text-white/50 text-xs">
                  Decide who gets to vote. Each voter receives a unique ballot link + 6-digit PIN by email. PIN is confirmed twice (view → cast).
                </p>
                {voters.length === 0 ? (
                  <p className="text-white/40 text-sm italic rounded-xl border border-dashed border-white/10 p-3">
                    No voters yet. Import trustees in one click, or add from register.
                  </p>
                ) : (
                  <ul className="space-y-1 max-h-56 overflow-y-auto pr-1">
                    {voters.map(v => (
                      <li key={v.id} className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/3 px-3 py-1.5 text-sm">
                        <span className="text-white truncate">{v.full_name} <span className="text-white/40">· {v.email}</span></span>
                        <button onClick={() => removeVoter(v.id)}
                          className="text-[11px] text-red-400/70 hover:text-red-400 underline shrink-0">Remove</button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-wrap gap-2">
                  <button onClick={importAllTrustees}
                    className="text-xs px-3 py-1.5 rounded-lg bg-indigo-500/20 border border-indigo-400/40 text-indigo-300 font-bold hover:bg-indigo-500/30">
                    ⬇ Import active trustees
                  </button>
                  <button onClick={() => { setShowVoterPicker(true); setVoterQuery(''); setVoterResults([]) }}
                    className="text-xs px-3 py-1.5 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30">
                    🔍 Add from register
                  </button>
                  <button onClick={() => setShowAddFree(true)}
                    className="text-xs px-3 py-1.5 rounded-lg bg-white/5 border border-white/10 text-white/70 hover:bg-white/10">
                    + By name & email
                  </button>
                </div>
                <div className="flex justify-between items-center gap-2 pt-2 border-t border-white/10">
                  <button onClick={() => setWizStep(2)}
                    className="text-sm text-white/60 px-3 py-1.5 rounded-lg hover:text-white">← Back</button>
                  <button onClick={() => { setShowNew(false); resetWizard() }}
                    className="text-sm px-4 py-1.5 rounded-lg bg-green-500/20 border border-green-400/40 text-green-300 font-bold hover:bg-green-500/30">
                    ✓ Done — open the election when ready
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Email governing document modal */}
      {emailModalDoc && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-[60]">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-white/10 p-5 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-white font-bold text-lg">✉ Email governing document</h2>
                <p className="text-white/60 text-xs mt-1">{emailModalDoc.title}</p>
              </div>
              <button onClick={() => setEmailModalDoc(null)}
                className="text-white/40 hover:text-white text-xl leading-none">×</button>
            </div>
            <input placeholder="Recipient email address" type="email" autoFocus
              value={emailForm.to_email}
              onChange={e => setEmailForm(p => ({ ...p, to_email: e.target.value }))}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
            <textarea placeholder="Optional personal message to include in the email"
              rows={3} value={emailForm.message}
              onChange={e => setEmailForm(p => ({ ...p, message: e.target.value }))}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white resize-none" />
            <p className="text-white/40 text-[11px]">
              The PDF is attached automatically. Common use: induction pack for a newly appointed trustee (Art 2.2 — members may request a copy of the Memorandum and Articles).
            </p>
            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => setEmailModalDoc(null)}
                className="text-sm text-white/60 px-3 py-1.5 rounded-lg hover:text-white">Cancel</button>
              <button onClick={emailGovDoc}
                disabled={sendingDoc || !emailForm.to_email.trim()}
                className="text-sm px-4 py-1.5 rounded-lg bg-indigo-500/20 border border-indigo-400/40 text-indigo-300 font-bold hover:bg-indigo-500/30 disabled:opacity-40">
                {sendingDoc ? 'Sending…' : 'Send'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
