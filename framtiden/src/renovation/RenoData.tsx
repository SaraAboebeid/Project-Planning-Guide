/* Renovation Step 2 - available data, facade defects and prioritisation (2026-12-04).
   The buildings' data as the planner's Step 2 table: energy declaration (energy use,
   class, heated area, heating system, issue and expiry), era U-values corrected by the
   renovations already carried out, which are recorded here. Facade defect detection and
   the renovation prioritisation come next on this page. */
import { useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { useT } from "@planner/i18n";
import { useWizardStore } from "@planner/store/wizard";
import { makeBuildingKeys } from "@planner/utils/retrofitPriority";
import { Card, SectionTitle, Notice, th, td, tdNum, fmt } from "../newdev/shared";
import { AREA } from "./jattesten";
import RenovationsCell from "./RenovationsCell";
import { useRenovation } from "./model";
import PrioritySection from "./PrioritySection";
import FacadeSection from "./FacadeSection";

export default function RenoData() {
  const t = useT();
  const m = useRenovation();
  const { isPilot, buildings, included, error, heating, rowOf, energyOf, atempOf, addressOf, colorOf, toggle, setAll, removeBuilding } = m;
  const history = useWizardStore((s) => s.project.buildingHistory) ?? {};
  const [focus, setFocus] = useState<string | null>(null);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
      <header style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div className="ft-eyebrow">{t("Renovation · Step {n}", { n: 2 })}</div>
        <h1 className="ft-h1">{t("Available data and prioritisation")}</h1>
        <p className="ft-lead">{t("What is known about each building: its energy declaration, its heating, typical U-values for its era and the renovations already carried out. Record past renovations here - they set the starting point for the measures. Then rank the buildings, with facade inspections, to decide which to renovate first.")}</p>
      </header>
      {error && <Notice tone="warn">{t("The buildings' data could not be loaded from the server ({e}).", { e: error })}</Notice>}

      {/* Buildings */}
      {buildings.length > 0 && (
        <Card>
          <SectionTitle right={
            <span style={{ display: "flex", gap: 8 }}>
              <button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => setAll(true)}>{t("Include all")}</button>
              <button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => setAll(false)}>{t("Leave all out")}</button>
            </span>}>
            {t("The buildings")}
            {m.rowsLoading && !error && <Loader2 size={14} className="animate-spin" style={{ marginLeft: 8, verticalAlign: "middle", color: "var(--muted)" }} />}
          </SectionTitle>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={th}>{t("In the plan")}</th>
                  <th style={th}>{t("Building")}</th>
                  <th style={th}>{t("Entrances")}</th>
                  <th style={{ ...th, textAlign: "right" }}>{t("Built")}</th>
                  <th style={{ ...th, textAlign: "right" }} title={isPilot ? t("Storeys above ground, from the area model; the energy declaration's count is shown under it where it differs (it may count a heated basement or attic)") : t("From the energy declaration")}>{t("Floors")}</th>
                  <th style={{ ...th, textAlign: "right" }}>{t("Height, m")}</th>
                  <th style={{ ...th, textAlign: "right" }} title={t("Heated floor area from the energy declaration")}>{t("Heated area, m²")}</th>
                  <th style={{ ...th, textAlign: "right" }} title={t("From the energy declaration")}>{t("Energy use, kWh/m²·yr")}</th>
                  <th style={th}>{t("Energy class")}</th>
                  <th style={th} title={t("The building's heating today, from its newest energy declaration")}>{t("Heating system")}</th>
                  <th style={th} title={t("The newest energy declaration: when it was approved, and when it expires (valid 10 years)")}>{t("Energy declaration")}</th>
                  <th style={{ ...th, textAlign: "right" }} title={t("Typical U-values for the building's era (W/m²K), replaced by the U-value of a renovation recorded in the next column")}>{t("U wall · window · roof")}</th>
                  <th style={th} title={t("Renovations already carried out: the part, the year and, if known, the U-value after. They set the starting point for the renovation measures.")}>{t("Past renovations")}</th>
                  {!isPilot && <th style={th} />}
                </tr>
              </thead>
              <tbody>
                {buildings.map((b) => {
                  const r = rowOf(b);
                  const on = included.has(b.id);
                  const entrances = (r?.all_addresses ?? b.planner?.all_addresses ?? "").split("|").map((s) => s.trim()).filter(Boolean);
                  const declFloors = r?.floors ?? b.planner?.floors ?? null;
                  const modelFloors = b.model?.floors ?? null;
                  const addr = addressOf(b);
                  const heat = addr ? heating?.[addr] : null;
                  const hkey = r ? makeBuildingKeys([r])[0]! : b.id;
                  // "A, B, C" for a pilot block (named by its number); "5A, 5B" (street dropped) otherwise
                  const base = isPilot ? b.name : (addr ?? "").replace(/\s*\d.*$/, "");
                  const recs = history[hkey]?.renovations ?? [];
                  const uAfter = (part: string, era: number | null | undefined) => [...recs].reverse().find((x) => x.component === part)?.uValue ?? era ?? null;
                  const u = [uAfter("Walls", r?.u_wall), uAfter("Windows", r?.u_window), uAfter("Roof", r?.u_roof)];
                  const height = b.model?.height_m ?? r?.height_m ?? null;
                  return (
                    <tr key={b.id} onMouseEnter={() => setFocus(b.id)} onMouseLeave={() => setFocus(null)}
                      style={{ background: focus === b.id ? "var(--accent-soft)" : undefined, opacity: on ? 1 : 0.55, verticalAlign: "top" }}>
                      <td style={td}><input type="checkbox" checked={on} onChange={() => toggle(b.id)} aria-label={b.name} /></td>
                      <td style={{ ...td, fontWeight: 600 }}>
                        <span style={{ display: "inline-block", width: 10, height: 10, marginRight: 8, background: on ? colorOf(energyOf(b)) : "#e9e6df", border: "1px solid rgba(0,0,0,0.15)" }} />
                        {isPilot ? b.name : (addr ?? b.name)}
                      </td>
                      <td style={{ ...td, color: "var(--muted)" }} title={entrances.join(", ")}>
                        {entrances.length > 1 ? entrances.map((e) => (base && e.startsWith(base) ? e.slice(base.length).trim() || e : e)).join(", ") : "—"}
                      </td>
                      <td style={tdNum}>{r?.year_built ?? b.planner?.year ?? "—"}</td>
                      <td style={tdNum} title={modelFloors != null && declFloors != null && declFloors !== modelFloors ? t("The area model has {m} storeys above ground; the energy declaration says {n} - it may count a heated basement or attic.", { m: modelFloors, n: declFloors }) : undefined}>
                        {modelFloors ?? declFloors ?? "—"}
                        {modelFloors != null && declFloors != null && declFloors !== modelFloors && (
                          <div style={{ fontSize: 11, color: "var(--muted)", whiteSpace: "nowrap" }}>{t("declaration: {n}", { n: declFloors })}</div>
                        )}
                      </td>
                      <td style={tdNum}>{height != null ? fmt(height, 1) : "—"}</td>
                      <td style={tdNum}>{atempOf(b) != null ? fmt(atempOf(b)!) : "—"}</td>
                      <td style={{ ...tdNum, fontWeight: 600 }}>{energyOf(b) != null ? fmt(energyOf(b)!) : "—"}</td>
                      <td style={td}>{r?.epc_class ?? b.planner?.energy_class ?? "—"}</td>
                      <td style={{ ...td, whiteSpace: "normal", minWidth: 130 }} title={heat?.issued ? t("Energy declaration {d}", { d: heat.issued }) : undefined}>
                        {heating == null ? <Loader2 size={12} className="animate-spin" style={{ color: "var(--muted)" }} /> : heat?.system ? t(heat.system) : "—"}
                      </td>
                      <td style={{ ...td, fontVariantNumeric: "tabular-nums" }}>
                        {heating == null ? "" : heat?.issued ? (() => {
                          const exp = heat.expires ?? null;
                          const left = exp ? (Date.parse(exp) - Date.now()) / (365.25 * 864e5) : null;
                          const tone = left == null ? "var(--muted)" : left < 0 ? "var(--bad)" : left < 1 ? "var(--warn)" : "var(--muted)";
                          return <>
                            <div>{t("Issued {d}", { d: heat.issued })}</div>
                            {exp && <div style={{ fontSize: 11.5, color: tone, fontWeight: left != null && left < 1 ? 600 : 400 }}>
                              {left != null && left < 0 ? t("Expired {d}", { d: exp }) : t("Expires {d}", { d: exp })}</div>}
                          </>;
                        })() : "—"}
                      </td>
                      <td style={{ ...tdNum, color: "var(--ink-2)" }}>{u.map((x) => (x == null ? "—" : fmt(x, 2))).join(" · ")}</td>
                      <td style={{ ...td, whiteSpace: "normal" }}>
                        <RenovationsCell hkey={hkey} label={addr ?? b.name} yearBuilt={r?.year_built ?? b.planner?.year ?? null} useCat={r?.building_use ?? null} />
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
            {isPilot
              ? t("Sources: outlines, floors and height from the area model ({file}), placed on the map from the buildings' addresses (median error {m} m); built year, heated area, energy use, class and heating system from each building's energy declaration (Boverket); U-values typical for the building's era (TABULA), unless a renovation recorded here gives one. Where the declaration's floor count differs from the model's, it is shown under it. A declaration is valid for 10 years: one expiring within a year is marked in amber, an expired one in red.",
                { file: AREA.source, m: fmt(AREA.placement.median_error_m, 1) })
              : t("Sources: outlines from Lantmäteriet; built year, floors, heated area, energy use, class and heating system from each building's energy declaration (Boverket); U-values typical for the building's era (TABULA), unless a renovation recorded here gives one. A declaration is valid for 10 years: one expiring within a year is marked in amber, an expired one in red.")}
          </p>
        </Card>
      )}

      <PrioritySection m={m} />
      <FacadeSection rows={m.rows} order={m.ranked.map(({ r }) => r.id)} />
    </div>
  );
}
