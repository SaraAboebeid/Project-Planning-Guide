/* The renovation area in 3D (2026-12-04): the project's buildings extruded to their
   height (gabled where the model gives a roof pitch), coloured by energy use; the
   surroundings (neighbouring buildings and trees) as a pale ghost; for an area model also
   the school, centre, green areas and the planned new buildings. Orbit with the mouse;
   click a building to include it in the plan or leave it out. three.js, like the
   new-development 3D view. */
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { Surroundings } from "../newdev/Building3D";

type P = [number, number];
export interface Area3DBuilding {
  id: string; label: string; outline: [number, number][];
  heightM: number; roofPitchDeg: number | null; color: string; included: boolean;
}
export interface Area3DSite { kind: string; outline: [number, number][]; heightM: number | null }

const SITE_COLOR: Record<string, string> = { school: "#d9d5cc", preschool: "#d9d5cc", commercial: "#d9d5cc", mixed_use: "#d9d5cc" };
const NEW_COLOR = "#2a78d6";
const GROUND = "#efede6";

function toLocal(ring: [number, number][], lat0: number, lon0: number): P[] {
  const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;
  let pts: P[] = ring.map(([lon, lat]) => [(lon - lon0) * mx, (lat - lat0) * my]);
  if (pts.length > 1) { const a = pts[0]!, b = pts[pts.length - 1]!; if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01) pts = pts.slice(0, -1); }
  // counter-clockwise, as three.js shapes expect
  const area = pts.reduce((s, p, i) => { const q = pts[(i + 1) % pts.length]!; return s + p[0] * q[1] - q[0] * p[1]; }, 0);
  return area < 0 ? pts.reverse() : pts;
}

const flat = (g: THREE.BufferGeometry) => (g.index ? g : g);

function extrude(poly: P[], base: number, h: number): THREE.BufferGeometry {
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(poly.map(([x, y]) => new THREE.Vector2(x, y))), { depth: h, bevelEnabled: false });
  g.rotateX(-Math.PI / 2);
  g.translate(0, base, 0);
  return g;
}

