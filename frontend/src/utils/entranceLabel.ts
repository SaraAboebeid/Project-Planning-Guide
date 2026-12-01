/* One label for a building that has several entrances.

   A Swedish energy certificate covers a whole building and lists every entrance
   (all_addresses: "Antenngatan 37C | Antenngatan 37D | Antenngatan 37E | Antenngatan 37F").
   Where entrances have their own certificates they are separate buildings in the
   data, so each row already is the finest level there is data for; the label only
   has to say which entrances the row covers:
     37C, 37D, 37E, 37F            → "Antenngatan 37C–F"
     37A, 37C                      → "Antenngatan 37A, 37C"
     80, 84                        → "Mandolingatan 80, 84"
     Kungsgatan 4 + Ingenjörsg. 9  → "Ingenjörsgatan 9, Kungsgatan 4"  (main address first) */

const ENTRANCE = /^(.*?)\s*(\d+)\s*([A-Za-zÅÄÖåäö]?)$/;
const ABC = "ABCDEFGHIJKLMNOPQRSTUVWXYZÅÄÖ";

export function entranceLabel(address: string | null | undefined, allAddresses: string | null | undefined): string {
  const main = (address ?? "").trim();
  const list = (allAddresses ?? "").split("|").map((s) => s.trim()).filter(Boolean);
  const seen = new Set<string>();
  const all = [main, ...list].filter((a) => {
    const k = a.toLocaleLowerCase("sv");
    if (!a || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (all.length <= 1) return main;

  // street → number → letters, in first-seen street order (main address first)
  const streets = new Map<string, { name: string; nums: Map<number, Set<string>> }>();
  const other: string[] = [];
  for (const a of all) {
    const m = ENTRANCE.exec(a);
    if (!m || !m[1]) { other.push(a); continue; }
    const key = m[1].toLocaleLowerCase("sv");
    const s = streets.get(key) ?? { name: m[1], nums: new Map() };
    streets.set(key, s);
    const n = Number(m[2]);
    const letters = s.nums.get(n) ?? new Set<string>();
    letters.add((m[3] ?? "").toLocaleUpperCase("sv"));
    s.nums.set(n, letters);
  }

  const parts: string[] = [];
  for (const { name, nums } of streets.values()) {
    const items: string[] = [];
    // Bare numbers in a run of 3+ on one side of the street (step 2) or
    // consecutive (step 1) collapse: 1, 3, 5 … 31 → "1–31".
    const bare = [...nums.keys()].filter((n) => nums.get(n)!.has("")).sort((a, b) => a - b);
    const inRun = new Set<number>();
    const runs: [number, number][] = [];
    for (let i = 0; i < bare.length;) {
      const step = i + 1 < bare.length ? bare[i + 1]! - bare[i]! : 0;
      let j = i;
      if (step === 1 || step === 2) while (j + 1 < bare.length && bare[j + 1]! - bare[j]! === step) j++;
      if (j - i >= 2) { runs.push([bare[i]!, bare[j]!]); for (let k = i; k <= j; k++) inRun.add(bare[k]!); }
      i = j > i ? j + 1 : i + 1;
    }
    for (const n of [...nums.keys()].sort((a, b) => a - b)) {
      const letters = [...nums.get(n)!];
      const run = runs.find(([a]) => a === n);
      if (run) items.push(`${run[0]}–${run[1]}`);
      else if (letters.includes("") && !inRun.has(n)) items.push(String(n));
      const sorted = letters.filter(Boolean).sort((a, b) => ABC.indexOf(a) - ABC.indexOf(b));
      // consecutive letters collapse to a run: A, B, C → "37A–C"
      for (let i = 0; i < sorted.length;) {
        let j = i;
        while (j + 1 < sorted.length && ABC.indexOf(sorted[j + 1]!) === ABC.indexOf(sorted[j]!) + 1) j++;
        items.push(j > i ? `${n}${sorted[i]}–${sorted[j]}` : `${n}${sorted[i]}`);
        i = j + 1;
      }
    }
    parts.push(`${name} ${items.join(", ")}`);
  }
  return [...parts, ...other].join(", ");
}
