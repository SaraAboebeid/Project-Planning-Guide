/* Solar panels on the roof (2026-12-30, user): a building's PV system, sized as a share of its roof,
   with every PVGIS setting under "Advanced settings". Saved with the building's other choices under the
   key "PV" (JSON of PvSpec; "" = none), so it travels with Option A / B / C, copies and merges.

   Production: PVGIS v5.3 hourly output for the building's position and the panel settings, averaged over
   2019–2023 (backend /api/poseidon/pv-series, cached). Self-use: each hour, the building uses solar power up
   to its own electricity use at that hour (property electricity - fans, pumps, lifts, shared lighting -
   spread evenly over the year); the rest is sold. Solar power is NOT counted in the climate goal, which
   is primary energy for heating and hot water. */
import { useEffect, useState, useSyncExternalStore } from "react";

export type PvTech = "crystSi" | "CIS" | "CdTe" | "Unknown";
export interface PvSpec {
  roofPct: number;            // share of the roof covered with panels, %
  angle: number;              // tilt from horizontal, degrees
  aspect: number;             // PVGIS azimuth: 0 = south, -90 = east, 90 = west
  optimal: boolean;           // let PVGIS pick tilt and orientation
  tech: PvTech;
  mounting: "free" | "building";
  loss: number;               // system losses, %
  raddb: "PVGIS-SARAH3" | "PVGIS-ERA5";
  horizon: boolean;           // shading by the surrounding terrain
  kwpPerM2: number;           // panel power per m² of roof covered
  costKwp: number | null;     // SEK/kWp excl. VAT; null = by system size (the sourced figures below)
  ownUseKwhM2: number;        // the building's own electricity use that solar power can replace, kWh per m² heated area a year
}

/** Every number with its source (shown in Assumptions and the panel's tooltips). */
export const PV_ASSUMPTIONS = {
  kwpPerM2: { value: 0.2, source: "Modern crystalline modules ≈ 21 % efficient ≈ 0.2 kWp per m² of panel; panels on a flat roof need gaps between rows, so cover less of the roof", provisional: true },
  costSmall: { value: 12100, source: "Swedish Energy Agency / IEA PVPS National Survey Report Sweden 2024 (via Energify): 10–100 kW systems on apartment buildings, SEK/kWp excl. VAT", provisional: true },
  costLarge: { value: 9400, source: "Same source: 100–250 kW systems, SEK/kWp excl. VAT", provisional: true },
  buySek: { value: 1.16, source: "Electricity a self-used kWh replaces: spot ≈ 0.60 (Nord Pool SE3) + grid fee ≈ 0.20 (Göteborg Energi Nät) + energy tax 0.36 (2026) SEK/kWh, excl. VAT", provisional: true },
  sellSek: { value: 0.65, source: "Paid for exported power: spot ≈ 0.60 + grid benefit ≈ 0.05 SEK/kWh; the 60 öre/kWh tax credit ended 1 January 2026 (prop. 2024/25:109)", provisional: true },
  lifeYr: { value: 25, source: "IVL, LCA instructions for building projects 2024-06, appendix S5 table 11: solar panels replaced after 25 years", provisional: false },
  degradation: { value: 0.005, source: "Jordan & Kurtz (2013), NREL: median output loss ≈ 0.5 % a year", provisional: true },
  omShare: { value: 0.01, source: "Assumed: inspection, cleaning and one inverter replacement over the panel life ≈ 1 % of the investment a year (no published source)", provisional: true },
  ownUseKwhM2: { value: 7.0, source: "Göteborg median property electricity of apartment buildings: energy certificates (EgiFastighet ÷ Atemp), 7,632 certificates", provisional: false },
} as const;

export const PV_DEFAULT: PvSpec = {
  roofPct: 50, angle: 30, aspect: 0, optimal: false, tech: "crystSi", mounting: "free", loss: 14,
  raddb: "PVGIS-SARAH3", horizon: true, kwpPerM2: PV_ASSUMPTIONS.kwpPerM2.value, costKwp: null, ownUseKwhM2: PV_ASSUMPTIONS.ownUseKwhM2.value,
};

