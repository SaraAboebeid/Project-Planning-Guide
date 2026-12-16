/* Framtiden AB → Methods and data (2026-12-08): every data source the portfolio pages use, how each
   figure is calculated (in words and equations) and the default assumptions - read from the code
   (climate.ts DEFAULTS/SOURCES, rent.ts RENT_DEFAULTS/RENT_SOURCES), so the page cannot drift from
   what is calculated. Same idea as the main planner's Analysis Tools and Data Explorer. */
import { useEffect, useMemo, useState } from "react";
import { History, RotateCcw, Save, Undo2 } from "lucide-react";
import { diff, loadLog, loadSaved, original, save, useSavedVersion, type Part, type Snapshot } from "./assumptionStore";
import { useT } from "@planner/i18n";
import { DEFAULTS, SOURCES, type Assumptions } from "./climate";
import { RENT_DEFAULTS, RENT_SOURCES, type RentAssumptions } from "./rent";

type Src = { name: string; what: string; when: string; licence: string; where: string; url?: string };
const DATA: Src[] = [
  { name: "Poseidon's property register", what: "Which properties and buildings Poseidon owns, their designations, addresses, apartments and areas; the building outlines on the map.", when: "December 2026", licence: "Poseidon (internal); outlines: Lantmäteriet and the planner's building data", where: "tools/framtiden/build_poseidon_register.py → poseidonRegister.json" },
  { name: "Boverket's energy declarations", what: "Each building's energy class, delivered energy by use and carrier (district heating, electricity, other), heated area, ventilation type, approval date (valid 10 years).", when: "The extract in the project", licence: "Boverket, open data", where: "data/sensitivity/epc_sweden.duckdb", url: "https://www.boverket.se/sv/energideklaration/" },
  { name: "EPSM RC energy model", what: "Each building's envelope (wall, window, roof and ground-floor areas, U-values), space heating, hot water, peak heating and cooling need, hour by hour over a weather year.", when: "epsm_rc 5R1C, as the renovation wizard", licence: "Chalmers (EPSM)", where: "backend/rc_engine.py; tools/framtiden/build_portfolio_models.py → portfolioModels.json" },
  { name: "Weather files", what: "Today: a typical year at Gothenburg-Landvetter (2011-2025). Future: climate-model years for 2050 (CNRM-CM6-1-HR) and 2080 (EC-Earth3) with moderate (SSP2-4.5) and high (SSP5-8.5) emissions.", when: "TMYx 2011-2025; CMIP6 scenarios", licence: "climate.onebuilding.org (today); climate-model files in the project", where: "data/epw/; tools/framtiden/build_portfolio_climate.py → portfolioClimate.json", url: "https://climate.onebuilding.org/" },
  { name: "Wikells material register", what: "Prices (materials and installation) of the insulation build-ups for walls, roof and ground floor, sized to a U-value.", when: "The price list in the project", licence: "Wikells Byggberäkningar (licensed)", where: "data/wikells/ (the renovation wizard's layers)", url: "https://www.wikells.se/" },
  { name: "Wikells Sektionsdata", what: "Prices and U-values of window units.", when: "The catalogue in the project", licence: "Wikells Byggberäkningar (licensed)", where: "the planner's bundled Sektionsdata catalogue" },
  { name: "Boverket's climate database", what: "Embodied carbon of the materials (modules A1-A3, kg CO₂e per unit).", when: "The version in the project", licence: "Boverket, open data", where: "via the Wikells register's material links", url: "https://www.boverket.se/sv/klimatdeklaration/klimatdatabas/" },
  { name: "IVL service lives", what: "How long each measure lasts, for replacements within the study period (windows 40 years, heat-recovery units 25 years; insulation outlasts 50 years).", when: "IVL 2024", licence: "IVL Swedish Environmental Research Institute", where: "renovation/engine/planner/serviceLifeSE.ts" },
  { name: "Göteborg Energi", what: "District-heating price and carbon per kWh.", when: "Tariff 2024-25; environmental values 2025", licence: "Public", where: "renovation/engine/planner/hvacSystems.ts", url: "https://www.goteborgenergi.se/" },
  { name: "GAPSIM synthetic population", what: "Synthetic residents of Gothenburg's neighbourhoods: age, sex, household type, children, apartment size. Not real people; each neighbourhood matches the census. Its split over buildings is not real, so the Residents view scales each neighbourhood's mix to the building's apartments.", when: "2019 (version 0.0.2, 2024)", licence: "CC BY 4.0 - Somanath, Thuvander & Hollberg 2024", where: "data/gapsim/ (37 neighbourhoods); tools/framtiden/build_portfolio_population.py → portfolioPopulation.json", url: "https://doi.org/10.5281/zenodo.10801935" },
  { name: "Boplats", what: "Today's rent of Poseidon's apartments advertised in Gothenburg's housing queue: address, rooms, size, floor, monthly rent. Only apartments that come up for rent are there.", when: "Scraped daily since May 2026", licence: "Public ads (boplats.se)", where: "boplats_apartments.db; tools/framtiden/build_portfolio_rents.py → portfolioRents.json", url: "https://boplats.se/" },
  { name: "SCB neighbourhood statistics", what: "The DeSO area each building stands in and its median and mean disposable income per person (the mean gives how incomes spread around the median).", when: "Income 2024; DeSO 2025 areas", licence: "SCB, CC0 1.0", where: "tools/framtiden/build_portfolio_social.py → portfolioSocial.json", url: "https://www.scb.se/" },
  { name: "Rent after renovation", what: "Swedish rules and measured rent increases after renovation (Boverket 2014:34, KTH 2020, the Swedish Union of Tenants 2022, University of Gothenburg 2023, Framtiden's negotiated increases).", when: "2014-2026", licence: "Public reports", where: "portfolio/rent.ts (sources beside each assumption)" },
];

