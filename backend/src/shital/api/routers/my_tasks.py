"""My Tasks — aggregated dashboard feed of work waiting on the current
admin user across elections, resolutions and other board workflows.

Three sources today (extensible — add new queries below without
touching the frontend's shape):

  1. Elections where the user is on the voter roster and hasn't voted
     (includes tokens the user received as a trustee).
  2. Board resolutions where the user is an active trustee and no
     vote row exists yet.
  3. DRAFT elections / resolutions the user created and left open.

All items normalise to the same shape:
  { kind, title, status, action, due_at, href, created_at }

so the frontend can group / filter without per-kind special-casing.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from sqlalchemy import text

from shital.api.deps import CurrentSpace
from shital.core.fabrics.database import SessionLocal

router = APIRouter(tags=["my-tasks"])


@router.get("/admin/me/tasks")
async def my_tasks(ctx: CurrentSpace) -> dict[str, Any]:
    email = (ctx.user_email or "").strip().lower()
    items: list[dict[str, Any]] = []

    async with SessionLocal() as db:
        # 1. Elections where I am on the voter roster and haven't voted.
        rows = (await db.execute(text("""
            SELECT e.id::text, e.title, e.position, e.status,
                   v.invite_sent_at, v.opened_at, v.voted_at, e.created_at
              FROM election_voters v
              JOIN elections e ON e.id = v.election_id
             WHERE LOWER(v.email) = :em
               AND e.deleted_at IS NULL
               AND e.status IN ('OPEN', 'VOTING')
               AND v.voted_at IS NULL
             ORDER BY e.created_at DESC
             LIMIT 50
        """), {"em": email})).mappings().all()
        for r in rows:
            items.append({
                "kind":       "election_vote",
                "entity_id":  r["id"],
                "title":      f"Vote: {r['title']}" + (f" — {r['position']}" if r['position'] else ""),
                "status":     r["status"],
                "action":     "VOTE",
                "due_at":     None,
                "href":       "/admin/board/elections",
                "created_at": r["created_at"].isoformat() if r["created_at"] else "",
                "sub":        "Ballot link in your email · PIN required",
                "opened":     bool(r["opened_at"]),
            })

        # 2. Resolutions where I'm an active trustee and haven't voted.
        rows = (await db.execute(text("""
            SELECT r.id::text, r.title, r.status, r.created_at,
                   tok.token IS NOT NULL AS has_token,
                   tok.sent_at
              FROM resolutions r
              JOIN trustees t ON LOWER(t.email) = :em AND t.is_active = true
         LEFT JOIN resolution_vote_tokens tok
                 ON tok.resolution_id = r.id AND tok.trustee_id = t.id
         LEFT JOIN resolution_votes v
                 ON v.resolution_id   = r.id AND v.trustee_id   = t.id
             WHERE r.status = 'OPEN'
               AND v.id IS NULL
             ORDER BY r.created_at DESC
             LIMIT 50
        """), {"em": email})).mappings().all()
        for r in rows:
            items.append({
                "kind":       "resolution_vote",
                "entity_id":  r["id"],
                "title":      f"Vote: {r['title']}",
                "status":     r["status"],
                "action":     "VOTE",
                "due_at":     None,
                "href":       "/admin/board/resolutions",
                "created_at": r["created_at"].isoformat() if r["created_at"] else "",
                "sub":        "Trustee ballot · PIN required",
                "opened":     bool(r["has_token"]),
            })

        # 3. DRAFT elections I created.
        rows = (await db.execute(text("""
            SELECT e.id::text, e.title, e.position, e.status, e.created_at
              FROM elections e
         LEFT JOIN users u ON u.id = e.created_by
             WHERE LOWER(COALESCE(u.email, '')) = :em
               AND e.deleted_at IS NULL
               AND e.status = 'DRAFT'
             ORDER BY e.created_at DESC
             LIMIT 25
        """), {"em": email})).mappings().all()
        for r in rows:
            items.append({
                "kind":       "election_draft",
                "entity_id":  r["id"],
                "title":      f"Finish setup: {r['title']}" + (f" — {r['position']}" if r['position'] else ""),
                "status":     r["status"],
                "action":     "SETUP",
                "due_at":     None,
                "href":       "/admin/board/elections",
                "created_at": r["created_at"].isoformat() if r["created_at"] else "",
                "sub":        "Election in DRAFT — add candidates + voters, then open",
                "opened":     False,
            })

        # 4. DRAFT resolutions I authored (if resolutions table has author_id).
        try:
            rows = (await db.execute(text("""
                SELECT r.id::text, r.title, r.status, r.created_at
                  FROM resolutions r
             LEFT JOIN users u ON u.id = r.author_id
                 WHERE LOWER(COALESCE(u.email, '')) = :em
                   AND r.status = 'DRAFT'
                 ORDER BY r.created_at DESC
                 LIMIT 25
            """), {"em": email})).mappings().all()
            for r in rows:
                items.append({
                    "kind":       "resolution_draft",
                    "entity_id":  r["id"],
                    "title":      f"Finish draft: {r['title']}",
                    "status":     r["status"],
                    "action":     "SETUP",
                    "due_at":     None,
                    "href":       "/admin/board/resolutions",
                    "created_at": r["created_at"].isoformat() if r["created_at"] else "",
                    "sub":        "Resolution in DRAFT — fill required fields, then publish",
                    "opened":     False,
                })
        except Exception:  # noqa: BLE001 — column may not exist on older schemas
            pass

        # 5. DEFERRED elections I created — nudge to reopen or cancel.
        rows = (await db.execute(text("""
            SELECT e.id::text, e.title, e.deferred_to, e.created_at
              FROM elections e
         LEFT JOIN users u ON u.id = e.created_by
             WHERE LOWER(COALESCE(u.email, '')) = :em
               AND e.deleted_at IS NULL
               AND e.status = 'DEFERRED'
             ORDER BY e.deferred_to NULLS LAST, e.created_at DESC
             LIMIT 25
        """), {"em": email})).mappings().all()
        for r in rows:
            items.append({
                "kind":       "election_deferred",
                "entity_id":  r["id"],
                "title":      f"Reopen or cancel: {r['title']}",
                "status":     "DEFERRED",
                "action":     "REVIEW",
                "due_at":     r["deferred_to"].isoformat() if r["deferred_to"] else None,
                "href":       "/admin/board/elections",
                "created_at": r["created_at"].isoformat() if r["created_at"] else "",
                "sub":        f"Deferred to {r['deferred_to']}" if r["deferred_to"] else "Deferred — set a new date",
                "opened":     False,
            })

    # Group by kind for the UI chips
    counts: dict[str, int] = {}
    for it in items:
        counts[it["kind"]] = counts.get(it["kind"], 0) + 1
    return {"items": items, "counts": counts, "total": len(items)}
