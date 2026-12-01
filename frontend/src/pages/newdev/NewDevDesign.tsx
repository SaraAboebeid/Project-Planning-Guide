/**
 * New Development · Step 2 — Design Options.
 * Each option is one way to build the same buildings: an energy ambition
 * (U-values, airtightness, ventilation heat recovery), a structural frame and
 * a heating system. Embodied carbon is shown live here, because it only needs
 * the geometry; energy needs the Step 3 simulation.
 */
import { useEffect, useMemo } from "react";
import { Plus, Copy, Trash2 } from "lucide-react";
import {
  ENERGY_LEVELS, ENERGY_LEVEL_NOTE, FRAME_TYPES, NEW_HEATING_IDS, NEW_HEATING_LABEL, AREA_RATIOS,
} from "../../config/newDevelopment";
import { embodied, stageTotal, type NewDevVariant } from "../../utils/newDevCalc";
import { useT } from "../../i18n";
import {
  useNewDev, StepHeader, Card, SectionTitle, Notice, NumField, Provisional, inputStyle, fmt,
  defaultVariants, newId, VARIANT_COLORS,
} from "./shared";

const MAX_OPTIONS = 6;

export default function NewDevDesign() {
  const t = useT();
  const [nd, update] = useNewDev();
  const { buildings, variants } = nd;

  // First visit: three options that span the usual choice.
  useEffect(() => {
    if (!variants.length) update({ variants: defaultVariants() });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const patch = (id: string, p: Partial<NewDevVariant>) =>
    update({ variants: variants.map((v) => (v.id === id ? { ...v, ...p } : v)) });
  const applyLevel = (id: string, levelId: string) => {
    const lv = ENERGY_LEVELS.find((l) => l.id === levelId)!;
    patch(id, { energyLevelId: levelId, u: { ...lv.u }, infiltrationAch: lv.infiltrationAch, ventilationAch: lv.ventilationAch, heatRecovery: lv.heatRecovery });
  };
  const duplicate = (v: NewDevVariant) => {
    if (variants.length >= MAX_OPTIONS) return;
    const used = new Set(variants.map((x) => x.color));
    const color = VARIANT_COLORS.find((c) => !used.has(c)) ?? v.color;
    update({ variants: [...variants, { ...v, id: newId("opt"), name: `${v.name} (${t("copy")})`, color, u: { ...v.u } }] });
  };
  const remove = (id: string) => update({ variants: variants.filter((v) => v.id !== id) });

  // Live embodied carbon (A1–A5) per option, kg CO₂e per m² gross floor area.
  const embodiedOf = useMemo(() => Object.fromEntries(variants.map((v) => {
    let kg = 0, bta = 0;
    const ins: Record<string, number> = {};
    for (const b of buildings) {
      const e = embodied(b, v);
      kg += stageTotal(e.total); bta += e.btaM2;
      Object.assign(ins, e.insulationMm);
    }
    return [v.id, { perBta: bta > 0 ? kg / bta : 0, totalT: kg / 1000, ins }];
  })), [buildings, variants]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }}>
      <StepHeader step={2} title="Design Options"
        intro="Set up the ways you could build it. Each option combines an energy level, a structural frame and a heating system; the carbon of the materials is estimated as you change them, and Step 3 simulates the energy." />

      <Notice>
        {t(ENERGY_LEVEL_NOTE)}{" "}
        {t("Material quantities per m² of each frame are typical build-ups, not a bill of quantities - they are marked provisional. Insulation thickness follows from the U-value you set.")}
      </Notice>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(360px, 1fr))", gap: 14 }}>
        {variants.map((v) => {
          const frame = FRAME_TYPES.find((f) => f.id === v.frameId);
          const emb = embodiedOf[v.id];
          return (
            <Card key={v.id} style={{ borderColor: `${v.color}66` }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
                <span style={{ width: 10, height: 10, borderRadius: 99, background: v.color, flexShrink: 0 }} />
                <input value={v.name} onChange={(e) => patch(v.id, { name: e.target.value })}
                  style={{ ...inputStyle, fontWeight: 600, padding: "5px 8px" }} />
                <button title={t("Duplicate")} onClick={() => duplicate(v)} disabled={variants.length >= MAX_OPTIONS}
                  style={{ background: "transparent", border: 0, color: "rgba(255,255,255,0.5)", cursor: "pointer" }}><Copy size={14} /></button>
                <button title={t("Remove")} onClick={() => remove(v.id)} disabled={variants.length <= 1}
                  style={{ background: "transparent", border: 0, color: "rgba(255,255,255,0.5)", cursor: variants.length <= 1 ? "not-allowed" : "pointer" }}><Trash2 size={14} /></button>
              </div>

              {/* Energy level */}
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(255,255,255,0.35)", margin: "4px 0 6px" }}>{t("Energy level")}</div>
              <select value={v.energyLevelId} onChange={(e) => applyLevel(v.id, e.target.value)} style={{ ...inputStyle, marginBottom: 6 }}>
                {ENERGY_LEVELS.map((l) => <option key={l.id} value={l.id}>{t(l.name)}</option>)}
              </select>
              <p style={{ fontSize: 11.5, color: "rgba(255,255,255,0.4)", margin: "0 0 8px", lineHeight: 1.45 }}>
                {t(ENERGY_LEVELS.find((l) => l.id === v.energyLevelId)?.description ?? "")}
              </p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <NumField label={t("U wall")} value={v.u.wall} step={0.01} min={0.05} width={72} onChange={(x) => patch(v.id, { u: { ...v.u, wall: x } })} />
                <NumField label={t("U roof")} value={v.u.roof} step={0.01} min={0.04} width={72} onChange={(x) => patch(v.id, { u: { ...v.u, roof: x } })} />
                <NumField label={t("U floor")} value={v.u.floor} step={0.01} min={0.05} width={72} onChange={(x) => patch(v.id, { u: { ...v.u, floor: x } })} />
                <NumField label={t("U window")} value={v.u.win} step={0.05} min={0.5} width={72} onChange={(x) => patch(v.id, { u: { ...v.u, win: x } })} />
                <NumField label={t("Glazing share")} value={Math.round(v.wwr * 100)} step={1} min={5} max={80} suffix="%" width={86} onChange={(x) => patch(v.id, { wwr: x / 100 })} />
                <NumField label={t("Air leakage")} value={v.infiltrationAch} step={0.01} min={0} suffix={t("ach")} width={92} onChange={(x) => patch(v.id, { infiltrationAch: x })} />
                <NumField label={t("Ventilation")} value={v.ventilationAch} step={0.05} min={0} suffix={t("ach")} width={92} onChange={(x) => patch(v.id, { ventilationAch: x })} />
                <NumField label={t("Heat recovery")} value={Math.round(v.heatRecovery * 100)} step={1} min={0} max={95} suffix="%" width={92} onChange={(x) => patch(v.id, { heatRecovery: x / 100 })} />
              </div>
              <div style={{ fontSize: 11, color: "rgba(255,255,255,0.35)", marginTop: 4 }}>{t("U-values in W/m²K · ach = air changes per hour")}</div>

              {/* Frame */}
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(255,255,255,0.35)", margin: "14px 0 6px" }}>
                {t("Structural frame")} <Provisional title={t(AREA_RATIOS.source)} />
              </div>
              <select value={v.frameId} onChange={(e) => patch(v.id, { frameId: e.target.value })} style={{ ...inputStyle, marginBottom: 6 }}>
                {FRAME_TYPES.map((f) => <option key={f.id} value={f.id}>{t(f.name)}</option>)}
              </select>
              <p style={{ fontSize: 11.5, color: "rgba(255,255,255,0.4)", margin: "0 0 6px", lineHeight: 1.45 }}>{frame ? t(frame.description) : ""}</p>
              {/* Every frame stands on a concrete ground slab, so the choice always applies. */}
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "rgba(255,255,255,0.7)", cursor: "pointer" }}>
                <input type="checkbox" checked={v.climateConcrete} onChange={(e) => patch(v.id, { climateConcrete: e.target.checked })} />
                {t("Climate-improved concrete")}
              </label>

              {/* Heating */}
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(255,255,255,0.35)", margin: "14px 0 6px" }}>{t("Heating system")}</div>
              <select value={v.heatingId} onChange={(e) => patch(v.id, { heatingId: e.target.value })} style={inputStyle}>
                {NEW_HEATING_IDS.map((id) => <option key={id} value={id}>{t(NEW_HEATING_LABEL[id]!)}</option>)}
              </select>

              {/* Live embodied */}
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid rgba(255,255,255,0.07)", display: "flex", gap: 18, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: v.color, fontVariantNumeric: "tabular-nums" }}>{buildings.length ? fmt(emb?.perBta) : "—"}</div>
                  <div style={{ fontSize: 11, color: "rgba(255,255,255,0.45)" }}>{t("kg CO₂e/m² gross floor area, materials and construction (A1–A5)")}</div>
                </div>
                <div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: "rgba(255,255,255,0.85)", fontVariantNumeric: "tabular-nums" }}>{buildings.length ? fmt(emb?.totalT) : "—"}</div>
                  <div style={{ fontSize: 11, color: "rgba(255,255,255,0.45)" }}>{t("tonnes CO₂e, all buildings")}</div>
                </div>
              </div>
              {emb && Object.keys(emb.ins).length > 0 && (
                <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.45)", marginTop: 6 }}>
                  {t("Insulation to reach these U-values: walls {w} mm, roof {r} mm, under the slab {g} mm.",
                    { w: emb.ins.walls ?? "—", r: emb.ins.roof ?? "—", g: emb.ins.ground ?? "—" })}
                </div>
              )}
            </Card>
          );
        })}

        {variants.length < MAX_OPTIONS && (
          <button onClick={() => duplicate(variants[variants.length - 1] ?? defaultVariants()[0]!)}
            style={{ minHeight: 160, borderRadius: 14, border: "1px dashed rgba(255,255,255,0.18)", background: "transparent",
              color: "rgba(255,255,255,0.55)", display: "flex", alignItems: "center", justifyContent: "center", gap: 8, cursor: "pointer", fontSize: 13 }}>
            <Plus size={16} /> {t("Add an option")}
          </button>
        )}
      </div>

      <Card>
        <SectionTitle>{t("What the carbon estimate covers")}</SectionTitle>
        <p style={{ fontSize: 12.5, color: "rgba(255,255,255,0.55)", margin: 0, lineHeight: 1.6 }}>
          {t("Ground slab and footings, frame, floors, external and inner walls, partitions, roof, insulation and windows: product manufacture (A1–A3), transport to site (A4) and construction including material wasted on site (A5), with Boverket's climate database factors. These are the parts a Swedish climate declaration covers (load-bearing structure, building envelope and inner walls). Not included: piling, balconies, stairs and lifts, building services (pipes, ducts, wiring) and interior finishes. Quantities are typical build-ups, so use the figures to compare the options rather than as a declared value.")}
        </p>
      </Card>
    </div>
  );
}
