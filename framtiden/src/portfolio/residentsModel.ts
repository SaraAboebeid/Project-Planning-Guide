/* Framtiden AB → Residents (2026-12-16): who lives in each building, what they pay, who could not
   afford a rent increase after renovation, and who is vulnerable in a heatwave.

   Residents   GAPSIM, a synthetic population of Gothenburg for 2019 (Somanath, Thuvander &
               Hollberg 2024, CC BY 4.0; tools/framtiden/build_portfolio_population.py). Its split over
               buildings is not real (every building in a neighbourhood gets about the same number of
               households), so each neighbourhood's mix of apartment households is scaled to the
               declaration's own number of apartments. Figures per building are therefore EXPECTED
               values ("about"), not counts of real people.
   Rent        per m² of living area a year: the median of the building's apartments advertised on
               Boplats (build_portfolio_rents.py), else Poseidon's average (rent.ts). An apartment's
               size = the neighbourhood's apartment sizes rescaled so their mean equals the building's
               living area ÷ apartments.
   Income      equivalised disposable income per person in the building's DeSO area (SCB TAB6684,
               build_portfolio_social.py): log-normal with the area's median and
               sigma = sqrt(2 ln(mean / median)). A household's disposable income = that × its
               consumption units (SCB's scale: first adult 1.00, second 0.51, further adults 0.60,
               first child 0.52, further children 0.42). The area's incomes include owners, so for
               rental tenants this tends to OVERSTATE incomes - the counts below are a lower bound.
   Over the    rent a year > threshold × the household's disposable income. Expected number of
   threshold   households = Σ over household types of count × P(income below rent ÷ threshold).
   Heat        residents aged 80+, children aged 0-5, and people aged 65-79 living alone (the groups
   vulnerable  public-health agencies single out in heatwaves). */
import type { RentAssumptions, RentData, SocialData } from "./rent";

export interface PopArea {
  name: string; households: number; persons: number; age_groups: number[];
  alone65: number; alone80: number; with_children: number; single_parent: number; mean_m2: number | null;
  types: [number, number, number, number][];   // adults, children, apartment m² (10 m² steps), households
}
export interface PopData {
  source: string; age_groups: string[]; missing_areas: string[];
  areas: Record<string, PopArea>;
  declarations: Record<string, { area: string | null; apartments: number | null; apartments_from: "declaration" | "estimate" | null }>;
}

export type ClimateKey = "today" | "2050m" | "2050h" | "2080m" | "2080h";
export const CLIMATE_NAMES: Record<ClimateKey, string> = {
  today: "Today's weather", "2050m": "2050, moderate emissions", "2050h": "2050, high emissions", "2080m": "2080, moderate emissions", "2080h": "2080, high emissions",
};
export interface ResidentAssumptions { threshold: number; increase: number; climate: ClimateKey }
export const RES_DEFAULTS: ResidentAssumptions = { threshold: 0.3, increase: 0, climate: "today" };

/** Per building (tools/framtiden/build_portfolio_buildings.py), keyed like portfolioData.ts. */
export interface BuildingsData {
  climates: ClimateKey[];
  buildings: Record<string, { decl: number; address: string | null; addresses?: string[]; address_from?: "register" | "osm" | "nearest" | null;
    share: number; floor_m2: number;
    cool: Partial<Record<ClimateKey, [number, number]>> | null; cool_from: "model" | "declaration" | null }>;
}
/** Overheating bands on the cooling need to keep indoors at most 25 °C, kWh per m² a year - this tool's own, not an official limit. */
export const COOL_BANDS = [
  { label: "low", to: 5 }, { label: "moderate", to: 10 }, { label: "high", to: 20 }, { label: "very high", to: null },
] as const;
export const coolBand = (v: number) => { const i = COOL_BANDS.findIndex((b) => b.to != null && v < b.to); return i < 0 ? COOL_BANDS.length - 1 : i; };

/** A building's part of its declaration's residents (share = its part of the declaration's floor area). */
export function scaleResidents(r: Residents, s: number): Residents {
  return {
    ...r, apartments: r.apartments == null ? null : r.apartments * s, households: r.households * s, persons: r.persons * s,
    ages: r.ages.map((x) => x * s), alone65: r.alone65 * s, alone80: r.alone80 * s, withChildren: r.withChildren * s,
    singleParent: r.singleParent * s, vulnerable: r.vulnerable * s, overToday: r.overToday * s, overAfter: r.overAfter * s,
    byKind: r.byKind.map((k) => ({ ...k, households: k.households * s, today: k.today * s, after: k.after * s })),
  };
}
/** Rent increase after renovation: measured cases (rent.ts RENT_SOURCES.standard). */
export const INCREASE_PRESETS = [
  { v: 0, label: "Energy measures only (0 %)" },
  { v: 0.14, label: "Careful renovation (+14 %)" },
  { v: 0.24, label: "Deep renovation (+24 %)" },
  { v: 0.53, label: "To new-build standard (+53 %)" },
] as const;
export const DEFAULT_SIGMA = 0.41;   // median of Poseidon's DeSO areas, used when an area has no mean

