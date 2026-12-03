/* "Edit assembly", Revit style: the build-up of one wall / roof / ground slab,
   outside layer first, with a to-scale section drawing, each layer's share of
   the U-value and of the carbon, and a button that sizes the insulation to a
   target U-value (2026-12-02). */
import { useState } from "react";
import { ArrowUp, ArrowDown, Trash2, Plus, Target, RotateCcw, Info, X } from "lucide-react";
import { useT } from "@planner/i18n";
import {
  NEW_LAYER_MATERIALS, NEW_LAYER_BY_ID, ASSEMBLY_PRESETS, STUD_FRACTION, assemblyFigures, sizeForU,
  type AssemblyLayerSpec, type AssemblyPart, type LayerKind,
} from "@planner/utils/newDevAssemblies";
import { inputStyle, fmt } from "./shared";

const KIND_LABEL: Record<LayerKind, string> = {
  insulation: "Insulation", structure: "Structure", board: "Boards", cladding: "Cladding", membrane: "Membranes", cavity: "Air gaps",
};
const KINDS: LayerKind[] = ["cladding", "cavity", "membrane", "insulation", "structure", "board"];

export interface AssemblyEditorProps {
  part: AssemblyPart;
  layers: AssemblyLayerSpec[];
  /** False while the part still uses the frame's typical build-up (shown, not yet the user's own). */
  isCustom: boolean;
  /** The option's energy-level U-value for this part (the target). */
  targetU: number;
  climateConcrete: boolean;
  groundBPrime?: number;
  frameId: string;
  onChange: (layers: AssemblyLayerSpec[]) => void;
  onReset: () => void;
}

