/* The section drawing under the 3D model (2026-12-03): what an architect expects
   from "Section" - the building cut through, with its walls, floor slabs, roof and
   ground slab, and three details to scale (A wall, B roof / attic floor, C ground
   slab) showing every layer of the chosen option with its thickness. At building
   scale a 13 mm board is a hairline, so the layers are read in the details. */
import { useT } from "@planner/i18n";
import type { NewDevBuilding } from "@planner/utils/newDevCalc";
import { NEW_LAYER_BY_ID, ASSEMBLY_PART_LABEL, type AssemblyLayerSpec, type AssemblyPart } from "@planner/utils/newDevAssemblies";
import { Section, Patterns } from "./AssemblyEditor";
import { fmt } from "./shared";

const INK = "#16211f", MUTED = "#5d6965";

export default function SectionDrawing({ building, widthM, layers, slab, optionName, onPick }: {
  building: NewDevBuilding; widthM: number; layers: Record<AssemblyPart, AssemblyLayerSpec[]>;
  slab: { thicknessM: number; color: string }; optionName: string; onPick: (p: AssemblyPart) => void;
}) {
  const t = useT();
  const floors = Math.max(1, Math.round(building.floors));
  const h = building.floorHeightM;
  const H = floors * h;
  const mr = building.model?.roof;
  const coldAttic = !!mr && !building.model?.includeAttic;
  const eave = mr ? Math.max(H, mr.z0) : H;
  const ridge = mr && mr.z1 > mr.z0 + 0.5 ? mr.z1 : null;
  const mm = (ls: AssemblyLayerSpec[]) => ls.reduce((a, l) => a + l.thicknessMm, 0);
  const wallT = mm(layers.wall) / 1000, roofT = mm(layers.roof) / 1000, slabT = mm(layers.floor) / 1000;

  // Overview: fit the cut width and the height into the drawing.
  const W = 560, Hpx = 300, pad = 34;
  const topM = (ridge ?? eave + roofT) + 0.6, botM = -slabT - 0.8;
  const s = Math.min((W - 2 * pad) / (widthM + 2), (Hpx - 2 * pad) / (topM - botM));
  const X = (x: number) => pad + (x + 1) * s;
  const Y = (z: number) => Hpx - pad - (z - botM) * s;
  const wt = Math.max(2, wallT * s);
  const callout = (x: number, y: number, label: string, part: AssemblyPart) => (
    <g style={{ cursor: "pointer" }} onClick={() => onPick(part)}>
      <circle cx={x} cy={y} r={15} fill="none" stroke="#b2432f" strokeWidth={1.5} strokeDasharray="3 2" />
      <circle cx={x + 19} cy={y - 19} r={8} fill="#b2432f" />
      <text x={x + 19} y={y - 15.5} fontSize="10" fontWeight="700" fill="#fff" textAnchor="middle">{label}</text>
    </g>
  );

  return (
    <div style={{ border: "1px solid var(--line)", borderRadius: 0, padding: 12, marginTop: 10, background: "#fff" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 8, flexWrap: "wrap" }}>
        <div style={{ fontSize: 13.5, fontWeight: 650 }}>{t("Section through {b}", { b: building.name })}</div>
        <div style={{ fontSize: 12, color: "var(--muted)" }}>{t("{o} · cut {w} m wide · {f} storeys · details A-C to scale below", { o: optionName, w: fmt(widthM, 1), f: floors })}</div>
      </div>
      <svg viewBox={`0 0 ${W} ${Hpx}`} style={{ width: "100%", maxWidth: 760, height: "auto", display: "block" }}>
        <Patterns />
        {/* ground */}
        <line x1={4} x2={W - 4} y1={Y(0)} y2={Y(0)} stroke={INK} strokeWidth={1.2} />
        <rect x={4} y={Y(0)} width={W - 8} height={Hpx - Y(0) - 4} fill="url(#h-air)" opacity={0.6} />
        {/* ground slab */}
        <rect x={X(0)} y={Y(0)} width={widthM * s} height={Math.max(2, slabT * s)} fill="#c9c6bd" stroke={INK} strokeWidth={0.8} />
        {/* walls, both cut sides */}
        <rect x={X(0)} y={Y(eave)} width={wt} height={eave * s} fill="#d9cdb4" stroke={INK} strokeWidth={0.8} />
        <rect x={X(widthM) - wt} y={Y(eave)} width={wt} height={eave * s} fill="#d9cdb4" stroke={INK} strokeWidth={0.8} />
        {/* floor slabs */}
        {Array.from({ length: floors - 1 }, (_, i) => (
          <rect key={i} x={X(0) + wt} y={Y((i + 1) * h)} width={widthM * s - 2 * wt} height={Math.max(1.5, slab.thicknessM * s)} fill={slab.color} stroke={INK} strokeWidth={0.5} />
        ))}
        {/* roof: the insulated layer on the top storey's ceiling under a cold attic, else the roof itself */}
        {coldAttic && (
          <rect x={X(0) + wt} y={Y(H)} width={widthM * s - 2 * wt} height={Math.max(2, roofT * s)} fill="#f2d36b" stroke={INK} strokeWidth={0.6} />
        )}
        {ridge ? (
          <polygon points={`${X(-0.4)},${Y(eave - 0.3)} ${X(widthM / 2)},${Y(ridge)} ${X(widthM + 0.4)},${Y(eave - 0.3)} ${X(widthM + 0.4)},${Y(eave - 0.05)} ${X(widthM / 2)},${Y(ridge) + Math.max(3, (coldAttic ? 0.22 : roofT) * s)} ${X(-0.4)},${Y(eave - 0.05)}`}
            fill={coldAttic ? "#3d4246" : "#c49a6c"} stroke={INK} strokeWidth={0.8} />
        ) : (
          <rect x={X(0)} y={Y(H) - Math.max(2, roofT * s)} width={widthM * s} height={Math.max(2, roofT * s)} fill="#c49a6c" stroke={INK} strokeWidth={0.8} />
        )}
        {/* levels */}
        {Array.from({ length: floors + 1 }, (_, i) => (
          <text key={i} x={X(widthM) + 10} y={Y(i * h) + 3} fontSize="9" fill={MUTED}>{`+${fmt(i * h, 1)}`}</text>
        ))}
        {ridge && <text x={X(widthM / 2)} y={Y(ridge) - 6} fontSize="9" textAnchor="middle" fill={MUTED}>{`+${fmt(ridge, 1)}`}</text>}
        {/* width dimension */}
        <line x1={X(0)} x2={X(widthM)} y1={Hpx - 10} y2={Hpx - 10} stroke={MUTED} strokeWidth={0.8} />
        <text x={X(widthM / 2)} y={Hpx - 13} fontSize="9" textAnchor="middle" fill={MUTED}>{`${fmt(widthM, 1)} m`}</text>
        {/* detail callouts */}
        {callout(X(0) + wt / 2, Y(h * 1.5), "A", "wall")}
        {callout(X(widthM * 0.3), Y(coldAttic ? H : eave), "B", "roof")}
        {callout(X(widthM * 0.15), Y(-slabT / 2), "C", "floor")}
      </svg>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12, marginTop: 10 }}>
        {(["wall", "roof", "floor"] as AssemblyPart[]).map((p, i) => (
          <div key={p} style={{ border: "1px solid var(--line)", padding: 8, cursor: "pointer" }} onClick={() => onPick(p)}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 6 }}>
              <span style={{ width: 18, height: 18, borderRadius: 99, background: "#b2432f", color: "#fff", fontSize: 11, fontWeight: 700, display: "grid", placeItems: "center" }}>
                {"ABC"[i]}</span>
              <span style={{ fontSize: 12.5, fontWeight: 650 }}>
                {p === "roof" && coldAttic ? t("Attic floor (cold attic above)") : t(ASSEMBLY_PART_LABEL[p])}</span>
              <span style={{ marginLeft: "auto", fontSize: 11.5, color: "var(--muted)" }}>{fmt(mm(layers[p]))} mm</span>
            </div>
            <Section layers={layers[p]} part={p} hover={null} setHover={() => {}}
              outside={p === "roof" ? t(coldAttic ? "Cold attic" : "Outside (top)") : p === "floor" ? t("Ground") : t("Outside")}
              inside={p === "roof" ? t("Inside (ceiling)") : p === "floor" ? t("Inside (floor)") : t("Inside")} />
            <ol style={{ margin: "6px 0 0", paddingLeft: 18, fontSize: 11.5, color: "var(--ink-2)", lineHeight: 1.55 }}>
              {layers[p].map((l, k) => {
                const m = NEW_LAYER_BY_ID[l.materialId];
                return (
                  <li key={k}>
                    <span style={{ display: "inline-block", width: 9, height: 9, background: m?.color, border: "1px solid rgba(0,0,0,0.25)", marginRight: 5, verticalAlign: "middle" }} />
                    {t(m?.label ?? l.materialId)}{l.studs ? ` ${p === "wall" ? t("between studs") : t("between joists")}` : ""} · {l.thicknessMm} mm
                  </li>
                );
              })}
            </ol>
          </div>
        ))}
      </div>
      <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 6 }}>
        {t("Outside layer first. Click a detail to edit that build-up. The overview is schematic (cut width, storeys, roof); the details are the option's layers to thickness.")}
      </div>
    </div>
  );
}
