/* Framtiden AB → Climate goal → Rent and profitability (2026-12-08).

   Rent today  the median rent per m² a year of the building's apartments advertised on Boplats
               (tools/framtiden/build_portfolio_rents.py); a building with none advertised gets
               Poseidon's average. Rent is per m² of living area, so the building's rent = that ×
               its living area (heated area × a share, editable).
   After       Swedish rents follow the utility value to the tenant (bruksvärdessystemet,
               12 kap. 55 § jordabalken) and include heating, so the energy saved is the landlord's
               and energy measures on their own normally give no rent increase (Boverket, the
               Swedish Union of Tenants); better comfort (less draught, better air) can support a
               small one, negotiated case by case. Default 0 % per part, editable.
               A renovation that also raises the standard (kitchens, bathrooms, pipes) does raise the
               rent: shown as a "what if" only, because its cost is not in this tool.
   Profitable  the energy saving plus the rent increase over the study period pays back the
               investment (net present value ≥ 0). Break-even rent increase = the yearly rent
               increase that would make the net present value zero, as a share of today's rent.
   Future      today's and the renovated rent in a chosen year, with a yearly general increase.
   Burden      a typical apartment's rent a year ÷ the median disposable income per person in the
               building's neighbourhood (SCB, DeSO; tools/framtiden/build_portfolio_social.py). */
import type { Assumptions, Result } from "./climate";

export interface RentAssumptions {
  win: number; wall: number; roof: number; floor: number; ftx: number;   // rent increase per renewed part, share
  standard: number;                       // what-if: rent increase if the standard is raised too, share
  avgRent: number;                        // SEK per m² living area a year, when nothing is advertised
  livingShare: number;                    // living area ÷ heated area
  growth: number;                         // yearly general rent increase
  year: number;                           // show rents in this year
}
export const RENT_DEFAULTS: RentAssumptions = {
  win: 0, wall: 0, roof: 0, floor: 0, ftx: 0, standard: 0.24,
  avgRent: 1510, livingShare: 0.8, growth: 0.03, year: 2035,
};
export const RENT_SOURCES: Record<keyof RentAssumptions, string> = {
  win: "Energy measures normally give no rent increase: rents include heating, so the saving is the landlord's (bruksvärdessystemet, 12 kap. 55 § jordabalken; Boverket; the Swedish Union of Tenants, Renovera Sverige 2022). A small increase for clearly better comfort is negotiable; no court ruling sets one.",
  wall: "As windows.",
  roof: "As windows.",
  floor: "As windows.",
  ftx: "Better indoor air can count as utility value: 0-3 % is the plausible range, no ruling found.",
  standard: "Measured increases when the standard is raised too: careful stepwise renovation +13-15 % (KTH 2020), deep renovation to a rebuilt standard +24 % and to new-build standard +53 % (Brogården, Alingsåshem, KTH 2020), full standard renovations +30-60 % (Swedish Union of Tenants 2022; University of Gothenburg 2023).",
  avgRent: "Poseidon's average rent for homes 2024 (annual report: 1,405 SEK/m²) with the negotiated increases for 2025 (+4.45 %) and 2026 (+2.9 %).",
  livingShare: "Living area as a share of heated area in apartment blocks (stairwells, walls and basements are heated but not let) - a typical ratio; replace with Poseidon's own figures.",
  growth: "Framtiden group's negotiated yearly increases: 2023 4.25 %, 2024 5.35 %, 2025 4.45 %, 2026 2.9 %.",
  year: "The year the future rents are shown for.",
};
export const THIS_YEAR = 2026;

export interface RentData { ads_from: string | null; ads_to: string | null; declarations: Record<string, { units: Unit[]; sek_m2_year: number | null }> }
export interface Unit { address: string; rooms: number | null; m2: number | null; floor: string | null; rent: number; seen: string; url: string }
export interface SocialData { year: string; gothenburg_median: number | null; declarations: Record<string, { deso: string; income: number | null }> }

const annuity = (r: number, n: number) => (r <= 0 ? n : (1 - Math.pow(1 + r, -n)) / r);
const PART_KEY = { Windows: "win", Walls: "wall", Roof: "roof", Floor: "floor" } as const;

export interface RentResult {
  units: Unit[]; source: "boplats" | "average";
  rentM2: number;                 // today, SEK per m² living area a year
  living: number;                 // m²
  rentYear: number; rentAfterYear: number; increase: number;   // SEK a year; increase share
  extraRentYear: number;
  npvWithRent: number; profitable: boolean;
  breakEven: number | null;       // rent increase share that makes the net present value zero (null = nothing to do)
  standardYear: number;           // what-if rent a year if the standard is raised too
  future: number; futureAfter: number;   // rent a year in the chosen year, today's / renovated
  flatRentMonth: number;          // a typical apartment's rent a month (median advertised, else average size × rent)
  income: number | null; deso: string | null; burden: number | null;   // typical rent a year ÷ income
}

export function rentOf(fid: number, atemp: number, apartments: number | null, x: Result, a: Assumptions, ra: RentAssumptions,
                       rents: RentData | null, social: SocialData | null): RentResult {
  const rd = rents?.declarations[String(fid)];
  const units = rd?.units ?? [];
  const rentM2 = rd?.sek_m2_year ?? ra.avgRent;
  const living = atemp * ra.livingShare;
  const rentYear = rentM2 * living;
  let increase = 0;
  for (const m of Object.values(x.pkg.parts)) if (m) increase += ra[PART_KEY[m.part]];
  if (x.pkg.ftx) increase += ra.ftx;
  const rentAfterYear = rentYear * (1 + increase);
  const extraRentYear = rentAfterYear - rentYear;
  const ann = annuity(a.rate, a.years);
  const npvWithRent = x.npv + ann * extraRentYear;
  const g = Math.pow(1 + ra.growth, Math.max(0, ra.year - THIS_YEAR));
  const sorted = units.map((u) => u.rent).sort((p, q) => p - q);
  const flatRentMonth = sorted.length ? sorted[Math.floor(sorted.length / 2)]
    : (rentM2 * (apartments ? living / apartments : 65)) / 12;
  const so = social?.declarations[String(fid)];
  const income = so?.income ?? null;
  return {
    units, source: rd?.sek_m2_year ? "boplats" : "average", rentM2, living, rentYear, rentAfterYear, increase, extraRentYear,
    npvWithRent, profitable: x.changed && npvWithRent >= 0,
    breakEven: x.changed ? Math.max(0, -x.npv / ann) / rentYear : null,
    standardYear: rentYear * (1 + ra.standard),
    future: rentYear * g, futureAfter: rentAfterYear * g,
    flatRentMonth, income, deso: so?.deso ?? null, burden: income ? (flatRentMonth * 12) / income : null,
  };
}
