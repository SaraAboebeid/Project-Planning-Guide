"""
Email sign-in and saved projects.

Sign-in is passwordless: the user types an email from an allowed organisation,
gets a one-time link (15 min), and opening it starts a 30-day session held in
an HttpOnly cookie. Each account sees only its own saved projects.

Storage is a separate SQLite file, accounts.sqlite3 in APP_DATA_DIR (default data/;
see backend/paths.py — git-ignored: it holds
email addresses and project contents such as building owners). Tokens are
stored only as SHA-256 hashes, so a copy of the database cannot be used to
sign in.

Settings (.env):
  AUTH_ALLOWED_DOMAINS  comma-separated; subdomains are allowed too
                        (default: the partner organisations below; "none" = no
                        whole organisations, only the listed people)
  AUTH_ALLOWED_EMAILS   comma-separated individual addresses that may sign in
                        whatever their domain (2026-12-03)
  allowed_emails.txt    (in APP_DATA_DIR) the same, one address per line ("#" starts a comment);
                        read on every check, so people can be added or removed on
                        the server without a restart
  AUTH_REQUIRED         1 = the whole planner (pages, maps, data, API) needs a
                        signed-in, allowed account - for the hosted server. Off by
                        default: only saved projects need signing in.
  APP_BASE_URL          where the sign-in link points, e.g. https://planner.example.se,
                        including the subfolder when served from one
                        (https://server.example.se/renovation-planner)
                        (default: the requesting localhost origin, for development)
  SMTP_HOST / SMTP_USER / SMTP_PASSWORD / SMTP_PORT / SMTP_FROM / SMTP_TLS
                        same names as boplats_notify.py. Without SMTP_HOST the link
                        is printed to the backend log instead of emailed. User and
                        password are optional (a relay such as the host's Postfix
                        on port 25 needs none; then SMTP_FROM is required).
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import os
import re
import secrets
import smtplib
import sqlite3
import ssl
import time
from email.message import EmailMessage
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from backend.paths import app_data

DB_PATH = app_data("accounts.sqlite3")

DEFAULT_DOMAINS = "chalmers.se,framtiden.se,poseidon.goteborg.se,nacka.se,chalmersnextlabs.se,hsb.se"
LINK_TTL_S = 15 * 60
SESSION_TTL_S = 30 * 24 * 3600
COOKIE = "ppg_session"
MAX_PROJECT_BYTES = 25 * 1024 * 1024

_SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    email TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS login_tokens (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expires_at REAL NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expires_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    summary TEXT,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_email ON projects(email, updated_at);
CREATE TABLE IF NOT EXISTS shared_renovations (
    id TEXT PRIMARY KEY,
    city_id TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    address TEXT,
    component TEXT NOT NULL,
    year INTEGER NOT NULL,
    u_value REAL,
    note TEXT,
    email TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shared_renov_pos ON shared_renovations(city_id, lat, lon);
"""


def _connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(DB_PATH), timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(_SCHEMA)
    return con


def _now_iso() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ── Who may sign up ───────────────────────────────────────────────────────────

_EMAIL_RE = re.compile(r"^[^@\s]+@([A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)$")


ALLOWED_EMAILS_FILE = app_data("allowed_emails.txt")


def allowed_domains() -> list[str]:
    raw = os.getenv("AUTH_ALLOWED_DOMAINS", "").strip() or DEFAULT_DOMAINS
    if raw.lower() == "none":
        return []
    return [d.strip().lower().lstrip("@") for d in raw.split(",") if d.strip()]


def allowed_emails() -> set[str]:
    """Individual people let in whatever their organisation: AUTH_ALLOWED_EMAILS plus
    data/allowed_emails.txt (re-read each time, so editing the file takes effect at once)."""
    out = {e.strip().lower() for e in os.getenv("AUTH_ALLOWED_EMAILS", "").split(",") if e.strip()}
    try:
        for line in ALLOWED_EMAILS_FILE.read_text(encoding="utf-8").splitlines():
            e = line.split("#", 1)[0].strip().lower()
            if e:
                out.add(e)
    except FileNotFoundError:
        pass
    return out


