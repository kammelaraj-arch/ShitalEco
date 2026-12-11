"""PIN-protected magic-link voting for trustees.

Flow:
  1. Chair (admin) opens an OPEN resolution and clicks "Send vote invites".
  2. Server creates a unique token per active trustee (one row per
     (resolution, trustee)) and emails the link.
  3. Trustee taps the link on their phone → opens
     /board/vote/{token} on the admin domain (no auth — token is the
     auth). Page renders the full resolution + their current vote +
     live tally.
  4. Trustee picks FOR / AGAINST / ABSTAIN, optionally adds a comment,
     enters their 4-6 digit PIN. Server verifies PIN, records the vote
     with source=MAGIC_LINK, audit-logs everything.

PIN security:
  - Hashed with bcrypt (passlib).
  - 5 failed attempts → 15-minute lockout per trustee.
  - PIN entry is HTTPS-only (set in nginx).

Endpoints:
  Public (no auth — token in URL):
    GET    /public/board/vote/{token}        load resolution + current vote
    POST   /public/board/vote/{token}        cast / update vote (with PIN)
    POST   /public/board/trustee/set-pin     set or change PIN (token-protected)

  Admin:
    POST   /admin/board/resolutions/{id}/send-vote-invites
                                              email magic-link to all active
                                              trustees. Returns counts.
    POST   /admin/board/trustees/{id}/reset-pin
                                              clear a trustee's PIN (admin
                                              recovery). Trustee must set a
                                              new PIN via the link before
                                              they can vote again.
"""
from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, HTTPException, Request, status
from passlib.hash import bcrypt
from pydantic import BaseModel

from shital.api.deps import CurrentSpace

router = APIRouter(tags=["board-voting"])

PIN_LOCKOUT_MINUTES = 15
PIN_MAX_FAILS = 5
# Phase C: accept FOR_WITH_CONDITIONS (provisional For + conditions the
# chair must resolve) and DEFERRED ("review and complete later" — opened
# the magic link, isn't voting today). FOR_WITH_CONDITIONS counts as
# a For for tally; DEFERRED is counted as neither.
VALID_VOTE_CHOICES = {"FOR", "AGAINST", "ABSTAIN", "FOR_WITH_CONDITIONS", "DEFERRED"}


def _require_admin(ctx: CurrentSpace) -> None:
    if ctx.role not in {"SUPER_ADMIN", "ADMIN"}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin role required",
        )


def _looks_uuid(s: str | None) -> bool:
    if not s:
        return False
    try:
        uuid.UUID(s)
        return True
    except (ValueError, AttributeError):
        return False


async def _audit(
    db: Any, *, action: str, entity_type: str, entity_id: str | None,
    actor_id: str | None, actor_name: str,
    metadata: dict[str, Any] | None = None,
    ip: str = "", ua: str = "",
) -> None:
    """Mirror of board.py's _audit() — duplicated to avoid the import cycle
    that would form if board_voting imported from board.py."""
    import json as _json

    from sqlalchemy import text
    await db.execute(text("""
        INSERT INTO board_audit_log
            (id, actor_user_id, actor_name, action, entity_type, entity_id,
             metadata, ip_address, user_agent, created_at)
        VALUES (:id, :actor, :actor_name, :action, :etype, :eid,
                CAST(:meta AS jsonb), :ip, :ua, :now)
    """), {
        "id": str(uuid.uuid4()),
        "actor": actor_id if actor_id and _looks_uuid(actor_id) else None,
        "actor_name": (actor_name or "")[:255],
        "action": action,
        "etype": entity_type,
        "eid": entity_id if entity_id and _looks_uuid(entity_id) else None,
        "meta": _json.dumps(metadata or {}),
        "ip": ip[:45], "ua": ua[:500],
        "now": datetime.now(UTC),
    })


# ─── Admin: recipient picker + send invites ─────────────────────────────────

