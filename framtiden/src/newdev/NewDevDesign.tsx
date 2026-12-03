/* Framtiden app: ported from frontend/src/pages/newdev/NewDevDesign.tsx (2026-12-02). Logic is the planner's (@planner/...); only colours
   and layout are Framtiden's. When the planner page changes, port the change by hand:
   same code, its dark-theme colours mapped to the ft-* light theme. */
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
  ENERGY_LEVELS, FRAME_TYPES, NEW_HEATING_IDS, NEW_HEATING_LABEL, AREA_RATIOS,
  VENTILATION_SYSTEMS,
} from "@planner/config/newDevelopment";
import { embodied, stageTotal, constructionCost, ventOf, heatingIdOf, type NewDevVariant } from "@planner/utils/newDevCalc";
import { WIKELLS_NEW_BUILD, PART_LABEL, type ConstructionPart, type WikellsPick } from "@planner/utils/newDevWikells";
import { WIKELLS_SOURCE } from "@planner/config/wikellsData";

const PARTS: ConstructionPart[] = ["wall", "roof", "floor", "win"];
/** Wikells items grouped as the catalogue groups them, for the pickers. */
const GROUPED: Record<ConstructionPart, [string, WikellsPick[]][]> = Object.fromEntries(PARTS.map((p) => {
  const m = new Map<string, WikellsPick[]>();
  for (const it of WIKELLS_NEW_BUILD[p]) m.set(it.group, [...(m.get(it.group) ?? []), it]);
  return [p, [...m.entries()]];
})) as Record<ConstructionPart, [string, WikellsPick[]][]>;
import { useT } from "@planner/i18n";
import Designer3D from "./Designer3D";
import { upgradePilotBuildings } from "../pilots";
import {
  useNewDev, StepHeader, Card, SectionTitle, Notice, NumField, Provisional, inputStyle, fmt,
  defaultVariants, newId, VARIANT_COLORS, recolorVariants,
} from "./shared";

const MAX_OPTIONS = 6;