def email_allowed(email: str) -> bool:
    m = _EMAIL_RE.match(email)
    if not m:
        return False
    if email.lower() in allowed_emails():
        return True
    domain = m.group(1).lower()
    return any(domain == d or domain.endswith("." + d) for d in allowed_domains())


def access_required() -> bool:
    """The hosted server: nothing but the sign-in page without an allowed account."""
    return os.getenv("AUTH_REQUIRED", "").strip().lower() in ("1", "true", "yes", "on")


# Not a security boundary on its own (tokens are), just keeps the form from
# being used to flood someone's inbox.
_RATE: dict[str, list[float]] = {}


def _rate_ok(key: str, limit: int, window_s: int = 900) -> bool:
    now = time.time()
    hits = [t for t in _RATE.get(key, []) if now - t < window_s]
    if len(hits) >= limit:
        _RATE[key] = hits
        return False
    _RATE[key] = hits + [now]
    return True


# ── Sending the link ──────────────────────────────────────────────────────────

_LOCAL_ORIGINS = {
    "http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5180",
    "http://127.0.0.1:5180", "http://localhost:8080", "http://127.0.0.1:8080",
}


def _base_url(request: Request) -> str:
    # Never build the link from an arbitrary Host/Origin header: a forged one
    # would mail the victim a link that hands their token to another site.
    configured = os.getenv("APP_BASE_URL", "").strip().rstrip("/")
    if configured:
        return configured
    origin = (request.headers.get("origin") or "").rstrip("/")
    return origin if origin in _LOCAL_ORIGINS else "http://localhost:5173"


def _smtp_settings() -> Optional[dict]:
    """Mail settings, or None (= print the link to the log) when sending can't work.

    Two kinds of server are supported:
      - a mail account: SMTP_USER + SMTP_PASSWORD, port 587 (STARTTLS) or 465 (SSL);
      - a relay that needs no login, e.g. the host's Postfix forwarding to
        mail.chalmers.se on port 25: leave SMTP_USER/SMTP_PASSWORD empty and set SMTP_FROM.
    SMTP_TLS = starttls | ssl | none overrides the encryption picked from the port
    (465 -> ssl, 25 -> none, anything else -> starttls).
    """
    host = (os.getenv("SMTP_HOST") or "").strip()
    user = (os.getenv("SMTP_USER") or "").strip()
    pw = os.getenv("SMTP_PASSWORD") or ""
    if not host:
        return None
    if bool(user) != bool(pw):
        print("[auth] SMTP_USER and SMTP_PASSWORD must both be set or both be empty — not sending email", flush=True)
        return None
    sender = (os.getenv("SMTP_FROM") or "").strip() or user
    if not sender:
        print("[auth] SMTP_FROM is required when SMTP_USER is empty — not sending email", flush=True)
        return None
    port = int(os.getenv("SMTP_PORT", "587") or "587")
    tls = (os.getenv("SMTP_TLS") or "").strip().lower() or {465: "ssl", 25: "none"}.get(port, "starttls")
    if tls not in ("starttls", "ssl", "none"):
        print(f"[auth] SMTP_TLS={tls!r} is not starttls, ssl or none — not sending email", flush=True)
        return None
    return {"host": host, "user": user, "pw": pw, "port": port, "tls": tls, "sender": sender}


def _send_link(email: str, link: str) -> str:
    """Email the link; returns "email", or "log" when SMTP isn't configured."""
    cfg = _smtp_settings()
    if cfg is None:
        print(f"[auth] SMTP not configured — sign-in link for {email}: {link}", flush=True)
        return "log"
    msg = EmailMessage()
    msg["Subject"] = "Sign in to the Renovation Planning Toolbox"
    msg["From"] = cfg["sender"]
    msg["To"] = email
    msg.set_content(
        "Click the link below to sign in. It works once and expires in 15 minutes.\n\n"
        f"{link}\n\n"
        "If you didn't ask to sign in, you can ignore this email.\n"
    )
    ctx = ssl.create_default_context()
    if cfg["tls"] == "ssl":
        s = smtplib.SMTP_SSL(cfg["host"], cfg["port"], timeout=30, context=ctx)
    else:
        s = smtplib.SMTP(cfg["host"], cfg["port"], timeout=30)
    with s:
        if cfg["tls"] == "starttls":
            s.starttls(context=ctx)
        if cfg["user"]:                 # no login for a relay (e.g. the host's Postfix)
            s.login(cfg["user"], cfg["pw"])
        s.send_message(msg)
    return "email"


