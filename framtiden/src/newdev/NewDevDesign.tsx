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
import { embodied, stageTotal, constructionCost, ventOf, heatingIdOf, summarise, type NewDevVariant } from "@planner/utils/newDevCalc";
import { useWizardStore } from "@planner/store/wizard";
import { Loader2, Play } from "lucide-react";
import { useFgeo, useNewDevSim, ComplianceTable, RulesNote, MAX_SHORTLIST } from "./energyRules";
import { usePvProduction } from "./SolarPanel";
import { WIKELLS_NEW_BUILD, PART_LABEL, type ConstructionPart, type WikellsPick } from "@planner/utils/newDevWikells";
import { WIKELLS_SOURCE } from "@planner/config/wikellsData";

const PARTS: ConstructionPart[] = ["wall", "roof", "floor", "win"];
/** Wikells items grouped as the catalogue groups them, for the pickers. */
const GROUPED: Record<ConstructionPart, [string, WikellsPick[]][]> = Object.fromEntries(PARTS.map((p) => {
  const m = new Map<string, WikellsPick[]>();
  // No CLT constructions (2026-12-03): Framtiden offers no CLT.
  for (const it of WIKELLS_NEW_BUILD[p]) if (!/\bCLT\b/.test(`${it.group} ${it.desc}`)) m.set(it.group, [...(m.get(it.group) ?? []), it]);
  return [p, [...m.entries()]];
})) as Record<ConstructionPart, [string, WikellsPick[]][]>;
import { useT } from "@planner/i18n";
import Designer3D from "./Designer3D";
import OptionInfo from "./OptionInfo";
import { upgradePilot } from "../pilots";
import {
  useNewDev, StepHeader, Card, SectionTitle, Notice, NumField, Provisional, inputStyle, fmt,
  defaultVariants, newId, VARIANT_COLORS, recolorVariants, FRAMES, withoutClt,
} from "./shared";
import { useHeatingAssumptions } from "./heatingAssumptions";

/** 3 fixed references + up to 5 of the user's own: one validated colour each (8-slot palette). */
const MAX_OPTIONS = 8;

/** Compact selects in the option cards. */
const SEL = { padding: "3px 7px", fontSize: 12.5, marginBottom: 3 } as const;

