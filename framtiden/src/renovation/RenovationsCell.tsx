/* Past renovations of one building, in the Framtiden look (2026-12-04): the same data as
   the planner's Step 2 column (components/BuildingHistoryPanel.tsx) - project.buildingHistory,
   keyed like the planner (makeBuildingKeys), the same building parts, year and an optional
   U-value - so the planner's recommendations and simulations read them unchanged: a recorded
   renovation restarts that part's age, and its U-value (given, or estimated from the year)
   replaces the era-typical one. */
import { useState } from "react";
import { X, Plus } from "lucide-react";
import { useT } from "@planner/i18n";
import { useWizardStore, type BuildingHistory, type RenovationRecord } from "@planner/store/wizard";
import { ASSESSED_COMPONENTS } from "@planner/utils/renovationRecommendations";
import { estimateRenovationU } from "@planner/config/renovationUEstimate";

const THIS_YEAR = new Date().getFullYear();
const HAS_U = new Set(["Walls", "Windows", "Roof", "Floor"]);
const U_RANGE: Record<string, [number, number]> = { Windows: [0.5, 6], Walls: [0.05, 3], Roof: [0.05, 3], Floor: [0.05, 3] };

/** Write one building's history from fresh state (merging into a stale copy loses others'). */
function writeHistory(key: string, label: string, update: (h: BuildingHistory) => BuildingHistory) {
  const { project, setProject } = useWizardStore.getState();
  const all = { ...(project.buildingHistory ?? {}) };
  const next = update(all[key] ?? { renovations: [] });
  if (!next.owner?.trim() && next.renovations.length === 0 && !(next.hiddenShared?.length)) delete all[key];
  else all[key] = { ...next, label };
  setProject({ buildingHistory: all });
}

const box = { border: "1px solid var(--line-strong)", borderRadius: 4, padding: "3px 6px", fontSize: 12.5, background: "#fff", color: "var(--ink)", fontFamily: "inherit" } as const;

export default function RenovationsCell({ hkey, label, yearBuilt, useCat }: { hkey: string; label: string; yearBuilt: number | null; useCat?: string | null }) {
  const t = useT();
  const recs = useWizardStore((s) => s.project.buildingHistory?.[hkey]?.renovations) ?? [];
  const [open, setOpen] = useState(false);
  const [component, setComponent] = useState<string>("Windows");
  const [year, setYear] = useState("");
  const [uText, setUText] = useState("");
  const y = Number(year);
  const valid = Number.isInteger(y) && y >= 1800 && y <= THIS_YEAR;
  const u = uText.trim() ? Number(uText.replace(",", ".")) : null;
  const [uMin, uMax] = U_RANGE[component] ?? [0, 10];
  const uBad = u != null && !(Number.isFinite(u) && u >= uMin && u <= uMax);

  const add = () => {
    if (!valid || uBad) return;
    const rec: RenovationRecord = { id: `${component}-${y}-${Date.now()}`, component, year: y, ...(u != null && HAS_U.has(component) ? { uValue: u } : {}) };
    writeHistory(hkey, label, (h) => ({ ...h, renovations: [...h.renovations, rec].sort((a, c) => a.year - c.year) }));
    setYear(""); setUText(""); setOpen(false);
  };
  const remove = (r: RenovationRecord) => writeHistory(hkey, label, (h) => ({
    ...h, renovations: h.renovations.filter((x) => x.id !== r.id),
    ...(r.shared ? { hiddenShared: [...new Set([...(h.hiddenShared ?? []), r.shared.id])] } : {}),
  }));

  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center", minWidth: 170, whiteSpace: "normal" }}>
      {recs.map((r) => {
        const est = r.uValue == null && HAS_U.has(r.component) ? estimateRenovationU(r.component, r.year, useCat ?? null) : null;
        return (
          <span key={r.id} title={[r.note ? `${t("Source")}: ${r.note}` : "", est ? t("No U-value given: ≈ U {u} is estimated from the year — {basis}.", { u: est.u, basis: est.basis }) : ""].filter(Boolean).join("\n") || undefined}
            style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, padding: "1px 4px 1px 7px", background: "var(--accent-soft)", border: "1px solid #c9dad3", color: "var(--ink-2)", whiteSpace: "nowrap" }}>
            {t(r.component)} {r.year}
            {r.uValue != null ? <span style={{ color: "var(--muted)" }}>· U {r.uValue}</span> : est ? <span style={{ color: "var(--warn)" }}>· ≈ U {est.u}</span> : null}
            <button onClick={() => remove(r)} aria-label={t("Remove")} title={t("Remove")}
              style={{ border: 0, background: "transparent", cursor: "pointer", color: "var(--muted)", padding: 0, display: "inline-flex" }}><X size={12} /></button>
          </span>
        );
      })}
      {!open ? (
        <button onClick={() => setOpen(true)} title={t("Record a renovation already carried out")}
          style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 12, padding: "1px 7px", border: "1px dashed var(--line-strong)", background: "transparent", color: "var(--accent)", cursor: "pointer", fontWeight: 600 }}>
          <Plus size={12} /> {recs.length ? t("Add") : t("Add renovation")}
        </button>
      ) : (
        <span style={{ display: "inline-flex", gap: 4, alignItems: "center", flexWrap: "nowrap" }}>
          <select value={component} onChange={(e) => setComponent(e.target.value)} style={box}>
            {ASSESSED_COMPONENTS.map((c) => <option key={c} value={c}>{t(c)}</option>)}
          </select>
          <input value={year} onChange={(e) => setYear(e.target.value.replace(/\D/g, "").slice(0, 4))} onKeyDown={(e) => { if (e.key === "Enter") add(); if (e.key === "Escape") setOpen(false); }}
            placeholder={t("Year")} inputMode="numeric" aria-label={t("Renovation year")} autoFocus style={{ ...box, width: 56 }} />
          {HAS_U.has(component) && (
            <input value={uText} onChange={(e) => setUText(e.target.value.replace(/[^\d.,]/g, "").slice(0, 5))} onKeyDown={(e) => { if (e.key === "Enter") add(); }}
              placeholder={t("U (optional)")} inputMode="decimal" title={t("U-value after the renovation, W/m²K — e.g. from the window supplier or the renovation drawings. Leave empty if unknown.")}
              style={{ ...box, width: 76, borderColor: uBad ? "var(--bad)" : "var(--line-strong)" }} />
          )}
          <button onClick={add} disabled={!valid || uBad} className="ft-btn ft-btn-primary" style={{ padding: "3px 9px", fontSize: 12 }}>{t("Add")}</button>
          <button onClick={() => setOpen(false)} aria-label={t("Cancel")} style={{ border: 0, background: "transparent", cursor: "pointer", color: "var(--muted)", display: "inline-flex" }}><X size={14} /></button>
          {valid && yearBuilt != null && y < yearBuilt && <span style={{ fontSize: 11, color: "var(--warn)" }}>{t("before built {y}", { y: yearBuilt })}</span>}
        </span>
      )}
    </div>
  );
}
