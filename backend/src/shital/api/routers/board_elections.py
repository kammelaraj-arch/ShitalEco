"""Multi-candidate elections for Chairman, Vice Chair, officer posts.

Resolutions handle single yes/no decisions ("approve budget",
"appoint John as Trustee"). Elections handle "which of these N
candidates gets the seat". Each trustee casts one vote for exactly
one candidate; auto-tally picks the winner; ties are surfaced so the
board can resolve them per their own rules of procedure.

Status flow:
    DRAFT ──► OPEN ──► CLOSED

DRAFT: candidates can be added / removed, voting disabled.
OPEN:  candidates locked, trustees cast one vote each.
CLOSED: tally computed, winner stamped (or marked as TIE for admin
        to resolve by casting vote / coin toss / re-vote).

Secret-ballot mode hides the voter-id → candidate mapping from the
UI but still records it server-side for audit (so a dispute can be
investigated if needed).
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import text

from shital.api.deps import CurrentSpace
from shital.core.fabrics.database import SessionLocal

router = APIRouter(prefix="/admin/board/elections", tags=["board-elections"])


def _require_admin(ctx: CurrentSpace) -> None:
    if ctx.role not in ("SUPER_ADMIN", "ADMIN"):
        raise HTTPException(403, detail="SUPER_ADMIN or ADMIN required")


# ────────────────────────────── Schemas ──────────────────────────────

class _CreateIn(BaseModel):
    title:         str
    position:      str = ""
    description:   str = ""
    secret_ballot: bool = False


class _UpdateIn(BaseModel):
    title:         str | None = None
    position:      str | None = None
    description:   str | None = None
    secret_ballot: bool | None = None


class _CandidateIn(BaseModel):
    nominee_name: str
    nominee_bio:  str = ""


class _VoteIn(BaseModel):
    candidate_id: str = Field(..., description="UUID of election_candidates row")


class _ResolveTieIn(BaseModel):
    winner_candidate_id: str
    note:                str = ""


# ────────────────────────────── People picker ───────────────────────
# Returns a searchable union of trustees, staff (users), employees and
# volunteers so a candidate can be picked from existing people instead
# of free-text typed (which was error-prone — same name typed two
# different ways on two elections would NOT dedup).

@router.get("/people-picker")
async def people_picker(
    ctx: CurrentSpace,
    q: str = "",
    kind: str = "all",
    limit: int = 50,
) -> dict[str, Any]:
    """Search across trustees + staff + employees + volunteers.

    kind: 'all' | 'trustees' | 'staff' | 'employees' | 'volunteers'
    q:    case-insensitive substring match on name/email.
    """
    _require_admin(ctx)
    q = (q or "").strip().lower()
    limit = max(1, min(int(limit), 200))

    items: list[dict[str, Any]] = []
    like = f"%{q}%" if q else "%"

    async with SessionLocal() as db:
        if kind in ("all", "trustees"):
            rows = (await db.execute(text("""
                SELECT id::text, full_name, email, role, 'trustee' AS kind
                  FROM trustees
                 WHERE is_active = true
                   AND (LOWER(full_name) LIKE :like OR LOWER(email) LIKE :like)
                 ORDER BY full_name ASC
                 LIMIT :limit
            """), {"like": like, "limit": limit})).mappings().all()
            for r in rows:
                items.append(dict(r))

        if kind in ("all", "staff"):
            # Staff = users whose role is anything other than DEVOTEE
            # (ADMIN / SUPER_ADMIN / STAFF / TRUSTEE etc.)
            rows = (await db.execute(text("""
                SELECT id::text, name AS full_name, email, role,
                       'staff' AS kind
                  FROM users
                 WHERE is_active = true
                   AND UPPER(role) <> 'DEVOTEE'
                   AND (LOWER(name) LIKE :like OR LOWER(email) LIKE :like)
                 ORDER BY name ASC
                 LIMIT :limit
            """), {"like": like, "limit": limit})).mappings().all()
            for r in rows:
                items.append(dict(r))

        if kind in ("all", "employees"):
            # employees table may not have a filter on 'is_active' — safe
            # query using COALESCE for the name column.
            try:
                rows = (await db.execute(text("""
                    SELECT id::text, COALESCE(full_name, '') AS full_name,
                           COALESCE(email, '') AS email, '' AS role,
                           'employee' AS kind
                      FROM employees
                     WHERE (LOWER(COALESCE(full_name, '')) LIKE :like
                         OR LOWER(COALESCE(email, '')) LIKE :like)
                     ORDER BY full_name ASC
                     LIMIT :limit
                """), {"like": like, "limit": limit})).mappings().all()
                for r in rows:
                    items.append(dict(r))
            except Exception:  # noqa: BLE001
                pass  # table shape varies — skip silently

        if kind in ("all", "volunteers"):
            try:
                rows = (await db.execute(text("""
                    SELECT id::text,
                           TRIM(COALESCE(first_names, '') || ' ' || COALESCE(surname, '')) AS full_name,
                           COALESCE(email, '') AS email, '' AS role,
                           'volunteer' AS kind
                      FROM volunteers
                     WHERE (LOWER(COALESCE(first_names, '') || ' ' || COALESCE(surname, '')) LIKE :like
                         OR LOWER(COALESCE(email, '')) LIKE :like)
                     ORDER BY first_names ASC
                     LIMIT :limit
                """), {"like": like, "limit": limit})).mappings().all()
                for r in rows:
                    items.append(dict(r))
            except Exception:  # noqa: BLE001
                pass

    # Dedup by (email,name) so the same person appearing in both
    # trustees and users doesn't show twice.
    seen: set[tuple[str, str]] = set()
    out: list[dict[str, Any]] = []
    for it in items:
        key = ((it.get("email") or "").strip().lower(),
               (it.get("full_name") or "").strip().lower())
        if key in seen:
            continue
        seen.add(key)
        out.append(it)
    return {"items": out[:limit]}


# ────────────────────────────── List / Create ────────────────────────

@router.get("")
async def list_elections(ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    async with SessionLocal() as db:
        rows = (await db.execute(text("""
            SELECT e.id::text, e.title, e.position, e.status, e.secret_ballot,
                   e.opened_at, e.closed_at, e.winner_candidate_id::text AS winner_candidate_id,
                   e.created_at,
                   (SELECT COUNT(*) FROM election_candidates c
                     WHERE c.election_id = e.id AND c.withdrew_at IS NULL) AS candidate_count,
                   (SELECT COUNT(*) FROM election_votes v
                     WHERE v.election_id = e.id) AS vote_count
              FROM elections e
             WHERE e.deleted_at IS NULL
             ORDER BY e.created_at DESC
             LIMIT 100
        """))).mappings().all()
    items = []
    for r in rows:
        d = dict(r)
        for k in ("opened_at", "closed_at", "created_at"):
            if d.get(k) and hasattr(d[k], "isoformat"):
                d[k] = d[k].isoformat()
        items.append(d)
    return {"items": items}


@router.post("")
async def create_election(body: _CreateIn, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    if not body.title.strip():
        raise HTTPException(400, "title is required")
    async with SessionLocal() as db:
        row = (await db.execute(text("""
            INSERT INTO elections (title, position, description, secret_ballot, created_by)
            VALUES (:t, :p, :d, :s, (SELECT id FROM users WHERE email = :email LIMIT 1))
            RETURNING id::text
        """), {
            "t": body.title.strip(), "p": body.position.strip(),
            "d": body.description.strip(), "s": body.secret_ballot,
            "email": ctx.user_email,
        })).mappings().first()
        await db.commit()
    return {"id": row["id"] if row else "", "ok": True}


# ────────────────────────────── Detail / Edit ────────────────────────

@router.get("/{eid}")
async def get_election(eid: str, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text("""
            SELECT id::text, title, position, description, status, secret_ballot,
                   opened_at, closed_at, winner_candidate_id::text AS winner_candidate_id,
                   resolution_note, created_at, updated_at
              FROM elections
             WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL
        """), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")

        cands = (await db.execute(text("""
            SELECT id::text, nominee_name, nominee_bio, withdrew_at,
                   (SELECT COUNT(*) FROM election_votes v
                     WHERE v.candidate_id = c.id) AS vote_count
              FROM election_candidates c
             WHERE c.election_id = CAST(:id AS uuid)
             ORDER BY c.added_at ASC
        """), {"id": eid})).mappings().all()

        # Voter list (hidden in secret ballot unless it's the voter themselves)
        # users.name is the single display-name column on this schema
        # (NOT first_name/last_name — the 30-Nov 500 traced back to that
        # mismatch; the SELECT would raise "column u.first_name does not
        # exist" the moment any vote existed).
        votes = (await db.execute(text("""
            SELECT v.id::text, v.candidate_id::text, v.voter_user_id::text,
                   COALESCE(NULLIF(u.name, ''), u.email, 'Unknown') AS voter_name,
                   v.cast_at
              FROM election_votes v
         LEFT JOIN users u ON u.id = v.voter_user_id
             WHERE v.election_id = CAST(:id AS uuid)
             ORDER BY v.cast_at ASC
        """), {"id": eid})).mappings().all()

        # Has this admin voted yet?
        me_voted = (await db.execute(text("""
            SELECT candidate_id::text AS cid FROM election_votes v
             WHERE v.election_id = CAST(:id AS uuid)
               AND v.voter_user_id = (SELECT id FROM users WHERE email = :email LIMIT 1)
        """), {"id": eid, "email": ctx.user_email})).mappings().first()

    e = dict(er)
    for k in ("opened_at", "closed_at", "created_at", "updated_at"):
        if e.get(k) and hasattr(e[k], "isoformat"):
            e[k] = e[k].isoformat()

    cand_list = []
    for c in cands:
        d = dict(c)
        if d.get("withdrew_at") and hasattr(d["withdrew_at"], "isoformat"):
            d["withdrew_at"] = d["withdrew_at"].isoformat()
        cand_list.append(d)

    vote_list = []
    if e.get("secret_ballot"):
        # Hide who voted for whom. Still show the roster of voters.
        for v in votes:
            d = dict(v)
            d["candidate_id"] = ""
            if d.get("cast_at") and hasattr(d["cast_at"], "isoformat"):
                d["cast_at"] = d["cast_at"].isoformat()
            vote_list.append(d)
    else:
        for v in votes:
            d = dict(v)
            if d.get("cast_at") and hasattr(d["cast_at"], "isoformat"):
                d["cast_at"] = d["cast_at"].isoformat()
            vote_list.append(d)

    return {
        "election":   e,
        "candidates": cand_list,
        "votes":      vote_list,
        "my_vote_candidate_id": me_voted["cid"] if me_voted else "",
    }


@router.put("/{eid}")
async def update_election(eid: str, body: _UpdateIn, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "DRAFT":
            raise HTTPException(409, "election is not in DRAFT — can't edit basics")
        await db.execute(text("""
            UPDATE elections
               SET title         = COALESCE(:t, title),
                   position      = COALESCE(:p, position),
                   description   = COALESCE(:d, description),
                   secret_ballot = COALESCE(:s, secret_ballot),
                   updated_at    = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {
            "id": eid,
            "t": body.title.strip() if body.title is not None else None,
            "p": body.position.strip() if body.position is not None else None,
            "d": body.description.strip() if body.description is not None else None,
            "s": body.secret_ballot,
        })
        await db.commit()
    return {"ok": True}


