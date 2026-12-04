/* Step 2 "Design in 3D" (2026-12-02): the planned buildings built from the chosen
   option's layers, next to a Revit-style assembly editor. Editing a layer makes
   it that option's own build-up: its U-value goes to the energy simulation
   (Step 3) and its layers to the carbon count (Steps 2 and 4). */
import { useMemo, useState } from "react";
import { Box, Scissors, Plus, Pencil, Trash2 } from "lucide-react";
import { useT } from "@planner/i18n";
import { heatingIdOf, outlineGeometry, modelWwrByOrientation, ventOf, type NewDevBuilding, type NewDevVariant, type NewDevPlacement, type NewDevSimResult } from "@planner/utils/newDevCalc";
import {
  ASSEMBLY_PARTS, ASSEMBLY_PART_LABEL, NEW_LAYER_BY_ID, ASSEMBLY_FACTOR_SOURCE, assemblyFigures, groundBPrime,
  type AssemblyLayerSpec, type AssemblyPart,
} from "@planner/utils/newDevAssemblies";
import { ENERGY_LEVELS } from "@planner/config/newDevelopment";
import { usePilotInterior } from "../pilots";
import SunControls from "./SunControls";
import { DEFAULT_MOMENT, dayOfYear, sunAt, sunPath, type SunMoment } from "./sun";
import SolarPanel from "./SolarPanel";
import OptionInfo from "./OptionInfo";
import { optionLayers, useWikellsProducts } from "./layerPrices";
import MaterialSources from "./MaterialSources";
import type { BuildingPv } from "./pvLayout";
import Building3D, { type ColorMode, type CutMode, type SectionHit } from "./Building3D";
import SectionDrawing from "./SectionDrawing";
import { useSurroundings } from "./surroundings";
import AssemblyEditor from "./AssemblyEditor";
import HeatingPanel from "./HeatingPanel";
import type { HeatingAssumptions } from "./heatingAssumptions";
import { Card, SectionTitle, fmt } from "./shared";

/** The steps of building an option, in order. */
type StepId = AssemblyPart | "heating" | "solar";
const STEPS: StepId[] = ["wall", "roof", "floor", "heating", "solar"];
const STEP_LABEL: Record<StepId, string> = { wall: "External walls", roof: "Roof", floor: "Ground slab", heating: "Heating system", solar: "Solar panels" };

const SLAB: Record<string, { thicknessM: number; color: string }> = {
  concrete: { thicknessM: 0.25, color: "#a9a9a4" },
  clt: { thicknessM: 0.27, color: "#d4a373" },
  timber_frame: { thicknessM: 0.3, color: "#c8a165" },
};
/* Ramps for the U-value and carbon views: good → poor (blue-green → amber → brick, readable with colour-vision deficiency). */
const RAMP = ["#2b7a78", "#8fb996", "#e9c46a", "#e07a3f", "#b2432f"];
const ramp = (x: number) => RAMP[Math.max(0, Math.min(RAMP.length - 1, Math.round(x * (RAMP.length - 1))))]!;
const U_SCALE: Record<AssemblyPart, [number, number]> = { wall: [0.1, 0.35], roof: [0.06, 0.25], floor: [0.06, 0.3] };
const CO2_SCALE: [number, number] = [10, 150];

