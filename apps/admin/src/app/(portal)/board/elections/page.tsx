'use client'
// Board Elections — multi-candidate voting for Chairman, Vice Chair, officer posts.
// Resolutions handle single yes/no decisions; this page handles "which of these N
// candidates gets the seat". See backend/board_elections.py for the status flow.

import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'

interface ElectionRow {
  id: string
  title: string
  position: string
  status: 'DRAFT' | 'OPEN' | 'CLOSED'
  secret_ballot: boolean
  opened_at: string | null
  closed_at: string | null
  winner_candidate_id: string | null
  created_at: string
  candidate_count: number
  vote_count: number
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
    status: 'DRAFT' | 'OPEN' | 'CLOSED'
    secret_ballot: boolean
    opened_at: string | null
    closed_at: string | null
    winner_candidate_id: string | null
    resolution_note: string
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

export default function BoardElectionsPage() {
  const [list, setList] = useState<ElectionRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  const [detail, setDetail] = useState<ElectionDetail | null>(null)
  const [showNew, setShowNew] = useState(false)
  const [newForm, setNewForm] = useState({
    title: '', position: '', description: '', secret_ballot: false,
  })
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

  async function createNew() {
    if (!newForm.title.trim()) { setError('Title is required'); return }
    try {
      const r = await apiFetch<{ id: string }>('/admin/board/elections', {
        method: 'POST', body: JSON.stringify(newForm),
      })
      setShowNew(false)
      setNewForm({ title: '', position: '', description: '', secret_ballot: false })
      await reload()
      if (r?.id) await openDetail(r.id)
    } catch (e) { setError(e instanceof Error ? e.message : 'Create failed') }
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
    s === 'DRAFT'  ? 'bg-slate-500/20 text-slate-300 border-slate-500/30' :
    s === 'OPEN'   ? 'bg-amber-500/20 text-amber-300 border-amber-500/30' :
                     'bg-green-500/20 text-green-300 border-green-500/30'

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
                  {e.status}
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
                <div className="flex items-center gap-2">
                  <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${statusPill(detail.election.status)}`}>{detail.election.status}</span>
                  {detail.election.status === 'DRAFT' && (
                    <button onClick={() => del(detail.election.id)}
                      className="text-xs text-red-400/70 hover:text-red-400 underline">Delete</button>
                  )}
                </div>
              </div>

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
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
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
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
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
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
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

      {/* New election modal */}
      {showNew && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-white/10 p-5 space-y-3">
            <h2 className="text-white font-bold text-lg">New election</h2>
            <input placeholder="Title (e.g. &quot;Chairman 2026&quot;)"
              value={newForm.title}
              onChange={e => setNewForm(p => ({ ...p, title: e.target.value }))}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
            <input placeholder="Position (e.g. &quot;Chair&quot;, &quot;Vice Chair&quot;, &quot;Treasurer&quot;)"
              value={newForm.position}
              onChange={e => setNewForm(p => ({ ...p, position: e.target.value }))}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white" />
            <textarea placeholder="Description / context (optional)"
              value={newForm.description} rows={3}
              onChange={e => setNewForm(p => ({ ...p, description: e.target.value }))}
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white resize-none" />
            <label className="flex items-center gap-2 text-sm text-white/70">
              <input type="checkbox" checked={newForm.secret_ballot}
                onChange={e => setNewForm(p => ({ ...p, secret_ballot: e.target.checked }))} />
              Secret ballot (hide who voted for whom)
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => setShowNew(false)} className="text-sm text-white/60 px-3 py-1.5 rounded-lg hover:text-white">Cancel</button>
              <button onClick={createNew}
                className="text-sm px-4 py-1.5 rounded-lg bg-saffron-500/20 border border-saffron-400/40 text-saffron-300 font-bold hover:bg-saffron-500/30">
                Create
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
