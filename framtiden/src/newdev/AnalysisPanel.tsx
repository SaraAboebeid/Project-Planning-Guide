/* Step 3's one analysis window (2026-12-03): pick a building and a floor once, then look at
   it four ways, every design option's plan under each other:
     Heating demand  - EnergyPlus per apartment (and the summer measures), click a flat to
                       simulate it on its own (UnitsPanel, embedded);
     Sun hours       - where and how long direct sun reaches the floor; watch it move;
     Solar radiation - the sun's energy reaching the floor;
     Daylight        - daylight factor (Boverket's 1 % rule), daytime with enough light, lux.
   The last three come from one Foton run per floor (LightAnalysis in DaylightPanel.tsx). */
import { useEffect, useMemo, useState } from "react";
import { Flame, Sun, SunMedium, Lightbulb } from "lucide-react";
import { useT } from "@planner/i18n";
import type { NewDevState } from "@planner/store/wizard";
import { Card, SectionTitle, Notice } from "./shared";
import { unitBuildings } from "./unitsPayload";
import { upgradePilot, usePilotInterior } from "../pilots";
import UnitsPanel, { Segmented } from "./UnitsPanel";
import { LightAnalysis, type LightTab } from "./DaylightPanel";

type Tab = "heat" | LightTab;
const TABS: { id: Tab; label: string; icon: typeof Sun; engine: string }[] = [
  { id: "heat", label: "Heating demand", icon: Flame, engine: "EnergyPlus, one zone per apartment · Swedish user values (Sveby)" },
  { id: "sun", label: "Sun hours", icon: Sun, engine: "Foton (GPU, checked against Radiance) · the sun's real path" },
  { id: "rad", label: "Solar radiation", icon: SunMedium, engine: "Foton · Perez sky from Gothenburg's typical-year weather" },
  { id: "df", label: "Daylight", icon: Lightbulb, engine: "Foton (GPU, checked against Radiance) · Boverket's rule for homes" },
];

export default function AnalysisPanel({ nd, update, cityId }: { nd: NewDevState; update: (p: Partial<NewDevState>) => void; cityId: string }) {
  const t = useT();
  // Older saves of the pilot: refresh them from the bundled model.
  useEffect(() => { const up = upgradePilot(nd); if (up) update({ ...up, sim: nd.sim }); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []);
  const mbRaw = usePilotInterior(unitBuildings(nd.buildings));
  // Hus A, Hus B, Hus C - by name, not by size.
  const mb = useMemo(() => [...mbRaw].sort((x, y) => x.name.localeCompare(y.name, "sv", { numeric: true })), [mbRaw]);
  const [tab, setTab] = useState<Tab>("heat");
  const [bid, setBid] = useState<string | null>(null);
  const b = mb.find((x) => x.id === bid) ?? mb[0];
  const floors = useMemo(() => [...new Set((b?.model?.zones ?? []).filter((z) => z.floor != null && /ROK/i.test(z.kind)).map((z) => z.floor!))]
    .sort((x, y) => x - y), [b]);
  const [floor, setFloor] = useState<number | null>(null);
  const fl = floor != null && floors.includes(floor) ? floor : floors[0] ?? null;
  const T = TABS.find((x) => x.id === tab)!;
  // All apartments, or one: clicking a flat picks it and zooms every option's plan to it.
  const [one, setOne] = useState(false);
  const [apt, setApt] = useState<string | null>(null);
  useEffect(() => { setApt(null); }, [b?.id, fl]);
  const pick = (k: string | null) => { setApt(k); if (k) setOne(true); };

  if (!mb.length || !b || fl == null) {
    return (
      <Card>
        <SectionTitle>{t("Apartment by apartment")}</SectionTitle>
        <Notice>{t("The apartment-by-apartment analysis needs a design model with rooms and windows (a Rhino model with named apartments, like the Jättesten pilot). Drawn or block buildings are simulated as whole buildings below.")}</Notice>
      </Card>
    );
  }
  return (
    <Card>
      <SectionTitle right={<span style={{ fontSize: 11.5, color: "var(--muted)" }}>{t(T.engine)}</span>}>
        {t("Apartment by apartment")}
      </SectionTitle>
      {/* What to look at */}
      <div role="tablist" style={{ display: "flex", borderBottom: "1px solid var(--line)", marginBottom: 12 }}>
        {TABS.map((x) => {
          const on = x.id === tab, Icon = x.icon;
          return (
            <button key={x.id} role="tab" aria-selected={on} onClick={() => setTab(x.id)}
              style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 14px", fontSize: 13, fontWeight: on ? 700 : 500, cursor: "pointer",
                border: 0, borderBottom: on ? "3px solid var(--accent)" : "3px solid transparent", marginBottom: -1, background: "none",
                color: on ? "var(--ink, #16211f)" : "var(--ink-2)" }}>
              <Icon size={15} /> {t(x.label)}
            </button>
          );
        })}
      </div>
      {/* Where */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "center", marginBottom: 10 }}>
        <Segmented items={mb.map((x) => ({ id: x.id, label: x.name }))} value={b.id} onChange={(id) => setBid(id)} />
        <Segmented items={floors.map((f) => ({ id: String(f), label: t("Floor {n}", { n: f }) }))} value={String(fl)} onChange={(f) => setFloor(Number(f))} />
        {/* A view setting only - it runs nothing (renamed 2026-12-04: "All apartments" was mistaken for "Colour all apartments"). */}
        <Segmented items={[{ id: "all", label: t("Whole floor") }, { id: "one", label: t("Zoom to apartment") }]} value={one ? "one" : "all"}
          onChange={(v) => setOne(v === "one")} />
        {one && <span style={{ fontSize: 12, color: "var(--muted)" }}>
          {apt ? <>{apt.slice(0, apt.lastIndexOf("#")).replace(/^Hus\s+\S+\s+Plan\s+\d+\s+-\s+/, "")} · {t("click another apartment to switch")}</> : t("Click an apartment on a plan")}</span>}
      </div>
      {tab === "heat"
        ? <UnitsPanel key={`${b.id}|${fl}`} nd={nd} update={update} cityId={cityId}
            embedded={{ building: b, floor: fl, selected: apt, onSelect: pick, zoom: one }} />
        : <LightAnalysis nd={nd} update={update} cityId={cityId} tab={tab} building={b} floor={fl} focus={one ? apt : null} onPickApartment={pick} />}
    </Card>
  );
}
