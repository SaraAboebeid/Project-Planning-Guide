/* "Edit assembly" for a renovation, Revit style (ported from Framtiden's new-development layer
   editor, framtiden/src/newdev/AssemblyEditor.tsx, 2026-12-02, in Poseidon's 90s look): the
   layers ADDED to one wall / roof / ground floor, outside layer first, above the existing
   construction (locked), with a to-scale section drawing and each layer's thermal resistance,
   price and carbon. Every layer is a Wikells register product at a thickness Wikells sells. */
import { useMemo, useState } from "react";
import { locale, useLang } from "../i18n";
import type { WkProducts } from "../wikellsRegister";
import { LAYER_BY_ID, layerThermals, STUD_FRACTION, type LayerPart, type LayerSpec } from "./layerLib";
import { asWikells, famKey, figuresOf, layerCost, partCategories, type FamRef } from "./layers";

const nf = (v: number, d = 0) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);

export default function AssemblyEditor({ part, layers, onChange, u0, existingLabel, target, products, idx, rate }: {
  part: LayerPart; layers: LayerSpec[]; onChange: (ls: LayerSpec[]) => void;
  u0: number; existingLabel: string; target: number;
  products: WkProducts | null; idx: Map<string, FamRef>; rate: number;
}) {
  const [, t] = useLang();
  const [hover, setHover] = useState<number | null>(null);
  const [q, setQ] = useState("");
  const [help, setHelp] = useState(false);
  const fig = figuresOf(u0, layers, part, idx, rate);
  const th = layerThermals(layers, part);
  const costs = layers.map((l) => layerCost(l, part, idx, rate));
  const ok = fig.u <= target + 1e-9;
  const outside = part === "Roof" ? t("Outside (attic)") : part === "Floor" ? t("Below (crawl space or basement)") : t("Outside");
  const inside = part === "Roof" ? t("Inside (ceiling)") : part === "Floor" ? t("Inside (floor)") : t("Inside");

  const set = (i: number, l: LayerSpec) => onChange(layers.map((x, k) => (k === i ? l : x)));
  const move = (i: number, d: number) => {
    const j = i + d; if (j < 0 || j >= layers.length) return;
    const ls = [...layers]; [ls[i], ls[j]] = [ls[j]!, ls[i]!]; onChange(ls);
  };
  /** The product list: only this part's register categories (walls: wall materials, roof: roof
      materials, ground floor: floor materials); a layer already using another product keeps it. */
  const cats = useMemo(() => {
    const own = partCategories(products, part);
    const extra = layers.flatMap((l) => {
      const ref = l.wikells ? idx.get(famKey(l.wikells.cat, l.wikells.family)) : undefined;
      return ref && !own.some((c) => c.name === ref.cat && c.families.includes(ref.f)) ? [{ name: ref.cat, families: [ref.f] }] : [];
    });
    return [...own, ...extra] as WkProducts["categories"];
  }, [products, part, layers, idx]);
  const options = (current?: string) => {
    const ql = q.trim().toLowerCase();
    return (<>
      {cats.map((c) => {
        const fs = c.families.filter((f) => !ql || f.family.toLowerCase().includes(ql) || famKey(c.name, f.family) === current);
        return fs.length ? (
          <optgroup key={c.name} label={`Wikells · ${t(part === "Walls" && c.name === "Interior plaster" ? "Render" : c.name)}`}>
            {fs.map((f) => <option key={c.name + f.family} value={famKey(c.name, f.family)}>
              {f.family}{f.lambda ? ` (λ ${f.lambda})` : ""} · {f.options.length > 1 ? `${f.options[0]!.t}–${f.options[f.options.length - 1]!.t} mm` : `${f.options[0]!.t} mm`}</option>)}
          </optgroup>
        ) : null;
      })}
      <optgroup label={t("Not a Wikells product")}><option value="gen:vent_gap">{t("Ventilated gap on battens")}</option></optgroup>
    </>);
  };
  const pick = (i: number, v: string) => {
    if (v === "gen:vent_gap") { set(i, { materialId: "vent_gap", thicknessMm: 28 }); return; }
    const ref = idx.get(v); if (ref) set(i, asWikells(layers[i]!, ref));
  };
  const add = (v: string) => {
    if (v === "gen:vent_gap") { onChange([...layers, { materialId: "vent_gap", thicknessMm: 28 }]); return; }
    const ref = idx.get(v); if (!ref) return;
    onChange([...layers, asWikells({ materialId: ref.f.base, thicknessMm: ref.f.options[Math.floor(ref.f.options.length / 2)]!.t }, ref)]);
  };

  return (
    <div className="col" style={{ gap: 6 }}>
      <Section layers={[...layers, { materialId: "existing", thicknessMm: part === "Walls" ? 200 : 220 }]} part={part} hover={hover} setHover={setHover} outside={outside} inside={inside} />

      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 4 }}>
        <Stat label={t("U-value after")} value={fig.u.toFixed(3)} unit="W/m²K" tone={ok ? "good" : "bad"}
          sub={`${t("today")} ${u0.toFixed(2)}`} />
        <Stat label={t("Added thickness")} value={nf(fig.thicknessMm)} unit="mm" />
        <Stat label={t("Cost")} value={nf(fig.costM2)} unit="SEK/m²" sub={t("incl. overheads")} />
        <Stat label={t("Embodied carbon")} value={nf(fig.co2M2, 1)} unit="kg CO₂e/m²" sub={fig.co2Approx ? t("partly typical values") : "Wikells"} />
      </div>
      <div className="small" style={{ color: ok ? "var(--good)" : "var(--bad)", fontWeight: "bold" }}>
        {ok ? t("✓ Meets the renovation requirement of the building regulations (U ≤ {u})", { u: target })
          : t("✗ Does not meet the renovation requirement of the building regulations (U ≤ {u})", { u: target })}
        <button className="btn mini" style={{ marginLeft: 6 }} onClick={() => setHelp((h) => !h)} title={t("What do these numbers mean?")}>?</button>
      </div>
      {help && (
        <div className="hint small" style={{ lineHeight: 1.45 }}>
          <div><b>{t("Insulates")}</b>: {t("how much a layer holds heat back: thickness in metres ÷ how easily the material conducts heat (λ). Thicker and lower λ insulate more. (Thermal resistance R, m²K/W.)")}</div>
          <div><b>{t("U-value after")}</b>: 1 ÷ (1 ÷ {t("U today")} {u0.toFixed(2)} + {t("the added layers")} {nf(fig.rAdded, 2)}) = {fig.u.toFixed(3)} W/m²K. {t("Layers outside a ventilated gap protect the wall but do not count.")}</div>
          <div>{t("Price: Wikells material register 2026 construction cost + Wikells' overheads (2.72 × labour, 10 % on subcontracted work), excl. VAT. Not included: scaffolding, removing the old finish, moving downpipes and window sills.")}</div>
        </div>
      )}

      <div className="sunken-panel" style={{ padding: 0, overflow: "auto" }}>
        <table className="list sheet">
          <thead><tr>
            <th style={{ width: 10 }} /><th>{t("Layer (Wikells product)")}</th><th>{t("Thickness")}</th>
            <th className="num" title={t("Thermal resistance, m²K/W")}>{t("Insulates")}</th>
            <th className="num">SEK/m²</th><th className="num">kg CO₂e/m²</th><th />
          </tr></thead>
          <tbody>
            <tr><td colSpan={7} className="small muted">▲ {outside}</td></tr>
            {layers.map((l, i) => {
              const m = LAYER_BY_ID[l.materialId];
              const ref = l.wikells ? idx.get(famKey(l.wikells.cat, l.wikells.family)) : undefined;
              const cur = l.wikells ? famKey(l.wikells.cat, l.wikells.family) : `gen:${l.materialId}`;
              return (
                <tr key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} style={hover === i ? { background: "#eef6f7" } : undefined}>
                  <td><span style={{ display: "inline-block", width: 10, height: 18, background: m?.color ?? "#ccc", border: "1px solid #808080" }} /></td>
                  <td>
                    <select className="field" style={{ width: 230, minHeight: 18 }} value={cur} onChange={(e) => pick(i, e.target.value)}
                      title={l.wikells ? `Wikells: ${l.wikells.name} (${t("row")} ${l.wikells.row})` : t(m?.label ?? l.materialId)}>
                      {options(cur)}
                    </select>
                    {m?.studs && (
                      <label className="small" style={{ marginLeft: 4 }} title={t("Insulation between studs or joists at 600 mm centres: {p} % of the layer is timber, which lets more heat through.", { p: Math.round(STUD_FRACTION[part] * 100) })}>
                        <input type="checkbox" checked={!!l.studs} onChange={(e) => set(i, { ...l, studs: e.target.checked || undefined })} /> {part === "Walls" ? t("between studs") : t("between joists")}
                      </label>
                    )}
                  </td>
                  <td>
                    {ref ? (
                      <select className="field" style={{ width: 86, minHeight: 18 }} value={l.thicknessMm} title={t("The thicknesses Wikells sells this product in")}
                        onChange={(e) => { const o = ref.f.options.find((x) => x.t === Number(e.target.value)); if (o) set(i, asWikells(l, ref, o.t)); }}>
                        {ref.f.options.map((o) => <option key={o.row} value={o.t}>{o.t} mm</option>)}
                      </select>
                    ) : (
                      <span className="row" style={{ gap: 2 }}>
                        <input className="field" type="number" style={{ width: 56, minHeight: 18 }} value={l.thicknessMm} min={10} max={100} step={1}
                          onChange={(e) => { const v = Number(e.target.value); if (v > 0) set(i, { ...l, thicknessMm: v }); }} /> mm
                      </span>
                    )}
                  </td>
                  <td className="num">{th[i]?.ignored ? <span className="muted" title={t("Outside the ventilated gap: does not count towards the U-value")}>–</span> : nf(th[i]?.r ?? 0, 2)}</td>
                  <td className="num">{l.materialId === "vent_gap" ? <span className="muted" title={t("Battens not priced")}>–</span> : nf(costs[i]!.sek)}</td>
                  <td className="num" title={costs[i]!.co2FromBoverket ? t("No figure in Wikells: Boverket's typical value") : undefined}>
                    {costs[i]!.co2 == null ? "–" : `${costs[i]!.co2FromBoverket ? "≈ " : ""}${nf(costs[i]!.co2!, 1)}`}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <button className="btn mini" title={t("Move out")} disabled={i === 0} onClick={() => move(i, -1)}>▲</button>
                    <button className="btn mini" title={t("Move in")} disabled={i === layers.length - 1} onClick={() => move(i, 1)}>▼</button>
                    <button className="btn mini" title={t("Remove layer")} onClick={() => onChange(layers.filter((_, k) => k !== i))}>✕</button>
                  </td>
                </tr>
              );
            })}
            <tr style={{ background: "repeating-linear-gradient(135deg, #f0f0f0 0 6px, #fff 6px 12px)" }}>
              <td><span style={{ display: "inline-block", width: 10, height: 18, background: "#c9c5ba", border: "1px solid #808080" }} /></td>
              <td colSpan={2}><b>{existingLabel}</b> <span className="small muted">{t("kept as it is · U today {u} W/m²K (the energy model's)", { u: u0.toFixed(2) })}</span></td>
              <td className="num muted">{nf(1 / u0, 2)}</td><td colSpan={3} className="small muted">{t("existing")}</td>
            </tr>
            <tr><td colSpan={7} className="small muted">▼ {inside}</td></tr>
          </tbody>
        </table>
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <select className="field" value="" onChange={(e) => add(e.target.value)} style={{ width: 230 }}>
          <option value="">{t("+ Add a layer (inside)…")}</option>
          {options()}
        </select>
        <input className="field" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Search products…")} style={{ width: 140 }}
          title={t("Narrows the product lists (e.g. 'stenull', 'gips', 'panel')")} />
        {!products && <span className="small muted">{t("Loading the Wikells register…")}</span>}
      </div>
    </div>
  );
}

