/* "Edit assembly", Revit style: the build-up of one wall / roof / ground slab,
   outside layer first, with a to-scale section drawing, each layer's share of
   the U-value and of the carbon, and a button that sizes the insulation to a
   target U-value (2026-12-02). */
import { MATERIAL_INFO } from "./materialInfo";
import { NON_WIKELLS_KEPT, asWikells, defaultFamily, familyIndex, toWikellsLayers, priceOf, useLayerPrices, useWikellsProducts, type WkFamily } from "./layerPrices";
import { useMemo, useState } from "react";
import { ArrowUp, ArrowDown, Trash2, Plus, RotateCcw, Info, X } from "lucide-react";
import { useT } from "@planner/i18n";
import {
  NEW_LAYER_MATERIALS, NEW_LAYER_BY_ID, ASSEMBLY_PRESETS, STUD_FRACTION, assemblyFigures, sizeForU,
  layerLambda, type AssemblyLayerSpec, type AssemblyPart, type LayerKind,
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
  /** Edits not yet saved to the option. */
  dirty: boolean;
  /** Renovation (2026-12-07): the layers are ADDED to an existing construction with this U-value
   *  today - shown as a locked row, and the U-value is 1 / (1/U today + the added layers). */
  existing?: { u: number; label: string };
  /** The note under the U-value (default: what the option's energy level asks). */
  targetLabel?: string;
}