export default function AssemblyEditor(p: AssemblyEditorProps) {
  const t = useT();
  const [hover, setHover] = useState<number | null>(null);
  const [target, setTarget] = useState<number | null>(null);
  const [help, setHelp] = useState(false);
  const opts = { climateConcrete: p.climateConcrete, groundBPrime: p.groundBPrime };
  const fig = assemblyFigures(p.layers, p.part, opts);
  const goal = target ?? p.targetU;
  const set = (i: number, patch: Partial<AssemblyLayerSpec>) => p.onChange(p.layers.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const move = (i: number, d: number) => {
    const j = i + d; if (j < 0 || j >= p.layers.length) return;
    const ls = [...p.layers]; [ls[i], ls[j]] = [ls[j]!, ls[i]!]; p.onChange(ls);
  };
  const presets = ASSEMBLY_PRESETS.filter((x) => x.part === p.part);
  const outsideLabel = p.part === "roof" ? t("Outside (top)") : p.part === "floor" ? t("Ground") : t("Outside");
  const insideLabel = p.part === "roof" ? t("Inside (ceiling)") : p.part === "floor" ? t("Inside (floor)") : t("Inside");
  const uOk = fig.u != null && fig.u <= p.targetU + 1e-6;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <Section layers={p.layers} part={p.part} hover={hover} setHover={setHover} outside={outsideLabel} inside={insideLabel} />

      {/* Totals */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
        <Stat label={t("U-value")} value={fig.u != null ? fig.u.toFixed(3) : "—"} unit="W/m²K"
          tone={uOk ? "good" : "warn"} sub={t("level asks {u}", { u: p.targetU.toFixed(2) })} />
        <Stat label={t("Thickness")} value={fmt(fig.thicknessMm)} unit="mm" />
        <Stat label={t("Embodied carbon")} value={fmt(fig.co2M2, 1)} unit="kg CO₂e/m²" sub="A1–A5" />
      </div>
      {!p.isCustom && (
        <div style={{ fontSize: 12, color: "var(--muted)", background: "rgba(31,92,75,0.06)", padding: "7px 9px", borderRadius: 5, lineHeight: 1.45 }}>
          {t("This is the frame's typical build-up, sized to the option's U-value. Change any layer and it becomes this option's own build-up: its U-value then goes to the energy simulation and its layers to the carbon count.")}
        </div>
      )}

      {/* What "conducts" and "insulates" mean (opened from the ⓘ on any layer). */}
      {help && (
        <div style={{ fontSize: 12, lineHeight: 1.55, color: "var(--ink-2)", background: "var(--accent-soft)", border: "1px solid rgba(31,92,75,0.18)",
          borderRadius: 6, padding: "9px 11px", position: "relative" }}>
          <button onClick={() => setHelp(false)} aria-label={t("Close")}
            style={{ position: "absolute", top: 6, right: 6, border: 0, background: "none", cursor: "pointer", color: "var(--muted)" }}><X size={14} /></button>
          <div style={{ marginBottom: 5 }}><b>{t("Conducts")}</b> — {t("how easily heat flows through the material itself, whatever its thickness. Lower is a better insulator: mineral wool about 0.036, timber 0.13, concrete 1.7. (Thermal conductivity λ, W/m·K.)")}</div>
          <div style={{ marginBottom: 5 }}><b>{t("Insulates")}</b> — {t("how much this layer, at its thickness, holds heat back: thickness in metres ÷ conducts. Thicker layers insulate more; the % is its share of the whole build-up. (Thermal resistance R, m²K/W.)")}</div>
          <div><b>{t("U-value")}</b> — {t("the whole wall, roof or slab together: 1 ÷ (all the layers' insulates + the air films on both surfaces). It is how much heat leaks through; lower is better.")}</div>
          {fig.u != null && p.part !== "floor" && (
            <div style={{ marginTop: 6, color: "var(--muted)", fontVariantNumeric: "tabular-nums" }}>
              {t("Here: 1 ÷ {sum} = U {u}", { sum: fmt(1 / fig.u, 2), u: fig.u.toFixed(3) })}
            </div>
          )}
          {p.part === "floor" && (
            <div style={{ marginTop: 6, color: "var(--muted)" }}>{t("For a slab on the ground, the ground under it insulates too, so the U-value also counts the soil.")}</div>
          )}
        </div>
      )}

      {/* Layer table */}
      <div style={{ border: "1px solid var(--line)", borderRadius: 6, overflow: "hidden" }}>
        <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase", color: "var(--muted)", padding: "5px 9px", background: "rgba(22,33,31,0.03)" }}>
          ↑ {outsideLabel}
        </div>
        {p.layers.map((l, i) => {
          const m = NEW_LAYER_BY_ID[l.materialId];
          const lf = fig.layers[i];
          const rSum = fig.layers.reduce((a, x) => a + x.r, 0);
          const share = lf && rSum > 0 ? lf.r / rSum : 0;          // share of the layers' thermal resistance
          return (
            <div key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}
              style={{ display: "grid", gridTemplateColumns: "12px 1fr 118px auto", gap: 8, alignItems: "center", padding: "6px 9px",
                borderTop: "1px solid var(--line)", background: hover === i ? "rgba(31,92,75,0.06)" : undefined, opacity: lf?.ignored ? 0.72 : 1 }}>
              <span style={{ width: 12, height: 26, borderRadius: 2, background: m?.color ?? "#ccc", border: "1px solid rgba(0,0,0,0.15)" }} />
              <div style={{ minWidth: 0 }}>
                <select value={l.materialId} onChange={(e) => {
                  const nm = NEW_LAYER_BY_ID[e.target.value]!;
                  set(i, { materialId: nm.id, thicknessMm: Math.min(nm.maxMm, Math.max(nm.minMm, l.thicknessMm)), studs: nm.studs ? l.studs : undefined });
                }} style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: "100%" }}>
                  {KINDS.map((k) => (
                    <optgroup key={k} label={t(KIND_LABEL[k])}>
                      {NEW_LAYER_MATERIALS.filter((x) => x.kind === k).map((x) => <option key={x.id} value={x.id}>{t(x.label)}</option>)}
                    </optgroup>
                  ))}
                </select>
                <div style={{ display: "flex", gap: 10, fontSize: 11, color: "var(--muted)", marginTop: 3, flexWrap: "wrap" }}>
                  {m?.lambda != null && (
                    <span title={t("Thermal conductivity (W/m·K): how easily heat passes through the material. Lower insulates better.")}>
                      {t("conducts {v}", { v: m.lambda })}</span>
                  )}
                  <span title={t("Thermal resistance of this layer (m²K/W) = thickness ÷ conductivity, and its share of all the insulating the build-up does. Higher insulates better.")}>
                    {lf?.ignored ? t("outside the air gap - no U-value")
                      : t("insulates {r} ({p} % of the total)", { r: fmt(lf?.r ?? 0, 2), p: fmt(share * 100) })}</span>
                  <button onClick={() => setHelp((h) => !h)} title={t("What do these numbers mean?")} aria-label={t("What do these numbers mean?")}
                    style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: help ? "var(--accent)" : "var(--muted)", display: "inline-flex", alignItems: "center" }}>
                    <Info size={13} />
                  </button>
                  <span>{fmt(lf?.co2M2 ?? 0, 1)} kg CO₂e/m²</span>
                  {m?.studs && (
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}
                      title={t("Insulation between studs or joists at 600 mm centres: {p} % of the layer is timber, which leaks more heat.", { p: Math.round(STUD_FRACTION[p.part] * 100) })}>
                      <input type="checkbox" checked={!!l.studs} onChange={(e) => set(i, { studs: e.target.checked || undefined })} />
                      {p.part === "wall" ? t("between studs") : t("between joists")}
                    </label>
                  )}
                </div>
              </div>
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  <input type="number" value={l.thicknessMm} min={m?.minMm} max={m?.maxMm} step={m && m.maxMm <= 50 ? 1 : 5}
                    onChange={(e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v) && v >= 0) set(i, { thicknessMm: v }); }}
                    style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: 70, textAlign: "right" }} />
                  <span style={{ fontSize: 11, color: "var(--muted)" }}>mm</span>
                </div>
                <input type="range" min={m?.minMm ?? 0} max={m?.maxMm ?? 500} step={m && m.maxMm <= 50 ? 1 : 5} value={l.thicknessMm}
                  onChange={(e) => set(i, { thicknessMm: Number(e.target.value) })} style={{ width: "100%", accentColor: "#1f5c4b" }} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                <IconBtn title={t("Move out")} onClick={() => move(i, -1)} disabled={i === 0}><ArrowUp size={13} /></IconBtn>
                <IconBtn title={t("Move in")} onClick={() => move(i, 1)} disabled={i === p.layers.length - 1}><ArrowDown size={13} /></IconBtn>
                <IconBtn title={t("Remove layer")} onClick={() => p.onChange(p.layers.filter((_, k) => k !== i))} disabled={p.layers.length <= 1}><Trash2 size={13} /></IconBtn>
              </div>
            </div>
          );
        })}
        <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase", color: "var(--muted)", padding: "5px 9px", background: "rgba(22,33,31,0.03)", borderTop: "1px solid var(--line)" }}>
          ↓ {insideLabel}
        </div>
      </div>

      {/* Add a layer / start from a typical build-up / size the insulation */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
          <Plus size={14} />
          <select value="" onChange={(e) => {
            const m = NEW_LAYER_BY_ID[e.target.value]; if (!m) return;
            p.onChange([...p.layers, { materialId: m.id, thicknessMm: m.defaultMm }]);
          }} style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: 190 }}>
            <option value="">{t("Add a layer (inside)…")}</option>
            {KINDS.map((k) => (
              <optgroup key={k} label={t(KIND_LABEL[k])}>
                {NEW_LAYER_MATERIALS.filter((x) => x.kind === k).map((x) => <option key={x.id} value={x.id}>{t(x.label)}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        <select value="" onChange={(e) => { const pr = presets.find((x) => x.id === e.target.value); if (pr) p.onChange(pr.layers.map((l) => ({ ...l }))); }}
          style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: 220 }}>
          <option value="">{t("Start from a typical build-up…")}</option>
          {presets.map((x) => <option key={x.id} value={x.id}>{t(x.label)}{x.frames.includes(p.frameId) ? " ★" : ""}</option>)}
        </select>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", fontSize: 12 }}>
        <span style={{ color: "var(--muted)" }}>{t("Target U")}</span>
        <input type="number" step={0.01} min={0.05} value={goal} onChange={(e) => { const v = parseFloat(e.target.value); if (v > 0) setTarget(v); }}
          style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: 74 }} />
        <button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => {
          const r = sizeForU(p.layers, p.part, goal, opts); if (r) p.onChange(r.layers);
        }}><Target size={13} /> {t("Size the insulation")}</button>
        {p.isCustom && (
          <button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12, marginLeft: "auto" }} onClick={p.onReset}
            title={t("Back to the frame's typical build-up and the option's U-value")}><RotateCcw size={13} /> {t("Typical build-up")}</button>
        )}
      </div>
      {fig.notes.map((n, i) => <div key={i} style={{ fontSize: 11.5, color: "var(--muted)" }}>{t(n)}</div>)}
    </div>
  );
}