function Stat({ label, value, unit, sub, tone }: { label: string; value: string; unit: string; sub?: string; tone?: "good" | "bad" }) {
  return (
    <div className="sunken-panel" style={{ padding: "2px 5px", background: "#fff", overflow: "hidden" }}>
      <div className="small muted" style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{label}{sub && <> · {sub}</>}</div>
      <div style={{ fontWeight: "bold", fontSize: 14, whiteSpace: "nowrap", color: tone === "good" ? "var(--good)" : tone === "bad" ? "var(--bad)" : undefined }}>
        {value} <span className="small" style={{ fontWeight: "normal" }}>{unit}</span></div>
    </div>
  );
}

/* ── To-scale section drawing with the usual hatches ── */
function Patterns() {
  return (
    <defs>
      <pattern id="h-insulation" width="10" height="8" patternUnits="userSpaceOnUse"><path d="M0 4 Q2.5 0 5 4 T10 4" fill="none" stroke="rgba(0,0,0,0.35)" strokeWidth="0.8" /></pattern>
      <pattern id="h-concrete" width="9" height="9" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="0.9" fill="rgba(0,0,0,0.35)" /><circle cx="6.5" cy="6" r="0.6" fill="rgba(0,0,0,0.3)" /></pattern>
      <pattern id="h-timber" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="rgba(0,0,0,0.28)" strokeWidth="0.8" /></pattern>
      <pattern id="h-masonry" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="8" stroke="rgba(0,0,0,0.35)" strokeWidth="1" /><line x1="4" y1="0" x2="4" y2="8" stroke="rgba(0,0,0,0.2)" strokeWidth="0.6" /></pattern>
      <pattern id="h-air" width="6" height="6" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="0.6" fill="rgba(0,0,0,0.25)" /></pattern>
    </defs>
  );
}