@router.get("/admin/board/resolutions/{resolution_id}/vote-recipients")
async def list_vote_recipients(
    resolution_id: str, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Return the list of active trustees + whether a token has already been
    issued for this resolution. Powers the chair's per-recipient checkbox
    list on the Review step — avoids blasting the whole board when a
    targeted ping is all that's needed."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id):
        raise HTTPException(400, detail="resolution_id must be UUID")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    async with SessionLocal() as db:
        res = (await db.execute(text("""
            SELECT id, status FROM resolutions WHERE id::text = :id
        """), {"id": resolution_id})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")

        rows = (await db.execute(text("""
            SELECT t.id::text         AS id,
                   t.full_name        AS full_name,
                   t.email            AS email,
                   t.phone            AS phone,
                   t.role             AS role,
                   t.is_active        AS is_active,
                   tok.sent_at        AS last_sent_at,
                   tok.sent_via       AS last_sent_via,
                   CASE WHEN v.id IS NOT NULL THEN TRUE ELSE FALSE END AS has_voted
            FROM   trustees t
            LEFT   JOIN resolution_vote_tokens tok
              ON   tok.trustee_id = t.id AND tok.resolution_id = CAST(:rid AS uuid)
            LEFT   JOIN resolution_votes v
              ON   v.trustee_id = t.id AND v.resolution_id::text = :rid
            WHERE  t.is_active = true
            ORDER  BY t.role, t.full_name
        """), {"rid": str(res["id"])})).mappings().all()

    items = []
    for r in rows:
        items.append({
            "id":            r["id"],
            "full_name":     r["full_name"],
            "email":         r["email"] or "",
            "phone":         r["phone"] or "",
            "role":          r["role"],
            "is_active":     bool(r["is_active"]),
            "has_voted":     bool(r["has_voted"]),
            "last_sent_at":  r["last_sent_at"].isoformat() if r.get("last_sent_at") else None,
            "last_sent_via": r["last_sent_via"] or "",
            "email_ok":      bool((r["email"] or "").strip()),
            "sms_ok":        bool((r["phone"] or "").strip()),
        })
    return {"items": items, "resolution_status": res["status"]}


class _SendInvitesIn(BaseModel):
    trustee_ids: list[str] | None = None   # None / empty → send to all active
    channels:    list[str] | None = None   # defaults to ["EMAIL"]


async def _send_invite_sms(
    *, full_name: str, phone: str, token: str, resolution_title: str,
) -> dict[str, Any]:
    """Send the magic-link via SMS. Short body — SMSs are 160 chars so we
    include the title (truncated) + the link and nothing else."""
    from shital.core.fabrics.secrets import SecretsManager
    from shital.services.sms.dispatcher import dispatch_sms

    admin_base = await SecretsManager.get("ADMIN_BASE_URL") or "https://admin.shital.org.uk"
    link = f"{admin_base.rstrip('/')}/admin/board/vote/#token={token}"
    title = (resolution_title or "").strip()
    if len(title) > 50:
        title = title[:47] + "…"
    body = f"SHITAL board vote: '{title}'. {full_name}, tap: {link} (PIN required)"
    return await dispatch_sms(to_phone=phone, body=body)


@router.post("/admin/board/resolutions/{resolution_id}/send-vote-invites")
async def send_vote_invites(
    resolution_id: str, request: Request, ctx: CurrentSpace,
    body: _SendInvitesIn | None = None,
) -> dict[str, Any]:
    """Generate per-trustee magic-link tokens and send them. Idempotent on
    the token — re-running reuses the existing token rather than rotating.
    Accepts a targeted ``trustee_ids`` list; when omitted, every active
    trustee gets an invite (prior behaviour). ``channels`` defaults to
    ``["EMAIL"]``; set to ``["EMAIL", "SMS"]`` to fire both."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id):
        raise HTTPException(400, detail="resolution_id must be UUID")

    want_ids = set((body.trustee_ids or []) if body else [])
    channels_raw = (body.channels if body and body.channels else ["EMAIL"])
    channels = [c.strip().upper() for c in channels_raw if c and c.strip()]
    channels = [c for c in channels if c in {"EMAIL", "SMS"}] or ["EMAIL"]

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    now = datetime.now(UTC)
    async with SessionLocal() as db:
        res = (await db.execute(text("""
            SELECT id, title, status FROM resolutions WHERE id::text = :id
        """), {"id": resolution_id})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")
        if res["status"] != "OPEN":
            raise HTTPException(
                400,
                detail=f"Can only invite on an OPEN resolution; current: {res['status']}",
            )

        trustees_all = (await db.execute(text("""
            SELECT id, full_name, email, phone, role FROM trustees
            WHERE  is_active = true
            ORDER  BY role, full_name
        """))).mappings().all()

        # Targeted selection (when provided), otherwise fall back to "all".
        if want_ids:
            trustees = [t for t in trustees_all if str(t["id"]) in want_ids]
            if not trustees:
                raise HTTPException(400, detail={"errors": [
                    "None of the selected trustee_ids match an active trustee",
                ]})
        else:
            trustees = [t for t in trustees_all if (t["email"] or "").strip()]
            if not trustees:
                raise HTTPException(400, detail={
                    "errors": ["No active trustees with an email on file"],
                })

        sent: list[str] = []
        skipped: list[str] = []
        email_failed: list[str] = []
        sms_failed: list[str] = []
        sms_sent: list[str] = []

        for t in trustees:
            # Get-or-create token for this (resolution, trustee).
            existing = (await db.execute(text("""
                SELECT token FROM resolution_vote_tokens
                WHERE  resolution_id = :rid AND trustee_id = :tid
            """), {"rid": str(res["id"]), "tid": str(t["id"])})).mappings().one_or_none()
            if existing:
                token = existing["token"]
                skipped.append(t["full_name"])
            else:
                token = secrets.token_urlsafe(40)
                primary_channel = "EMAIL" if "EMAIL" in channels else "SMS"
                await db.execute(text("""
                    INSERT INTO resolution_vote_tokens
                        (id, token, resolution_id, trustee_id, sent_via, sent_at)
                    VALUES (:id, :tok, :rid, :tid, :via, :now)
                """), {
                    "id": str(uuid.uuid4()), "tok": token,
                    "rid": str(res["id"]), "tid": str(t["id"]),
                    "via": primary_channel, "now": now,
                })
                sent.append(t["full_name"])

            if "EMAIL" in channels and (t["email"] or "").strip():
                try:
                    await _send_invite_email(
                        full_name=t["full_name"], email=t["email"], token=token,
                        resolution_title=res["title"],
                        resolution_id=str(res["id"]),
                        triggered_by=ctx.user_email,
                    )
                except Exception as exc:
                    email_failed.append(f"{t['full_name']} ({exc})")

            if "SMS" in channels and (t["phone"] or "").strip():
                try:
                    result = await _send_invite_sms(
                        full_name=t["full_name"], phone=t["phone"],
                        token=token, resolution_title=res["title"],
                    )
                    if result.get("ok"):
                        sms_sent.append(t["full_name"])
                    else:
                        sms_failed.append(f"{t['full_name']} ({result.get('reason') or result.get('provider')})")
                except Exception as exc:  # noqa: BLE001
                    sms_failed.append(f"{t['full_name']} ({exc})")

        await _audit(
            db, action="VOTE_INVITES_SENT", entity_type="resolutions",
            entity_id=resolution_id, actor_id=str(ctx.user_id),
            actor_name=ctx.user_email,
            metadata={
                "channels":        channels,
                "selected":        list(want_ids) or "all",
                "trustees_total":  len(trustees),
                "tokens_created":  len(sent),
                "tokens_reused":   len(skipped),
                "email_failed":    len(email_failed),
                "sms_sent":        len(sms_sent),
                "sms_failed":      len(sms_failed),
            },
            ip=(request.client.host if request.client else ""),
            ua=request.headers.get("user-agent", ""),
        )
        await db.commit()

    return {
        "resolution_id":    resolution_id,
        "channels":         channels,
        "trustees_total":   len(trustees),
        "tokens_created":   len(sent),
        "tokens_reused":    len(skipped),
        "email_failed":     email_failed,
        "sms_sent":         sms_sent,
        "sms_failed":       sms_failed,
        "success":          True,
    }


async def _send_invite_email(
    *, full_name: str, email: str, token: str, resolution_title: str,
    resolution_id: str = "", triggered_by: str = "",
) -> None:
    """Send the magic-link via the shared audit+SMTP path so every trustee
    invite lands in sent_emails (visible in /admin/settings/sent-emails).

    If Microsoft 365 isn't configured, send_raw_email records a FAILED row
    with the reason, and we still raise so the caller counts it under
    ``email_failed`` (same contract as before)."""
    from shital.core.fabrics.secrets import SecretsManager

    from .email_templates import RELATED_BOARD_VOTE, send_raw_email

    admin_base = await SecretsManager.get("ADMIN_BASE_URL") or "https://admin.shital.org.uk"
    # Hash format (#token=…) — the admin app is a static Next.js export,
    # so we can't have a [token] dynamic segment without enumerating tokens
    # at build time. The /board/vote/ page reads the token from
    # window.location.hash on mount.
    link = f"{admin_base.rstrip('/')}/admin/board/vote/#token={token}"

    body_html = f"""
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
      <h2 style="color: #B91C1C;">SHITAL Trustee Vote Required</h2>
      <p>Dear {full_name},</p>
      <p>You have been asked to vote on the following board resolution:</p>
      <div style="background:#f5f5f5;padding:16px;border-radius:8px;border-left:4px solid #D4AF37;">
        <strong>{resolution_title}</strong>
      </div>
      <p style="margin-top:24px;">Click the button below to view the full detail and cast your vote.</p>
      <p style="text-align:center;margin:32px 0;">
        <a href="{link}" style="background:#B91C1C;color:#fff;padding:14px 32px;text-decoration:none;border-radius:8px;font-weight:bold;">
          View &amp; Vote →
        </a>
      </p>
      <p style="color:#666;font-size:12px;">
        This link is unique to you. You will need your 4-6 digit PIN to confirm your vote.
        If you have not yet set a PIN, the page will let you do so.
      </p>
      <p style="color:#666;font-size:12px;">
        SHITAL · UK Registered Charity 1138530<br/>
        If you did not expect this email, please ignore it. The link grants
        no access beyond this single resolution.
      </p>
    </div>
    """

    result = await send_raw_email(
        to_email=email,
        subject=f"Trustee vote required: {resolution_title}",
        html_body=body_html,
        template_key="board_vote_invite",
        related_type=RELATED_BOARD_VOTE,
        related_id=resolution_id,
        triggered_by=triggered_by,
    )
    if not result.get("sent"):
        raise RuntimeError(result.get("error") or result.get("reason") or "send_raw_email failed")


# ─── Public (token-only): load resolution + cast vote ─────────────────────────

@router.get("/public/board/vote/{token}")
async def public_load_vote(token: str) -> dict[str, Any]:
    """No-auth read endpoint. Returns enough for the trustee to read the
    resolution + see their current vote + the live tally."""
    if not token or len(token) < 20 or len(token) > 80:
        raise HTTPException(404, detail="Invalid token")
    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    async with SessionLocal() as db:
        tok = (await db.execute(text("""
            SELECT id, resolution_id, trustee_id FROM resolution_vote_tokens WHERE token = :t
        """), {"t": token})).mappings().one_or_none()
        if not tok:
            raise HTTPException(404, detail="Invalid token")

        res = (await db.execute(text("""
            SELECT id, title, background, recommendation, risk_impact, budget_impact,
                   category, decision_type, status, decision_date, is_retrospective,
                   retrospective_reason, outcome, outcome_summary, tally_for,
                   tally_against, tally_abstain, casting_vote_used,
                   casting_vote_choice, published_at, closed_at
            FROM   resolutions WHERE id = :id
        """), {"id": tok["resolution_id"]})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")

        trustee = (await db.execute(text("""
            SELECT id, full_name, role, email, pin_hash
            FROM   trustees WHERE id = :id
        """), {"id": tok["trustee_id"]})).mappings().one_or_none()
        if not trustee:
            raise HTTPException(404, detail="Trustee record missing")

        my_vote = (await db.execute(text("""
            SELECT choice, comment, voted_at, updated_at
            FROM   resolution_votes
            WHERE  resolution_id = :rid AND trustee_id = :tid
        """), {"rid": tok["resolution_id"], "tid": tok["trustee_id"]})).mappings().one_or_none()

    return {
        "resolution": _serialise_res(res),
        "trustee": {
            "full_name": trustee["full_name"],
            "role": trustee["role"],
            "email_masked": _mask_email(trustee["email"]),
            "needs_pin_setup": not trustee["pin_hash"],
        },
        "my_vote": _serialise_vote(my_vote) if my_vote else None,
    }


def _serialise_res(r: Any) -> dict[str, Any]:
    d = dict(r)
    d["id"] = str(d["id"])
    for k in ("decision_date", "published_at", "closed_at"):
        if d.get(k) is not None:
            d[k] = d[k].isoformat() if hasattr(d[k], "isoformat") else d[k]
    return d


def _serialise_vote(r: Any) -> dict[str, Any]:
    d = dict(r)
    for k in ("voted_at", "updated_at"):
        if d.get(k) is not None:
            d[k] = d[k].isoformat() if hasattr(d[k], "isoformat") else d[k]
    return d


def _mask_email(email: str) -> str:
    if not email or "@" not in email:
        return ""
    local, domain = email.split("@", 1)
    if len(local) <= 2:
        return f"{local[0]}***@{domain}"
    return f"{local[0]}{'*' * max(2, len(local) - 2)}{local[-1]}@{domain}"


class VoteCondition(BaseModel):
    text: str
    attachment_id: str | None = None


class CastVoteBody(BaseModel):
    choice: str
    pin: str
    comment: str = ""
    # Phase C: conditions are required when choice == FOR_WITH_CONDITIONS,
    # ignored otherwise. Each condition is a short text + optional
    # attachment id from an earlier /public/board/vote/{token}/upload
    # call (max 10 per vote).
    conditions: list[VoteCondition] = []


@router.post("/public/board/vote/{token}")
async def public_cast_vote(
    token: str, body: CastVoteBody, request: Request,
) -> dict[str, Any]:
    """Cast or update a vote using the magic-link token + the trustee's PIN."""
    if not token or len(token) < 20:
        raise HTTPException(404, detail="Invalid token")
    if body.choice not in VALID_VOTE_CHOICES:
        raise HTTPException(400, detail=f"choice must be one of {sorted(VALID_VOTE_CHOICES)}")
    if body.choice == "FOR_WITH_CONDITIONS":
        clean_conditions = [c for c in (body.conditions or []) if (c.text or "").strip()]
        if not clean_conditions:
            raise HTTPException(400, detail="At least one condition is required for FOR_WITH_CONDITIONS")
        if len(clean_conditions) > 10:
            raise HTTPException(400, detail="Max 10 conditions per vote")
    else:
        clean_conditions = []
    if not body.pin or not body.pin.isdigit() or not (4 <= len(body.pin) <= 6):
        raise HTTPException(400, detail="PIN must be 4-6 digits")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    now = datetime.now(UTC)
    ip = (request.client.host if request.client else "")[:45]
    ua = (request.headers.get("user-agent") or "")[:500]

    async with SessionLocal() as db:
        tok = (await db.execute(text("""
            SELECT id, resolution_id, trustee_id FROM resolution_vote_tokens WHERE token = :t
        """), {"t": token})).mappings().one_or_none()
        if not tok:
            raise HTTPException(404, detail="Invalid token")

        res = (await db.execute(text("""
            SELECT id, status FROM resolutions WHERE id = :id
        """), {"id": tok["resolution_id"]})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")
        if res["status"] != "OPEN":
            raise HTTPException(400, detail=(
                f"Voting on this resolution is closed (status={res['status']})."
            ))

        trustee = (await db.execute(text("""
            SELECT id, full_name, pin_hash, pin_failed_attempts, pin_locked_until
            FROM   trustees WHERE id = :id
        """), {"id": tok["trustee_id"]})).mappings().one_or_none()
        if not trustee:
            raise HTTPException(404, detail="Trustee record missing")
        if not trustee["pin_hash"]:
            raise HTTPException(400, detail=(
                "PIN not set yet. Set your PIN first (the page will prompt you)."
            ))
        # Lockout check
        if trustee["pin_locked_until"] and trustee["pin_locked_until"] > now:
            mins = int((trustee["pin_locked_until"] - now).total_seconds() // 60) + 1
            raise HTTPException(429, detail=(
                f"Too many failed PIN attempts. Try again in {mins} minute(s)."
            ))

        # Verify PIN
        if not bcrypt.verify(body.pin, trustee["pin_hash"]):
            new_fails = int(trustee["pin_failed_attempts"]) + 1
            locked_until = (
                now + timedelta(minutes=PIN_LOCKOUT_MINUTES)
                if new_fails >= PIN_MAX_FAILS else None
            )
            await db.execute(text("""
                UPDATE trustees
                SET    pin_failed_attempts = :n,
                       pin_locked_until = :until,
                       updated_at = :now
                WHERE  id = :id
            """), {"n": new_fails, "until": locked_until, "now": now, "id": trustee["id"]})
            await _audit(
                db, action="VOTE_PIN_FAIL", entity_type="resolutions",
                entity_id=str(tok["resolution_id"]),
                actor_id=None, actor_name=trustee["full_name"],
                metadata={"trustee_id": str(trustee["id"]),
                          "failed_attempts": new_fails,
                          "locked": locked_until is not None},
                ip=ip, ua=ua,
            )
            await db.commit()
            remaining = PIN_MAX_FAILS - new_fails
            if remaining <= 0:
                raise HTTPException(429, detail=(
                    f"PIN incorrect. Account locked for {PIN_LOCKOUT_MINUTES} minutes."
                ))
            raise HTTPException(401, detail=(
                f"PIN incorrect. {remaining} attempt(s) remaining before lockout."
            ))

        # PIN OK — reset failure counter
        await db.execute(text("""
            UPDATE trustees SET pin_failed_attempts = 0, pin_locked_until = NULL,
                                updated_at = :now
            WHERE id = :id
        """), {"now": now, "id": trustee["id"]})

        # Upsert the vote and capture the final vote id so we can attach
        # conditions. RETURNING on an ON CONFLICT ... UPDATE path is safe
        # because Postgres always emits a row for UPSERT's RETURNING.
        vote_row = (await db.execute(text("""
            INSERT INTO resolution_votes
                (id, resolution_id, trustee_id, choice, anonymous, comment,
                 voted_at, updated_at)
            VALUES
                (:id, :rid, :tid, :choice, false, :comment, :now, :now)
            ON CONFLICT (resolution_id, trustee_id) DO UPDATE SET
                choice = EXCLUDED.choice,
                comment = EXCLUDED.comment,
                updated_at = :now
            RETURNING id
        """), {
            "id": str(uuid.uuid4()), "rid": str(tok["resolution_id"]),
            "tid": str(trustee["id"]), "choice": body.choice,
            "comment": body.comment, "now": now,
        })).mappings().one()
        vote_id = str(vote_row["id"])

        # Phase C: conditions. Re-casting a vote REPLACES prior conditions —
        # treat the vote as fresh intent each time. Chair-resolved
        # conditions carry through only when the choice stays
        # FOR_WITH_CONDITIONS (we don't delete ACCEPTED/REJECTED rows; on a
        # re-cast we just append the new PENDING ones).
        if body.choice == "FOR_WITH_CONDITIONS":
            await db.execute(text("""
                DELETE FROM resolution_vote_conditions
                 WHERE vote_id = CAST(:vid AS uuid) AND status = 'PENDING'
            """), {"vid": vote_id})
            for cond in clean_conditions:
                await db.execute(text("""
                    INSERT INTO resolution_vote_conditions
                        (vote_id, resolution_id, text, attachment_id)
                    VALUES
                        (CAST(:vid AS uuid), CAST(:rid AS uuid), :t,
                         CAST(:att AS uuid))
                """), {
                    "vid": vote_id, "rid": str(tok["resolution_id"]),
                    "t": cond.text.strip()[:2000],
                    "att": cond.attachment_id if cond.attachment_id else None,
                })
        elif body.choice != "FOR_WITH_CONDITIONS":
            # Changing away from FOR_WITH_CONDITIONS cancels PENDING
            # conditions — they no longer bind the record.
            await db.execute(text("""
                DELETE FROM resolution_vote_conditions
                 WHERE vote_id = CAST(:vid AS uuid) AND status = 'PENDING'
            """), {"vid": vote_id})

        # Bump token usage
        await db.execute(text("""
            UPDATE resolution_vote_tokens
            SET    last_used_at = :now, used_count = used_count + 1
            WHERE  id = :id
        """), {"now": now, "id": tok["id"]})

        await _audit(
            db, action="VOTE_CAST_VIA_LINK", entity_type="resolutions",
            entity_id=str(tok["resolution_id"]),
            actor_id=None, actor_name=trustee["full_name"],
            metadata={"trustee_id": str(trustee["id"]),
                      "choice": body.choice,
                      "via": "MAGIC_LINK"},
            ip=ip, ua=ua,
        )
        await db.commit()

        # Return updated tally so the page can render confirmation.
        # FOR_WITH_CONDITIONS counts as a provisional For; DEFERRED
        # contributes to neither side — matches the admin tally.
        tally_row = (await db.execute(text("""
            SELECT
              SUM(CASE WHEN choice IN ('FOR','FOR_WITH_CONDITIONS') THEN 1 ELSE 0 END) AS f,
              SUM(CASE WHEN choice = 'AGAINST'  THEN 1 ELSE 0 END) AS a,
              SUM(CASE WHEN choice = 'ABSTAIN'  THEN 1 ELSE 0 END) AS b,
              SUM(CASE WHEN choice = 'DEFERRED' THEN 1 ELSE 0 END) AS d,
              SUM(CASE WHEN choice = 'FOR_WITH_CONDITIONS' THEN 1 ELSE 0 END) AS fc
            FROM resolution_votes WHERE resolution_id = :rid
        """), {"rid": str(tok["resolution_id"])})).mappings().one()
    return {
        "success": True, "choice": body.choice,
        "tally_for": int(tally_row["f"] or 0),
        "tally_against": int(tally_row["a"] or 0),
        "tally_abstain": int(tally_row["b"] or 0),
        "tally_deferred": int(tally_row["d"] or 0),
        "tally_for_conditional": int(tally_row["fc"] or 0),
    }


# ─── Public PIN setup (token-protected) ───────────────────────────────────────

class SetPinBody(BaseModel):
    token: str
    new_pin: str
    confirm_pin: str


@router.post("/public/board/trustee/set-pin")
async def public_set_pin(body: SetPinBody, request: Request) -> dict[str, Any]:
    """Trustee sets / changes their own PIN. The token authenticates them as
    the trustee on a specific resolution; the PIN is stored on the trustee
    record (used across all subsequent resolutions)."""
    if not body.token or len(body.token) < 20:
        raise HTTPException(404, detail="Invalid token")
    if body.new_pin != body.confirm_pin:
        raise HTTPException(400, detail="PINs do not match")
    if not body.new_pin.isdigit() or not (4 <= len(body.new_pin) <= 6):
        raise HTTPException(400, detail="PIN must be 4-6 digits")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    now = datetime.now(UTC)
    ip = (request.client.host if request.client else "")[:45]
    ua = (request.headers.get("user-agent") or "")[:500]

    async with SessionLocal() as db:
        tok = (await db.execute(text("""
            SELECT trustee_id, resolution_id FROM resolution_vote_tokens WHERE token = :t
        """), {"t": body.token})).mappings().one_or_none()
        if not tok:
            raise HTTPException(404, detail="Invalid token")
        trustee = (await db.execute(text("""
            SELECT id, full_name FROM trustees WHERE id = :id
        """), {"id": tok["trustee_id"]})).mappings().one_or_none()
        if not trustee:
            raise HTTPException(404, detail="Trustee record missing")

        pin_hash = bcrypt.hash(body.new_pin)
        await db.execute(text("""
            UPDATE trustees
            SET    pin_hash = :h, pin_set_at = :now,
                   pin_failed_attempts = 0, pin_locked_until = NULL,
                   updated_at = :now
            WHERE  id = :id
        """), {"h": pin_hash, "now": now, "id": trustee["id"]})
        await _audit(
            db, action="PIN_SET", entity_type="trustees",
            entity_id=str(trustee["id"]),
            actor_id=None, actor_name=trustee["full_name"],
            metadata={"via": "MAGIC_LINK"},
            ip=ip, ua=ua,
        )
        await db.commit()
    return {"success": True}


# ─── Admin: reset PIN ─────────────────────────────────────────────────────────

@router.post("/admin/board/trustees/{trustee_id}/reset-pin")
async def admin_reset_pin(
    trustee_id: str, request: Request, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Admin recovery — clears the trustee's PIN. Trustee will be prompted
    to set a new one the next time they open a magic-link."""
    _require_admin(ctx)
    if not _looks_uuid(trustee_id):
        raise HTTPException(400, detail="trustee_id must be UUID")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    now = datetime.now(UTC)
    async with SessionLocal() as db:
        result = await db.execute(text("""
            UPDATE trustees
            SET    pin_hash = '', pin_set_at = NULL,
                   pin_failed_attempts = 0, pin_locked_until = NULL,
                   updated_at = :now
            WHERE  id::text = :id
            RETURNING full_name
        """), {"id": trustee_id, "now": now})
        row = result.mappings().one_or_none()
        if not row:
            raise HTTPException(404, detail="Trustee not found")
        await _audit(
            db, action="PIN_RESET_BY_ADMIN", entity_type="trustees",
            entity_id=trustee_id, actor_id=str(ctx.user_id),
            actor_name=ctx.user_email,
            metadata={"trustee_name": row["full_name"]},
            ip=(request.client.host if request.client else ""),
            ua=request.headers.get("user-agent", ""),
        )
        await db.commit()
    return {"trustee_id": trustee_id, "success": True}


# ─── Admin: list invites for a resolution (for the resolutions page) ─────────

@router.get("/admin/board/resolutions/{resolution_id}/invites")
async def admin_list_invites(
    resolution_id: str, ctx: CurrentSpace,
) -> dict[str, Any]:
    _require_admin(ctx)
    if not _looks_uuid(resolution_id):
        raise HTTPException(400, detail="resolution_id must be UUID")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    async with SessionLocal() as db:
        rows = await db.execute(text("""
            SELECT t.id, t.full_name, t.role, t.email,
                   tok.sent_at, tok.last_used_at, tok.used_count,
                   v.choice AS my_vote
            FROM   trustees t
            JOIN   resolution_vote_tokens tok ON tok.trustee_id = t.id
            LEFT JOIN resolution_votes v ON v.trustee_id = t.id
                                         AND v.resolution_id = tok.resolution_id
            WHERE  tok.resolution_id::text = :rid
            ORDER  BY t.full_name
        """), {"rid": resolution_id})
        items = [dict(r._mapping) for r in rows]
    for it in items:
        it["id"] = str(it["id"])
        for k in ("sent_at", "last_used_at"):
            if it.get(k) is not None:
                it[k] = it[k].isoformat() if hasattr(it[k], "isoformat") else it[k]
    return {"items": items}


# ─── Admin: voter roster for a resolution (parity with elections) ────────────

@router.get("/admin/board/resolutions/{resolution_id}/voters")
async def list_resolution_voters(
    resolution_id: str, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Voter roster for a resolution — every active trustee joined with
    whether a token has been issued, whether they've cast a vote, their
    choice, and timing. Shown on the resolution detail page so operators
    can see at a glance who still needs to vote and resend to just those
    who haven't."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id):
        raise HTTPException(400, detail="resolution_id must be UUID")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    async with SessionLocal() as db:
        res = (await db.execute(text("""
            SELECT id, status FROM resolutions WHERE id::text = :id
        """), {"id": resolution_id})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")

        rows = (await db.execute(text("""
            SELECT t.id::text        AS trustee_id,
                   t.full_name,
                   t.email,
                   t.role,
                   t.is_active,
                   tok.token         AS has_token,
                   tok.sent_at,
                   tok.last_used_at,
                   tok.used_count,
                   v.choice,
                   v.voted_at,
                   v.anonymous
              FROM trustees t
         LEFT JOIN resolution_vote_tokens tok
                 ON tok.resolution_id::text = :rid AND tok.trustee_id = t.id
         LEFT JOIN resolution_votes v
                 ON v.resolution_id::text   = :rid AND v.trustee_id   = t.id
             WHERE t.is_active = true
             ORDER BY t.role, t.full_name
        """), {"rid": resolution_id})).mappings().all()

    items = []
    for r in rows:
        d = dict(r)
        for k in ("sent_at", "last_used_at", "voted_at"):
            if d.get(k) and hasattr(d[k], "isoformat"):
                d[k] = d[k].isoformat()
        d["has_token"] = bool(d.get("has_token"))
        items.append(d)
    return {"items": items, "resolution_status": res["status"]}


@router.post("/admin/board/resolutions/{resolution_id}/voters/{trustee_id}/resend")
async def resend_resolution_vote_invite(
    resolution_id: str, trustee_id: str,
    request: Request, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Rotate the trustee's token for this resolution and re-email them.
    The previous link they held is invalidated. Used when a trustee lost
    the email, their PIN is locked, or admin wants to re-prompt."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id) or not _looks_uuid(trustee_id):
        raise HTTPException(400, detail="IDs must be UUIDs")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    now = datetime.now(UTC)
    async with SessionLocal() as db:
        res = (await db.execute(text("""
            SELECT id, title, status FROM resolutions WHERE id::text = :id
        """), {"id": resolution_id})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")
        if res["status"] != "OPEN":
            raise HTTPException(
                400,
                detail=f"Can only resend on an OPEN resolution; current: {res['status']}",
            )
        t = (await db.execute(text("""
            SELECT id, full_name, email FROM trustees
             WHERE id::text = :id AND is_active = true
        """), {"id": trustee_id})).mappings().one_or_none()
        if not t:
            raise HTTPException(404, detail="Trustee not found or inactive")
        if not t["email"]:
            raise HTTPException(400, detail="Trustee has no email on file")

        # Rotate — delete the old row (and any stashed vote? No — votes stay),
        # insert a new token row. One row per (resolution, trustee) so upsert.
        new_token = secrets.token_urlsafe(40)
        await db.execute(text("""
            INSERT INTO resolution_vote_tokens
                (id, token, resolution_id, trustee_id, sent_via, sent_at, used_count)
            VALUES (:id, :tok, :rid, :tid, 'EMAIL', :now, 0)
            ON CONFLICT (resolution_id, trustee_id)
            DO UPDATE SET token = EXCLUDED.token,
                          sent_at = EXCLUDED.sent_at,
                          used_count = 0,
                          last_used_at = NULL
        """), {
            "id": str(uuid.uuid4()), "tok": new_token,
            "rid": resolution_id, "tid": trustee_id, "now": now,
        })

        try:
            await _send_invite_email(
                full_name=t["full_name"], email=t["email"], token=new_token,
                resolution_title=res["title"],
                resolution_id=resolution_id,
                triggered_by=ctx.user_email,
            )
        except Exception as exc:
            await db.commit()
            raise HTTPException(502, detail=f"email send failed: {exc}") from exc

        await _audit(
            db, action="VOTE_INVITE_RESENT", entity_type="resolutions",
            entity_id=resolution_id, actor_id=str(ctx.user_id),
            actor_name=ctx.user_email,
            metadata={"trustee_id": trustee_id, "trustee_name": t["full_name"]},
            ip=(request.client.host if request.client else ""),
            ua=request.headers.get("user-agent", ""),
        )
        await db.commit()

    return {"success": True, "trustee_id": trustee_id}


@router.get("/admin/board/resolutions/{resolution_id}/audit-log")
async def get_resolution_audit_log(
    resolution_id: str, ctx: CurrentSpace, limit: int = 200,
) -> dict[str, Any]:
    """Audit trail for a resolution — every invite sent, PIN set, vote
    cast, status change, admin action. Ordered newest first. The
    `metadata` column carries full detail per action."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id):
        raise HTTPException(400, detail="resolution_id must be UUID")
    limit = max(1, min(int(limit or 200), 1000))

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    async with SessionLocal() as db:
        rows = (await db.execute(text("""
            SELECT id::text, action, entity_type,
                   actor_name, ip_address, user_agent,
                   metadata, created_at
              FROM board_audit_log
             WHERE entity_type = 'resolutions'
               AND entity_id::text = :rid
             ORDER BY created_at DESC
             LIMIT :lim
        """), {"rid": resolution_id, "lim": limit})).mappings().all()
    items = []
    for r in rows:
        d = dict(r)
        if d.get("created_at") and hasattr(d["created_at"], "isoformat"):
            d["created_at"] = d["created_at"].isoformat()
        items.append(d)
    return {"items": items}


# ─── Resolution voter roster — elections-style parity ────────────────────
# Expose voter-roster CRUD on resolutions so admins can pre-populate
# the roster on DRAFT, add external observers/auditors, and resend to
# specific voters. Mirrors board_elections.py's voter endpoints.



class _ResVoterIn(BaseModel):
    full_name:  str = ""
    email:      str = ""
    voter_kind: str = "EXTERNAL"
    source_ref: str = ""
    trustee_id: str | None = None


@router.get("/admin/board/resolutions/{resolution_id}/voters-full")
async def list_resolution_voters_full(
    resolution_id: str, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Full roster — active trustees joined with their token/vote
    status, PLUS any external voters added to this resolution.
    Shown on the Context tab so the operator can build the roster
    before publishing."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id):
        raise HTTPException(400, detail="resolution_id must be UUID")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    async with SessionLocal() as db:
        res = (await db.execute(text(
            "SELECT id, status FROM resolutions WHERE id::text = :id"
        ), {"id": resolution_id})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")

        # Active trustees + their token/vote status
        trustee_rows = (await db.execute(text("""
            SELECT 'TRUSTEE' AS voter_kind,
                   t.id::text    AS trustee_id,
                   NULL::uuid    AS token_id,
                   t.full_name,
                   t.email,
                   t.role,
                   tok.id::text  AS has_token_id,
                   tok.sent_at,
                   tok.last_used_at,
                   tok.used_count,
                   v.choice,
                   v.voted_at
              FROM trustees t
         LEFT JOIN resolution_vote_tokens tok
                 ON tok.resolution_id::text = :rid AND tok.trustee_id = t.id
         LEFT JOIN resolution_votes v
                 ON v.resolution_id::text   = :rid AND v.trustee_id   = t.id
             WHERE t.is_active = true
             ORDER BY t.role, t.full_name
        """), {"rid": resolution_id})).mappings().all()

        # External voters (trustee_id is NULL)
        external_rows = (await db.execute(text("""
            SELECT tok.voter_kind,
                   NULL::text AS trustee_id,
                   tok.id::text AS token_id,
                   tok.external_full_name AS full_name,
                   tok.external_email     AS email,
                   ''                     AS role,
                   tok.id::text           AS has_token_id,
                   tok.sent_at,
                   tok.last_used_at,
                   tok.used_count,
                   NULL::varchar  AS choice,
                   NULL::timestamptz AS voted_at
              FROM resolution_vote_tokens tok
             WHERE tok.resolution_id::text = :rid
               AND tok.trustee_id IS NULL
             ORDER BY tok.sent_at ASC
        """), {"rid": resolution_id})).mappings().all()

    items = []
    for r in list(trustee_rows) + list(external_rows):
        d = dict(r)
        for k in ("sent_at", "last_used_at", "voted_at"):
            if d.get(k) and hasattr(d[k], "isoformat"):
                d[k] = d[k].isoformat()
        d["has_token"] = bool(d.get("has_token_id"))
        items.append(d)
    return {"items": items, "resolution_status": res["status"]}


@router.post("/admin/board/resolutions/{resolution_id}/voters-add")
async def add_resolution_voter(
    resolution_id: str, body: _ResVoterIn,
    ctx: CurrentSpace,
) -> dict[str, Any]:
    """Add one voter to the roster. If `trustee_id` is set we add the
    trustee as a regular voter (same effect as /send-vote-invites for
    that one trustee). If `email` is set without trustee_id, add an
    external voter row."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id):
        raise HTTPException(400, detail="resolution_id must be UUID")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    now = datetime.now(UTC)
    async with SessionLocal() as db:
        res = (await db.execute(text(
            "SELECT id, status FROM resolutions WHERE id::text = :id"
        ), {"id": resolution_id})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")
        if res["status"] not in ("DRAFT", "OPEN"):
            raise HTTPException(409, detail=f"resolution is {res['status']} — can't add voters")

        if body.trustee_id:
            if not _looks_uuid(body.trustee_id):
                raise HTTPException(400, detail="trustee_id must be UUID")
            # Idempotent — don't rotate an existing token
            existing = (await db.execute(text("""
                SELECT id FROM resolution_vote_tokens
                 WHERE resolution_id::text = :rid AND trustee_id::text = :tid
            """), {"rid": resolution_id, "tid": body.trustee_id})).mappings().one_or_none()
            if existing:
                await db.commit()
                return {"ok": True, "skipped": True}
            new_token = secrets.token_urlsafe(40)
            await db.execute(text("""
                INSERT INTO resolution_vote_tokens
                    (id, token, resolution_id, trustee_id, sent_via, sent_at, voter_kind, source_ref)
                VALUES (:id, :tok, :rid, :tid, 'EMAIL', :now, 'TRUSTEE', :src)
            """), {
                "id": str(uuid.uuid4()), "tok": new_token,
                "rid": resolution_id, "tid": body.trustee_id, "now": now,
                "src": (body.source_ref or "")[:80],
            })
            await db.commit()
            return {"ok": True}

        # External voter
        em = (body.email or "").strip().lower()
        nm = (body.full_name or "").strip()
        if not em or "@" not in em:
            raise HTTPException(400, detail="email required for external voter")
        existing = (await db.execute(text("""
            SELECT id FROM resolution_vote_tokens
             WHERE resolution_id::text = :rid
               AND trustee_id IS NULL
               AND LOWER(external_email) = :em
        """), {"rid": resolution_id, "em": em})).mappings().one_or_none()
        if existing:
            await db.commit()
            return {"ok": True, "skipped": True}
        new_token = secrets.token_urlsafe(40)
        await db.execute(text("""
            INSERT INTO resolution_vote_tokens
                (id, token, resolution_id, trustee_id,
                 external_full_name, external_email, voter_kind, source_ref,
                 sent_via, sent_at)
            VALUES (:id, :tok, :rid, NULL,
                    :nm, :em, :vk, :src,
                    'EMAIL', :now)
        """), {
            "id": str(uuid.uuid4()), "tok": new_token,
            "rid": resolution_id,
            "nm": nm[:200], "em": em[:255],
            "vk": (body.voter_kind or "EXTERNAL").upper()[:20],
            "src": (body.source_ref or "")[:80],
            "now": now,
        })
        await db.commit()
    return {"ok": True}


@router.post("/admin/board/resolutions/{resolution_id}/voters/import-trustees")
async def import_resolution_trustees(
    resolution_id: str, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Add every active trustee to the roster. Idempotent — existing
    (resolution, trustee) rows are preserved, their tokens unchanged."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id):
        raise HTTPException(400, detail="resolution_id must be UUID")

    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    now = datetime.now(UTC)
    added = 0
    skipped = 0
    async with SessionLocal() as db:
        res = (await db.execute(text(
            "SELECT id, status FROM resolutions WHERE id::text = :id"
        ), {"id": resolution_id})).mappings().one_or_none()
        if not res:
            raise HTTPException(404, detail="Resolution not found")
        if res["status"] not in ("DRAFT", "OPEN"):
            raise HTTPException(409, detail=f"resolution is {res['status']} — can't import voters")
        trustees = (await db.execute(text("""
            SELECT id, full_name, email FROM trustees
             WHERE is_active = true AND COALESCE(email, '') <> ''
             ORDER BY full_name
        """))).mappings().all()
        for t in trustees:
            existing = (await db.execute(text("""
                SELECT id FROM resolution_vote_tokens
                 WHERE resolution_id::text = :rid AND trustee_id = :tid
            """), {"rid": resolution_id, "tid": str(t["id"])})).mappings().one_or_none()
            if existing:
                skipped += 1
                continue
            await db.execute(text("""
                INSERT INTO resolution_vote_tokens
                    (id, token, resolution_id, trustee_id, sent_via, sent_at, voter_kind)
                VALUES (:id, :tok, :rid, :tid, 'EMAIL', :now, 'TRUSTEE')
            """), {
                "id": str(uuid.uuid4()),
                "tok": secrets.token_urlsafe(40),
                "rid": resolution_id, "tid": str(t["id"]),
                "now": now,
            })
            added += 1
        await db.commit()
    return {"ok": True, "added": added, "skipped": skipped}


@router.delete("/admin/board/resolutions/{resolution_id}/voters-remove/{token_id}", status_code=204)
async def remove_resolution_voter(
    resolution_id: str, token_id: str, ctx: CurrentSpace,
) -> None:
    """Remove a voter from the roster. Refuses if the voter has
    already cast a vote (audit trail stays intact)."""
    _require_admin(ctx)
    if not _looks_uuid(resolution_id) or not _looks_uuid(token_id):
        raise HTTPException(400, detail="IDs must be UUIDs")
    from sqlalchemy import text

    from shital.core.fabrics.database import SessionLocal

    async with SessionLocal() as db:
        row = (await db.execute(text("""
            SELECT tok.id, tok.trustee_id, tok.external_email,
                   EXISTS (
                     SELECT 1 FROM resolution_votes v
                      WHERE v.resolution_id::text = :rid
                        AND v.trustee_id = tok.trustee_id
                   ) AS already_voted
              FROM resolution_vote_tokens tok
             WHERE tok.id::text = :tid
               AND tok.resolution_id::text = :rid
        """), {"rid": resolution_id, "tid": token_id})).mappings().one_or_none()
        if not row:
            raise HTTPException(404, "voter not found")
        if row["already_voted"]:
            raise HTTPException(409, "cannot remove — voter has already cast a vote")
        await db.execute(text(
            "DELETE FROM resolution_vote_tokens WHERE id::text = :tid"
        ), {"tid": token_id})
        await db.commit()
