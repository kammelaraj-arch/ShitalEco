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

  const reload = useCallback(async () => {
    setLoading(true); setError('')
    try {
      const r = await apiFetch<{ items: ElectionRow[] }>('/admin/board/elections')
      setList(r.items || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load elections')
    } finally { setLoading(false) }
  }, [])

  const openDetail = useCallback(async (id: string) => {
    setPicked(id); setError('')
    try {
      const r = await apiFetch<ElectionDetail>(`/admin/board/elections/${id}`)
      setDetail(r)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load election')
    }
  }, [])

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

              {/* Voters */}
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
