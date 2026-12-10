/* Framtiden AB → Reviews (2026-12-10): renovation reports Poseidon sends for review.
   The inbox on the left, the chosen report on the right (as Poseidon rendered it), with a status,
   the reviewer's name and comments - Poseidon reads the status and comments back.
   Backend: backend/reviews.py (/api/reviews). FIRST VERSION: no sign-in yet. */
import { useEffect, useState } from "react";
import { Inbox, RefreshCw, Send } from "lucide-react";
import { useT } from "@planner/i18n";

type Status = "received" | "in_review" | "approved" | "changes_requested";
interface Comment { at: string; author?: string | null; text: string }
interface Review {
  id: string; source: string; source_report_id?: string | null; title: string; sent_at: string;
  sender_note?: string | null; status: Status; reviewer?: string | null; updated_at?: string | null;
  summary: Record<string, unknown>; comments: Comment[]; html?: string;
}

const STATUS: Record<Status, { label: string; color: string }> = {
  received: { label: "New", color: "#455264" },
  in_review: { label: "Being reviewed", color: "#8a5a00" },
  approved: { label: "Approved", color: "#1a8a6e" },
  changes_requested: { label: "Changes requested", color: "#b3261e" },
};
const REVIEWER_KEY = "framtiden-reviewer-name";

const when = (iso: string) => iso.slice(0, 16).replace("T", " ");

export default function Reviews() {
  const t = useT();
  const [list, setList] = useState<Review[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [selId, setSelId] = useState<string | null>(null);
  const [sel, setSel] = useState<Review | null>(null);
  const [reviewer, setReviewer] = useState(() => localStorage.getItem(REVIEWER_KEY) ?? "");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () => fetch("/api/reviews").then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then((l: Review[]) => { setList(l); setErr(null); setSelId((s) => s ?? l[0]?.id ?? null); }, (e) => setErr(String(e.message || e)));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!selId) { setSel(null); return; }
    fetch(`/api/reviews/${selId}`).then((r) => r.json()).then(setSel, () => setSel(null));
  }, [selId]);

  async function patch(body: Record<string, unknown>) {
    if (!sel) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/reviews/${sel.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const upd: Review = await r.json();
      setSel((s) => (s ? { ...s, ...upd } : s));
      setList((l) => l?.map((x) => (x.id === upd.id ? upd : x)) ?? l);
    } catch (e) { setErr(String((e as Error).message || e)); } finally { setBusy(false); }
  }
  const saveReviewer = (v: string) => { localStorage.setItem(REVIEWER_KEY, v); };

  return (
    <div style={{ maxWidth: 1400, margin: "0 auto", padding: "18px 20px" }}>
      <h1 style={{ margin: "0 0 4px", fontSize: 24 }}>{t("Reviews")}</h1>
      <p style={{ margin: "0 0 14px", color: "var(--ft-muted, #5b6573)", maxWidth: 820 }}>
        {t("Renovation reports Poseidon has sent to Framtiden for review. Choose a report, read it, set its status and write comments - Poseidon sees the status and the comments.")}
      </p>
      {err && <div style={{ color: "#b3261e", marginBottom: 10 }}>{t("Could not load the reviews:")} {err}</div>}

      <div style={{ display: "grid", gridTemplateColumns: "320px 1fr", gap: 16, alignItems: "start" }}>
        {/* the inbox */}
        <div style={{ border: "1px solid #d5d9df", background: "#fff" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", borderBottom: "1px solid #d5d9df", fontWeight: 600 }}>
            <Inbox size={16} /> {t("Inbox")} {list ? `(${list.length})` : ""}
            <button className="ft-btn" style={{ marginLeft: "auto", padding: "3px 8px" }} onClick={load} title={t("Check for new reports")}><RefreshCw size={14} /></button>
          </div>
          {list && list.length === 0 && (
            <div style={{ padding: 12, color: "#5b6573" }}>{t("No reports yet. In Poseidon's planner, open a saved report and press 'Send to Framtiden for review'.")}</div>
          )}
          {list?.map((r) => (
            <button key={r.id} onClick={() => setSelId(r.id)}
              style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 10px", border: 0, borderBottom: "1px solid #eceef1",
                background: r.id === selId ? "#eef1f5" : "transparent", cursor: "pointer", font: "inherit" }}>
              <div style={{ fontWeight: 600 }}>{r.title}</div>
              <div style={{ fontSize: 12, color: "#5b6573" }}>{t("From {source}", { source: r.source })} · {when(r.sent_at)}</div>
              <div style={{ fontSize: 12, marginTop: 3, color: STATUS[r.status]?.color, fontWeight: 600 }}>
                {t(STATUS[r.status]?.label ?? r.status)}{r.comments.length ? ` · ${r.comments.length === 1 ? t("1 comment") : t("{n} comments", { n: r.comments.length })}` : ""}
              </div>
            </button>
          ))}
        </div>

        {/* the chosen report */}
        {sel ? (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 300px", gap: 16, alignItems: "start" }}>
            <iframe title={sel.title} srcDoc={sel.html || `<p style="font-family:sans-serif">${t("The report has no page.")}</p>`}
              sandbox="" style={{ width: "100%", height: "78vh", border: "1px solid #d5d9df", background: "#fff" }} />
            <div style={{ border: "1px solid #d5d9df", background: "#fff", padding: 12, display: "grid", gap: 10 }}>
              <div>
                <div style={{ fontWeight: 600 }}>{sel.title}</div>
                <div style={{ fontSize: 12, color: "#5b6573" }}>{t("From {source}", { source: sel.source })} · {when(sel.sent_at)}</div>
              </div>
              {sel.sender_note && (
                <div style={{ fontSize: 13, background: "#f5f6f8", padding: 8 }}><b>{t("Note from the sender:")}</b> {sel.sender_note}</div>
              )}
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                {t("Status")}
                <select value={sel.status} disabled={busy} onChange={(e) => patch({ status: e.target.value })}>
                  {(Object.keys(STATUS) as Status[]).map((s) => <option key={s} value={s}>{t(STATUS[s].label)}</option>)}
                </select>
              </label>
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                {t("Reviewer")}
                <input value={reviewer} placeholder={t("Your name")} onChange={(e) => setReviewer(e.target.value)}
                  onBlur={() => { saveReviewer(reviewer); if ((sel.reviewer ?? "") !== reviewer.trim()) patch({ reviewer }); }} />
              </label>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t("Comments")}</div>
              {sel.comments.length === 0 && <div style={{ fontSize: 13, color: "#5b6573" }}>{t("No comments yet.")}</div>}
              {sel.comments.map((c, i) => (
                <div key={i} style={{ fontSize: 13, borderLeft: "3px solid #de0069", paddingLeft: 8 }}>
                  <div style={{ fontSize: 12, color: "#5b6573" }}>{c.author || t("Framtiden")} · {when(c.at)}</div>
                  <div style={{ whiteSpace: "pre-wrap" }}>{c.text}</div>
                </div>
              ))}
              <textarea rows={4} value={comment} placeholder={t("Write a comment to Poseidon…")} onChange={(e) => setComment(e.target.value)} />
              <button className="ft-btn" disabled={busy || !comment.trim()}
                onClick={async () => { saveReviewer(reviewer); await patch({ comment, author: reviewer.trim() || null, reviewer: reviewer.trim() || undefined }); setComment(""); }}>
                <Send size={14} /> {t("Add comment")}
              </button>
            </div>
          </div>
        ) : (
          <div style={{ color: "#5b6573", padding: 12 }}>{list?.length ? t("Choose a report in the inbox.") : ""}</div>
        )}
      </div>
    </div>
  );
}
