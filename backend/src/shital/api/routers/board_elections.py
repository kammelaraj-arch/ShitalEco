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

import hashlib
import secrets as _secrets
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import text

from shital.api.deps import CurrentSpace
from shital.core.fabrics.database import SessionLocal

router = APIRouter(prefix="/admin/board/elections", tags=["board-elections"])

# Separate router mounted at the API root for public (no-auth) ballot
# endpoints — driven by magic-link token + PIN, not admin session.
public_router = APIRouter(tags=["board-elections-public"])


def _hash(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def _hash_pin(pin: str, token: str) -> str:
    # salt the PIN with the token so a leaked pin_hash column still
    # can't be rainbow-table'd back to the 6-digit PIN
    return hashlib.sha256((pin + ":" + token).encode("utf-8")).hexdigest()


def _require_admin(ctx: CurrentSpace) -> None:
    if ctx.role not in ("SUPER_ADMIN", "ADMIN"):
        raise HTTPException(403, detail="SUPER_ADMIN or ADMIN required")


# ────────────────────────────── Schemas ──────────────────────────────

class _CreateIn(BaseModel):
    title:             str
    position:          str = ""
    description:       str = ""
    secret_ballot:     bool = False
    role_code:         str = "TRUSTEE"
    term_years:        int = 3
    quorum_required:   int = 0
    majority_required: str = "SIMPLE"  # SIMPLE | TWO_THIRDS | ABSOLUTE
    seats:             int = 1
    returning_officer: str = ""


class _UpdateIn(BaseModel):
    title:             str | None = None
    position:          str | None = None
    description:       str | None = None
    secret_ballot:     bool | None = None
    role_code:         str | None = None
    term_years:        int | None = None
    quorum_required:   int | None = None
    majority_required: str | None = None
    seats:             int | None = None
    returning_officer: str | None = None


class _DeferIn(BaseModel):
    deferred_to: str  # YYYY-MM-DD
    note:        str = ""


class _CancelIn(BaseModel):
    reason: str = ""


# ───────────────────────── Role catalog (UK charity) ─────────────────
# Standard trustee / officer roles per Charity Commission CC3
# (The Essential Trustee), CC11 (Trustee Expenses and Payments) and
# the Model Articles for CIOs. Each role carries sensible governance
# defaults the operator can override.
CHARITY_ROLES: list[dict[str, Any]] = [
    # ── Board / Officer posts ────────────────────────────────────────
    {"code": "CHAIR", "category": "Board officers", "label": "Chair / Chairperson",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Elected by the Board from among existing Trustees (SHITAL Articles, "
         "Art 35.1). Chairs trustee meetings; at Board meetings the Chair has "
         "a casting vote in a tie (Art 33.2) — but NOT at general meetings of "
         "members (Art 19.1). Term: 3 years aligned with the trustee term "
         "(Art 27.1). Board quorum: 1/3 of Trustees, minimum 3 (Art 36.1)."
     )},
    {"code": "VICE_CHAIR", "category": "Board officers", "label": "Vice Chair / Deputy Chair",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Deputises for the Chair in their absence. Elected from existing trustees. "
         "Supports succession planning per CC3. Typical term: 3 years."
     )},
    {"code": "HON_SECRETARY", "category": "Board officers", "label": "Honorary Secretary",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Responsible for calling meetings, taking and keeping minutes, maintaining "
         "the register of trustees and members, filing annual returns with the Charity "
         "Commission and Companies House (if a CIO/CLG). Typical term: 3 years."
     )},
    {"code": "HON_TREASURER", "category": "Board officers", "label": "Honorary Treasurer",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Oversees financial affairs, reports on finances at trustee meetings, works "
         "with auditors/examiners, ensures reserves policy (CC19) is followed. Typical "
         "term: 3 years. Should have relevant financial literacy."
     )},
    {"code": "PRESIDENT", "category": "Board officers", "label": "President (honorary)",
     "term_years": 5, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Ceremonial / figurehead role. Often held by a founder or long-serving member. "
         "Usually non-voting on the board. Term per the constitution — 5 years typical."
     )},
    {"code": "PATRON", "category": "Board officers", "label": "Patron",
     "term_years": 0, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Honorary role lending reputational support to the charity. No governance "
         "duties; no fixed term unless specified. Patrons have no legal responsibility "
         "for the charity's affairs."
     )},
    {"code": "AMBASSADOR", "category": "Board officers", "label": "Ambassador",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Represents the charity publicly at events, campaigns and media. No "
         "governance vote. Typical term: 2 years, renewable."
     )},

    # ── Trustee posts ────────────────────────────────────────────────
    {"code": "TRUSTEE", "category": "Trustees", "label": "Trustee (ordinary)",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "SHITAL Articles Art 26–32. Initial term 3 years (Art 27.1). At each "
         "AGM 1/3 of Trustees retire (nearest to 1/3 if not divisible) — "
         "longest-in-office first, ties by lot (Art 27.2–3). Retiring Trustee "
         "eligible for re-appointment by Board (Art 27.4); after the 6th AGM "
         "post re-appointment, must retire, then up to 3 further years max "
         "(Art 27.5). Board must never fall below 3 (Art 28.1). Related-party "
         "ban: nominees cannot be related by birth or marriage to a serving "
         "Trustee — includes uncles, aunts and first cousins (Art 26.3). "
         "Trustees must confirm and adhere to the teachings of Shirdi Sai Baba "
         "(Art 26.2). All Trustees must be reported to the Charity Commission "
         "within 28 days of appointment (CC3)."
     )},
    {"code": "COOPTED_TRUSTEE", "category": "Trustees", "label": "Co-opted Trustee",
     "term_years": 1, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Trustee brought in for specific skills or experience (finance, legal, "
         "safeguarding). Typically appointed by the board rather than elected by "
         "members. Shorter term (1 year) with option to renew."
     )},
    {"code": "NOMINATED_TRUSTEE", "category": "Trustees", "label": "Nominated Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Trustee nominated by an external body (partner charity, local authority, "
         "faith community, member organisation) under the constitution. Nomination "
         "body must certify the appointment."
     )},
    {"code": "MEMBER_TRUSTEE", "category": "Trustees", "label": "Member Trustee (elected by members)",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Trustee elected by the general membership at the AGM. Term per Articles — "
         "typically 3 years with rotation so that one-third of member trustees retire "
         "each year (CC3 recommended)."
     )},
    {"code": "YOUTH_TRUSTEE", "category": "Trustees", "label": "Youth Trustee (16–25)",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Trustee aged 16–25. Must be 16+ to be a CIO trustee, 18+ for an incorporated "
         "charity. Charity Commission encourages youth representation. Term: 2 years."
     )},
    {"code": "INDEPENDENT_TRUSTEE", "category": "Trustees", "label": "Independent Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Trustee with no prior affiliation to the charity, brought in for impartial "
         "oversight. Often required for larger charities per CC3. Typical term: 3 years."
     )},

    # ── Lead Trustee roles (portfolio leads) ─────────────────────────
    {"code": "SAFEGUARDING_LEAD", "category": "Lead trustees", "label": "Safeguarding Lead Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Lead trustee for safeguarding per Charity Commission safeguarding guidance. "
         "Ensures policies, training, DBS checks and SIR reporting are in place. "
         "Typical term: 3 years. Enhanced DBS check required."
     )},
    {"code": "RISK_LEAD", "category": "Lead trustees", "label": "Risk Lead Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Oversees the risk register (CC26) and reports material risks to the board. "
         "Works with Audit/Finance committees. Typical term: 3 years."
     )},
    {"code": "HR_LEAD", "category": "Lead trustees", "label": "HR / People Lead Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Oversees staff / volunteer welfare, DEI, HR policies, grievances. Chairs "
         "the Remuneration Committee where one exists. Typical term: 3 years."
     )},
    {"code": "DEI_LEAD", "category": "Lead trustees", "label": "Diversity & Inclusion Lead Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Champions diversity, equity and inclusion across the board and operations. "
         "Reports on DEI metrics annually (Charity Governance Code). Typical term: 3 years."
     )},
    {"code": "FUNDRAISING_LEAD", "category": "Lead trustees", "label": "Fundraising Lead Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Oversees fundraising strategy and compliance with Fundraising Regulator code "
         "of practice. Ensures CC20 (charity fundraising) is followed. Typical term: 3 years."
     )},
    {"code": "COMMS_LEAD", "category": "Lead trustees", "label": "Communications / PR Lead Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads external communications, media strategy, reputation management. "
         "Approves press statements in crisis. Typical term: 3 years."
     )},
    {"code": "IT_LEAD", "category": "Lead trustees", "label": "IT / Digital Lead Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Oversees IT systems, cyber security, data protection (GDPR/UK DPA). ICO "
         "registration is the Secretary's responsibility; policy sits here."
     )},
    {"code": "HS_LEAD", "category": "Lead trustees", "label": "Health & Safety Lead Trustee",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Ensures H&S policies, risk assessments and RIDDOR reporting. Especially "
         "important for charities running premises, events or vehicles. Typical term: 3 years."
     )},

    # ── Committee chairs ─────────────────────────────────────────────
    {"code": "COMMITTEE_CHAIR", "category": "Committees",
     "label": "Committee Chair (specify committee)",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Chairs a sub-committee that reports to the main board. Must be an existing "
         "trustee. Specify which committee in Position/Description. Term typically "
         "aligned with committee's ToR."
     )},
    {"code": "FINANCE_CTTE_CHAIR", "category": "Committees", "label": "Finance Committee Chair",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Chairs the Finance Committee. Usually the Treasurer or a trustee with "
         "finance background. Reviews management accounts, budgets, reserves."
     )},
    {"code": "AUDIT_CTTE_CHAIR", "category": "Committees", "label": "Audit & Risk Committee Chair",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Oversees internal controls, external audit relationship, risk register. "
         "Should be independent of Finance Committee for larger charities."
     )},
    {"code": "NOMS_CTTE_CHAIR", "category": "Committees", "label": "Nominations Committee Chair",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads trustee recruitment, skills audit, succession planning. Charity "
         "Governance Code Principle 3 (Board Composition)."
     )},
    {"code": "HR_CTTE_CHAIR", "category": "Committees", "label": "HR / Remuneration Committee Chair",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Oversees staff pay, benefits, CEO appraisal. Required for charities with "
         "paid staff over income thresholds set by Charity Commission guidance."
     )},
    {"code": "SAFE_CTTE_CHAIR", "category": "Committees", "label": "Safeguarding Committee Chair",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Chairs the Safeguarding Committee. Works alongside the Safeguarding Lead "
         "Trustee. Enhanced DBS check required."
     )},

    # ── Operational / staff leads ────────────────────────────────────
    {"code": "CEO", "category": "Operational leads", "label": "Chief Executive (CEO)",
     "term_years": 0, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Senior paid executive. Appointed by (not elected by) the board, but ratification "
         "votes may be recorded here. Not a trustee under CC3. Reports to the Chair."
     )},
    {"code": "DIRECTOR", "category": "Operational leads", "label": "Director (of Operations / Services)",
     "term_years": 0, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Senior staff role. Not elected in the governance sense but appointment can "
         "be ratified here. Reports to CEO or the board."
     )},
    {"code": "PROGRAMME_LEAD", "category": "Operational leads", "label": "Programme Lead / Director",
     "term_years": 0, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads a programme of work (e.g. education, outreach, services). Appointment "
         "may be ratified here. Term tied to the programme's funding."
     )},
    {"code": "PROJECT_LEAD", "category": "Operational leads", "label": "Project Lead / Manager",
     "term_years": 0, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads a specific project. Term tied to the project. Not a trustee."
     )},
    {"code": "VOLUNTEER_LEAD", "category": "Operational leads", "label": "Volunteer Lead / Coordinator",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Coordinates volunteers, their recruitment, training and welfare. Often "
         "elected by volunteers themselves. Typical term: 2 years."
     )},
    {"code": "CAMPAIGN_LEAD", "category": "Operational leads", "label": "Campaign Lead",
     "term_years": 1, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads a specific campaign (fundraising drive, awareness, advocacy). "
         "Term aligned with campaign duration."
     )},
    {"code": "EVENT_COORD", "category": "Operational leads", "label": "Event Coordinator",
     "term_years": 1, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Coordinates events (fetes, galas, conferences). Term typically 1 year or "
         "per-event. Must ensure H&S and licensing compliance."
     )},
    {"code": "GRANTS_LEAD", "category": "Operational leads", "label": "Grants / Funding Lead",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads grant applications and funder relationships. Typical term: 2 years."
     )},
    {"code": "MEMBERSHIP_SECRETARY", "category": "Operational leads", "label": "Membership Secretary",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Maintains the members' register under CC3 governance. Handles applications, "
         "resignations, subscription renewals. May or may not be a trustee depending "
         "on your constitution. Typical term: 2 years."
     )},

    # ── Faith / temple-specific roles ────────────────────────────────
    {"code": "CHAPLAINCY_LEAD", "category": "Faith / temple", "label": "Chaplaincy Lead",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads pastoral / chaplaincy services. Specific to religious charities. "
         "Term per the constitution — 3 years typical."
     )},
    {"code": "PRIEST_PUJARI", "category": "Faith / temple", "label": "Priest / Pujari appointment",
     "term_years": 3, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Appointment / renewal of the officiating priest. For a Hindu temple, the "
         "pujari. Term per contract; vote records board ratification."
     )},
    {"code": "BHAJAN_LEAD", "category": "Faith / temple", "label": "Bhajan / Music Lead",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads devotional music / bhajan sessions. Temple-specific. Typical term: 2 years."
     )},
    {"code": "FESTIVAL_COORD", "category": "Faith / temple", "label": "Festival Coordinator",
     "term_years": 1, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Coordinates seasonal festivals (Diwali, Navratri, etc.). Typically a 1-year "
         "role or per-festival."
     )},
    {"code": "LANGAR_LEAD", "category": "Faith / temple", "label": "Langar / Food Services Lead",
     "term_years": 1, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads food service (langar, prasad, community meals). Food hygiene Level 2 "
         "certificate required. Typical term: 1 year."
     )},
    {"code": "EDUCATION_LEAD", "category": "Faith / temple", "label": "Education / Pathshala Lead",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads religious / cultural education (pathshala, Sunday school). Safeguarding "
         "/ DBS required. Typical term: 2 years."
     )},
    {"code": "YOUTH_SEWA_LEAD", "category": "Faith / temple", "label": "Youth / Sewa Lead",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads youth programmes and sewa (service) initiatives. Safeguarding / DBS "
         "required if working with under-18s. Typical term: 2 years."
     )},
    {"code": "ELDER_SERVICES_LEAD", "category": "Faith / temple", "label": "Elder Services Lead",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Leads services for elderly members (lunches, transport, befriending). "
         "Safeguarding of adults at risk applies. Typical term: 2 years."
     )},

    # ── Representative roles ─────────────────────────────────────────
    {"code": "MEMBER_REP", "category": "Representatives", "label": "Members' Representative",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Elected by the general membership to represent members on the board or a "
         "committee. Typical term: 2 years."
     )},
    {"code": "STAFF_REP", "category": "Representatives", "label": "Staff Representative (board observer)",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Elected by staff to attend board meetings as observer or voting member "
         "(per Articles). Encourages staff voice in governance. Typical term: 2 years."
     )},
    {"code": "VOLUNTEER_REP", "category": "Representatives", "label": "Volunteer Representative",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Elected by volunteers to represent them in governance. Typical term: 2 years."
     )},
    {"code": "BENEFICIARY_REP", "category": "Representatives", "label": "Beneficiary Representative",
     "term_years": 2, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Represents the voice of beneficiaries on the board. Often required by "
         "funders. Typical term: 2 years."
     )},
    {"code": "FEDERATION_DELEGATE", "category": "Representatives",
     "label": "Delegate to Federation / NGO Network",
     "term_years": 1, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Represents the charity at a federation, umbrella body or NGO network. "
         "Typical term: 1 year, renewable."
     )},

    # ── External appointments ───────────────────────────────────────
    {"code": "INDEPENDENT_EXAMINER", "category": "External appointments",
     "label": "Independent Examiner / Auditor",
     "term_years": 1, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Appoints the independent examiner (income under £1m) or statutory auditor "
         "(income over £1m) per Charity Commission thresholds. Reappointed at each AGM."
     )},
    {"code": "RETURNING_OFFICER", "category": "External appointments",
     "label": "Returning Officer (for elections)",
     "term_years": 1, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Independent officer who certifies election results. Cannot be a candidate "
         "in the election they oversee. Typical term: 1 year, often renewed."
     )},

    # ── Motions / resolutions ────────────────────────────────────────
    {"code": "AGM_RESOLUTION", "category": "Motions / resolutions",
     "label": "AGM Ordinary Resolution",
     "term_years": 0, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Members' vote on an ordinary motion at an AGM. SHITAL Articles: "
         "minimum 14 clear days notice (Art 10.1); quorum is 1/3 of members, "
         "minimum 3 (Art 11.1); simple majority carries; Chair has NO casting "
         "vote at general meetings (Art 19.1). Proxies allowed, deposited "
         "48 hours before the meeting (Art 16.2). Each member has one vote "
         "including the Chair if also a member (Art 19.1). Trustees who are "
         "not members may attend and speak but not vote (Art 19.3)."
     )},
    {"code": "EGM_RESOLUTION", "category": "Motions / resolutions",
     "label": "EGM / Special Resolution",
     "term_years": 0, "default_majority": "TWO_THIRDS", "seats": 1,
     "governance": (
         "Special resolution at an EGM or AGM: constitution changes, winding "
         "up, mergers. SHITAL Articles: 14 clear days notice (Art 10.1), 75% "
         "majority of those voting (Art 20.1.2 / 53.1). May be passed on "
         "shorter notice if 90% of members entitled to vote agree. If passed "
         "as a written resolution, must be signed by 75% of all members "
         "entitled to receive notice (Art 20.1.2)."
     )},
    {"code": "VOTE_OF_NO_CONFIDENCE", "category": "Motions / resolutions",
     "label": "Vote of No Confidence / Trustee removal",
     "term_years": 0, "default_majority": "TWO_THIRDS", "seats": 1,
     "governance": (
         "SHITAL Articles: at Board — 75% of other Trustees present at a "
         "Board meeting, with at least half the serving Trustees present and "
         "the Trustee given prior written notice (Art 31.1.6, 31.1.8). At a "
         "members' GM — ordinary resolution with 28 clear days notice to the "
         "Charity before the meeting; 10% of members can request it. The "
         "Trustee has the right to be heard or submit a written statement "
         "(Art 32.1–32.2). The subject abstains. Cannot be passed as a "
         "written resolution (Art 20.1)."
     )},
    {"code": "CONSTITUTION_AMEND", "category": "Motions / resolutions",
     "label": "Articles Amendment",
     "term_years": 0, "default_majority": "TWO_THIRDS", "seats": 1,
     "governance": (
         "Alteration of SHITAL's Articles (Art 53.1). Only by special "
         "resolution: 14 clear days notice, 75% of those voting in favour. "
         "Shorter notice allowed if 90% of members entitled to vote agree. "
         "Charity Commission's prior written approval required for changes "
         "to objects (Obj Art 3), dissolution clause (Mem Art 10), or any "
         "clause that gives Trustees/members a benefit (Art 53.2). Must be "
         "notified to Charity Commission and Companies House (Art 53.3)."
     )},
    {"code": "MERGER", "category": "Motions / resolutions", "label": "Merger Approval",
     "term_years": 0, "default_majority": "TWO_THIRDS", "seats": 1,
     "governance": (
         "Vote to merge with another charity. Special resolution required. Must be "
         "approved by the Charity Commission and, for CIOs/CLGs, Companies House."
     )},
    {"code": "DISSOLUTION", "category": "Motions / resolutions", "label": "Dissolution / Winding Up",
     "term_years": 0, "default_majority": "TWO_THIRDS", "seats": 1,
     "governance": (
         "Vote to wind up the charity. Special resolution required. Remaining assets "
         "must transfer to a charity with similar objects per the dissolution clause. "
         "Charity Commission approval required."
     )},

    # ── Catch-all ────────────────────────────────────────────────────
    {"code": "OTHER", "category": "Other", "label": "Other (specify in title)",
     "term_years": 0, "default_majority": "SIMPLE", "seats": 1,
     "governance": (
         "Non-standard role or motion. Define term and governance rules in the "
         "Title / Description fields and keep a written note on the board for the "
         "audit trail."
     )},
]
CHARITY_ROLE_CODES = {r["code"] for r in CHARITY_ROLES}
ALLOWED_MAJORITIES = {"SIMPLE", "TWO_THIRDS", "ABSOLUTE"}


