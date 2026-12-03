/* Where the layer materials come from, and connecting another materials database
   (Framtiden Step 2, 2026-12-03). The library's carbon figures are Boverket's climate
   database; the option cards' complete constructions are Wikells Sektionsdata. Another
   database can be registered with its API key (kept on the server, never sent back) -
   a placeholder until a connection to that provider is built. */
import { useEffect, useState } from "react";
import { Database, KeyRound, Plus, Trash2, X } from "lucide-react";
import { useT } from "@planner/i18n";
import { inputStyle } from "./shared";
import { useLayerPrices } from "./layerPrices";

interface Source { id: string; provider: string; label: string; name: string; key_hint: string; added_at: string; connected: boolean }

export default function MaterialSources() {
  const t = useT();
  const wk = useLayerPrices();
  const [sources, setSources] = useState<Source[]>([]);
  const [providers, setProviders] = useState<Record<string, string>>({});
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState("one_click_lca");
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const load = () => fetch("/api/newdev/material-sources", { cache: "no-store" }).then((r) => r.json())
    .then((d) => { setSources(d.sources ?? []); setProviders(d.providers ?? {}); }).catch(() => {});
  useEffect(() => { load(); }, []);
  const save = async () => {
    setErr(null);
    const r = await fetch("/api/newdev/material-sources", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, api_key: key, name }) });
    if (!r.ok) { setErr((await r.json().catch(() => ({}))).detail ?? `HTTP ${r.status}`); return; }
    setKey(""); setName(""); setOpen(false); load();
  };
  const remove = async (id: string) => { await fetch(`/api/newdev/material-sources/${id}`, { method: "DELETE" }); load(); };

  return (
    <div style={{ fontSize: 10.5, color: "var(--muted)", padding: "0 0 6px", marginBottom: 2 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 5, whiteSpace: "nowrap", overflow: "hidden" }}>
        <Database size={11} />
        {wk?.available
          ? <span style={{ overflow: "hidden", textOverflow: "ellipsis" }} title={t("Materials and prices: Wikells Sektionsdata, material register 2026 · carbon: Boverket's climate database")}>
              {t("Wikells 2026 materials and prices · Boverket carbon")}</span>
          : <span><b>{t("Materials")}:</b> {t("Boverket's climate database (carbon) · standard thermal values")} <span style={{ color: "var(--muted)" }}>· {t("Wikells prices not installed on this server")}</span></span>}
        <button onClick={() => setOpen((o) => !o)} title={t("Connect another database")} style={{ marginLeft: "auto", border: 0, background: "none", color: "var(--accent)", cursor: "pointer",
          fontSize: 10.5, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 2, padding: 0 }}>
          {open ? <X size={11} /> : <Plus size={11} />} {t("Database")}
        </button>
      </div>
      {sources.map((s) => (
        <div key={s.id} style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 5 }}>
          <KeyRound size={12} style={{ color: "var(--muted)" }} />
          <span><b>{s.label}</b>{s.name ? ` · ${s.name}` : ""} · {t("key")} {s.key_hint} · {t("added {d}", { d: s.added_at })}</span>
          <span style={{ color: "#a86a00" }}>· {t("saved - not connected yet")}</span>
          <button onClick={() => remove(s.id)} title={t("Remove")} style={{ marginLeft: "auto", border: 0, background: "none", cursor: "pointer", color: "var(--muted)", padding: 0 }}>
            <Trash2 size={13} />
          </button>
        </div>
      ))}
      {open && (
        <div style={{ marginTop: 7, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          <select value={provider} onChange={(e) => setProvider(e.target.value)} style={{ ...inputStyle, padding: "3px 6px", fontSize: 12 }}>
            {Object.entries(providers).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("Name (optional)")} style={{ ...inputStyle, padding: "3px 6px", fontSize: 12 }} />
          <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={t("API key")}
            style={{ ...inputStyle, padding: "3px 6px", fontSize: 12, gridColumn: "1 / 3" }} />
          <div style={{ gridColumn: "1 / 3", display: "flex", alignItems: "center", gap: 8 }}>
            <button className="ft-btn" onClick={save} disabled={key.trim().length < 8} style={{ padding: "4px 10px", fontSize: 12 }}>{t("Save key")}</button>
            <span style={{ color: "var(--muted)", fontSize: 11 }}>
              {t("The key is kept on the server and never shown again in full. The connection to this database is not built yet - its materials will appear here once it is.")}
            </span>
          </div>
          {err && <div style={{ gridColumn: "1 / 3", color: "var(--warn)" }}>{err}</div>}
        </div>
      )}
    </div>
  );
}