export default function NewDevDesign() {
  const t = useT();
  const [nd, update] = useNewDev();
  const hsig = useHeatingAssumptions(nd);   // the project's own heating values
  const { buildings, variants } = nd;

  // First visit: the three fixed reference options. Projects from before the
  // references (2026-12-03): an unchanged A/B/C becomes the reference, an edited
  // one becomes the user's own option, and any missing reference is added back.
  useEffect(() => {
    if (!variants.length) update({ variants: defaultVariants() });
    else if (variants.every((v) => v.reference === undefined)) {
      const strip = (v: NewDevVariant) => JSON.stringify({ ...v, id: 0, name: 0, color: 0, reference: 0, shortlisted: 0 });
      const defs = defaultVariants();
      const refs = defs.map((d) => { const m = variants.find((v) => strip(v) === strip(d)); return m ? { ...m, name: d.name, reference: true } : d; });
      const own = variants.filter((v) => !refs.some((r) => r.id === v.id)).map((v) => ({ ...v, reference: false, name: `${v.name} (${t("mine")})` }));
      const all = [...refs, ...own];
      update({ variants: recolorVariants(all) ?? all });
    } else {
      // Options coloured by position; CLT options from before 2026-12-03 become timber frame.
      const noClt = variants.map(withoutClt), changed = noClt.some((v, i) => v !== variants[i]);
      const rc = recolorVariants(noClt);
      if (rc || changed) update({ variants: rc ?? noClt });
    }
    // Jättesten saved from an older version of the model: refresh it from the bundled one.
    const up = upgradePilot(nd);
    if (up) update({ ...up, sim: nd.sim });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Change an option. A reference option stays as it is: the change goes into the
   *  user's own copy of it instead (returned id = the option that changed). */
  const patch = (id: string, p: Partial<NewDevVariant>): string => {
    const v = variants.find((x) => x.id === id);
    if (!v) return id;
    if (!v.reference) {
      update({ variants: variants.map((x) => (x.id === id ? { ...x, ...p } : x)) });
      return id;
    }
    if (variants.length >= MAX_OPTIONS) return id;
    const copy: NewDevVariant = { ...v, ...p, id: newId("opt"), reference: false, shortlisted: false,
      name: p.name ?? `${v.name} (${t("mine")})`, color: VARIANT_COLORS[variants.length % VARIANT_COLORS.length]!, u: { ...v.u, ...(p.u ?? {}) } };
    update({ variants: [...variants, copy] });
    return copy.id;
  };
  /** Shortlist ticks change the option itself, references included (no copy). */
  const setShortlisted = (id: string, on: boolean) => update({ variants: variants.map((x) => (x.id === id ? { ...x, shortlisted: on } : x)) });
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
    update({ variants: [...variants, { ...v, id: newId("opt"), name: `${v.name} (${t("copy")})`, color, u: { ...v.u }, reference: false, shortlisted: false }] });
  };
  /** "+ Create your own" in the 3D designer: the selected option as the user's own, named "My option N". */
  const createOwn = (fromId: string): string | null => {
    const from = variants.find((x) => x.id === fromId);
    if (!from || variants.length >= MAX_OPTIONS) return null;
    const n = variants.filter((x) => !x.reference).length + 1;
    const copy: NewDevVariant = { ...from, id: newId("opt"), name: t("My option {n}", { n }), color: VARIANT_COLORS[variants.length % VARIANT_COLORS.length]!,
      u: { ...from.u }, reference: false, shortlisted: false };
    update({ variants: [...variants, copy] });
    return copy.id;
  };
  const remove = (id: string) => {
    if (variants.find((v) => v.id === id)?.reference) return;     // references stay
    const rest = variants.filter((v) => v.id !== id);
    update({ variants: recolorVariants(rest) ?? rest });
  };

  /* Ventilation and heating must agree: an exhaust-air heat pump needs exhaust
     ventilation, and that ventilation choice brings the heat pump with it. */
  const setVent = (v: NewDevVariant, ventId: string) => {
    const sys = VENTILATION_SYSTEMS.find((s) => s.id === ventId)!;
    patch(v.id, { ventId, heatingId: sys.heatingId ?? (v.heatingId === "eahp" ? "dh_keep" : v.heatingId) });
  };
  const setHeating = (v: NewDevVariant, heatingId: string): string =>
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

  // Every option simulated with the fast model, re-run 1.5 s after the last change.
  const city = useWizardStore((s) => s.project.city);
  const { fgeo, kommun } = useFgeo(city, nd.fgeo);
  const rules = nd.rules ?? "bfs2026";
  const simState = useNewDevSim(nd, update, city, variants, { auto: true, debounceMs: 1500 });
  // What the solar panels make a year, all buildings (null while the yields load).
  const pvBy = usePvProduction(buildings, nd.placements);
  const pvTotal = Object.values(pvBy).reduce<number | null>((a, x) => (a == null || x.kwh == null ? null : a + x.kwh), 0);
  const compareSummaries = useMemo(() => variants.map((v) => summarise(buildings, v, simState.fresh ? nd.sim!.results : [], fgeo)),
    [variants, buildings, nd.sim, simState.fresh, fgeo, hsig]);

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
        createOwn={createOwn} canCreate={variants.length < MAX_OPTIONS}
        demolished={(nd.demolished ?? []).map((d) => d.key)} cityId="gothenburg"
        sunMoment={nd.sunMoment} onSunMoment={(m) => update({ sunMoment: m })}
        sims={simState.fresh ? nd.sim!.results : []} onRemove={remove} onHeating={setHeating}
        assumptions={nd.heatingAssumptions} onAssumptions={(a) => update({ heatingAssumptions: a, sim: nd.sim })}
        onPv={(pv) => update({ buildings: buildings.map((x) => (pv[x.id] ? { ...x, pv: pv[x.id] } : x)), sim: nd.sim })} />

      {/* Every option simulated (EPSM RC, seconds) and checked against the energy rules;
          tick the ones to take forward to Steps 3-5. */}
      <Card>
        <SectionTitle right={
          <span style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 12, color: "var(--muted)" }}>
            {simState.running ? <><Loader2 size={13} className="animate-spin" /> {t("Simulating all options…")}</>
              : simState.fresh ? t("EPSM RC model · {s} s", { s: nd.sim!.seconds }) : t("Updating after your changes…")}
            <button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => void simState.run()} disabled={simState.running}>
              <Play size={12} /> {t("Simulate")}</button>
          </span>}>
          {t("Compare the options")}
        </SectionTitle>
        {simState.error && <Notice tone="error">{t("The simulation failed: {error}", { error: simState.error })}</Notice>}
        <ComplianceTable summaries={compareSummaries} pvKwh={pvTotal}
          shortlist={{ isOn: (id) => !!variants.find((v) => v.id === id)?.shortlisted, toggle: (id) => {
            const v = variants.find((x) => x.id === id)!;
            setShortlisted(id, !v.shortlisted);
          }, canAdd: variants.filter((v) => v.shortlisted).length < MAX_SHORTLIST }}
          notSimulatedNote={t("simulating…")} />
        <div style={{ fontSize: 12, color: "var(--ink-2)", marginTop: 8 }}>
          {variants.some((v) => v.shortlisted)
            ? t("Taken forward to Steps 3-5: {names}.", { names: variants.filter((v) => v.shortlisted).map((v) => v.name).join(", ") })
            : t("Tick up to {n} options to take forward to Steps 3-5 (apartment simulations, carbon and cost, report). With none ticked, all options go forward.", { n: MAX_SHORTLIST })}
        </div>
        <RulesNote rules={rules} uses={Array.from(new Set(buildings.map((b) => b.use)))} />
      </Card>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(360px, 1fr))", gap: 14 }}>
        {variants.map((v) => {
          const frame = FRAME_TYPES.find((f) => f.id === v.frameId);
          const emb = embodiedOf[v.id];
          return (
            <Card key={v.id} style={{ borderColor: `${v.color}66`, padding: "12px 14px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                <span style={{ width: 10, height: 10, borderRadius: 99, background: v.color, flexShrink: 0 }} />
                <input value={v.name} onChange={(e) => patch(v.id, { name: e.target.value })} disabled={v.reference}
                  style={{ ...inputStyle, fontWeight: 600, padding: "5px 8px", ...(v.reference ? { background: "var(--surface-2)" } : {}) }} />
                <OptionInfo v={v} />
                {v.reference && (
                  <span style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.5, textTransform: "uppercase", color: "var(--muted)",
                    border: "1px solid var(--line-strong)", borderRadius: 3, padding: "1px 5px", whiteSpace: "nowrap" }}>{t("reference")}</span>
                )}
                <button title={v.reference ? t("Make my own copy") : t("Duplicate")} onClick={() => duplicate(v)} disabled={variants.length >= MAX_OPTIONS}
                  style={{ background: "transparent", border: 0, color: "rgba(22,33,31,0.68)", cursor: "pointer" }}><Copy size={14} /></button>
                {!v.reference && (
                  <button title={t("Remove")} onClick={() => remove(v.id)}
                    style={{ background: "transparent", border: 0, color: "rgba(22,33,31,0.68)", cursor: "pointer" }}><Trash2 size={14} /></button>
                )}
              </div>

              {/* Energy level */}
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "2px 0 3px" }}>{t("Energy level")}</div>
              <select value={v.energyLevelId} onChange={(e) => applyLevel(v.id, e.target.value)} style={{ ...inputStyle, ...SEL }}>
                {ENERGY_LEVELS.map((l) => <option key={l.id} value={l.id}>{t(l.name)}</option>)}
              </select>
              <p style={{ fontSize: 11, color: "rgba(22,33,31,0.58)", margin: "0 0 5px", lineHeight: 1.35 }}>
                {t(ENERGY_LEVELS.find((l) => l.id === v.energyLevelId)?.description ?? "")}
              </p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 6px" }}>
                {(["wall", "roof", "floor"] as const).map((p) => {
                  const own = !!v.assemblies?.[p]?.length;
                  return (
                    <NumField key={p} label={t(p === "wall" ? "U wall" : p === "roof" ? "U roof" : "U floor")} value={v.u[p]} step={0.01} min={0.04} width={58} compact
                      disabled={own} title={own ? t("Set by this option's layer build-up in Design in 3D") : undefined}
                      onChange={(x) => patch(v.id, { u: { ...v.u, [p]: x } })} />
                  );
                })}
                <NumField label={t("U window")} value={v.u.win} step={0.05} min={0.5} width={58} compact onChange={(x) => patch(v.id, { u: { ...v.u, win: x } })} />
                <NumField label={t("Glazing share")} value={Math.round(v.wwr * 100)} step={1} min={5} max={80} suffix="%" width={66} compact onChange={(x) => patch(v.id, { wwr: x / 100 })} />
                <NumField label={t("Air leakage")} value={v.infiltrationAch} step={0.01} min={0} suffix={t("ach")} width={78} compact onChange={(x) => patch(v.id, { infiltrationAch: x })} />
                <NumField label={t("Ventilation")} value={v.ventilationAch} step={0.05} min={0} suffix={t("ach")} width={78} compact onChange={(x) => patch(v.id, { ventilationAch: x })} />
              </div>
              <div style={{ fontSize: 10.5, color: "rgba(22,33,31,0.53)", marginTop: 2 }}>{t("U-values in W/m²K · ach = air changes per hour")}</div>
              {/* Which U-values were changed from the Wikells construction's own. */}
              {PARTS.some((p) => v.constructions?.[p]?.u != null && v.constructions[p]!.u !== v.u[p]) && (
                <div style={{ fontSize: 11, color: "#E8880C", marginTop: 3 }}>
                  {PARTS.filter((p) => v.constructions?.[p]?.u != null && v.constructions[p]!.u !== v.u[p])
                    .map((p) => t("{part}: your U {u} (Wikells {w})", { part: t(PART_LABEL[p]), u: v.u[p], w: v.constructions![p]!.u! })).join(" · ")}
                </div>
              )}

              {/* Ventilation system */}
              <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "10px 0 3px" }}>{t("Ventilation system")}</div>
              <select value={ventOf(v).id} onChange={(e) => setVent(v, e.target.value)} style={{ ...inputStyle, ...SEL }}>
                {VENTILATION_SYSTEMS.map((s) => <option key={s.id} value={s.id}>{t(s.name)}</option>)}
              </select>

              <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
                {ventOf(v).recovers && (
                  <NumField label={t("Heat recovery")} value={Math.round(v.heatRecovery * 100)} step={1} min={0} max={95} suffix="%" width={66} compact onChange={(x) => patch(v.id, { heatRecovery: x / 100 })} />
                )}
                <span style={{ fontSize: 11, color: "rgba(22,33,31,0.63)", paddingBottom: 3 }}>
                  {t("Fan power {sfp} kW per m³/s", { sfp: ventOf(v).sfp })}
                </span>
              </div>

              {/* Frame */}
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "10px 0 3px" }}>
                {t("Structural frame")} <Provisional title={t("The frame's carbon counts inner walls from typical ratios (0.25 m² load-bearing and 0.45 m² partition wall per m² floor), not this project's own quantities.")} />
              </div>
              <select value={v.frameId} onChange={(e) => patch(v.id, { frameId: e.target.value })} style={{ ...inputStyle, ...SEL }}>
                {FRAMES.map((f) => <option key={f.id} value={f.id}>{t(f.name)}</option>)}
              </select>
              <p style={{ fontSize: 11, color: "rgba(22,33,31,0.58)", margin: "0 0 4px", lineHeight: 1.35 }}>{frame ? t(frame.description) : ""}</p>
              {/* Every frame stands on a concrete ground slab, so the choice always applies. */}
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "rgba(22,33,31,0.88)", cursor: "pointer" }}>
                <input type="checkbox" checked={v.climateConcrete} onChange={(e) => patch(v.id, { climateConcrete: e.target.checked })} />
                {t("Climate-improved concrete")}
              </label>

              {/* Constructions from Wikells (optional, per element) */}
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "10px 0 3px" }}>
                {t("Constructions (Wikells)")}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                {PARTS.map((part) => {
                  const cur = v.constructions?.[part];
                  return (
                    <label key={part} style={{ display: "grid", gridTemplateColumns: "84px 1fr", alignItems: "center", gap: 6, fontSize: 11.5, color: "rgba(22,33,31,0.78)" }}>
                      {t(PART_LABEL[part])}
                      <select value={cur?.code ?? ""} onChange={(e) => pickConstruction(v, part, e.target.value)}
                        title={cur ? `${cur.code} ${cur.desc}` : undefined} style={{ ...inputStyle, padding: "2px 5px", fontSize: 11.5 }}>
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
              <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 0.8, textTransform: "uppercase", color: "rgba(22,33,31,0.53)", margin: "10px 0 3px" }}>{t("Heating system")}</div>
              <select value={heatingIdOf(v)} onChange={(e) => setHeating(v, e.target.value)} style={{ ...inputStyle, ...SEL }}>
                {NEW_HEATING_IDS.map((id) => <option key={id} value={id}>{t(NEW_HEATING_LABEL[id]!)}</option>)}
              </select>
              {ventOf(v).heatingId && (
                <div style={{ fontSize: 11.5, color: "rgba(22,33,31,0.63)", marginTop: 4 }}>{t("Set by the ventilation system above.")}</div>
              )}

              {/* Live embodied */}
              <div style={{ marginTop: 10, paddingTop: 8, borderTop: "1px solid rgba(22,33,31,0.07)", display: "flex", gap: 16, alignItems: "flex-start" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 20, fontWeight: 700, color: v.color, fontVariantNumeric: "tabular-nums" }}>{buildings.length ? fmt(emb?.perBta) : "—"}</div>
                  <div style={{ fontSize: 10.5, color: "rgba(22,33,31,0.63)" }}>{t("kg CO₂e/m² gross floor area (A1–A5)")}</div>
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 20, fontWeight: 700, color: "rgba(22,33,31,0.9)", fontVariantNumeric: "tabular-nums" }}>{buildings.length ? fmt(emb?.totalT) : "—"}</div>
                  <div style={{ fontSize: 10.5, color: "rgba(22,33,31,0.63)" }}>{t("tonnes CO₂e, all buildings")}</div>
                </div>
                {PARTS.some((p) => v.constructions?.[p]) && (
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 20, fontWeight: 700, color: "rgba(22,33,31,0.9)", fontVariantNumeric: "tabular-nums" }}>{buildings.length ? fmt((emb?.costSek ?? 0) / 1e6, 1) : "—"}</div>
                    <div style={{ fontSize: 10.5, color: "rgba(22,33,31,0.63)" }}>{t("million SEK to build (Wikells, excl. VAT)")}</div>
                  </div>
                )}
              </div>
            </Card>
          );
        })}

      </div>

    </div>
  );
}
