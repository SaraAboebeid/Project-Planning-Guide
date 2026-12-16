/* Renovation Step 5 - residents and overheating in the report (2026-12-16).
   Each building in the plan is matched to Poseidon's register building it stands in (its centre
   inside the outline, else the nearest outline within 40 m), then shows the same numbers as the
   Framtiden AB Residents view: residents and heat-vulnerable people (GAPSIM synthetic population),
   households paying more than the rent limit today and after the rent increase (Boplats rents, SCB
   income), and overheating above 26 °C today and after the envelope measures, in the climate chosen
   there. The assumptions are the ones saved in the Residents view. */
import { useEffect, useMemo, useState } from "react";
import { useT } from "@planner/i18n";
import { Card, th, td, tdNum } from "../newdev/shared";
import { fmtN } from "./model";
import { usePortfolio, type MapBuilding } from "../portfolio/portfolioData";
import { loadSaved } from "../portfolio/assumptionStore";
import type { RentData, SocialData } from "../portfolio/rent";
import {
  CLIMATE_NAMES, COOL_BANDS, INCREASE_PRESETS, RES_DEFAULTS, coolBand, residentsOf, scaleResidents,
  type BuildingsData, type PopData, type ResidentAssumptions, type Residents,
} from "../portfolio/residentsModel";

type Loaded = { pop: PopData; rents: RentData; social: SocialData; bld: BuildingsData };
let dataP: Promise<Loaded> | null = null;
const loadAll = () => (dataP ??= Promise.all([
  import("../portfolio/portfolioPopulation.json"), import("../portfolio/portfolioRents.json"),
  import("../portfolio/portfolioSocial.json"), import("../portfolio/portfolioBuildings.json"),
]).then(([a, b, c, d]) => ({
  pop: (a.default ?? a) as unknown as PopData, rents: (b.default ?? b) as unknown as RentData,
  social: (c.default ?? c) as unknown as SocialData, bld: (d.default ?? d) as unknown as BuildingsData,
})));

const inRing = (x: number, y: number, ring: [number, number][]) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!, [xj, yj] = ring[j]!;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
/** Metres from a point to the nearest corner-centre of an outline (good enough to pick the closest building). */
const distM = (lon: number, lat: number, ring: [number, number][]) => {
  const cx = ring.reduce((s, p) => s + p[0], 0) / ring.length, cy = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  return Math.hypot((cx - lon) * 111320 * Math.cos((lat * Math.PI) / 180), (cy - lat) * 110540);
};
function matchBuilding(lon: number, lat: number, bs: MapBuilding[]): MapBuilding | null {
  const hit = bs.find((b) => !b.plot && inRing(lon, lat, b.ring));
  if (hit) return hit;
  let best: MapBuilding | null = null, bd = 40;
  for (const b of bs) { if (b.plot) continue; const d = distM(lon, lat, b.ring); if (d < bd) { bd = d; best = b; } }
  return best;
}

export interface ReportRow { id: string; lat: number; lon: number; addr: string }

