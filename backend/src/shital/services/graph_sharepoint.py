"""Microsoft Graph SharePoint search — thin client used by the Board
Resolution wizard's "Pick from SharePoint" feature.

Reuses the same Azure AD App (MS_CLIENT_ID / MS_CLIENT_SECRET / MS_TENANT_ID)
the mailbox agent already uses. App-only mode via client_credentials; the
app registration needs `Files.Read.All` or `Sites.Read.All` consented.

Returns a trimmed set of fields safe to pass to the frontend — nothing
sensitive beyond the SharePoint webUrl, which a trustee would see in
SharePoint directly anyway.
"""
from __future__ import annotations

import logging
import time
from typing import Any

import httpx

from shital.core.fabrics.config import settings

logger = logging.getLogger("shital.graph_sharepoint")

_GRAPH = "https://graph.microsoft.com/v1.0"
_TOKEN_URL_FMT = "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"

_token_cache: dict[str, Any] = {"value": "", "exp": 0.0}


async def _token() -> str:
    """App-only Graph bearer token, cached until 60 s before expiry.

    Scope is ``.default`` which picks up every application permission
    admin-consented for the app registration — Sites.Read.All /
    Files.Read.All on the charity's M365 tenant.
    """
    now = time.time()
    if _token_cache["value"] and _token_cache["exp"] > now + 60:
        return str(_token_cache["value"])

    if not (settings.MS_TENANT_ID and settings.MS_CLIENT_ID and settings.MS_CLIENT_SECRET):
        raise RuntimeError(
            "SharePoint search needs MS_TENANT_ID + MS_CLIENT_ID + MS_CLIENT_SECRET",
        )

    url = _TOKEN_URL_FMT.format(tenant=settings.MS_TENANT_ID)
    data = {
        "client_id":     settings.MS_CLIENT_ID,
        "client_secret": settings.MS_CLIENT_SECRET,
        "scope":         "https://graph.microsoft.com/.default",
        "grant_type":    "client_credentials",
    }
    async with httpx.AsyncClient(timeout=20) as cx:
        r = await cx.post(url, data=data)
    if r.status_code >= 400:
        err = ""
        try:
            err = r.json().get("error_description", "")[:180]
        except Exception:  # noqa: BLE001
            err = r.text[:180]
        raise RuntimeError(f"AAD token request failed ({r.status_code}): {err}")

    body = r.json()
    _token_cache["value"] = body["access_token"]
    _token_cache["exp"]   = now + int(body.get("expires_in", 3600))
    return str(body["access_token"])


async def search_files(query: str, *, top: int = 25) -> list[dict[str, Any]]:
    """Search SharePoint + OneDrive-for-Business document libraries across
    the tenant for files matching ``query``. Returns up to ``top`` hits.

    Uses Graph's cross-service /search/query endpoint which hits the
    Microsoft 365 search index — same results the user would see in
    SharePoint's own search bar. Falls back to an empty list on any
    non-200 response rather than raising, so the UI stays usable when
    SharePoint is down or the app registration lacks permission.
    """
    q = (query or "").strip()
    if not q:
        return []

    top = max(1, min(int(top), 50))

    try:
        tok = await _token()
    except Exception as exc:  # noqa: BLE001
        logger.warning("sharepoint_search_token_failed", exc_info=True)
        raise RuntimeError(f"SharePoint search unavailable: {exc}") from exc

    payload = {
        "requests": [{
            "entityTypes": ["driveItem"],
            "query": {"queryString": q},
            "from": 0,
            "size": top,
            # Sort doesn't accept relevance, which is the default — leave it out.
            "fields": [
                "name", "webUrl", "lastModifiedDateTime", "size",
                "parentReference",
            ],
        }],
    }
    async with httpx.AsyncClient(timeout=20) as cx:
        r = await cx.post(
            f"{_GRAPH}/search/query",
            json=payload,
            headers={
                "Authorization": f"Bearer {tok}",
                "Content-Type":  "application/json",
            },
        )
    if r.status_code >= 400:
        snippet = ""
        try:
            snippet = r.json().get("error", {}).get("message", "")[:220]
        except Exception:  # noqa: BLE001
            snippet = r.text[:220]
        logger.warning("sharepoint_search_http_%s: %s", r.status_code, snippet)
        raise RuntimeError(f"SharePoint search failed ({r.status_code}): {snippet}")

    out: list[dict[str, Any]] = []
    data = r.json() or {}
    for resp in data.get("value") or []:
        for container in resp.get("hitsContainers") or []:
            for hit in container.get("hits") or []:
                res = hit.get("resource") or {}
                name = res.get("name") or ""
                web_url = res.get("webUrl") or ""
                if not web_url or not name:
                    continue
                parent = res.get("parentReference") or {}
                out.append({
                    "id":           hit.get("hitId") or res.get("id") or "",
                    "name":         name,
                    "web_url":      web_url,
                    "modified_at":  res.get("lastModifiedDateTime") or "",
                    "size_bytes":   int(res.get("size") or 0),
                    "site_path":    parent.get("path") or parent.get("name") or "",
                })
    return out


