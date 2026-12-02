/**
 * Shared state access and small UI pieces for the New Development pipeline
 * (pages/newdev/*). Styling follows the renovation steps (inline styles, the
 * dark wizard theme) so both pipelines look like one tool.
 */
import type { CSSProperties, ReactNode } from "react";
import { useWizardStore, DEFAULT_NEW_DEV, type NewDevState } from "../../store/wizard";
import { ENERGY_LEVELS } from "../../config/newDevelopment";
import type { NewDevVariant } from "../../utils/newDevCalc";
import { useT } from "../../i18n";

export function useNewDev(): [NewDevState, (patch: Partial<NewDevState>) => void] {
  const nd = useWizardStore((s) => s.project.newDev) ?? DEFAULT_NEW_DEV;
  const setProject = useWizardStore((s) => s.setProject);
  const update = (patch: Partial<NewDevState>) => {
    const cur = useWizardStore.getState().project.newDev ?? DEFAULT_NEW_DEV;
    setProject({ newDev: { ...cur, ...patch } });
  };
  return [nd, update];
}

export const VARIANT_COLORS = ["#A78DC5", "#4A90E2", "#2FB477", "#E8880C", "#E2483B", "#5FC4C4"];

export const newId = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 9)}`;

export function variantFromLevel(levelId: string, extra: Partial<NewDevVariant> & { name: string; color: string }): NewDevVariant {
  const lv = ENERGY_LEVELS.find((l) => l.id === levelId) ?? ENERGY_LEVELS[0]!;
  return {
    id: newId("opt"), energyLevelId: lv.id, u: { ...lv.u }, wwr: 0.2,
    infiltrationAch: lv.infiltrationAch, ventilationAch: lv.ventilationAch, heatRecovery: lv.heatRecovery,
    frameId: "concrete", climateConcrete: false, heatingId: "dh_keep", ventId: "ftx",
    ...extra,
  };
}

/** Three options that span the usual decision: regulation minimum in concrete,
 *  a low-energy timber block, and a passive house on a heat pump. */
export function defaultVariants(): NewDevVariant[] {
  return [
    variantFromLevel("bbr", { name: "A · Regulation minimum, concrete", color: VARIANT_COLORS[0]!, frameId: "concrete" }),
    variantFromLevel("low", { name: "B · Low-energy, timber (CLT)", color: VARIANT_COLORS[1]!, frameId: "clt" }),
    variantFromLevel("passive", { name: "C · Passive house, CLT, heat pump", color: VARIANT_COLORS[2]!, frameId: "clt", heatingId: "gshp" }),
  ];
}

/* ── UI atoms ──────────────────────────────────────────────────────────────── */
export function StepHeader({ step, title, intro }: { step: number; title: string; intro: string }) {
  const t = useT();
  return (
    <div>
      <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.6, color: "rgba(255,255,255,0.3)", marginBottom: 6, textTransform: "uppercase" }}>
        {t("New Development · Step {n}", { n: step })}
      </div>
      <h1 style={{ fontSize: 22, fontWeight: 700, color: "#fff", margin: "0 0 6px" }}>{t(title)}</h1>
      <p style={{ fontSize: 13, color: "rgba(255,255,255,0.45)", margin: 0, lineHeight: 1.6, maxWidth: 860 }}>{t(intro)}</p>
    </div>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ borderRadius: 7, padding: "16px 18px", background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)", ...style }}>
      {children}
    </div>
  );
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10 }}>
      <div style={{ fontSize: 14, fontWeight: 600, color: "#fff" }}>{children}</div>
      {right && <div style={{ marginLeft: "auto" }}>{right}</div>}
    </div>
  );
}

export function Provisional({ title }: { title?: string }) {
  const t = useT();
  return (
    <span title={title} style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.6, textTransform: "uppercase", padding: "1px 6px", borderRadius: 99,
      background: "rgba(232,136,12,0.12)", color: "#E8880C", border: "1px solid rgba(232,136,12,0.35)", whiteSpace: "nowrap" }}>
      {t("Provisional")}
    </span>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "error"; children: ReactNode }) {
  const c = tone === "error" ? "#E2483B" : tone === "warn" ? "#E8880C" : "#8B6EAD";
  return (
    <div style={{ borderRadius: 6, padding: "12px 16px", background: `${c}14`, border: `1px solid ${c}55`, fontSize: 13, color: "rgba(255,255,255,0.8)", lineHeight: 1.55 }}>
      {children}
    </div>
  );
}

export const inputStyle: CSSProperties = {
  background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.14)", borderRadius: 5,
  color: "#fff", fontSize: 13, padding: "6px 9px", outline: "none", width: "100%",
};

export function NumField({ label, value, onChange, step = 0.01, min, max, suffix, width = 92 }: {
  label: string; value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number; suffix?: string; width?: number;
}) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: "rgba(255,255,255,0.5)", width }}>
      <span style={{ whiteSpace: "nowrap" }}>{label}</span>
      <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <input type="number" value={Number.isFinite(value) ? value : ""} step={step} min={min} max={max}
          onChange={(e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) onChange(v); }}
          style={{ ...inputStyle, padding: "5px 7px" }} />
        {suffix && <span style={{ fontSize: 11, color: "rgba(255,255,255,0.4)" }}>{suffix}</span>}
      </span>
    </label>
  );
}

export function Pill({ active, onClick, children, color = "#8B6EAD" }: { active: boolean; onClick: () => void; children: ReactNode; color?: string }) {
  return (
    <button onClick={onClick} style={{
      fontSize: 12, fontWeight: 600, padding: "4px 11px", borderRadius: 99, cursor: "pointer",
      background: active ? color : `${color}1f`, border: `1px solid ${active ? color : `${color}59`}`,
      color: active ? "#0b1220" : color,
    }}>{children}</button>
  );
}

export const fmt = (v: number | null | undefined, d = 0) =>
  v == null || !Number.isFinite(v) ? "—" : v.toLocaleString("en-GB", { maximumFractionDigits: d, minimumFractionDigits: d });

export const th: CSSProperties = { textAlign: "left", fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.45)", padding: "6px 8px", borderBottom: "1px solid rgba(255,255,255,0.08)", whiteSpace: "nowrap" };
export const td: CSSProperties = { fontSize: 12.5, color: "rgba(255,255,255,0.85)", padding: "6px 8px", borderBottom: "1px solid rgba(255,255,255,0.05)", whiteSpace: "nowrap" };
export const tdNum: CSSProperties = { ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" };