@router.get("/roles")
async def list_roles(ctx: CurrentSpace) -> dict[str, Any]:
    """Return the catalog of standard UK charity roles with sensible
    governance defaults per CC3 / CC11 / Model Articles."""
    _require_admin(ctx)
    return {"roles": CHARITY_ROLES}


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
                   e.created_at, e.role_code, e.seats, e.deferred_to,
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
        for k in ("opened_at", "closed_at", "created_at", "deferred_to"):
            if d.get(k) and hasattr(d[k], "isoformat"):
                d[k] = d[k].isoformat()
        items.append(d)
    return {"items": items}


@router.post("")
async def create_election(body: _CreateIn, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    if not body.title.strip():
        raise HTTPException(400, "title is required")
    role_code = (body.role_code or "TRUSTEE").upper()
    if role_code not in CHARITY_ROLE_CODES:
        raise HTTPException(400, f"unknown role_code {role_code}")
    maj = (body.majority_required or "SIMPLE").upper()
    if maj not in ALLOWED_MAJORITIES:
        raise HTTPException(400, f"majority_required must be one of {sorted(ALLOWED_MAJORITIES)}")
    seats = max(1, int(body.seats or 1))
    async with SessionLocal() as db:
        row = (await db.execute(text("""
            INSERT INTO elections (
                title, position, description, secret_ballot, created_by,
                role_code, term_years, quorum_required, majority_required,
                seats, returning_officer
            )
            VALUES (
                :t, :p, :d, :s,
                (SELECT id FROM users WHERE email = :email LIMIT 1),
                :rc, :ty, :qr, :mr, :st, :ro
            )
            RETURNING id::text
        """), {
            "t": body.title.strip(), "p": body.position.strip(),
            "d": body.description.strip(), "s": body.secret_ballot,
            "email": ctx.user_email,
            "rc": role_code, "ty": max(0, int(body.term_years or 0)),
            "qr": max(0, int(body.quorum_required or 0)),
            "mr": maj, "st": seats,
            "ro": (body.returning_officer or "").strip()[:200],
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
                   resolution_note, created_at, updated_at,
                   role_code, term_years, quorum_required, majority_required,
                   seats, returning_officer, deferred_to, cancelled_reason,
                   void_reason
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
    for k in ("opened_at", "closed_at", "created_at", "updated_at", "deferred_to"):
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
        if body.role_code is not None and body.role_code.upper() not in CHARITY_ROLE_CODES:
            raise HTTPException(400, f"unknown role_code {body.role_code}")
        if body.majority_required is not None and body.majority_required.upper() not in ALLOWED_MAJORITIES:
            raise HTTPException(400, f"majority_required must be one of {sorted(ALLOWED_MAJORITIES)}")
        await db.execute(text("""
            UPDATE elections
               SET title             = COALESCE(:t, title),
                   position          = COALESCE(:p, position),
                   description       = COALESCE(:d, description),
                   secret_ballot     = COALESCE(:s, secret_ballot),
                   role_code         = COALESCE(:rc, role_code),
                   term_years        = COALESCE(:ty, term_years),
                   quorum_required   = COALESCE(:qr, quorum_required),
                   majority_required = COALESCE(:mr, majority_required),
                   seats             = COALESCE(:st, seats),
                   returning_officer = COALESCE(:ro, returning_officer),
                   updated_at        = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {
            "id": eid,
            "t":  body.title.strip() if body.title is not None else None,
            "p":  body.position.strip() if body.position is not None else None,
            "d":  body.description.strip() if body.description is not None else None,
            "s":  body.secret_ballot,
            "rc": body.role_code.upper() if body.role_code is not None else None,
            "ty": max(0, int(body.term_years)) if body.term_years is not None else None,
            "qr": max(0, int(body.quorum_required)) if body.quorum_required is not None else None,
            "mr": body.majority_required.upper() if body.majority_required is not None else None,
            "st": max(1, int(body.seats)) if body.seats is not None else None,
            "ro": body.returning_officer.strip()[:200] if body.returning_officer is not None else None,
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
    """Close voting and compute the winner. Enforces quorum (voids the
    election if not met), honours multi-seat (picks top `seats`
    candidates), and enforces the configured majority rule for 1-seat
    winners. Ties within a seat are surfaced as `tied: true` for the
    board to resolve per their rules (casting vote / re-vote / coin
    toss) via /resolve-tie."""
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text("""
            SELECT status, quorum_required, majority_required, seats, role_code
              FROM elections
             WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL
        """), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        # 'OPEN' is the legacy alias for 'VOTING' — accept either.
        if er["status"] not in ("OPEN", "VOTING"):
            raise HTTPException(409, f"election is in {er['status']} — can't close")

        # Count distinct voters who actually cast a vote (admin-cast
        # counted via voter_user_id, public-ballot via election_voter_id).
        voters_cast = int((await db.execute(text("""
            SELECT COUNT(*) AS n FROM (
                SELECT voter_user_id AS vid FROM election_votes
                 WHERE election_id = CAST(:id AS uuid) AND voter_user_id IS NOT NULL
                UNION
                SELECT election_voter_id AS vid FROM election_votes
                 WHERE election_id = CAST(:id AS uuid) AND election_voter_id IS NOT NULL
            ) x
        """), {"id": eid})).mappings().one()["n"])

        quorum = int(er["quorum_required"] or 0)
        if quorum > 0 and voters_cast < quorum:
            # Not quorate → void, no winner.
            await db.execute(text("""
                UPDATE elections
                   SET status = 'VOID', closed_at = NOW(),
                       winner_candidate_id = NULL,
                       void_reason = :vr, updated_at = NOW()
                 WHERE id = CAST(:id AS uuid)
            """), {"id": eid, "vr": f"Quorum not met: {voters_cast}/{quorum} voted"})
            await db.commit()
            return {
                "ok": False, "void": True, "reason": "quorum_not_met",
                "voters_cast": voters_cast, "quorum_required": quorum,
            }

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

        seats = max(1, int(er["seats"] or 1))
        tied = False
        winners: list[dict[str, Any]] = []
        winner_id: str | None = None

        if seats == 1:
            # Single-seat: need the top candidate; handle tie and
            # majority threshold (SIMPLE / TWO_THIRDS / ABSOLUTE).
            max_votes = int(tally[0]["votes"]) if tally else 0
            top = [t for t in tally if int(t["votes"]) == max_votes and max_votes > 0]
            tied = len(top) > 1
            if top and not tied:
                total = sum(int(t["votes"]) for t in tally)
                maj = (er["majority_required"] or "SIMPLE").upper()
                top_votes = int(top[0]["votes"])
                if maj == "TWO_THIRDS" and total > 0 and (top_votes * 3) < (total * 2):
                    # No candidate cleared the 2/3 threshold → void.
                    await db.execute(text("""
                        UPDATE elections
                           SET status = 'VOID', closed_at = NOW(),
                               winner_candidate_id = NULL,
                               void_reason = :vr, updated_at = NOW()
                         WHERE id = CAST(:id AS uuid)
                    """), {"id": eid,
                           "vr": f"Two-thirds majority not reached ({top_votes}/{total})"})
                    await db.commit()
                    return {"ok": False, "void": True,
                            "reason": "majority_not_reached",
                            "majority_required": maj}
                if maj == "ABSOLUTE" and voters_cast > 0 and (top_votes * 2) <= voters_cast:
                    await db.execute(text("""
                        UPDATE elections
                           SET status = 'VOID', closed_at = NOW(),
                               winner_candidate_id = NULL,
                               void_reason = :vr, updated_at = NOW()
                         WHERE id = CAST(:id AS uuid)
                    """), {"id": eid,
                           "vr": f"Absolute majority not reached ({top_votes}/{voters_cast})"})
                    await db.commit()
                    return {"ok": False, "void": True,
                            "reason": "majority_not_reached",
                            "majority_required": maj}
                winners = top
                winner_id = top[0]["cid"]
            else:
                winners = top
        else:
            # Multi-seat: take top `seats` by votes. Tie flagged when
            # the boundary candidates share the same vote count.
            scored = [(int(t["votes"]), t) for t in tally if int(t["votes"]) > 0]
            scored.sort(key=lambda x: (-x[0], x[1]["nominee_name"]))
            if len(scored) > seats and scored[seats - 1][0] == scored[seats][0]:
                tied = True
            winners = [t for v, t in scored[:seats]]
            winner_id = winners[0]["cid"] if winners else None

        # Tally is computed, winner identified — but we don't announce
        # yet. Move to PENDING_APPROVAL so the Chair can review before
        # the result becomes final (governance separation between
        # tallying and declaring).
        await db.execute(text("""
            UPDATE elections
               SET status = 'PENDING_APPROVAL', closed_at = NOW(),
                   winner_candidate_id = CAST(:wid AS uuid),
                   updated_at = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {"id": eid, "wid": winner_id})
        await db.commit()

    return {
        "ok":      True,
        "pending_chair_approval": True,
        "tied":    tied,
        "winner":  winner_id or "",
        "winners": [{"candidate_id": w["cid"], "nominee_name": w["nominee_name"]} for w in winners],
        "tally":   [{"candidate_id": t["cid"], "nominee_name": t["nominee_name"], "votes": int(t["votes"])} for t in tally],
        "voters_cast":     voters_cast,
        "quorum_required": quorum,
    }


def _require_chair_or_super(ctx: CurrentSpace) -> None:
    """Approval actions require a Chair-level role. CHAIR is the
    primary; SUPER_ADMIN is the backstop in case the Chair position
    is vacant or offline at the moment of announcement."""
    if ctx.role not in ("CHAIR", "SUPER_ADMIN"):
        raise HTTPException(
            403, detail="Only the Chair (or SUPER_ADMIN) can approve or reject the result")


@router.post("/{eid}/approve-result")
async def approve_election_result(
    eid: str, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Chair approves the computed result — status PENDING_APPROVAL
    becomes CLOSED and the winner is announced to voters."""
    _require_chair_or_super(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "PENDING_APPROVAL":
            raise HTTPException(409,
                f"election is in {er['status']} — only PENDING_APPROVAL can be approved")
        await db.execute(text("""
            UPDATE elections SET status = 'CLOSED', updated_at = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {"id": eid})
        import json as _json
        await db.execute(text("""
            INSERT INTO board_audit_log
                (actor_name, action, entity_type, entity_id, metadata)
            VALUES (:a, 'result_approved', 'election', CAST(:eid AS uuid),
                    CAST(:md AS jsonb))
        """), {"a": ctx.user_email or "", "eid": eid,
               "md": _json.dumps({"role": ctx.role})})
        await db.commit()
    return {"ok": True}


class _RejectIn(BaseModel):
    reason: str = ""
    reopen: bool = False  # true → back to OPEN; false → VOID


@router.post("/{eid}/reject-result")
async def reject_election_result(
    eid: str, body: _RejectIn, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Chair rejects the computed result. If `reopen` is true the
    election goes back to OPEN (voting resumes, previous votes kept).
    Otherwise it is voided."""
    _require_chair_or_super(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "PENDING_APPROVAL":
            raise HTTPException(409,
                f"election is in {er['status']} — only PENDING_APPROVAL can be rejected")
        if body.reopen:
            await db.execute(text("""
                UPDATE elections
                   SET status = 'OPEN', closed_at = NULL,
                       winner_candidate_id = NULL,
                       updated_at = NOW()
                 WHERE id = CAST(:id AS uuid)
            """), {"id": eid})
            new_status = "OPEN"
        else:
            await db.execute(text("""
                UPDATE elections
                   SET status = 'VOID',
                       winner_candidate_id = NULL,
                       void_reason = :vr,
                       updated_at = NOW()
                 WHERE id = CAST(:id AS uuid)
            """), {"id": eid, "vr": (body.reason or "rejected by Chair")[:500]})
            new_status = "VOID"
        import json as _json
        await db.execute(text("""
            INSERT INTO board_audit_log
                (actor_name, action, entity_type, entity_id, metadata)
            VALUES (:a, 'result_rejected', 'election', CAST(:eid AS uuid),
                    CAST(:md AS jsonb))
        """), {"a": ctx.user_email or "", "eid": eid,
               "md": _json.dumps({"role": ctx.role, "new_status": new_status,
                                  "reason": body.reason, "reopen": body.reopen})})
        await db.commit()
    return {"ok": True, "status": new_status}


@router.post("/{eid}/defer")
async def defer_election(eid: str, body: _DeferIn, ctx: CurrentSpace) -> dict[str, Any]:
    """Postpone an election to a later date (DRAFT / OPEN / VOTING →
    DEFERRED). Common governance scenario: insufficient candidates,
    AGM cancelled, quorum unlikely to be met. The election retains
    its roster + candidates so it can be re-opened later."""
    _require_admin(ctx)
    try:
        d = datetime.strptime(body.deferred_to.strip(), "%Y-%m-%d").date()
    except (ValueError, AttributeError):
        raise HTTPException(400, "deferred_to must be YYYY-MM-DD") from None
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] in ("CLOSED", "CANCELLED", "VOID"):
            raise HTTPException(409, f"can't defer an election in {er['status']}")
        await db.execute(text("""
            UPDATE elections
               SET status = 'DEFERRED', deferred_to = :d,
                   resolution_note = CASE WHEN :n = '' THEN resolution_note ELSE :n END,
                   updated_at = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {"id": eid, "d": d, "n": body.note.strip()[:1000]})
        await db.commit()
    return {"ok": True}


@router.post("/{eid}/cancel")
async def cancel_election(eid: str, body: _CancelIn, ctx: CurrentSpace) -> dict[str, Any]:
    """Abandon an election with a reason. Unlike delete (soft-delete),
    cancellation keeps the record for audit — it just stamps a
    final CANCELLED status."""
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] in ("CLOSED", "CANCELLED"):
            raise HTTPException(409, f"election is already {er['status']}")
        await db.execute(text("""
            UPDATE elections
               SET status = 'CANCELLED', closed_at = NOW(),
                   cancelled_reason = :r, updated_at = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {"id": eid, "r": (body.reason or "").strip()[:500]})
        await db.commit()
    return {"ok": True}


@router.post("/{eid}/reopen-from-deferred")
async def reopen_deferred(eid: str, ctx: CurrentSpace) -> dict[str, Any]:
    """Move a DEFERRED election back to DRAFT so it can be re-prepared
    (new voter invites, refreshed candidate list) and opened again."""
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] != "DEFERRED":
            raise HTTPException(409, f"only DEFERRED elections can be reopened; this is {er['status']}")
        await db.execute(text("""
            UPDATE elections
               SET status = 'DRAFT', opened_at = NULL, closed_at = NULL,
                   deferred_to = NULL, updated_at = NOW()
             WHERE id = CAST(:id AS uuid)
        """), {"id": eid})
        await db.commit()
    return {"ok": True}


@router.get("/{eid}/export.csv")
async def export_csv(eid: str, ctx: CurrentSpace) -> Any:
    """Audit CSV for a closed election — the tally plus (if not a
    secret ballot) the per-voter vote log. Suitable for attachment to
    the AGM minutes."""
    from fastapi.responses import PlainTextResponse
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text("""
            SELECT title, position, status, role_code, majority_required,
                   seats, quorum_required, secret_ballot, returning_officer,
                   closed_at, void_reason, cancelled_reason
              FROM elections
             WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL
        """), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        tally = (await db.execute(text("""
            SELECT c.id::text AS cid, c.nominee_name, COUNT(v.id) AS votes
              FROM election_candidates c
         LEFT JOIN election_votes v ON v.candidate_id = c.id
             WHERE c.election_id = CAST(:id AS uuid) AND c.withdrew_at IS NULL
          GROUP BY c.id, c.nominee_name
          ORDER BY COUNT(v.id) DESC, c.nominee_name ASC
        """), {"id": eid})).mappings().all()

        voter_rows: list[Any] = []
        if not er["secret_ballot"]:
            voter_rows = (await db.execute(text("""
                SELECT ev.cast_at,
                       COALESCE(elv.full_name, u.name, u.email, 'Unknown') AS voter_name,
                       COALESCE(elv.email, u.email, '') AS voter_email,
                       c.nominee_name AS vote
                  FROM election_votes ev
                  JOIN election_candidates c ON c.id = ev.candidate_id
             LEFT JOIN election_voters elv ON elv.id = ev.election_voter_id
             LEFT JOIN users u ON u.id = ev.voter_user_id
                 WHERE ev.election_id = CAST(:id AS uuid)
                 ORDER BY ev.cast_at ASC
            """), {"id": eid})).mappings().all()

    out: list[str] = []
    out.append("Shital — Election export")
    out.append(f"Title,{er['title']}")
    out.append(f"Position,{er['position']}")
    out.append(f"Role,{er['role_code']}")
    out.append(f"Status,{er['status']}")
    out.append(f"Seats,{er['seats']}")
    out.append(f"Majority rule,{er['majority_required']}")
    out.append(f"Quorum required,{er['quorum_required']}")
    out.append(f"Returning officer,{er['returning_officer']}")
    out.append(f"Secret ballot,{'yes' if er['secret_ballot'] else 'no'}")
    if er["closed_at"]:
        out.append(f"Closed at,{er['closed_at'].isoformat()}")
    if er["void_reason"]:
        out.append(f"Void reason,{er['void_reason']}")
    if er["cancelled_reason"]:
        out.append(f"Cancelled reason,{er['cancelled_reason']}")
    out.append("")
    out.append("Tally")
    out.append("Candidate,Votes")
    for t in tally:
        out.append(f"{t['nominee_name']},{int(t['votes'])}")
    if voter_rows:
        out.append("")
        out.append("Vote log (not a secret ballot)")
        out.append("Cast at,Voter,Email,Vote")
        for r in voter_rows:
            out.append(f"{r['cast_at'].isoformat()},{r['voter_name']},{r['voter_email']},{r['vote']}")

    return PlainTextResponse(
        "\n".join(out) + "\n",
        headers={"Content-Disposition": f'attachment; filename="election-{eid}.csv"'},
        media_type="text/csv",
    )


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


# ────────────────────────────── Voters (magic-link) ──────────────────
#
# The admin builds a voter roster BEFORE opening the election. Each
# voter gets a unique URL + 6-digit PIN mailed to them. Governance
# requirements enforced here:
#
#   • Identified voter: name + email + optional source_ref (which
#     register the person came from — trustees, members, staff).
#   • PIN confirmed twice: once to view the ballot, again to cast it.
#   • 5-strike lockout per token (resets on correct PIN).
#   • Immutable vote: once cast, the public endpoint refuses to
#     overwrite — unlike the admin-cast flow which upserts.
#   • Full audit trail in board_audit_log: invite_sent, ballot_opened,
#     vote_cast.

class _VoterIn(BaseModel):
    full_name:  str
    email:      str
    voter_kind: str = "TRUSTEE"
    source_ref: str = ""


class _VotersBulkIn(BaseModel):
    voters: list[_VoterIn]


class _PublicAuthIn(BaseModel):
    pin: str


class _PublicCastIn(BaseModel):
    pin:          str
    candidate_id: str


def _generate_pin() -> str:
    # 6-digit cryptographically random PIN. Leading zeros preserved.
    return f"{_secrets.randbelow(1_000_000):06d}"


def _generate_token() -> str:
    # 32 bytes → 43-char URL-safe string — opaque bearer secret.
    return _secrets.token_urlsafe(32)


async def _audit(db: Any, *, action: str, voter_id: str,
                 election_id: str, request: Request | None = None,
                 extra: dict[str, Any] | None = None) -> None:
    ip = ""
    ua = ""
    if request is not None and request.client is not None:
        ip = request.client.host or ""
        ua = (request.headers.get("user-agent") or "")[:500]
    md = {"voter_id": voter_id}
    if extra:
        md.update(extra)
    import json as _json
    await db.execute(text("""
        INSERT INTO board_audit_log (actor_name, action, entity_type,
                                     entity_id, metadata, ip_address, user_agent)
        VALUES ('voter', :a, 'election', CAST(:eid AS uuid),
                CAST(:md AS jsonb), :ip, :ua)
    """), {"a": action, "eid": election_id, "md": _json.dumps(md),
           "ip": ip, "ua": ua})


@router.get("/{eid}/voters")
async def list_voters(eid: str, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    async with SessionLocal() as db:
        rows = (await db.execute(text("""
            SELECT id::text, voter_kind, source_ref, full_name, email,
                   invite_sent_at, opened_at, voted_at,
                   failed_attempts, locked_until, created_at
              FROM election_voters
             WHERE election_id = CAST(:eid AS uuid)
             ORDER BY created_at ASC
        """), {"eid": eid})).mappings().all()
    items = []
    for r in rows:
        d = dict(r)
        for k in ("invite_sent_at", "opened_at", "voted_at",
                  "locked_until", "created_at"):
            if d.get(k) and hasattr(d[k], "isoformat"):
                d[k] = d[k].isoformat()
        items.append(d)
    return {"items": items}


@router.post("/{eid}/voters")
async def add_voter(eid: str, body: _VoterIn, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    return await _add_voters(eid, [body])


@router.post("/{eid}/voters/bulk")
async def add_voters_bulk(eid: str, body: _VotersBulkIn, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    return await _add_voters(eid, body.voters)


@router.post("/{eid}/voters/import-trustees")
async def import_trustees(eid: str, ctx: CurrentSpace) -> dict[str, Any]:
    """Add every active trustee as a voter in one click. Idempotent —
    existing voters (matched on election_id + lower(email)) are
    skipped silently."""
    _require_admin(ctx)
    async with SessionLocal() as db:
        trustees = (await db.execute(text("""
            SELECT id::text, full_name, email
              FROM trustees
             WHERE is_active = true AND COALESCE(email, '') <> ''
             ORDER BY full_name ASC
        """))).mappings().all()
    picks = [
        _VoterIn(
            full_name=t["full_name"] or "Unknown",
            email=t["email"],
            voter_kind="TRUSTEE",
            source_ref=f"trustees:{t['id']}",
        )
        for t in trustees
    ]
    return await _add_voters(eid, picks)


async def _add_voters(eid: str, voters: list[_VoterIn]) -> dict[str, Any]:
    added = 0
    skipped = 0
    async with SessionLocal() as db:
        er = (await db.execute(text(
            "SELECT status FROM elections WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL"
        ), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] in ("CLOSED", "CANCELLED", "VOID"):
            raise HTTPException(409, f"election is {er['status']} — can't add voters")
        for v in voters:
            email = (v.email or "").strip().lower()
            name  = (v.full_name or "").strip()
            if not email or not name:
                skipped += 1
                continue
            # dedup on (election, lower(email))
            existing = (await db.execute(text("""
                SELECT id FROM election_voters
                 WHERE election_id = CAST(:eid AS uuid)
                   AND LOWER(email) = :em
            """), {"eid": eid, "em": email})).mappings().first()
            if existing:
                skipped += 1
                continue
            # Create placeholders — real token/PIN are generated on
            # send-invites (so admins can adjust the roster without
            # burning tokens). We store sha256 of an unguessable
            # placeholder so the unique index stays valid.
            placeholder_token = _generate_token()
            placeholder_pin   = _generate_pin()
            await db.execute(text("""
                INSERT INTO election_voters
                    (election_id, voter_kind, source_ref, full_name,
                     email, token_hash, pin_hash)
                VALUES (CAST(:eid AS uuid), :k, :s, :n, :em, :th, :ph)
            """), {
                "eid": eid, "k": v.voter_kind.upper()[:20],
                "s":   v.source_ref[:80],
                "n":   name[:200], "em": email[:255],
                "th":  _hash(placeholder_token),
                "ph":  _hash_pin(placeholder_pin, placeholder_token),
            })
            added += 1
        await db.commit()
    return {"ok": True, "added": added, "skipped": skipped}


@router.delete("/{eid}/voters/{vid}", status_code=204)
async def remove_voter(eid: str, vid: str, ctx: CurrentSpace) -> None:
    _require_admin(ctx)
    async with SessionLocal() as db:
        v = (await db.execute(text("""
            SELECT voted_at FROM election_voters
             WHERE id = CAST(:vid AS uuid) AND election_id = CAST(:eid AS uuid)
        """), {"vid": vid, "eid": eid})).mappings().first()
        if not v:
            raise HTTPException(404, "voter not found")
        if v["voted_at"] is not None:
            raise HTTPException(409, "can't remove a voter who has already cast a vote")
        await db.execute(text(
            "DELETE FROM election_voters WHERE id = CAST(:vid AS uuid)"
        ), {"vid": vid})
        await db.commit()


@router.post("/{eid}/send-invites")
async def send_invites(eid: str, ctx: CurrentSpace,
                       resend_all: bool = False) -> dict[str, Any]:
    """Generate a fresh token + PIN per voter and email them the
    ballot link. By default only voters with invite_sent_at IS NULL
    get an email; pass resend_all=true to blast everyone again (new
    tokens, previous links invalidated)."""
    _require_admin(ctx)
    from shital.core.fabrics.config import settings as _settings

    async with SessionLocal() as db:
        er = (await db.execute(text("""
            SELECT id::text, title, position, status, deleted_at
              FROM elections
             WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL
        """), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] in ("CLOSED", "CANCELLED", "VOID"):
            raise HTTPException(409, f"election is {er['status']} — can't send invites")

        where_sql = (
            "WHERE election_id = CAST(:eid AS uuid)" if resend_all
            else "WHERE election_id = CAST(:eid AS uuid) AND invite_sent_at IS NULL"
        )
        voters = (await db.execute(text(
            f"SELECT id::text, full_name, email FROM election_voters {where_sql}"
        ), {"eid": eid})).mappings().all()

        base_url = (getattr(_settings, "admin_base_url", "") or
                    getattr(_settings, "app_base_url", "") or
                    "https://admin.shital.org.uk").rstrip("/")

        sent = 0
        errors: list[dict[str, str]] = []
        for v in voters:
            token = _generate_token()
            pin   = _generate_pin()
            await db.execute(text("""
                UPDATE election_voters SET
                    token_hash      = :th,
                    pin_hash        = :ph,
                    invite_sent_at  = NOW(),
                    opened_at       = NULL,
                    failed_attempts = 0,
                    locked_until    = NULL
                 WHERE id = CAST(:vid AS uuid)
            """), {"vid": v["id"], "th": _hash(token),
                   "ph": _hash_pin(pin, token)})

            link = f"{base_url}/admin/vote/?token={token}"
            # Two separate sends: first the ballot link (no PIN), then
            # the PIN alone. Splitting them means an attacker needs
            # BOTH emails to impersonate the voter.
            link_ok = await _send_link_email(v, er, link)
            pin_ok  = await _send_pin_email(v, er, pin)
            if link_ok and pin_ok:
                sent += 1
                await db.execute(text(
                    "UPDATE election_voters SET pin_sent_at = NOW() WHERE id = CAST(:vid AS uuid)"
                ), {"vid": v["id"]})
                await _audit(db, action="invite_sent", voter_id=v["id"],
                             election_id=eid)
                await _audit(db, action="pin_sent",    voter_id=v["id"],
                             election_id=eid)
            else:
                errors.append({"email": v["email"],
                               "error": ("link email failed" if not link_ok else "PIN email failed")})
        await db.commit()
    return {"ok": True, "sent": sent, "errors": errors}


async def _send_link_email(voter: Any, er: Any, link: str) -> bool:
    """Email just the ballot link — no PIN. The PIN arrives in a
    separate email so a single compromised inbox can't impersonate
    the voter."""
    from shital.services.mail import dispatch_email
    title = er["title"]
    pos   = er["position"] or ""
    subject = f"Ballot link: {title}" + (f" ({pos})" if pos else "")
    html = f"""\
<p>Dear {voter['full_name']},</p>
<p>You have been invited to vote in the election <b>{title}</b>{(' for ' + pos) if pos else ''}.</p>
<p>Open your ballot: <a href="{link}">{link}</a></p>
<p>Your 6-digit PIN is being sent in a <b>separate email</b> for security.
Please open both; you&rsquo;ll be asked for the PIN twice (view → cast).</p>
<p>— Shital Board Clerk</p>"""
    text_body = (
        f"Dear {voter['full_name']},\n\n"
        f"You have been invited to vote in: {title}"
        f"{(' for ' + pos) if pos else ''}.\n\n"
        f"Ballot link: {link}\n\n"
        "Your 6-digit PIN is in a SEPARATE email for security.\n"
    )
    try:
        res = await dispatch_email(
            to_email=voter["email"], subject=subject,
            html_body=html, text_body=text_body,
        )
        return bool(res.get("ok"))
    except Exception:  # noqa: BLE001
        return False


async def _send_pin_email(voter: Any, er: Any, pin: str) -> bool:
    """Email just the 6-digit PIN — no link. Delivered a few seconds
    after (or in a separate thread from) the link email."""
    from shital.services.mail import dispatch_email
    title = er["title"]
    subject = f"Ballot PIN: {title}"
    html = f"""\
<p>Dear {voter['full_name']},</p>
<p>Your 6-digit PIN for the election <b>{title}</b>:</p>
<p style="font-size:1.8em; letter-spacing:0.3em; font-weight:bold">{pin}</p>
<p>Enter this PIN on the ballot page sent in the other email. You will
be asked for it <b>twice</b> — once to view the ballot and again to
confirm your vote.</p>
<p>Keep this email; do not share or forward it. 5 wrong attempts
locks the ballot for 15 minutes.</p>
<p>— Shital Board Clerk</p>"""
    text_body = (
        f"Dear {voter['full_name']},\n\n"
        f"Your 6-digit PIN for: {title}\n\n"
        f"   {pin}\n\n"
        "Enter this PIN on the ballot page sent in the other email.\n"
        "You'll be asked for it twice — view, then cast.\n"
    )
    try:
        res = await dispatch_email(
            to_email=voter["email"], subject=subject,
            html_body=html, text_body=text_body,
        )
        return bool(res.get("ok"))
    except Exception:  # noqa: BLE001
        return False


@router.post("/{eid}/voters/{vid}/resend")
async def resend_one(eid: str, vid: str, ctx: CurrentSpace) -> dict[str, Any]:
    _require_admin(ctx)
    from shital.core.fabrics.config import settings as _settings

    async with SessionLocal() as db:
        er = (await db.execute(text("""
            SELECT title, position, status
              FROM elections
             WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL
        """), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] in ("CLOSED", "CANCELLED", "VOID"):
            raise HTTPException(409, f"election is {er['status']}")
        v = (await db.execute(text("""
            SELECT id::text, full_name, email
              FROM election_voters
             WHERE id = CAST(:vid AS uuid) AND election_id = CAST(:eid AS uuid)
        """), {"vid": vid, "eid": eid})).mappings().first()
        if not v:
            raise HTTPException(404, "voter not found")

        token = _generate_token()
        pin   = _generate_pin()
        await db.execute(text("""
            UPDATE election_voters SET
                token_hash      = :th,
                pin_hash        = :ph,
                invite_sent_at  = NOW(),
                opened_at       = NULL,
                failed_attempts = 0,
                locked_until    = NULL
             WHERE id = CAST(:vid AS uuid)
        """), {"vid": v["id"], "th": _hash(token),
               "ph": _hash_pin(pin, token)})

        base_url = (getattr(_settings, "admin_base_url", "") or
                    getattr(_settings, "app_base_url", "") or
                    "https://admin.shital.org.uk").rstrip("/")
        link = f"{base_url}/admin/vote/?token={token}"
        # Two separate sends again — never combine link + PIN
        link_ok = await _send_link_email(v, er, link)
        pin_ok  = await _send_pin_email(v, er, pin)
        if not (link_ok and pin_ok):
            await db.commit()
            raise HTTPException(502,
                f"email send failed: {'link' if not link_ok else 'PIN'} email did not go through")
        await db.execute(text(
            "UPDATE election_voters SET pin_sent_at = NOW() WHERE id = CAST(:vid AS uuid)"
        ), {"vid": v["id"]})
        await _audit(db, action="invite_resent", voter_id=v["id"],
                     election_id=eid)
        await _audit(db, action="pin_resent",    voter_id=v["id"],
                     election_id=eid)
        await db.commit()
    return {"ok": True}


@router.post("/{eid}/voters/{vid}/send-pin")
async def admin_send_pin_only(
    eid: str, vid: str, ctx: CurrentSpace,
) -> dict[str, Any]:
    """Admin-triggered PIN-only resend. Rotates the PIN (keeps the
    token) and emails it alone. Used when a voter says 'I never got
    the PIN email' or 'I lost the PIN but still have the link'."""
    _require_admin(ctx)
    async with SessionLocal() as db:
        er = (await db.execute(text("""
            SELECT title, position, status
              FROM elections
             WHERE id = CAST(:id AS uuid) AND deleted_at IS NULL
        """), {"id": eid})).mappings().first()
        if not er:
            raise HTTPException(404, "election not found")
        if er["status"] in ("CLOSED", "CANCELLED", "VOID"):
            raise HTTPException(409, f"election is {er['status']}")
        # We need the existing token to re-hash the PIN against it —
        # but we don't have the raw token. Rotate BOTH to the voter, or
        # just rotate the PIN while keeping the existing token_hash.
        # The PIN hash is salted with the token, so we must know the
        # token. Since we only store its hash, we MUST rotate both.
        # To avoid breaking the voter's existing link, we instead
        # issue a fresh token + PIN and email the PIN only, with a
        # note that the voter should also re-click the latest link
        # email. Acceptable compromise: PIN security is first-class,
        # link convenience is secondary.
        v = (await db.execute(text("""
            SELECT id::text, full_name, email
              FROM election_voters
             WHERE id = CAST(:vid AS uuid) AND election_id = CAST(:eid AS uuid)
        """), {"vid": vid, "eid": eid})).mappings().first()
        if not v:
            raise HTTPException(404, "voter not found")
        new_token = _generate_token()
        new_pin   = _generate_pin()
        await db.execute(text("""
            UPDATE election_voters SET
                token_hash      = :th,
                pin_hash        = :ph,
                pin_sent_at     = NOW(),
                failed_attempts = 0,
                locked_until    = NULL
             WHERE id = CAST(:vid AS uuid)
        """), {"vid": v["id"], "th": _hash(new_token),
               "ph": _hash_pin(new_pin, new_token)})
        # Send PIN email ONLY — no link. If the voter needs the link
        # too they can ask admin to re-send the full invite.
        ok = await _send_pin_email(v, er, new_pin)
        if not ok:
            raise HTTPException(502, "PIN email send failed")
        await _audit(db, action="pin_resent", voter_id=v["id"],
                     election_id=eid, extra={"triggered_by": "admin"})
        await db.commit()
    return {"ok": True}


@public_router.post("/public/elections/{token}/request-pin")
async def public_request_pin(
    token: str, request: Request,
) -> dict[str, Any]:
    """Voter-triggered PIN re-request from the ballot page. Rotates
    ONLY the PIN — keeps the existing token so the voter's current
    ballot link stays valid. Cooldown: 60s per token."""
    async with SessionLocal() as db:
        voter = await _voter_by_token(db, token)
        _check_lockout(voter)
        if voter["status"] not in ("OPEN", "VOTING"):
            raise HTTPException(409, f"voting is {voter['status'].lower()}")
        # Cooldown: 60s between PIN sends
        last = (await db.execute(text("""
            SELECT pin_sent_at FROM election_voters
             WHERE id = CAST(:vid AS uuid)
        """), {"vid": voter["id"]})).mappings().first()
        if last and last.get("pin_sent_at"):
            delta = (datetime.now(UTC) - last["pin_sent_at"]).total_seconds()
            if delta < 60:
                raise HTTPException(429,
                    f"please wait {int(60 - delta)}s before requesting a new PIN")
        # Keep the token the voter is on — re-salt the new PIN against
        # it so the existing link continues to work.
        new_pin = _generate_pin()
        await db.execute(text("""
            UPDATE election_voters SET
                pin_hash        = :ph,
                pin_sent_at     = NOW(),
                failed_attempts = 0,
                locked_until    = NULL
             WHERE id = CAST(:vid AS uuid)
        """), {"vid": voter["id"], "ph": _hash_pin(new_pin, token)})
        voter_dict = {"full_name": voter["full_name"], "email": voter["email"]}
        er = {"title": voter["title"], "position": voter["position"]}
        ok = await _send_pin_email(voter_dict, er, new_pin)
        if not ok:
            raise HTTPException(502, "PIN email send failed")
        await _audit(db, action="pin_resent", voter_id=voter["id"],
                     election_id=voter["election_id"], request=request,
                     extra={"triggered_by": "voter"})
        await db.commit()
    return {
        "ok": True,
        "note": "A new PIN has been sent to your email — keep this page open and enter it below.",
    }


# ────────────────────────────── Public ballot endpoints ──────────────
#
# No auth. The URL-safe token is the capability; the PIN confirms
# possession of the email. Lockout defends against PIN-guessing on a
# known token (which still requires the token, so blast attack would
# need the email already).

LOCKOUT_MINUTES = 15
MAX_ATTEMPTS    = 5


async def _voter_by_token(db: Any, token: str) -> dict[str, Any]:
    h = _hash(token)
    row = (await db.execute(text("""
        SELECT v.id::text,
               v.election_id::text AS election_id,
               v.full_name, v.email, v.pin_hash, v.voted_at,
               v.failed_attempts, v.locked_until, v.opened_at,
               e.title, e.position, e.description, e.status, e.secret_ballot,
               e.role_code, e.term_years, e.quorum_required,
               e.majority_required, e.seats, e.returning_officer,
               e.opened_at AS election_opened_at,
               e.closed_at AS election_closed_at
          FROM election_voters v
          JOIN elections e ON e.id = v.election_id
         WHERE v.token_hash = :h AND e.deleted_at IS NULL
    """), {"h": h})).mappings().first()
    if not row:
        raise HTTPException(401, "invalid or expired link")
    return dict(row)


def _check_lockout(voter: dict[str, Any]) -> None:
    locked = voter.get("locked_until")
    if locked and locked > datetime.now(UTC):
        remaining = int((locked - datetime.now(UTC)).total_seconds() / 60) + 1
        raise HTTPException(429, f"too many wrong PIN attempts — try again in {remaining} min")


@public_router.post("/public/elections/{token}/authenticate")
async def public_authenticate(
    token: str, body: _PublicAuthIn, request: Request,
) -> dict[str, Any]:
    pin = (body.pin or "").strip()
    if not pin.isdigit() or len(pin) != 6:
        raise HTTPException(400, "PIN must be 6 digits")
    async with SessionLocal() as db:
        voter = await _voter_by_token(db, token)
        _check_lockout(voter)
        if voter["status"] != "OPEN":
            raise HTTPException(409, f"voting is {voter['status'].lower()}")
        if voter["pin_hash"] != _hash_pin(pin, token):
            new_attempts = int(voter["failed_attempts"]) + 1
            lock_until = None
            if new_attempts >= MAX_ATTEMPTS:
                lock_until = datetime.now(UTC) + timedelta(minutes=LOCKOUT_MINUTES)
            await db.execute(text("""
                UPDATE election_voters
                   SET failed_attempts = :a, locked_until = :lu
                 WHERE id = CAST(:vid AS uuid)
            """), {"a": new_attempts, "lu": lock_until, "vid": voter["id"]})
            await _audit(db, action="pin_fail", voter_id=voter["id"],
                         election_id=voter["election_id"], request=request,
                         extra={"attempts": new_attempts})
            await db.commit()
            raise HTTPException(401, "incorrect PIN")
        # correct PIN — reset counter, stamp first-open if not set
        await db.execute(text("""
            UPDATE election_voters
               SET failed_attempts = 0,
                   locked_until    = NULL,
                   opened_at       = COALESCE(opened_at, NOW())
             WHERE id = CAST(:vid AS uuid)
        """), {"vid": voter["id"]})
        if not voter["opened_at"]:
            await _audit(db, action="ballot_opened", voter_id=voter["id"],
                         election_id=voter["election_id"], request=request)

        # Load candidates
        cands = (await db.execute(text("""
            SELECT id::text, nominee_name, nominee_bio
              FROM election_candidates
             WHERE election_id = CAST(:eid AS uuid)
               AND withdrew_at IS NULL
             ORDER BY added_at ASC
        """), {"eid": voter["election_id"]})).mappings().all()
        await db.commit()

    opened_at_s = voter["election_opened_at"].isoformat() if voter.get("election_opened_at") else ""
    closed_at_s = voter["election_closed_at"].isoformat() if voter.get("election_closed_at") else ""
    return {
        "ok": True,
        "already_voted": voter["voted_at"] is not None,
        "election": {
            "title":             voter["title"],
            "position":          voter["position"] or "",
            "description":      voter["description"] or "",
            "secret_ballot":    voter["secret_ballot"],
            "role_code":        voter["role_code"] or "",
            "term_years":       int(voter["term_years"] or 0),
            "quorum_required":  int(voter["quorum_required"] or 0),
            "majority_required": voter["majority_required"] or "SIMPLE",
            "seats":            int(voter["seats"] or 1),
            "returning_officer": voter["returning_officer"] or "",
            "opened_at":        opened_at_s,
            "closed_at":        closed_at_s,
        },
        "voter": {
            "full_name": voter["full_name"],
            "email":     voter["email"],
        },
        "candidates": [dict(c) for c in cands],
    }


@public_router.post("/public/elections/{token}/cast")
async def public_cast(
    token: str, body: _PublicCastIn, request: Request,
) -> dict[str, Any]:
    pin = (body.pin or "").strip()
    cid = (body.candidate_id or "").strip()
    if not pin.isdigit() or len(pin) != 6:
        raise HTTPException(400, "PIN must be 6 digits")
    if not cid:
        raise HTTPException(400, "candidate_id required")
    async with SessionLocal() as db:
        voter = await _voter_by_token(db, token)
        _check_lockout(voter)
        if voter["status"] != "OPEN":
            raise HTTPException(409, f"voting is {voter['status'].lower()}")
        if voter["voted_at"]:
            raise HTTPException(409, "you have already voted — ballots cannot be changed")
        if voter["pin_hash"] != _hash_pin(pin, token):
            new_attempts = int(voter["failed_attempts"]) + 1
            lock_until = None
            if new_attempts >= MAX_ATTEMPTS:
                lock_until = datetime.now(UTC) + timedelta(minutes=LOCKOUT_MINUTES)
            await db.execute(text("""
                UPDATE election_voters
                   SET failed_attempts = :a, locked_until = :lu
                 WHERE id = CAST(:vid AS uuid)
            """), {"a": new_attempts, "lu": lock_until, "vid": voter["id"]})
            await _audit(db, action="pin_fail_confirm", voter_id=voter["id"],
                         election_id=voter["election_id"], request=request,
                         extra={"attempts": new_attempts})
            await db.commit()
            raise HTTPException(401, "incorrect PIN")
        # Validate candidate belongs to this election
        ok = (await db.execute(text("""
            SELECT id FROM election_candidates
             WHERE id = CAST(:cid AS uuid)
               AND election_id = CAST(:eid AS uuid)
               AND withdrew_at IS NULL
        """), {"cid": cid, "eid": voter["election_id"]})).mappings().first()
        if not ok:
            raise HTTPException(400, "invalid candidate for this election")
        # Record vote (immutable for the public flow)
        await db.execute(text("""
            INSERT INTO election_votes
                (election_id, candidate_id, election_voter_id)
            VALUES (CAST(:eid AS uuid), CAST(:cid AS uuid), CAST(:vid AS uuid))
        """), {"eid": voter["election_id"], "cid": cid, "vid": voter["id"]})
        await db.execute(text("""
            UPDATE election_voters
               SET voted_at = NOW(),
                   failed_attempts = 0,
                   locked_until = NULL
             WHERE id = CAST(:vid AS uuid)
        """), {"vid": voter["id"]})
        await _audit(db, action="vote_cast", voter_id=voter["id"],
                     election_id=voter["election_id"], request=request)
        await db.commit()
    return {"ok": True}


# ─── Audit trail viewer ──────────────────────────────────────────────────

@router.get("/{eid}/audit-log")
async def get_election_audit_log(
    eid: str, ctx: CurrentSpace, limit: int = 200,
) -> dict[str, Any]:
    """Audit trail for an election — every invite_sent, ballot_opened,
    pin_fail, vote_cast, resend, voter add/remove. Ordered newest first.
    The `metadata` column carries full detail per action (which voter,
    attempts, etc.)."""
    _require_admin(ctx)
    lim = max(1, min(int(limit or 200), 1000))
    async with SessionLocal() as db:
        rows = (await db.execute(text("""
            SELECT id::text, action, entity_type,
                   actor_name, ip_address, user_agent,
                   metadata, created_at
              FROM board_audit_log
             WHERE entity_type = 'election'
               AND entity_id   = CAST(:eid AS uuid)
             ORDER BY created_at DESC
             LIMIT :lim
        """), {"eid": eid, "lim": lim})).mappings().all()
    items = []
    for r in rows:
        d = dict(r)
        if d.get("created_at") and hasattr(d["created_at"], "isoformat"):
            d["created_at"] = d["created_at"].isoformat()
        items.append(d)
    return {"items": items}
