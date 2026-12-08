/* A small "i" that explains how a figure is calculated (2026-12-07): opens on hover, keyboard
   focus or click (touch), closes on leaving / a second click. */
import { useState, type ReactNode } from "react";
import { Info } from "lucide-react";

export default function InfoTip({ children, width = 300, align = "left" }: { children: ReactNode; width?: number; align?: "left" | "right" }) {
  const [open, setOpen] = useState(false);
  return (
    <span style={{ position: "relative", display: "inline-flex", verticalAlign: "middle", marginLeft: 4 }}
      onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button type="button" aria-label="How this is calculated" onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
        onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
        style={{ border: 0, background: "transparent", padding: 0, cursor: "help", color: "var(--muted)", display: "inline-flex" }}>
        <Info size={13} />
      </button>
      {open && (
        <span role="tooltip" style={{ position: "absolute", top: "calc(100% + 6px)", [align]: -6, zIndex: 40, width,
          background: "#fff", border: "1px solid var(--line-strong)", boxShadow: "0 6px 20px rgba(22,33,31,0.14)", padding: "9px 11px",
          fontSize: 12, fontWeight: 400, lineHeight: 1.55, color: "var(--ink-2)", textAlign: "left", whiteSpace: "normal", textTransform: "none", letterSpacing: 0 }}>
          {children}
        </span>
      )}
    </span>
  );
}