@router.delete("/{eid}", status_code=204)
async def delete_election(eid: str, ctx: CurrentSpace) -> None:
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] == "OPEN":
            raise HTTPException(409, "can't delete an election that's currently OPEN — close it first")
        await db.execute(text(
            "UPDATE elections SET deleted_at = NOW() WHERE id = CAST(:id AS uuid)"
        ), {"id": eid})
        await db.commit()


# ────────────────────────────── Candidates ───────────────────────────

@router.post("/{eid}/candidates")
async def add_candidate(eid: str, body: _CandidateIn, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    if not body.nominee_name.strip():
        raise HTTPException(400, "nominee_name is required")
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "DRAFT":
            raise HTTPException(409, "can't add candidates once the election is open")
        row = (await db.execute(text("""
            INSERT INTO election_candidates (election_id, nominee_name, nominee_bio)
            VALUES (CAST(:eid AS uuid), :n, :b)
            RETURNING id::text
        """), {"eid": eid, "n": body.nominee_name.strip(), "b": body.nominee_bio.strip()})).mappings().first()
        await db.commit()
    return {"id": row["id"] if row else "", "ok": True}


@router.delete("/{eid}/candidates/{cid}", status_code=204)
async def remove_candidate(eid: str, cid: str, ctx: CurrentSpace) -> None:
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "DRAFT":
            raise HTTPException(409, "can't remove candidates once the election is open")
        await db.execute(text(
            "DELETE FROM election_candidates WHERE id = CAST(:cid AS uuid) AND election_id = CAST(:eid AS uuid)"
        ), {"cid": cid, "eid": eid})
        await db.commit()


# ────────────────────────────── Open / Vote / Close ──────────────────

@router.post("/{eid}/open")
async def open_voting(eid: str, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "DRAFT":
            raise HTTPException(409, f"election is in {er['status']} — only DRAFT can be opened")
        n_cands = (await db.execute(text(
            "SELECT COUNT(*) AS n FROM election_candidates WHERE election_id = CAST(:id AS uuid) AND withdrew_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not n_cands or int(n_cands["n"]) < 2:
            raise HTTPException(409, "need at least 2 candidates to open voting")
        await db.execute(text("""
            UPDATE elections
               SET status = 'OPEN', opened_at = NOW(), updated_at = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {"id": eid})
        await db.commit()
    return {"ok": True}


@router.post("/{eid}/vote")
async def cast_vote(eid: str, body: _VoteIn, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "OPEN":
            raise HTTPException(409, f"election is in {er['status']} — can't vote")
        cr = (await db.execute(text(
            "SELECT id FROM election_candidates WHERE id = CAST(:cid AS uuid) AND election_id = CAST(:eid AS uuid) AND withdrew_at IS NULL"
        ), {"cid": body.candidate_id, "eid": eid})).mappings().first()
        if not cr:
            raise HTTPException(400, "candidate_id is not valid for this election")
        # Upsert — allows a trustee to change their vote while OPEN.
        await db.execute(text("""
            INSERT INTO election_votes (election_id, candidate_id, voter_user_id)
            VALUES (CAST(:eid AS uuid), CAST(:cid AS uuid),
                    (SELECT id FROM users WHERE email = :email LIMIT 1))
            ON CONFLICT (election_id, voter_user_id)
            DO UPDATE SET candidate_id = EXCLUDED.candidate_id, cast_at = NOW()
        """), {"eid": eid, "cid": body.candidate_id, "email": ctx.user_email})
        await db.commit()
    return {"ok": True}


@router.post("/{eid}/close")
async def close_voting(eid: str, ctx: CurrentSpace) -> dict[str, Any]:
    """Close voting and compute the winner. Ties are surfaced as
    `tied: true` with the full list of tied candidate IDs — the board
    resolves the tie per their own rules (casting vote, re-vote,
    coin toss) via /resolve-tie."""
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "OPEN":
            raise HTTPException(409, f"election is in {er['status']} — can't close")

        tally = (await db.execute(text("""
            SELECT c.id::text AS cid, c.nominee_name,
                   COUNT(v.id) AS votes
              FROM election_candidates c
         LEFT JOIN election_votes v ON v.candidate_id = c.id
             WHERE c.election_id = CAST(:id AS uuid)
               AND c.withdrew_at IS NULL
          GROUP BY c.id, c.nominee_name
          ORDER BY COUNT(v.id) DESC, c.nominee_name ASC
        """), {"id": eid})).mappings().all()

        max_votes = int(tally[0]["votes"]) if tally else 0
        winners = [t for t in tally if int(t["votes"]) == max_votes and max_votes > 0]
        tied = len(winners) > 1
        winner_id = winners[0]["cid"] if (winners and not tied) else None

        await db.execute(text("""
            UPDATE elections
               SET status = 'CLOSED', closed_at = NOW(),
                   winner_candidate_id = CAST(:wid AS uuid),
                   updated_at = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {"id": eid, "wid": winner_id})
        await db.commit()

    return {
        "ok":      True,
        "tied":    tied,
        "winner":  winner_id or "",
        "tally":   [{"candidate_id": t["cid"], "nominee_name": t["nominee_name"], "votes": int(t["votes"])} for t in tally],
    }


@router.post("/{eid}/resolve-tie")
async def resolve_tie(eid: str, body: _ResolveTieIn, ctx: CurrentSpace) -> dict[str, Any]:
    """Operator-stamped winner for a tied election. Records the
    tie-break note so the audit trail shows HOW the tie was resolved
    (casting vote by chair, coin toss, re-vote at next meeting)."""
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "CLOSED":
            raise HTTPException(409, "election must be CLOSED to resolve a tie")
        cr = (await db.execute(text(
            "SELECT id FROM election_candidates WHERE id = CAST(:cid AS uuid) AND election_id = CAST(:eid AS uuid)"
        ), {"cid": body.winner_candidate_id, "eid": eid})).mappings().first()
        if not cr:
            raise HTTPException(400, "winner_candidate_id is not a candidate of this election")
        await db.execute(text("""
            UPDATE elections
               SET winner_candidate_id = CAST(:wid AS uuid),
                   resolution_note     = :note,
                   updated_at          = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {"id": eid, "wid": body.winner_candidate_id, "note": body.note.strip()})
        await db.commit()
    return {"ok": True}
