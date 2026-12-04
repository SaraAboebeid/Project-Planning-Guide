/* Page frame: header (brand, navigation, language) and footer. */
import type { ReactNode } from "react";
import { NavLink, Link, useLocation } from "react-router-dom";
import { Home } from "lucide-react";
import { useT, useLang, setLang } from "@planner/i18n";

/** Framtiden builds in Gothenburg only: every project is pinned to it (no city choice). */
export const FRAMTIDEN_CITY = "Gothenburg";

/** The main planner (renovation pipeline until it is rebuilt here). */
export const PLANNER_URL: string | null =
  (import.meta.env.VITE_PLANNER_URL as string | undefined) || (import.meta.env.DEV ? "http://localhost:5173" : null);

export default function Shell({ children }: { children: ReactNode }) {
  const t = useT();
  const lang = useLang();
  const location = useLocation();
  return (
    <div style={{ minHeight: "100%", display: "flex", flexDirection: "column" }}>
      <header className="ft-header">
        <div className="ft-header-in">
          {/* Placeholder mark until Framtiden's logo file is supplied (public/). */}
          <Link to="/" className="ft-brand">
            <span className="ft-brand-mark" aria-hidden>F</span>
            <span>
              <span className="ft-brand-name" style={{ display: "block" }}>Framtiden Byggutveckling</span>
              <span className="ft-brand-sub">{t("Planning tool")}</span>
            </span>
          </Link>
          <nav className="ft-nav">
            <NavLink to="/" end className={({ isActive }) => (isActive ? "is-active" : "")}>{t("Projects")}</NavLink>
            <NavLink to="/new/1" className={() => (location.pathname.startsWith("/new") ? "is-active" : "")}>{t("New development")}</NavLink>
            <NavLink to="/renovate/1" className={() => (location.pathname.startsWith("/renovate") ? "is-active" : "")}>{t("Renovation")}</NavLink>
          </nav>
          {/* Back to the main planner's home page (its landing page), same tab (2026-12-04). */}
          {PLANNER_URL && (
            <a href={PLANNER_URL} className="ft-btn" style={{ marginLeft: "auto", padding: "6px 12px", fontSize: 13, textDecoration: "none" }}
              title={t("Open the main planner's home page")}>
              <Home size={15} /> {t("Main planner")}
            </a>
          )}
          <div className="ft-lang" role="group" aria-label="Language" style={PLANNER_URL ? { marginLeft: 0 } : undefined}>
            <button className={lang === "en" ? "is-active" : ""} onClick={() => setLang("en")}>EN</button>
            <button className={lang === "sv" ? "is-active" : ""} onClick={() => setLang("sv")}>SV</button>
          </div>
        </div>
      </header>
      <main className="ft-main" style={{ flex: 1, width: "100%" }}>{children}</main>
      <footer className="ft-foot">
        <div className="ft-foot-in">
          <span>Framtiden Byggutveckling</span>
          <span>·</span>
          <span>{t("Built with Chalmers University of Technology")}</span>
        </div>
      </footer>
    </div>
  );
}