export default function AssemblyEditor(p: AssemblyEditorProps) {
  const t = useT();
  const [hover, setHover] = useState<number | null>(null);
  const [target, setTarget] = useState<number | null>(null);
  const [help, setHelp] = useState(false);
  const [about, setAbout] = useState<number | null>(null);   // the layer whose material is explained
  const opts = { climateConcrete: p.climateConcrete, groundBPrime: p.groundBPrime };
  const fig = assemblyFigures(p.layers, p.part, opts);
  // Renovation: today's construction + the added layers (those outside a ventilated gap don't count).
  const rAdded = fig.layers.reduce((a, x) => a + (x.ignored ? 0 : x.r), 0);
  if (p.existing) fig.u = 1 / (1 / p.existing.u + rAdded);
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
  // Wikells prices per layer (server's material register), and the build-up's cost per m².
  const wk = useLayerPrices();
  // The Wikells products as the material list (2026-12-03): families with the thicknesses Wikells sells.
  const prod = useWikellsProducts();
  const fams = useMemo(() => familyIndex(prod), [prod]);
  const [q, setQ] = useState("");
  const famOf = (l: AssemblyLayerSpec): WkFamily | undefined => (l.wikells ? fams.get(l.wikells.family) : undefined);
  const prices = p.layers.map((l) => {
    if (l.thicknessMm <= 0) return null;
    const f = famOf(l);
    const o = f?.options.find((x) => Math.abs(x.t - l.thicknessMm) < 0.5);
    if (o) return { sek: o.cost, approx: false, basis: o.name };
    return priceOf(wk, l.materialId, l.thicknessMm);
  });
  const convertible = p.layers.some((l) => !l.wikells && defaultFamily(prod, l.materialId));
  // Each general layer becomes the Wikells product of its kind; a layer thicker than any single
  // product becomes two or three boards of it (so the U-value stays where it was).
  const switchAll = () => p.onChange(toWikellsLayers(p.layers, prod));
  const pick = (i: number, value: string) => {
    const l = p.layers[i]!;
    if (value.startsWith("wk:")) {
      const f = fams.get(value.slice(3)); if (!f) return;
      const nm = NEW_LAYER_BY_ID[f.base];
      p.onChange(p.layers.map((x, k) => (k === i ? { ...asWikells(x, f), studs: nm?.studs ? x.studs : undefined } : x)));
    } else {
      const nm = NEW_LAYER_BY_ID[value.slice(4)]; if (!nm) return;
      p.onChange(p.layers.map((x, k) => (k === i ? { materialId: nm.id, thicknessMm: Math.min(nm.maxMm, Math.max(nm.minMm, l.thicknessMm)), studs: nm.studs ? l.studs : undefined } : x)));
    }
  };
  /** The material list: Wikells products by Wikells' categories (filtered by the search), then our general materials. */
  const materialOptions = (current?: string) => {
    const ql = q.trim().toLowerCase();
    return (<>
      {(prod?.categories ?? []).map((c) => {
        const fs = c.families.filter((f) => !ql || f.family.toLowerCase().includes(ql) || `wk:${f.family}` === current);
        return fs.length ? (
          <optgroup key={c.name} label={`Wikells · ${t(c.name)}`}>
            {fs.map((f) => <option key={c.name + f.family} value={`wk:${f.family}`}>{f.family}{f.lambda ? ` (λ ${f.lambda})` : ""} · {f.options.length > 1 ? `${f.options[0]!.t}-${f.options[f.options.length - 1]!.t} mm` : `${f.options[0]!.t} mm`}</option>)}
          </optgroup>
        ) : null;
      })}
      {/* Everything is a Wikells product except the ventilated air gap. */}
      {KINDS.map((k) => {
        const ms = NEW_LAYER_MATERIALS.filter((x) => x.kind === k && (`gen:${x.id}` === current
          || (NON_WIKELLS_KEPT.has(x.id) && (!ql || t(x.label).toLowerCase().includes(ql)))));
        return ms.length ? (
          <optgroup key={k} label={`${t("Not in Wikells")} · ${t(KIND_LABEL[k])}`}>
            {ms.map((x) => <option key={x.id} value={`gen:${x.id}`}>{t(x.label)}{prod?.available && defaultFamily(prod, x.id) ? ` (${t("general - pick a Wikells product")})` : ""}</option>)}
          </optgroup>
        ) : null;
      })}
    </>);
  };
  const priced = p.layers.filter((l, i) => l.thicknessMm > 0 && prices[i]).length, used = p.layers.filter((l) => l.thicknessMm > 0).length;
  const costM2 = prices.reduce((a, x) => a + (x?.sek ?? 0), 0);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <Section layers={p.existing ? [...p.layers, { materialId: "existing", thicknessMm: p.part === "wall" ? 200 : 220 }] : p.layers} part={p.part} hover={hover} setHover={setHover} outside={outsideLabel} inside={insideLabel} />

      {/* Totals */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 6 }}>
        <Stat label={t("U-value")} value={fig.u != null ? fig.u.toFixed(3) : "—"} unit="W/m²K"
          tone={uOk ? "good" : "warn"} sub={p.targetLabel ?? t("level asks {u}", { u: p.targetU.toFixed(2) })} />
        <Stat label={p.existing ? t("Added thickness") : t("Thickness")} value={fmt(fig.thicknessMm)} unit="mm" />
        <Stat label={t("Embodied carbon")} value={fmt(fig.co2M2, 1)} unit="kg CO₂e/m²" sub="A1–A5" />
        <Stat label={t("Cost")} value={wk?.available && priced ? fmt(costM2) : "—"} unit="SEK/m²"
          sub={!wk?.available ? t("prices not installed") : priced < used ? t("{p} of {n} layers priced", { p: priced, n: used }) : "Wikells"} />
      </div>

      {/* What "conducts" and "insulates" mean (opened from the ⓘ on any layer). */}
      {help && (
        <div style={{ fontSize: 12, lineHeight: 1.55, color: "var(--ink-2)", background: "var(--accent-soft)", border: "1px solid rgba(31,92,75,0.18)",
          borderRadius: 6, padding: "9px 11px", position: "relative" }}>
          <button onClick={() => setHelp(false)} aria-label={t("Close")}
            style={{ position: "absolute", top: 6, right: 6, border: 0, background: "none", cursor: "pointer", color: "var(--muted)" }}><X size={14} /></button>
          <div style={{ marginBottom: 5 }}><b>{t("Conducts")}</b> — {t("how easily heat flows through the material itself, whatever its thickness. Lower is a better insulator: mineral wool about 0.036, timber 0.13, concrete 1.7. (Thermal conductivity λ, W/m·K.)")}</div>
          <div style={{ marginBottom: 5 }}><b>{t("Insulates")}</b> — {t("how much this layer, at its thickness, holds heat back: thickness in metres ÷ conducts. Thicker layers insulate more; the % is its share of the whole build-up. (Thermal resistance R, m²K/W.)")}</div>
          <div><b>{t("U-value")}</b> — {t("the whole wall, roof or slab together: 1 ÷ (all the layers' insulates + the air films on both surfaces). It is how much heat leaks through; lower is better.")}</div>
          {fig.u != null && p.existing && (
            <div style={{ marginTop: 6, color: "var(--muted)", fontVariantNumeric: "tabular-nums" }}>
              {t("Here: 1 ÷ (1 ÷ U today {u0} + the added layers {r}) = U {u}", { u0: p.existing.u.toFixed(2), r: fmt(rAdded, 2), u: fig.u.toFixed(3) })}
            </div>
          )}
          {fig.u != null && p.part !== "floor" && !p.existing && (
            <div style={{ marginTop: 6, color: "var(--muted)", fontVariantNumeric: "tabular-nums" }}>
              {t("Here: 1 ÷ {sum} = U {u}", { sum: fmt(1 / fig.u, 2), u: fig.u.toFixed(3) })}
            </div>
          )}
          {p.part === "floor" && !p.existing && (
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
                <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <select value={l.wikells ? `wk:${l.wikells.family}` : `gen:${l.materialId}`}
                  title={`${l.wikells ? `Wikells: ${l.wikells.name} · ` : ""}${MATERIAL_INFO[l.materialId] ? t(MATERIAL_INFO[l.materialId]!) : ""}`}
                  onChange={(e) => pick(i, e.target.value)} style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: "100%" }}>
                  {materialOptions(l.wikells ? `wk:${l.wikells.family}` : `gen:${l.materialId}`)}
                </select>
                {MATERIAL_INFO[l.materialId] && (
                  <button onClick={() => setAbout((a) => (a === i ? null : i))} title={t("What is this material?")} aria-label={t("What is this material?")}
                    style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: about === i ? "var(--accent)" : "var(--muted)", display: "inline-flex" }}>
                    <Info size={14} />
                  </button>
                )}
                </div>
                {about === i && MATERIAL_INFO[l.materialId] && (
                  <div style={{ fontSize: 11.5, lineHeight: 1.45, color: "var(--ink-2)", background: "rgba(31,92,75,0.06)", padding: "5px 7px", marginTop: 4 }}>
                    {t(MATERIAL_INFO[l.materialId]!)}
                  </div>
                )}
                <div style={{ display: "flex", gap: 10, fontSize: 11, color: "var(--muted)", marginTop: 3, flexWrap: "wrap" }}>
                  {layerLambda(l) != null && (
                    <span title={t("Thermal conductivity (W/m·K): how easily heat passes through the material. Lower insulates better.")}>
                      {t("conducts {v}", { v: layerLambda(l)! })}</span>
                  )}
                  <span title={t("Thermal resistance of this layer (m²K/W) = thickness ÷ conductivity, and its share of all the insulating the build-up does. Higher insulates better.")}>
                    {lf?.ignored ? t("outside the air gap - no U-value")
                      : t("insulates {r} ({p} % of the total)", { r: fmt(lf?.r ?? 0, 2), p: fmt(share * 100) })}</span>
                  <button onClick={() => setHelp((h) => !h)} title={t("What do these numbers mean?")} aria-label={t("What do these numbers mean?")}
                    style={{ border: 0, background: "none", padding: 0, cursor: "pointer", color: help ? "var(--accent)" : "var(--muted)", display: "inline-flex", alignItems: "center" }}>
                    <Info size={13} />
                  </button>
                  <span>{fmt(lf?.co2M2 ?? 0, 1)} kg CO₂e/m²</span>
                  {wk?.available && (prices[i]
                    ? <span title={`${t("Wikells")}: ${prices[i]!.basis}${prices[i]!.approx ? ` - ${t("interpolated to this thickness")}` : ""}${prices[i]!.note ? ` - ${t(prices[i]!.note!)}` : ""}`}
                        style={{ color: "var(--ink-2)" }}>{prices[i]!.approx ? "≈ " : ""}{fmt(prices[i]!.sek)} SEK/m²</span>
                    : <span title={wk.materials[l.materialId]?.note ? t(wk.materials[l.materialId]!.note!) : t("No matching Wikells article")}>{t("price not available")}</span>)}
                  {m?.studs && (
                    <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}
                      title={t("Insulation between studs or joists at 600 mm centres: {p} % of the layer is timber, which leaks more heat.", { p: Math.round(STUD_FRACTION[p.part] * 100) })}>
                      <input type="checkbox" checked={!!l.studs} onChange={(e) => set(i, { studs: e.target.checked || undefined })} />
                      {p.part === "wall" ? t("between studs") : t("between joists")}
                    </label>
                  )}
                </div>
              </div>
              {famOf(l) ? (
                <div>
                  <select value={l.thicknessMm} onChange={(e) => {
                    const o = famOf(l)!.options.find((x) => x.t === Number(e.target.value)); if (!o) return;
                    set(i, { thicknessMm: o.t, wikells: { family: l.wikells!.family, row: o.row, name: o.name } });
                  }} style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: "100%" }} title={t("The thicknesses Wikells sells this product in")}>
                    {famOf(l)!.options.map((o) => <option key={o.t} value={o.t}>{o.t} mm · {fmt(o.cost)} kr</option>)}
                  </select>
                  <div style={{ fontSize: 10.5, color: "var(--muted)", marginTop: 2 }}>{t("{n} thicknesses", { n: famOf(l)!.options.length })}</div>
                </div>
              ) : (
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
              )}
              <div style={{ display: "flex", flexDirection: "column", gap: 1 }}>
                <IconBtn title={t("Move out")} onClick={() => move(i, -1)} disabled={i === 0}><ArrowUp size={13} /></IconBtn>
                <IconBtn title={t("Move in")} onClick={() => move(i, 1)} disabled={i === p.layers.length - 1}><ArrowDown size={13} /></IconBtn>
                <IconBtn title={t("Remove layer")} onClick={() => p.onChange(p.layers.filter((_, k) => k !== i))} disabled={p.layers.length <= 1 && !p.existing}><Trash2 size={13} /></IconBtn>
              </div>
            </div>
          );
        })}
        {p.existing && (
          <div style={{ display: "grid", gridTemplateColumns: "12px 1fr auto", gap: 8, alignItems: "center", padding: "6px 9px", borderTop: "1px solid var(--line)",
            background: "repeating-linear-gradient(135deg, rgba(22,33,31,0.035) 0 6px, transparent 6px 12px)" }}>
            <span style={{ width: 12, height: 26, borderRadius: 2, background: "#c9c5ba", border: "1px solid rgba(0,0,0,0.15)" }} />
            <div style={{ fontSize: 12.5 }}>
              <b>{p.existing.label}</b>
              <div style={{ fontSize: 11, color: "var(--muted)" }}>{t("kept as it is · U today {u} W/m²K (the energy model's)", { u: p.existing.u.toFixed(2) })}</div>
            </div>
            <span style={{ fontSize: 11, color: "var(--muted)" }}>{t("existing")}</span>
          </div>
        )}
        <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase", color: "var(--muted)", padding: "5px 9px", background: "rgba(22,33,31,0.03)", borderTop: "1px solid var(--line)" }}>
          ↓ {insideLabel}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 9px", borderTop: "1px solid var(--line)", fontSize: 12 }}>
          <b>{t(p.existing ? "Added {mm} mm" : "Total thickness {mm} mm", { mm: fmt(p.layers.reduce((a, l) => a + Math.max(0, l.thicknessMm), 0)) })}</b>
          <span style={{ color: "var(--muted)" }}>{t("{n} layers", { n: p.layers.length })}</span>
          {prod?.available && convertible && (
            <button className="ft-btn" onClick={switchAll} style={{ marginLeft: "auto", padding: "3px 9px", fontSize: 11.5 }}
              title={t("Each general material becomes the Wikells product of that kind with the most thicknesses, at its nearest thickness.")}>
              {t("Switch all layers to Wikells products")}</button>
          )}
        </div>
      </div>

      {/* Add a layer / start from a typical build-up / size the insulation */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
          <Plus size={14} />
          <select value="" onChange={(e) => {
            const v = e.target.value;
            if (v.startsWith("wk:")) {
              const f = fams.get(v.slice(3)); if (!f) return;
              const base = NEW_LAYER_BY_ID[f.base];
              p.onChange([...p.layers, asWikells({ materialId: f.base, thicknessMm: base?.defaultMm ?? f.options[0]!.t }, f)]);
              return;
            }
            const m = NEW_LAYER_BY_ID[v.slice(4)]; if (!m) return;
            p.onChange([...p.layers, { materialId: m.id, thicknessMm: m.defaultMm }]);
          }} style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: 190 }}>
            <option value="">{t("Add a layer (inside)…")}</option>
            {materialOptions()}
          </select>
          {prod?.available && (
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search materials…")}
              title={t("Narrows the material lists (e.g. 'stenull', 'gips', 'panel')")}
              style={{ ...inputStyle, padding: "4px 6px", fontSize: 12.5, width: 150 }} />
          )}
        </label>
      </div>
      {p.isCustom && !p.dirty && (
        <div><button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12 }} onClick={p.onReset}
          title={t("Back to the frame's typical build-up and the option's U-value")}><RotateCcw size={13} /> {t("Typical build-up")}</button></div>
      )}
      {fig.notes.filter((n) => !n.startsWith("Includes the ground") && !(p.existing && n === "No insulation layer.")).map((n, i) => <div key={i} style={{ fontSize: 11.5, color: "var(--muted)" }}>{t(n)}</div>)}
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
  // Compact: label (+ note) on one line, value + unit on the next.
  return (
    <div style={{ border: "1px solid var(--line)", padding: "4px 7px", minWidth: 0 }}>
      <div style={{ fontSize: 10.5, color: "var(--muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {label}{sub && <span style={{ marginLeft: 4, opacity: 0.85 }}>· {sub}</span>}
      </div>
      <div style={{ fontSize: 14, fontWeight: 700, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap",
        color: tone === "good" ? "var(--accent)" : tone === "warn" ? "var(--warn)" : "var(--ink, #16211f)" }}>{value}
        <span style={{ fontSize: 10, fontWeight: 400, color: "var(--muted)", marginLeft: 3 }}>{unit}</span></div>
    </div>
  );
}

/* ── To-scale section drawing with the usual hatches ── */
export function Patterns() {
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

export function Section({ layers, part, hover, setHover, outside, inside }: {
  layers: AssemblyLayerSpec[]; part: AssemblyPart; hover: number | null; setHover: (i: number | null) => void; outside: string; inside: string;
}) {
  const horizontal = part === "wall";      // a wall reads left (outside) to right (inside)
  const W = 420, Hh = horizontal ? 95 : 150;   // a wall strip half as tall (2026-12-03): the layers read across
  const total = Math.max(1, layers.reduce((a, l) => a + l.thicknessMm, 0));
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
