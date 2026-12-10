"""Report reviews (2026-12-10): Framtiden AB reviews the renovation reports Poseidon sends.

Poseidon's planner (its own app and backend) posts a saved report here with the press
of "Send to Framtiden for review"; Framtiden AB's "Reviews" page lists them, shows the
report, and records a status and comments. Poseidon reads the status back by review id.

  POST  /api/reviews               a report arrives (from Poseidon's backend)
  GET   /api/reviews               the inbox (newest first, without the report body)
  GET   /api/reviews/{id}          one review incl. the report (HTML + content)
  PATCH /api/reviews/{id}          status / reviewer / comment
  GET   /api/reviews/{id}/status   what the sender may see: status, reviewer, comments

Stored in data/framtiden_reviews.sqlite3 (git-ignored like the other databases).
FIRST VERSION: no sign-in on these routes yet - on a server they must sit behind the
accounts check (backend/accounts.py) or a shared key between the two backends.
"""
from __future__ import annotations

import datetime as _dt
import json
import sqlite3
import uuid
from pathlib import Path
from typing import Any, Literal, Optional

from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

DB = Path(__file__).resolve().parent.parent / "data" / "framtiden_reviews.sqlite3"
STATUSES = ("received", "in_review", "approved", "changes_requested")

_SCHEMA = """
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,            -- e.g. "Poseidon"
  source_report_id TEXT,           -- the report's id in the sender's app
  title TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  sender_note TEXT,
  summary TEXT,                    -- JSON: buildings, measures, totals (for the list)
  html TEXT,                       -- the report as the sender rendered it
  content TEXT,                    -- the report's data (JSON)
  status TEXT NOT NULL DEFAULT 'received',
  reviewer TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS review_comments (
  review_id TEXT NOT NULL,
  at TEXT NOT NULL,
  author TEXT,
  text TEXT NOT NULL
);
"""


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat(timespec="seconds")


def _connect() -> sqlite3.Connection:
    DB.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    con.executescript(_SCHEMA)
    return con


class IncomingReport(BaseModel):
    source: str = Field("Poseidon", max_length=80)
    source_report_id: Optional[str] = Field(None, max_length=80)
    title: str = Field(min_length=1, max_length=200)
    note: Optional[str] = Field(None, max_length=4000)
    summary: dict[str, Any] = {}
    html: str = Field("", max_length=8_000_000)
    content: dict[str, Any] = {}


class ReviewPatch(BaseModel):
    status: Optional[Literal["received", "in_review", "approved", "changes_requested"]] = None
    reviewer: Optional[str] = Field(None, max_length=120)
    comment: Optional[str] = Field(None, max_length=8000)
    author: Optional[str] = Field(None, max_length=120)


def _comments(con: sqlite3.Connection, rid: str) -> list[dict]:
    return [dict(r) for r in con.execute(
        "SELECT at, author, text FROM review_comments WHERE review_id = ? ORDER BY at", (rid,))]


def _row(con: sqlite3.Connection, rid: str, full: bool) -> dict:
    r = con.execute("SELECT * FROM reviews WHERE id = ?", (rid,)).fetchone()
    if not r:
        raise HTTPException(404, "No such review")
    out = {k: r[k] for k in ("id", "source", "source_report_id", "title", "sent_at", "sender_note",
                             "status", "reviewer", "updated_at")}
    out["summary"] = json.loads(r["summary"] or "{}")
    out["comments"] = _comments(con, rid)
    if full:
        out["html"] = r["html"] or ""
        out["content"] = json.loads(r["content"] or "{}")
    return out


def _create(body: IncomingReport) -> dict:
    rid = uuid.uuid4().hex[:12]
    with _connect() as con:
        con.execute("INSERT INTO reviews (id, source, source_report_id, title, sent_at, sender_note, summary, html, content,"
                    " status, updated_at) VALUES (?,?,?,?,?,?,?,?,?,'received',?)",
                    (rid, body.source, body.source_report_id, body.title.strip(), _now(), body.note,
                     json.dumps(body.summary), body.html, json.dumps(body.content), _now()))
        return _row(con, rid, False)


def _list() -> list[dict]:
    with _connect() as con:
        ids = [r["id"] for r in con.execute("SELECT id FROM reviews ORDER BY sent_at DESC")]
        return [_row(con, i, False) for i in ids]


def _get(rid: str) -> dict:
    with _connect() as con:
        return _row(con, rid, True)


def _patch(rid: str, body: ReviewPatch) -> dict:
    with _connect() as con:
        _row(con, rid, False)  # 404 if missing
        if body.status:
            con.execute("UPDATE reviews SET status = ?, updated_at = ? WHERE id = ?", (body.status, _now(), rid))
        if body.reviewer is not None:
            con.execute("UPDATE reviews SET reviewer = ?, updated_at = ? WHERE id = ?", (body.reviewer.strip() or None, _now(), rid))
        if body.comment and body.comment.strip():
            con.execute("INSERT INTO review_comments VALUES (?,?,?,?)", (rid, _now(), body.author, body.comment.strip()))
            con.execute("UPDATE reviews SET updated_at = ? WHERE id = ?", (_now(), rid))
        return _row(con, rid, False)


router = APIRouter(prefix="/api/reviews")


@router.post("")
async def receive_report(body: IncomingReport):
    return await run_in_threadpool(_create, body)


@router.get("")
async def list_reviews():
    return await run_in_threadpool(_list)


@router.get("/{rid}")
async def get_review(rid: str):
    return await run_in_threadpool(_get, rid)


@router.patch("/{rid}")
async def update_review(rid: str, body: ReviewPatch):
    return await run_in_threadpool(_patch, rid, body)


@router.get("/{rid}/status")
async def review_status(rid: str):
    r = await run_in_threadpool(_get, rid)
    return {k: r[k] for k in ("id", "status", "reviewer", "updated_at", "comments")}
