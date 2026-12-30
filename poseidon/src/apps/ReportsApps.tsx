/* The Reports folder (saved renovation reports) and one report's view with
   Print. The catalogue window lives in Catalogue.tsx. */
import { useEffect, useMemo, useState } from "react";
import { useWM, type Win } from "../desktop/wm";
import { useLang, locale } from "../i18n";
import { PixelIcon } from "../icons/PixelIcon";
import { deleteReport, getReport, listReports, printReport, reportHtml, type SavedReport } from "../report";

/* ── Review by Framtiden AB (2026-12-10): the report goes to Framtiden's review inbox
   (backend/poseidon_review.py → Framtiden's /api/reviews); its status comes back here. ── */
export interface ReviewState { review_id: string; sent_at: string; note?: string | null; status: string; reviewer?: string | null;
  comments?: { at: string; author?: string | null; text: string }[] }
export const REVIEW_STATUS: Record<string, string> = {
  received: "Received by Framtiden", in_review: "Being reviewed", approved: "Approved",
  changes_requested: "Changes requested", unreachable: "Framtiden could not be reached", unknown: "Status unknown",
};
export async function sendForReview(rep: SavedReport, note: string): Promise<string> {
  const r = await fetch("/api/poseidon/review/send", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ report_id: rep.id, html: reportHtml(rep.title, rep.content), note: note.trim() || null }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? `HTTP ${r.status}`);
  return (await r.json()).review_id;
}
export async function reviewStatus(reportId: string): Promise<ReviewState[]> {
  const r = await fetch(`/api/poseidon/review/status/${encodeURIComponent(reportId)}`);
  return r.ok ? r.json() : [];
}

/** "Send to Framtiden for review…" with an optional note, and the review's status. */
export function ReviewBar({ rep, startOpen = false }: { rep: SavedReport | null; startOpen?: boolean }) {
  const wm = useWM();
  const [, t] = useLang();
  const [open, setOpen] = useState(startOpen);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [reviews, setReviews] = useState<ReviewState[]>([]);
  const refresh = () => { if (rep) reviewStatus(rep.id).then(setReviews, () => {}); };
  useEffect(refresh, [rep?.id]);  // eslint-disable-line react-hooks/exhaustive-deps
  async function send() {
    if (!rep) return;
    setBusy(true);
    try {
      await sendForReview(rep, note);
      setOpen(false); setNote(""); refresh();
      await wm.msg({ title: "Sent for review", icon: "info", text: t("The report was sent to Framtiden for review. Its status shows here.") });
    } catch (e) {
      await wm.msg({ title: "Error", icon: "error", text: `${t("Could not send the report to Framtiden:")} ${String((e as Error).message || e)}` });
    } finally { setBusy(false); }
  }
  const last = reviews[0];
  return (
    <>
      <button className="btn" disabled={!rep || busy} onClick={() => setOpen((o) => !o)}>{t("Send to Framtiden for review…")}</button>
      {last && (
        <span className="small" title={(last.comments ?? []).map((c) => `${c.author ? c.author + ": " : ""}${c.text}`).join("\n")}>
          {t("Review:")} <b>{t(REVIEW_STATUS[last.status] ?? last.status)}</b>
          {last.reviewer ? ` · ${last.reviewer}` : ""}{last.comments?.length ? ` · ${last.comments.length === 1 ? t("1 comment") : t("{n} comments", { n: last.comments.length })}` : ""}
          {" "}<button className="btn mini" onClick={refresh} title={t("Check the status again")}>↻</button>
        </span>
      )}
      {open && (
        <div className="row" style={{ width: "100%", gap: 6, marginTop: 4 }}>
          <input className="field grow" placeholder={t("Note to Framtiden (optional)")} value={note} onChange={(e) => setNote(e.target.value)} />
          <button className="btn default" disabled={busy} onClick={send}>{busy ? t("Sending…") : t("Send")}</button>
          <button className="btn" onClick={() => setOpen(false)}>{t("Cancel")}</button>
        </div>
      )}
      {last?.comments?.length ? (
        <div className="hint small" style={{ width: "100%", marginTop: 4 }}>
          {last.comments.map((c, i) => <div key={i}><b>{c.author || t("Framtiden")}</b> ({c.at.slice(0, 10)}): {c.text}</div>)}
        </div>
      ) : null}
    </>
  );
}

