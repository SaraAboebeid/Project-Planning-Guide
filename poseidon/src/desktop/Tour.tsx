/* Guided tours (2026-12-30, user): the desktop tour on every page load, and a tour for a
   window each time it is opened. Each tour can be switched off with "Don't show this tour
   again" and replayed from the Start menu. A step points at an element in the window (or on
   the desktop) found by CSS selector, optionally narrowed by its (translated) text; steps
   whose element is not on screen are skipped. */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useWM, type Win } from "./wm";
import { PixelIcon } from "../icons/PixelIcon";
import { t, useLang } from "../i18n";

export type TourId = "desktop" | "wizard-start" | "wizard" | "catalogue" | "stockmap" | "stocktable" | "reports";
interface Step { sel?: string; text?: string; title: string; body: string }

const TOURS: Record<TourId, { name: string; steps: Step[] }> = {
  desktop: { name: "Desktop", steps: [
    { title: "Welcome to the Poseidon Renovation Planner", body: "This short tour shows where things are. Press Next to go on, or close it at any time." },
    { sel: ".desk-icon:nth-child(1)", title: "Renovation Wizard", body: "The planning itself: choose buildings, design the measures, compare branches, spread the work over the years and make the report. Double-click an icon to open it." },
    { sel: ".desk-icon:nth-child(2)", title: "Poseidon Map", body: "Poseidon's buildings on a map, with the Building Table next to it: their data, ready to download to Excel." },
    { sel: ".desk-icon:nth-child(3)", title: "Material Bank", body: "The measures, materials, prices and heating systems behind the calculations. Supplier price lists are uploaded here." },
    { sel: ".desk-icon:nth-child(4)", title: "Reports", body: "Reports you have saved, to open, print or delete." },
    { sel: ".desk-icon:nth-child(5)", title: "README", body: "A short guide to the whole tool." },
    { sel: ".start-btn", title: "Start menu", body: "Every window is here too, and so are the tours if you want to see them again." },
    { sel: ".lang-btn", title: "Language", body: "Switch between English and Swedish." },
  ] },
  "wizard-start": { name: "Renovation Wizard", steps: [
    { sel: "label", text: "Open a previous project", title: "Open a previous project", body: "Pick a project from the list to carry on where you or a colleague left off. Projects are shared by everyone." },
    { sel: "label", text: "Start a new project", title: "Start a new project", body: "Or start a new, empty project and give it a name." },
    { sel: "button", text: "Earlier versions…", title: "Look after your projects", body: "Copy, rename, go back to an earlier version or archive the chosen project." },
    { sel: "button", text: "Next >", title: "Open it", body: "Press Next to open the project." },
  ] },
  wizard: { name: "Renovation Wizard", steps: [
    { sel: ".menu-bar", title: "Your project", body: "The File menu opens or starts another project, saves a copy, renames it or goes back to an earlier version. Your work is saved as you go." },
    { sel: ".wizard-side", title: "Five steps", body: "Buildings & data, Measures, Robustness & future climate, Staged plan and Report. Click a step to jump to it; you can go back and forth." },
    { sel: ".wizard-main .pixel-heading", title: "What to do", body: "Each step starts with a short explanation of what to do in it." },
    { title: "Branches", body: "In Measures you design Main, building by building, in 3D. Add Branch A, B… to try alternatives next to it, compare them, and combine the best into Main." },
    { sel: "button", text: "Assumptions…", title: "Assumptions", body: "Energy prices, study period and the other assumptions behind the numbers." },
    { sel: ".wizard-foot", title: "Back and Next", body: "Move between the steps." },
  ] },
  catalogue: { name: "Material Bank", steps: [
    { sel: ".tabs", title: "Sections", body: "The Wikells material register (walls, roof, ground floor), renovation and new-building measures, district heating, and supplier price lists." },
    { sel: "button", text: "Edit", title: "Edit", body: "Turn on editing to change values in the tables. Your values replace the Material Bank's and are used in the Wizard." },
    { sel: "button", text: "Add row…", title: "Add your own", body: "Add rows or columns of your own." },
    { sel: "button", text: "Upload price list…", title: "Supplier price lists", body: "Upload a supplier's price list (CSV or Excel), or connect a supplier's API with your key." },
  ] },
  stockmap: { name: "Poseidon Map", steps: [
    { sel: "button", text: "Zoom to Poseidon", title: "Zoom to Poseidon", body: "Shows all of Poseidon's buildings." },
    { sel: "label", text: "Show other apartment blocks", title: "Other apartment blocks", body: "Shows other apartment blocks too, so you can add ones Poseidon also owns." },
    { sel: "button", text: "Draw area", title: "Draw an area", body: "Click corners on the map to select every Poseidon building inside." },
    { sel: "button", text: "Continue", title: "Continue", body: "Opens the Renovation Wizard with the buildings you selected." },
    { sel: "button", text: "3D view…", title: "3D view", body: "Opens the buildings in a 3D map of Gothenburg." },
    { sel: "button", text: "Download Excel…", title: "Building Table", body: "The table beside the map has every building with its data. Download it to Excel, add your own columns, and save changes for everyone." },
  ] },
  stocktable: { name: "Building Table", steps: [
    { sel: "button", text: "Download Excel…", title: "Download", body: "Downloads the table as an Excel file." },
    { sel: "button", text: "Add column…", title: "Your own columns", body: "Add columns of your own; click a cell to change a value." },
    { sel: "button", text: "Save to database", title: "Save", body: "Changes are saved for everyone when you press this." },
  ] },
  reports: { name: "Reports", steps: [
    { sel: "table", title: "Saved reports", body: "Reports saved from the Wizard's last step. Double-click one to open it, print it or delete it." },
  ] },
};

