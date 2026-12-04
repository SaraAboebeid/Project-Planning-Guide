/* Step 2 - facade defect detection (2026-12-04), Poseidon's facade inspector (engine/facadeRun.ts)
   in the Framtiden look: per building, all four facades from Street View (stitched and
   straightened onto the wall) or uploaded photos, through the ML defect detector (crack,
   leakage, spalling, corrosion, bulge) and the vision model, which only adds what the ML
   missed. The per-building summary (counts per defect type) is saved in the project and is
   the facade criterion of the prioritisation. Photos stay in this session (Street View's terms). */
import { useRef, useState } from "react";
import { Camera, Upload, Loader2, Square, ChevronDown, ChevronRight, Trash2 } from "lucide-react";
import { useT } from "@planner/i18n";
import { Card, SectionTitle, Notice, th, td, tdNum } from "../newdev/shared";
import { ORIENTATIONS, addUpload, captureStreetView, clearFacade, inspectStreetView, useFacadeSession, type Orientation, type Shot } from "./engine/facadeRun";
import type { Row } from "./engine/row";

const DEFECT_LABEL: Record<string, string> = { crack: "Cracks", leakage: "Damp / leakage", abscission: "Spalling", corrosion: "Corrosion", bulge: "Bulging" };
const DEFECT_COLOR: Record<string, string> = { crack: "#b42318", leakage: "#2a78d6", abscission: "#a65d06", corrosion: "#7a5195", bulge: "#1e7a4f" };
const SIDE: Record<Orientation, string> = { north: "North", east: "East", south: "South", west: "West" };

function ShotView({ s }: { s: Shot }) {
  const t = useT();
  return (
    <figure style={{ margin: 0, width: 260 }}>
      <div style={{ position: "relative", width: 260, height: s.height && s.width ? (260 * s.height) / s.width : 160, background: "#eee" }}>
        <img src={s.url} alt={s.name} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
        {s.width > 0 && (
          <svg viewBox={`0 0 ${s.width} ${s.height}`} preserveAspectRatio="none" style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}>
            {s.dets.map((d, i) => (
              <rect key={i} x={d.box[0]} y={d.box[1]} width={d.box[2] - d.box[0]} height={d.box[3] - d.box[1]}
                fill="none" stroke={DEFECT_COLOR[d.label] ?? "#fff"} strokeWidth={Math.max(2, s.width / 250)} strokeDasharray={d.source === "ai" ? "8 5" : undefined} />
            ))}
          </svg>
        )}
        {s.status === "running" && <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", background: "rgba(255,255,255,0.5)" }}><Loader2 className="animate-spin" /></div>}
      </div>
      <figcaption style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 3 }}>
        {t(SIDE[s.orientation])} · {s.status === "error" ? <span style={{ color: "var(--bad)" }}>{s.error}</span> : t("{n} found", { n: s.dets.length })}{s.pass2 ? " …" : ""}
        <div style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{s.name}</div>
      </figcaption>
    </figure>
  );
}

