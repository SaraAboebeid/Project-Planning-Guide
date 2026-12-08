/* Framtiden AB's portfolio (2026-12-08): one tab per subsidiary; only Poseidon has data so far.
   Poseidon's properties and buildings come from its property register (Årsredovisning 2025),
   each building tied to its energy declaration (Boverket) by tools/framtiden/build_poseidon_register.py:
   Lantmäteriet building → declaration (the register's own building link), else by address, else
   the property's only declaration. */
import { useEffect, useState } from "react";

export const COMPANIES = [
  { id: "poseidon", name: "Poseidon", full: "Bostads AB Poseidon", data: true },
  { id: "bostadsbolaget", name: "Bostadsbolaget", full: "Göteborgs Stads Bostadsaktiebolag", data: false },
  { id: "familjebostader", name: "Familjebostäder", full: "Familjebostäder i Göteborg AB", data: false },
  { id: "gardstensbostader", name: "Gårdstensbostäder", full: "Gårdstensbostäder AB", data: false },
] as const;

/** Boverket's energy-class colours (as on the declaration's label). The letter is always shown too. */
export const CLASS_COLOR: Record<string, string> = {
  A: "#009036", B: "#55AB26", C: "#C8D200", D: "#FFED00", E: "#FBBA00", F: "#EB6909", G: "#E2001A",
};
export const NO_CLASS = "#9aa0a8";
export const CLASSES = ["A", "B", "C", "D", "E", "F", "G"] as const;

export interface Declaration {
  id: number; class: string | null; kwh_m2: number | null; heated_m2: number | null;
  built: number | null; approved: string | null; apartments: number | null;
  /** "primary": primary energy number (rules from 2019); "specific": specific energy use (older rules). */
  measure: "primary" | "specific"; district_heating: boolean; heat_recovery: boolean;
  addresses: string[]; expired: boolean;
}
interface RawBuilding { address: string | null; ring: [number, number][]; how: string; decl: number | null; decl_by?: string }
export interface Property {
  designation: string; address: string | null; apartments: number | null;
  residential_m2: number | null; commercial_m2: number | null; city_area: string | null;
  buildings: RawBuilding[]; declarations: Declaration[];
  // computed
  heated_m2: number; kwh_m2: number | null; classes: string[]; mainClass: string | null;
  approved: string | null; validUntil: string | null; nBuildings: number;
}
export interface MapBuilding { key: string; ring: [number, number][]; prop: Property; decl: Declaration | null; plot: boolean }
export interface Portfolio { source: string; today: string; properties: Property[]; buildings: MapBuilding[] }

const addYears = (iso: string, n: number) => `${Number(iso.slice(0, 4)) + n}${iso.slice(4)}`;

let loading: Promise<Portfolio> | null = null;
function load(): Promise<Portfolio> {
  loading ??= import("../renovation/poseidonRegister.json").then((m) => {
    const raw = (m.default ?? m) as unknown as { source: string; today: string; properties: Property[] };
    const buildings: MapBuilding[] = [];
    const seen = new Set<string>();
    for (const p of raw.properties) {
      const ds = p.declarations ?? [];
      p.declarations = ds;
      const area = ds.reduce((s, d) => s + (d.kwh_m2 != null ? d.heated_m2 ?? 0 : 0), 0);
      p.heated_m2 = ds.reduce((s, d) => s + (d.heated_m2 ?? 0), 0);
      p.kwh_m2 = area > 0 ? ds.reduce((s, d) => s + (d.kwh_m2 ?? 0) * (d.kwh_m2 != null ? d.heated_m2 ?? 0 : 0), 0) / area : null;
      p.classes = CLASSES.filter((c) => ds.some((d) => d.class === c));
      // the class covering the most heated area
      const byArea = new Map<string, number>();
      for (const d of ds) if (d.class) byArea.set(d.class, (byArea.get(d.class) ?? 0) + (d.heated_m2 ?? 0));
      p.mainClass = [...byArea.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      const dates = ds.map((d) => d.approved).filter(Boolean).sort() as string[];
      p.approved = dates.length ? dates[dates.length - 1] : null;
      p.validUntil = dates.length ? addYears(dates[0], 10) : null; // the first to run out
      p.nBuildings = p.buildings.filter((b) => b.how !== "plot").length;
      const byId = new Map(ds.map((d) => [d.id, d]));
      for (const b of p.buildings) {
        const key = b.ring.slice(0, 3).map((q) => q.join(",")).join(";");
        if (seen.has(key)) continue;
        seen.add(key);
        buildings.push({ key, ring: b.ring, prop: p, decl: b.decl != null ? byId.get(b.decl) ?? null : null, plot: b.how === "plot" });
      }
    }
    return { source: raw.source, today: raw.today, properties: raw.properties, buildings };
  });
  loading.catch(() => { loading = null; });
  return loading;
}

export function usePortfolio(): Portfolio | null {
  const [p, setP] = useState<Portfolio | null>(null);
  useEffect(() => { let alive = true; void load().then((x) => { if (alive) setP(x); }); return () => { alive = false; }; }, []);
  return p;
}
