/* Energy rules and the fast simulation, shared by Step 2 (design options) and
   Step 3 (energy) - 2026-12-03.
   Rules: Boverket BFS 2026:9 (energy performance number E-tal, Um, Pel; in force
   1 Oct 2026) with the energy classes of BFS 2026:10, or BBR 29's primary energy
   number for permits applied for before 1 Oct 2027. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, XCircle, Info } from "lucide-react";
import { api } from "@planner/api/client";
import { seCityId } from "@planner/config/countryNav";
import { THERMAL_BRIDGE_ALLOWANCE, BBR_EP_LIMIT } from "@planner/config/newDevelopment";
import { BFS2026_SOURCE, BFS_CLASS_COLOR, bfsFgeo, type BfsClass } from "@planner/config/bfs2026";
import {
  quantities, simInputSig, effectiveHeatRecovery, modelWwrByOrientation, type VariantSummary, type NewDevVariant,
} from "@planner/utils/newDevCalc";
import type { NewDevState } from "@planner/store/wizard";
import { HVAC_SYSTEMS } from "@planner/config/hvacSystems";
import { heatingIdOf } from "@planner/utils/newDevCalc";
import { useT } from "@planner/i18n";
import { fmt, th, td, tdNum } from "./shared";

/** Options taken forward to Steps 3-5: the ticked ones, or all when none is ticked. */
export const forwardVariants = (vs: NewDevVariant[]) => (vs.some((v) => v.shortlisted) ? vs.filter((v) => v.shortlisted) : vs);
export const MAX_SHORTLIST = 4;

/** Fgeo of the project's municipality (BFS 2026:9 bilaga 3); falls back to the stored value. */
export function useFgeo(city: string | null | undefined, stored: number): { fgeo: number; kommun: string | null } {
  return useMemo(() => {
    const f = bfsFgeo(city);
    return f ? { fgeo: f.fgeo, kommun: f.kommun } : { fgeo: stored || 1, kommun: null };
  }, [city, stored]);
}

/** The fast EPSM RC simulation of every building × option (with and without
 *  Boverket's category-typical use). `auto` re-runs after edits settle. */
export function useNewDevSim(nd: NewDevState, update: (p: Partial<NewDevState>) => void, city: string | null | undefined,
  variants: NewDevVariant[], opts: { auto: boolean; debounceMs?: number }) {
  const { buildings, sim } = nd;
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sig = useMemo(() => simInputSig(buildings, variants), [buildings, variants]);
  const fresh = !!sim && sim.inputSig === sig;
  const run = useCallback(async () => {
    if (!buildings.length || !variants.length) return;
    setRunning(true); setError(null);
    try {
      const r = await api.newDevSimulate({
        city_id: seCityId(city),
        buildings: buildings.map((b) => ({
          id: b.id, ring: b.ring, floors: b.floors, floor_height_m: b.floorHeightM, use_cat: b.use,
          atemp_m2: quantities(b, { wwr: 0.2 }).atempM2,
          ...(modelWwrByOrientation(b) ? { wwr_by_orientation: modelWwrByOrientation(b) } : {}),
        })),
        // Thermal-bridge allowance on the opaque parts (windows' U already includes the frame).
        variants: variants.map((v) => ({
          id: v.id, u_wall: v.u.wall * (1 + THERMAL_BRIDGE_ALLOWANCE), u_roof: v.u.roof * (1 + THERMAL_BRIDGE_ALLOWANCE),
          u_floor: v.u.floor * (1 + THERMAL_BRIDGE_ALLOWANCE), u_win: v.u.win, wwr: v.wwr,
          infiltration_ach: v.infiltrationAch, ventilation_ach: v.ventilationAch, heat_recovery: effectiveHeatRecovery(v),
        })),
      });
      update({ sim: { at: new Date().toISOString(), inputSig: sig, epw: r.epw, seconds: r.seconds, results: r.results } });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }, [buildings, variants, city, sig, update]);
  useEffect(() => {
    if (!opts.auto || fresh || running || !buildings.length || !variants.length) return;
    const id = window.setTimeout(() => void run(), opts.debounceMs ?? 0);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, opts.auto]);
  return { sig, fresh, run, running, error };
}

export function ClassBadge({ cls, size = 13 }: { cls: BfsClass | null; size?: number }) {
  if (!cls) return <span>—</span>;
  const dark = cls === "A0" || cls === "A" || cls === "G" || cls === "F";
  return (
    <span title={cls === "A0" ? "A0: zero-emission building" : undefined}
      style={{ display: "inline-block", minWidth: size * 2.2, textAlign: "center", padding: "1px 7px", borderRadius: 3, fontWeight: 800,
        fontSize: size, background: BFS_CLASS_COLOR[cls], color: dark ? "#ffffff" : "#16211f", letterSpacing: 0.3 }}>{cls}</span>
  );
}

/** Rules switch + the Fgeo used, with sources. */
export function RulesBar({ rules, setRules, fgeo, kommun }: { rules: "bfs2026" | "bbr29"; setRules: (r: "bfs2026" | "bbr29") => void; fgeo: number; kommun: string | null }) {
  const t = useT();
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", fontSize: 12.5 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ color: "var(--muted)" }}>{t("Rules")}</span>
        <select value={rules} onChange={(e) => setRules(e.target.value as "bfs2026" | "bbr29")}
          style={{ padding: "5px 8px", borderRadius: 5, border: "1px solid var(--line-strong)", fontSize: 12.5, background: "#fff" }}>
          <option value="bfs2026">{t("Boverket BFS 2026:9 (from 1 Oct 2026)")}</option>
          <option value="bbr29">{t("BBR 29 (permits applied for before 1 Oct 2027)")}</option>
        </select>
      </label>
    </div>
  );
}