export default function Designer3D({ buildings, variants, patch, placements, demolished = [], cityId = null, createOwn, canCreate = true, sunMoment, onSunMoment, sims = [], onPv, onRemove, onHeating, assumptions, onAssumptions }: {
  /** The project's own heating values, and changing them. */
  assumptions?: HeatingAssumptions; onAssumptions?: (a: HeatingAssumptions) => void;
  /** Choose the option's heating system; returns the id of the option that changed. */
  onHeating?: (v: NewDevVariant, heatingId: string) => string | void;
  /** Delete one of the user's own options. */
  onRemove?: (id: string) => void;
  /** The options' simulation results (for the heat pump's electricity) and saving a building's solar panels. */
  sims?: NewDevSimResult[];
  /** Save solar panels: per building, the same for every option. */
  onPv?: (pv: Record<string, BuildingPv>) => void;
  /** Date and hour for the sun and shadows (shared with the daylight plans in Step 3). */
  sunMoment?: SunMoment; onSunMoment?: (m: SunMoment) => void;
  /** "+ Create your own": copies an option as the user's own; returns the new option's id. */
  createOwn?: (fromId: string) => string | null;
  canCreate?: boolean;
  /** patch returns the id of the option that changed: editing a fixed reference makes the user's own copy. */
  buildings: NewDevBuilding[]; variants: NewDevVariant[]; patch: (id: string, p: Partial<NewDevVariant>) => string | void;
  placements?: Record<string, NewDevPlacement>;
  /** Keys of existing buildings the development removes (left out of the surroundings). */
  demolished?: string[];
  cityId?: string | null;
}) {
  const t = useT();
  const buildingsInside = usePilotInterior(buildings);   // walls, stairs, lifts … for the 3D only
  const [showSurround, setShowSurround] = useState(true);
  // The real sun at a chosen date and hour: where the site is (the placed model, else the outlines).
  const [showSun, setShowSun] = useState(false);
  const moment = sunMoment ?? DEFAULT_MOMENT;
  const site = useMemo(() => {
    const pl = Object.values(placements ?? {})[0];
    if (pl) return { lat: pl.lat, lon: pl.lon };
    const pts = buildings.flatMap((b) => b.ring);
    return pts.length ? { lat: pts.reduce((a, p) => a + p[1], 0) / pts.length, lon: pts.reduce((a, p) => a + p[0], 0) / pts.length } : { lat: 57.7, lon: 11.97 };
  }, [placements, buildings]);
  const sunNow = showSun ? sunAt(site.lat, site.lon, dayOfYear(moment), moment.hour) : null;   // exact time: it moves smoothly
  const sunDay = useMemo(() => (showSun ? sunPath(site.lat, site.lon, moment) : undefined), [showSun, site.lat, site.lon, moment.month, moment.day]);
  const surround = useSurroundings(buildings, demolished, cityId);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null);   // the own option being renamed
  const v = variants.find((x) => x.id === activeId) ?? variants[0];
  const [part, setPart] = useState<AssemblyPart>("wall");
  const [side, setSide] = useState<"layers" | "solar" | "heating">("layers");
  const step: StepId = side === "layers" ? part : side;
  const stepIdx = STEPS.indexOf(step);
  const go = (id: StepId) => { if (id === "heating" || id === "solar") setSide(id); else { setSide("layers"); setPart(id); } };
  const [colorMode, setColorMode] = useState<ColorMode>("material");
  const [cut, setCut] = useState<CutMode>("none");
  const [cutPos, setCutPos] = useState(0.5);
  const [cutAcross, setCutAcross] = useState(false);
  const [sectionHit, setSectionHit] = useState<SectionHit | null>(null);

  const bPrime = useMemo(() => groundBPrime(buildings.map((b) => outlineGeometry(b.ring))), [buildings]);
  /** A pitched roof over an unheated attic (e.g. the Rhino model's buildings): the insulation is on the attic floor. */
  const coldAttic = buildings.some((b) => !!b.model?.roof && !b.model.includeAttic);
  const wkProducts = useWikellsProducts();
  const saved = useMemo(() => {
    if (!v) return null;
    // The typical build-ups in Wikells products (options A, B, C show only Wikells materials).
    return Object.fromEntries(ASSEMBLY_PARTS.map((p) => [p, optionLayers(v, p, bPrime, coldAttic, wkProducts)])) as Record<AssemblyPart, AssemblyLayerSpec[]>;
  }, [v, bPrime, coldAttic, wkProducts]);
  // The option is built step by step - walls, roof, ground slab, heating - as a draft (shown in
  // the model and the section) and saved in one go at the end (2026-12-04). The draft belongs
  // to one option: it waits while another option is looked at.
  const [draft, setDraft] = useState<{ vid: string; layers: Partial<Record<AssemblyPart, AssemblyLayerSpec[]>>; heatingId?: string; pv?: Record<string, BuildingPv> } | null>(null);
  const mine = draft && v && draft.vid === v.id ? draft : null;
  const optionDirty = !!mine && (Object.keys(mine.layers).length > 0 || mine.heatingId != null);
  const pvDirty = !!mine?.pv && Object.keys(mine.pv).length > 0;
  const dirty = optionDirty || pvDirty;
  // The buildings with the unsaved solar panels, for the panel list and the 3D view.
  const withPv = (bs: NewDevBuilding[]) => (mine?.pv ? bs.map((b) => (mine.pv![b.id] ? { ...b, pv: mine.pv![b.id] } : b)) : bs);
  const shownBuildings = useMemo(() => withPv(buildings), [buildings, mine]);   // eslint-disable-line react-hooks/exhaustive-deps
  const shownInside = useMemo(() => withPv(buildingsInside), [buildingsInside, mine]);   // eslint-disable-line react-hooks/exhaustive-deps
  const layers = useMemo(() => (saved && mine ? { ...saved, ...mine.layers } : saved), [saved, mine]);
  const figs = useMemo(() => layers && v ? Object.fromEntries(ASSEMBLY_PARTS.map((p) =>
    [p, assemblyFigures(layers[p], p, { climateConcrete: v.climateConcrete, groundBPrime: bPrime })])) as Record<AssemblyPart, ReturnType<typeof assemblyFigures>> : null,
  [layers, v, bPrime]);
  const partColor = useMemo(() => {
    if (!figs) return { wall: "#ccc", roof: "#ccc", floor: "#ccc" };
    return Object.fromEntries(ASSEMBLY_PARTS.map((p) => {
      const x = colorMode === "u" ? ((figs[p].u ?? 1) - U_SCALE[p][0]) / (U_SCALE[p][1] - U_SCALE[p][0])
        : (figs[p].co2M2 - CO2_SCALE[0]) / (CO2_SCALE[1] - CO2_SCALE[0]);
      return [p, ramp(x)];
    })) as Record<AssemblyPart, string>;
  }, [figs, colorMode]);

  if (!v || !layers || !figs) return null;
  if (!buildings.length) return null;

  /** Save the whole draft to the option: every edited part's layers (and its U-value) and the
   *  heating system - one change, so a reference becomes one own copy. */
  const saveDraft = () => {
    if (!mine) return;
    const assemblies = { ...(v.assemblies ?? {}) }, constructions = { ...(v.constructions ?? {}) }, u = { ...v.u };
    for (const [pt, ls] of Object.entries(mine.layers) as [AssemblyPart, AssemblyLayerSpec[]][]) {
      assemblies[pt] = ls; delete constructions[pt];
      const uu = assemblyFigures(ls, pt, { climateConcrete: v.climateConcrete, groundBPrime: bPrime }).u;
      if (uu != null) u[pt] = Math.round(uu * 1000) / 1000;
    }
    // Heating and ventilation must agree: an exhaust-air heat pump needs exhaust ventilation.
    const h = mine.heatingId;
    const heat = h == null ? {} : h === "eahp" ? { heatingId: h, ventId: "fvp" } : { heatingId: h, ...(ventOf(v).heatingId ? { ventId: "f" } : {}) };
    // Solar panels belong to the buildings (every option), so they never make an own copy.
    if (pvDirty) onPv?.(mine.pv!);
    const id = optionDirty ? patch(v.id, { assemblies, constructions, u, ...heat }) : v.id;
    setDraft(null);
    if (typeof id === "string" && id !== v.id) setActiveId(id);      // a reference became the user's own copy
  };
  const reset = () => {
    const assemblies = { ...(v.assemblies ?? {}) }; delete assemblies[part];
    const id = patch(v.id, { assemblies });
    if (typeof id === "string" && id !== v.id) setActiveId(id);
  };
  const used = [...new Set(ASSEMBLY_PARTS.flatMap((p) => layers[p].map((l) => l.materialId)))];

  const seg = (on: boolean) => ({
    padding: "5px 10px", fontSize: 12, fontWeight: 600, border: "1px solid var(--line-strong)", cursor: "pointer",
    background: on ? "var(--accent)" : "#fff", color: on ? "#fff" : "var(--ink-2)",
  } as const);

  return (
    <Card>
      <SectionTitle right={<span style={{ fontSize: 11.5, color: "var(--muted)" }}>{t("Carbon factors: {src}", { src: ASSEMBLY_FACTOR_SOURCE })}</span>}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><Box size={17} /> {t("Design in 3D")}</span>
      </SectionTitle>

      {/* Option, element, view and cut */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, alignItems: "center", marginBottom: 10 }}>
        {/* Options as square tabs (sharp corners, like the cards), then "+ Create your own". */}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {variants.map((x, i) => (
            <span key={x.id} style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
              {naming === x.id ? (
                <span style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 6px", border: `1.5px solid ${x.color}`, background: `${x.color}1f` }}>
                  <span style={{ width: 9, height: 9, background: x.color }} />
                  <input autoFocus defaultValue={x.name} aria-label={t("Name of your option")}
                    onFocus={(e) => e.currentTarget.select()}
                    onBlur={(e) => { const n = e.currentTarget.value.trim(); if (n && n !== x.name) patch(x.id, { name: n }); setNaming(null); }}
                    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") setNaming(null); }}
                    style={{ border: 0, background: "transparent", fontSize: 12.5, fontWeight: 600, width: Math.max(140, x.name.length * 7), outline: "none" }} />
                </span>
              ) : (
                <button onClick={() => setActiveId(x.id)} onDoubleClick={() => { if (!x.reference) setNaming(x.id); }}
                  title={x.reference ? undefined : t("Double-click to rename")}
                  style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 11px", borderRadius: 0, fontSize: 12.5, fontWeight: 600, cursor: "pointer",
                    border: `1.5px solid ${x.id === v.id ? x.color : "var(--line-strong)"}`, background: x.id === v.id ? `${x.color}1f` : "#fff", color: "var(--ink)" }}>
                  <span style={{ width: 9, height: 9, background: x.color }} />{x.name}
                </button>
              )}
              {!x.reference && naming !== x.id && (
                <button onClick={() => { setActiveId(x.id); setNaming(x.id); }} title={t("Rename")} aria-label={t("Rename")}
                  style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: "rgba(22,33,31,0.55)", display: "inline-flex" }}>
                  <Pencil size={13} />
                </button>
              )}
              {!x.reference && naming !== x.id && onRemove && (
                <button onClick={() => { if (window.confirm(t("Delete the option \"{n}\"?", { n: x.name }))) onRemove(x.id); }}
                  title={t("Delete this option")} aria-label={t("Delete this option")}
                  style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: "rgba(22,33,31,0.55)", display: "inline-flex" }}>
                  <Trash2 size={13} />
                </button>
              )}
              <OptionInfo v={x} align={i === 0 ? "left" : "right"} />
            </span>
          ))}
          {createOwn && (
            <button onClick={() => { const id = createOwn(v.id); if (id) { setActiveId(id); setNaming(id); } }} disabled={!canCreate}
              title={canCreate ? t("A copy of the selected option that you can change freely") : t("At most 8 options")}
              style={{ display: "flex", alignItems: "center", gap: 5, padding: "5px 11px", borderRadius: 0, fontSize: 12.5, fontWeight: 600,
                cursor: canCreate ? "pointer" : "not-allowed", border: "1.5px dashed var(--line-strong)", background: "#fff", color: "var(--accent)", opacity: canCreate ? 1 : 0.5 }}>
              <Plus size={14} /> {t("Create your own")}
            </button>
          )}
        </div>
        <div style={{ display: "flex" }}>
          {(["material", "u", "carbon"] as ColorMode[]).map((m, i) => (
            <button key={m} onClick={() => setColorMode(m)} style={{ ...seg(colorMode === m), borderRadius: 0, marginLeft: i ? -1 : 0 }}>
              {m === "material" ? t("Materials") : m === "u" ? t("U-value") : t("Carbon")}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Scissors size={14} color="var(--muted)" />
          {(["none", "section", "plan"] as CutMode[]).map((c, i) => (
            <button key={c} onClick={() => setCut(c)} style={{ ...seg(cut === c), borderRadius: 0, marginLeft: i ? -1 : 0 }}>
              {c === "none" ? t("No cut") : c === "section" ? t("Section") : t("Plan")}
            </button>
          ))}
          {cut !== "none" && (
            <>
              <input type="range" min={0} max={1} step={0.005} value={cutPos} onChange={(e) => setCutPos(Number(e.target.value))} style={{ width: 150, accentColor: "#1f5c4b" }} />
              {cut === "section" && (
                <label style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                  <input type="checkbox" checked={cutAcross} onChange={(e) => setCutAcross(e.target.checked)} /> {t("Turn 90°")}
                </label>
              )}
            </>
          )}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.45fr) minmax(340px, 1fr)", gap: 16, alignItems: "start" }}>
        <div>
          <Building3D buildings={shownInside} placements={placements} layers={layers} slab={SLAB[v.frameId] ?? SLAB.concrete!}
            glazing={(b) => modelWwrByOrientation(b) ?? v.wwr} colorMode={colorMode} partColor={partColor}
            cut={cut} cutPos={cutPos} cutAcross={cutAcross} selectedPart={part} onPick={(p) => go(p)}
            surroundings={showSurround ? surround.data : null} onSection={setSectionHit} sun={sunNow} sunPath={sunDay} />
          {cut === "section" && sectionHit && buildings[sectionHit.buildingIndex] && (
            <SectionDrawing building={buildings[sectionHit.buildingIndex]!} widthM={sectionHit.widthM} layers={layers}
              slab={SLAB[v.frameId] ?? SLAB.concrete!} optionName={v.name} onPick={(p) => go(p)} />
          )}
          {cut === "section" && !sectionHit && (
            <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 8 }}>{t("Move the section slider until the cut passes through a building to see its section and layer details.")}</div>
          )}
          <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", marginTop: 8, fontSize: 11.5, color: "var(--muted)" }}>
            {colorMode === "material" ? used.map((id) => (
              <span key={id} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span style={{ width: 10, height: 10, borderRadius: 2, background: NEW_LAYER_BY_ID[id]?.color, border: "1px solid rgba(0,0,0,0.2)" }} />{t(NEW_LAYER_BY_ID[id]?.label ?? id)}
              </span>
            )) : ASSEMBLY_PARTS.map((p) => (
              <span key={p} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <span style={{ width: 10, height: 10, borderRadius: 2, background: partColor[p] }} />
                {t(ASSEMBLY_PART_LABEL[p])}: {colorMode === "u" ? `U ${figs[p].u?.toFixed(3) ?? "—"}` : `${fmt(figs[p].co2M2)} kg CO₂e/m²`}
              </span>
            ))}
            {colorMode !== "material" && <span>{t("blue-green = good, brick red = poor")}</span>}
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, marginTop: 6, cursor: "pointer", color: "var(--ink-2)" }}>
            <input type="checkbox" checked={showSun} onChange={(e) => setShowSun(e.target.checked)} />
            {t("Sun and shadows on a chosen day")}
          </label>
          {showSun && (
            <div style={{ margin: "6px 0 4px" }}>
              <SunControls moment={moment} onChange={(m) => onSunMoment?.(m)} lat={site.lat} lon={site.lon} fine />
            </div>
          )}
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, marginTop: 6, cursor: "pointer", color: "var(--ink-2)" }}>
            <input type="checkbox" checked={showSurround} onChange={(e) => setShowSurround(e.target.checked)} />
            {t("Show surroundings")}
            {showSurround && surround.status === "loading" && <span style={{ color: "var(--muted)" }}>{t("Loading the surroundings…")}</span>}
            {showSurround && surround.status === "error" && (
              <span style={{ color: "var(--warn)" }}>
                {t("The surroundings could not be loaded.")}{" "}
                <button onClick={(e) => { e.preventDefault(); surround.retry(); }}
                  style={{ border: 0, background: "none", color: "var(--accent)", textDecoration: "underline", cursor: "pointer", padding: 0, fontSize: 12 }}>
                  {t("Try again")}</button>
                {surround.error && <span style={{ display: "block", fontSize: 11, color: "var(--muted)" }}>{surround.error} · {surround.bbox}</span>}
              </span>
            )}
            {surround.data && surround.status === "ok" && (
              <span style={{ color: "var(--muted)" }}>
                {t("({b} existing buildings, {n} trees{src})", { b: surround.data.buildings.length, n: surround.data.trees.length,
                  src: surround.source ? ` · ${t("trees: {s}", { s: surround.source })}` : "" })}
              </span>
            )}
          </label>
          <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 4 }}>
            {t("Drag to turn, right-drag to pan, scroll to zoom. Click a wall, the roof or the slab to edit its layers. Double-click to fly in close. Windows follow the model's glazing per façade.")}
          </div>
        </div>

        <div>
          {/* Build the option step by step: walls → roof → ground slab → heating → solar panels. */}
          <div style={{ display: "flex", marginBottom: 10 }}>
            {STEPS.map((id, i) => (
              <button key={id} onClick={() => go(id)} style={{ ...seg(step === id), flex: 1, borderRadius: 0, marginLeft: i ? -1 : 0, fontWeight: 600, padding: "5px 4px", fontSize: 11.5 }}>
                {i + 1} {t(STEP_LABEL[id])}{(id === "heating" ? mine?.heatingId != null : id === "solar" ? pvDirty : !!mine?.layers[id as AssemblyPart]) ? " ●" : ""}
              </button>
            ))}
          </div>
          {step === "heating" ? (
            <HeatingPanel buildings={buildings} variant={v} sims={sims} selected={mine?.heatingId}
              assumptions={assumptions} onAssumptions={onAssumptions}
              onPick={(h) => setDraft({ vid: v.id, layers: mine?.layers ?? {}, heatingId: h === heatingIdOf(v) ? undefined : h })} />
          ) : step === "solar" ? (
            <SolarPanel buildings={shownBuildings} placements={placements} variant={v} sims={sims}
              onChange={(bid, pv) => setDraft({ vid: v.id, layers: mine?.layers ?? {}, heatingId: mine?.heatingId, pv: { ...(mine?.pv ?? {}), [bid]: pv } })} />
          ) : <>
          <MaterialSources />
          <AssemblyEditor key={`${v.id}-${part}`} part={part} layers={layers[part]} isCustom={!!v.assemblies?.[part]}
            targetU={ENERGY_LEVELS.find((l) => l.id === v.energyLevelId)?.u[part] ?? v.u[part]} climateConcrete={v.climateConcrete} groundBPrime={bPrime} frameId={v.frameId}
            onChange={(ls) => setDraft({ vid: v.id, layers: { ...(mine?.layers ?? {}), [part]: ls }, heatingId: mine?.heatingId })}
            onReset={() => { if (mine) { const ls = { ...mine.layers }; delete ls[part]; setDraft({ ...mine, layers: ls }); } reset(); }}
            dirty={!!mine?.layers[part]} />
          </>}
          {/* Back / Next, and one Save for everything changed in the steps. */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, paddingTop: 10, borderTop: "1px solid var(--line)" }}>
            <button className="ft-btn" disabled={stepIdx === 0} onClick={() => go(STEPS[stepIdx - 1]!)}
              style={{ padding: "5px 12px", fontSize: 12.5, opacity: stepIdx === 0 ? 0.4 : 1 }}>← {t("Back")}</button>
            {dirty && <span style={{ fontSize: 12, color: "#a86a00" }}>{t("Unsaved changes")}</span>}
            {dirty && <button className="ft-btn" onClick={() => setDraft(null)} style={{ padding: "5px 12px", fontSize: 12.5 }}>{t("Discard")}</button>}
            <span style={{ marginLeft: "auto" }} />
            {stepIdx < STEPS.length - 1 && (
              <button className="ft-btn" onClick={() => go(STEPS[stepIdx + 1]!)} style={{ padding: "5px 12px", fontSize: 12.5 }}>
                {t("Next")}: {t(STEP_LABEL[STEPS[stepIdx + 1]!])} →</button>
            )}
            <button className="ft-btn ft-btn-primary" disabled={!dirty} onClick={saveDraft}
              style={{ padding: "5px 14px", fontSize: 12.5, opacity: dirty ? 1 : 0.45 }}
              title={v.reference && optionDirty ? t("Saves your changes as your own copy of this option") : undefined}>{t("Save option")}</button>
          </div>
        </div>
      </div>
    </Card>
  );
}
