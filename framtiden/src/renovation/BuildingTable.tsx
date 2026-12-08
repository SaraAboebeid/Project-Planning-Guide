/* Step 1 - what we know about the selected buildings, and the user's corrections (2026-12-07).
   As the main planner's Step 2 table: the energy declaration (energy use, class, heated area,
   heating system, issue / expiry), the outline (floors, height, footprint), typical U-values
   for the era, the declared ventilation and the renovations already carried out. "Edit the
   data" turns the energy model's inputs into fields (use, floors, height, footprint, heated
   area, U-values, ventilation); a corrected value is stored in project.buildingEdits under the
   planner's building key and goes into the energy model in Step 2 (backend reno_stock
   MODEL_FIELDS). An edited cell is marked; clearing it goes back to the data. */
import { useState } from "react";
import { Loader2, Pencil, Check, RotateCcw, Trash2 } from "lucide-react";
import { useT } from "@planner/i18n";
import { useWizardStore } from "@planner/store/wizard";
import { Card, SectionTitle, th, td, tdNum, fmt } from "../newdev/shared";
import RenovationsCell from "./RenovationsCell";
import type { RowEdits } from "./engine/rc";
import type { useRenovation } from "./model";

type Field = "building_use" | "floors" | "height_m" | "footprint_m2" | "atemp" | "u_wall" | "u_window" | "u_roof" | "ventilation";
const RANGE: Partial<Record<Field, [number, number, number]>> = {   // min, max, step
  floors: [1, 40, 1], height_m: [2, 150, 0.1], footprint_m2: [10, 50000, 1], atemp: [10, 200000, 1],
  u_wall: [0.05, 3, 0.01], u_window: [0.5, 6, 0.1], u_roof: [0.05, 3, 0.01],
};
export const USES: Record<string, string> = {
  bostad_flerfamilj: "Apartment building", bostad_enfamilj: "House", verksamhet: "Commercial", samhalle: "Public building",
  industri: "Industrial", ovrigt: "Other", komplement: "Outbuilding",
};
const VENT: Record<string, string> = { FTX: "Balanced with heat recovery (FTX)", FT: "Balanced, no heat recovery (FT)", F: "Exhaust only (F)", S: "Natural (S)" };

function writeEdit(key: string, field: Field, value: number | string | null) {
  const { project, setProject } = useWizardStore.getState();
  const all = { ...(project.buildingEdits ?? {}) } as Record<string, RowEdits>;
  const cur = { ...(all[key] ?? {}) };
  if (value == null || value === "") delete cur[field]; else cur[field] = value;
  if (Object.keys(cur).length) all[key] = cur; else delete all[key];
  setProject({ buildingEdits: all });
}

/** One editable cell: the data's value, or the user's (marked); a field while editing. */
function Cell({ k, field, base, edits, editing, digits = 0, align = "right" }: {
  k: string; field: Field; base: number | string | null; edits: RowEdits; editing: boolean; digits?: number; align?: "left" | "right";
}) {
  const t = useT();
  const own = edits[field];
  const v = own != null && own !== "" ? own : base;
  const shown = v == null || v === "" ? "—"
    : field === "building_use" ? t(USES[String(v)] ?? String(v))
    : field === "ventilation" ? String(v)
    : fmt(Number(v), digits);
  const style = { ...(align === "right" ? tdNum : td) };
  if (!editing) {
    return <td style={{ ...style, ...(own != null ? { color: "var(--accent)", fontWeight: 600 } : {}) }}
      title={own != null ? t("Your value; the data says {v}", { v: base == null || base === "" ? "—" : String(base) }) : undefined}>{shown}</td>;
  }
  const box = { padding: "3px 5px", border: `1px solid ${own != null ? "var(--accent)" : "var(--line-strong)"}`, fontSize: 12.5, background: own != null ? "var(--accent-soft)" : "#fff", fontFamily: "inherit" } as const;
  if (field === "building_use" || field === "ventilation") {
    const opts = field === "building_use" ? USES : VENT;
    return (
      <td style={style}>
        <select value={own != null ? String(own) : ""} onChange={(e) => writeEdit(k, field, e.target.value || null)} style={{ ...box, width: field === "ventilation" ? 120 : 130 }}>
          <option value="">{field === "ventilation" ? t("From the declaration") : `${t("From the data")}${base ? `: ${t(USES[String(base)] ?? String(base))}` : ""}`}</option>
          {Object.entries(opts).map(([code, label]) => <option key={code} value={code}>{t(label)}</option>)}
        </select>
      </td>
    );
  }
  const [lo, hi, step] = RANGE[field]!;
  return (
    <td style={style}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
        <input type="number" min={lo} max={hi} step={step} placeholder={base == null ? "—" : fmt(Number(base), digits)}
          value={own != null ? String(own) : ""} style={{ ...box, width: field.startsWith("u_") ? 58 : 72, textAlign: "right" }}
          onChange={(e) => {
            const x = e.target.value;
            if (x === "") { writeEdit(k, field, null); return; }
            const n = Number(x);
            if (Number.isFinite(n) && n >= lo && n <= hi) writeEdit(k, field, field === "floors" ? Math.round(n) : n);
          }} />
        {own != null && <button onClick={() => writeEdit(k, field, null)} title={t("Back to the data ({v})", { v: base == null ? "—" : String(base) })}
          style={{ border: 0, background: "transparent", cursor: "pointer", color: "var(--muted)", padding: 0, display: "inline-flex" }}><RotateCcw size={11} /></button>}
      </span>
    </td>
  );
}