export const PV_KEY = "PV";
export function pvOf(code: string | undefined | null): PvSpec | null {
  if (!code) return null;
  try { return { ...PV_DEFAULT, ...(JSON.parse(code) as Partial<PvSpec>) }; } catch { return null; }
}
export const pvCode = (s: PvSpec | null) => (s ? JSON.stringify(s) : "");

/** Cost per kWp for a system size (excl. VAT): the user's own, else by size. */
export const costPerKwp = (s: PvSpec, kwp: number) => s.costKwp ?? (kwp > 100 ? PV_ASSUMPTIONS.costLarge.value : PV_ASSUMPTIONS.costSmall.value);

/* ── PVGIS hourly output per kWp (8,760 hours), fetched once per position + settings ── */
export interface PvSeries { hourly: number[]; yearly: number; monthly: number[]; angle: number; aspect: number; raddb: string; years: string }
type Entry = { state: "loading" } | { state: "ok"; series: PvSeries } | { state: "unavailable" } | { state: "error"; message: string };
const cache = new Map<string, Entry>();
/** What each cache key asked for, so a failed request can be sent again. */
const asked = new Map<string, [number, number, PvSpec]>();
const subs = new Set<() => void>();
let ver = 0;
const emit = () => { ver++; subs.forEach((f) => f()); };
const useVer = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => ver);
/** Re-render when any PVGIS result arrives. */
export const usePvVersion = useVer;

const reqOf = (lat: number, lon: number, s: PvSpec) => ({ lat, lon, angle: s.angle, aspect: s.aspect, optimal: s.optimal, loss: s.loss,
  tech: s.tech, mounting: s.mounting, raddb: s.raddb, horizon: s.horizon });
const keyOf = (lat: number, lon: number, s: PvSpec) => JSON.stringify(reqOf(Math.round(lat * 1000) / 1000, Math.round(lon * 1000) / 1000, s));

function fetchSeries(lat: number, lon: number, s: PvSpec) {
  const k = keyOf(lat, lon, s);
  const e = cache.get(k);
  if (e && e.state !== "unavailable") return;
  asked.set(k, [lat, lon, s]);
  cache.set(k, { state: "loading" }); emit();
  void fetch("/api/poseidon/pv-series", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(reqOf(lat, lon, s)) })
    .then(async (r) => {
      if (r.ok) { cache.set(k, { state: "ok", series: await r.json() as PvSeries }); return; }
      const j = await r.json().catch(() => ({}));
      cache.set(k, r.status === 503 ? { state: "unavailable" } : { state: "error", message: String(j.detail ?? `HTTP ${r.status}`) });
    })
    .catch(() => { cache.set(k, { state: "unavailable" }); })
    .finally(emit);
}
/** The hourly series for one building's settings (fetches it when needed). */
export function usePvSeries(lat: number | null, lon: number | null, s: PvSpec | null): Entry | null {
  useVer();
  const k = lat != null && lon != null && s ? keyOf(lat, lon, s) : null;
  useEffect(() => { if (k && lat != null && lon != null && s) fetchSeries(lat, lon, s); }, [k]);   // eslint-disable-line react-hooks/exhaustive-deps
  return k ? cache.get(k) ?? { state: "loading" } : null;
}
/** Many buildings at once (the Wizard's tables, staged plan, report). Returns a version that changes as results arrive. */
export function usePvSeriesMany(items: { lat: number; lon: number; s: PvSpec }[]): number {
  const v = useVer();
  const keys = items.map((i) => keyOf(i.lat, i.lon, i.s)).join("|");
  useEffect(() => { for (const i of items) fetchSeries(i.lat, i.lon, i.s); }, [keys]);   // eslint-disable-line react-hooks/exhaustive-deps
  return v;
}
export const seriesFor = (lat: number, lon: number, s: PvSpec): Entry | undefined => cache.get(keyOf(lat, lon, s));
/** PVGIS down: try again in a minute while something is waiting for it. */
export function usePvRetry(active: boolean) {
  const [, force] = useState(0);
  useEffect(() => {
    if (!active) return;
    const h = setInterval(() => {
      for (const [k, e] of cache) if (e.state === "unavailable") { const a = asked.get(k); if (a) fetchSeries(...a); }
      force((x) => x + 1);
    }, 60_000);
    return () => clearInterval(h);
  }, [active]);
}