export default function NewDevDesign() {
  const t = useT();
  const [nd, update] = useNewDev();
  const { buildings, variants } = nd;

  // First visit: three options that span the usual choice.
  useEffect(() => {
    if (!variants.length) update({ variants: defaultVariants() });
    else { const rc = recolorVariants(variants); if (rc) update({ variants: rc }); }   // options coloured by position
    // Jättesten saved before roofs and balconies were read: add them from the model.
    const up = upgradePilotBuildings(buildings);
    if (up) update({ buildings: up, sim: nd.sim });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const patch = (id: string, p: Partial<NewDevVariant>) =>
    update({ variants: variants.map((v) => (v.id === id ? { ...v, ...p } : v)) });
  const applyLevel = (id: string, levelId: string) => {
    const lv = ENERGY_LEVELS.find((l) => l.id === levelId)!;
    // Parts with their own layer build-up keep the U-value of those layers.
    const v = variants.find((x) => x.id === id)!;
    const u = { ...lv.u };
    for (const p of ["wall", "roof", "floor"] as const) if (v.assemblies?.[p]?.length) u[p] = v.u[p];
    patch(id, { energyLevelId: levelId, u, infiltrationAch: lv.infiltrationAch, ventilationAch: lv.ventilationAch, heatRecovery: lv.heatRecovery });
  };
  const duplicate = (v: NewDevVariant) => {
    if (variants.length >= MAX_OPTIONS) return;
    const color = VARIANT_COLORS[variants.length % VARIANT_COLORS.length]!;
    update({ variants: [...variants, { ...v, id: newId("opt"), name: `${v.name} (${t("copy")})`, color, u: { ...v.u } }] });
  };
  const remove = (id: string) => update({ variants: recolorVariants(variants.filter((v) => v.id !== id)) ?? variants.filter((v) => v.id !== id) });

  /* Ventilation and heating must agree: an exhaust-air heat pump needs exhaust
     ventilation, and that ventilation choice brings the heat pump with it. */
  const setVent = (v: NewDevVariant, ventId: string) => {
    const sys = VENTILATION_SYSTEMS.find((s) => s.id === ventId)!;
    patch(v.id, { ventId, heatingId: sys.heatingId ?? (v.heatingId === "eahp" ? "dh_keep" : v.heatingId) });
  };
  const setHeating = (v: NewDevVariant, heatingId: string) =>
    patch(v.id, heatingId === "eahp" ? { heatingId, ventId: "fvp" } : { heatingId, ...(ventOf(v).heatingId ? { ventId: "f" } : {}) });

  /** Pick (or clear) a Wikells construction: it brings its U-value, which can
   *  still be overridden in the field above. */
  const pickConstruction = (v: NewDevVariant, part: ConstructionPart, code: string) => {
    const pick = WIKELLS_NEW_BUILD[part].find((p) => p.code === code);
    const constructions = { ...(v.constructions ?? {}) };
    if (pick) constructions[part] = pick; else delete constructions[part];
    // A Wikells construction replaces the part's own layer build-up.
    const assemblies = { ...(v.assemblies ?? {}) };
    if (pick && part !== "win") delete assemblies[part];
    patch(v.id, { constructions, assemblies, ...(pick?.u != null ? { u: { ...v.u, [part]: pick.u } } : {}) });
  };

  // Live embodied carbon (A1–A5) per option, kg CO₂e per m² gross floor area.
  const embodiedOf = useMemo(() => Object.fromEntries(variants.map((v) => {
    let kg = 0, bta = 0, cost = 0;
    const ins: Record<string, number> = {};
    for (const b of buildings) {
      const e = embodied(b, v);
      kg += stageTotal(e.total); bta += e.btaM2;
      Object.assign(ins, e.insulationMm);
      cost += constructionCost(b, v).totalSek;
    }
    return [v.id, { perBta: bta > 0 ? kg / bta : 0, totalT: kg / 1000, ins, costSek: cost }];
  })), [buildings, variants]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: "100%" }}>
      <StepHeader step={2} title="Design Options"
        intro="Set up the ways you could build it. Each option combines an energy level, a structural frame and a heating system; the carbon of the materials is estimated as you change them, and Step 3 simulates the energy." />


      <Designer3D buildings={buildings} variants={variants} patch={patch} placements={nd.placements}
        demolished={(nd.demolished ?? []).map((d) => d.key)} cityId="gothenburg" />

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
                  style={{ background: "transparent", border: 0, color: "rgba(22,33,31,0.68)", cursor: "pointer" }}><Copy size={14} /></button>
                <button title={t("Remove")} onClick={() => remove(v.id)} disabled={variants.length <= 1}
                  style={{ background: "transparent", border: 0, color: "rgba(22,33,31,0.68)", cursor: variants.length <= 1 ? "not-allowed" : "pointer" }}><Trash2 size={14} /></button>
              </div>

              {/* Energy level */}
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "4px 0 6px" }}>{t("Energy level")}</div>
              <select value={v.energyLevelId} onChange={(e) => applyLevel(v.id, e.target.value)} style={{ ...inputStyle, marginBottom: 6 }}>
                {ENERGY_LEVELS.map((l) => <option key={l.id} value={l.id}>{t(l.name)}</option>)}
              </select>
              <p style={{ fontSize: 11.5, color: "rgba(22,33,31,0.58)", margin: "0 0 8px", lineHeight: 1.45 }}>
                {t(ENERGY_LEVELS.find((l) => l.id === v.energyLevelId)?.description ?? "")}
              </p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {(["wall", "roof", "floor"] as const).map((p) => {
                  const own = !!v.assemblies?.[p]?.length;
                  return (
                    <NumField key={p} label={t(p === "wall" ? "U wall" : p === "roof" ? "U roof" : "U floor")} value={v.u[p]} step={0.01} min={0.04} width={72}
                      disabled={own} title={own ? t("Set by this option's layer build-up in Design in 3D") : undefined}
                      onChange={(x) => patch(v.id, { u: { ...v.u, [p]: x } })} />
                  );
                })}
                <NumField label={t("U window")} value={v.u.win} step={0.05} min={0.5} width={72} onChange={(x) => patch(v.id, { u: { ...v.u, win: x } })} />
                <NumField label={t("Glazing share")} value={Math.round(v.wwr * 100)} step={1} min={5} max={80} suffix="%" width={86} onChange={(x) => patch(v.id, { wwr: x / 100 })} />
                <NumField label={t("Air leakage")} value={v.infiltrationAch} step={0.01} min={0} suffix={t("ach")} width={92} onChange={(x) => patch(v.id, { infiltrationAch: x })} />
                <NumField label={t("Ventilation")} value={v.ventilationAch} step={0.05} min={0} suffix={t("ach")} width={92} onChange={(x) => patch(v.id, { ventilationAch: x })} />
              </div>
              <div style={{ fontSize: 11, color: "rgba(22,33,31,0.53)", marginTop: 4 }}>{t("U-values in W/m²K · ach = air changes per hour")}</div>
              {/* Which U-values were changed from the Wikells construction's own. */}
              {PARTS.some((p) => v.constructions?.[p]?.u != null && v.constructions[p]!.u !== v.u[p]) && (
                <div style={{ fontSize: 11, color: "#E8880C", marginTop: 3 }}>
                  {PARTS.filter((p) => v.constructions?.[p]?.u != null && v.constructions[p]!.u !== v.u[p])
                    .map((p) => t("{part}: your U {u} (Wikells {w})", { part: t(PART_LABEL[p]), u: v.u[p], w: v.constructions![p]!.u! })).join(" · ")}
                </div>
              )}

              {/* Ventilation system */}
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "14px 0 6px" }}>{t("Ventilation system")}</div>
              <select value={ventOf(v).id} onChange={(e) => setVent(v, e.target.value)} style={{ ...inputStyle, marginBottom: 6 }}>
                {VENTILATION_SYSTEMS.map((s) => <option key={s.id} value={s.id}>{t(s.name)}</option>)}
              </select>
              <p style={{ fontSize: 11.5, color: "rgba(22,33,31,0.58)", margin: "0 0 6px", lineHeight: 1.45 }}>{t(ventOf(v).description)}</p>
              <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
                {ventOf(v).recovers && (
                  <NumField label={t("Heat recovery")} value={Math.round(v.heatRecovery * 100)} step={1} min={0} max={95} suffix="%" width={92} onChange={(x) => patch(v.id, { heatRecovery: x / 100 })} />
                )}
                <span style={{ fontSize: 11.5, color: "rgba(22,33,31,0.63)", paddingBottom: 6 }}>
                  {t("Fan power {sfp} kW per m³/s", { sfp: ventOf(v).sfp })}
                </span>
              </div>

              {/* Frame */}
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "14px 0 6px" }}>
                {t("Structural frame")} <Provisional title={t(AREA_RATIOS.source)} />
              </div>
              <select value={v.frameId} onChange={(e) => patch(v.id, { frameId: e.target.value })} style={{ ...inputStyle, marginBottom: 6 }}>
                {FRAME_TYPES.map((f) => <option key={f.id} value={f.id}>{t(f.name)}</option>)}
              </select>
              <p style={{ fontSize: 11.5, color: "rgba(22,33,31,0.58)", margin: "0 0 6px", lineHeight: 1.45 }}>{frame ? t(frame.description) : ""}</p>
              {/* Every frame stands on a concrete ground slab, so the choice always applies. */}
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "rgba(22,33,31,0.88)", cursor: "pointer" }}>
                <input type="checkbox" checked={v.climateConcrete} onChange={(e) => patch(v.id, { climateConcrete: e.target.checked })} />
                {t("Climate-improved concrete")}
              </label>

              {/* Constructions from Wikells (optional, per element) */}
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "14px 0 6px" }}>
                {t("Constructions (Wikells)")}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {PARTS.map((part) => {
                  const cur = v.constructions?.[part];
                  return (
                    <label key={part} style={{ display: "grid", gridTemplateColumns: "92px 1fr", alignItems: "center", gap: 8, fontSize: 12, color: "rgba(22,33,31,0.78)" }}>
                      {t(PART_LABEL[part])}
                      <select value={cur?.code ?? ""} onChange={(e) => pickConstruction(v, part, e.target.value)}
                        title={cur ? `${cur.code} ${cur.desc}` : undefined} style={{ ...inputStyle, padding: "5px 7px", fontSize: 12 }}>
                        <option value="">{part === "win" ? t("Typical triple-glazed window (U-value above)") : t("Typical build-up for the frame (U-value above)")}</option>
                        {GROUPED[part].map(([group, items]) => (
                          <optgroup key={group} label={group}>
                            {items.map((it) => (
                              <option key={it.code} value={it.code}>
                                {`${it.code} ${it.desc} · ${it.u != null ? `U ${it.u}` : t("no U-value")} · ${fmt(it.costSekM2)} SEK/m²`}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                    </label>
                  );
                })}
              </div>
              {PARTS.some((p) => v.constructions?.[p]) && (
                <div style={{ fontSize: 11.5, color: "rgba(22,33,31,0.63)", marginTop: 5, lineHeight: 1.5 }}>
                  {PARTS.filter((p) => v.constructions?.[p]).map((p) => {
                    const c = v.constructions![p]!;
                    return `${t(PART_LABEL[p])}: ${fmt(c.costSekM2)} SEK/m², ${fmt(c.a13KgM2, 1)} kg CO₂e/m²${c.u == null ? ` · ${t("no Wikells U-value - set it above")}` : ""}`;
                  }).join(" · ")}
                </div>
              )}

              {/* Heating */}
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "14px 0 6px" }}>{t("Heating system")}</div>
              <select value={heatingIdOf(v)} onChange={(e) => setHeating(v, e.target.value)} style={inputStyle}>
                {NEW_HEATING_IDS.map((id) => <option key={id} value={id}>{t(NEW_HEATING_LABEL[id]!)}</option>)}
              </select>
              {ventOf(v).heatingId && (
                <div style={{ fontSize: 11.5, color: "rgba(22,33,31,0.63)", marginTop: 4 }}>{t("Set by the ventilation system above.")}</div>
              )}

              {/* Live embodied */}
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid rgba(22,33,31,0.07)", display: "flex", gap: 18, flexWrap: "wrap" }}>
                <div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: v.color, fontVariantNumeric: "tabular-nums" }}>{buildings.length ? fmt(emb?.perBta) : "—"}</div>
                  <div style={{ fontSize: 11, color: "rgba(22,33,31,0.63)" }}>{t("kg CO₂e/m² gross floor area, materials and construction (A1–A5)")}</div>
                </div>
                <div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: "rgba(22,33,31,0.9)", fontVariantNumeric: "tabular-nums" }}>{buildings.length ? fmt(emb?.totalT) : "—"}</div>
                  <div style={{ fontSize: 11, color: "rgba(22,33,31,0.63)" }}>{t("tonnes CO₂e, all buildings")}</div>
                </div>
                <div>
                  <div style={{ fontSize: 20, fontWeight: 700, color: "rgba(22,33,31,0.9)", fontVariantNumeric: "tabular-nums" }}>
                    {buildings.length && PARTS.some((p) => v.constructions?.[p]) ? fmt((emb?.costSek ?? 0) / 1e6, 1) : "—"}
                  </div>
                  <div style={{ fontSize: 11, color: "rgba(22,33,31,0.63)", maxWidth: 190 }}>
                    {PARTS.some((p) => v.constructions?.[p])
                      ? t("million SEK to build: {parts} (Wikells, excl. VAT)", { parts: PARTS.filter((p) => v.constructions?.[p]).map((p) => t(PART_LABEL[p]).toLowerCase()).join(", ") })
                      : t("construction cost - pick Wikells constructions to price them")}
                  </div>
                </div>
              </div>
              {emb && Object.keys(emb.ins).length > 0 && (
                <div style={{ fontSize: 11.5, color: "rgba(22,33,31,0.63)", marginTop: 6 }}>
                  {t("Insulation to reach these U-values: walls {w}, roof {r}, under the slab {g}.", {
                    w: v.assemblies?.wall ? t("in your build-up") : v.constructions?.wall ? t("in the Wikells wall") : `${emb.ins.walls ?? "—"} mm`,
                    r: v.assemblies?.roof ? t("in your build-up") : v.constructions?.roof ? t("in the Wikells roof") : `${emb.ins.roof ?? "—"} mm`,
                    g: v.assemblies?.floor ? t("in your build-up") : v.constructions?.floor ? t("in the Wikells slab") : `${emb.ins.ground ?? "—"} mm` })}
                </div>
              )}
            </Card>
          );
        })}

        {variants.length < MAX_OPTIONS && (
          <button onClick={() => duplicate(variants[variants.length - 1] ?? defaultVariants()[0]!)}
            style={{ minHeight: 160, borderRadius: 7, border: "1px dashed rgba(22,33,31,0.36)", background: "transparent",
              color: "rgba(22,33,31,0.73)", display: "flex", alignItems: "center", justifyContent: "center", gap: 8, cursor: "pointer", fontSize: 13 }}>
            <Plus size={16} /> {t("Add an option")}
          </button>
        )}
      </div>

      <Card>
        <SectionTitle>{t("What the carbon estimate covers")}</SectionTitle>
        <p style={{ fontSize: 12.5, color: "rgba(22,33,31,0.73)", margin: 0, lineHeight: 1.6 }}>
          {t("Ground slab and footings, frame, floors, external and inner walls, partitions, roof, insulation and windows: product manufacture (A1–A3), transport to site (A4) and construction including material wasted on site (A5), with Boverket's climate database factors. These are the parts a Swedish climate declaration covers (load-bearing structure, building envelope and inner walls). Not included: piling, balconies, stairs and lifts, building services (pipes, ducts, wiring) and interior finishes. Quantities are typical build-ups, so use the figures to compare the options rather than as a declared value.")}{" "}
          {t("A Wikells construction counts with Wikells' own A1–A3 figure for that construction, plus transport and construction (A4, A5) as a share taken from Boverket's factors for its main material - the same method as the renovation steps. Prices: {src}", { src: WIKELLS_SOURCE })}
        </p>
      </Card>
    </div>
  );
}
