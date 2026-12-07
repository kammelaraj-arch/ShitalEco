'use client'
// Public ballot page — no admin auth. Voter arrives via a magic link
// emailed to them, confirms their PIN once to view the ballot, picks
// a candidate, then confirms the PIN AGAIN to register the vote.
//
// Token is read from the `?token=` query string rather than a path
// segment because the admin app is a Next.js static export
// (next.config.ts `output: 'export'`), which can't ship a dynamic
// route like /vote/[token]. Query strings work on static HTML.
import { useState, useCallback, useEffect } from 'react'
import { API_BASE } from '@/lib/api'

interface BallotCandidate { id: string; nominee_name: string; nominee_bio: string }
interface BallotPayload {
  ok: boolean
  already_voted: boolean
  election: {
    title:             string
    position:          string
    description:       string
    secret_ballot:     boolean
    role_code:         string
    term_years:        number
    quorum_required:   number
    majority_required: 'SIMPLE' | 'TWO_THIRDS' | 'ABSOLUTE' | string
    seats:             number
    returning_officer: string
    opened_at:         string
    closed_at:         string
  }
  voter:    { full_name: string; email: string }
  candidates: BallotCandidate[]
}

function majorityLabel(m: string): string {
  if (m === 'TWO_THIRDS') return 'Two-thirds majority (66.67%)'
  if (m === 'ABSOLUTE')   return 'Absolute majority (50%+1 of all voters)'
  return 'Simple majority (50%+1 of voters)'
}

type Step = 'pin1' | 'pick' | 'pin2' | 'done' | 'already' | 'missing'

// Simple math-based captcha: display an addition problem the voter
// must answer before the "Request PIN" button fires. Stops drive-by
// scripts that try to flood the voter's inbox via the known token.
function genCaptcha(): { a: number; b: number; answer: number } {
  const a = Math.floor(Math.random() * 9) + 1
  const b = Math.floor(Math.random() * 9) + 1
  return { a, b, answer: a + b }
}