/** A gable roof on a (near-)rectangular plan: ridge along the long side. Null when the plan isn't 4 corners. */
function gable(poly: P[], eave: number, pitchDeg: number): THREE.BufferGeometry | null {
  if (poly.length !== 4) return null;
  const [a, b, c, d] = poly as [P, P, P, P];
  const len = (p: P, q: P) => Math.hypot(q[0] - p[0], q[1] - p[1]);
  // long sides a-b / c-d, or b-c / d-a
  const [p0, p1, p2, p3] = len(a, b) >= len(b, c) ? [a, b, c, d] : [b, c, d, a];
  const half = len(p1, p2) / 2;
  const rise = half * Math.tan((pitchDeg * Math.PI) / 180);
  const mid = (p: P, q: P): P => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const r0 = mid(p0, p3), r1 = mid(p1, p2);            // ridge ends (over the short sides)
  const v = (p: P, y: number) => [p[0], y, -p[1]];      // plan (x, north) -> three (x, up, -z)
  const tri = (...pts: number[][]) => pts.flat();
  const pos = [
    ...tri(v(p0, eave), v(p1, eave), v(r1, eave + rise)), ...tri(v(p0, eave), v(r1, eave + rise), v(r0, eave + rise)),   // slope 1
    ...tri(v(p2, eave), v(p3, eave), v(r0, eave + rise)), ...tri(v(p2, eave), v(r0, eave + rise), v(r1, eave + rise)),   // slope 2
    ...tri(v(p1, eave), v(p2, eave), v(r1, eave + rise)), ...tri(v(p3, eave), v(p0, eave), v(r0, eave + rise)),          // gables
  ];
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

export default function Area3D({ buildings, site = [], surroundings, onToggle, focus, onFocus, height = 620 }: {
  buildings: Area3DBuilding[]; site?: Area3DSite[]; surroundings?: Surroundings | null;
  onToggle?: (id: string) => void; focus?: string | null; onFocus?: (id: string | null) => void; height?: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const three = useRef<{ renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; controls: OrbitControls; content: THREE.Group } | null>(null);
  const pickables = useRef<THREE.Mesh[]>([]);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const cb = useRef({ onToggle, onFocus });
  cb.current = { onToggle, onFocus };

  // Local origin: the centre of the project's buildings (fixed per set, so the camera stays put).
  const origin = useMemo(() => {
    const pts = buildings.flatMap((b) => b.outline);
    if (!pts.length) return { lat0: 57.7089, lon0: 11.9746, radius: 200 };
    const lon0 = pts.reduce((s, p) => s + p[0], 0) / pts.length, lat0 = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    const loc = toLocal(pts, lat0, lon0);
    const radius = Math.max(80, ...loc.map(([x, y]) => Math.hypot(x, y)));
    return { lat0, lon0, radius };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buildings.map((b) => b.id).join("|")]);

  // Renderer, camera, lights - once.
  useEffect(() => {
    const el = host.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    renderer.setSize(el.clientWidth, height);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color("#f6f5f1");
    scene.fog = new THREE.Fog("#f6f5f1", 900, 2600);   // the ground fades into the sky, no hard horizon
    const camera = new THREE.PerspectiveCamera(40, el.clientWidth / height, 1, 20000);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.maxPolarAngle = Math.PI / 2.05;
    scene.add(new THREE.HemisphereLight("#ffffff", "#d8d3c4", 1.15));
    const sun = new THREE.DirectionalLight("#fff6e8", 1.6);
    sun.position.set(-300, 420, 260);   // afternoon sun from the south-west
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const s = 700; Object.assign(sun.shadow.camera, { left: -s, right: s, top: s, bottom: -s, near: 10, far: 2000 });
    scene.add(sun);
    const content = new THREE.Group();
    scene.add(content);
    three.current = { renderer, scene, camera, controls, content };

    let raf = 0;
    const loop = () => { controls.update(); renderer.render(scene, camera); raf = requestAnimationFrame(loop); };
    loop();
    const onResize = () => { const w = el.clientWidth; renderer.setSize(w, height); camera.aspect = w / height; camera.updateProjectionMatrix(); };
    window.addEventListener("resize", onResize);

    // Click (not drag) toggles a building; hover shows its name.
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
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 4) {
        const m = hit(e);
        if (m?.userData.id) cb.current.onToggle?.(m.userData.id as string);
      }
      down = null;
    };
    const onMove = (e: PointerEvent) => {
      if (down) return;
      const m = hit(e);
      const r = renderer.domElement.getBoundingClientRect();
      setTip(m ? { x: e.clientX - r.left, y: e.clientY - r.top, text: m.userData.label as string } : null);
      cb.current.onFocus?.(m ? (m.userData.id as string) : null);
      renderer.domElement.style.cursor = m ? "pointer" : "grab";
    };
    const onLeave = () => { setTip(null); cb.current.onFocus?.(null); };
    renderer.domElement.addEventListener("pointerdown", onDown);
    renderer.domElement.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("pointermove", onMove);
    renderer.domElement.addEventListener("pointerleave", onLeave);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
      controls.dispose(); renderer.dispose();
      el.removeChild(renderer.domElement);
      three.current = null;
    };
  }, [height]);

  // Camera: look at the buildings from the south-east, once per building set.
  useEffect(() => {
    const t = three.current; if (!t) return;
    const d = origin.radius * 1.65;
    t.camera.position.set(d * 0.5, d * 0.6, d * 0.8);
    t.controls.target.set(0, 0, 0);
    t.controls.update();
  }, [origin]);

  // Content: rebuilt when the buildings, their colours or the surroundings change.
  useEffect(() => {
    const t = three.current; if (!t) return;
    const { lat0, lon0, radius } = origin;
    const g = t.content;
    g.children.forEach((o) => o.traverse((x) => { const m = x as THREE.Mesh; m.geometry?.dispose?.(); }));
    g.clear();
    pickables.current = [];

    const ground = new THREE.Mesh(new THREE.CircleGeometry(radius * 12, 64), new THREE.MeshStandardMaterial({ color: GROUND, roughness: 1 }));
    ground.rotateX(-Math.PI / 2); ground.receiveShadow = true; g.add(ground);

    // green areas (flat)
    const greens = site.filter((s) => s.kind === "green").map((s) => toLocal(s.outline, lat0, lon0)).filter((p) => p.length >= 3)
      .map((p) => { const geo = new THREE.ShapeGeometry(new THREE.Shape(p.map(([x, y]) => new THREE.Vector2(x, y)))); geo.rotateX(-Math.PI / 2); geo.translate(0, 0.05, 0); return flat(geo); });
    if (greens.length) { const m = mergeGeometries(greens, false); if (m) { const mesh = new THREE.Mesh(m, new THREE.MeshStandardMaterial({ color: "#cfe3c8", roughness: 1 })); mesh.receiveShadow = true; g.add(mesh); } }

    // surroundings: ghost buildings + trees
    if (surroundings) {
      const geos = surroundings.buildings.map((b) => toLocal(b.ring, lat0, lon0)).map((p, i) => (p.length >= 3 ? flat(extrude(p, 0, surroundings.buildings[i]!.heightM)) : null)).filter((x): x is THREE.BufferGeometry => !!x);
      if (geos.length) { const m = mergeGeometries(geos, false); if (m) { const mesh = new THREE.Mesh(m, new THREE.MeshStandardMaterial({ color: "#f4f2ec", transparent: true, opacity: 0.85, roughness: 1 })); mesh.castShadow = true; g.add(mesh); } }
      const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;
      const crowns = surroundings.trees.slice(0, 3000).map((tr) => {
        const s = new THREE.SphereGeometry(Math.max(1.5, tr.crown / 2), 7, 5);
        s.translate((tr.lon - lon0) * mx, Math.max(3, tr.h - tr.crown / 2), -(tr.lat - lat0) * my);
        return flat(s);
      });
      if (crowns.length) { const m = mergeGeometries(crowns, false); if (m) { const mesh = new THREE.Mesh(m, new THREE.MeshStandardMaterial({ color: "#a9c79c", transparent: true, opacity: 0.75, roughness: 1 })); mesh.castShadow = true; g.add(mesh); } }
    }

    // area-model site buildings (school, centre …) and the planned new buildings
    for (const s of site) {
      if (s.kind === "green") continue;
      const p = toLocal(s.outline, lat0, lon0); if (p.length < 3) continue;
      const isNew = s.kind === "new_building";
      const mesh = new THREE.Mesh(extrude(p, 0, s.heightM ?? (isNew ? 11 : 6)),
        new THREE.MeshStandardMaterial({ color: isNew ? NEW_COLOR : (SITE_COLOR[s.kind] ?? "#d9d5cc"), transparent: isNew, opacity: isNew ? 0.35 : 1, roughness: 0.9 }));
      mesh.castShadow = !isNew; mesh.receiveShadow = true;
      g.add(mesh);
      if (isNew) g.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry), new THREE.LineBasicMaterial({ color: NEW_COLOR })));
    }

    // the project's buildings
    for (const b of buildings) {
      const p = toLocal(b.outline, lat0, lon0); if (p.length < 3) continue;
      const hot = focus === b.id;
      const col = new THREE.Color(b.included ? b.color : "#e3e0d8");
      const mat = new THREE.MeshStandardMaterial({ color: col, roughness: 0.85, emissive: hot ? new THREE.Color("#3a2a10") : new THREE.Color("#000000"),
        transparent: !b.included, opacity: b.included ? 1 : 0.7 });
      const walls = new THREE.Mesh(extrude(p, 0, b.heightM), mat);
      walls.castShadow = true; walls.receiveShadow = true;
      walls.userData = { id: b.id, label: b.label };
      g.add(walls); pickables.current.push(walls);
      g.add(new THREE.LineSegments(new THREE.EdgesGeometry(walls.geometry, 20), new THREE.LineBasicMaterial({ color: hot ? "#16211f" : "#6b5a44", transparent: true, opacity: hot ? 1 : 0.5 })));
      const roofGeo = b.roofPitchDeg ? gable(p, b.heightM, b.roofPitchDeg) : null;
      if (roofGeo) {
        const roof = new THREE.Mesh(roofGeo, new THREE.MeshStandardMaterial({ color: b.included ? "#6f625a" : "#cfcbc2", roughness: 0.9, side: THREE.DoubleSide }));
        roof.castShadow = true; roof.userData = { id: b.id, label: b.label };
        g.add(roof); pickables.current.push(roof);
      }
    }
  }, [buildings, site, surroundings, focus, origin]);

  return (
    <div ref={host} style={{ position: "relative", width: "100%", height }}>
      {tip && (
        <div style={{ position: "absolute", left: tip.x + 12, top: tip.y + 10, background: "rgba(22,33,31,0.9)", color: "#fff", fontSize: 12, padding: "5px 8px", pointerEvents: "none", whiteSpace: "pre-line", zIndex: 5 }}>
          {tip.text}
        </div>
      )}
    </div>
  );
}
