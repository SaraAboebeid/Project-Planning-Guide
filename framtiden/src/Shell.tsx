/* Page frame: header (brand, navigation, language) and footer. */
import { useEffect, type ReactNode } from "react";
import { NavLink, Link, useLocation } from "react-router-dom";
import { Home } from "lucide-react";
import { useT, useLang, setLang } from "@planner/i18n";

/** Framtiden builds in Gothenburg only: every project is pinned to it (no city choice). */
export const FRAMTIDEN_CITY = "Gothenburg";

/** The main planner (renovation pipeline until it is rebuilt here). */
export const PLANNER_URL: string | null =
  (import.meta.env.VITE_PLANNER_URL as string | undefined) || (import.meta.env.DEV ? "http://localhost:5173" : null);

/* Two organisations share this app (2026-12-08): Framtiden Byggutveckling (new development,
   home "/", /new/…) and Framtiden AB (renovation of its housing, home "/ab", /renovate/…).
   The main planner's landing page links to each. */
export type Org = "byggutveckling" | "ab";
export const orgOfPath = (path: string): Org => (path.startsWith("/ab") || path.startsWith("/renovate") ? "ab" : "byggutveckling");
export const ORG_NAME: Record<Org, string> = { byggutveckling: "Framtiden Byggutveckling", ab: "Framtiden AB" };
export const ORG_HOME: Record<Org, string> = { byggutveckling: "/", ab: "/ab" };

export default function Shell({ children }: { children: ReactNode }) {
  const t = useT();
  const lang = useLang();
  const location = useLocation();
  const org = orgOfPath(location.pathname);
  useEffect(() => { document.title = `${ORG_NAME[org]} · ${t("Planning tool")}`; }, [org, t]);
  // Each organisation has its own look: body.org-ab = Framtiden AB's spreadsheet style (theme-ab.css).
  useEffect(() => {
    document.body.classList.toggle("org-ab", org === "ab");
    document.body.classList.toggle("org-byggutveckling", org === "byggutveckling");
  }, [org]);
  return (
    <div style={{ minHeight: "100%", display: "flex", flexDirection: "column" }}>
      <header className="ft-header">
        <div className="ft-header-in">
          {/* Placeholder mark until Framtiden's logo file is supplied (public/). */}
          <Link to={ORG_HOME[org]} className="ft-brand">
            {org === "ab" ? <span className="ft-brand-word" aria-hidden>Framtiden<small>AB</small></span> : <span className="ft-brand-mark" aria-hidden>F</span>}
            <span>
              <span className="ft-brand-name" style={{ display: "block" }}>{ORG_NAME[org]}</span>
              <span className="ft-brand-sub">{t("Planning tool")}</span>
            </span>
          </Link>
          <nav className="ft-nav">
            {/* Framtiden AB (2026-12-08): the portfolio is "Renovation", one building's wizard is "Project" */}
            <NavLink to={ORG_HOME[org]} end className={({ isActive }) => (isActive ? "is-active" : "")}>{org === "ab" ? t("Renovation") : t("Projects")}</NavLink>
            {org === "byggutveckling"
              ? <NavLink to="/new/1" className={() => (location.pathname.startsWith("/new") ? "is-active" : "")}>{t("New development")}</NavLink>
              : <NavLink to="/renovate/1" className={() => (location.pathname.startsWith("/renovate") ? "is-active" : "")}>{t("Project")}</NavLink>}
            {org === "ab" && <NavLink to="/ab/methods" className={({ isActive }) => (isActive ? "is-active" : "")}>{t("Methods and data")}</NavLink>}
            {org === "ab" && <NavLink to="/ab/reviews" className={({ isActive }) => (isActive ? "is-active" : "")}>{t("Reviews")}</NavLink>}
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
          <span>{ORG_NAME[org]}</span>
          <span>·</span>
          <span>{t("Built with Chalmers University of Technology")}</span>
        </div>
      </footer>
    </div>
  );
}
