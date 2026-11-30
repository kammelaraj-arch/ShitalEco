"""Governing documents — Memorandum, Articles of Association,
regulations, by-laws. The authoritative source of truth for trustee
rules, quorum, notice periods, majority rules. Served as a download
and emailable to recipients (common use: send to a newly appointed
trustee as part of their induction pack).

The docs live on disk under backend/src/shital/assets/governing_docs/
— they are static reference material, change rarely, and every
deployment must carry them. A later PR can move these into an uploads
table if operators need to self-serve updates.
"""
from __future__ import annotations

import base64
import os
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

from shital.api.deps import CurrentSpace

router = APIRouter(prefix="/admin/governing-documents", tags=["governing-documents"])


# Catalog of governing documents the system knows about. New docs
# added here show up in the UI automatically. Each entry:
#   • id        — URL-safe slug
#   • title     — shown in UI
#   • filename  — file on disk under ASSETS_DIR
#   • summary   — one-line description for the UI card
#   • articles  — optional list of {clause, description} the UI uses
#                 for the clause index (links straight into the docs
#                 from the election wizard)
GOVERNING_DOCS: list[dict[str, Any]] = [
    {
        "id":       "memorandum-articles-2009",
        "title":    "Memorandum & Articles of Association (2009)",
        "filename": "memorandum-articles-2009.pdf",
        "summary":  (
            "Shirdi Sai Baba Temple Association of London — Company "
            "Limited by Guarantee, Company No. 6885384. Adopted 25 "
            "August 2009. The authoritative governing document for "
            "trustee conduct, membership, meetings, voting and "
            "resolutions."
        ),
        "mime":     "application/pdf",
    },
]


ASSETS_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    "assets", "governing_docs",
)


def _require_admin(ctx: CurrentSpace) -> None:
    if ctx.role not in ("SUPER_ADMIN", "ADMIN"):
        raise HTTPException(403, detail="SUPER_ADMIN or ADMIN required")


def _doc_by_id(doc_id: str) -> dict[str, Any]:
    for d in GOVERNING_DOCS:
        if d["id"] == doc_id:
            return d
    raise HTTPException(404, f"no such governing document: {doc_id}")


@router.get("")
async def list_documents(ctx: CurrentSpace) -> dict[str, Any]:
    """List governing documents available for download / emailing."""
    _require_admin(ctx)
    out = []
    for d in GOVERNING_DOCS:
        path = os.path.join(ASSETS_DIR, d["filename"])
        exists = os.path.isfile(path)
        size = os.path.getsize(path) if exists else 0
        out.append({
            "id":       d["id"],
            "title":    d["title"],
            "filename": d["filename"],
            "summary":  d["summary"],
            "mime":     d["mime"],
            "available": exists,
            "size_bytes": size,
        })
    return {"items": out}


@router.get("/{doc_id}/download")
async def download(doc_id: str, ctx: CurrentSpace) -> FileResponse:
    """Serve the governing document as an attachment."""
    _require_admin(ctx)
    d = _doc_by_id(doc_id)
    path = os.path.join(ASSETS_DIR, d["filename"])
    if not os.path.isfile(path):
        raise HTTPException(404, "document file missing on disk")
    return FileResponse(path, media_type=d["mime"], filename=d["filename"])


class _EmailIn(BaseModel):
    to_email: str
    message:  str = ""