function IconBtn({ children, onClick, disabled, title }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; title: string }) {
  return (
    <button title={title} onClick={onClick} disabled={disabled}
      style={{ width: 22, height: 20, display: "grid", placeItems: "center", border: 0, borderRadius: 3, background: "transparent",
        color: "var(--muted)", cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.35 : 1 }}>{children}</button>
  );
}

function Stat({ label, value, unit, sub, tone }: { label: string; value: string; unit: string; sub?: string; tone?: "good" | "warn" }) {
  return (
    <div style={{ border: "1px solid var(--line)", borderRadius: 6, padding: "7px 9px" }}>
      <div style={{ fontSize: 11, color: "var(--muted)" }}>{label}</div>
      <div style={{ fontSize: 18, fontWeight: 700, fontVariantNumeric: "tabular-nums",
        color: tone === "good" ? "var(--accent)" : tone === "warn" ? "var(--warn)" : "var(--ink, #16211f)" }}>{value}
        <span style={{ fontSize: 11, fontWeight: 400, color: "var(--muted)", marginLeft: 4 }}>{unit}</span></div>
      {sub && <div style={{ fontSize: 10.5, color: "var(--muted)" }}>{sub}</div>}
    </div>
  );
}

/* ── To-scale section drawing with the usual hatches ── */
function Patterns() {
  return (
    <defs>
      <pattern id="h-insulation" width="10" height="8" patternUnits="userSpaceOnUse">
        <path d="M0 4 Q2.5 0 5 4 T10 4" fill="none" stroke="rgba(0,0,0,0.35)" strokeWidth="0.8" />
      </pattern>
      <pattern id="h-concrete" width="9" height="9" patternUnits="userSpaceOnUse">
        <circle cx="2" cy="2" r="0.9" fill="rgba(0,0,0,0.35)" /><circle cx="6.5" cy="6" r="0.6" fill="rgba(0,0,0,0.3)" /><path d="M5 1 l1.5 1.5" stroke="rgba(0,0,0,0.3)" strokeWidth="0.6" />
      </pattern>
      <pattern id="h-timber" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(0,0,0,0.28)" strokeWidth="0.8" />
      </pattern>
      <pattern id="h-masonry" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <line x1="0" y1="0" x2="0" y2="8" stroke="rgba(0,0,0,0.35)" strokeWidth="1" /><line x1="4" y1="0" x2="4" y2="8" stroke="rgba(0,0,0,0.2)" strokeWidth="0.6" />
      </pattern>
      <pattern id="h-board" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="4" fill="none" /></pattern>
      <pattern id="h-solid" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="4" fill="none" /></pattern>
      <pattern id="h-air" width="6" height="6" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="0.6" fill="rgba(0,0,0,0.18)" /></pattern>
    </defs>
  );
}