type Block = { title: string; text: string; eqs: { eq: string; note?: string }[]; vars?: string };
const CALC: Block[] = [
  {
    title: "Energy class and expiring declarations",
    text: "The energy class is the one in the building's energy declaration. A declaration is valid for 10 years from its approval; the Expiring declarations view sorts them by when they run out.",
    eqs: [{ eq: "valid until = approval date + 10 years" }],
  },
  {
    title: "Primary energy number (the climate goal)",
    text: "Each declaration's delivered energy is recalculated with today's rules (Boverket BBR 29), so declarations made before 2019 - which state specific energy use - become comparable. Space heating is divided by the geographic factor; each carrier is weighted. Checked: this reproduces the declared figure of Poseidon's declarations made under the 2020 rules (median difference 1.6 kWh/m²). The goal is met when the figure is at most the goal.",
    eqs: [
      { eq: "PE = [ (DH_heat / F_geo + DH_hw) · w_DH + (EL_heat / F_geo + EL_hw + EL_prop) · w_EL + (FUEL / F_geo) · w_fuel ] / A_temp" },
      { eq: "meets the goal  ⇔  PE ≤ goal" },
    ],
    vars: "DH = district heating, EL = electricity, FUEL = other fuels, kWh a year; heat = space heating, hw = hot water, prop = the building's own electricity; F_geo = geographic factor; w = weighting factors (w_fuel = 0.6); A_temp = heated area, m². Declarations before 2019 give district heating as one figure: hot water is then the energy model's hot water per m² (at most 45 %), the rest is space heating.",
  },
  {
    title: "Energy model and calibration",
    text: "The building's heat loss is its envelope (area × U-value of each part) plus ventilation. It is scaled down so that 'change nothing' gives the declared space heating - free heat and real behaviour are absorbed in the factor k, which is never above 1.",
    eqs: [
      { eq: "H = Σ_parts A · U  +  H_vent · (1 − η_today)   [W/K]" },
      { eq: "H_vent = 0.42 · A_temp   [W/K]" },
      { eq: "k = min(1,  Q_heat,declared / (H · degree-days · 24 / 1000))" },
      { eq: "saved heat = min(0.9 · Q_heat,  k · ΔH · degree-days · 24 / 1000)" },
      { eq: "ΔH = Σ_renewed parts A · (U_today − U_new)  +  H_vent · η_new   (heat recovery)" },
    ],
    vars: "A = area of the part, m²; U = U-value, W/m²K; η = heat-recovery efficiency; 0.42 W/K per m² = 0.35 l/s·m² × 1.2 kJ/m³K. All heat is district heating: the saved heat is district heating first. Heat recovery adds fan electricity.",
  },
  {
    title: "Which parts to renew",
    text: "Each option renews one part, or a set of parts, to Boverket's U-value for renovations (BBR 9:92, editable). Walls, roof and ground floor use the renovation wizard's insulation build-ups from the Wikells register, sized to that U-value; windows the cheapest Sektionsdata unit at or below it. A part already as good is left alone. 'Cheapest set of parts to the goal' tries every combination of the parts (and heat recovery) per building and keeps the one that meets the goal for the least investment - or, if none does, the one that comes closest. For several buildings the goal is reached together: the area-weighted primary energy number of the group must be at most the goal. Each building's efficient sets of parts are listed and the measures that save the most primary energy (kWh/m² × m²) per krona are taken first, in whichever building they are, until the group reaches the goal.",
    eqs: [
      { eq: "investment = Σ_parts A · price per m²  (+ heat recovery: A_temp · price per m²)" },
      { eq: "embodied carbon = Σ_parts A · carbon per m² · (1 + replacements within the study period)" },
      { eq: "cost per kWh saved = investment / (energy saved a year · study period)" },
    ],
  },
  {
    title: "Money and carbon",
    text: "Savings are valued at today's prices. Net present value discounts the yearly saving over the study period and subtracts the investment and the replacements. Payback is the simple ratio.",
    eqs: [
      { eq: "payback = investment / energy cost saved a year" },
      { eq: "NPV = a(r, n) · saving a year − investment − Σ replacements / (1 + r)^year" },
      { eq: "a(r, n) = (1 − (1 + r)^−n) / r" },
      { eq: "carbon payback = embodied carbon / carbon saved a year" },
    ],
    vars: "r = discount rate (real), n = study period in years.",
  },
  {
    title: "Peak heating and the hourly curve",
    text: "Each building's peak heating today is its EPSM RC model's highest hour in the weather year. After the renovation it falls with the heat-loss coefficient. The hourly curve adds the buildings up hour by hour: space heating follows the weather file's outdoor temperature from 17 °C down to the coldest hour; hot water is spread evenly.",
    eqs: [
      { eq: "peak after = peak today · H_after / H_today" },
      { eq: "heat(h) = Σ_buildings peak · max(0, 17 − T_out(h)) / (17 − T_coldest)  +  hot water / 8760" },
    ],
  },
  {
    title: "Today's and future weather, and cooling",
    text: "The parts are chosen with today's weather (the goal is set today) and then tested with each future weather file. The EPSM RC model of every building is run with each weather file and seven envelopes (as today, each part renewed, heat recovery, everything). Space heating, the saving and the peak scale with the model's change; the cooling need comes straight from the model. The homes have no cooling, so the cooling need is heat the residents feel as overheating.",
    eqs: [
      { eq: "heat(weather) = heat today · Q_RC(weather, today's envelope) / Q_RC(today's weather, today's envelope)" },
      { eq: "saving(weather) = saving today · [Q_RC(w, base) − Q_RC(w, all)] / [Q_RC(today, base) − Q_RC(today, all)]" },
      { eq: "cooling after = C_RC(w, base) + Σ_renewed parts [C_RC(w, part) − C_RC(w, base)]" },
      { eq: "flag: cooling after − cooling today ≥ 25 % of today's  and  ≥ 2 kWh/m²" },
    ],
    vars: "Q_RC, C_RC = the model's yearly space heating and cooling need (kWh, cooling = heat to remove to keep indoors at most 25 °C).",
  },
  {
    title: "Rent and profitability",
    text: "Today's rent is the median rent per m² of the building's apartments advertised on Boplats (else Poseidon's average) times its living area. Swedish rents include heating and follow the utility value to the tenant, so energy measures alone normally give no rent increase; the increase per part is an editable assumption. The break-even rent increase is what the rent would have to rise by for the renovation to pay back.",
    eqs: [
      { eq: "rent a year = rent per m² · A_temp · living-area share" },
      { eq: "NPV with rent = NPV + a(r, n) · rent increase a year" },
      { eq: "break-even rent increase = max(0, −NPV / a(r, n)) / rent a year" },
      { eq: "rent in year Y = rent · (1 + general increase)^(Y − 2026)" },
      { eq: "rent as share of income = typical apartment's rent a year / median income per person in the area" },
    ],
  },
  {
    title: "Residents and affordability",
    text: "Each neighbourhood's synthetic apartment households (GAPSIM) are scaled to the building's apartments, so building figures are expected values. A household's yearly rent = rent per m² · its apartment size (the neighbourhood's sizes rescaled to the building's living area per apartment). Incomes in the building's DeSO area are taken as log-normal around the area's median, with the spread from its mean. A household is over the rent limit when its rent is more than the limit's share of its disposable income. Heat-vulnerable residents = aged 80+, children aged 0-5, and people aged 65-79 living alone.",
    eqs: [
      { eq: "households in type h = n_h,area · apartments / apartment households in the area" },
      { eq: "σ = √(2 · ln(mean / median))" },
      { eq: "P(over the limit) = Φ( (ln(rent / (limit · CU)) − ln(median)) / σ )" },
      { eq: "CU = 1 + 0.51 (second adult) + 0.60 · further adults + 0.52 (first child) + 0.42 · further children" },
      { eq: "households over the limit = Σ_h households in type h · P(over the limit)" },
    ],
    vars: "CU = SCB's consumption units; median, mean = equivalised disposable income per person in the DeSO area (SCB); Φ = the standard normal distribution; limit = 30 % by default (editable).",
  },
];

