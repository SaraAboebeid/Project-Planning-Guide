/* The building in 3D, BIM style (ported from Framtiden's renovation step,
   framtiden/src/renovation/BuildingBim3D.tsx, 2026-12-07; surroundings and the sun/climate
   overlays left out). Each outline of the building is built from its parts - walls, windows
   (per floor, from the energy model's glazed share), roof and ground floor - as separate objects
   the user can click. "Exploded" pulls the parts apart - roof up, façades out, floor down - with
   the renovation's added layers as their own shells between (the outside layer outermost).
   three.js. */
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { t as tr } from "../i18n";

export type BimPart = "Walls" | "Windows" | "Roof" | "Floor";
export interface BimBuilding {
  id: string; label: string; outline: [number, number][];   // [lon, lat]
  heightM: number; floors: number; windowShare: number;
  /** Midpoints [lon, lat] of walls shared with a neighbour: drawn plain grey, without windows. */
  shared?: [number, number][];
  color: Record<BimPart, string>;
}
/** An added layer, outside first in each list. */
export interface BimLayer { color: string; label: string }
type P = [number, number];

function toLocal(ring: [number, number][], lat0: number, lon0: number): P[] {
  const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;
  let pts: P[] = ring.map(([lon, lat]) => [(lon - lon0) * mx, (lat - lat0) * my]);
  if (pts.length > 1) { const a = pts[0]!, b = pts[pts.length - 1]!; if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01) pts = pts.slice(0, -1); }
  const area = pts.reduce((s, p, i) => { const q = pts[(i + 1) % pts.length]!; return s + p[0] * q[1] - q[0] * p[1]; }, 0);
  return area < 0 ? pts.reverse() : pts;                       // counter-clockwise
}
/** A quad between two plan points from z0 to z1, pushed `off` metres outwards. */
function quad(a: P, b: P, z0: number, z1: number, off = 0): number[] {
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const nx = (b[1] - a[1]) / L, ny = -(b[0] - a[0]) / L;      // outward normal of a CCW ring
  const A: P = [a[0] + nx * off, a[1] + ny * off], B: P = [b[0] + nx * off, b[1] + ny * off];
  const v = (p: P, z: number) => [p[0], z, -p[1]];
  return [...v(A, z0), ...v(B, z0), ...v(B, z1), ...v(A, z0), ...v(B, z1), ...v(A, z1)];
}
const geom = (pos: number[]) => { const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3)); g.computeVertexNormals(); return g; };
function cap(poly: P[], z: number) {
  const g = new THREE.ShapeGeometry(new THREE.Shape(poly.map(([x, y]) => new THREE.Vector2(x, y))));
  g.rotateX(-Math.PI / 2); g.translate(0, z, 0);
  return g;
}
function slab(poly: P[], z: number, t: number) {
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(poly.map(([x, y]) => new THREE.Vector2(x, y))), { depth: t, bevelEnabled: false });
  g.rotateX(-Math.PI / 2); g.translate(0, z, 0);
  return g;
}
const disposeGroup = (g: THREE.Group) => {
  g.traverse((o) => { const m = o as THREE.Mesh; m.geometry?.dispose?.(); const mat = m.material as THREE.Material | THREE.Material[] | undefined; if (Array.isArray(mat)) mat.forEach((x) => x.dispose()); else mat?.dispose?.(); });
  g.clear();
};