export default function ReportResidents({ rows, H2 }: { rows: ReportRow[]; H2: (p: { children: React.ReactNode }) => React.ReactElement }) {
  const t = useT();
  const pf = usePortfolio();
  const [data, setData] = useState<Loaded | null>(null);
  useEffect(() => { let alive = true; void loadAll().then((d) => { if (alive) setData(d); }); return () => { alive = false; }; }, []);
  const ra = useMemo(() => loadSaved().ra, []);
  const res: ResidentAssumptions = useMemo(() => {
    try { return { ...RES_DEFAULTS, ...JSON.parse(localStorage.getItem("ft-portfolio-residents") ?? "{}") }; } catch { return RES_DEFAULTS; }
  }, []);

  const list = useMemo(() => {
    if (!pf || !data) return null;
    return rows.map((row) => {
      const mb = matchBuilding(row.lon, row.lat, pf.buildings);
      const b = mb ? data.bld.buildings[mb.key] : undefined;
      const d = mb?.decl ?? null;
      const r0 = d ? residentsOf(d.id, d.heated_m2, data.pop, data.rents, data.social, ra, res) : null;
      const r: Residents | null = r0 && b ? scaleResidents(r0, b.share) : null;
      return { row, r, cool: b?.cool?.[res.climate] ?? null, coolFrom: b?.cool_from ?? null };
    });
  }, [pf, data, rows, ra, res]);

  if (!list) return null;
  const matched = list.filter((x) => x.r);
  const sum = (f: (r: Residents) => number) => matched.reduce((s, x) => s + f(x.r!), 0);
  const hot = (i: 0 | 1) => list.reduce((s, x) => s + (x.r && x.cool && coolBand(x.cool[i]) >= 2 ? x.r.vulnerable : 0), 0);
  const inc = INCREASE_PRESETS.find((p) => Math.abs(p.v - res.increase) < 1e-9);
  const band = (v: number | null | undefined) => (v == null ? "—" : `${fmtN(v, 1)} · ${t(COOL_BANDS[coolBand(v)].label)}`);
  const bandColor = (v: number | null | undefined) => (v != null && coolBand(v) >= 2 ? "var(--bad)" : undefined);
  const pct = (a: number, b: number) => (b > 0 ? `${fmtN((a / b) * 100)} %` : "—");

  return (
    <Card>
      <H2>{t("Residents and overheating")}</H2>
      {matched.length === 0 ? (
        <p style={{ fontSize: 13, color: "var(--muted)", margin: 0 }}>{t("None of the buildings in the plan matched a building in Poseidon's register, so there are no resident figures.")}</p>
      ) : (<>
        <ul style={{ margin: "0 0 10px", paddingLeft: 18, lineHeight: 1.8, fontSize: 14 }}>
          <li>{t("About {p} residents in {h} households live in {n} of the {m} buildings; about {v} of them are heat-vulnerable (aged 80 or over, small children aged 0-5, or aged 65-79 living alone).", {
            p: fmtN(sum((r) => r.persons)), h: fmtN(sum((r) => r.households)), n: matched.length, m: rows.length, v: fmtN(sum((r) => r.vulnerable)) })}</li>
          <li>{t("Households paying more than {l} % of their income in rent: about {a} ({ap}) today, {b} ({bp}) after a rent increase of {i}.", {
            l: fmtN(res.threshold * 100), a: fmtN(sum((r) => r.overToday)), ap: pct(sum((r) => r.overToday), sum((r) => r.households)),
            b: fmtN(sum((r) => r.overAfter)), bp: pct(sum((r) => r.overAfter), sum((r) => r.households)),
            i: inc ? t(inc.label) : `${fmtN(res.increase * 100)} %` })}</li>
          <li style={{ color: hot(1) > hot(0) ? "var(--bad)" : undefined }}>{t("Heat-vulnerable residents in buildings with high or very high overheating ({c}): about {a} today, {b} after the envelope measures.", {
            c: t(CLIMATE_NAMES[res.climate]), a: fmtN(hot(0)), b: fmtN(hot(1)) })}</li>
        </ul>
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th}>{t("Building")}</th><th style={th}>{t("Neighbourhood")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Residents")}</th><th style={{ ...th, textAlign: "right" }}>{t("Heat-vulnerable")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Rent per m²")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Over the limit today")}</th><th style={{ ...th, textAlign: "right" }}>{t("Over the limit after")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Overheating today, kWh/m²")}</th><th style={{ ...th, textAlign: "right" }}>{t("After renovation")}</th>
            </tr></thead>
            <tbody>{list.map(({ row, r, cool, coolFrom }) => (
              <tr key={row.id}>
                <td style={{ ...td, fontWeight: 600 }}>{row.addr}</td>
                <td style={td}>{r?.areaName ?? "—"}</td>
                <td style={tdNum}>{r ? fmtN(r.persons) : "—"}</td>
                <td style={tdNum}>{r ? fmtN(r.vulnerable) : "—"}</td>
                <td style={tdNum}>{r ? `${fmtN(r.rentM2)}${r.rentSource === "average" ? "*" : ""}` : "—"}</td>
                <td style={tdNum}>{r ? `${fmtN(r.overToday)} (${pct(r.overToday, r.households)})` : "—"}</td>
                <td style={tdNum}>{r ? `${fmtN(r.overAfter)} (${pct(r.overAfter, r.households)})` : "—"}</td>
                <td style={{ ...tdNum, color: bandColor(cool?.[0]) }}>{band(cool?.[0])}{coolFrom === "declaration" ? "†" : ""}</td>
                <td style={{ ...tdNum, color: bandColor(cool?.[1]) }}>{band(cool?.[1])}{coolFrom === "declaration" ? "†" : ""}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <p style={{ fontSize: 12, color: "var(--muted)", margin: "6px 0 0" }}>
          {t("Residents: GAPSIM synthetic population of Gothenburg (Chalmers, 2024), split over the buildings by floor area. Rents: Boplats adverts for the building's energy declaration; * = Poseidon's average where there are none. Income: SCB median and mean per small area. Overheating = the heat that would have to be removed to keep indoors at most 26 °C (the Public Health Agency's summer guide value), kWh per m² a year, from the energy model; † = from a building of the same declaration. Bands: {b} - this tool's own, not an official limit. After renovation = new windows, walls, roof and ground floor insulation; heat recovery is left out because the model has no summer bypass. Assumptions as saved in Framtiden AB's Residents view. Estimates, not a survey of the actual tenants.", {
            b: COOL_BANDS.map((x, i) => `${t(x.label)} ${i === 0 ? `< ${x.to}` : x.to == null ? `≥ ${COOL_BANDS[i - 1].to}` : `${COOL_BANDS[i - 1].to}–${x.to}`}`).join(", ") })}
        </p>
      </>)}
    </Card>
  );
}
