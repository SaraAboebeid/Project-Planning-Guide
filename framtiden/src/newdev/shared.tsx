/**
 * Framtiden versions of the New Development UI atoms (the planner's are in
 * frontend/src/pages/newdev/shared.tsx). Same names and props, so the ported
 * pages work unchanged; state and helpers are re-exported from the planner.
 * Look: Scandinavian civic - white surfaces on warm paper, thin rules, ink text,
 * one accent colour (the Framtiden green, var(--accent)).
 */
import type { CSSProperties, ReactNode } from "react";
import { useT } from "@planner/i18n";
import { FRAME_TYPES } from "@planner/config/newDevelopment";

export {
  useNewDev, newId, variantFromLevel, fmt,
} from "@planner/pages/newdev/shared";
import { defaultVariants as plannerDefaults } from "@planner/pages/newdev/shared";

/** Design-option colours, by position (2026-12-02): the dataviz reference
 *  palette's first six categorical slots, checked with its validator for colour-
 *  vision deficiency and normal-vision separation on this light surface (the
 *  planner's purple/blue pair failed both). Options are coloured by their order,
 *  so A, B, C read the same in every step and chart. */
export const VARIANT_COLORS = ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"];   // 8 slots, validated 2026-12-03
/** Frames offered in Framtiden: no CLT (2026-12-03) - Wikells has no CLT, and every material
 *  here comes from Wikells. */
export const FRAMES = FRAME_TYPES.filter((f) => f.id !== "clt");
/** A CLT option becomes a light timber frame, its name too ("timber (CLT)" → "timber frame"). */
export function withoutClt<T extends { frameId: string; name: string }>(v: T): T {
  if (v.frameId !== "clt" && !/CLT/.test(v.name)) return v;
  const name = v.name.replace(/timber \(CLT\)/g, "timber frame").replace(/\(CLT\)/g, "").replace(/\bCLT\b/g, "timber frame").replace(/\s{2,}/g, " ").trim();
  return { ...v, frameId: v.frameId === "clt" ? "timber_frame" : v.frameId, name };
}
/** The three fixed reference options (A, B, C): editing one makes the user's own copy. */
export const defaultVariants = () => plannerDefaults().map((v, i) => withoutClt({ ...v, color: VARIANT_COLORS[i % VARIANT_COLORS.length]!, reference: true }));
/** Recoloured options when any is off the palette order, else null. */
export function recolorVariants<T extends { color: string }>(vs: T[]): T[] | null {
  return vs.some((v, i) => v.color !== VARIANT_COLORS[i % VARIANT_COLORS.length])
    ? vs.map((v, i) => ({ ...v, color: VARIANT_COLORS[i % VARIANT_COLORS.length]! })) : null;
}

export function StepHeader({ step, title, intro }: { step: number; title: string; intro: string }) {
  const t = useT();
  return (
    <header style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div className="ft-eyebrow">{t("New development · Step {n}", { n: step })}</div>
      <h1 className="ft-h1">{t(title)}</h1>
      <p className="ft-lead">{t(intro)}</p>
    </header>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <section className="ft-card" style={style}>{children}</section>;
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
      <h2 className="ft-h2">{children}</h2>
      {right && <div style={{ marginLeft: "auto" }}>{right}</div>}
    </div>
  );
}

export function Provisional({ title }: { title?: string }) {
  const t = useT();
  return <span title={title} className="ft-tag ft-tag-warn">{t("Provisional")}</span>;
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "error"; children: ReactNode }) {
  return <div className={`ft-notice ft-notice-${tone}`}>{children}</div>;
}

export const inputStyle: CSSProperties = {
  background: "#fff", border: "1px solid var(--line-strong)", borderRadius: 6,
  color: "var(--ink)", fontSize: 13.5, padding: "7px 10px", outline: "none", width: "100%",
  fontFamily: "inherit",
};

export function NumField({ label, value, onChange, step = 0.01, min, max, suffix, width = 92, disabled, title, compact }: {
  label: string; value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number; suffix?: string; width?: number;
  disabled?: boolean; title?: string;
  /** Smaller label and box, for dense forms. */
  compact?: boolean;
}) {
  return (
    <label title={title} style={{ display: "flex", flexDirection: "column", gap: compact ? 1 : 4, fontSize: compact ? 10.5 : 11.5, color: "var(--muted)", width }}>
      <span style={{ whiteSpace: "nowrap" }}>{label}</span>
      <span style={{ display: "flex", alignItems: "center", gap: 3 }}>
        <input type="number" value={Number.isFinite(value) ? value : ""} step={step} min={min} max={max} disabled={disabled}
          onChange={(e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) onChange(v); }}
          style={{ ...inputStyle, padding: compact ? "2px 5px" : "6px 8px", ...(compact ? { fontSize: 12.5 } : {}),
            ...(disabled ? { background: "rgba(31,92,75,0.07)", color: "var(--accent)", fontWeight: 600 } : {}) }} />
        {suffix && <span style={{ fontSize: compact ? 10.5 : 11.5, color: "var(--muted)" }}>{suffix}</span>}
      </span>
    </label>
  );
}

export function Pill({ active, onClick, children, color = "var(--accent)" }: { active: boolean; onClick: () => void; children: ReactNode; color?: string }) {
  return (
    <button onClick={onClick} className={`ft-pill${active ? " is-active" : ""}`} style={active ? { background: color, borderColor: color } : undefined}>
      {children}
    </button>
  );
}

export const th: CSSProperties = {
  textAlign: "left", fontSize: 11.5, fontWeight: 600, color: "var(--muted)", padding: "8px 10px",
  borderBottom: "1px solid var(--line-strong)", whiteSpace: "nowrap", letterSpacing: 0.2,
};
export const td: CSSProperties = { fontSize: 13, color: "var(--ink)", padding: "8px 10px", borderBottom: "1px solid var(--line)", whiteSpace: "nowrap" };
export const tdNum: CSSProperties = { ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" };