/** A building's position: the middle of its outline ([lon, lat] points). */
export function centreOf(poly: [number, number][] | undefined | null): { lat: number; lon: number } | null {
  if (!poly?.length) return null;
  const lon = poly.reduce((s, p) => s + p[0], 0) / poly.length, lat = poly.reduce((s, p) => s + p[1], 0) / poly.length;
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

/* ── the system's figures ── */
export interface PvResult {
  areaM2: number; kwp: number;
  productionKwh: number; selfKwh: number; exportKwh: number; selfShare: number;
  monthlyKwh: number[];
  investSek: number; costKwp: number;
  saveSekYr: number;          // first year: bought electricity avoided + exported power sold
  omSekYr: number;
  lccBenefitSek: number;      // present value over the study period: savings − investment − replacements − upkeep
  paybackYr: number | null;
  co2AvoidKgYr: number;       // electricity no longer bought or fed to the grid × the electricity climate factor
  lifeYr: number;
}
/** priceFactor scales the electricity prices (price futures); years / rate = study period and discount rate. */
export function pvResult(s: PvSpec, roofM2: number, heatedM2: number, series: PvSeries, years: number, rate: number,
  elCarbonKgKwh: number, priceFactor = 1): PvResult {
  const areaM2 = Math.max(0, roofM2) * Math.max(0, Math.min(100, s.roofPct)) / 100;
  const kwp = areaM2 * s.kwpPerM2;
  const demandH = (Math.max(0, s.ownUseKwhM2) * Math.max(0, heatedM2)) / 8760;
  let prod = 0, self = 0;
  for (const p1 of series.hourly) { const p = p1 * kwp; prod += p; self += Math.min(p, demandH); }
  const exp = prod - self;
  const ck = costPerKwp(s, kwp), invest = kwp * ck;
  const buy = PV_ASSUMPTIONS.buySek.value * priceFactor, sell = PV_ASSUMPTIONS.sellSek.value * priceFactor;
  const save1 = self * buy + exp * sell, om = invest * PV_ASSUMPTIONS.omShare.value;
  const life = PV_ASSUMPTIONS.lifeYr.value, deg = PV_ASSUMPTIONS.degradation.value;
  let npv = -invest, cum = -invest, payback: number | null = null;
  for (let k = 1; k * life < years; k++) npv -= invest / Math.pow(1 + rate, k * life);   // new panels every 25 years
  for (let y = 1; y <= years; y++) {
    const cash = save1 * Math.pow(1 - deg, (y - 1) % life) - om;   // output falls 0.5 %/yr, back to new after a replacement
    npv += cash / Math.pow(1 + rate, y);
    const prev = cum; cum += cash;
    if (payback == null && cum >= 0 && invest > 0) payback = Math.round((y - 1 + (cash > 0 ? -prev / cash : 0)) * 10) / 10;
  }
  return {
    areaM2, kwp, productionKwh: prod, selfKwh: self, exportKwh: exp, selfShare: prod > 0 ? self / prod : 0,
    monthlyKwh: series.monthly.map((m) => m * kwp), investSek: invest, costKwp: ck, saveSekYr: save1, omSekYr: om,
    lccBenefitSek: npv, paybackYr: payback, co2AvoidKgYr: prod * elCarbonKgKwh, lifeYr: life,
  };
}
/** Average yearly saving over the study period, for the staged plan (which counts a flat yearly saving). */
export function pvAvgSaving(r: PvResult, years: number): number {
  const deg = PV_ASSUMPTIONS.degradation.value, life = PV_ASSUMPTIONS.lifeYr.value;
  let s = 0;
  for (let y = 1; y <= years; y++) s += Math.pow(1 - deg, (y - 1) % life);
  return years > 0 ? (r.saveSekYr * s) / years : r.saveSekYr;
}