export default function PublicBallotPage() {
  const [token, setToken] = useState('')
  const [step, setStep] = useState<Step>('missing')
  const [pin, setPin] = useState('')
  const [confirmPin, setConfirmPin] = useState('')
  const [ballot, setBallot] = useState<BallotPayload | null>(null)
  const [chosen, setChosen] = useState<string>('')
  const [error, setError] = useState('')
  const [busy, setBusy]   = useState(false)
  // PIN-resend flow state
  const [reqPinOpen, setReqPinOpen] = useState(false)
  const [captcha, setCaptcha] = useState(() => genCaptcha())
  const [captchaInput, setCaptchaInput] = useState('')
  const [reqBusy, setReqBusy] = useState(false)
  const [reqMsg, setReqMsg] = useState('')
  const [reqCooldown, setReqCooldown] = useState(0)

  useEffect(() => {
    if (reqCooldown <= 0) return
    const t = setTimeout(() => setReqCooldown(v => v - 1), 1000)
    return () => clearTimeout(t)
  }, [reqCooldown])

  // Pull token from ?token= on the client — can't use useSearchParams in
  // a static-export page without wrapping in Suspense; a plain
  // URLSearchParams in an effect is simpler and works offline too.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const t = new URLSearchParams(window.location.search).get('token') || ''
    if (t) { setToken(t); setStep('pin1') }
    else   { setStep('missing') }
  }, [])

  const callApi = useCallback(async <T,>(path: string, body: unknown): Promise<T> => {
    const res = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      let msg = `Request failed (${res.status})`
      try {
        const data = await res.json()
        if (data?.detail) msg = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail)
      } catch {}
      throw new Error(msg)
    }
    return res.json() as Promise<T>
  }, [])

  async function submitPin1() {
    if (!/^\d{6}$/.test(pin)) { setError('PIN must be 6 digits'); return }
    setError(''); setBusy(true)
    try {
      const data = await callApi<BallotPayload>(
        `/public/elections/${encodeURIComponent(token)}/authenticate`, { pin },
      )
      setBallot(data)
      if (data.already_voted) setStep('already')
      else setStep('pick')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Authentication failed')
    } finally { setBusy(false) }
  }

  async function requestNewPin() {
    setReqMsg('')
    // Captcha gate — client-side solve, server trusts the fresh call
    if (parseInt(captchaInput, 10) !== captcha.answer) {
      setReqMsg('Captcha answer is wrong — try again')
      setCaptcha(genCaptcha()); setCaptchaInput('')
      return
    }
    setReqBusy(true)
    try {
      const data = await callApi<{ ok: boolean; note: string }>(
        `/public/elections/${encodeURIComponent(token)}/request-pin`, {},
      )
      setReqMsg(data.note || 'A new PIN has been sent to your email.')
      setPin('')
      setReqCooldown(60)
      setCaptcha(genCaptcha()); setCaptchaInput('')
      setReqPinOpen(false)
    } catch (e) {
      setReqMsg(e instanceof Error ? e.message : 'Request failed')
      setCaptcha(genCaptcha()); setCaptchaInput('')
    } finally { setReqBusy(false) }
  }

  async function submitVote() {
    if (!/^\d{6}$/.test(confirmPin)) { setError('Re-enter your 6-digit PIN to confirm'); return }
    if (!chosen) { setError('Pick a candidate first'); return }
    setError(''); setBusy(true)
    try {
      await callApi(
        `/public/elections/${encodeURIComponent(token)}/cast`,
        { pin: confirmPin, candidate_id: chosen },
      )
      setStep('done')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Vote failed')
    } finally { setBusy(false) }
  }

  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-900 to-slate-950 text-white flex items-start justify-center p-4 md:p-8">
      <div className="w-full max-w-lg space-y-4">
        <header className="text-center space-y-1 pt-4">
          <div className="text-4xl">🗳️</div>
          <h1 className="text-2xl font-black">Shital Board Election</h1>
          <p className="text-white/50 text-xs">Secure ballot · one vote per voter · PIN required</p>
        </header>

        {error && (
          <div className="rounded-xl border border-red-500/40 bg-red-500/15 text-red-200 px-4 py-2 text-sm">
            {error}
          </div>
        )}

        {step === 'missing' && (
          <section className="rounded-2xl border border-red-500/40 bg-red-500/10 p-5 space-y-2">
            <p className="text-2xl">⚠️</p>
            <h2 className="text-lg font-bold">No ballot link</h2>
            <p className="text-white/70 text-sm">
              This page is for voting via a unique ballot link sent to your email. Please open the link from your invitation email — it looks like <code className="bg-white/10 px-1 rounded">…/vote?token=XXXX</code>.
            </p>
          </section>
        )}

        {step === 'pin1' && (
          <section className="rounded-2xl border border-white/10 bg-white/5 p-5 space-y-3">
            <p className="text-white/70 text-sm">
              Enter the 6-digit PIN from your invitation email to open your ballot.
            </p>
            <input inputMode="numeric" maxLength={6} autoFocus
              placeholder="● ● ● ● ● ●"
              value={pin}
              onChange={e => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={e => { if (e.key === 'Enter') void submitPin1() }}
              className="w-full rounded-lg border border-white/20 bg-white/10 px-4 py-3 text-center tracking-[0.5em] text-2xl font-bold" />
            <button onClick={submitPin1} disabled={busy || pin.length !== 6}
              className="w-full rounded-lg bg-saffron-500 hover:bg-saffron-400 disabled:opacity-40 text-slate-900 font-black py-3">
              {busy ? 'Checking…' : 'View ballot →'}
            </button>
            <p className="text-white/40 text-[11px] text-center">
              5 wrong attempts will lock this ballot for 15 minutes.
            </p>

            {/* Request-new-PIN flow */}
            <div className="pt-3 border-t border-white/10 text-center">
              {!reqPinOpen ? (
                <button onClick={() => { setReqPinOpen(true); setReqMsg(''); setCaptcha(genCaptcha()); setCaptchaInput('') }}
                  disabled={reqCooldown > 0}
                  className="text-xs text-saffron-300 hover:text-saffron-200 underline disabled:text-white/30 disabled:no-underline">
                  {reqCooldown > 0 ? `Wait ${reqCooldown}s before requesting again` : "Didn't receive the PIN? Request a new one"}
                </button>
              ) : (
                <div className="mt-2 rounded-xl border border-saffron-500/40 bg-saffron-500/5 p-3 space-y-2">
                  <p className="text-white/70 text-xs">Anti-bot check: solve this to receive a new PIN.</p>
                  <div className="flex items-center gap-2 justify-center">
                    <span className="text-white text-base font-bold">{captcha.a} + {captcha.b} =</span>
                    <input inputMode="numeric" maxLength={2} autoFocus
                      value={captchaInput}
                      onChange={e => setCaptchaInput(e.target.value.replace(/\D/g, '').slice(0, 2))}
                      onKeyDown={e => { if (e.key === 'Enter') void requestNewPin() }}
                      className="w-14 rounded-lg border border-white/20 bg-white/10 px-2 py-1 text-center text-base font-bold" />
                  </div>
                  <div className="flex gap-2 justify-center">
                    <button onClick={() => setReqPinOpen(false)}
                      className="text-xs text-white/50 px-3 py-1 rounded hover:text-white">Cancel</button>
                    <button onClick={requestNewPin}
                      disabled={reqBusy || !captchaInput}
                      className="text-xs bg-saffron-500 hover:bg-saffron-400 disabled:opacity-40 text-slate-900 font-bold px-4 py-1 rounded">
                      {reqBusy ? 'Sending…' : 'Email me a new PIN'}
                    </button>
                  </div>
                </div>
              )}
              {reqMsg && (
                <p className="mt-2 text-saffron-300 text-xs">{reqMsg}</p>
              )}
            </div>
          </section>
        )}

        {step === 'already' && ballot && (
          <section className="rounded-2xl border border-green-500/40 bg-green-500/10 p-5 space-y-2">
            <p className="text-2xl">✅</p>
            <h2 className="text-lg font-bold">You have already voted</h2>
            <p className="text-white/70 text-sm">
              Our records show {ballot.voter.full_name} has already cast a vote in <b>{ballot.election.title}</b>. Ballots cannot be changed after they are cast.
            </p>
            <p className="text-white/40 text-xs">If this is unexpected, contact the Board Clerk.</p>
          </section>
        )}

        {step === 'pick' && ballot && (
          <section className="rounded-2xl border border-white/10 bg-white/5 p-5 space-y-3">
            <div>
              <p className="text-xs uppercase tracking-widest text-white/50">{ballot.election.position || ballot.election.role_code || 'Position'}</p>
              <h2 className="text-xl font-black">{ballot.election.title}</h2>
              {ballot.election.description && (
                <p className="text-white/60 text-sm mt-1 whitespace-pre-wrap">{ballot.election.description}</p>
              )}
              <p className="text-white/40 text-xs mt-2">
                Voter: <span className="text-white/80 font-bold">{ballot.voter.full_name}</span> · {ballot.voter.email}
                {ballot.election.secret_ballot && <> · 🔒 secret ballot</>}
              </p>
            </div>

            {/* Governance ribbon — shown so the voter knows what they
                are committing the winner to (term, quorum, majority
                rule, returning officer) before casting. */}
            <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/10 p-3 space-y-1">
              <p className="text-indigo-200 text-[10px] font-bold uppercase tracking-wider">
                📘 Governance
              </p>
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                {ballot.election.role_code && (
                  <span className="text-white/80">Role: <b className="text-white">{ballot.election.role_code}</b></span>
                )}
                {ballot.election.term_years > 0 && (
                  <span className="text-white/80">Term: <b className="text-white">{ballot.election.term_years} year{ballot.election.term_years === 1 ? '' : 's'}</b></span>
                )}
                <span className="text-white/80">Seats: <b className="text-white">{ballot.election.seats}</b></span>
                <span className="text-white/80">Decided by: <b className="text-white">{majorityLabel(ballot.election.majority_required)}</b></span>
                {ballot.election.quorum_required > 0 && (
                  <span className="text-white/80">Quorum: <b className="text-white">{ballot.election.quorum_required} voter{ballot.election.quorum_required === 1 ? '' : 's'}</b></span>
                )}
              </div>
              {ballot.election.returning_officer && (
                <p className="text-indigo-200/80 text-[11px] pt-1">
                  Returning officer: <b className="text-white">{ballot.election.returning_officer}</b> (certifies the result; contact for any issue)
                </p>
              )}
              <p className="text-indigo-200/70 text-[11px] pt-1 italic">
                Tied votes are resolved per the Articles of Association (Chair&apos;s casting vote at Board, re-vote at next meeting at a General Meeting).
              </p>
            </div>
            <div className="space-y-2 pt-2">
              {ballot.candidates.map(c => (
                <label key={c.id}
                  className={`block cursor-pointer rounded-xl border p-3 transition ${
                    chosen === c.id
                      ? 'border-saffron-400 bg-saffron-400/15'
                      : 'border-white/10 bg-white/5 hover:bg-white/10'
                  }`}>
                  <input type="radio" name="candidate"
                    checked={chosen === c.id}
                    onChange={() => setChosen(c.id)}
                    className="mr-3 align-middle" />
                  <span className="font-bold">{c.nominee_name}</span>
                  {c.nominee_bio && <p className="text-white/60 text-xs mt-1 ml-6">{c.nominee_bio}</p>}
                </label>
              ))}
            </div>
            <button onClick={() => { setStep('pin2'); setError(''); setConfirmPin('') }}
              disabled={!chosen}
              className="w-full rounded-lg bg-saffron-500 hover:bg-saffron-400 disabled:opacity-40 text-slate-900 font-black py-3">
              Confirm vote →
            </button>
          </section>
        )}

        {step === 'pin2' && ballot && (
          <section className="rounded-2xl border border-white/10 bg-white/5 p-5 space-y-3">
            <h2 className="text-lg font-black">Enter your PIN again to register</h2>
            <p className="text-white/70 text-sm">
              You are about to cast your vote for{' '}
              <b>{ballot.candidates.find(c => c.id === chosen)?.nominee_name}</b>.
              <br />Enter your 6-digit PIN once more to lock it in. This cannot be undone.
            </p>
            <input inputMode="numeric" maxLength={6} autoFocus
              placeholder="● ● ● ● ● ●"
              value={confirmPin}
              onChange={e => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={e => { if (e.key === 'Enter') void submitVote() }}
              className="w-full rounded-lg border border-white/20 bg-white/10 px-4 py-3 text-center tracking-[0.5em] text-2xl font-bold" />
            <div className="flex gap-2">
              <button onClick={() => setStep('pick')}
                className="flex-1 rounded-lg border border-white/10 py-3 text-sm hover:bg-white/5">
                ← Back
              </button>
              <button onClick={submitVote} disabled={busy || confirmPin.length !== 6}
                className="flex-1 rounded-lg bg-green-500 hover:bg-green-400 disabled:opacity-40 text-slate-900 font-black py-3">
                {busy ? 'Casting…' : '🔒 Cast vote'}
              </button>
            </div>
          </section>
        )}

        {step === 'done' && ballot && (
          <section className="rounded-2xl border border-green-500/40 bg-green-500/10 p-5 space-y-3 text-center">
            <p className="text-5xl">🎉</p>
            <h2 className="text-xl font-black">Vote registered</h2>
            <p className="text-white/70 text-sm">
              Thank you, {ballot.voter.full_name}. Your ballot has been recorded for{' '}
              <b>{ballot.election.title}</b>.
            </p>
            {ballot.election.secret_ballot ? (
              <p className="text-white/40 text-xs">This was a secret ballot — your choice is sealed in the audit log.</p>
            ) : (
              <p className="text-white/40 text-xs">You can close this page now.</p>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