export function Section({ layers, part, hover, setHover, outside, inside }: {
  layers: LayerSpec[]; part: LayerPart; hover: number | null; setHover: (i: number | null) => void; outside: string; inside: string;
}) {
  const horizontal = part === "Walls";      // a wall reads left (outside) to right (inside)
  const W = 420, Hh = horizontal ? 95 : 140;
  const total = Math.max(1, layers.reduce((a, l) => a + l.thicknessMm, 0));
  const span = horizontal ? W - 110 : Hh - 30;
  const k = span / total;
  let acc = 0;
  return (
    <svg viewBox={`0 0 ${W} ${Hh}`} style={{ width: "100%", height: "auto", background: "#fff", boxShadow: "var(--sunken)" }}>
      <Patterns />
      {layers.map((l, i) => {
        const m = LAYER_BY_ID[l.materialId];
        const s = acc * k; acc += l.thicknessMm; const d = Math.max(0.6, l.thicknessMm * k);
        // walls: outside left; roof: attic on top; floor: crawl space at the bottom, the floor above
        const rect = horizontal ? { x: 55 + s, y: 12, width: d, height: Hh - 40 }
          : part === "Roof" ? { x: 165, y: 12 + s, width: W - 225, height: d }
          : { x: 165, y: Hh - 18 - s - d, width: W - 225, height: d };
        const strong = hover === i;
        return (
          <g key={i} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
            <rect {...rect} fill={m?.color ?? "#ccc"} stroke={strong ? "#000" : "rgba(0,0,0,0.45)"} strokeWidth={strong ? 1.6 : 0.6} />
            {m && m.hatch !== "solid" && m.hatch !== "board" && <rect {...rect} fill={`url(#h-${m.hatch})`} pointerEvents="none" />}
            {l.studs && (horizontal
              ? <rect x={rect.x} y={rect.y + rect.height * 0.42} width={rect.width} height={rect.height * 0.12} fill="#d9b382" stroke="rgba(0,0,0,0.4)" strokeWidth={0.5} pointerEvents="none" />
              : <rect x={rect.x + rect.width * 0.45} y={rect.y} width={Math.max(4, rect.width * 0.03)} height={rect.height} fill="#d9b382" stroke="rgba(0,0,0,0.4)" strokeWidth={0.5} pointerEvents="none" />)}
            {(strong || l.thicknessMm * k > 16) && l.materialId !== "existing" && (horizontal
              ? <text x={rect.x + rect.width / 2} y={Hh - 15} fontSize="9" textAnchor="middle" fill="#000">{l.thicknessMm}</text>
              : <text x={W - 64} y={rect.y + rect.height / 2 + 3} fontSize="9" fill="#000">{l.thicknessMm}</text>)}
          </g>
        );
      })}
      {horizontal ? (
        <>
          <text x={4} y={Hh / 2} fontSize="9.5" fill="#444">{outside}</text>
          <text x={W - 4} y={Hh / 2} fontSize="9.5" fill="#444" textAnchor="end">{inside}</text>
        </>
      ) : (
        <>
          <text x={4} y={part === "Roof" ? 20 : Hh - 22} fontSize="9.5" fill="#444">{outside}</text>
          <text x={4} y={part === "Roof" ? Hh - 22 : 20} fontSize="9.5" fill="#444">{inside}</text>
        </>
      )}
    </svg>
  );
}