/* ── switching tours off, and asking for one ── */
const OFF_KEY = "poseidon-tours-off";
const offList = (): string[] => { try { return JSON.parse(localStorage.getItem(OFF_KEY) ?? "[]"); } catch { return []; } };
export const tourOff = (id: TourId) => offList().includes(id);
function setTourOff(id: TourId, off: boolean) {
  const l = offList().filter((x) => x !== id);
  try { localStorage.setItem(OFF_KEY, JSON.stringify(off ? [...l, id] : l)); } catch { /* storage blocked */ }
}
const EVT = "poseidon-tour";
/** Start a tour (force = even if it was switched off). */
export function requestTour(tour: TourId, winId?: string, force = false) {
  window.dispatchEvent(new CustomEvent(EVT, { detail: { tour, winId, force } }));
}
/** Which tour belongs to a window. */
export function tourFor(w: Win): TourId | null {
  switch (w.app) {
    case "wizard": return w.props?.start === true ? "wizard-start" : "wizard";
    case "catalogue": case "stockmap": case "stocktable": case "reports": return w.app;
    default: return null;
  }
}

function findTarget(root: ParentNode, s: Step): HTMLElement | null {
  if (!s.sel) return null;
  const all = [...root.querySelectorAll<HTMLElement>(s.sel)];
  if (!s.text) return all.find((e) => e.offsetParent !== null) ?? null;
  const want = t(s.text).toLowerCase();
  // leading symbols (✎, ▶) do not count
  return all.find((e) => e.offsetParent !== null && (e.textContent ?? "").replace(/^[^\p{L}<+]+/u, "").toLowerCase().startsWith(want)) ?? null;
}

type Running = { tour: TourId; winId?: string; steps: Step[]; at: number };

