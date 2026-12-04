/* Step 2 - renovation prioritisation (2026-12-04): the planner's method (retrofitPriority.ts,
   via Poseidon's ranking.ts). Every building gets a 0-100 priority
     P = wE·E + wF·F + wC·C
   E energy - EPSM RC space heating per m² (40 → 0, 140 → 100)
   F facade - ML + vision-model defect load (left out, weights re-normalised, until inspected)
   C characteristics - age and heated size
   Weights: a preset, sliders, or AHP pairwise judgements with a consistency ratio. Plus a
   verdict per part (walls, windows, roof, floor, heating): service life (IVL), facade defects,
   recorded renovations and U-value against Boverket's renovation requirement. The ticked
   buildings get measures in Step 4. */
import { ListOrdered, Loader2 } from "lucide-react";
import { useT } from "@planner/i18n";
import { Card, SectionTitle, Pill, th, td, tdNum } from "../newdev/shared";
import { CRITERION_COLORS, WEIGHT_PRESETS, type CriterionKey } from "./engine/planner/retrofitPriority";
import { ASSESSED_COMPONENTS, type RecLevel } from "./engine/planner/renovationRecommendations";
import { EQUAL_WEIGHTS, E_HI, E_LO, type WeightMode } from "./engine/ranking";
import type { useRenovation } from "./model";

const C_LABEL: Record<CriterionKey, string> = { E: "Energy (heating need, energy model)", F: "Facade condition", C: "Building characteristics" };
const C_HELP = (t: (k: string, p?: Record<string, string | number>) => string): Record<CriterionKey, string> => ({
  E: t("How much heat the building needs per m² a year, from the energy model (EPSM). {lo} kWh or less gives 0 points, {hi} or more gives 100.", { lo: E_LO, hi: E_HI }),
  F: t("Damage found on facade photos. Cracks and bulging count most; damage only the vision model saw counts half. Buildings without photos are ranked without this criterion."),
  C: t("Older and bigger buildings get more points (age 60 %, size 40 %)."),
});
export const LEVEL_COLOR: Record<RecLevel, string> = { needed: "#b42318", consider: "#a65d06", ok: "#1e7a4f", unknown: "#8a857a" };
export const LEVEL_LABEL: Record<RecLevel, string> = { needed: "Needed", consider: "Consider", ok: "OK", unknown: "Unknown" };
export const PART_SHORT: Record<string, string> = { Walls: "Walls", Windows: "Windows", Roof: "Roof", Floor: "Floor", "Heating system": "Heating" };
const toSaaty = (s: number) => (s >= 0 ? s + 1 : 1 / (1 - s));
const fromSaaty = (v: number) => (v >= 1 ? Math.round(v - 1) : -Math.round(1 / v - 1));

const bar = (v: number, color: string, w = 90) => (
  <span style={{ display: "inline-block", width: w, height: 8, background: "var(--line)", verticalAlign: "middle" }}>
    <span style={{ display: "block", width: `${Math.max(0, Math.min(100, v))}%`, height: "100%", background: color }} />
  </span>
);