/** The electricity the heating system buys in a year (heat pumps; district heating = 0), from the
 *  simulation with the Swedish standard user values (what the building is expected to use). */
export function heatingElectricityKwh(s: VariantSummary): number | null {
  if (!s.simulated) return null;
  const sys = HVAC_SYSTEMS.find((x) => x.id === heatingIdOf(s.variant)) ?? HVAC_SYSTEMS[0]!;
  if (sys.carrier !== "electricity") return 0;
  return s.operational.reduce((a, o) => a + (o.heatNeedKwh + o.dhwNeedKwh) / sys.spf.base, 0);
}

/** One row per option: both energy rules side by side - Boverket's new rules (BFS 2026:9) and
 *  BBR 29 (still allowed for permits applied for before 1 Oct 2027) - plus, when given, the
 *  electricity the solar panels make and the heating system uses (2026-12-04). */
export function ComplianceTable({ summaries, shortlist, notSimulatedNote, pvKwh }: {
  summaries: VariantSummary[]; rules?: "bfs2026" | "bbr29";
  shortlist?: { isOn: (id: string) => boolean; toggle: (id: string) => void; canAdd: boolean };
  notSimulatedNote?: string;
  /** Solar panels' production a year, all buildings (the same for every option); undefined = no column. */
  pvKwh?: number | null;
}) {
  const t = useT();
  const ok = (b: boolean | null) => b == null ? "—" : b
    ? <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--good)" }}><CheckCircle2 size={14} /> {t("Meets")}</span>
    : <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--bad)" }}><XCircle size={14} /> {t("Above the limit")}</span>;
  const worstBy = (s: VariantSummary, f: (p: VariantSummary["bfs"][number]) => number) => s.bfs.length ? Math.max(...s.bfs.map(f)) : null;
  const elec = pvKwh !== undefined;
  const group = (label: string, span: number, title?: string) => (
    <th colSpan={span} title={title} style={{ ...th, textAlign: "center", borderBottom: "1px solid var(--line)", borderLeft: "1px solid var(--line)" }}>{label}</th>
  );
  const sep = { borderLeft: "1px solid var(--line)" };
  const mwh = (k: number | null) => (k == null ? "—" : `${fmt(k / 1000, 0)} MWh`);
  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            {shortlist && <th style={{ ...th, width: 30 }} rowSpan={2} title={t("Take forward to Steps 3-5")}>{t("Take forward")}</th>}
            <th style={th} rowSpan={2}>{t("Option")}</th>
            {group(t("Boverket's new rules, BFS 2026:9 (from 1 Oct 2026)"), 6)}
            {group(t("BBR 29 (permits applied for before 1 Oct 2027)"), 3)}
            {elec && group(t("Electricity a year"), 2)}
          </tr>
          <tr>
            <th style={{ ...th, textAlign: "right", ...sep }} title={t("Bought energy, weighted by energy carrier, per m² heated floor a year (kWh/m²·yr)")}>{t("Energy performance number")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Limit")}</th>
            <th style={th}>{t("Energy class")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("Average U-value (Um): how much heat the whole envelope - walls, roof, ground slab and windows together - lets through per m² and degree, thermal bridges included. Lower = better insulated. Limit 0.40 W/m²K.")}>
              {t("Envelope insulation, avg U")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t("Electric power for heating (Pel): the electricity the heating and hot water draw on the coldest design day, per m² heated floor. Limits the load on the grid; district heating draws none.")}>
              {t("Heating power, W/m²")}</th>
            <th style={th}>{t("Meets")}</th>
            <th style={{ ...th, textAlign: "right", ...sep }} title={t("Primary energy number (kWh/m²·yr) under BBR 29")}>{t("Primary energy number")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Limit")}</th>
            <th style={th}>{t("Meets")}</th>
            {elec && <>
              <th style={{ ...th, textAlign: "right", ...sep }} title={t("What the solar panels on the roofs make in a year (Step 2, Solar panels) - the same for every option")}>{t("Solar panels make")}</th>
              <th style={{ ...th, textAlign: "right" }} title={t("Electricity the heat pump uses for heating and hot water in a year; district heating uses none")}>{t("Heating system uses")}</th>
            </>}
          </tr>
        </thead>
        <tbody>
          {summaries.map((s) => {
            const req = s.bfs.length ? s.bfs.reduce((a, p) => a + p.requirement * p.atempM2, 0) / Math.max(1, s.bfs.reduce((a, p) => a + p.atempM2, 0)) : null;
            const um = worstBy(s, (p) => p.um), umLim = s.bfs[0]?.umLimit ?? null;
            const pel = worstBy(s, (p) => p.pel), pelLim = s.bfs[0]?.pelLimit ?? null;
            const epLim = s.operational[0]?.epLimit ?? null;
            const hel = heatingElectricityKwh(s);
            const on = shortlist?.isOn(s.variant.id) ?? false;
            return (
              <tr key={s.variant.id} style={{ background: on ? "rgba(31,92,75,0.05)" : undefined }}>
                {shortlist && (
                  <td style={td}>
                    <input type="checkbox" checked={on} disabled={!on && !shortlist.canAdd} onChange={() => shortlist.toggle(s.variant.id)}
                      title={!on && !shortlist.canAdd ? t("At most {n} options can be taken forward", { n: MAX_SHORTLIST }) : undefined} />
                  </td>
                )}
                <td style={td}><span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                  <span style={{ width: 9, height: 9, borderRadius: 99, background: s.variant.color }} />{s.variant.name}
                  {s.variant.reference && <span style={{ fontSize: 10.5, color: "var(--muted)", border: "1px solid var(--line-strong)", borderRadius: 3, padding: "0 4px" }}>{t("reference")}</span>}
                </span></td>
                <td style={{ ...tdNum, fontWeight: 700, ...sep }}>{s.etal == null ? "—" : fmt(s.etal, 1)}</td>
                <td style={tdNum}>{req == null ? "—" : `≤ ${fmt(req, 1)}`}</td>
                <td style={td}><ClassBadge cls={s.energyClass} /></td>
                <td style={{ ...tdNum, color: um != null && umLim != null && um > umLim ? "var(--bad)" : tdNum.color }}>
                  {um == null ? "—" : `${um.toFixed(2)} / ${umLim?.toFixed(2)}`}</td>
                <td style={{ ...tdNum, color: pel != null && pelLim != null && pel > pelLim ? "var(--bad)" : tdNum.color }}>
                  {pel == null ? "—" : `${fmt(pel, 1)} / ${fmt(pelLim ?? 0, 1)}`}</td>
                <td style={td}>{s.etal == null ? (notSimulatedNote ?? "—") : ok(s.meetsBfs)}</td>
                <td style={{ ...tdNum, fontWeight: 700, ...sep }}>{s.epKwhM2 == null ? "—" : fmt(s.epKwhM2, 0)}</td>
                <td style={tdNum}>{epLim == null ? "—" : `≤ ${fmt(epLim, 0)}`}</td>
                <td style={td}>{ok(s.meetsBbr)}</td>
                {elec && <>
                  <td style={{ ...tdNum, ...sep }}>{pvKwh === 0 ? t("no panels") : mwh(pvKwh)}</td>
                  <td style={tdNum}>{hel === 0 ? t("none (district heating)") : mwh(hel)}</td>
                </>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** What the numbers are, with the sources. */
export function RulesNote({ uses }: { rules?: "bfs2026" | "bbr29"; uses: string[] }) {
  const t = useT();
  return (
    <p style={{ fontSize: 11.5, color: "var(--muted)", margin: "10px 0 0", lineHeight: 1.55, display: "flex", gap: 6 }}>
      <Info size={13} style={{ flexShrink: 0, marginTop: 2 }} />
      <span>
        {t("Energy performance number (kWh/m² Atemp a year): bought energy for heating, hot water, ventilation and building services × weighting factor (electricity 1.8, district heating 0.7) ÷ Atemp, calculated with Boverket's standard use for the building type (21 °C, 3.7 W/m² internal heat, 25 kWh/m² hot water and 0.35 l/s·m² outdoor air for apartment buildings). The requirement and the classes follow the municipality's Fgeo. A0 = a zero-emission building: class A, no fossil fuel burned on site, and controls that respond to external signals (required for new homes). Um includes 20 % for thermal bridges; Pel is indicative (the heat pump's seasonal efficiency is used at the design temperature). Sources: {s}.", { s: BFS2026_SOURCE })}{" "}
        {t("Primary energy number under BBR 29 (BFS 2020:4): limits {l}. Allowed for building permits applied for before 1 October 2027.",
          { l: uses.map((u) => `${t(BBR_EP_LIMIT[u]?.label ?? u)} ${BBR_EP_LIMIT[u]?.limit ?? "—"}`).join(", ") })}
      </span>
    </p>
  );
}