export default function BuildingTable({ m }: { m: ReturnType<typeof useRenovation> }) {
  const t = useT();
  const { isPilot, buildings, included, rows: engineRows, rowsLoading, heating, rowOf, energyOf, addressOf, colorOf, toggle, setAll, removeBuilding } = m;
  const [editing, setEditing] = useState(false);
  const history = useWizardStore((s) => s.project.buildingHistory) ?? {};
  const byPlan = new Map(engineRows.map((r) => [r.planId, r]));
  const nEdited = engineRows.filter((r) => Object.keys(r.edits).length).length;

  return (
    <Card>
      <SectionTitle right={
        <span style={{ display: "flex", gap: 8 }}>
          {nEdited > 0 && !editing && <span style={{ fontSize: 12.5, color: "var(--accent)", alignSelf: "center" }}>{t("{n} buildings with your values", { n: nEdited })}</span>}
          <button className={`ft-btn${editing ? " ft-btn-primary" : ""}`} style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => setEditing(!editing)}>
            {editing ? <><Check size={14} /> {t("Done editing")}</> : <><Pencil size={14} /> {t("Edit the data")}</>}</button>
          {!editing && <>
            <button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => setAll(true)}>{t("Include all")}</button>
            <button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => setAll(false)}>{t("Leave all out")}</button>
          </>}
        </span>}>
        {t("What we know about the buildings")}
        {rowsLoading && <Loader2 size={14} className="animate-spin" style={{ marginLeft: 8, verticalAlign: "middle", color: "var(--muted)" }} />}
      </SectionTitle>
      {editing && (
        <p style={{ margin: "0 0 10px", fontSize: 12.5, color: "var(--ink-2)", lineHeight: 1.55 }}>
          {t("Type a value where the data is wrong or missing; leave a field empty to keep the data's value (shown greyed). These are the energy model's inputs - your values are used in the energy baseline (Step 2) and everything after it.")}
        </p>
      )}
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={th}>{t("In the plan")}</th>
              <th style={th}>{t("Building")}</th>
              <th style={th}>{t("Entrances")}</th>
              <th style={th}>{t("Use")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Built")}</th>
              <th style={{ ...th, textAlign: "right" }} title={t("Storeys above ground")}>{t("Floors")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Height, m")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Footprint, m²")}</th>
              <th style={{ ...th, textAlign: "right" }} title={t("Heated floor area from the energy declaration")}>{t("Heated area, m²")}</th>
              <th style={{ ...th, textAlign: "right" }} title={t("From the energy declaration")}>{t("Energy use, kWh/m²·yr")}</th>
              <th style={th}>{t("Energy class")}</th>
              <th style={th} title={t("The building's heating today, from its newest energy declaration")}>{t("Heating system")}</th>
              <th style={th} title={t("The newest energy declaration: when it was approved, and when it expires (valid 10 years)")}>{t("Energy declaration")}</th>
              <th style={{ ...th, textAlign: "right" }} title={t("Typical U-values for the building's era (W/m²K), replaced by a recorded renovation's or your own value")}>{t("U wall")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("U window")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("U roof")}</th>
              <th style={th} title={t("Ventilation system; empty = the energy declaration's")}>{t("Ventilation")}</th>
              <th style={th} title={t("Renovations already carried out: the part, the year and, if known, the U-value after. They set the starting point for the renovation measures.")}>{t("Past renovations")}</th>
              {!isPilot && <th style={th} />}
            </tr>
          </thead>
          <tbody>
            {buildings.map((b) => {
              const r = rowOf(b);
              const er = byPlan.get(b.id);
              const k = er?.id ?? b.id;
              const edits = er?.edits ?? {};
              const on = included.has(b.id);
              const entrances = (r?.all_addresses ?? b.planner?.all_addresses ?? "").split("|").map((s) => s.trim()).filter(Boolean);
              const addr = addressOf(b);
              const base = isPilot ? b.name : (addr ?? "").replace(/\s*\d.*$/, "");
              const heat = addr ? heating?.[addr] : null;
              const recs = history[k]?.renovations ?? [];
              const recU = (part: string) => [...recs].reverse().find((x) => x.component === part)?.uValue;
              const exp = heat?.expires ?? null;
              const left = exp ? (Date.parse(exp) - Date.now()) / (365.25 * 864e5) : null;
              return (
                <tr key={b.id} style={{ opacity: on ? 1 : 0.55, verticalAlign: "top" }}>
                  <td style={td}><input type="checkbox" checked={on} onChange={() => toggle(b.id)} aria-label={b.name} /></td>
                  <td style={{ ...td, fontWeight: 600 }}>
                    <span style={{ display: "inline-block", width: 10, height: 10, marginRight: 8, background: on ? colorOf(energyOf(b)) : "#e9e6df", border: "1px solid rgba(0,0,0,0.15)" }} />
                    {isPilot ? b.name : (addr ?? b.name)}
                  </td>
                  <td style={{ ...td, color: "var(--muted)" }} title={entrances.join(", ")}>
                    {entrances.length > 1 ? entrances.map((e) => (base && e.startsWith(base) ? e.slice(base.length).trim() || e : e)).join(", ") : "—"}
                  </td>
                  <Cell k={k} field="building_use" base={r?.building_use ?? null} edits={edits} editing={editing} align="left" />
                  <td style={tdNum}>{r?.year_built ?? b.planner?.year ?? "—"}</td>
                  <Cell k={k} field="floors" base={b.model?.floors ?? r?.floors ?? null} edits={edits} editing={editing} />
                  <Cell k={k} field="height_m" base={b.model?.height_m ?? r?.height_m ?? null} edits={edits} editing={editing} digits={1} />
                  <Cell k={k} field="footprint_m2" base={r?.footprint_m2 ?? b.footprint_m2 ?? null} edits={edits} editing={editing} />
                  <Cell k={k} field="atemp" base={r?.atemp ?? b.planner?.heated_m2 ?? null} edits={edits} editing={editing} />
                  <td style={{ ...tdNum, fontWeight: 600 }}>{energyOf(b) != null ? fmt(energyOf(b)!) : "—"}</td>
                  <td style={td}>{r?.epc_class ?? b.planner?.energy_class ?? "—"}</td>
                  <td style={{ ...td, whiteSpace: "normal", minWidth: 120 }}>{heating == null ? <Loader2 size={12} className="animate-spin" style={{ color: "var(--muted)" }} /> : heat?.system ? t(heat.system) : "—"}</td>
                  <td style={{ ...td, fontVariantNumeric: "tabular-nums" }}>
                    {heat?.issued ? <>
                      <div>{t("Issued {d}", { d: heat.issued })}</div>
                      {exp && <div style={{ fontSize: 11.5, color: left != null && left < 0 ? "var(--bad)" : left != null && left < 1 ? "var(--warn)" : "var(--muted)" }}>
                        {left != null && left < 0 ? t("Expired {d}", { d: exp }) : t("Expires {d}", { d: exp })}</div>}
                    </> : "—"}
                  </td>
                  <Cell k={k} field="u_wall" base={recU("Walls") ?? r?.u_wall ?? null} edits={edits} editing={editing} digits={2} />
                  <Cell k={k} field="u_window" base={recU("Windows") ?? r?.u_window ?? null} edits={edits} editing={editing} digits={2} />
                  <Cell k={k} field="u_roof" base={recU("Roof") ?? r?.u_roof ?? null} edits={edits} editing={editing} digits={2} />
                  <Cell k={k} field="ventilation" base={er?.rc?.ventilation ?? null} edits={edits} editing={editing} align="left" />
                  <td style={{ ...td, whiteSpace: "normal" }}>
                    <RenovationsCell hkey={k} label={addr ?? b.name} yearBuilt={r?.year_built ?? b.planner?.year ?? null} useCat={r?.building_use ?? null} />
                  </td>
                  {!isPilot && <td style={td}>
                    <button onClick={() => removeBuilding(b.id)} title={t("Take it out of the project")} aria-label={t("Take it out of the project")}
                      style={{ border: 0, background: "transparent", cursor: "pointer", color: "var(--muted)" }}><Trash2 size={14} /></button>
                  </td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p style={{ fontSize: 12, color: "var(--muted)", margin: "12px 0 0", lineHeight: 1.6 }}>
        {t("Sources: outlines from Lantmäteriet; built year, floors, heated area, energy use, class, heating system and ventilation from each building's energy declaration (Boverket); U-values typical for the building's era (TABULA), unless a recorded renovation gives one. Values in green are your own. A declaration is valid for 10 years: one expiring within a year is marked in amber, an expired one in red.")}
      </p>
    </Card>
  );
}