export default function PrioritySection({ m }: { m: ReturnType<typeof useRenovation> }) {
  const t = useT();
  const { weightSettings: ws, weights, ahp, ranked, recs, flagged, rows, rcBusy, setPlan } = m;
  const updateWs = (next: typeof ws) => setPlan({ weights: next });
  const help = C_HELP(t);
  const setFlag = (id: string, on: boolean) => {
    const next = new Set(flagged); if (on) next.add(id); else next.delete(id);
    setPlan({ flagged: [...next] });
  };
  const noModel = rows.filter((r) => !r.rc || r.rc.error);

  return (
    <Card>
      <SectionTitle right={
        <span style={{ display: "inline-flex", gap: 8 }}>
          <button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => setPlan({ flagged: ranked.map(({ r }) => r.id) })}>{t("Plan all")}</button>
          <button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => setPlan({ flagged: ranked.slice(0, 5).map(({ r }) => r.id) })}>{t("Plan the top 5")}</button>
        </span>}>
        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}><ListOrdered size={17} color="var(--accent)" />{t("Renovation prioritisation")}</span>
      </SectionTitle>

      {/* weights */}
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <span style={{ fontSize: 13, color: "var(--muted)" }}>{t("Weights")}:</span>
        {(["manual", "preset", "ahp"] as WeightMode[]).map((md) => (
          <Pill key={md} active={ws.mode === md} onClick={() => updateWs({ ...ws, mode: md })}>
            {t(md === "preset" ? "Preset" : md === "manual" ? "Set weights" : "Pairwise comparison (Analytic Hierarchy Process)")}</Pill>
        ))}
        {ws.mode === "preset" && (
          <select value={ws.preset} onChange={(e) => updateWs({ ...ws, preset: e.target.value })} style={{ padding: "5px 8px", border: "1px solid var(--line-strong)" }}>
            {Object.keys(WEIGHT_PRESETS).map((k) => <option key={k} value={k}>{t(k)}</option>)}
          </select>
        )}
        {ws.mode === "manual" && <button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12.5 }} onClick={() => updateWs({ ...ws, manual: EQUAL_WEIGHTS })}>{t("Equal weights")}</button>}
      </div>
      {ws.mode === "ahp" && (
        <div style={{ marginBottom: 10, padding: "10px 12px", background: "var(--surface-2)", border: "1px solid var(--line)" }}>
          <div style={{ fontSize: 12.5, color: "var(--muted)", marginBottom: 6 }}>{t("Which criterion matters more, and how much? (Saaty 1–9)")}</div>
          {([["E", "F"], ["E", "C"], ["F", "C"]] as [CriterionKey, CriterionKey][]).map(([a, b]) => {
            const k = `${a}>${b}`; const s = fromSaaty(ws.pairs[k] ?? 1);
            return (
              <div key={k} style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13, marginBottom: 4 }}>
                <span style={{ width: 230, textAlign: "right" }}>{t(C_LABEL[a])}</span>
                <input type="range" min={-8} max={8} value={-s} style={{ width: 200 }} onChange={(e) => updateWs({ ...ws, pairs: { ...ws.pairs, [k]: toSaaty(-Number(e.target.value)) } })} />
                <span style={{ width: 200 }}>{t(C_LABEL[b])}</span>
                <span style={{ color: "var(--muted)", fontSize: 12 }}>{s === 0 ? t("equally important") : s > 0 ? `${t(C_LABEL[a])} ${s + 1}× ${t("more important")}` : `${t(C_LABEL[b])} ${-s + 1}× ${t("more important")}`}</span>
              </div>
            );
          })}
          <div style={{ fontSize: 12.5, color: ahp.consistent ? "var(--good)" : "var(--bad)" }}>
            {ahp.consistent ? t("Your judgements are consistent") : t("Your judgements contradict each other - adjust them")} (CR = {ahp.CR.toFixed(2)}, {t("should be 0.10 or less")})
          </div>
        </div>
      )}
      <table style={{ borderCollapse: "collapse", marginBottom: 14 }}>
        <tbody>
          {(["E", "F", "C"] as CriterionKey[]).map((k) => (
            <tr key={k}>
              <td style={{ ...td, fontWeight: 600, width: 250 }}>{t(C_LABEL[k])}</td>
              <td style={{ ...td, width: 220 }}>
                {ws.mode === "manual"
                  ? <input type="range" min={0} max={100} value={Math.round(ws.manual[k] * 100)} style={{ width: 200 }}
                      onChange={(e) => updateWs({ ...ws, manual: { ...ws.manual, [k]: Number(e.target.value) / 100 } })} />
                  : bar(weights[k] * 100, CRITERION_COLORS[k], 200)}
              </td>
              <td style={{ ...tdNum, fontWeight: 700, width: 54 }}>{Math.round(weights[k] * 100)} %</td>
              <td style={{ ...td, whiteSpace: "normal", color: "var(--muted)", fontSize: 12.5 }}>{help[k]}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {(rcBusy || noModel.length > 0) && (
        <p style={{ fontSize: 12.5, color: "var(--muted)", margin: "0 0 8px" }}>
          {rcBusy && <><Loader2 size={12} className="animate-spin" style={{ verticalAlign: "middle" }} /> {t("Energy model: {d} of {n} buildings…", { d: rcBusy.done, n: rcBusy.total })} </>}
          {!rcBusy && noModel.length > 0 && t("{n} buildings have no energy model result yet and are not ranked.", { n: noModel.length })}
        </p>
      )}

      {/* ranking */}
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead><tr>
            <th style={th} title={t("Plan measures for this building in Step 4")}>{t("Plan")}</th>
            <th style={{ ...th, textAlign: "right" }}>{t("Rank")}</th><th style={th}>{t("Building")}</th>
            <th style={th}>{t("Priority (0–100)")}</th>
            <th style={{ ...th, textAlign: "right" }} title={t(C_LABEL.E)}>E</th><th style={{ ...th, textAlign: "right" }} title={t(C_LABEL.F)}>F</th><th style={{ ...th, textAlign: "right" }} title={t(C_LABEL.C)}>C</th>
            <th style={th}>{t("Parts: what needs work")}</th>
            <th style={th}>{t("Why")}</th>
          </tr></thead>
          <tbody>
            {ranked.map(({ p, r }, i) => (
              <tr key={r.id} style={{ verticalAlign: "top" }}>
                <td style={td}><input type="checkbox" checked={flagged.has(r.id)} onChange={(e) => setFlag(r.id, e.target.checked)} aria-label={r.b.addr ?? r.id} /></td>
                <td style={{ ...tdNum, fontWeight: 700 }}>{i + 1}</td>
                <td style={{ ...td, fontWeight: 600 }}>{r.b.addr}</td>
                <td style={td}><span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>{bar(p.P, "var(--accent)")}<b>{Math.round(p.P)}</b></span>
                  {p.confidence < 0.75 && <div style={{ fontSize: 11, color: "var(--warn)" }}>{t("data confidence {c} %", { c: Math.round(p.confidence * 100) })}</div>}</td>
                <td style={tdNum}>{Math.round(p.scores.E.value)}</td>
                <td style={{ ...tdNum, color: p.scores.F.available ? undefined : "var(--muted)" }}>{p.scores.F.available ? Math.round(p.scores.F.value) : "—"}</td>
                <td style={tdNum}>{Math.round(p.scores.C.value)}</td>
                <td style={{ ...td, whiteSpace: "normal", minWidth: 220 }}>
                  <span style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    {ASSESSED_COMPONENTS.map((c) => {
                      const v = recs.get(r.id)?.[c];
                      const lv: RecLevel = v?.level ?? "unknown";
                      return <span key={c} title={`${t(LEVEL_LABEL[lv])}: ${(v?.reasons ?? []).join(" ")}`}
                        style={{ fontSize: 11.5, padding: "1px 6px", border: `1px solid ${LEVEL_COLOR[lv]}`, color: LEVEL_COLOR[lv], fontWeight: lv === "needed" ? 700 : 500 }}>{t(PART_SHORT[c] ?? c)}</span>;
                    })}
                  </span>
                </td>
                <td style={{ ...td, whiteSpace: "normal", fontSize: 12, color: "var(--ink-2)", minWidth: 240 }}>{p.drivers.join(" · ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p style={{ margin: "8px 0 0", fontSize: 11.5, color: "var(--muted)", lineHeight: 1.5 }}>
        {t("Part colours: red = needed now, amber = consider, green = fine - from the part's age against typical service lives (IVL Swedish Environmental Research Institute), facade defects, recorded renovations and its U-value against Boverket's renovation requirement (BBR 9:92). Hover a part for the reasons.")}
      </p>
    </Card>
  );
}
