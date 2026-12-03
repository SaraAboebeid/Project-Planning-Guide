/* Step 2 "Design in 3D" (2026-12-02): the planned buildings built from the chosen
   option's layers, next to a Revit-style assembly editor. Editing a layer makes
   it that option's own build-up: its U-value goes to the energy simulation
   (Step 3) and its layers to the carbon count (Steps 2 and 4). */
import { useMemo, useState } from "react";
import { Box, Scissors } from "lucide-react";
import { useT } from "@planner/i18n";
import { outlineGeometry, modelWwrByOrientation, type NewDevBuilding, type NewDevVariant, type NewDevPlacement } from "@planner/utils/newDevCalc";
import {
  ASSEMBLY_PARTS, ASSEMBLY_PART_LABEL, NEW_LAYER_BY_ID, ASSEMBLY_FACTOR_SOURCE, assemblyFigures, typicalAssembly, groundBPrime,
  type AssemblyLayerSpec, type AssemblyPart,
} from "@planner/utils/newDevAssemblies";
import { ENERGY_LEVELS } from "@planner/config/newDevelopment";
import Building3D, { type ColorMode, type CutMode } from "./Building3D";
import { useSurroundings } from "./surroundings";
import AssemblyEditor from "./AssemblyEditor";
import { Card, SectionTitle, fmt } from "./shared";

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

export default function Designer3D({ buildings, variants, patch, placements, demolished = [], cityId = null }: {
  buildings: NewDevBuilding[]; variants: NewDevVariant[]; patch: (id: string, p: Partial<NewDevVariant>) => void;
  placements?: Record<string, NewDevPlacement>;
  /** Keys of existing buildings the development removes (left out of the surroundings). */
  demolished?: string[];
  cityId?: string | null;
}) {
  const t = useT();
  const [showSurround, setShowSurround] = useState(true);
  const surround = useSurroundings(buildings, demolished, cityId);
  const [activeId, setActiveId] = useState<string | null>(null);
  const v = variants.find((x) => x.id === activeId) ?? variants[0];
  const [part, setPart] = useState<AssemblyPart>("wall");
  const [colorMode, setColorMode] = useState<ColorMode>("material");
  const [cut, setCut] = useState<CutMode>("none");
  const [cutPos, setCutPos] = useState(0.5);
  const [cutAcross, setCutAcross] = useState(false);

  const bPrime = useMemo(() => groundBPrime(buildings.map((b) => outlineGeometry(b.ring))), [buildings]);
  const layers = useMemo(() => {
    if (!v) return null;
    return Object.fromEntries(ASSEMBLY_PARTS.map((p) => [p, v.assemblies?.[p] ?? typicalAssembly(v.frameId, p, v.u[p], bPrime)])) as Record<AssemblyPart, AssemblyLayerSpec[]>;
  }, [v, bPrime]);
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

  const setLayers = (ls: AssemblyLayerSpec[]) => {
    const u = assemblyFigures(ls, part, { climateConcrete: v.climateConcrete, groundBPrime: bPrime }).u;
    const constructions = { ...(v.constructions ?? {}) }; delete constructions[part];
    patch(v.id, { assemblies: { ...(v.assemblies ?? {}), [part]: ls }, constructions,
      ...(u != null ? { u: { ...v.u, [part]: Math.round(u * 1000) / 1000 } } : {}) });
  };
  const reset = () => {
    const assemblies = { ...(v.assemblies ?? {}) }; delete assemblies[part];
    patch(v.id, { assemblies });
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
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {variants.map((x) => (
            <button key={x.id} onClick={() => setActiveId(x.id)}
              style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 11px", borderRadius: 99, fontSize: 12.5, fontWeight: 600, cursor: "pointer",
                border: `1.5px solid ${x.id === v.id ? x.color : "var(--line-strong)"}`, background: x.id === v.id ? `${x.color}1f` : "#fff", color: "var(--ink)" }}>
              <span style={{ width: 9, height: 9, borderRadius: 99, background: x.color }} />{x.name}
            </button>
          ))}
        </div>
        <div style={{ display: "flex" }}>
          {(["material", "u", "carbon"] as ColorMode[]).map((m, i) => (
            <button key={m} onClick={() => setColorMode(m)} style={{ ...seg(colorMode === m), borderRadius: i === 0 ? "5px 0 0 5px" : i === 2 ? "0 5px 5px 0" : 0, marginLeft: i ? -1 : 0 }}>
              {m === "material" ? t("Materials") : m === "u" ? t("U-value") : t("Carbon")}
            </button>
          ))}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Scissors size={14} color="var(--muted)" />
          {(["none", "section", "plan"] as CutMode[]).map((c, i) => (
            <button key={c} onClick={() => setCut(c)} style={{ ...seg(cut === c), borderRadius: i === 0 ? "5px 0 0 5px" : i === 2 ? "0 5px 5px 0" : 0, marginLeft: i ? -1 : 0 }}>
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
          <Building3D buildings={buildings} placements={placements} layers={layers} slab={SLAB[v.frameId] ?? SLAB.concrete!}
            glazing={(b) => modelWwrByOrientation(b) ?? v.wwr} colorMode={colorMode} partColor={partColor}
            cut={cut} cutPos={cutPos} cutAcross={cutAcross} selectedPart={part} onPick={setPart}
            surroundings={showSurround ? surround.data : null} />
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
          <div style={{ display: "flex", gap: 0, marginBottom: 10 }}>
            {ASSEMBLY_PARTS.map((p, i) => (
              <button key={p} onClick={() => setPart(p)} style={{ ...seg(part === p), flex: 1, borderRadius: i === 0 ? "5px 0 0 5px" : i === 2 ? "0 5px 5px 0" : 0, marginLeft: i ? -1 : 0 }}>
                {t(ASSEMBLY_PART_LABEL[p])}{v.assemblies?.[p] ? " ●" : ""}
              </button>
            ))}
          </div>
          <AssemblyEditor key={`${v.id}-${part}`} part={part} layers={layers[part]} isCustom={!!v.assemblies?.[part]}
            targetU={ENERGY_LEVELS.find((l) => l.id === v.energyLevelId)?.u[part] ?? v.u[part]} climateConcrete={v.climateConcrete} groundBPrime={bPrime} frameId={v.frameId}
            onChange={setLayers} onReset={reset} />
        </div>
      </div>
    </Card>
  );
}