export default function Methods() {
  const t = useT();
  const A: [keyof Assumptions, string, string, number][] = [
    ["years", "Study period", "years", 1], ["rate", "Discount rate (real)", "%", 100],
    ["priceDh", "District heating price", "SEK per kWh", 1], ["priceEl", "Electricity price", "SEK per kWh", 1],
    ["co2Dh", "District heating carbon", "g CO₂e per kWh", 1000], ["co2El", "Electricity carbon", "g CO₂e per kWh", 1000],
    ["goal", "Goal: primary energy number per building", "kWh/m² a year", 1], ["fgeo", "Geographic adjustment factor", "", 1],
    ["wDh", "Weighting factor, district heating", "", 1], ["wEl", "Weighting factor, electricity", "", 1],
    ["degreeDays", "Heating degree-days", "°C·days", 1], ["ftxCostM2", "Heat-recovery ventilation, cost", "SEK per m² heated area", 1],
    ["ftxEff", "Heat-recovery efficiency", "%", 100], ["uWin", "Windows renewed to", "U-value, W/m²K", 1],
    ["uWall", "Walls renewed to", "U-value, W/m²K", 1], ["uRoof", "Roof renewed to", "U-value, W/m²K", 1],
    ["uFloor", "Ground floor renewed to", "U-value, W/m²K", 1], ["bigSek", "Flag a renovation above", "million SEK", 1e-6],
  ];
  const R: [keyof RentAssumptions, string, string, number][] = [
    ["win", "Rent increase for new windows", "%", 100], ["wall", "Rent increase for insulated walls", "%", 100],
    ["roof", "Rent increase for an insulated roof", "%", 100], ["floor", "Rent increase for an insulated ground floor", "%", 100],
    ["ftx", "Rent increase for ventilation with heat recovery", "%", 100], ["standard", "What if the standard is raised too", "%", 100],
    ["avgRent", "Rent where no apartment is advertised", "SEK per m² living area a year", 1], ["livingShare", "Living area as a share of heated area", "%", 100],
    ["growth", "General rent increase", "% a year", 100],
  ];
  const fmt = (v: number) => +v.toFixed(4);
  type SheetId = "data" | "calc" | "assume" | "log";
  const [sheet, setSheet] = useState<SheetId>("data");
  const [sel, setSel] = useState<{ ref: string; text: string } | null>(null);
  const COLS = "ABCDEFGHIJKLMNOP";

  // saved assumptions (what every page uses), the draft being edited here, and the change log
  const ver = useSavedVersion();
  const saved = useMemo(() => loadSaved(), [ver]);
  const log = useMemo(() => loadLog(), [ver]);
  const [draft, setDraft] = useState<Snapshot>(saved);
  useEffect(() => { setDraft(saved); }, [saved]);
  const orig = original();
  const unsaved = diff(saved, draft).length;
  const changedFromOrig = diff(orig, saved).length;
  const [msg, setMsg] = useState<string | null>(null);
  const doSave = (next: Snapshot, where: string, note: (n: number) => string) => { const n = save(next, where); setMsg(n ? note(n) : t("Nothing to save")); };
  const onSave = () => doSave(draft, "Methods and data", (n) => n === 1 ? t("Saved 1 change - every page now uses it") : t("Saved {n} changes - every page now uses them", { n }));
  const onReset = () => doSave(orig, "Methods and data - back to the original", (n) => t("Back to the original assumptions ({n} values)", { n }));
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); onSave(); } };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  });
  useEffect(() => { if (!msg) return; const h = window.setTimeout(() => setMsg(null), 4000); return () => window.clearTimeout(h); }, [msg]);

  // label, unit and display factor of every assumption, for the sheet and the log
  const META: Record<Part, Record<string, [string, string, number]>> = {
    a: Object.fromEntries(A.map(([k, l, u, f]) => [k, [l, u, f]])),
    ra: Object.fromEntries(R.map(([k, l, u, f]) => [k, [l, u, f]])),
  };
  const shown = (p: Part, k: string, v: number) => fmt(v * (META[p][k]?.[2] ?? 1));
  const when = (iso: string) => new Date(iso).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });

  // one sheet = header row + rows of cells; a cell can span rows (Excel's merged cells)
  type Cell = { v: string; cls?: string; span?: number; href?: string; input?: { part: Part; key: string }; act?: { label: string; run: () => void } } | null;
  const editRow = (part: Part, k: string, label: string, unit: string, src: string): Cell[] => {
    const o = (orig[part] as unknown as Record<string, number>)[k], s = (saved[part] as unknown as Record<string, number>)[k], d = (draft[part] as unknown as Record<string, number>)[k];
    const cls = Math.abs(d - s) > 1e-12 ? "num in dirty" : Math.abs(s - o) > 1e-12 ? "num in chg" : "num in";
    return [{ v: t(label) }, { v: String(shown(part, k, o)), cls: "num s" }, { v: String(shown(part, k, d)), cls, input: { part, key: k } }, { v: t(unit) }, { v: t(src), cls: "s" }];
  };
  const secRow = (v: string): Cell[] => [{ v, cls: "sec" }, ...Array.from({ length: 4 }, () => ({ v: "", cls: "sec" }))];
  const sheets: Record<SheetId, { name: string; head: string[]; widths: number[]; rows: Cell[][] }> = {
    data: {
      name: t("Data sources"), widths: [190, 420, 150, 210, 300, 190],
      head: [t("Source"), t("Used for"), t("Year"), t("Licence"), t("File in the project"), t("Link")],
      rows: DATA.map((d) => [{ v: t(d.name), cls: "b" }, { v: t(d.what) }, { v: t(d.when) }, { v: t(d.licence) }, { v: d.where, cls: "mono" },
        d.url ? { v: d.url.replace(/^https?:\/\//, "").replace(/\/$/, ""), href: d.url } : { v: "" }]),
    },
    calc: {
      name: t("Calculations"), widths: [170, 400, 420, 330],
      head: [t("Figure"), t("How it is calculated"), t("Equation"), t("Symbols")],
      rows: CALC.flatMap((c) => c.eqs.map((e, j): Cell[] => [
        j === 0 ? { v: t(c.title), cls: "b", span: c.eqs.length } : null,
        j === 0 ? { v: t(c.text), span: c.eqs.length } : null,
        { v: e.eq, cls: "eq" },
        j === 0 ? { v: c.vars ? t(c.vars) : "", cls: "s", span: c.eqs.length } : null,
      ])),
    },
    assume: {
      name: t("Assumptions"), widths: [300, 90, 100, 190, 470],
      head: [t("Assumption"), t("Original"), t("In use"), t("Unit"), t("Source of the original")],
      rows: [
        secRow(t("Energy, money and carbon")),
        ...A.map(([k, label, unit]) => editRow("a", k, label, unit, SOURCES[k])),
        secRow(t("Rent")),
        ...R.map(([k, label, unit]) => editRow("ra", k, label, unit, RENT_SOURCES[k])),
      ],
    },
    log: {
      name: t("Change log ({n})", { n: log.length }), widths: [130, 230, 300, 90, 90, 150],
      head: [t("When"), t("Where"), t("Assumption"), t("From"), t("To"), t("Go back")],
      rows: [
        ...log.flatMap((e, i) => e.changes.map((c, j): Cell[] => [
          j === 0 ? { v: when(e.at), span: e.changes.length, cls: i === 0 ? "b" : undefined } : null,
          j === 0 ? { v: t(e.where), span: e.changes.length } : null,
          { v: t(META[c.part][c.key]?.[0] ?? c.key) + (META[c.part][c.key]?.[1] ? `, ${t(META[c.part][c.key][1])}` : "") },
          { v: String(shown(c.part, c.key, c.from)), cls: "num s" },
          { v: String(shown(c.part, c.key, c.to)), cls: "num" },
          j === 0 ? (i === 0 ? { v: t("In use now"), cls: "s", span: e.changes.length }
            : { v: "", span: e.changes.length, act: { label: t("Go back to this"), run: () => doSave(e.after, `Methods and data - back to ${when(e.at)}`, () => t("Went back to the assumptions of {w}", { w: when(e.at) })) } }) : null,
        ])),
        [{ v: "", cls: "s" }, { v: t("Original assumptions"), cls: "b" }, { v: t("as the tool ships them"), cls: "s" }, { v: "" }, { v: "" },
          changedFromOrig ? { v: "", act: { label: t("Go back to this"), run: onReset } } : { v: t("In use now"), cls: "s" }],
      ],
    },
  };
  const sh = sheets[sheet];
  const padW = 1500 - sh.widths.reduce((x, y) => x + y, 0);
  const pad = Array.from({ length: padW > 0 ? Math.ceil(padW / 100) : 0 }, (_, i) => i);  // empty columns, as in a sheet
  const pick = (ref: string, text: string) => setSel({ ref, text });
  const intro = {
    data: t("Where every figure on the portfolio pages comes from. Click a cell to read it in full here."),
    calc: t("How each figure is calculated. Click a cell to read it in full here."),
    assume: t("Type a new value in the 'In use' column and save: the Climate goal page, its rent step and every figure on them then use it. Yellow = changed from the original; orange = not saved yet."),
    log: t("Every saved change, newest first, with where it was made. 'Go back to this' brings back the assumptions as they were right after that save - and is logged too, so nothing is lost."),
  }[sheet];
  const setVal = (part: Part, key: string, shownV: number) => {
    const f = META[part][key]?.[2] ?? 1;
    setDraft((d) => ({ ...d, [part]: { ...d[part], [key]: shownV / f } }));
  };

  return (
    <div className="xl-book">
      <div className="xl-ribbon">
        <button className="xl-rb primary" disabled={!unsaved} onClick={onSave} title="Ctrl+S"><Save size={14} /> {t("Save")}{unsaved ? ` (${unsaved})` : ""}</button>
        <button className="xl-rb" disabled={!unsaved} onClick={() => setDraft(saved)}><Undo2 size={14} /> {t("Discard changes")}</button>
        <button className="xl-rb" disabled={!changedFromOrig && !unsaved} onClick={onReset}><RotateCcw size={14} /> {t("Back to original assumptions")}</button>
        <button className="xl-rb" onClick={() => { setSheet("log"); setSel(null); }}><History size={14} /> {t("Change log")}</button>
        <span className="xl-sep" />
        <span className="xl-key"><i className="chg" /> {t("Changed from the original")} ({changedFromOrig})</span>
        <span className="xl-key"><i className="dirty" /> {t("Not saved yet")} ({unsaved})</span>
        {msg && <span className="xl-msg">{msg}</span>}
      </div>
      <div className="xl-fx">
        <span className="xl-name">{sel?.ref ?? "A1"}</span>
        <span className="xl-fxi">fx</span>
        <span className="xl-fxv">{sel?.text ?? intro}</span>
      </div>
      <div className="xl-scroll">
        <table className="xl-grid" style={{ width: `max(100%, ${40 + sh.widths.reduce((x, y) => x + y, 0) + pad.length * 100 + 60}px)` }}>
          <colgroup><col style={{ width: 40 }} />{sh.widths.map((w, i) => <col key={i} style={{ width: w }} />)}{pad.map((i) => <col key={`p${i}`} style={{ width: 100 }} />)}<col /></colgroup>
          <tbody>
            <tr className="xl-cols"><td className="xl-corner" />{sh.widths.map((_, i) => <td key={i} className={sel?.ref.startsWith(COLS[i]) ? "on" : undefined}>{COLS[i]}</td>)}{pad.map((i) => <td key={`p${i}`}>{COLS[sh.widths.length + i]}</td>)}<td>{COLS[sh.widths.length + pad.length]}</td></tr>
            <tr>
              <td className="xl-rn">1</td>
              {sh.head.map((h, i) => <td key={i} className={`xl-h${sel?.ref === `${COLS[i]}1` ? " sel" : ""}`} onClick={() => pick(`${COLS[i]}1`, h)}>{h}</td>)}{pad.map((i) => <td key={`p${i}`} />)}<td />
            </tr>
            {sh.rows.map((r, ri) => (
              <tr key={ri}>
                <td className={`xl-rn${sel && +sel.ref.replace(/^[A-Z]+/, "") === ri + 2 ? " on" : ""}`}>{ri + 2}</td>
                {r.map((c, ci) => {
                  if (!c) return null;
                  const ref = `${COLS[ci]}${ri + 2}`;
                  return (
                    <td key={ci} rowSpan={c.span} className={`${c.cls ?? ""}${sel?.ref === ref ? " sel" : ""}`} onClick={() => pick(ref, c.href ?? c.act?.label ?? c.v)}>
                      {c.input
                        ? <input type="number" step="any" value={c.v} onFocus={() => pick(ref, c.v)}
                            onChange={(e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v)) { setVal(c.input!.part, c.input!.key, v); pick(ref, e.target.value); } }}
                            onKeyDown={(e) => { if (e.key === "Enter") onSave(); if (e.key === "Escape") setDraft(saved); }} />
                        : c.act ? <button className="xl-cellbtn" onClick={c.act.run}><RotateCcw size={12} /> {c.act.label}</button>
                        : c.href ? <a href={c.href} target="_blank" rel="noreferrer">{c.v}</a> : c.v}
                    </td>
                  );
                })}
                {pad.map((i) => <td key={`p${i}`} />)}<td />
              </tr>
            ))}
            {Array.from({ length: 4 }, (_, i) => (
              <tr key={`e${i}`} className="xl-empty"><td className="xl-rn">{sh.rows.length + 2 + i}</td>{sh.widths.map((_, j) => <td key={j} />)}{pad.map((i) => <td key={`p${i}`} />)}<td /></tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="xl-tabs">
        {(Object.keys(sheets) as SheetId[]).map((k) => (
          <button key={k} className={sheet === k ? "on" : undefined} onClick={() => { setSheet(k); setSel(null); }}>
            {sheets[k].name}{k === "assume" && unsaved ? " •" : ""}
          </button>
        ))}
        <span className="xl-status">{t("Methods and data")} · {t("{n} rows", { n: sh.rows.length })}</span>
      </div>
    </div>
  );
}