/** SCB's consumption units for a household. */
export const consumptionUnits = (adults: number, children: number) =>
  1 + (adults >= 2 ? 0.51 : 0) + Math.max(0, adults - 2) * 0.6 + (children >= 1 ? 0.52 : 0) + Math.max(0, children - 1) * 0.42;

/** Standard normal cumulative distribution (Abramowitz & Stegun 7.1.26, error < 1.5e-7). */
export function phi(z: number): number {
  const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

export interface Residents {
  area: string | null; areaName: string | null;
  apartments: number | null; apartmentsFrom: "declaration" | "estimate" | null;
  households: number; persons: number; ages: number[];
  alone65: number; alone80: number; withChildren: number; singleParent: number;
  vulnerable: number;                 // 80+ + 0-5 + 65-79 living alone
  rentM2: number; rentSource: "boplats" | "average"; ads: number;
  flatM2: number | null;              // average apartment, m² living area
  income: number | null; sigma: number;
  overToday: number; overAfter: number;           // expected households
  shareToday: number | null; shareAfter: number | null;
  /** Expected households over the threshold, today and after, per household kind. */
  byKind: { kind: "single" | "couple" | "family" | "single_parent" | "other"; households: number; today: number; after: number }[];
}

const kindOf = (a: number, c: number) => (c > 0 ? (a === 1 ? "single_parent" : "family") : a === 1 ? "single" : a === 2 ? "couple" : "other");

export function residentsOf(fid: number, atemp: number | null, pop: PopData | null, rents: RentData | null, social: SocialData | null,
                            ra: RentAssumptions, r: ResidentAssumptions): Residents | null {
  const pd = pop?.declarations[String(fid)];
  const p = pd?.area ? pop!.areas[pd.area] : undefined;
  if (!pd || !p || !pd.apartments || !p.households) return null;
  const k = pd.apartments / p.households;
  const rd = rents?.declarations[String(fid)];
  const rentM2 = rd?.sek_m2_year ?? ra.avgRent;
  const living = (atemp ?? 0) * ra.livingShare;
  const flatM2 = living > 0 ? living / pd.apartments : p.mean_m2;
  const scale = flatM2 && p.mean_m2 ? flatM2 / p.mean_m2 : 1;
  const so = social?.declarations[String(fid)] as ({ income: number | null; mean?: number | null; deso: string } | undefined);
  const income = so?.income ?? null;
  const sigma = income && so?.mean && so.mean > income ? Math.sqrt(2 * Math.log(so.mean / income)) : DEFAULT_SIGMA;
  const kinds = new Map<Residents["byKind"][number]["kind"], { households: number; today: number; after: number }>();
  let overToday = 0, overAfter = 0;
  for (const [a, c, m2, n] of p.types) {
    const w = n * k;
    const flat = (m2 || p.mean_m2 || 65) * scale;
    const rent = rentM2 * flat;
    const cu = consumptionUnits(a, c);
    // over the threshold when the household's equivalised income < rent ÷ (threshold × units)
    const pr = (rentYear: number) => (income ? phi((Math.log(rentYear / (r.threshold * cu)) - Math.log(income)) / sigma) : 0);
    const t0 = w * pr(rent), t1 = w * pr(rent * (1 + r.increase));
    overToday += t0; overAfter += t1;
    const kk = kindOf(a, c);
    const cur = kinds.get(kk) ?? { households: 0, today: 0, after: 0 };
    kinds.set(kk, { households: cur.households + w, today: cur.today + t0, after: cur.after + t1 });
  }
  const ages = p.age_groups.map((x) => x * k);
  const alone65 = p.alone65 * k, alone80 = p.alone80 * k;
  return {
    area: pd.area, areaName: p.name, apartments: pd.apartments, apartmentsFrom: pd.apartments_from,
    households: pd.apartments, persons: p.persons * k, ages, alone65, alone80,
    withChildren: p.with_children * k, singleParent: p.single_parent * k,
    vulnerable: (ages[4] ?? 0) + (ages[0] ?? 0) + (alone65 - alone80),
    rentM2, rentSource: rd?.sek_m2_year ? "boplats" : "average", ads: rd?.units.length ?? 0,
    flatM2, income, sigma, overToday, overAfter,
    shareToday: income ? overToday / pd.apartments : null, shareAfter: income ? overAfter / pd.apartments : null,
    byKind: [...kinds.entries()].map(([kind, v]) => ({ kind, ...v })),
  };
}
