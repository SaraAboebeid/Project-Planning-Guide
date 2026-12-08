/* An energy class as a coloured letter (the letter is always there, not just the colour). */
import { CLASS_COLOR, NO_CLASS } from "./portfolioData";

/** Dark text on the light classes (C, D, E), white on the rest. */
const classInk = (c: string | null) => (c && "CDE".includes(c) ? "#282725" : "#fff");

export default function ClassBadge({ c, title }: { c: string | null; title?: string }) {
  return (
    <span className="ft-pf-class" title={title} style={{ background: c ? CLASS_COLOR[c] : NO_CLASS, color: classInk(c) }}>{c ?? "–"}</span>
  );
}