export default function BuildingBim3D({ buildings, onPick, picked, partLabel, explode = false, layers, sharedLabel }: {
  buildings: BimBuilding[]; onPick: (part: BimPart) => void; picked?: BimPart | null;
  /** The parts' names in the user's language (hover label). */
  partLabel?: Record<BimPart, string>;
  explode?: boolean;
  layers?: Partial<Record<"Walls" | "Roof" | "Floor", BimLayer[]>>;
  /** Hover label of a shared wall, in the user's language. */
  sharedLabel?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const three = useRef<{ renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; controls: OrbitControls; content: THREE.Group } | null>(null);
  const pickables = useRef<THREE.Mesh[]>([]);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const [noGl, setNoGl] = useState(false);
  const cb = useRef(onPick); cb.current = onPick;

  const origin = useMemo(() => {
    const pts = buildings.flatMap((b) => b.outline);
    if (!pts.length) return { lat0: 57.7, lon0: 11.97, radius: 60 };
    const lon0 = pts.reduce((s, p) => s + p[0], 0) / pts.length, lat0 = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const radius = Math.max(15, ...toLocal(pts, lat0, lon0).map(([x, y]) => Math.hypot(x, y)), ...buildings.map((b) => b.heightM));
    return { lat0, lon0, radius };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildings.map((b) => b.id).join("|")]);

  useEffect(() => {
    const el = host.current!;
    let renderer: THREE.WebGLRenderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true }); }
    catch { setNoGl(true); return; }
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    const size = () => [Math.max(50, el.clientWidth), Math.max(50, el.clientHeight)] as const;
    const [w0, h0] = size();
    renderer.setSize(w0, h0);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#e8eef0");
    scene.fog = new THREE.Fog("#e8eef0", 400, 1400);
    const camera = new THREE.PerspectiveCamera(38, w0 / h0, 0.5, 10000);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true; controls.maxPolarAngle = Math.PI / 2.02;
    scene.add(new THREE.HemisphereLight("#ffffff", "#c8c8c0", 1.2));
    const sun = new THREE.DirectionalLight("#fff6e8", 1.4); sun.position.set(-200, 300, 180); scene.add(sun);
    const ground = new THREE.Mesh(new THREE.CircleGeometry(4000, 48), new THREE.MeshStandardMaterial({ color: "#d9dcd4", roughness: 1 }));
    ground.rotateX(-Math.PI / 2); ground.position.y = -0.35; scene.add(ground);
    const content = new THREE.Group();
    scene.add(content);
    three.current = { renderer, scene, camera, controls, content };
    let raf = 0;
    const loop = () => { controls.update(); renderer.render(scene, camera); raf = requestAnimationFrame(loop); };
    loop();
    // the window can be resized or maximised: follow the host's size
    const ro = new ResizeObserver(() => { const [w, h] = size(); renderer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); });
    ro.observe(el);
    const ray = new THREE.Raycaster(), mouse = new THREE.Vector2();
    let down: { x: number; y: number } | null = null;
    const hit = (e: PointerEvent) => {
      const r = renderer.domElement.getBoundingClientRect();
      mouse.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
      ray.setFromCamera(mouse, camera);
      return ray.intersectObjects(pickables.current, false)[0]?.object as THREE.Mesh | undefined;
    };
    const onDown = (e: PointerEvent) => { down = { x: e.clientX, y: e.clientY }; };
    const onUp = (e: PointerEvent) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 4) { const m = hit(e); if (m) cb.current(m.userData.part as BimPart); }
      down = null;
    };
    const onMove = (e: PointerEvent) => {
      if (down) return;
      const m = hit(e); const r = renderer.domElement.getBoundingClientRect();
      setTip(m ? { x: e.clientX - r.left, y: e.clientY - r.top, text: m.userData.tip as string } : null);
      renderer.domElement.style.cursor = m ? "pointer" : "grab";
    };
    const onLeave = () => setTip(null);
    renderer.domElement.addEventListener("pointerdown", onDown);
    renderer.domElement.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("pointermove", onMove);
    renderer.domElement.addEventListener("pointerleave", onLeave);
    return () => {
      cancelAnimationFrame(raf); ro.disconnect(); controls.dispose(); disposeGroup(content); renderer.dispose();
      if (renderer.domElement.parentNode === el) el.removeChild(renderer.domElement);
      three.current = null;
    };
  }, []);

  useEffect(() => {
    const t = three.current; if (!t) return;
    // Far enough for the whole outline (long blocks too); exploded further out and a little
    // higher, so the separated parts and layers fit.
    const d = origin.radius * (explode ? 3.2 : 2.7);
    t.camera.position.set(d * 0.7, d * (explode ? 0.75 : 0.5), d * 0.9);
    t.controls.target.set(0, Math.min(8, origin.radius / 5), 0); t.controls.update();
  }, [origin, explode]);

  /* The building itself (exploded or not, with its added layers). */
  useEffect(() => {
    const t = three.current; if (!t) return;
    const g = t.content;
    disposeGroup(g); pickables.current = [];
    const { lat0, lon0, radius } = origin;
    const add = (geo: THREE.BufferGeometry, color: string, part: BimPart, tipText: string, opts: { transparent?: boolean; opacity?: number } = {}) => {
      const hot = picked === part;
      const mat = new THREE.MeshStandardMaterial({ color, roughness: part === "Windows" ? 0.25 : 0.85, metalness: part === "Windows" ? 0.1 : 0,
        side: THREE.DoubleSide, transparent: !!opts.transparent, opacity: opts.opacity ?? 1,
        emissive: hot ? new THREE.Color("#3a2a10") : new THREE.Color("#000000") });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.userData = { part, tip: tipText };
      g.add(mesh); pickables.current.push(mesh);
      if (part !== "Windows") g.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo, 25), new THREE.LineBasicMaterial({ color: hot ? "#000000" : "#5a5a5a", transparent: true, opacity: hot ? 1 : 0.45 })));
    };
    const E = explode ? Math.max(3, Math.min(10, radius * 0.22)) : 0, gap = 1.6;
    for (const b of buildings) {
      const poly = toLocal(b.outline, lat0, lon0);
      if (poly.length < 3) continue;
      const H = b.heightM, nF = Math.max(1, Math.round(b.floors)), fh = H / nF;
      const lbl = (p: BimPart) => `${b.label} · ${partLabel?.[p] ?? p}`;
      const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;
      const sharedPts: P[] = (b.shared ?? []).map(([lon, lat]) => [(lon - lon0) * mx, (lat - lat0) * my]);
      const isShared = (i: number) => {
        const a = poly[i]!, c = poly[(i + 1) % poly.length]!, m: P = [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2];
        return sharedPts.some((q) => Math.hypot(q[0] - m[0], q[1] - m[1]) < 1.2);
      };
      const wallPos: number[] = [], sharedPos: number[] = [];
      for (let i = 0; i < poly.length; i++) (isShared(i) ? sharedPos : wallPos).push(...quad(poly[i]!, poly[(i + 1) % poly.length]!, 0, H, E));
      if (wallPos.length) add(geom(wallPos), b.color.Walls, "Walls", lbl("Walls"));
      if (sharedPos.length) add(geom(sharedPos), "#7d7d7d", "Walls", `${b.label} · ${sharedLabel ?? "Shared wall"}`, { transparent: true, opacity: 0.35 });
      // windows: per façade and floor, a row of panes adding up to the glazed share
      const winPos: number[] = [];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!, c = poly[(i + 1) % poly.length]!;
        const L = Math.hypot(c[0] - a[0], c[1] - a[1]);
        if (L < 2.5 || isShared(i)) continue;            // no windows in a wall shared with the neighbour
        const n = Math.max(1, Math.floor(L / 3.4));
        const wh = Math.min(1.5, fh * 0.55);
        const ww = Math.min((L / n) * 0.8, (b.windowShare * L * fh) / (n * wh));
        if (ww < 0.3) continue;
        for (let f = 0; f < nF; f++) {
          const z0 = f * fh + (fh - wh) * 0.55;
          for (let k = 0; k < n; k++) {
            const mid = (k + 0.5) / n, half = ww / (2 * L);
            const p0: P = [a[0] + (c[0] - a[0]) * (mid - half), a[1] + (c[1] - a[1]) * (mid - half)];
            const p1: P = [a[0] + (c[0] - a[0]) * (mid + half), a[1] + (c[1] - a[1]) * (mid + half)];
            winPos.push(...quad(p0, p1, z0, z0 + wh, E + 0.06));
          }
        }
      }
      if (winPos.length) add(geom(winPos), b.color.Windows, "Windows", lbl("Windows"), { transparent: true, opacity: 0.9 });
      add(cap(poly, H + 0.02 + E), b.color.Roof, "Roof", lbl("Roof"));
      add(slab(poly, -0.3 - E, 0.3), b.color.Floor, "Floor", lbl("Floor"));
      if (explode && layers) {
        const wl = layers.Walls ?? [], rl = layers.Roof ?? [], fl = layers.Floor ?? [];
        wl.forEach((l, i) => {
          const off = E + (wl.length - i) * gap, pos: number[] = [];
          for (let k = 0; k < poly.length; k++) pos.push(...quad(poly[k]!, poly[(k + 1) % poly.length]!, 0, H, off));
          add(geom(pos), l.color, "Walls", `${lbl("Walls")} · ${l.label}`, { transparent: true, opacity: 0.88 });
        });
        rl.forEach((l, i) => add(slab(poly, H + E + (rl.length - i) * gap, 0.25), l.color, "Roof", `${lbl("Roof")} · ${l.label}`));
        fl.forEach((l, i) => add(slab(poly, -0.3 - E - (fl.length - i) * gap, 0.25), l.color, "Floor", `${lbl("Floor")} · ${l.label}`));
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildings, origin, picked, explode, JSON.stringify(layers)]);

  return (
    <div ref={host} style={{ position: "relative", width: "100%", height: "100%", minHeight: 200 }}>
      {noGl && <div className="hint" style={{ position: "absolute", inset: 8 }}>{tr("3D is not available in this browser.")}</div>}
      {tip && <div style={{ position: "absolute", left: tip.x + 12, top: tip.y + 10, background: "var(--tooltip)", border: "1px solid #000", fontSize: 11, padding: "2px 5px", pointerEvents: "none", zIndex: 5, whiteSpace: "nowrap" }}>{tip.text}</div>}
    </div>
  );
}