function BuildingRow({ r, rank }: { r: Row; rank: number | null }) {
  const t = useT();
  const s = useFacadeSession(r.id);
  const [open, setOpen] = useState(false);
  const [side, setSide] = useState<Orientation>("south");
  const file = useRef<HTMLInputElement>(null);
  const label = r.b.addr ?? r.id;
  const sum = r.facade;
  const busy = Object.values(s.sv).some((x) => x?.busy) || s.shots.some((x) => x.status === "running");
  return (
    <>
      <tr style={{ verticalAlign: "top" }}>
        <td style={{ ...td, width: 28 }}>
          <button onClick={() => setOpen(!open)} aria-label={t("Show photos")} style={{ border: 0, background: "transparent", cursor: "pointer", padding: 0, color: "var(--muted)" }}>
            {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</button>
        </td>
        <td style={{ ...tdNum, color: "var(--muted)" }}>{rank ?? "—"}</td>
        <td style={{ ...td, fontWeight: 600 }}>{label}</td>
        <td style={tdNum}>{sum ? sum.imageCount : 0}</td>
        <td style={{ ...td, whiteSpace: "normal" }}>
          {sum && sum.defectCount > 0 ? (
            <span style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {Object.entries(sum.byClass).filter(([, n]) => n > 0).map(([k, n]) => (
                <span key={k} style={{ fontSize: 12, padding: "1px 7px", border: `1px solid ${DEFECT_COLOR[k] ?? "#999"}`, color: DEFECT_COLOR[k] ?? "var(--ink)" }}>
                  {t(DEFECT_LABEL[k] ?? k)} {n}</span>
              ))}
            </span>
          ) : sum ? <span style={{ color: "var(--good)" }}>{t("No defects found")}{sum.lowDetail ? ` (${t("photos too coarse to be sure")})` : ""}</span> : <span style={{ color: "var(--muted)" }}>{t("Not inspected")}</span>}
        </td>
        <td style={{ ...td, color: "var(--muted)", fontSize: 12 }}>{sum ? sum.checkedAt.slice(0, 10) : ""}</td>
        <td style={{ ...td, whiteSpace: "nowrap" }}>
          <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            <button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12.5 }} disabled={busy}
              onClick={() => { setOpen(true); void inspectStreetView(r.id, label, r.lat, r.lon); }} title={t("All four facades from Street View (billed per image)")}>
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Camera size={13} />} {t("Street View")}</button>
            <select value={side} onChange={(e) => setSide(e.target.value as Orientation)} style={{ fontSize: 12, padding: "3px 4px", border: "1px solid var(--line-strong)" }} aria-label={t("Facade")}>
              {ORIENTATIONS.map((o) => <option key={o} value={o}>{t(SIDE[o])}</option>)}
            </select>
            <button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12.5 }} onClick={() => file.current?.click()} title={t("Upload a photo of this facade")}>
              <Upload size={13} /> {t("Photo")}</button>
            <input ref={file} type="file" accept="image/*" multiple hidden onChange={(e) => {
              const fs = [...(e.target.files ?? [])]; e.target.value = "";
              setOpen(true); fs.forEach((f) => void addUpload(r.id, label, side, f));
            }} />
            {sum && <button onClick={() => { if (window.confirm(t("Remove the facade inspection of {b}?", { b: label }))) clearFacade(r.id); }}
              title={t("Remove the inspection")} style={{ border: 0, background: "transparent", cursor: "pointer", color: "var(--muted)" }}><Trash2 size={14} /></button>}
          </span>
        </td>
      </tr>
      {open && (
        <tr><td colSpan={7} style={{ ...td, background: "var(--surface-2)", whiteSpace: "normal" }}>
          <div style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap", fontSize: 12 }}>
            {ORIENTATIONS.map((o) => (
              <button key={o} className="ft-btn" style={{ padding: "3px 9px", fontSize: 12 }} disabled={!!s.sv[o]?.busy}
                onClick={() => void captureStreetView(r.id, label, r.lat, r.lon, o)}>
                {s.sv[o]?.busy ? <Loader2 size={12} className="animate-spin" /> : <Camera size={12} />} {t(SIDE[o])}</button>
            ))}
            {ORIENTATIONS.filter((o) => s.sv[o]?.error).map((o) => <span key={o} style={{ color: "var(--warn)" }}>{t(SIDE[o])}: {s.sv[o]!.error}</span>)}
            {s.mlOk === false && <span style={{ color: "var(--warn)" }}>{t("The ML detector is not reachable - only the vision model is used.")}</span>}
          </div>
          {s.shots.length ? (
            <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>{s.shots.map((x) => <ShotView key={x.id} s={x} />)}</div>
          ) : <span style={{ color: "var(--muted)", fontSize: 12.5 }}>{sum ? t("Photos from earlier sessions are not kept (Street View's terms) - the counts above are.") : t("No photos yet.")}</span>}
        </td></tr>
      )}
    </>
  );
}

