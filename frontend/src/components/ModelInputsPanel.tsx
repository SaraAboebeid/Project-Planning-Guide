/* Step 3 — one building's energy-model inputs, as the simulation resolves them
   (backend /api/simulation-inputs: same request and rules as a run), with
   where each value comes from. The user can correct any of them: an edit is
   stored like a Step 2 table edit (project.buildingEdits + the row's
   user_edits), so Step 2, the Step 3 baseline and every Step 4 package use it.
   Clearing a field (or "reset") returns it to the data's own value. */

import { useEffect, useState } from "react";
import { api, type SimulationBatchBody, type SimulationInputs } from "../api/client";
import { useT } from "../i18n";
import { buildingUseLabel } from "../utils/useLabels";

type Spec = SimulationBatchBody["buildings"][number];

const VENT_LABEL: Record<string, string> = {
  FTX: "Supply and exhaust with heat recovery (FTX)",
  FT: "Supply and exhaust, no heat recovery (FT)",
  F: "Mechanical exhaust (F)",
  S: "Natural draught (S)",
};
const USES = ["bostad_flerfamilj", "bostad_enfamilj", "verksamhet", "samhalle", "industri", "ovrigt"];

export default function ModelInputsPanel({ spec, country, cityId, editable, onEdit }: {
  spec: Spec;
  country: string;
  cityId?: string;
  /** false when the buildings did not come through the Step 2 table (edits live there) */
  editable: boolean;
  onEdit: (field: string, value: string | number | null) => void;
}) {
  const t = useT();
  const [data, setData] = useState<SimulationInputs | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const sig = JSON.stringify(spec);

  useEffect(() => {
    let alive = true;
    const h = setTimeout(() => {
      api.simulationInputs({ country, ...(cityId ? { city_id: cityId } : {}), buildings: [spec], package_id: "baseline" })
        .then((r) => { if (alive) { setData(r.buildings[0] ?? null); setErr(null); } })
        .catch((e) => { if (alive) setErr((e as Error).message); });
    }, 250);
    return () => { alive = false; clearTimeout(h); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, country, cityId]);

  if (err) return <div className="px-3 py-2 text-[12px] text-red-300">{t("Could not load the model inputs:")} {err}</div>;
  if (!data) return <div className="px-3 py-2 text-[12px] text-white/45">{t("Loading the model inputs…")}</div>;
  if (data.engine !== "rc") return <div className="px-3 py-2 text-[12px] text-white/45">{t("The input overview is available for Swedish buildings.")}</div>;

  const edited = new Set(data.edited ?? []);
  const edits = (spec.edits ?? {}) as Record<string, unknown>;

  /** A number cell: commits on Enter / leaving the field; empty = back to the data. */
  const Num = ({ field, value, step = "any", w = 72 }: { field: string; value: number | null | undefined; step?: string; w?: number }) => {
    const [txt, setTxt] = useState(edits[field] != null ? String(edits[field]) : value != null ? String(value) : "");
    const commit = () => {
      const s = txt.trim().replace(",", ".");
      if (!s) { if (edits[field] != null) onEdit(field, null); return; }
      const n = Number(s);
      if (Number.isFinite(n) && n > 0 && String(n) !== String(edits[field] ?? value)) onEdit(field, n);
    };
    return editable ? (
      <input value={txt} onChange={(e) => setTxt(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        inputMode="decimal" step={step} style={{ width: w }}
        className={`bg-[#0d1117] border rounded px-1.5 py-0.5 text-[12px] text-white/85 focus:outline-none focus:border-violet-500/60 ${edits[field] != null ? "border-violet-500/60" : "border-white/12"}`} />
    ) : <span className="text-white/80">{value ?? "—"}</span>;
  };
  const Choice = ({ field, value, options }: { field: string; value: string | null | undefined; options: [string, string][] }) => editable ? (
    <select value={(edits[field] as string) ?? value ?? ""} onChange={(e) => onEdit(field, e.target.value || null)}
      style={{ maxWidth: "100%" }}
      className={`bg-[#0d1117] border rounded px-1.5 py-0.5 text-[12px] text-white/85 focus:outline-none truncate ${edits[field] != null ? "border-violet-500/60" : "border-white/12"}`}>
      {!value && <option value="">—</option>}
      {options.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
    </select>
  ) : <span className="text-white/80">{value ? t(options.find((o) => o[0] === value)?.[1] ?? value) : "—"}</span>;
  // Walls whose glazing came from Step 2 façade photos, in compass order.
  const photoDirs = (["north", "east", "south", "west"] as const)
    .flatMap((d) => (data.window_share_photos?.[d] != null ? [[d, data.window_share_photos[d]!] as const] : []));
  const Src = ({ text, field }: { text?: string | null; field?: string }) => (
    <span className="text-[11px] text-white/40">
      {field && edits[field] != null
        ? <><span className="text-violet-300">{t("your edit")}</span>{editable && <button onClick={() => onEdit(field, null)} className="ml-1.5 underline hover:text-white/70">{t("reset")}</button>}</>
        : text ? t(text) : null}
    </span>
  );
  const Row = ({ label, children, src }: { label: string; children: React.ReactNode; src?: React.ReactNode }) => (
    <div className="grid items-center gap-2 py-1 border-b border-white/5" style={{ gridTemplateColumns: "170px minmax(0, 260px) 1fr" }}>
      <span className="text-[12px] text-white/55">{t(label)}</span>
      <span className="text-[12px] text-white/85 min-w-0 overflow-hidden">{children}</span>
      <span>{src}</span>
    </div>
  );
  const Head = ({ children }: { children: string }) => (
    <div className="mt-3 mb-1 text-[10.5px] font-bold uppercase tracking-wider text-white/35">{t(children)}</div>
  );
  const house = data.use_cat === "bostad_enfamilj";
  const v = data.ventilation!;
  const u = data.u!;

  return (
    <div className="px-3 pb-3">
      <Head>Building and geometry</Head>
      <Row label="Use" src={<Src field="building_use" />}>
        <Choice field="building_use" value={data.use_cat} options={USES.map((x) => [x, buildingUseLabel(x)])} />
      </Row>
      <Row label="Construction year" src={<Src text="energy declaration / building data (sets the TABULA era)" />}>{data.year ?? "—"}</Row>
      <Row label="Footprint (m²)" src={<Src field="footprint_m2" text="building outline" />}><Num field="footprint_m2" value={data.footprint_m2} /></Row>
      <Row label="Floors (heated)" src={<Src field="floors" text={data.floors_source} />}><Num field="floors" value={data.floors} step="1" w={56} /></Row>
      <Row label="Wall height (m)" src={<Src field="height_m" text={data.height_note ? `${data.height_note} (outline ${data.outline_height_m} m)` : "building outline height"} />}>
        <Num field="height_m" value={data.height_m} />
      </Row>
      <Row label="Heated area, certificate (m²)" src={<Src field="atemp" text={data.heated_area_m2 ? "energy declaration (Atemp)" : "no certificate"} />}>
        <Num field="atemp" value={data.heated_area_m2} w={80} />
      </Row>
      <Row label="Floor area in the model (m²)" src={<Src text="footprint × heated floors - kWh/m² are per this area" />}>{data.model_floor_area_m2}</Row>
      {house && (
        <Row label="Attic" src={<Src field="attic" text="houses: unheated attic, walls to the eaves" />}>
          <Choice field="attic" value={data.attic} options={[["unheated", "Unheated (walls to the eaves)"], ["heated", "Heated (walls to the ridge)"]]} />
        </Row>
      )}
      {data.heated_basement && <Row label="Basement" src={<Src text="energy declaration: basement floor, and heated area beyond the storeys above ground" />}>{t("Heated basement")}</Row>}
      <Row label="Walls shared with neighbours" src={<Src field="shared_walls" text={data.terraced ? `terraced house${data.terrace_position ? ` (${data.terrace_position})` : ""}: no heat loss through shared walls` : "none detected"} />}>
        {data.shared_walls || edits.shared_walls === "off"
          ? <Choice field="shared_walls" value={edits.shared_walls === "off" ? "off" : "on"} options={[["on", `${data.shared_walls} shared (no heat loss)`], ["off", "Treat all walls as outside walls"]]} />
          : "0"}
      </Row>
      <Row label="Window share" src={photoDirs.length
          ? <span className="text-[11px] text-white/40">
              {t("measured (Street View / 3D city model / photos)")}:{photoDirs.map(([d, v]) => `${t(d)} ${Math.round(v * 100)} %`).join(", ")}
              {photoDirs.length < 4 && <>; {t("other walls")}: {t(data.window_share_source ?? "typical for the use")}</>}
            </span>
          : <Src text={data.window_share_source} />}>
        {data.window_share != null ? `${Math.round(data.window_share * 100)} %` : "—"} <span className="text-white/40">({data.window_area_m2} m²)</span>
      </Row>

      <Head>Envelope U-values (W/m²K)</Head>
      {([["wall", "u_wall", "Walls"], ["roof", "u_roof", "Roof"], ["win", "u_window", "Windows"], ["floor", "u_floor", "Floor"]] as const).map(([p, f, l]) => (
        <Row key={p} label={l} src={<Src field={f} text={u[p].source} />}><Num field={f} value={u[p].value} w={64} /></Row>
      ))}

      <Head>Ventilation and air</Head>
      <Row label="Ventilation system" src={<Src field="ventilation" text={v.source} />}>
        <Choice field="ventilation" value={v.type} options={Object.entries(VENT_LABEL)} />
      </Row>
      <Row label="Air change (per hour)" src={<Src text="infiltration + ventilation × (1 − heat recovery)" />}>
        {v.effective_ach} <span className="text-white/40">= {v.infiltration_ach} + {v.ventilation_ach} × (1 − {v.heat_recovery})</span>
      </Row>

      <Head>Hot water and model settings</Head>
      <Row label="Hot water (kWh/m²)" src={<Src field="dhw_kwh_m2" text={data.hot_water_source} />}><Num field="dhw_kwh_m2" value={data.hot_water_kwh_m2} w={64} /></Row>
      <Row label="Indoor temperature" src={<Src text="model setting" />}>{data.setpoint_c} °C</Row>
      <Row label="Thermal mass" src={<Src text="ISO 13790 class for the building type" />}>{((data.thermal_mass_j_m2k ?? 0) / 1000).toFixed(0)} kJ/m²K</Row>
      <Row label="Weather" src={<Src text="model setting" />}>{(data.weather_file ?? "").replace(/_/g, " ").replace(".epw", "")}</Row>
      {!editable && <p className="mt-2 text-[11.5px] text-white/45">{t("To change these, select the buildings in Step 2 (address, area or district) — edits are stored with the Step 2 table.")}</p>}
    </div>
  );
}