# ── Sessions ──────────────────────────────────────────────────────────────────

def current_email(request: Request) -> Optional[str]:
    token = request.cookies.get(COOKIE)
    if not token:
        return None
    con = _connect()
    try:
        row = con.execute("SELECT email, expires_at FROM sessions WHERE token_hash = ?", (_hash(token),)).fetchone()
    finally:
        con.close()
    if not row or row["expires_at"] < time.time():
        return None
    # Taken off the list since signing in: no longer let in (checked on every request).
    if not email_allowed(row["email"]):
        return None
    return row["email"]


def _require_email(request: Request) -> str:
    email = current_email(request)
    if not email:
        raise HTTPException(401, "Sign in to use saved projects.")
    return email


def _secure(request: Request) -> bool:
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    return proto == "https"


router = APIRouter(prefix="/api")


class LinkRequest(BaseModel):
    email: str


@router.post("/auth/request-link")
async def request_link(req: LinkRequest, request: Request):
    email = req.email.strip().lower()
    if not _EMAIL_RE.match(email):
        raise HTTPException(400, "That doesn't look like an email address.")
    if not email_allowed(email):
        raise HTTPException(403, "This address does not have access to the planner. "
                                 "Ask the project team to add you.")
    ip = request.client.host if request.client else "?"
    if not (_rate_ok(f"e:{email}", 5) and _rate_ok(f"i:{ip}", 20)):
        raise HTTPException(429, "Too many sign-in links requested — wait a few minutes and try again.")

    token = secrets.token_urlsafe(32)
    con = _connect()
    try:
        con.execute("DELETE FROM login_tokens WHERE expires_at < ?", (time.time(),))
        con.execute("INSERT INTO login_tokens (token_hash, email, expires_at) VALUES (?, ?, ?)",
                    (_hash(token), email, time.time() + LINK_TTL_S))
        con.commit()
    finally:
        con.close()
    link = f"{_base_url(request)}/login/verify?token={token}"
    try:
        delivery = await run_in_threadpool(_send_link, email, link)
    except Exception as exc:  # noqa: BLE001
        print(f"[auth] sending the sign-in email failed: {exc!r}", flush=True)
        raise HTTPException(502, "The sign-in email could not be sent. Try again later.")
    return {"ok": True, "delivery": delivery}


class VerifyRequest(BaseModel):
    token: str


@router.post("/auth/verify")
async def verify(req: VerifyRequest, request: Request, response: Response):
    con = _connect()
    try:
        row = con.execute("SELECT email, expires_at, used FROM login_tokens WHERE token_hash = ?",
                          (_hash(req.token),)).fetchone()
        if not row or row["used"] or row["expires_at"] < time.time():
            raise HTTPException(400, "This sign-in link has expired or was already used. Request a new one.")
        email = row["email"]
        con.execute("UPDATE login_tokens SET used = 1 WHERE token_hash = ?", (_hash(req.token),))
        session = secrets.token_urlsafe(32)
        con.execute("INSERT INTO sessions (token_hash, email, expires_at) VALUES (?, ?, ?)",
                    (_hash(session), email, time.time() + SESSION_TTL_S))
        con.execute("INSERT INTO users (email, created_at, last_login_at) VALUES (?, ?, ?) "
                    "ON CONFLICT(email) DO UPDATE SET last_login_at = excluded.last_login_at",
                    (email, _now_iso(), _now_iso()))
        con.execute("DELETE FROM sessions WHERE expires_at < ?", (time.time(),))
        con.commit()
    finally:
        con.close()
    response.set_cookie(COOKIE, session, max_age=SESSION_TTL_S, httponly=True,
                        samesite="lax", secure=_secure(request), path="/")
    return {"email": email}


@router.get("/auth/me")
async def me(request: Request):
    # `required`: the page should send anyone not signed in to the sign-in page.
    return {"email": current_email(request), "required": access_required()}