async def upload_file(
    *,
    site_id:     str,
    folder_path: str,
    filename:    str,
    data:        bytes,
    content_type: str = "application/octet-stream",
) -> dict[str, Any]:
    """Upload a file to a SharePoint site's default document library.

    site_id      — Microsoft Graph site id (e.g., 'shital.sharepoint.com,
                   {site-guid},{web-guid}'). Admin provides this once via
                   SHITAL_SP_UPLOAD_SITE_ID env var; the endpoint picks
                   it up and the operator never has to enter it.
    folder_path  — Path inside the default drive (e.g., 'Board
                   Resolutions/RES-ABC123'). Created on the fly if missing.
    filename     — Final filename in SharePoint.
    data         — File bytes (small-file path; uses PUT content endpoint
                   capped at 4 MB per Graph's documented limit).

    Returns the created item's {id, name, web_url, size, modified_at}.
    Raises RuntimeError with the Graph error payload if upload fails —
    router turns that into a user-readable response.
    """
    if not site_id.strip():
        raise RuntimeError(
            "SharePoint upload: SHITAL_SP_UPLOAD_SITE_ID is not configured "
            "on the backend. Ask an admin to set it to the target SharePoint "
            "site's Graph id (e.g., 'contoso.sharepoint.com,site-guid,web-guid')."
        )
    if len(data) > 4 * 1024 * 1024:
        raise RuntimeError(
            "SharePoint upload: file is larger than 4 MB. The small-file "
            "endpoint handles up to 4 MB; bigger files need the resumable "
            "upload session path, which isn't wired up here yet."
        )

    tok = await _token()
    # Build the path-based upload URL. Graph accepts any depth of folders
    # and auto-creates missing ones with @microsoft.graph.conflictBehavior.
    folder = (folder_path or "").strip("/ ")
    name   = filename.strip()
    if not name:
        raise RuntimeError("SharePoint upload: filename is empty.")
    path   = f"{folder}/{name}" if folder else name
    url    = f"{_GRAPH}/sites/{site_id}/drive/root:/{path}:/content"

    async with httpx.AsyncClient(timeout=60) as cx:
        r = await cx.put(
            url,
            content=data,
            headers={
                "Authorization": f"Bearer {tok}",
                "Content-Type":  content_type,
            },
        )
    if r.status_code >= 400:
        try:
            err = (r.json().get("error") or {}).get("message", "")[:400]
        except Exception:  # noqa: BLE001
            err = r.text[:400]
        logger.warning("sharepoint_upload_http_%s: %s", r.status_code, err)
        raise RuntimeError(f"SharePoint upload failed ({r.status_code}): {err}")

    body = r.json() or {}
    return {
        "id":          body.get("id", ""),
        "name":        body.get("name", name),
        "web_url":     body.get("webUrl", ""),
        "size_bytes":  int(body.get("size", len(data))),
        "modified_at": body.get("lastModifiedDateTime", ""),
    }
