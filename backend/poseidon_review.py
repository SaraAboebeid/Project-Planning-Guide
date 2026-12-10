"""Send a saved Poseidon report to Framtiden AB for review (2026-12-10).

Framtiden runs its own app and backend; its review inbox is backend/reviews.py in the
Framtiden worktree (POST /api/reviews). This backend forwards the report there, server
to server, and remembers which review belongs to which report so the Reports window can
show the review's status and comments.

  POST /api/poseidon/review/send            {report_id, html, note}  → sends, stores the review id
  GET  /api/poseidon/review/status/{rid}    the review's status, read from Framtiden

Where Framtiden is: FRAMTIDEN_API_URL in .env (default http://127.0.0.1:8013, the local
Framtiden backend). FIRST VERSION: no shared key between the two backends yet.
"""
from __future__ import annotations

import json
from typing import Optional

from fastapi import APIRouter, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from backend.poseidon_stock import _connect, _env_key, _now, _report_get

_SCHEMA = """
CREATE TABLE IF NOT EXISTS report_reviews (
  report_id TEXT NOT NULL,
  review_id TEXT NOT NULL,
  sent_at TEXT NOT NULL,
  note TEXT,
  target TEXT
);
"""


def _framtiden() -> str:
    return (_env_key("FRAMTIDEN_API_URL") or "http://127.0.0.1:8013").rstrip("/")


class SendBody(BaseModel):
    report_id: str = Field(min_length=1, max_length=80)
    html: str = Field("", max_length=8_000_000)
    note: Optional[str] = Field(None, max_length=4000)


def _summary(content: dict) -> dict:
    """What the inbox list shows without opening the report."""
    measures = content.get("measures") or []
    return {"buildings": len(content.get("ranking") or []), "measures": len(measures),
            "flagged": sum(1 for r in (content.get("ranking") or []) if r.get("flagged"))}


def _sent(rid: str) -> list[dict]:
    with _connect() as con:
        con.executescript(_SCHEMA)
        return [dict(r) for r in con.execute(
            "SELECT review_id, sent_at, note, target FROM report_reviews WHERE report_id = ? ORDER BY sent_at DESC", (rid,))]


router = APIRouter(prefix="/api/poseidon/review")


@router.post("/send")
async def send_for_review(body: SendBody):
    import httpx
    rep = await run_in_threadpool(_report_get, body.report_id)   # 404 if the report is gone
    payload = {"source": "Poseidon", "source_report_id": rep["id"], "title": rep["title"], "note": body.note,
               "summary": _summary(rep["content"]), "html": body.html, "content": rep["content"]}
    target = _framtiden()
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            r = await client.post(f"{target}/api/reviews", json=payload)
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"Could not reach Framtiden at {target}: {exc}")
    if r.status_code >= 400:
        raise HTTPException(502, f"Framtiden refused the report ({r.status_code}): {r.text[:300]}")
    review = r.json()

    def store() -> None:
        with _connect() as con:
            con.executescript(_SCHEMA)
            con.execute("INSERT INTO report_reviews VALUES (?,?,?,?,?)", (rep["id"], review["id"], _now(), body.note, target))
    await run_in_threadpool(store)
    return {"review_id": review["id"], "status": review.get("status", "received")}


@router.get("/status/{rid}")
async def review_status(rid: str):
    """Every time this report was sent, newest first, with the review's current status."""
    import httpx
    sent = await run_in_threadpool(_sent, rid)
    out = []
    async with httpx.AsyncClient(timeout=8) as client:
        for s in sent:
            info: dict = {"status": "unknown"}
            try:
                r = await client.get(f"{(s['target'] or _framtiden()).rstrip('/')}/api/reviews/{s['review_id']}/status")
                if r.status_code == 200:
                    info = r.json()
            except httpx.HTTPError:
                info = {"status": "unreachable"}
            out.append({**s, **info})
    return out
