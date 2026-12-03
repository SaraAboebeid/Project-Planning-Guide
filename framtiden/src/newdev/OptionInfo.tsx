/* What a design option means, in plain words (2026-12-03): an ⓘ next to the option's name
   opens a short explanation built from the option's own settings - how well insulated,
   what it is built from, how it is heated - and, for the three fixed starting points,
   what each stands for. */
import { useEffect, useRef, useState } from "react";
import { Info } from "lucide-react";
import { useT } from "@planner/i18n";
import { ENERGY_LEVELS, FRAME_TYPES, NEW_HEATING_LABEL } from "@planner/config/newDevelopment";
import { heatingIdOf, type NewDevVariant } from "@planner/utils/newDevCalc";
import { FRAME_INFO } from "./materialInfo";

/** What each fixed starting point stands for, by its energy level. */
const PURPOSE: Record<string, string> = {
  bbr: "The ordinary way: insulated just well enough to get a building permit under Boverket's energy rules, built in concrete, heated by district heating. Many apartment blocks are built like this.",
  low: "One step better: thicker insulation, better windows and a tighter envelope - roughly what Gothenburg often asks for when it sells or leases city land for housing - built in timber, heated by district heating.",
  passive: "As energy-efficient as practical: the Swedish passive-house standard (FEBY) - very thick insulation, triple glazing, almost no air leaks and ventilation that recovers most of the heat - built in timber, heated by a ground-source heat pump.",
};
const INSULATION: Record<string, string> = {
  bbr: "Insulated to meet Boverket's energy requirement - no more.",
  low: "Better insulated than the requirement: thicker insulation, better windows, fewer air leaks.",
  passive: "Passive-house level: very thick insulation, triple glazing and an almost airtight envelope; the building needs very little heat.",
};
const HEATING: Record<string, string> = {
  dh_keep: "Heat bought from Göteborg Energi's district heating network.",
  gshp: "A ground-source heat pump: heat from boreholes in the ground, running on electricity.",
  eahp: "An exhaust-air heat pump: takes heat from the air leaving the flats, running on electricity.",
  ashp: "An air-to-water heat pump: heat from the outdoor air, running on electricity.",
};

export default function OptionInfo({ v, align = "right" }: { v: NewDevVariant; align?: "left" | "right" }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const level = ENERGY_LEVELS.find((l) => l.id === v.energyLevelId);
  const frame = FRAME_TYPES.find((f) => f.id === v.frameId);
  const heat = heatingIdOf(v);
  const lowerBetter = t("lower = less heat lost");
  return (
    <span ref={ref} style={{ position: "relative", display: "inline-flex" }}>
      <button onClick={() => setOpen((o) => !o)} aria-label={t("What this option means")} title={t("What this option means")}
        style={{ background: "transparent", border: 0, padding: 0, cursor: "pointer", color: open ? "var(--accent)" : "rgba(22,33,31,0.55)", display: "inline-flex" }}>
        <Info size={15} />
      </button>
      {open && (
        <div role="dialog" style={{ position: "absolute", top: 22, ...(align === "right" ? { right: -8 } : { left: -8 }), zIndex: 20, width: 330, background: "#fff", border: "1px solid var(--line-strong)",
          boxShadow: "0 6px 20px rgba(22,33,31,0.14)", padding: "10px 12px", fontSize: 12, lineHeight: 1.5, color: "var(--ink-2)" }}>
          {v.reference && PURPOSE[v.energyLevelId] && <p style={{ margin: "0 0 8px", color: "var(--ink, #16211f)" }}>{t(PURPOSE[v.energyLevelId]!)}</p>}
          <Row label={t("Insulation")} text={`${t(level?.name ?? "")}: ${t(INSULATION[v.energyLevelId] ?? level?.description ?? "")}`}
            note={t("U-values: walls {w}, roof {r}, windows {g} W/m²K ({lb}).", { w: v.u.wall, r: v.u.roof, g: v.u.win, lb: lowerBetter })} />
          <Row label={t("Built from")} text={frame ? `${t(frame.name)}. ${t(FRAME_INFO[frame.id] ?? frame.description)}` : "—"} />
          <Row label={t("Heated by")} text={`${t(NEW_HEATING_LABEL[heat] ?? heat)}: ${t(HEATING[heat] ?? "")}`} />
          {!v.reference && <p style={{ margin: "6px 0 0", fontSize: 11, color: "var(--muted)" }}>{t("Your own option: change any of these in the card or in the 3D layers.")}</p>}
        </div>
      )}
    </span>
  );
}

function Row({ label, text, note }: { label: string; text: string; note?: string }) {
  return (
    <div style={{ marginTop: 6 }}>
      <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase", color: "var(--muted)" }}>{label}</div>
      <div>{text}</div>
      {note && <div style={{ fontSize: 11, color: "var(--muted)" }}>{note}</div>}
    </div>
  );
}