@router.post("/{doc_id}/email")
async def email_document(doc_id: str, body: _EmailIn, ctx: CurrentSpace) -> dict[str, Any]:
    """Email the governing document to a recipient as an attachment.
    Common use: send to a newly appointed trustee as part of their
    induction pack, or to a member who has requested a copy under
    Article 2.2."""
    _require_admin(ctx)
    to = (body.to_email or "").strip()
    if "@" not in to or "." not in to:
        raise HTTPException(400, "valid to_email is required")
    d = _doc_by_id(doc_id)
    path = os.path.join(ASSETS_DIR, d["filename"])
    if not os.path.isfile(path):
        raise HTTPException(404, "document file missing on disk")
    with open(path, "rb") as fh:
        data = fh.read()
    b64 = base64.b64encode(data).decode("ascii")

    subject = f"SHITAL — {d['title']}"
    personal = (body.message or "").strip()
    html = (
        f"<p>Namaste,</p>"
        f"<p>Attached is the Shirdi Sai Baba Temple Association of London "
        f"<b>{d['title']}</b>, sent from the Shital Board Portal.</p>"
        + (f"<p>{personal}</p>" if personal else "")
        + "<p>This is the authoritative governing document under which the "
        "Charity operates. Please read it carefully. For any questions "
        "about trustee duties, meetings, voting or membership, refer "
        "to the clause numbers cited in the Portal's election and "
        "resolution screens.</p>"
        "<p>— Shital Board Clerk</p>"
    )
    text_body = (
        "Namaste,\n\n"
        f"Attached is the Shirdi Sai Baba Temple Association of London {d['title']}, "
        "sent from the Shital Board Portal.\n\n"
        + (personal + "\n\n" if personal else "")
        + "This is the authoritative governing document under which the Charity "
        "operates. Please read it carefully.\n\n"
        "— Shital Board Clerk\n"
    )

    # Use the existing dispatch_email path with a manually-built MIME
    # attachment. dispatch_email itself doesn't accept attachments, so
    # we construct the message here and reuse its SMTP credentials.
    from shital.core.fabrics.secrets import SecretsManager

    async def _env(n: str, fb: str = "") -> str:
        return (await SecretsManager.get(n, fallback=fb)) or fb

    provider = (await _env("MAIL_PROVIDER", "office365")).strip().lower()

    import smtplib
    from email.mime.application import MIMEApplication
    from email.mime.multipart import MIMEMultipart
    from email.mime.text import MIMEText

    if provider == "ses":
        host   = await _env("AWS_SES_SMTP_HOST", "email-smtp.eu-west-1.amazonaws.com")
        port   = int(await _env("AWS_SES_SMTP_PORT", "587") or "587")
        user   = await _env("AWS_SES_SMTP_USER")
        secret = await _env("AWS_SES_SMTP_PASSWORD")
        default_from = await _env("AWS_SES_FROM") or await _env("OFFICE365_EMAIL") or ""
    else:
        provider = "office365"
        host   = "smtp.office365.com"
        port   = 587
        user   = await _env("OFFICE365_EMAIL")
        secret = await _env("OFFICE365_PASSWORD")
        default_from = user or "noreply@shital.org.uk"

    if not user or not secret:
        # Fall back to the generic dispatch_email path without the
        # attachment — better to ship a plain email than nothing.
        from shital.services.mail import dispatch_email
        res = await dispatch_email(
            to_email=to, subject=subject, html_body=html, text_body=text_body,
        )
        return {
            "ok":        bool(res.get("ok")),
            "provider":  res.get("provider", provider),
            "note":      "sent without attachment — provider SMTP creds not configured",
            "error":     res.get("error", ""),
            "size_b64":  len(b64),
        }

    msg = MIMEMultipart("mixed")
    msg["Subject"] = subject
    msg["From"]    = default_from
    msg["To"]      = to
    alt = MIMEMultipart("alternative")
    alt.attach(MIMEText(text_body, "plain"))
    alt.attach(MIMEText(html, "html"))
    msg.attach(alt)
    att = MIMEApplication(data, _subtype="pdf")
    att.add_header("Content-Disposition", "attachment", filename=d["filename"])
    msg.attach(att)

    import asyncio

    def _send() -> None:
        with smtplib.SMTP(host, port, timeout=30) as srv:
            srv.ehlo()
            srv.starttls()
            srv.login(user, secret)
            srv.sendmail(default_from, to, msg.as_string())

    try:
        await asyncio.get_event_loop().run_in_executor(None, _send)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"send failed: {exc}") from exc
    return {"ok": True, "provider": provider, "to": to}