@router.post("/auth/logout")
async def logout(request: Request, response: Response):
    token = request.cookies.get(COOKIE)
    if token:
        con = _connect()
        try:
            con.execute("DELETE FROM sessions WHERE token_hash = ?", (_hash(token),))
            con.commit()
        finally:
            con.close()
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


# ── Saved projects ────────────────────────────────────────────────────────────

class ProjectBody(BaseModel):
    name: str
    data: dict[str, Any]
    summary: Optional[dict[str, Any]] = None


def _row_meta(r: sqlite3.Row) -> dict:
    return {"id": r["id"], "name": r["name"], "summary": json.loads(r["summary"] or "{}"),
            "created_at": r["created_at"], "updated_at": r["updated_at"]}


def _encode(body: ProjectBody) -> tuple[str, str, str]:
    name = body.name.strip()[:120] or "Untitled project"
    data = json.dumps(body.data, ensure_ascii=False)
    if len(data.encode()) > MAX_PROJECT_BYTES:
        raise HTTPException(413, "This project is too large to save (over 25 MB).")
    return name, data, json.dumps(body.summary or {}, ensure_ascii=False)


@router.get("/projects")
async def list_projects(request: Request):
    email = _require_email(request)
    con = _connect()
    try:
        rows = con.execute("SELECT id, name, summary, created_at, updated_at FROM projects "
                           "WHERE email = ? ORDER BY updated_at DESC", (email,)).fetchall()
    finally:
        con.close()
    return {"projects": [_row_meta(r) for r in rows]}


@router.post("/projects")
async def create_project(body: ProjectBody, request: Request):
    email = _require_email(request)
    name, data, summary = _encode(body)
    pid, now = secrets.token_hex(8), _now_iso()
    con = _connect()
    try:
        con.execute("INSERT INTO projects (id, email, name, summary, data, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)", (pid, email, name, summary, data, now, now))
        con.commit()
    finally:
        con.close()
    return {"id": pid, "name": name, "updated_at": now}


def _owned(con: sqlite3.Connection, pid: str, email: str) -> sqlite3.Row:
    # Someone else's project answers exactly like a missing one.
    row = con.execute("SELECT * FROM projects WHERE id = ? AND email = ?", (pid, email)).fetchone()
    if not row:
        raise HTTPException(404, "Project not found.")
    return row


@router.get("/projects/{pid}")
async def get_project(pid: str, request: Request):
    email = _require_email(request)
    con = _connect()
    try:
        row = _owned(con, pid, email)
    finally:
        con.close()
    return {**_row_meta(row), "data": json.loads(row["data"])}


@router.put("/projects/{pid}")
async def update_project(pid: str, body: ProjectBody, request: Request):
    email = _require_email(request)
    name, data, summary = _encode(body)
    now = _now_iso()
    con = _connect()
    try:
        _owned(con, pid, email)
        con.execute("UPDATE projects SET name = ?, summary = ?, data = ?, updated_at = ? WHERE id = ?",
                    (name, summary, data, now, pid))
        con.commit()
    finally:
        con.close()
    return {"id": pid, "name": name, "updated_at": now}


class RenameBody(BaseModel):
    name: str


@router.patch("/projects/{pid}")
async def rename_project(pid: str, body: RenameBody, request: Request):
    email = _require_email(request)
    name = body.name.strip()[:120] or "Untitled project"
    con = _connect()
    try:
        _owned(con, pid, email)
        con.execute("UPDATE projects SET name = ? WHERE id = ?", (name, pid))
        con.commit()
    finally:
        con.close()
    return {"id": pid, "name": name}


@router.delete("/projects/{pid}")
async def delete_project(pid: str, request: Request):
    email = _require_email(request)
    con = _connect()
    try:
        _owned(con, pid, email)
        con.execute("DELETE FROM projects WHERE id = ?", (pid,))
        con.commit()
    finally:
        con.close()
    return {"ok": True}


# ── Shared renovation records (2026-12-01) ────────────────────────────────────
# Renovations a user knows about a specific building (part, year, optional
# U-value, source note), shared with every signed-in user: they show up in the
# Step 2 table of anyone whose selection includes that building, marked with who
# added them and when. Only the author can delete an entry; others can hide it
# in their own project. Buildings are matched by position (the building
# centroid the table rows carry), within ~3 m, per city.

