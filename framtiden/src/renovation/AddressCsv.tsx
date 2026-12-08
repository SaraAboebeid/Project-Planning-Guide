/* Step 1 - a list of addresses from a file (2026-12-07), as the main planner's building-list
   CSV (utils/buildingCsv.ts reads it: English or Swedish column names, comma or semicolon,
   UTF-8 or the encoding Excel saves). Every entrance form is expanded first (addressList.ts),
   then matched against the planner's building data (/buildings/match-addresses, also property
   designations); rows with Lat and Lon skip the lookup. Each match becomes the building whose
   outline holds it - entrances of one building end up as one building. */
import { useRef, useState } from "react";
import { Upload, Download, Loader2 } from "lucide-react";
import { useT } from "@planner/i18n";
import { api } from "@planner/api/client";
import { seCityId } from "@planner/config/countryNav";
import { parseBuildingCsv, readTextFile } from "@planner/utils/buildingCsv";
import { FRAMTIDEN_CITY } from "../Shell";
import { EXAMPLE_CSV, expandEntrances } from "./addressList";
import { buildingAt, type Candidate } from "./candidates";

const MAX_ROWS = 500;

export default function AddressCsv({ onAdd }: { onAdd: (cs: Candidate[]) => number }) {
  const t = useT();
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [missing, setMissing] = useState<string[]>([]);
  const [help, setHelp] = useState(false);

  const download = () => {
    const url = URL.createObjectURL(new Blob([EXAMPLE_CSV], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = "framtiden_address_list_example.csv"; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const run = async (f: File) => {
    setBusy(true); setMsg(null); setMissing([]);
    try {
      const { rows } = parseBuildingCsv(await readTextFile(f));
      if (!rows.length) { setMsg(t("No addresses found in the file. Use a column called Address (or Lat and Lon), or one address per line.")); return; }
      const list = rows.slice(0, MAX_ROWS);
      const points: { lon: number; lat: number; from: string }[] = [];
      const notFound: string[] = [];
      for (const r of list) if (r.lat != null && r.lon != null) points.push({ lon: r.lon, lat: r.lat, from: r.address ?? `${r.lat}, ${r.lon}` });
      // every entrance on its own row, remembering which line of the file it came from
      const wanted = list.filter((r) => !(r.lat != null && r.lon != null) && r.address)
        .flatMap((r) => expandEntrances(r.address!).map((a) => ({ a, row: r.address!, line: r.line })));
      setMsg(t("Matching {n} entrances with the building data…", { n: wanted.length }));
      const found = new Set<string>();
      for (let i = 0; i < wanted.length; i += 200) {
        const part = wanted.slice(i, i + 200);
        const m = await api.matchAddresses(part.map((w) => w.a), seCityId(FRAMTIDEN_CITY));
        part.forEach((w, k) => {
          const hit = m.results[k];
          if (hit?.lat != null && hit.lon != null) {
            found.add(w.row);
            points.push({ lon: hit.lon, lat: hit.lat, from: w.a });
            for (const x of hit.more ?? []) points.push({ lon: x.lon, lat: x.lat, from: x.address });
          }
        });
      }
      for (const w of wanted) if (!found.has(w.row) && !notFound.includes(`${w.row} (${t("row")} ${w.line})`)) notFound.push(`${w.row} (${t("row")} ${w.line})`);
      // the building at each point (entrances of one building share it), a few at a time
      const uniq = [...new Map(points.map((p) => [`${p.lat.toFixed(5)},${p.lon.toFixed(5)}`, p])).values()];
      const byId = new Map<string, Candidate>();
      for (let i = 0; i < uniq.length; i += 6) {
        setMsg(t("Finding the buildings: {d} of {n}…", { d: Math.min(i + 6, uniq.length), n: uniq.length }));
        const got = await Promise.all(uniq.slice(i, i + 6).map((p) => buildingAt(p.lon, p.lat).catch(() => null)));
        got.forEach((c, k) => { if (c) byId.set(c.id, c); else notFound.push(`${uniq[i + k]!.from} (${t("no building outline here")})`); });
      }
      const added = onAdd([...byId.values()]);
      setMissing(notFound);
      setMsg(t("{b} buildings from {r} rows ({a} new in the project).", { b: byId.size, r: list.length, a: added })
        + (rows.length > MAX_ROWS ? ` ${t("Only the first {n} rows were read.", { n: MAX_ROWS })}` : ""));
    } catch (e) {
      setMsg(t("The file could not be read: {e}", { e: e instanceof Error ? e.message : String(e) }));
    } finally { setBusy(false); }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, maxWidth: 560 }}>
      <span style={{ fontSize: 12, color: "var(--muted)" }}>{t("A list of addresses (CSV)")}</span>
      <span style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <button className="ft-btn ft-btn-primary" style={{ padding: "6px 12px", fontSize: 13 }} disabled={busy} onClick={() => file.current?.click()}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} {t("Upload CSV")}</button>
        <button className="ft-btn" style={{ padding: "6px 12px", fontSize: 13 }} onClick={download}><Download size={14} /> {t("Example file (UTF-8)")}</button>
        <button onClick={() => setHelp(!help)} style={{ border: 0, background: "transparent", color: "var(--accent)", cursor: "pointer", fontSize: 12.5, textDecoration: "underline" }}>
          {help ? t("Hide format") : t("File format")}</button>
        <input ref={file} type="file" accept=".csv,.txt,text/csv,text/plain" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void run(f); }} />
      </span>
      {help && (
        <div style={{ fontSize: 12, color: "var(--ink-2)", lineHeight: 1.6, padding: "8px 10px", background: "var(--surface-2)", border: "1px solid var(--line)" }}>
          {t("One row per building or entrance, first row = column names (English or Swedish). Each row needs an Address (street address or property designation, e.g. JÄRNBROTT 155:1) or Lat + Lon; City is optional.")}
          <pre style={{ margin: "6px 0", fontSize: 11.5, whiteSpace: "pre-wrap", color: "var(--accent)" }}>{EXAMPLE_CSV.replace("﻿", "")}</pre>
          <ul style={{ margin: 0, paddingLeft: 16 }}>
            <li>{t("Entrances can be written in any of these ways: 9 A, 9A-C, 9A–9C, 9A, 9B, 9A; 9B, 9A/9B, 9A och 9B, 9-13 (odd or even numbers on that side of the street). Entrances of one building become one building.")}</li>
            <li>{t("Save from Excel as CSV UTF-8 - or as plain CSV: semicolons or commas both work, and å, ä and ö are read correctly either way. Up to {n} rows.", { n: MAX_ROWS })}</li>
          </ul>
        </div>
      )}
      {msg && <span style={{ fontSize: 12.5, color: "var(--ink-2)" }}>{msg}</span>}
      {missing.length > 0 && (
        <details style={{ fontSize: 12.5, color: "var(--warn)" }}>
          <summary>{t("{n} not found", { n: missing.length })}</summary>
          <div style={{ color: "var(--ink-2)" }}>{missing.join(" · ")}</div>
        </details>
      )}
    </div>
  );
}
