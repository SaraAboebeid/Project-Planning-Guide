/* Projects inside the Renovation Wizard (2026-12-30, user): its start page (continue, open a previous project,
   start a new one) and its File menu. Archived projects are kept but out of the way. Each project keeps one version a
   day (as it was before that day's first change) - "Earlier versions…" puts one back. */
import { useEffect, useState } from "react";
import { useWM } from "../desktop/wm";
import { locale, useLang } from "../i18n";
import {
  createProject, currentProject, deleteProject, listProjects, openProject, patchProject, projectRenamed, projectVersions,
  restoreVersion, useProject, type Project, type ProjectVersion,
} from "../projects";

type T = ReturnType<typeof useLang>[1];

const listeners = new Set<() => void>();
export const projectsChanged = () => listeners.forEach((l) => l());

const when = (iso: string) => new Date(iso).toLocaleString(locale(), { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const day = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });

/* ── actions shared by the folder and the Wizard's File menu ── */
export async function saveCopyAction(t: T, from: Project) {
  const name = window.prompt(t("Name of the copy"), t("{name} (copy)", { name: from.name }));
  if (!name?.trim()) return;
  const p = await createProject(name.trim(), from.id);
  openProject(p.id);
}
export async function renameAction(t: T, p: Project) {
  const name = window.prompt(t("New name for the project"), p.name);
  if (!name?.trim() || name.trim() === p.name) return;
  projectRenamed(await patchProject(p.id, { name: name.trim() }));
  projectsChanged();
}

