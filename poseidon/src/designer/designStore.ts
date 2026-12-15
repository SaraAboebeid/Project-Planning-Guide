/* What the Measures designer saves, shared by every window (2026-12-10).

   - The user's own measures (a layer build-up, or a register window at a module size that is not
     the catalogue's reference size) are kept in the backend setting "designer-builds" as complete
     Measure objects, so the Wizard, the optimiser and the report find them after a reload even
     before the Wikells register has loaded. catalogue.ts lists them (designMeasures()).
     Only the ones some building uses are kept.
   - "Use for this building" writes that building's choices into the Wizard's setting "measures"
     and tells an open Wizard window (onChoicesSaved), so the Measures table updates at once. */
import type { Measure } from "../catalogue";
import { bumpCatalogue } from "../catalogueStore";
import { getSetting, putSetting } from "../stockStore";
import { activeScenario, scenarios, setScenarioChoices } from "../scenarios";

export const DESIGNS_KEY = "designer-builds";
export type Choices = Record<string, Partial<Record<string, string>>>;

let designs: Record<string, Measure> = {};
export const designMeasures = (): Measure[] => Object.values(designs);

let started = false;
/** Load the saved designs once; the catalogue rebuilds when they arrive. */
export function loadDesigns() {
  if (started) return;
  started = true;
  void getSetting<Record<string, Measure>>(DESIGNS_KEY).then((v) => {
    if (v && typeof v === "object") { designs = { ...v, ...designs }; bumpCatalogue(); }
  });
}

const listeners = new Set<(c: Choices) => void>();
/** The Wizard listens: the designer saved new choices. */
export function onChoicesSaved(l: (c: Choices) => void) { listeners.add(l); return () => { listeners.delete(l); }; }

/** Save the designer's choices (part → measure code, "Heating" → system id) for one building,
 *  registering the measures it made. Returns the saved choices of every building. */
export function applyDesign(rowId: string, parts: Partial<Record<string, string>>, made: Measure[], to: SaveTo = "open"): Promise<Choices> {
  return applyDesigns({ [rowId]: parts }, made, to);
}
/** Where a design is saved: "open" = the scenario open in the Wizard (the plan when none is), "plan" = always the plan
 *  (the plan's editor next to a scenario's, 2026-12-15). */
export type SaveTo = "open" | "plan";

/** The same for several buildings in ONE save ("Copy to other buildings…", 2026-12-14): each
 *  building's listed parts are replaced, its other parts stay as they are. */
export async function applyDesigns(byRow: Choices, made: Measure[], to: SaveTo = "open"): Promise<Choices> {
  for (const m of made) designs[m.code] = m;
  bumpCatalogue();
  const cur = (await getSetting<Choices>("measures")) ?? {};
  // a scenario is open in the Wizard: the design goes into that scenario, the plan stays as it is
  const scen = to === "plan" ? null : activeScenario();
  let next: Choices = cur;
  if (scen) setScenarioChoices(scen.id, byRow, cur);
  else {
    next = { ...cur };
    for (const [id, parts] of Object.entries(byRow)) next[id] = { ...(cur[id] ?? {}), ...parts };
    await putSetting("measures", next);
  }
  const used = new Set([next, ...scenarios().map((x) => x.changes)].flatMap((ch) => Object.values(ch).flatMap((c) => Object.values(c ?? {}))));
  designs = Object.fromEntries(Object.entries(designs).filter(([code]) => used.has(code)));
  await putSetting(DESIGNS_KEY, designs);
  bumpCatalogue();
  listeners.forEach((l) => l(next));
  return next;
}
