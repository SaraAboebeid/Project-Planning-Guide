/* "Building Table": every building currently on the Poseidon list (Boplats
   matches + the user's additions, minus removals) with the open data we hold
   for it — the same columns as Step 2's building table in the main planner —
   plus EPSM RC space-heating results. Cells that feed the RC model can be
   edited; an edit is saved and that building is re-simulated straight away.
   Downloadable as an Excel file. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLang, buildingUse, locale } from "../i18n";
import { useWM, type Win } from "../desktop/wm";
import { PixelIcon } from "../icons/PixelIcon";
import { EpcChip } from "../ui";
import { openApp, openFacade, openHistory } from "./launch";
import { useSync } from "../stock";
import { download, xlsxBlob, type Cell } from "../xlsx";
import { type ModelField, type RowEdits, type UPart, type USource } from "../rc";
import { useStock, entrances, manualRow, overridable, MODEL_COL, type Row } from "../useStock";
import { rerunAll } from "../stockStore";
import { addCol, addRow, discardSession, isPending, pendingCount, removeCol, removeRow, saveSessionToDb, setCell, setModel, type CustomCol } from "../tableEdits";

/** Building-use codes the model knows (assets/buildings.json use_cat). */
const USE_CODES = ["bostad_flerfamilj", "bostad_enfamilj", "verksamhet", "samhalle", "industri", "ovrigt"];

type Col = {
  key: string; label: string; num?: boolean; w: number;
  get: (r: Row) => Cell;
  show?: (r: Row) => ReactNode;
  title?: string;
  edit?: { field: ModelField; kind: "num" | "use"; step?: number };
  cellTitle?: (r: Row) => string | undefined;   // hover text for a cell
  open?: (r: Row) => void;                       // click opens a window for this building
  hidden?: boolean;   // in the Excel file only
  custom?: boolean;   // a column added in the table
};