export function TourHost() {
  const wm = useWM();
  useLang();
  const [run, setRun] = useState<Running | null>(null);
  const [dontShow, setDontShow] = useState(false);
  const [, tick] = useState(0);
  const seen = useRef<Set<string> | null>(null);

  const rootOf = (winId?: string): ParentNode | null => (winId ? document.querySelector(`[data-win="${winId}"]`) : document);
  const start = (tour: TourId, winId?: string, force = false) => {
    if (!force && tourOff(tour)) return;
    // wait for the window to draw, then keep the steps whose element is there
    setTimeout(() => {
      const root = rootOf(winId);
      if (!root) return;
      const steps = TOURS[tour].steps.filter((s) => !s.sel || findTarget(root, s));
      if (steps.length) { setRun({ tour, winId, steps, at: 0 }); setDontShow(tourOff(tour)); }
    }, winId ? 900 : 700);
  };

  // every page load: the desktop tour (windows brought back by the refresh get none)
  useEffect(() => {
    seen.current = new Set(wm.wins.map((w) => w.id));
    // a reload that only switches project (projects.ts) goes straight back to the Wizard: no desktop tour
    let switching = false;
    try { switching = !!sessionStorage.getItem("poseidon-open-wizard"); } catch { /* storage blocked */ }
    if (!switching) start("desktop");
    const on = (e: Event) => { const d = (e as CustomEvent).detail; start(d.tour, d.winId, d.force); };
    window.addEventListener(EVT, on);
    return () => window.removeEventListener(EVT, on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // a window opened: its tour
  useEffect(() => {
    if (!seen.current) return;
    for (const w of wm.wins) {
      if (seen.current.has(w.id)) continue;
      seen.current.add(w.id);
      const tour = tourFor(w);
      if (tour) start(tour, w.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wm.wins]);
  // follow the element when windows move or resize
  useEffect(() => {
    if (!run) return;
    const h = setInterval(() => tick((x) => x + 1), 250);
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", esc);
    return () => { clearInterval(h); window.removeEventListener("keydown", esc); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run]);

  const boxRef = useRef<HTMLDivElement>(null);
  const [boxH, setBoxH] = useState(160);
  useLayoutEffect(() => { if (boxRef.current) setBoxH(boxRef.current.offsetHeight); });

  if (!run) return null;
  function close() { if (run) setTourOff(run.tour, dontShow); setRun(null); }
  const win = run.winId ? wm.wins.find((w) => w.id === run.winId) : null;
  if (run.winId && (!win || win.min)) { setTimeout(() => setRun(null)); return null; }
  const root = rootOf(run.winId);
  const step = run.steps[run.at];
  const el = root ? findTarget(root, step) : null;
  const r = el?.getBoundingClientRect();
  const last = run.at === run.steps.length - 1;

  const W = 360, vw = window.innerWidth, vh = window.innerHeight - 30;
  let left: number, top: number;
  if (r) {
    left = Math.max(6, Math.min(vw - W - 6, r.left));
    if (r.bottom + 10 + boxH < vh) top = r.bottom + 10;              // below
    else if (r.top - 10 - boxH > 0) top = r.top - 10 - boxH;         // above
    else {                                                            // beside (tall targets)
      top = Math.max(6, Math.min(vh - boxH - 6, r.top));
      left = r.right + 10 + W < vw ? r.right + 10 : Math.max(6, r.left - W - 10);
    }
  } else { left = (vw - W) / 2; top = Math.max(6, (vh - boxH) / 2 - 40); }
  const ring: CSSProperties | null = r ? { position: "fixed", left: r.left - 4, top: r.top - 4, width: r.width + 8, height: r.height + 8,
    border: "3px solid #000", outline: "2px solid #fff", boxShadow: "0 0 0 9999px rgba(0,0,0,0.22)", pointerEvents: "none", zIndex: 15000 } : null;

  return (
    <>
      {ring && <div style={ring} aria-hidden />}
      <div ref={boxRef} role="dialog" aria-label={t("Tour")} className="tour-box"
        style={{ position: "fixed", left, top, width: W, zIndex: 15001, background: "#ffffe1", border: "1px solid #000", boxShadow: "2px 2px 0 #000", padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="row" style={{ gap: 6, alignItems: "flex-start" }}>
          <PixelIcon name="info" size={24} />
          <div style={{ flex: 1 }}>
            <div className="row" style={{ justifyContent: "space-between", gap: 6 }}>
              <b>{t(step.title)}</b>
              <span className="small" style={{ whiteSpace: "nowrap" }}>{t("Tour: {name}", { name: t(TOURS[run.tour].name) })} · {run.at + 1}/{run.steps.length}</span>
            </div>
            <div style={{ marginTop: 3, lineHeight: 1.4 }}>{t(step.body)}</div>
          </div>
        </div>
        <div className="row" style={{ gap: 4, justifyContent: "flex-end" }}>
          <label className="row small" style={{ gap: 4, marginRight: "auto", whiteSpace: "nowrap" }}>
            <input type="checkbox" checked={dontShow} onChange={(e) => setDontShow(e.target.checked)} />{t("Don't show this tour again")}
          </label>
        </div>
        <div className="row" style={{ gap: 4, justifyContent: "flex-end" }}>
          <button className="btn" disabled={run.at === 0} onClick={() => setRun({ ...run, at: run.at - 1 })}>{t("< Back")}</button>
          {last
            ? <button className="btn default" autoFocus onClick={close}>{t("Finish")}</button>
            : <button className="btn default" autoFocus onClick={() => setRun({ ...run, at: run.at + 1 })}>{t("Next >")}</button>}
          {!last && <button className="btn" onClick={close}>{t("Close")}</button>}
        </div>
      </div>
    </>
  );
}