function Section({ layers, part, hover, setHover, outside, inside }: {
  layers: AssemblyLayerSpec[]; part: AssemblyPart; hover: number | null; setHover: (i: number | null) => void; outside: string; inside: string;
}) {
  const W = 420, Hh = 150;
  const total = Math.max(1, layers.reduce((a, l) => a + l.thicknessMm, 0));
  const horizontal = part === "wall";      // a wall reads left (outside) to right (inside)
  const span = horizontal ? W - 90 : Hh - 30;
  const k = span / total;
  let acc = 0;
  return (
    <svg viewBox={`0 0 ${W} ${Hh}`} style={{ width: "100%", height: "auto", background: "#fbfaf6", border: "1px solid var(--line)", borderRadius: 6 }}>
      <Patterns />
      {layers.map((l, i) => {
        const m = NEW_LAYER_BY_ID[l.materialId];
        const s = acc * k; acc += l.thicknessMm; const d = Math.max(0.6, l.thicknessMm * k);
        const rect = horizontal ? { x: 45 + s, y: 12, width: d, height: Hh - 40 }
          : part === "roof" ? { x: 100, y: 12 + s, width: W - 170, height: d }
          : { x: 100, y: Hh - 18 - s - d, width: W - 170, height: d };   // ground slab: ground at the bottom
        const strong = hover === i;
        return (
          <g key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
            <rect {...rect} fill={m?.color ?? "#ccc"} stroke={strong ? "#16211f" : "rgba(0,0,0,0.45)"} strokeWidth={strong ? 1.6 : 0.6} />
            {m && m.hatch !== "solid" && m.hatch !== "board" && <rect {...rect} fill={`url(#h-${m.hatch})`} pointerEvents="none" />}
            {l.studs && (horizontal
              ? <rect x={rect.x} y={rect.y + rect.height * 0.42} width={rect.width} height={rect.height * 0.12} fill="#d9b382" stroke="rgba(0,0,0,0.4)" strokeWidth={0.5} pointerEvents="none" />
              : <rect x={rect.x + rect.width * 0.45} y={rect.y} width={Math.max(4, rect.width * 0.03)} height={rect.height} fill="#d9b382" stroke="rgba(0,0,0,0.4)" strokeWidth={0.5} pointerEvents="none" />)}
            {(strong || l.thicknessMm * k > 16) && (horizontal
              ? <text x={rect.x + rect.width / 2} y={Hh - 15} fontSize="9" textAnchor="middle" fill="#16211f">{l.thicknessMm}</text>
              : <text x={W - 64} y={rect.y + rect.height / 2 + 3} fontSize="9" fill="#16211f">{l.thicknessMm}</text>)}
          </g>
        );
      })}
      {horizontal ? (
        <>
          <text x={6} y={Hh / 2} fontSize="9.5" fill="#5d6965">{outside}</text>
          <text x={W - 6} y={Hh / 2} fontSize="9.5" fill="#5d6965" textAnchor="end">{inside}</text>
          <text x={W / 2} y={Hh - 3} fontSize="9" textAnchor="middle" fill="#5d6965">{`${fmt(total)} mm`}</text>
        </>
      ) : (
        <>
          <text x={6} y={part === "roof" ? 20 : Hh - 20} fontSize="9.5" fill="#5d6965">{outside}</text>
          <text x={6} y={part === "roof" ? 12 + span + 2 : Hh - 18 - span + 10} fontSize="9.5" fill="#5d6965">{inside}</text>
          <text x={W - 6} y={Hh - 3} fontSize="9" textAnchor="end" fill="#5d6965">{`${fmt(total)} mm`}</text>
        </>
      )}
    </svg>
  );
}