function useColumns(custom: CustomCol[]): Col[] {
  const [, t] = useLang();
  const wm = useWM();
  const n = (v: unknown, d = 0) => (v == null || v === "" || Number.isNaN(Number(v)) ? null : Number(Number(v).toFixed(d)));
  const f = (v: Cell, d = 0) => v == null || v === "" ? "–"
    : typeof v === "number" ? new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v) : v;
  /* U-values: show what the model USED (open data, your value, or the fallback
     it chose), coloured by source, so no cell hides an assumption. */
  const SRC: Record<USource, string> = {
    you: t("your value"), recorded: t("recorded renovation"), epc: t("energy certificate"),
    epsm: t("EPSM archetype (building from 2006 or later)"), tabula: t("TABULA, typical for the construction period"),
    default: t("national default: no data for this building"),
  };
  const SRC_SHORT: Record<USource, string> = {
    you: t("You"), recorded: t("Recorded"), epc: t("Certificate"), epsm: t("EPSM archetype"), tabula: "TABULA", default: t("Default"),
  };
  const PART: Record<UPart, string> = { wall: t("wall"), roof: t("roof"), win: t("window"), floor: t("floor") };
  const uVal = (r: Row, field: ModelField, part: UPart): number | null =>
    r.edits[field] != null ? Number(r.edits[field]) : r.rc?.u_used?.[part] ?? (r.base[field] as number | null);
  const uSrc = (r: Row, field: ModelField, part: UPart): USource | null =>
    r.edits[field] != null ? "you" : r.rc?.u_source?.[part] ?? (r.base[field] != null ? "tabula" : null);
  const FIELD_OF: Record<UPart, ModelField> = { wall: "u_wall", roof: "u_roof", win: "u_window", floor: "u_floor" };
  const uSummary = (r: Row): string | null => {
    const by = new Map<USource, UPart[]>();
    for (const p of ["wall", "roof", "win", "floor"] as UPart[]) {
      const s = uSrc(r, FIELD_OF[p], p);
      if (s) { const l = by.get(s); if (l) l.push(p); else by.set(s, [p]); }
    }
    if (!by.size) return null;
    if (by.size === 1) return SRC_SHORT[[...by.keys()][0]];
    return [...by].map(([s, ps]) => `${SRC_SHORT[s]} (${ps.map((p) => PART[p]).join(", ")})`).join("; ");
  };
  function uCol(key: string, label: string, field: ModelField, part: UPart): Col {
    return {
      key, label, num: true, w: 12, edit: { field, kind: "num", step: 0.01 },
      get: (r) => n(uVal(r, field, part), 2),
      show: (r) => {
        const v = uVal(r, field, part), s = uSrc(r, field, part);
        if (v == null) return "–";
        return <span className={s ? `u-${s}` : undefined}>{f(n(v, 2), 2)}{s === "default" ? <sup>d</sup> : s === "epsm" ? <sup>a</sup> : null}</span>;
      },
      cellTitle: (r) => {
        const s = uSrc(r, field, part), v = uVal(r, field, part);
        return v == null ? undefined : `${label}: ${n(v, 2)} — ${s ? SRC[s] : ""}${r.rc ? "" : ` (${t("until EPSM RC has run")})`}`;
      },
    };
  }
  /* Floors/height: the model corrects one when the two disagree in the data. */
  const usedNote = (r: Row, field: "floors" | "height_m"): string | undefined => {
    const used = field === "floors" ? r.rc?.floors_used : r.rc?.height_used;
    const shown = r.v[field];
    if (used == null || shown == null || r.edits[field] != null) return undefined;
    if (Math.abs(Number(used) - Number(shown)) < 0.05) return undefined;
    const fromAtemp = (r.rc?.geometry ?? "").startsWith("floors_from_atemp") || r.rc?.geometry === "height_from_floors";
    return `${t("EPSM RC used")} ${Number(used.toFixed(1))} — ${fromAtemp
      ? t("the open data's floors and height don't fit the certificate's heated area (Atemp), so the model took the floor count from Atemp ÷ footprint and about 3 m per storey. Type a value to override.")
      : t("floors and height disagreed in the open data, so the model corrected one. Type a value to override.")}`;
  };

  const rcCell = (r: Row, val: number | null | undefined, d = 0) =>
    r.source === "manual" ? "–" : r.rc == null ? <span className="muted">…</span>
      : r.rc.error ? <span style={{ color: "var(--bad)", fontWeight: "bold" }} title={r.rc.error}>!</span>
      : r.rc.geometry === "outline_mismatch"
        ? <b className="u-default" title={t("Unreliable: this outline is far too small or large for the certificate's heated area (Atemp), so the outline is probably not this building. Check it on the Poseidon Map or type the footprint.")}>{f(val ?? null, d)}?</b>
        : <b>{f(val ?? null, d)}</b>;
  const renovText = (r: Row) => (r.history?.renovations ?? [])
    .slice().sort((a, b) => b.year - a.year)
    .map((x) => `${t(x.component)} ${x.year}${x.uValue != null ? ` (U ${x.uValue})` : ""}`).join("; ");
  const facadeText = (r: Row) => {
    const s = r.facade;
    if (!s || !s.imageCount) return null;
    if (!s.defectCount) return `${t("no defects")} (${s.imageCount} ${t("photos")})`;
    return Object.entries(s.byClass).map(([k, c]) => `${c} ${t(k)}`).join(", ") + ` (${s.imageCount} ${t("photos")})`;
  };
  return [
    { key: "addr", label: t("Address"), w: 26, get: (r) => r.b.addr },
    { key: "renov", label: t("Past renovations"), w: 30, get: (r) => renovText(r) || null,
      show: (r) => <span className="link-cell">{renovText(r) || t("+ add")}</span>,
      title: t("Renovations done since construction — click to record one. A U-value recorded here is used by EPSM RC."),
      open: (r) => openHistory(wm, r.id, r.b.addr ?? r.id) },
    { key: "facade", label: t("Façade inspection"), w: 30, get: (r) => facadeText(r),
      show: (r) => <span className="link-cell" style={{ color: r.facade?.defectCount ? "var(--bad)" : undefined }}>{facadeText(r) ?? t("+ inspect")}</span>,
      title: t("AI defect detection on façade photos (Street View or your own) — click to inspect"),
      open: (r) => openFacade(wm, r.id, r.b.addr ?? r.id) },
    { key: "area", label: t("Area"), w: 16, get: (r) => r.b.area ?? null },
    { key: "entr", label: t("All entrances"), w: 40, get: (r) => entrances(r.b).join(", "),
      show: (r) => { const e = entrances(r.b); return e.length > 1 ? `${e.length} ${t("entrances")}` : "–"; } },
    { key: "prop", label: t("Property designation"), w: 22, get: (r) => r.epc.property ?? null,
      title: t("Fastighetsbeteckning, from the energy certificate register") },
    { key: "use", label: t("Use"), w: 18, get: (r) => buildingUse(String(r.v.building_use ?? "")),
      edit: { field: "building_use", kind: "use" } },
    { key: "year", label: t("Year"), num: true, w: 8, get: (r) => r.b.year ?? null },
    { key: "height", label: t("Height (m)"), num: true, w: 10, get: (r) => n(r.v.height_m, 1),
      show: (r) => <>{f(n(r.v.height_m, 1), 1)}{usedNote(r, "height_m") && <sup className="u-default">*</sup>}</>,
      cellTitle: (r) => usedNote(r, "height_m"), edit: { field: "height_m", kind: "num", step: 0.1 } },
    { key: "floors", label: t("Floors"), num: true, w: 8, get: (r) => n(r.v.floors),
      show: (r) => <>{f(n(r.v.floors))}{usedNote(r, "floors") && <sup className="u-default">*</sup>}</>,
      cellTitle: (r) => usedNote(r, "floors"), edit: { field: "floors", kind: "num", step: 1 } },
    { key: "floors_used", label: t("Floors used by RC"), num: true, w: 10, get: (r) => n(r.rc?.floors_used), hidden: true },
    { key: "height_used", label: t("Height used by RC (m)"), num: true, w: 12, get: (r) => n(r.rc?.height_used, 1), hidden: true },
    { key: "atemp", label: t("Atemp (m²)"), num: true, w: 11, get: (r) => n(r.b.atemp), show: (r) => f(n(r.b.atemp)) },
    { key: "bodies", label: t("Building bodies"), num: true, w: 10, get: (r) => r.ids.length,
      title: t("Separate building bodies covered by the same energy certificate") },
    { key: "fp", label: t("Footprint (m²)"), num: true, w: 12, get: (r) => n(r.v.footprint_m2),
      show: (r) => f(n(r.v.footprint_m2)), edit: { field: "footprint_m2", kind: "num", step: 1 } },
    { key: "energy", label: t("Certificate energy (kWh/m²·yr)"), num: true, w: 16, get: (r) => n(r.b.energy), show: (r) => f(n(r.b.energy)),
      title: t("Energy performance from the energy certificate: heating, hot water and the building's own electricity") },
    { key: "eclass", label: t("Energy class"), w: 10, get: (r) => r.b.eclass ?? null, show: (r) => <EpcChip cls={r.b.eclass} /> },
    { key: "rc_m2", label: t("RC heating (kWh/m²·yr)"), num: true, w: 15,
      get: (r) => n(r.rc?.heating_kwh_m2_yr, 1), show: (r) => rcCell(r, n(r.rc?.heating_kwh_m2_yr, 1), 1),
      title: t("Space heating from the EPSM RC model (hourly, typical weather year). Excludes hot water, unlike the certificate figure.") },
    { key: "rc_mwh", label: t("RC heating (MWh/yr)"), num: true, w: 13,
      get: (r) => n(r.rc?.heating_kwh != null ? r.rc.heating_kwh / 1000 : null, 1),
      show: (r) => rcCell(r, n(r.rc?.heating_kwh != null ? r.rc.heating_kwh / 1000 : null, 1), 1) },
    { key: "rc_peak", label: t("RC peak heat (kW)"), num: true, w: 12,
      get: (r) => n(r.rc?.peak_heating_kw, 1), show: (r) => rcCell(r, n(r.rc?.peak_heating_kw, 1), 1) },
    { key: "rc_dhw", label: t("RC hot water (MWh/yr)"), num: true, w: 13,
      get: (r) => n(r.rc?.dhw_kwh != null ? r.rc.dhw_kwh / 1000 : null, 1),
      show: (r) => rcCell(r, n(r.rc?.dhw_kwh != null ? r.rc.dhw_kwh / 1000 : null, 1), 1) },
    { key: "issued", label: t("EPC issued"), w: 12, get: (r) => r.epc.issued ?? null },
    { key: "expires", label: t("EPC expires"), w: 12, get: (r) => r.epc.expires ?? null,
      show: (r) => {
        const e = r.epc.expires; if (!e) return "–";
        const today = new Date().toISOString().slice(0, 10);
        const soon = new Date(Date.now() + 365 * 864e5).toISOString().slice(0, 10);
        return <span style={{ color: e < today ? "var(--bad)" : e < soon ? "var(--warn)" : undefined, fontWeight: e < soon ? "bold" : undefined }}>{e}</span>;
      } },
    { key: "heat", label: t("Heating system"), w: 18, get: (r) => r.epc.system ?? null },
    { key: "period", label: t("Construction period"), w: 14, get: (r) => r.b.period ?? null },
    uCol("uwall", t("U-wall (W/m²K)"), "u_wall", "wall"),
    uCol("uroof", t("U-roof (W/m²K)"), "u_roof", "roof"),
    uCol("uwin", t("U-window (W/m²K)"), "u_window", "win"),
    uCol("ufloor", t("U-floor (W/m²K)"), "u_floor", "floor"),
    { key: "usrc", label: t("U-values from"), w: 30, get: (r) => uSummary(r),
      title: t("Where each U-value used by the EPSM RC model came from") },
    { key: "bpn", label: t("Boplats listings"), num: true, w: 10, get: (r) => r.b.bp_listings ?? null },
    { key: "rent", label: t("Avg rent (SEK/month)"), num: true, w: 13, get: (r) => r.b.bp_rent ?? null, show: (r) => f(r.b.bp_rent ?? null) },
    { key: "rentm2", label: t("Avg rent (SEK/m²·month)"), num: true, w: 14, get: (r) => r.b.bp_rent_m2 ?? null, show: (r) => f(r.b.bp_rent_m2 ?? null, 1) },
    { key: "src", label: t("Why on the list"), w: 22,
      get: (r) => r.source === "boplats" ? t("Poseidon property register") : r.source === "manual" ? t("Typed in the table (not on the map)") : t("Added by you") },
    { key: "register", label: t("Property (register)"), w: 16, get: (r) => r.b.register ?? null,
      title: t("Poseidon property register, 2025") },
    { key: "edited", label: t("Your changes"), w: 24,
      get: (r) => { const all = { ...r.edits, ...r.cells }; return Object.keys(all).length ? Object.entries(all).map(([k, v]) => `${k}=${v}`).join("; ") : null; },
      show: (r) => { const n = Object.keys(r.edits).length + Object.keys(r.cells).length; return n ? <span className="edited-mark">{n} {t("changed")}</span> : ""; } },
    ...custom.map((c): Col => ({ key: c.key, label: c.label, num: c.num, w: 16, custom: true, get: (r) => r.cells[c.key] ?? null,
      title: t("Column added in this table") })),
    { key: "lat", label: t("Latitude"), num: true, w: 10, get: (r) => r.ids.length ? Number(r.id.split(",")[0]) : null, hidden: true },
    { key: "lon", label: t("Longitude"), num: true, w: 10, get: (r) => r.ids.length ? Number(r.id.split(",")[1]) : null, hidden: true },
  ];
}

