/* Compare scenarios (2026-12-10): the plan and the scenarios side by side - totals over the flagged
   buildings, then only the buildings a scenario changes, part by part (like a pull request's
   "files changed"). Every package is worked out the same way here (the optimiser's quick estimate,
   anchored on each building's energy model), so the columns are comparable; the Measures table shows
   the full energy model for the scenario that is open. */
import { useMemo, useState } from "react";
import { useLang, locale } from "../i18n";
import { MEASURE_BY_CODE, MEASURE_COMPONENTS, type MeasureComponent } from "../catalogue";
import { HEATING_SYSTEMS, baselineEval, climateCheck, evaluate, type BuildingModel, type Package, type PackageEval, type Prices } from "../analysis";

export interface CompareColumn { id: string; name: string; pkgOf: (rowId: string) => Package }
export interface CompareRow { id: string; addr: string; bm: BuildingModel | undefined }
type Part = MeasureComponent | "Heating";

const nf = (v: number, d = 0) => new Intl.NumberFormat(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
const sek = (v: number) => (Math.abs(v) >= 1e6 ? `${nf(v / 1e6, 1)} MSEK` : Math.abs(v) >= 1e4 ? `${nf(v / 1e3)} kSEK` : `${nf(v)} SEK`);
const signed = (v: number, f: (x: number) => string) => (v > 0 ? "+" : "") + f(v);

export default function ScenarioCompare({ columns, rows, prices, studyYears, goal }: {
  columns: CompareColumn[]; rows: CompareRow[]; prices: Prices; studyYears: number; goal: number;
}) {
  const [, t] = useLang();
  const [shown, setShown] = useState<Set<string>>(() => new Set(columns.slice(0, 4).map((c) => c.id)));
  const cols = columns.filter((c) => shown.has(c.id));
  const [diffOf, setDiffOf] = useState<string>(() => columns[1]?.id ?? "");

  /* every column's packages evaluated on every building */
  const evals = useMemo(() => {
    const out: Record<string, Record<string, { pkg: Package; e: PackageEval; meets: boolean; pet: number }>> = {};
    for (const c of columns) {
      out[c.id] = {};
      for (const r of rows) {
        if (!r.bm) continue;
        const pkg = c.pkgOf(r.id);
        const e = evaluate(r.bm, pkg, prices);
        const cc = climateCheck(r.bm, e);
        out[c.id]![r.id] = { pkg, e, meets: cc.meets, pet: cc.pet };
      }
    }
    return out;
  }, [columns, rows, prices]);
  const base = useMemo(() => Object.fromEntries(rows.filter((r) => r.bm).map((r) => [r.id, baselineEval(r.bm!, prices)])), [rows, prices]);

  const totals = (cid: string) => {
    const ev = Object.entries(evals[cid] ?? {});
    let invest = 0, lcc = 0, lccBase = 0, bill = 0, billBase = 0, op = 0, opBase = 0, emb = 0, life = 0, lifeBase = 0, meets = 0;
    for (const [rid, x] of ev) {
      const b = base[rid]!;
      invest += x.e.invest; lcc += x.e.lcc; lccBase += b.lcc; bill += x.e.opCostYr; billBase += b.opCostYr;
      op += x.e.opCarbonYr; opBase += b.opCarbonYr; emb += x.e.embodiedKg; life += x.e.lifeCarbonKg; lifeBase += b.lifeCarbonKg;
      if (x.meets) meets++;
    }
    return { invest, lccSave: lccBase - lcc, bill, billBase, op, opBase, emb, lifeSave: lifeBase - life, meets, n: ev.length };
  };
  const T = Object.fromEntries(cols.map((c) => [c.id, totals(c.id)]));
  type Key = "invest" | "lccSave" | "bill" | "op" | "emb" | "lifeSave" | "meets";
  const best = (k: Key, low: boolean) => {
    const vs = cols.map((c) => T[c.id]![k] as number);
    return low ? Math.min(...vs) : Math.max(...vs);
  };
  const ROWS: { k: Key; label: string; tip: string; low: boolean; fmt: (c: string) => string }[] = [
    { k: "invest", label: "Investment", tip: "Price of the measures and heating plant today", low: true, fmt: (c) => sek(T[c]!.invest) },
    { k: "lccSave", label: "Money saved vs doing nothing ({n} yr)", tip: "Life-cycle cost of doing nothing minus that of the scenario (present value): energy bills, investment, replacements and upkeep", low: false, fmt: (c) => sek(T[c]!.lccSave) },
    { k: "bill", label: "Energy bills per year", tip: "After the renovation; today in brackets", low: true, fmt: (c) => `${sek(T[c]!.bill)} (${sek(T[c]!.billBase)})` },
    { k: "op", label: "CO₂ from energy use (t per year)", tip: "After the renovation; today in brackets", low: true, fmt: (c) => `${nf(T[c]!.op / 1000, 1)} (${nf(T[c]!.opBase / 1000, 1)})` },
    { k: "emb", label: "Embodied CO₂ of the materials (t)", tip: "The new materials and heating plant, incl. replacements within the study period", low: true, fmt: (c) => nf(T[c]!.emb / 1000, 1) },
    { k: "lifeSave", label: "CO₂ saved vs doing nothing ({n} yr, t)", tip: "Operational CO₂ avoided minus the embodied CO₂ of the new materials", low: false, fmt: (c) => nf(T[c]!.lifeSave / 1000) },
    { k: "meets", label: "Buildings meeting the climate goal", tip: "Primary energy cut by at least 30 % from today", low: false, fmt: (c) => `${T[c]!.meets} / ${T[c]!.n}` },
  ];

  /* what a scenario changes compared with the plan */
  const plan = columns[0]!;
  const target = columns.find((c) => c.id === diffOf);
  const label = (p: Part, code: string) => {
    if (p === "Heating") { const s = HEATING_SYSTEMS.find((x) => x.id === code); return s ? t(s.shortName) : code; }
    return code ? MEASURE_BY_CODE.get(code)?.label ?? code : t("no measure");
  };
  const diffs = !target || target.id === plan.id ? [] : rows.flatMap((r) => {
    const a = evals[plan.id]?.[r.id], b = evals[target.id]?.[r.id];
    if (!a || !b) return [];
    const parts = ([...MEASURE_COMPONENTS, "Heating"] as Part[]).filter((p) => {
      const x = p === "Heating" ? a.pkg.heating : a.pkg.envelope[p] ?? "";
      const y = p === "Heating" ? b.pkg.heating : b.pkg.envelope[p] ?? "";
      return x !== y;
    });
    return parts.length ? [{ r, a, b, parts }] : [];
  });

  return (
    <div className="col grow" style={{ minHeight: 0, gap: 6, overflow: "auto" }}>
      <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
        <span>{t("Show:")}</span>
        {columns.map((c) => (
          <label key={c.id} className="row" style={{ gap: 3 }}>
            <input type="checkbox" checked={shown.has(c.id)} disabled={c.id === plan.id}
              onChange={(e) => setShown((s) => { const n = new Set(s); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n; })} />
            {c.id === plan.id ? t(c.name) : c.name}
          </label>
        ))}
      </div>
      <div className="sunken-panel" style={{ padding: 0, flex: "none" }}>
        <table className="list sheet">
          <thead><tr><th>{t("All {n} buildings on the list", { n: rows.length })}</th>{cols.map((c) => <th key={c.id} className="num">{c.id === plan.id ? t(c.name) : c.name}</th>)}</tr></thead>
          <tbody>
            {ROWS.map((x) => {
              const b = best(x.k, x.low);
              return (
                <tr key={x.k}>
                  <td title={t(x.tip)}>{t(x.label, { n: studyYears })}</td>
                  {cols.map((c) => (
                    <td key={c.id} className="num" style={{ fontWeight: cols.length > 1 && (T[c.id]![x.k] as number) === b ? "bold" : undefined }}>{x.fmt(c.id)}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="small muted">{t("Bold = the best in the row. Every column is worked out the same way (the optimiser's estimate, anchored on each building's energy model), so the columns compare fairly; the Measures table shows the full energy model for the scenario that is open.")}</div>

      {columns.length > 1 && (
        <fieldset className="group" style={{ marginTop: 4 }}>
          <legend>{t("What changes compared with the plan")}</legend>
          <div className="row" style={{ gap: 6, marginBottom: 4 }}>
            <span>{t("Scenario:")}</span>
            <select className="field" value={diffOf} onChange={(e) => setDiffOf(e.target.value)}>
              {columns.slice(1).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <span className="small muted">{diffs.length ? t("{n} buildings changed", { n: diffs.length }) : t("Nothing changed yet - every building follows the plan.")}</span>
          </div>
          {diffs.length > 0 && (
            <div className="sunken-panel" style={{ padding: 0 }}>
              <table className="list sheet">
                <thead><tr>
                  <th>{t("Building")}</th><th>{t("Part")}</th><th>{t("Plan")}</th><th>{target?.name}</th>
                  <th className="num">{t("Investment")}</th><th className="num">{t("Life-cycle cost")}</th>
                  <th className="num">{t("Embodied CO₂ (t)")}</th><th className="num">{t("Climate goal")}</th>
                </tr></thead>
                <tbody>
                  {diffs.map(({ r, a, b, parts }) => parts.map((p, i) => (
                    <tr key={`${r.id}-${p}`}>
                      {i === 0 && <td rowSpan={parts.length}>{r.addr}</td>}
                      <td>{t(p === "Floor" ? "Ground floor" : p)}</td>
                      <td style={{ color: "#a00000", whiteSpace: "normal" }}>− {label(p, p === "Heating" ? a.pkg.heating : a.pkg.envelope[p as MeasureComponent] ?? "")}</td>
                      <td style={{ color: "var(--good)", whiteSpace: "normal" }}>+ {label(p, p === "Heating" ? b.pkg.heating : b.pkg.envelope[p as MeasureComponent] ?? "")}</td>
                      {i === 0 && <>
                        <td rowSpan={parts.length} className="num">{signed(b.e.invest - a.e.invest, sek)}</td>
                        <td rowSpan={parts.length} className="num">{signed(b.e.lcc - a.e.lcc, sek)}</td>
                        <td rowSpan={parts.length} className="num">{signed((b.e.embodiedKg - a.e.embodiedKg) / 1000, (x) => nf(x, 1))}</td>
                        <td rowSpan={parts.length} className="num" style={{ fontWeight: "bold" }}>
                          <span style={{ color: a.meets ? "var(--good)" : "#a00000" }}>{nf(a.pet)}</span> → <span style={{ color: b.meets ? "var(--good)" : "#a00000" }}>{nf(b.pet)}</span>
                        </td>
                      </>}
                    </tr>
                  )))}
                </tbody>
              </table>
            </div>
          )}
          <div className="small muted" style={{ marginTop: 4 }}>{t("Differences are the scenario minus the plan; − is the plan's choice, + the scenario's. Climate goal: primary energy, goal {g} kWh/m².", { g: goal })}</div>
        </fieldset>
      )}
    </div>
  );
}