export default function FacadeSection({ rows, order }: { rows: Row[]; order: string[] }) {
  const t = useT();
  const [topN, setTopN] = useState(5);
  const [batch, setBatch] = useState<{ done: number; total: number; current: string } | null>(null);
  const stop = useRef(false);
  const sorted = [...rows].sort((a, b) => (order.indexOf(a.id) + 1 || 1e9) - (order.indexOf(b.id) + 1 || 1e9));
  const inspected = rows.filter((r) => r.facade).length;
  const runBatch = async (all: boolean) => {
    const todo = sorted.filter((r) => !r.facade).slice(0, all ? undefined : topN);
    if (!todo.length) return;
    if (!window.confirm(t("Capture all four facades of {n} buildings from Street View and run defect detection? Street View is billed per image (about 4-12 per building). You can stop at any time.", { n: todo.length }))) return;
    stop.current = false;
    for (let i = 0; i < todo.length && !stop.current; i++) {
      setBatch({ done: i, total: todo.length, current: todo[i]!.b.addr ?? todo[i]!.id });
      await inspectStreetView(todo[i]!.id, todo[i]!.b.addr ?? todo[i]!.id, todo[i]!.lat, todo[i]!.lon);
    }
    setBatch(null);
  };
  return (
    <Card>
      <SectionTitle right={
        batch ? (
          <span style={{ display: "inline-flex", gap: 8, alignItems: "center", fontSize: 13 }}>
            <Loader2 size={14} className="animate-spin" /> {t("{d} of {n}: {b}", { d: batch.done + 1, n: batch.total, b: batch.current })}
            <button className="ft-btn" style={{ padding: "4px 10px", fontSize: 12.5 }} onClick={() => { stop.current = true; }}><Square size={12} /> {t("Stop")}</button>
          </span>
        ) : (
          <span style={{ display: "inline-flex", gap: 6, alignItems: "center", fontSize: 13 }}>
            {t("Inspect the top")}
            <input type="number" min={1} max={rows.length} value={topN} onChange={(e) => setTopN(Math.max(1, Number(e.target.value) || 1))}
              style={{ width: 54, padding: "4px 6px", border: "1px solid var(--line-strong)" }} />
            {t("by priority")}
            <button className="ft-btn ft-btn-primary" style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => void runBatch(false)}><Camera size={14} /> {t("Street View")}</button>
            <button className="ft-btn" style={{ padding: "5px 12px", fontSize: 13 }} onClick={() => void runBatch(true)}>{t("All uninspected")}</button>
          </span>
        )}>
        <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}><Camera size={17} color="var(--accent)" />{t("Facade defect detection")}</span>
      </SectionTitle>
      <p style={{ margin: "0 0 10px", fontSize: 13, color: "var(--ink-2)", lineHeight: 1.6 }}>
        {t("Each facade photo goes through the ML defect detector (cracks, damp, spalling, corrosion, bulging) and a vision model that only adds what the detector missed (dashed boxes). The counts per building are the facade criterion of the ranking below; {n} of {m} buildings are inspected.", { n: inspected, m: rows.length })}
      </p>
      {!rows.length ? <Notice tone="info">{t("The buildings' data is loading…")}</Notice> : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead><tr>
              <th style={th} /><th style={{ ...th, textAlign: "right" }}>{t("Rank")}</th><th style={th}>{t("Building")}</th>
              <th style={{ ...th, textAlign: "right" }}>{t("Photos")}</th><th style={th}>{t("Defects found")}</th><th style={th}>{t("Checked")}</th><th style={th}>{t("Inspect")}</th>
            </tr></thead>
            <tbody>{sorted.map((r) => <BuildingRow key={r.id} r={r} rank={order.indexOf(r.id) >= 0 ? order.indexOf(r.id) + 1 : null} />)}</tbody>
          </table>
        </div>
      )}
      <p style={{ margin: "8px 0 0", fontSize: 11.5, color: "var(--muted)" }}>
        {t("Street imagery cannot show hairline cracks; a clean result from a coarse photo counts for less. Photos stay in this session only; the defect counts are saved with the project.")}
      </p>
    </Card>
  );
}