/** Inline editor for one cell. Empty = back to the open-data value. */
/** start = the key typed to begin editing (Excel: typing replaces the cell). */
function EditCell({ col, row, start, onCommit, onCancel }: {
  col: Col; row: Row; start?: string; onCommit: (v: string) => void; onCancel: () => void;
}) {
  const [, t] = useLang();
  if (!col.edit) {
    const cur0 = row.cells[col.key] ?? col.get(row);
    return <FreeCell num={!!col.num} cur={start ?? (cur0 == null ? "" : String(cur0))} typed={start != null} onCommit={onCommit} onCancel={onCancel} />;
  }
  return <ModelCell col={col} row={row} start={start} onCommit={onCommit} onCancel={onCancel} t={t} />;
}

/** Any other cell: free text, or a number for number columns. */
function FreeCell({ num, cur, typed, onCommit, onCancel }: { num: boolean; cur: string; typed?: boolean; onCommit: (v: string) => void; onCancel: () => void }) {
  const [val, setVal] = useState(cur);
  const done = useRef(false);
  const commit = () => { if (!done.current) { done.current = true; onCommit(val); } };
  return (
    <input className="field cell-input" type={num ? "number" : "text"} step="any" autoFocus value={val}
      onChange={(e) => setVal(e.target.value)} onBlur={commit} onFocus={(e) => { if (!typed) e.target.select(); }}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); commit(); } if (e.key === "Escape") { done.current = true; onCancel(); } }} />
  );
}