/** A project's daily versions; Restore puts one back (the state it replaces is kept as a version too). */
export function VersionsDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const wm = useWM();
  const [, t] = useLang();
  const [items, setItems] = useState<ProjectVersion[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => { projectVersions(project.id).then(setItems, () => setItems([])); }, [project.id]);
  const labelOf = (v: ProjectVersion) => v.label.startsWith("before restore ")
    ? t("Before a restore on {d}", { d: when(v.created_at) })
    : t("Start of {d}", { d: day(v.label) });
  async function restore() {
    const v = items?.find((x) => x.label === sel);
    if (!v) return;
    const r = await wm.msg({ title: "Restore version", icon: "warning", buttons: ["Yes", "No"],
      text: t("Put \"{name}\" back as it was at: {v}? The project as it is now is kept as a version, so this can be undone.", { name: project.name, v: labelOf(v) }) });
    if (r !== "Yes") return;
    await restoreVersion(project.id, v.label);
    projectsChanged();
    if (currentProject()?.id === project.id) openProject(project.id);   // reload: everything comes from the restored state
    else onClose();
  }
  return (
    <div className="modal-shade">
      <div className="window active" role="dialog" aria-label={t("Earlier versions")}
        style={{ left: "50%", top: "45%", transform: "translate(-50%,-50%)", width: "min(620px, 95vw)", display: "flex", flexDirection: "column" }}>
        <div className="title-bar"><span className="title">{t("Earlier versions")} - {project.name}</span>
          <div className="title-btns"><button className="title-btn close" aria-label={t("Close")} onClick={onClose}>×</button></div>
        </div>
        <div style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="small">{t("One version is kept for each day the project was changed: the project as it was before that day's first change.")}</div>
          <div className="sunken-panel" style={{ padding: 0, maxHeight: 260, overflow: "auto", background: "#fff" }}>
            {!items ? <div className="muted" style={{ padding: 8 }}>{t("Loading…")}</div>
              : !items.length ? <div className="muted" style={{ padding: 8 }}>{t("No earlier versions yet. The first one is kept the next time the project is changed.")}</div>
              : (
                <table className="list">
                  <thead><tr><th>{t("Version")}</th><th className="num">{t("Buildings")}</th><th className="num">{t("Branches")}</th><th className="num">{t("Designed buildings")}</th></tr></thead>
                  <tbody>
                    {items.map((v) => (
                      <tr key={v.label} className={sel === v.label ? "sel" : ""} onClick={() => setSel(v.label)}>
                        <td>{labelOf(v)}</td><td className="num">{v.buildings}</td><td className="num">{v.options + 1}</td><td className="num">{v.designed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
          </div>
          <div className="row" style={{ gap: 6 }}>
            <span className="small muted grow">{t("Branches counts Main too.")}</span>
            <button className="btn default" disabled={!sel} onClick={restore}>{t("Restore")}</button>
            <button className="btn" onClick={onClose}>{t("Close")}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The Renovation Wizard's start page (2026-12-30, user: "it's either I open a previous project or create a new one"):
    continue the last project, open another (copy, rename, earlier versions, archive here too), or start a new one. */
export function ProjectStart({ onContinue }: { onContinue: () => void }) {
  const wm = useWM();
  const [, t] = useLang();
  const proj = useProject();
  const [items, setItems] = useState<Project[] | null>(null);
  const [choice, setChoice] = useState<"open" | "new">("open");
  const [sel, setSel] = useState<string | null>(() => currentProject()?.id ?? null);   // the last project, ready to continue
  const [archive, setArchive] = useState(false);
  const [name, setName] = useState("");
  const [versionsOf, setVersionsOf] = useState<Project | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => listProjects().then(setItems, () => setItems([]));
  useEffect(() => { load(); listeners.add(load); return () => { listeners.delete(load); }; }, []);
  useEffect(() => { if (proj && sel == null) setSel(proj.id); }, [proj?.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  const openId = proj?.id;
  const others = (items ?? []).filter((x) => x.archived === archive);
  const p = others.find((x) => x.id === sel) ?? null;
  const nArchived = (items ?? []).filter((x) => x.archived).length;
  const fail = (e: unknown) => wm.msg({ title: "Error", icon: "error", text: String((e as Error).message || e) });

  async function setArchived(x: Project, on: boolean) {
    if (on && x.id === openId) {
      await wm.msg({ title: "Archive", icon: "info", text: t("This project is open. Open another project first, then archive this one.") });
      return;
    }
    await patchProject(x.id, { archived: on }).catch(fail);
    setSel(null); load();
  }
  async function remove(x: Project) {
    const r = await wm.msg({ title: "Delete project", icon: "warning", buttons: ["Yes", "No"],
      text: t("Delete \"{name}\" for good, with its versions? This cannot be undone.", { name: x.name }) });
    if (r !== "Yes") return;
    await deleteProject(x.id).catch(fail);
    setSel(null); load();
  }
  const go = (id: string) => { if (id === openId) onContinue(); else { setBusy(true); openProject(id); } };
  async function next() {
    if (choice === "open") return p && !archive ? go(p.id) : undefined;
    if (!name.trim()) return;
    setBusy(true);
    try { openProject((await createProject(name.trim())).id); } catch (e) { setBusy(false); void fail(e); }
  }
  const canNext = !busy && (choice === "open" ? !!p && !archive : !!name.trim());

  return (
    <div className="window-body flush" style={{ margin: 3 }}>
      <div className="wizard">
        <div className="wizard-side">
          <div style={{ fontFamily: "var(--pixel)", fontSize: 17, marginBottom: 8, lineHeight: 1.1, whiteSpace: "pre-line" }}>{t("Renovation\nWizard")}</div>
          <div className="step on"><span style={{ width: 12 }}>►</span><span>{t("Project")}</span></div>
          <div className="small" style={{ marginTop: 12, opacity: 0.9 }}>{t("Projects are shared by everyone using Poseidon. Your work is saved in the project as you go.")}</div>
        </div>
        <div className="wizard-main col" style={{ gap: 10 }}>
          <div>
            <h2 className="pixel-heading">{t("Welcome")}</h2>
            <p style={{ margin: 0 }}>{t("Open a previous project or start a new one.")}</p>
          </div>

          <label className="row" style={{ gap: 6, alignItems: "baseline" }}>
            <input type="radio" name="proj-start" checked={choice === "open"} onChange={() => setChoice("open")} />
            <b>{t("Open a previous project")}</b>
          </label>
          {choice === "open" && (
            <div className="col" style={{ marginLeft: 22, gap: 4, flex: "none" }}>
              <div className="row" style={{ gap: 4, flexWrap: "wrap" }}>
                {archive ? <>
                  <button className="btn" disabled={!p} onClick={() => p && setArchived(p, false)}>{t("Bring back")}</button>
                  <button className="btn" disabled={!p} onClick={() => p && remove(p)}>{t("Delete…")}</button>
                </> : <>
                  <button className="btn" disabled={!p} onClick={() => p && saveCopyAction(t, p).catch(fail)}>{t("Copy…")}</button>
                  <button className="btn" disabled={!p} onClick={() => p && renameAction(t, p).catch(fail)}>{t("Rename…")}</button>
                  <button className="btn" disabled={!p} onClick={() => p && setVersionsOf(p)}>{t("Earlier versions…")}</button>
                  <button className="btn" disabled={!p} onClick={() => p && setArchived(p, true)}>{t("Archive")}</button>
                </>}
                <span className="grow" />
                <label className="small"><input type="checkbox" checked={archive} onChange={(e) => { setArchive(e.target.checked); setSel(null); }} /> {t("Show archived projects ({n})", { n: nArchived })}</label>
              </div>
              <div className="sunken-panel" style={{ padding: 0, background: "#fff", overflow: "auto", minHeight: 120, maxHeight: 320 }}>
                {!items ? <div className="muted" style={{ padding: 8 }}>{t("Loading…")}</div> : (
                  <table className="list">
                    <thead><tr><th>{t("Name")}</th><th>{t("Last changed")}</th><th className="num">{t("Buildings")}</th><th className="num">{t("Branches")}</th><th className="num">{t("Designed buildings")}</th></tr></thead>
                    <tbody>
                      {others.map((x) => (
                        <tr key={x.id} className={sel === x.id ? "sel" : ""} onClick={() => setSel(x.id)} onDoubleClick={() => { if (!archive) go(x.id); }}>
                          <td>{x.name}{x.id === openId && <span className="small"> ({t("last opened")})</span>}</td>
                          <td>{when(x.updated_at)}</td>
                          <td className="num">{x.buildings}</td><td className="num">{x.options + 1}</td><td className="num">{x.designed}</td>
                        </tr>
                      ))}
                      {!others.length && <tr><td colSpan={5} className="muted" style={{ padding: 10 }}>{archive ? t("The archive is empty.") : t("No projects yet.")}</td></tr>}
                    </tbody>
                  </table>
                )}
              </div>
              <div className="small muted">{archive ? t("Archived projects are kept but not opened. Bring one back to work on it.") : t("Double-click a project, or select it and press Next. Branches counts Main too.")}</div>
            </div>
          )}

          <label className="row" style={{ gap: 6, alignItems: "baseline" }}>
            <input type="radio" name="proj-start" checked={choice === "new"} onChange={() => setChoice("new")} />
            <b>{t("Start a new project")}</b>
          </label>
          {choice === "new" && (
            <label className="row" style={{ marginLeft: 22, gap: 6 }}>{t("Name:")}
              <input className="field" autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && canNext && next()}
                placeholder={t("e.g. Guldheden blocks 2027")} style={{ width: 280 }} />
              <span className="small muted">{t("It starts with an empty building list.")}</span>
            </label>
          )}
        </div>
      </div>
      <div className="wizard-foot">
        <button className="btn default" disabled={!canNext} onClick={next}>{busy ? t("Opening…") : t("Next >")}</button>
      </div>
      {versionsOf && <VersionsDialog project={versionsOf} onClose={() => { setVersionsOf(null); load(); }} />}
    </div>
  );
}

/** The Renovation Wizard's menu bar: File ▸ New / Open / Save a copy / Rename / Earlier versions, and the open project. */
export function WizardMenuBar({ onStart }: { onStart: () => void }) {
  const wm = useWM();
  const [, t] = useLang();
  const proj = useProject();
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState(false);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!(e.target as HTMLElement).closest(".menu-bar")) setOpen(false); };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", away); window.addEventListener("keydown", esc);
    return () => { window.removeEventListener("pointerdown", away); window.removeEventListener("keydown", esc); };
  }, [open]);
  const fail = (e: unknown) => wm.msg({ title: "Error", icon: "error", text: String((e as Error).message || e) });
  const item = (label: string, run: () => void, disabled = false) => (
    <li><button disabled={disabled} onClick={() => { setOpen(false); run(); }}>{t(label)}</button></li>
  );
  return (
    <div className="menu-bar" style={{ alignItems: "center", gap: 6 }}>
      <button className={open ? "open" : ""} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}>{t("File")}</button>
      {open && (
        <ul className="menu-drop" role="menu">
          {item("Open or start a project…", onStart)}
          {item("Save a copy as…", () => proj && saveCopyAction(t, proj).catch(fail), !proj)}
          {item("Rename project…", () => proj && renameAction(t, proj).catch(fail), !proj)}
          <li className="sep" />
          {item("Earlier versions…", () => setVersions(true), !proj)}
        </ul>
      )}
      <span className="small" style={{ marginLeft: 6 }}>{t("Project")}: <b>{proj?.name ?? "…"}</b></span>
      <span className="small muted">{t("saved as you go")}</span>
      {versions && proj && <VersionsDialog project={proj} onClose={() => setVersions(false)} />}
    </div>
  );
}