type WMApi = ReturnType<typeof useWM>;

/** review: open with the "Send to Framtiden for review" note already showing. */
export function openReport(wm: WMApi, id: string, title: string, review = false) {
  wm.open("report", { key: `report:${id}`, title: "Report –", titleArg: title, icon: "report", w: 1100, h: 720, props: review ? { id, review: true } : { id } });
}

/* Saved reports refresh whenever one is saved or deleted. */
const listeners = new Set<() => void>();
export const reportsChanged = () => listeners.forEach((l) => l());

export function ReportsFolder() {
  const wm = useWM();
  const [, t] = useLang();
  const [items, setItems] = useState<Awaited<ReturnType<typeof listReports>> | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const load = () => listReports().then(setItems, () => setItems([]));
  useEffect(() => { load(); listeners.add(load); return () => { listeners.delete(load); }; }, []);

  return (
    <>
      <div className="window-body flush sunken-panel" style={{ padding: 0 }}>
        {!items ? <div className="muted" style={{ padding: 16 }}>{t("Loading…")}</div>
          : !items.length ? (
            <div className="col" style={{ alignItems: "center", padding: 32, textAlign: "center" }}>
              <PixelIcon name="report" size={48} />
              <div>{t("The folder is empty.")}</div>
              <div className="muted">{t("Reports from the Renovation Wizard will appear here.")}</div>
            </div>
          ) : (
            <table className="list">
              <thead><tr><th>{t("Name")}</th><th>{t("Project")}</th><th>{t("Saved")}</th><th className="num">{t("Buildings")}</th><th className="num">{t("Measures")}</th></tr></thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.id} className={sel === r.id ? "sel" : ""} onClick={() => setSel(r.id)} onDoubleClick={() => openReport(wm, r.id, r.title)}>
                    <td><span className="row" style={{ gap: 4 }}><PixelIcon name="report" size={16} />{r.title}</span></td>
                    <td>{r.project ?? <span className="muted">–</span>}</td>
                    <td>{new Date(r.created_at).toLocaleString(locale())}</td>
                    <td className="num">{r.buildings}</td><td className="num">{r.measures}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
      <div className="status-bar"><div>{items?.length ?? 0} {t("objects")}</div><div className="small">{t("Double-click a report to open it.")}</div></div>
    </>
  );
}

export function ReportView({ win }: { win: Win }) {
  const wm = useWM();
  const [, t] = useLang();
  const id = String(win.props?.id);
  const [rep, setRep] = useState<SavedReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { getReport(id).then(setRep, (e) => setErr(String(e.message || e))); }, [id]);
  const html = useMemo(() => (rep ? reportHtml(rep.title, rep.content) : ""), [rep]);

  async function remove() {
    if (!rep) return;
    const r = await wm.msg({ title: "Delete report", icon: "warning", buttons: ["Yes", "No"], text: t("Delete the report \"{name}\"?", { name: rep.title }) });
    if (r !== "Yes") return;
    await deleteReport(rep.id);
    reportsChanged();
    wm.close(win.id);
  }

  return (
    <>
      <div className="row" style={{ padding: "4px 4px 2px", flexWrap: "wrap" }}>
        <button className="btn default" disabled={!rep} onClick={() => rep && !printReport(rep.title, rep.content)
          && wm.msg({ title: "Print", icon: "warning", text: t("The browser blocked the print window. Allow pop-ups for this site and try again.") })}>{t("Print…")}</button>
        <button className="btn" disabled={!rep} onClick={remove}>{t("Delete")}</button>
        <ReviewBar rep={rep} startOpen={!!win.props?.review} />
      </div>
      <div className="window-body flush sunken-panel" style={{ padding: 0 }}>
        {err ? <div style={{ padding: 16 }}>{err}</div>
          : <iframe title={rep?.title ?? "report"} srcDoc={html} style={{ border: 0, width: "100%", height: "100%", background: "#fff" }} />}
      </div>
    </>
  );
}