function ModelCell({ col, row, start, onCommit, onCancel, t }: {
  col: Col; row: Row; start?: string; onCommit: (v: string) => void; onCancel: () => void; t: (k: string) => string;
}) {
  const cur = row.v[col.edit!.field];
  const [val, setVal] = useState(start != null && col.edit!.kind !== "use" ? start : cur == null ? "" : String(cur));
  const done = useRef(false);
  const commit = () => { if (!done.current) { done.current = true; onCommit(val); } };
  if (col.edit!.kind === "use") {
    return (
      <select className="field cell-input" autoFocus value={val}
        onChange={(e) => { done.current = true; onCommit(e.target.value); }}
        onBlur={() => !done.current && onCancel()}
        onKeyDown={(e) => e.key === "Escape" && (done.current = true, onCancel())}>
        {USE_CODES.map((c) => <option key={c} value={c}>{buildingUse(c)}</option>)}
        <option value="">{t("(open data value)")}</option>
      </select>
    );
  }
  return (
    <input className="field cell-input" type="number" step={col.edit!.step} autoFocus value={val}
      onChange={(e) => setVal(e.target.value)} onBlur={commit}
      onFocus={(e) => { if (start == null) e.target.select(); }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); commit(); }
        if (e.key === "Escape") { done.current = true; onCancel(); }
      }} />
  );
}

