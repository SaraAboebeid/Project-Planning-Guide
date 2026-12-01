/* Estimated U-value of a part after a renovation recorded WITHOUT a U-value
   (Step 2 "Past renovations": the user knows the year, not the U).

   The part is assumed to have been brought up to what was usual at the time:
     • renovated 2006 or later → Boverket's recommended U-values for altering a
       building, BBR 9:92 (tak 0.13, yttervägg 0.18, golv 0.15, fönster 1.2).
       The table was added in BFS 2011:6 (BBR 19); 2006–2010 renovations are
       given the same level, the closest documented requirement.
     • renovated before 2006 → the U-value TABULA Sweden gives new buildings of
       the period the renovation falls in, same building type (single-family
       house / multi-family; other uses take multi-family as a proxy, like the
       backend's _derive_u_values). Source: TABULA SE archetypes, the same file
       the data pipeline reads (data/sensitivity/…/tabula_swedish_data.json).

   An estimate, never shown as recorded: the table marks it "≈" and says where
   it comes from, and a U-value the user types always wins. */

import { BBR_RENOVATION_U } from "./serviceLifeSE";

export type EstPart = "Walls" | "Roof" | "Windows" | "Floor";

const EST_PARTS: EstPart[] = ["Walls", "Roof", "Windows", "Floor"];
export const BBR_ALTERATION_FROM_YEAR = 2006;
export const BBR_ALTERATION_SOURCE = "Boverket BBR 9:92 (recommended U-values when altering a building)";

/* TABULA Sweden, u_values per archetype (wall / roof / floor / window). */
const TABULA_SE: Record<"SFH" | "MFH", { until: number; period: string; u: Record<EstPart, number> }[]> = {
  SFH: [
    { until: 1960, period: "…1960",     u: { Walls: 0.60, Roof: 0.29, Floor: 0.28, Windows: 2.34 } },
    { until: 1975, period: "1961–1975", u: { Walls: 0.31, Roof: 0.21, Floor: 0.32, Windows: 2.30 } },
    { until: 1985, period: "1976–1985", u: { Walls: 0.21, Roof: 0.15, Floor: 0.27, Windows: 2.01 } },
    { until: 1995, period: "1986–1995", u: { Walls: 0.17, Roof: 0.12, Floor: 0.24, Windows: 1.94 } },
    { until: 2005, period: "1996–2005", u: { Walls: 0.20, Roof: 0.12, Floor: 0.18, Windows: 1.87 } },
  ],
  MFH: [
    { until: 1960, period: "…1960",     u: { Walls: 0.58, Roof: 0.36, Floor: 0.32, Windows: 2.22 } },
    { until: 1975, period: "1961–1975", u: { Walls: 0.41, Roof: 0.20, Floor: 0.26, Windows: 2.22 } },
    { until: 1985, period: "1976–1985", u: { Walls: 0.33, Roof: 0.17, Floor: 0.27, Windows: 2.04 } },
    { until: 1995, period: "1986–1995", u: { Walls: 0.22, Roof: 0.15, Floor: 0.24, Windows: 1.80 } },
    { until: 2005, period: "1996–2005", u: { Walls: 0.20, Roof: 0.13, Floor: 0.21, Windows: 1.97 } },
  ],
};

export interface UEstimate { u: number; basis: string }

/** Estimated U after renovating `part` in `year`; null for parts without one. */
export function estimateRenovationU(part: string, year: number, useCat?: string | null): UEstimate | null {
  if (!EST_PARTS.includes(part as EstPart)) return null;
  const p = part as EstPart;
  if (year >= BBR_ALTERATION_FROM_YEAR) {
    return { u: BBR_RENOVATION_U[p]!, basis: `${BBR_ALTERATION_SOURCE}, renovated ${year}` };
  }
  const type = useCat === "bostad_enfamilj" ? "SFH" : "MFH";
  const row = TABULA_SE[type].find((r) => year <= r.until) ?? TABULA_SE[type][TABULA_SE[type].length - 1]!;
  const kind = type === "SFH" ? "single-family houses" : "multi-family buildings";
  return { u: row.u[p], basis: `TABULA Sweden, new ${kind} ${row.period} (renovated ${year})` };
}