SHARED_COMPONENTS = {"Walls", "Windows", "Roof", "Floor", "Heating system"}
_U_RANGE = {"Windows": (0.5, 6.0), "Walls": (0.05, 3.0), "Roof": (0.05, 3.0), "Floor": (0.05, 3.0)}
_POS_TOL = (3e-5, 5e-5)   # deg lat, deg lon ≈ 3 m in Sweden


def _shared_row(r: sqlite3.Row, me: Optional[str]) -> dict:
    return {"id": r["id"], "component": r["component"], "year": r["year"], "u_value": r["u_value"],
            "note": r["note"], "address": r["address"], "by": r["email"], "at": r["created_at"],
            "mine": r["email"] == me}


class SharedPoint(BaseModel):
    key: str
    lat: float
    lon: float


class SharedQuery(BaseModel):
    city_id: str
    points: list[SharedPoint]


@router.post("/shared-renovations/query")
async def query_shared_renovations(body: SharedQuery, request: Request):
    """Shared records for each building position. Not signed in → nothing (the
    table still works; shared data is for signed-in users only)."""
    email = current_email(request)
    if not email:
        return {"signed_in": False, "results": {}}
    if len(body.points) > 5000:
        raise HTTPException(413, "At most 5000 buildings per request.")
    out: dict[str, list[dict]] = {}
    con = _connect()
    try:
        for p in body.points:
            rows = con.execute(
                "SELECT * FROM shared_renovations WHERE city_id = ? AND lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? "
                "ORDER BY year", (body.city_id, p.lat - _POS_TOL[0], p.lat + _POS_TOL[0],
                                  p.lon - _POS_TOL[1], p.lon + _POS_TOL[1])).fetchall()
            if rows:
                out[p.key] = [_shared_row(r, email) for r in rows]
    finally:
        con.close()
    return {"signed_in": True, "results": out}


class SharedRenovation(BaseModel):
    city_id: str
    lat: float
    lon: float
    address: Optional[str] = None
    component: str
    year: int
    u_value: Optional[float] = None
    note: Optional[str] = None


@router.post("/shared-renovations")
async def add_shared_renovation(body: SharedRenovation, request: Request):
    email = current_email(request)
    if not email:
        raise HTTPException(401, "Sign in to share renovation data.")
    if body.component not in SHARED_COMPONENTS:
        raise HTTPException(400, f"Unknown part: {body.component}")
    if not (1800 <= body.year <= _dt.date.today().year):
        raise HTTPException(400, "The year must be between 1800 and this year.")
    u = body.u_value
    if u is not None:
        lo, hi = _U_RANGE.get(body.component, (None, None))
        if lo is None or not (lo <= u <= hi):
            raise HTTPException(400, f"U-value out of range for {body.component}.")
    rid, now = secrets.token_hex(8), _now_iso()
    con = _connect()
    try:
        con.execute("INSERT INTO shared_renovations (id, city_id, lat, lon, address, component, year, u_value, note, email, created_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (rid, body.city_id, body.lat, body.lon, (body.address or "")[:200] or None, body.component,
                     body.year, u, (body.note or "").strip()[:500] or None, email, now))
        con.commit()
        row = con.execute("SELECT * FROM shared_renovations WHERE id = ?", (rid,)).fetchone()
    finally:
        con.close()
    return _shared_row(row, email)


@router.delete("/shared-renovations/{rid}")
async def delete_shared_renovation(rid: str, request: Request):
    email = current_email(request)
    if not email:
        raise HTTPException(401, "Sign in to delete shared renovation data.")
    con = _connect()
    try:
        row = con.execute("SELECT email FROM shared_renovations WHERE id = ?", (rid,)).fetchone()
        if not row:
            raise HTTPException(404, "Not found.")
        if row["email"] != email:
            raise HTTPException(403, "Only the person who added this entry can delete it.")
        con.execute("DELETE FROM shared_renovations WHERE id = ?", (rid,))
        con.commit()
    finally:
        con.close()
    return {"ok": True}