/** Inside the Renovation Wizard (step 1): only the wizard's buildings, with its tick boxes. */
export interface TableEmbed {
  only: (r: Row) => boolean;
  isOn: (id: string) => boolean;
  setOn: (ids: string[], on: boolean) => void;
  /** Row clicked (the wizard shows it on its map). */
  onRowClick?: (r: Row) => void;
}

export default function StockTable({ win, embed }: { win?: Win; embed?: TableEmbed }) {
  const wm = useWM();
  const [, t] = useLang();
  const { sync } = useSync();
  const { data, err, rows: stockRows, allBodies, st, te, eff } = useStock();
  const cols = useColumns(eff.cols);
  // rows typed into the table by hand come after the stock rows
  // rows typed by hand have no outline, so they never take part in the wizard
  const rows = useMemo(() => embed ? stockRows.filter(embed.only)
    : [...stockRows, ...eff.rows.map((m) => manualRow(m.id, eff.cells[m.id] ?? {}))], [stockRows, eff, embed]);
  const pending = pendingCount(te);
  const [newCol, setNewCol] = useState<{ label: string; num: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const editableCol = (c: Col, r: Row) => !c.open && (!!c.edit || overridable(c.key) || (r.source === "manual" && c.key in MODEL_COL));
  const { prog, loadingSaved, epcState } = st;
  const [filter, setFilter] = useState(String(win?.props?.filter ?? ""));
  // Opened again from elsewhere (e.g. the 3D map's building card) with a new filter.
  const asked = win?.props?.filter;
  useEffect(() => { if (typeof asked === "string") setFilter(asked); }, [asked]);
  const [sort, setSort] = useState<{ key: string; asc: boolean }>({ key: "addr", asc: true });
  const [sel, setSel] = useState<string | null>(null);
  // Excel-like: one click selects a cell, double-click / Enter / F2 / typing edits it.
  const [editing, setEditing] = useState<{ row: string; col: string; start?: string } | null>(null);
  const [cur, setCur] = useState<{ row: string; col: string } | null>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const refocus = () => setTimeout(() => sheetRef.current?.focus({ preventScroll: true }), 0);

  async function commitEdit(row: Row, col: Col, raw: string) {
    setEditing(null);
    refocus();
    // typed rows, and every cell that is not an RC input: kept as the cell's value
    if (!col.edit || row.source === "manual") {
      const v = raw.trim() === "" ? null : col.num ? Number(raw) : raw.trim();
      if (v !== null && col.num && !Number.isFinite(v as number)) {
        await wm.msg({ title: "Error", icon: "error", text: t("Enter a number, or leave the cell empty to use the open-data value.") });
        return;
      }
      setCell(row.id, col.key, v);
      return;
    }
    const field = col.edit!.field;
    const next: RowEdits = { ...row.edits };
    const baseV = row.base[field];
    if (raw === "" || raw == null) delete next[field];
    else if (col.edit!.kind === "use") {
      if (raw === baseV) delete next[field]; else next[field] = raw;
    } else {
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) {
        await wm.msg({ title: "Error", icon: "error", text: t("Enter a number greater than zero, or leave the cell empty to use the open-data value.") });
        return;
      }
      const v = field === "floors" ? Math.round(num) : num;
      if (baseV != null && Math.abs(Number(baseV) - v) < 1e-9) delete next[field]; else next[field] = v;
    }
    if (JSON.stringify(next) === JSON.stringify(row.edits)) return;
    setModel(row.id, next);   // this session; EPSM RC re-runs this row straight away
  }

  async function saveToDb() {
    const r = await wm.msg({ title: t("Save to database"), icon: "warning", buttons: ["Yes", "No"],
      text: t("Overwrite the database with the {n} changes from this session? Everyone using the Poseidon planner will see them.", { n: pending }) });
    if (r !== "Yes") return;
    setSaving(true);
    try { await saveSessionToDb(); }
    catch (e) {
      await wm.msg({ title: "Error", icon: "error",
        text: <>{t("Could not save the change.")}<br /><span className="small muted">{String((e as Error).message)}</span></> });
    } finally { setSaving(false); }
  }
  async function discard() {
    const r = await wm.msg({ title: t("Discard changes"), icon: "warning", buttons: ["Yes", "No"],
      text: t("Throw away the {n} changes made in this session? The table goes back to what is saved in the database.", { n: pending }) });
    if (r === "Yes") discardSession();
  }
  function newRow() {
    const id = addRow();
    setFilter(""); setSel(id);
    setEditing({ row: id, col: "addr" });
  }
  function confirmCol() {
    if (!newCol?.label.trim()) return;
    addCol(newCol.label.trim(), newCol.num);
    setNewCol(null);
  }
  async function dropCol(c: Col) {
    const r = await wm.msg({ title: t("Remove column"), icon: "warning", buttons: ["Yes", "No"], text: t("Remove the column \"{c}\" and its values?", { c: c.label }) });
    if (r === "Yes") removeCol(c.key);
  }
  async function dropRow(r0: Row) {
    const r = await wm.msg({ title: t("Remove row"), icon: "warning", buttons: ["Yes", "No"], text: t("Remove the row \"{c}\"?", { c: r0.b.addr ?? t("new row") }) });
    if (r === "Yes") removeRow(r0.id);
  }

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const col = cols.find((c) => c.key === sort.key) ?? cols[0];
    const out = q ? rows.filter((r) => cols.some((c) => String(c.get(r) ?? "").toLowerCase().includes(q))) : rows.slice();
    out.sort((a, b) => {
      const x = col.get(a), y = col.get(b);
      if (x == null || x === "") return 1;
      if (y == null || y === "") return -1;
      const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), locale(), { numeric: true });
      return sort.asc ? c : -c;
    });
    return out;
  }, [rows, filter, sort, cols]);

  function exportXlsx() {
    const date = new Date().toISOString().slice(0, 10);
    download(
      xlsxBlob(t("Poseidon buildings"), cols.map((c) => c.label), shown.map((r) => cols.map((c) => c.get(r))), cols.map((c) => c.w)),
      `poseidon_buildings_${date}.xlsx`,
    );
  }

  const totalAtemp = shown.reduce((s, r) => s + (r.b.atemp ?? 0), 0);
  const totalHeat = shown.reduce((s, r) => s + (r.rc?.heating_kwh ?? 0), 0);
  const visibleCols = cols.filter((c) => !c.hidden);
  const fmtN = (v: number) => new Intl.NumberFormat(locale()).format(Math.round(v));

  return (
    <>
      <div className="row" style={{ padding: "4px 4px 2px", flexWrap: "wrap" }}>
        <button className="btn default" disabled={!shown.length} onClick={exportXlsx}>
          <span className="row" style={{ gap: 6 }}><PixelIcon name="report" size={16} />{t("Download Excel…")}</span>
        </button>
        {!embed && <button className="btn" onClick={() => openApp(wm, "csvimport")}>{t("Import CSV…")}</button>}
        {!embed && <button className="btn" onClick={() => openApp(wm, "stockmap")}>{t("Open map")}</button>}
        <button className="btn" disabled={prog.running || !allBodies.length} onClick={() => rerunAll(allBodies)}>{t("Re-run RC")}</button>
        <span className="tb-sep" />
        {!embed && <button className="btn" disabled={!data} onClick={newRow}>{t("Add row")}</button>}
        {newCol ? (
          <span className="row" style={{ gap: 4 }}>
            <input className="field" autoFocus style={{ width: 150 }} placeholder={t("Column name")} value={newCol.label}
              onChange={(e) => setNewCol({ ...newCol, label: e.target.value })}
              onKeyDown={(e) => { if (e.key === "Enter") confirmCol(); if (e.key === "Escape") setNewCol(null); }} />
            <select className="field" value={newCol.num ? "num" : "text"} onChange={(e) => setNewCol({ ...newCol, num: e.target.value === "num" })}>
              <option value="text">{t("Text")}</option><option value="num">{t("Number")}</option>
            </select>
            <button className="btn" disabled={!newCol.label.trim()} onClick={confirmCol}>OK</button>
            <button className="btn" onClick={() => setNewCol(null)}>{t("Cancel")}</button>
          </span>
        ) : <button className="btn" disabled={!data} onClick={() => setNewCol({ label: "", num: false })}>{t("Add column…")}</button>}
        <span className="tb-sep" />
        <button className="btn default" disabled={!pending || saving} onClick={saveToDb}>{saving ? t("Saving…") : t("Save to database")}{pending ? ` (${pending})` : ""}</button>
        <button className="btn" disabled={!pending || saving} onClick={discard}>{t("Discard changes")}</button>
        <span className="grow" />
        <label htmlFor="flt">{t("Filter:")}</label>
        <input id="flt" className="field" style={{ width: 200 }} value={filter} onChange={(e) => setFilter(e.target.value)}
          placeholder={t("address, year, class…")} />
      </div>
      {prog.running && (
        <div className="row small" style={{ margin: "0 4px 4px", gap: 6 }}>
          <span>{t("EPSM RC:")} {prog.done} / {prog.total} {t("building bodies")}</span>
          <div className="progress grow" style={{ height: 14, padding: 2 }}>
            <div style={{ width: `${(prog.done / Math.max(1, prog.total)) * 100}%` }} />
          </div>
        </div>
      )}
      <div className="sunken-panel grow" style={{ margin: "0 2px", padding: 0, outline: "none" }} ref={sheetRef} tabIndex={0}
        onKeyDown={(e) => {
          if (editing || !cur) return;
          const ri = shown.findIndex((r) => r.id === cur.row), ci = visibleCols.findIndex((c) => c.key === cur.col);
          if (ri < 0 || ci < 0) return;
          const r = shown[ri], c = visibleCols[ci];
          const move = (dr: number, dc: number) => {
            e.preventDefault();
            const nr = shown[Math.max(0, Math.min(shown.length - 1, ri + dr))], nc = visibleCols[Math.max(0, Math.min(visibleCols.length - 1, ci + dc))];
            setCur({ row: nr.id, col: nc.key }); setSel(nr.id);
            document.querySelector(`[data-cell="${CSS.escape(nr.id + "|" + nc.key)}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
          };
          if (e.key === "ArrowDown") return move(1, 0);
          if (e.key === "ArrowUp") return move(-1, 0);
          if (e.key === "ArrowRight" || (e.key === "Tab" && !e.shiftKey)) return move(0, 1);
          if (e.key === "ArrowLeft" || (e.key === "Tab" && e.shiftKey)) return move(0, -1);
          if (!editableCol(c, r)) return;
          if (e.key === "Enter" || e.key === "F2") { e.preventDefault(); setEditing({ row: r.id, col: c.key }); }
          else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); void commitEdit(r, c, ""); }
          else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); setEditing({ row: r.id, col: c.key, start: e.key }); }
        }}>
        {!data ? (
          <div className="col" style={{ padding: 24, alignItems: "center" }}>{err ?? t("Loading…")}</div>
        ) : (
          <table className="list sheet">
            <thead>
              <tr>
                <th className="rownum" />
                {embed && (
                  <th title={t("Include in the ranking")}>
                    <input type="checkbox" checked={shown.length > 0 && shown.every((r) => embed.isOn(r.id))}
                      onChange={(e) => embed.setOn(shown.map((r) => r.id), e.target.checked)} />
                  </th>
                )}
                {visibleCols.map((c) => (
                  <th key={c.key} className={`${c.num ? "num" : ""}${c.key.startsWith("rc_") ? " rc-col" : ""}${c.edit ? " input-col" : ""}`}
                    title={c.title ?? (c.edit ? t("EPSM RC input — click a cell to change it") : undefined)}
                    onClick={() => setSort((s) => ({ key: c.key, asc: s.key === c.key ? !s.asc : true }))}>
                    {c.label}{sort.key === c.key ? (sort.asc ? " ▲" : " ▼") : ""}
                    {c.custom && <button className="col-x" title={t("Remove column")} onClick={(e) => { e.stopPropagation(); void dropCol(c); }}>×</button>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((r, i) => (
                <tr key={r.id} className={r.id === sel ? "sel" : ""} onClick={() => { setSel(r.id); embed?.onRowClick?.(r); }}
                  style={embed && !embed.isOn(r.id) ? { color: "#808080" } : undefined}>
                  <td className="rownum">{i + 1}{r.source === "manual" && <button className="col-x" title={t("Remove row")} onClick={(e) => { e.stopPropagation(); void dropRow(r); }}>×</button>}</td>
                  {embed && (
                    <td onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={embed.isOn(r.id)} onChange={(e) => embed.setOn([r.id], e.target.checked)} />
                    </td>
                  )}
                  {visibleCols.map((c) => {
                    const isEditing = editing?.row === r.id && editing.col === c.key;
                    const manual = r.source === "manual";
                    const changed = (c.edit && !manual && r.edits[c.edit.field] != null) || c.key in r.cells;
                    const pend = isPending(te, r.id, c.key, manual ? undefined : c.edit?.field);
                    const baseV = c.edit ? r.base[c.edit.field] : null;
                    const canEdit = editableCol(c, r);
                    const isCur = cur?.row === r.id && cur.col === c.key;
                    return (
                      <td key={c.key} data-cell={`${r.id}|${c.key}`}
                        className={[c.num ? "num" : "", canEdit ? "input" : "", pend ? "pending" : changed ? "edited" : "", c.key.startsWith("rc_") ? "rc-col" : "", isCur ? "cur" : ""].join(" ")}
                        title={pend ? t("Changed in this session - not saved to the database yet")
                          : changed && c.edit ? `${t("Your value. Open data:")} ${baseV == null ? "–" : c.key === "use" ? buildingUse(String(baseV)) : baseV}`
                          : changed ? t("Your value, saved in the database. Empty the cell to go back to the open data.")
                          : c.cellTitle?.(r) ? c.cellTitle(r)
                          : c.key === "entr" ? entrances(r.b).join(", ")
                          : c.key.startsWith("rc_") && r.rc?.model_address ? `${t("Modelled outline:")} ${r.rc.model_address}`
                          : !canEdit && !c.open ? t("Calculated - change the inputs instead") : undefined}
                        onClick={() => {
                          if (isEditing) return;
                          setCur({ row: r.id, col: c.key });
                          if (editing) setEditing(null);
                          if (c.open && !manual) c.open(r);
                          else sheetRef.current?.focus({ preventScroll: true });
                        }}
                        onDoubleClick={() => { if (canEdit && !isEditing) setEditing({ row: r.id, col: c.key }); }}>
                        {isEditing
                          ? <EditCell col={c} row={r} start={editing?.start} onCommit={(v) => commitEdit(r, c, v)} onCancel={() => { setEditing(null); refocus(); }} />
                          : manual && c.open ? "–"
                          : c.show ? c.show(r) : (c.get(r) ?? "–")}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="status-bar">
        <div className="fixed">{shown.length} {t("buildings")}</div>
        <div>{t("Total Atemp:")} {fmtN(totalAtemp)} m² · {t("RC heating:")} {fmtN(totalHeat / 1000)} MWh/{t("yr")}</div>
        <div className="fixed" style={{ minWidth: 200, color: prog.failed ? "var(--bad)" : undefined }}>
          {loadingSaved ? t("Loading saved RC results…")
            : prog.running ? t("Simulating…")
            : prog.failed ? t("Some RC runs failed (marked !)")
            : !stockRows.length || stockRows.some((r) => r.rc == null) ? t("Waiting for EPSM RC…")
            : t("EPSM RC up to date")}
        </div>
        <div className="fixed" style={{ minWidth: 200 }}>
          {epcState === "loading" || epcState === "idle" ? t("Looking up energy certificates…")
            : epcState === "ok" ? t("Energy certificates: Boverket register")
            : epcState === "unavailable" ? t("Certificate register not installed here")
            : t("Certificate lookup failed")}
        </div>
      </div>
    </>
  );
}
