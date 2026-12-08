/* The planned buildings in 3D, built from the design option's layers
   (2026-12-02). Every wall is its real build-up: one band per layer at its real
   thickness, mitred at the corners, with window openings cut through it so the
   reveals show the layers. Roof and ground slab are stacked the same way.
   A section or plan cut slices through everything, like a Revit section box.
   Plain three.js (no React renderer): the model is rebuilt when an input changes. */
import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { NewDevBuilding, NewDevPlacement } from "@planner/utils/newDevCalc";
import { placeLocal } from "../placement";
import type { SunPos } from "./sun";
import { placed, roofSlopes, slopeCover, slopeTilt } from "./pvLayout";
import { NEW_LAYER_BY_ID, type AssemblyLayerSpec, type AssemblyPart } from "@planner/utils/newDevAssemblies";

export type ColorMode = "material" | "u" | "carbon";
export type CutMode = "none" | "section" | "plan";

type P = [number, number];   // x east, y north (m)

export interface Building3DProps {
  buildings: NewDevBuilding[];
  /** Where hand-placed design models sit: needed to draw their roofs, dormers and balconies. */
  placements?: Record<string, NewDevPlacement>;
  layers: Record<AssemblyPart, AssemblyLayerSpec[]>;
  /** Glazed share of the wall per compass direction ("north" …), or one number. */
  glazing: (b: NewDevBuilding) => Record<string, number> | number;
  /** Intermediate floor slab: thickness (m) and colour. */
  slab: { thicknessM: number; color: string };
  colorMode: ColorMode;
  /** Per part, the colour shown in the U-value and carbon modes. */
  partColor: Record<AssemblyPart, string>;
  cut: CutMode;
  /** 0–1 along the site (section) or up the building (plan). */
  cutPos: number;
  /** Turn the section cut 90°. */
  cutAcross: boolean;
  selectedPart: AssemblyPart;
  onPick: (part: AssemblyPart) => void;
  /** Reports the building a section cut passes through (null when there is none). */
  onSection?: (hit: SectionHit | null) => void;
  /** Existing buildings and trees around the site, drawn translucent white. */
  surroundings?: Surroundings | null;
  /** The sun at a chosen date and hour (light, shadows, the sun drawn) and its path that day. */
  sun?: SunPos | null;
  sunPath?: SunPos[];
  height?: number;
}

/* ── Plan geometry ─────────────────────────────────────────────────────────── */
function clean(ring: [number, number][], lat0: number, lon0: number): P[] {
  const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;
  let pts: P[] = ring.map(([lon, lat]) => [(lon - lon0) * mx, (lat - lat0) * my]);
  if (pts.length > 1) { const a = pts[0]!, b = pts[pts.length - 1]!; if (Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.01) pts = pts.slice(0, -1); }
  // Drop repeated and (nearly) straight-through points.
  const out: P[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[(i - 1 + pts.length) % pts.length]!, b = pts[i]!, c = pts[(i + 1) % pts.length]!;
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 0.05) continue;
    if (Math.abs(cross) < 1e-3 * Math.hypot(b[0] - a[0], b[1] - a[1]) * Math.hypot(c[0] - b[0], c[1] - b[1])) continue;
    out.push(b);
  }
  let area = 0;
  for (let i = 0; i < out.length; i++) { const a = out[i]!, b = out[(i + 1) % out.length]!; area += a[0] * b[1] - b[0] * a[1]; }
  return area < 0 ? out.reverse() : out;   // counter-clockwise: the inside is on the left of every edge
}
const inward = (a: P, b: P): P => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [-(b[1] - a[1]) / l, (b[0] - a[0]) / l]; };
/** Vertex `i` moved `d` metres inward along the mitre. */
function mitre(poly: P[], i: number, d: number): P {
  const n = poly.length, p = poly[i]!;
  const n1 = inward(poly[(i - 1 + n) % n]!, p), n2 = inward(p, poly[(i + 1) % n]!);
  const dot = Math.max(-0.8, n1[0] * n2[0] + n1[1] * n2[1]);
  return [p[0] + (d * (n1[0] + n2[0])) / (1 + dot), p[1] + (d * (n1[1] + n2[1])) / (1 + dot)];
}
const offsetPoly = (poly: P[], d: number) => poly.map((_, i) => mitre(poly, i, d));

/* ── Mesh building: triangles grouped per (part, material) ─────────────────── */
class Bucket {
  pos: number[] = [];
  quad(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3) {
    for (const v of [a, b, c, a, c, d]) this.pos.push(v.x, v.y, v.z);
  }
  /** A prism over plan quad (o0, o1, i1, i0) from y0 to y1. */
  prism(o0: P, o1: P, i1: P, i0: P, y0: number, y1: number) {
    const V = (p: P, y: number) => new THREE.Vector3(p[0], y, -p[1]);
    const [a0, a1, b1, b0] = [V(o0, y0), V(o1, y0), V(i1, y0), V(i0, y0)];
    const [c0, c1, d1, d0] = [V(o0, y1), V(o1, y1), V(i1, y1), V(i0, y1)];
    this.quad(a0, a1, c1, c0); this.quad(b1, b0, d0, d1);   // outer, inner face
    this.quad(b0, a0, c0, d0); this.quad(a1, b1, d1, c1);   // ends
    this.quad(c0, c1, d1, d0); this.quad(a0, b0, b1, a1);   // top, bottom
  }
  /** Like prism, but the top may slope: y1 at o0/i0, y1b at o1/i1 (a gable wall under a pitched roof). */
  prismSloped(o0: P, o1: P, i1: P, i0: P, y0: number, top: (p: P) => number) {
    const V = (p: P, y: number) => new THREE.Vector3(p[0], y, -p[1]);
    const [a0, a1, b1, b0] = [V(o0, y0), V(o1, y0), V(i1, y0), V(i0, y0)];
    const [c0, c1, d1, d0] = [V(o0, top(o0)), V(o1, top(o1)), V(i1, top(i1)), V(i0, top(i0))];
    this.quad(a0, a1, c1, c0); this.quad(b1, b0, d0, d1);
    this.quad(b0, a0, c0, d0); this.quad(a1, b1, d1, c1);
    this.quad(c0, c1, d1, d0); this.quad(a0, b0, b1, a1);
  }
  /** A hexahedron from four bottom and four top corners (same order). */
  hexa(b: THREE.Vector3[], t: THREE.Vector3[]) {
    const [b0, b1, b2, b3] = b as [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3];
    const [t0, t1, t2, t3] = t as [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3];
    this.quad(b0, b1, t1, t0); this.quad(b1, b2, t2, t1); this.quad(b2, b3, t3, t2); this.quad(b3, b0, t0, t3);
    this.quad(t0, t1, t2, t3); this.quad(b3, b2, b1, b0);
  }
  /** A convex polygon extruded from per-corner bottom to per-corner top heights. */
  polyPrism(pts: P[], yb: number[], yt: number[]) {
    const V = (p: P, y: number) => new THREE.Vector3(p[0], y, -p[1]);
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      this.quad(V(pts[i]!, yb[i]!), V(pts[j]!, yb[j]!), V(pts[j]!, yt[j]!), V(pts[i]!, yt[i]!));
    }
    for (let i = 1; i < n - 1; i++) {
      for (const k of [0, i, i + 1]) { const v = V(pts[k]!, yt[k]!); this.pos.push(v.x, v.y, v.z); }
      for (const k of [0, i + 1, i]) { const v = V(pts[k]!, yb[k]!); this.pos.push(v.x, v.y, v.z); }
    }
  }
  /** Any simple polygon (concave too: an L-shaped wall) extruded from y0 to y1. */
  extrude(pts: P[], y0: number, y1: number) {
    const V = (q: P, y: number) => new THREE.Vector3(q[0], y, -q[1]);
    let ring = pts;
    if (THREE.ShapeUtils.isClockWise(ring.map(([x, y]) => new THREE.Vector2(x, y)))) ring = [...ring].reverse();
    const n = ring.length;
    for (let i = 0; i < n; i++) { const j = (i + 1) % n; this.quad(V(ring[i]!, y0), V(ring[j]!, y0), V(ring[j]!, y1), V(ring[i]!, y1)); }
    for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(ring.map(([x, y]) => new THREE.Vector2(x, y)), [])) {
      for (const k of [a!, b!, c!]) { const v = V(ring[k]!, y1); this.pos.push(v.x, v.y, v.z); }
      for (const k of [a!, c!, b!]) { const v = V(ring[k]!, y0); this.pos.push(v.x, v.y, v.z); }
    }
  }
  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    g.computeVertexNormals();
    return g;
  }
}

const dirOf = (deg: number) => ["north", "east", "south", "west"][Math.round((((deg % 360) + 360) % 360) / 90) % 4]!;

interface Built {
  group: THREE.Group; size: THREE.Vector3; center: THREE.Vector3; heightM: number; meshes: THREE.Mesh[]; lat0: number; lon0: number;
  /** Each building's outline in the scene's plan coordinates (x east, y north), for finding what a section cuts. */
  plans: { index: number; poly: P[]; axis: P }[];
}

/** Where a vertical line through the plan crosses a polygon: the span along the line, m. */
/** Unit vector along a building's longest wall (plan), so a section can run square to its walls. */
function longAxis(poly: P[]): P {
  let best: P = [1, 0], L = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!, b = poly[(i + 1) % poly.length]!, l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l > L) { L = l; best = [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; }
  }
  return best;
}

/** Where the plan line {q : n·q = c} crosses a polygon: the span along the line, m. */
function spanAt(poly: P[], n: P, c: number): number {
  const hits: number[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
    const da = a[0] * n[0] + a[1] * n[1] - c, db = b[0] * n[0] + b[1] * n[1] - c;
    if (da * db <= 0 && da !== db) {
      const t = da / (da - db), q: P = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      hits.push(-q[0] * n[1] + q[1] * n[0]);
    }
  }
  return hits.length >= 2 ? Math.max(...hits) - Math.min(...hits) : 0;
}

/** What a section cut passes through: the building it cuts most of, and how wide the cut is there. */
export interface SectionHit { buildingIndex: number; widthM: number }

/* ── Surroundings: existing buildings and trees as a translucent white model ── */
export interface Surroundings {
  buildings: { ring: [number, number][]; heightM: number }[];
  trees: { lon: number; lat: number; h: number; crown: number }[];
}
const GHOST = { color: "#ffffff", opacity: 0.5 };

export function buildSurroundings(s: Surroundings, lat0: number, lon0: number): THREE.Group {
  const group = new THREE.Group();
  const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;
  const geoms: THREE.BufferGeometry[] = [];
  for (const b of s.buildings) {
    const poly = clean(b.ring, lat0, lon0);
    if (poly.length < 3 || !(b.heightM > 0)) continue;
    const g = new THREE.ExtrudeGeometry(new THREE.Shape(poly.map(([x, y]) => new THREE.Vector2(x, y))), { depth: b.heightM, bevelEnabled: false });
    g.rotateX(-Math.PI / 2);
    geoms.push(g);
  }
  if (geoms.length) {
    const merged = mergeGeometries(geoms.map((g) => g.toNonIndexed()), false);
    geoms.forEach((g) => g.dispose());
    if (merged) {
      const mesh = new THREE.Mesh(merged, new THREE.MeshStandardMaterial({
        color: GHOST.color, transparent: true, opacity: GHOST.opacity, roughness: 1, depthWrite: false, side: THREE.DoubleSide,
      }));
      mesh.renderOrder = 2;
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(merged, 30),
        new THREE.LineBasicMaterial({ color: "#a9a59b", transparent: true, opacity: 0.55 }));
      edges.renderOrder = 3;
      group.add(mesh, edges);
    }
  }
  // Trees: a trunk and a rounded crown each, instanced.
  const trees = s.trees.filter((t) => t.h > 1.5);
  if (trees.length) {
    const crown = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 1),
      new THREE.MeshStandardMaterial({ color: GHOST.color, transparent: true, opacity: 0.62, roughness: 1, flatShading: true, depthWrite: false }), trees.length);
    const trunk = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.12, 0.18, 1, 6),
      new THREE.MeshStandardMaterial({ color: "#d8d4ca", transparent: true, opacity: 0.8, roughness: 1 }), trees.length);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), pos = new THREE.Vector3();
    trees.forEach((t, i) => {
      const x = (t.lon - lon0) * mx, z = -(t.lat - lat0) * my;
      const r = Math.max(1, Math.min(8, t.crown || 2.5)), ch = Math.max(2, Math.min(t.h * 0.65, r * 2.6));
      m.compose(pos.set(x, t.h - ch / 2, z), q, sc.set(r, ch / 2, r)); crown.setMatrixAt(i, m);
      const th = Math.max(0.5, t.h - ch * 0.8);
      m.compose(pos.set(x, th / 2, z), q, sc.set(1, th, 1)); trunk.setMatrixAt(i, m);
    });
    crown.renderOrder = 2;
    crown.castShadow = true;
    group.add(trunk, crown);
  }
  group.userData = { surroundings: true };
  return group;
}

/** Roof covering on a cold attic (not part of the thermal envelope or the
 *  carbon count): rafters, boarding and roofing, bottom up. */
const COLD_ROOF_COVER: { mat: string; t: number }[] = [
  { mat: "rafters", t: 0.17 }, { mat: "boarding", t: 0.025 }, { mat: "roofing", t: 0.03 },
];
/** Floor tint per room type in the Rhino model (1 ROK = one room + kitchen, …). */
function ZONE_COLOR(kind: string): string {
  if (/1\s*ROK/i.test(kind)) return "#cfe0f2";
  if (/2\s*ROK/i.test(kind)) return "#d4e8cc";
  if (/3\s*ROK/i.test(kind)) return "#f2e3c2";
  if (/[4-9]\s*ROK/i.test(kind)) return "#efcfcf";
  if (/trapp|stair/i.test(kind)) return "#d6d3cb";
  return "#e4e1d9";
}
const EXTRA_COLORS: Record<string, string> = {
  partition: "#f4f1ea", pv: "#4a78ad",   // solar panels: a clear mid blue against the dark roofing
  // Inside the building (Rhino model v6). Walls dark like the cut walls of a plan drawing, so they
  // stand out from the pale floor tints; fittings light.
  int_wall: "#b3ada2", int_party: "#8f897e", int_door: "#b8925f", int_flight: "#a9a398", int_landing: "#a9a398",
  int_stairrail: "#46505a", int_lift: "#5f7f8f", int_liftcar: "#c9ced1", int_shaft: "#9b9487", int_kitchen: "#d3c9b4", int_storage: "#ebe4d6",
  rafters: "#d9b382", boarding: "#c8a165", roofing: "#3d4246",
  balcony: "#c9c6bd", deck: "#c9c6bd", canopy: "#6f767b", railing: "#46505a", dormer_roof: "#3d4246",
};
const EXTRA_LABEL: Record<string, string> = {
  rafters: "Rafters", boarding: "Roof boarding", roofing: "Roofing", balcony: "Balcony", deck: "Access deck",
  canopy: "Entrance canopy", railing: "Railing", dormer: "Dormer", dormer_roof: "Dormer roof", partition: "Wall between apartments",
  pv: "Solar panel", int_wall: "Interior wall", int_party: "Wall between apartments", int_door: "Interior door", int_flight: "Stair flight",
  int_landing: "Stair landing", int_stairrail: "Stair railing", int_lift: "Lift shaft", int_liftcar: "Lift car",
  int_shaft: "Service shaft", int_kitchen: "Kitchen units", int_storage: "Wardrobes and storage",
};

/** Drawn see-through (opacity), so what is behind stays visible: railings, the lift shaft. */
const SEE_THROUGH: Record<string, number> = { railing: 0.6, int_stairrail: 0.6, int_lift: 0.35 };

type Kind = AssemblyPart | "glass" | "slab" | "extra";

/** Convex hull of plan points (monotone chain), counter-clockwise. */
function hull2(pts: P[]): P[] {
  const q = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (q.length < 3) return q;
  const cr = (o: P, a: P, b: P) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: P[] = [], hi: P[] = [];
  for (const p of q) { while (lo.length >= 2 && cr(lo[lo.length - 2]!, lo[lo.length - 1]!, p) <= 0) lo.pop(); lo.push(p); }
  for (const p of [...q].reverse()) { while (hi.length >= 2 && cr(hi[hi.length - 2]!, hi[hi.length - 1]!, p) <= 0) hi.pop(); hi.push(p); }
  return [...lo.slice(0, -1), ...hi.slice(0, -1)];
}

function buildModel(p: Building3DProps): Built {
  const group = new THREE.Group();
  const buckets = new Map<string, { bucket: Bucket; part: Kind; mat: string }>();
  const bucket = (part: Kind, mat: string) => {
    const k = `${part}|${mat}`;
    if (!buckets.has(k)) buckets.set(k, { bucket: new Bucket(), part, mat });
    return buckets.get(k)!.bucket;
  };
  const all = p.buildings.flatMap((b) => b.ring);
  const lat0 = all.reduce((a, x) => a + x[1], 0) / Math.max(1, all.length);
  const lon0 = all.reduce((a, x) => a + x[0], 0) / Math.max(1, all.length);
  const wallLayers = p.layers.wall.filter((l) => l.thicknessMm > 0);
  const wallT = wallLayers.reduce((a, l) => a + l.thicknessMm, 0) / 1000;
  let maxH = 0;
  const outlines: P[][] = [];
  const plans: Built["plans"] = [];
  const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;

  for (const b of p.buildings) {
    const poly = clean(b.ring, lat0, lon0);
    if (poly.length < 3) continue;
    outlines.push(poly);
    plans.push({ index: p.buildings.indexOf(b), poly, axis: longAxis(poly) });
    const floors = Math.max(1, Math.round(b.floors)), h = b.floorHeightM, H = floors * h;

    /* The design model's own parts (roof, dormers, balconies) need the model's placement. */
    const pl = b.model?.source ? p.placements?.[b.model.source] : undefined;
    const a = pl ? (pl.rotation * Math.PI) / 180 : 0;
    const toSite = (q: [number, number]): P => {
      const [lon, lat] = placeLocal(pl!.lat, pl!.lon, [q], pl!.rotation)[0]!;
      return [(lon - lon0) * mx, (lat - lat0) * my];
    };
    const rot = (v: [number, number]): P => [v[0] * Math.cos(a) + v[1] * Math.sin(a), -v[0] * Math.sin(a) + v[1] * Math.cos(a)];
    // Gable roof from the model: ridge line, pitch, eave and ridge heights.
    let roofLine: ((q: P) => number) | null = null;
    let gable: { O: P; r: P; nv: P; u0: number; u1: number; v0: number; v1: number; vm: number; tanp: number; cosp: number; ze: number; zr: number } | null = null;
    const mr = b.model?.roof;
    if (pl && mr?.ridge && mr.hull.length >= 3 && mr.z1 > mr.z0 + 0.5) {
      const hull = mr.hull.map(toSite);
      const r = rot(mr.ridge); const nv: P = [-r[1], r[0]];
      const O: P = [hull.reduce((s, q) => s + q[0], 0) / hull.length, hull.reduce((s, q) => s + q[1], 0) / hull.length];
      const us = hull.map((q) => (q[0] - O[0]) * r[0] + (q[1] - O[1]) * r[1]);
      const vs = hull.map((q) => (q[0] - O[0]) * nv[0] + (q[1] - O[1]) * nv[1]);
      const v0 = Math.min(...vs), v1 = Math.max(...vs), vm = (v0 + v1) / 2;
      const tanp = (mr.z1 - mr.z0) / Math.max(0.5, (v1 - v0) / 2);
      gable = { O, r, nv, u0: Math.min(...us), u1: Math.max(...us), v0, v1, vm, tanp, cosp: 1 / Math.sqrt(1 + tanp * tanp), ze: mr.z0, zr: mr.z1 };
      const g = gable;
      roofLine = (q: P) => g.zr - Math.abs((q[0] - g.O[0]) * g.nv[0] + (q[1] - g.O[1]) * g.nv[1] - g.vm) * g.tanp;
    }
    maxH = Math.max(maxH, gable ? gable.zr : H);
    const glazing = p.glazing(b);
    const n = poly.length;
    // Layer offsets from the outside face, metres.
    const bands: { mat: string; d0: number; d1: number }[] = [];
    let acc = 0;
    for (const l of wallLayers) { bands.push({ mat: l.materialId, d0: acc, d1: acc + l.thicknessMm / 1000 }); acc += l.thicknessMm / 1000; }
    const glassD = Math.min(0.12, wallT * 0.35);

    for (let i = 0; i < n; i++) {
      const A = poly[i]!, Bp = poly[(i + 1) % n]!;
      const L = Math.hypot(Bp[0] - A[0], Bp[1] - A[1]);
      const dir: P = [(Bp[0] - A[0]) / L, (Bp[1] - A[1]) / L];
      const nin = inward(A, Bp);
      // Outward normal → compass direction → that façade's glazing.
      const compass = (Math.atan2(-nin[0], -nin[1]) * 180) / Math.PI;
      const wwr = typeof glazing === "number" ? glazing : glazing[dirOf(compass)] ?? 0;
      const at = (s: number, d: number): P =>
        s <= 1e-6 ? mitre(poly, i, d) : s >= L - 1e-6 ? mitre(poly, (i + 1) % n, d)
          : [A[0] + dir[0] * s + nin[0] * d, A[1] + dir[1] * s + nin[1] * d];
      const piece = (s0: number, s1: number, y0: number, y1: number) => {
        if (s1 - s0 < 0.01 || y1 - y0 < 0.01) return;
        for (const bd of bands) bucket("wall", bd.mat).prism(at(s0, bd.d0), at(s1, bd.d0), at(s1, bd.d1), at(s0, bd.d1), y0, y1);
      };
      // Under a pitched roof the wall carries on above the storeys up to the roof
      // line: a knee wall on the eave sides, a triangle on the gable ends.
      if (roofLine && gable) {
        const g = gable, rl = roofLine;
        const vAt = (s: number) => { const q = at(s, 0); return (q[0] - g.O[0]) * g.nv[0] + (q[1] - g.O[1]) * g.nv[1]; };
        const va = vAt(0), vb = vAt(L);
        const cuts = [0, L];
        if ((va - g.vm) * (vb - g.vm) < 0) cuts.splice(1, 0, (L * (g.vm - va)) / (vb - va));   // the apex
        for (let k = 0; k + 1 < cuts.length; k++) {
          const s0 = cuts[k]!, s1 = cuts[k + 1]!;
          if (s1 - s0 < 0.01) continue;
          for (const bd of bands) {
            bucket("wall", bd.mat).prismSloped(at(s0, bd.d0), at(s1, bd.d0), at(s1, bd.d1), at(s0, bd.d1), H, (q) => Math.max(H, rl(q)));
          }
        }
      }
      // Windows: evenly spaced, sized so this façade's glass area matches.
      const nw = wwr > 0.01 && L >= 2 ? Math.max(1, Math.round(L / 3.0)) : 0;
      if (!nw) { piece(0, L, 0, H); continue; }
      const area = wwr * L * h;
      let wh = Math.min(1.5, h - 0.7), ww = area / (nw * wh);
      const maxW = L / nw - 0.5;
      if (ww > maxW) { ww = Math.max(0.3, maxW); wh = Math.min(h - 0.35, area / (nw * ww)); }
      const sill = Math.max(0.1, Math.min(0.9, h - wh - 0.3));
      for (let f = 0; f < floors; f++) {
        const y0 = f * h, ys = y0 + sill, yh = ys + wh, y1 = y0 + h;
        piece(0, L, y0, ys);
        piece(0, L, yh, y1);
        let s = 0;
        for (let k = 0; k < nw; k++) {
          const c = ((k + 0.5) / nw) * L;
          piece(s, c - ww / 2, ys, yh);
          // 1 cm inside the opening on every side, so glass and reveal never share a plane.
          bucket("glass", "glass").prism(at(c - ww / 2 + 0.01, glassD), at(c + ww / 2 - 0.01, glassD), at(c + ww / 2 - 0.01, glassD + 0.03), at(c - ww / 2 + 0.01, glassD + 0.03), ys + 0.01, yh - 0.01);
          s = c + ww / 2;
        }
        piece(s, L, ys, yh);
      }
    }

    // Intermediate floors: slabs inside the walls - 1 cm short of the wall's inner
    // face, so slab edge and wall never share a plane (that flickered in sections).
    const inner = offsetPoly(poly, wallT);
    const slabShape = new THREE.Shape(offsetPoly(poly, wallT + 0.01).map(([x, y]) => new THREE.Vector2(x, y)));

    // The apartments (Rhino model rooms): a tinted floor per room by apartment type
    // and the walls between rooms, so a section or plan cut shows the layout.
    const interior = pl ? b.model?.interior ?? [] : [];
    const hasFlights = interior.some((it) => it.k === "flight");
    if (pl && b.model?.zones?.length) {
      const inFootprint = (q: P) => {
        let c = false;
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
          const [xi, yi] = poly[i]!, [xj, yj] = poly[j]!;
          if ((yi > q[1]) !== (yj > q[1]) && q[0] < ((xj - xi) * (q[1] - yi)) / (yj - yi) + xi) c = !c;
        }
        return c;
      };
      for (const z of b.model.zones) {
        if (z.ring.length < 3) continue;
        if (z.floor == null && !(z.attic && interior.length)) continue;   // attic rooms: drawn with the interior
        if (hasFlights && /trapp|stair/i.test(z.kind)) continue;        // stairwell: the stairs and landings show it
        let ring = z.ring.map(toSite);
        let area2 = 0;
        for (let i = 0; i < ring.length; i++) { const a2 = ring[i]!, c2 = ring[(i + 1) % ring.length]!; area2 += a2[0] * c2[1] - c2[0] * a2[1]; }
        if (area2 < 0) ring = ring.reverse();
        const y0 = z.floor != null ? (z.floor - 1) * h : z.z0, wallH = h - p.slab.thicknessM - 0.02;
        // Floor tint (a shape handles L-shaped flats), with the room's name for hover.
        const fg = new THREE.ShapeGeometry(new THREE.Shape(ring.map(([x, yy]) => new THREE.Vector2(x, yy))));
        fg.rotateX(-Math.PI / 2); fg.translate(0, y0 + 0.015, 0);
        const fm = new THREE.Mesh(fg, new THREE.MeshStandardMaterial({ color: ZONE_COLOR(z.kind), roughness: 1, side: THREE.DoubleSide,
          polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }));
        fm.userData = { part: "zone", name: z.name };
        fm.receiveShadow = true;
        group.add(fm);
        // Walls between rooms: each room edge that is not on the façade, as a 10 cm wall just inside
        // the room - only for a model without its own interior walls.
        if (interior.length) continue;
        for (let i = 0; i < ring.length; i++) {
          const a2 = ring[i]!, c2 = ring[(i + 1) % ring.length]!;
          const L = Math.hypot(c2[0] - a2[0], c2[1] - a2[1]);
          if (L < 0.3) continue;
          const nIn = inward(a2, c2);
          const mid: P = [(a2[0] + c2[0]) / 2 - nIn[0] * 0.6, (a2[1] + c2[1]) / 2 - nIn[1] * 0.6];
          if (!inFootprint(mid)) continue;                                // façade side: the real wall is drawn
          const o = (q: P, d: number): P => [q[0] + nIn[0] * d, q[1] + nIn[1] * d];
          bucket("extra", "partition").prism(o(a2, 0.02), o(c2, 0.02), o(c2, 0.12), o(a2, 0.12), y0 + 0.02, y0 + wallH);
        }
      }
    }
    // The model's own interior (v6): walls, doors, stairs, lifts, kitchens, wardrobes. Storey items stop
    // under the next slab, so they never share a plane with it.
    const stairHoles = new Map<number, P[][]>();   // floor → stair openings in the slab above it
    if (interior.length) {
      const flightsByFloor = new Map<number, P[][]>();
      for (const it of interior) {
        if (it.ring.length < 3) continue;
        const pts = it.ring.map(toSite);
        const mat = `int_${it.k}`;
        if (it.k === "flight" && it.up && it.zs != null) {
          // Steps: risers of ~17 cm from the first step up to the top of the flight.
          const u = rot(it.up), v: P = [-u[1], u[0]];
          const us = pts.map((q) => q[0] * u[0] + q[1] * u[1]), vs = pts.map((q) => q[0] * v[0] + q[1] * v[1]);
          const u0 = Math.min(...us), u1 = Math.max(...us), v0 = Math.min(...vs), v1 = Math.max(...vs);
          const n = Math.max(2, Math.round(Math.max(0.17, it.z1 - it.zs) / 0.17) + 1);
          const riser = (it.z1 - it.zs) / (n - 1), tread = (u1 - u0) / n;
          const at = (uu: number, vv: number): P => [u[0] * uu + v[0] * vv, u[1] * uu + v[1] * vv];
          for (let k = 0; k < n; k++) {
            const top = it.zs + k * riser, a = u0 + k * tread, c = u0 + (k + 1) * tread;
            bucket("extra", mat).prism(at(a, v0), at(c, v0), at(c, v1), at(a, v1), Math.max(it.z0, top - riser - 0.18), top);
          }
          if (it.floor != null) {
            const list = flightsByFloor.get(it.floor) ?? [];
            list.push(pts); flightsByFloor.set(it.floor, list);
          }
          continue;
        }
        let y0 = it.z0, y1 = it.z1;
        if (it.floor != null && !["landing", "stairrail", "lift", "liftcar", "shaft"].includes(it.k)) {
          y0 = Math.max(y0, (it.floor - 1) * h + 0.02);
          y1 = Math.min(y1, it.floor * h - p.slab.thicknessM - 0.01);
        }
        if (y1 - y0 < 0.01) continue;
        bucket("extra", mat).extrude(pts, y0, y1);
      }
      // Each stair's opening: the plan hull of the flights that climb through that slab (with the
      // well between them), one per stair core.
      const cen = (r: P[]): P => [r.reduce((s2, q) => s2 + q[0], 0) / r.length, r.reduce((s2, q) => s2 + q[1], 0) / r.length];
      for (const [f, fl] of flightsByFloor) {
        const groups: P[][] = [], gc: P[] = [];
        for (const r of fl) {
          const c = cen(r);
          const k = gc.findIndex((g) => Math.hypot(g[0] - c[0], g[1] - c[1]) < 5);
          if (k >= 0) groups[k]!.push(...r); else { groups.push([...r]); gc.push(c); }
        }
        stairHoles.set(f, groups.map(hull2).filter((hh) => hh.length >= 3));
      }
    }
    const shapeWithHoles = (base: P[], f: number) => {
      const sh = new THREE.Shape(base.map(([x, yy]) => new THREE.Vector2(x, yy)));
      for (const hh of stairHoles.get(f) ?? []) sh.holes.push(new THREE.Path(hh.map(([x, yy]) => new THREE.Vector2(x, yy))));
      return sh;
    };
    const slabBase = offsetPoly(poly, wallT + 0.01);
    for (let f = 1; f < floors; f++) {
      const g = new THREE.ExtrudeGeometry(stairHoles.has(f) ? shapeWithHoles(slabBase, f) : slabShape, { depth: p.slab.thicknessM, bevelEnabled: false });
      g.rotateX(-Math.PI / 2);
      g.translate(0, f * h - p.slab.thicknessM, 0);
      addGeom(group, g, "slab", "slab", p);
    }
    // Roof: outside layer on top. Ground slab: inside layer at floor level, going down.
    const outerShape = new THREE.Shape(poly.map(([x, y]) => new THREE.Vector2(x, y)));
    const roofLayers = [...p.layers.roof].reverse().filter((l) => l.thicknessMm > 0).map((l) => ({ mat: l.materialId, t: l.thicknessMm / 1000 }));
    const heatedAttic = !!b.model?.includeAttic;
    let y = H;
    if (!gable || !heatedAttic) {
      // Flat roof, or the insulated attic floor under a cold attic (inside the walls).
      const shape = gable ? shapeWithHoles(inner, floors) : outerShape;
      if (gable) y = H - roofLayers.reduce((s, l) => s + l.t, 0);   // insulation on the top storey's ceiling
      for (const l of roofLayers) {
        const g = new THREE.ExtrudeGeometry(shape, { depth: l.t, bevelEnabled: false });
        g.rotateX(-Math.PI / 2); g.translate(0, y, 0); y += l.t;
        addGeom(group, g, "roof", l.mat, p);
      }
    }
    if (gable && heatedAttic) {
      // A heated attic: an ordinary floor slab under it.
      const g2 = new THREE.ExtrudeGeometry(shapeWithHoles(slabBase, floors), { depth: p.slab.thicknessM, bevelEnabled: false });
      g2.rotateX(-Math.PI / 2); g2.translate(0, H - p.slab.thicknessM, 0);
      addGeom(group, g2, "slab", "slab", p);
    }
    if (gable) {
      // The pitched roof: layers along the slope, bottom up, with eave and gable overhangs.
      // A heated attic has the roof build-up in the slope; a cold attic only the covering.
      const g = gable, ov = 0.45, ovg = 0.3;
      const V3 = (u: number, v: number, z: number) => new THREE.Vector3(g.O[0] + u * g.r[0] + v * g.nv[0], z, -(g.O[1] + u * g.r[1] + v * g.nv[1]));
      const zb = (v: number) => g.zr - Math.abs(v - g.vm) * g.tanp;
      const stack = heatedAttic ? roofLayers.map((l) => ({ ...l, part: "roof" as Kind }))
        : COLD_ROOF_COVER.map((l) => ({ ...l, part: "extra" as Kind }));
      let c = 0;
      for (const l of stack) {
        const c0 = c / g.cosp, c1 = (c + l.t) / g.cosp; c += l.t;
        for (const side of [-1, 1]) {
          const ve = side > 0 ? g.v1 + ov : g.v0 - ov;
          const ua = g.u0 - ovg, ub = g.u1 + ovg;
          const bot = [V3(ua, g.vm, zb(g.vm) + c0), V3(ub, g.vm, zb(g.vm) + c0), V3(ub, ve, zb(ve) + c0), V3(ua, ve, zb(ve) + c0)];
          const top = [V3(ua, g.vm, zb(g.vm) + c1), V3(ub, g.vm, zb(g.vm) + c1), V3(ub, ve, zb(ve) + c1), V3(ua, ve, zb(ve) + c1)];
          bucket(l.part, l.mat).hexa(bot, top);
        }
      }
      // Solar panels (2026-12-03): the modules placed on each used slope, just above the roofing.
      if (pl && b.pv) {
        const lift = c / g.cosp + 0.06;
        for (const sl of roofSlopes(b, pl.rotation)) {
          // A tilt other than the roof's: steeper panels stand on their lower edge, flatter ones
          // hang from their upper edge (on legs at the bottom).
          const pt = (slopeTilt(b.pv, sl) * Math.PI) / 180, flush = Math.abs(slopeTilt(b.pv, sl) - sl.tiltDeg) < 0.5;
          for (const mo of placed(sl, slopeCover(b.pv, sl))) {
            const ua = mo.u0 + 0.02, ub = mo.u1 - 0.02, va = mo.v0 + 0.02, vb = mo.v1 - 0.02;
            const vh = Math.abs(va - g.vm) < Math.abs(vb - g.vm) ? va : vb, vl = vh === va ? vb : va;   // ridge side, eave side
            const steeper = Math.tan(pt) >= g.tanp;
            const zl = steeper ? zb(vl) + lift : zb(vh) + lift - Math.abs(vh - vl) * Math.tan(pt);
            const z = (v: number) => (flush ? zb(v) + lift : zl + (Math.abs(v - vl) / Math.max(1e-6, Math.abs(vh - vl))) * Math.abs(vh - vl) * Math.tan(pt));
            const bot = [V3(ua, va, z(va)), V3(ub, va, z(va)), V3(ub, vb, z(vb)), V3(ua, vb, z(vb))];
            bucket("extra", "pv").hexa(bot, bot.map((q) => q.clone().setY(q.y + 0.04)));
          }
        }
      }
      // Dormers: their own walls in the façade colour and a thin roof on their sloping top.
      const facade = wallLayers[0]?.materialId ?? "render";
      for (const d of b.model?.dormers ?? []) {
        if (d.hull.length < 3) continue;
        const pts = d.hull.map(toSite);
        const tops = d.tops.length === pts.length ? d.tops : pts.map(() => d.z1);
        bucket("wall", facade).polyPrism(pts, pts.map(() => d.z0 - 0.3), tops);
        bucket("extra", "dormer_roof").polyPrism(pts, tops, tops.map((z) => z + 0.12));
      }
    }
    // Balconies, railings, access decks and entrance canopies.
    if (pl) {
      for (const x of b.model?.addons ?? []) {
        if (x.hull.length < 3) continue;
        const pts = x.hull.map(toSite);
        bucket("extra", x.kind).polyPrism(pts, pts.map(() => x.z0), pts.map(() => x.z1));
      }
    }
    y = 0;
    for (const l of [...p.layers.floor].reverse()) {
      const t = l.thicknessMm / 1000; if (t <= 0) continue;
      y -= t;
      const g = new THREE.ExtrudeGeometry(outerShape, { depth: t, bevelEnabled: false });
      g.rotateX(-Math.PI / 2); g.translate(0, y, 0);
      addGeom(group, g, "floor", l.materialId, p);
    }
  }
  for (const { bucket: bk, part, mat } of buckets.values()) addGeom(group, bk.geometry(), part, mat, p);

  // Ground around the buildings, with the footprints cut out so the slab shows from a section.
  const box = new THREE.Box3().setFromObject(group);
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  const R = Math.max(size.x, size.z) * 1.2 + 180;   // room for the surroundings
  const ground = new THREE.Shape([new THREE.Vector2(-R + center.x, -R - center.z), new THREE.Vector2(R + center.x, -R - center.z),
    new THREE.Vector2(R + center.x, R - center.z), new THREE.Vector2(-R + center.x, R - center.z)]);
  for (const o of outlines) ground.holes.push(new THREE.Path([...o].reverse().map(([x, yy]) => new THREE.Vector2(x, yy))));
  const gg = new THREE.ShapeGeometry(ground); gg.rotateX(-Math.PI / 2); gg.translate(0, -0.005, 0);
  const gm = new THREE.Mesh(gg, new THREE.MeshStandardMaterial({ color: "#e4e0d4", roughness: 1, side: THREE.DoubleSide }));
  gm.receiveShadow = true; gm.userData = { ground: true };
  group.add(gm);
  const meshes = group.children.filter((c): c is THREE.Mesh => (c as THREE.Mesh).isMesh && !c.userData.ground);
  return { group, size, center, heightM: maxH, meshes, lat0, lon0, plans };
}

function addGeom(group: THREE.Group, g: THREE.BufferGeometry, part: string, mat: string, p: Building3DProps) {
  const m = new THREE.Mesh(g, materialFor(part, mat, p));
  m.castShadow = part !== "glass"; m.receiveShadow = true;
  m.userData = { part, mat };
  group.add(m);
  if (part === "extra" && POCHE[mat]) {
    // Where a cut opens an interior wall you look at its inside faces: draw those flat dark, so
    // cut walls read solid, like the poché of a plan drawing.
    (m.material as THREE.MeshStandardMaterial).side = THREE.FrontSide;
    const back = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: POCHE[mat], side: THREE.BackSide }));
    back.userData = { part, mat };
    group.add(back);
  }
}
/** Cut-face colour of the model's interior walls and shafts. */
const POCHE: Record<string, string> = { int_wall: "#3a3733", int_party: "#1f1d1a", int_shaft: "#3a3733" };

function materialFor(part: string, mat: string, p: Building3DProps): THREE.Material {
  if (part === "glass") return new THREE.MeshStandardMaterial({ color: "#8fb8cc", roughness: 0.08, metalness: 0.3, transparent: true, opacity: 0.55, side: THREE.DoubleSide });
  if (part === "slab") return new THREE.MeshStandardMaterial({ color: p.slab.color, roughness: 0.9, side: THREE.DoubleSide, shadowSide: THREE.BackSide });
  if (part === "extra") return new THREE.MeshStandardMaterial({
    color: EXTRA_COLORS[mat] ?? "#888", roughness: mat === "railing" ? 0.4 : 0.85, metalness: mat === "railing" ? 0.4 : 0, side: THREE.DoubleSide, shadowSide: THREE.BackSide,
    // Railings read as bars / mesh: see-through, so the façade behind stays visible.
    ...(SEE_THROUGH[mat] ? { transparent: true, opacity: SEE_THROUGH[mat], depthWrite: false } : {}),
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
  const base = p.colorMode === "material" ? NEW_LAYER_BY_ID[mat]?.color ?? "#cccccc" : p.partColor[part as AssemblyPart];
  const selected = part === p.selectedPart;
  return new THREE.MeshStandardMaterial({
    color: base, roughness: 0.85, side: THREE.DoubleSide, shadowSide: THREE.BackSide,
    emissive: selected ? new THREE.Color("#1f5c4b") : new THREE.Color("#000000"), emissiveIntensity: selected ? 0.12 : 0,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
  });
}

const PART_NAME: Record<string, string> = { wall: "External wall", roof: "Roof", floor: "Ground slab" };

export default function Building3D(props: Building3DProps) {
  const host = useRef<HTMLDivElement>(null);
  const three = useRef<{ renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera; controls: OrbitControls;
    sun: THREE.DirectionalLight; model: Built | null; fitted: boolean; plane: THREE.Plane } | null>(null);
  const lastCut = useRef("none|false");
  /** The current section: plan normal (unit), position along it, and which side is kept. */
  const secRef = useRef<{ n: P; c: number; s: number } | null>(null);
  const flyRef = useRef<((target: THREE.Vector3, pos: THREE.Vector3) => void) | null>(null);
  const northRef = useRef<HTMLDivElement | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const [hover, setHover] = useState<{ x: number; y: number; text: string } | null>(null);

  // Set up once.
  useEffect(() => {
    const el = host.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    renderer.setSize(el.clientWidth, el.clientHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.setClearColor("#f3f1ea");
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.add(new THREE.HemisphereLight("#ffffff", "#cfc8b6", 1.7));
    const sun = new THREE.DirectionalLight("#fff6e8", 2.2);
    sun.castShadow = true; sun.shadow.mapSize.set(4096, 4096);
    // Without a bias every lit wall shadows itself in stripes ("shadow acne").
    sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.06;
    scene.add(sun, sun.target);
    const camera = new THREE.PerspectiveCamera(40, el.clientWidth / el.clientHeight, 0.1, 5000);
    if (import.meta.env.DEV) (window as unknown as { __ft3d?: unknown }).__ft3d = { scene, renderer, camera };   // for headless checks
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true; controls.maxPolarAngle = Math.PI * 0.495;
    const plane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
    three.current = { renderer, scene, camera, controls, sun, model: null, fitted: false, plane };

    // Smooth camera moves (double-click focus, cut views).
    let fly: { t0: number; fromT: THREE.Vector3; toT: THREE.Vector3; fromP: THREE.Vector3; toP: THREE.Vector3 } | null = null;
    const flyTo = (target: THREE.Vector3, pos: THREE.Vector3) => {
      fly = { t0: performance.now(), fromT: controls.target.clone(), toT: target.clone(), fromP: camera.position.clone(), toP: pos.clone() };
    };
    flyRef.current = flyTo;
    let raf = 0;
    const loop = () => {
      if (fly) {
        const k = Math.min(1, (performance.now() - fly.t0) / 700), e = k * k * (3 - 2 * k);
        controls.target.lerpVectors(fly.fromT, fly.toT, e);
        camera.position.lerpVectors(fly.fromP, fly.toP, e);
        if (k >= 1) fly = null;
      }
      controls.update(); renderer.render(scene, camera); raf = requestAnimationFrame(loop);
      // The north arrow turns with the camera (north = -z in the scene).
      if (northRef.current) northRef.current.style.transform = `rotate(${controls.getAzimuthalAngle()}rad)`;
    };
    loop();
    const ro = new ResizeObserver(() => {
      renderer.setSize(el.clientWidth, el.clientHeight);
      camera.aspect = el.clientWidth / Math.max(1, el.clientHeight); camera.updateProjectionMatrix();
    });
    ro.observe(el);

    // Click (not drag) picks a part; hover names it.
    const ray = new THREE.Raycaster();
    const hit = (e: PointerEvent) => {
      const m = three.current?.model; if (!m) return null;
      const r = renderer.domElement.getBoundingClientRect();
      ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
      const clip = renderer.clippingPlanes;
      return ray.intersectObjects(m.meshes, false).find((h) => clip.every((pl) => pl.distanceToPoint(h.point) >= 0)) ?? null;
    };
    let down: { x: number; y: number } | null = null;
    const onDown = (e: PointerEvent) => { down = { x: e.clientX, y: e.clientY }; };
    const onUp = (e: PointerEvent) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
      const h = hit(e); const part = h?.object.userData.part;
      if (part === "wall" || part === "roof" || part === "floor") propsRef.current.onPick(part);
      else if (part === "extra" && ["rafters", "boarding", "roofing"].includes(h!.object.userData.mat)) propsRef.current.onPick("roof");
    };
    const onMove = (e: PointerEvent) => {
      if (e.buttons) { setHover(null); return; }
      const h = hit(e); const ud = h?.object.userData;
      const r = renderer.domElement.getBoundingClientRect();
      if (ud && PART_NAME[ud.part]) {
        const mat = NEW_LAYER_BY_ID[ud.mat]?.label;
        setHover({ x: e.clientX - r.left, y: e.clientY - r.top, text: `${PART_NAME[ud.part]}${mat ? ` · ${mat}` : ""}` });
        renderer.domElement.style.cursor = "pointer";
      } else if (ud?.part === "extra") {
        const roofCover = ["rafters", "boarding", "roofing"].includes(ud.mat);
        setHover({ x: e.clientX - r.left, y: e.clientY - r.top,
          text: `${EXTRA_LABEL[ud.mat] ?? ud.mat}${roofCover ? " · cold attic: insulation is on the attic floor" : ud.mat === "pv" ? " · Solar panels mode on the right" : " · from the Rhino model"}` });
        renderer.domElement.style.cursor = roofCover ? "pointer" : "";
      } else if (ud?.part === "zone") {
        setHover({ x: e.clientX - r.left, y: e.clientY - r.top, text: String(ud.name) });
        renderer.domElement.style.cursor = "";
      } else { setHover(null); renderer.domElement.style.cursor = ""; }
    };
    // Double-click: fly in close to that spot (to read the layers in a reveal or a cut).
    const onDbl = (e: MouseEvent) => {
      const h = hit(e as PointerEvent); if (!h) return;
      const off = camera.position.clone().sub(controls.target).normalize().multiplyScalar(14);
      flyTo(h.point, h.point.clone().add(off));
    };
    renderer.domElement.addEventListener("dblclick", onDbl);
    renderer.domElement.addEventListener("pointerdown", onDown);
    renderer.domElement.addEventListener("pointerup", onUp);
    renderer.domElement.addEventListener("pointermove", onMove);
    renderer.domElement.addEventListener("pointerleave", () => setHover(null));
    return () => {
      cancelAnimationFrame(raf); ro.disconnect(); controls.dispose();
      disposeModel(three.current?.model ?? null);
      renderer.dispose(); el.removeChild(renderer.domElement);
      three.current = null;
    };
  }, []);

  // Rebuild the model when the buildings or build-ups change.
  const sig = JSON.stringify([props.buildings.map((b) => [b.ring, b.floors, b.floorHeightM, b.model?.sides, b.model?.includeAttic, b.model?.roof?.z1,
    b.model?.addons?.length, b.model?.dormers?.length, b.model?.interior?.length, b.model?.zones?.length, b.pv]), props.placements, props.layers, props.slab,
    props.colorMode, props.partColor, props.selectedPart, props.buildings.map((b) => props.glazing(b))]);
  useEffect(() => {
    const t = three.current; if (!t) return;
    if (t.model) { t.scene.remove(t.model.group); disposeModel(t.model); }
    if (!props.buildings.length) { t.model = null; return; }
    const m = buildModel(props);
    t.model = m;
    t.scene.add(m.group);
    const R = Math.max(m.size.x, m.size.z, m.size.y);
    t.sun.position.set(m.center.x - R, R * 1.4, m.center.z + R * 0.8);
    t.sun.target.position.copy(m.center);
    const sc = t.sun.shadow.camera;
    sc.left = -R; sc.right = R; sc.top = R; sc.bottom = -R; sc.near = 0.1; sc.far = R * 5; sc.updateProjectionMatrix();
    if (!t.fitted) {
      // Frame the whole site from the south-west, close enough to read the façades.
      t.fitted = true;
      const radius = m.size.length() / 2;
      const dist = (radius / Math.sin((t.camera.fov * Math.PI) / 360)) * 0.72;
      const dir = new THREE.Vector3(-0.55, 0.5, 0.67).normalize();
      t.camera.position.copy(m.center).addScaledVector(dir, dist);
      t.controls.target.copy(m.center);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  // The real sun (2026-12-03): light and shadows from the chosen date and hour, the sun itself
  // and its path across that day. Without a date the light stays in its fixed studio position.
  const sunVizRef = useRef<THREE.Group | null>(null);
  const sunSig = props.sun ? `${props.sun.altitudeDeg.toFixed(2)}|${props.sun.azimuthDeg.toFixed(2)}|${props.sunPath?.length ?? 0}|${props.sunPath?.[0]?.azimuthDeg ?? 0}` : "off";
  useEffect(() => {
    const t = three.current, m = t?.model; if (!t || !m) return;
    if (sunVizRef.current) {
      t.scene.remove(sunVizRef.current);
      sunVizRef.current.traverse((o) => { const mm = o as THREE.Mesh; mm.geometry?.dispose(); (mm.material as THREE.Material | undefined)?.dispose?.(); });
      sunVizRef.current = null;
    }
    const R = Math.max(m.size.x, m.size.z, m.size.y);
    const sc = t.sun.shadow.camera;
    if (!props.sun) {
      t.sun.intensity = 2.2;
      t.sun.position.set(m.center.x - R, R * 1.4, m.center.z + R * 0.8);
      sc.left = -R; sc.right = R; sc.top = R; sc.bottom = -R; sc.far = R * 5; sc.updateProjectionMatrix();
      return;
    }
    // Compass → scene: x east, y up, z south (plan north is -z).
    const dir = (s: SunPos) => {
      const al = (s.altitudeDeg * Math.PI) / 180, az = (s.azimuthDeg * Math.PI) / 180;
      return new THREE.Vector3(Math.sin(az) * Math.cos(al), Math.sin(al), -Math.cos(az) * Math.cos(al));
    };
    const up = props.sun.altitudeDeg > 0;
    t.sun.intensity = up ? 2.4 : 0;
    t.sun.position.copy(m.center).addScaledVector(dir(props.sun), R * 2.5);
    t.sun.target.position.copy(m.center);
    // Low sun = long shadows: a wider shadow box.
    const w = R * 1.8;
    sc.left = -w; sc.right = w; sc.top = w; sc.bottom = -w; sc.far = R * 6; sc.updateProjectionMatrix();
    const g = new THREE.Group();
    const dist = R * 1.25;
    const path = (props.sunPath ?? []).map((s) => m.center.clone().addScaledVector(dir(s), dist));
    if (path.length > 1) {
      const lg = new THREE.BufferGeometry().setFromPoints(path);
      g.add(new THREE.Line(lg, new THREE.LineDashedMaterial({ color: "#c98500", dashSize: R * 0.03, gapSize: R * 0.02 })));
      (g.children[0] as THREE.Line).computeLineDistances();
    }
    if (up) {
      const sm = new THREE.Mesh(new THREE.SphereGeometry(R * 0.035, 24, 16), new THREE.MeshBasicMaterial({ color: "#f5b400" }));
      sm.position.copy(m.center).addScaledVector(dir(props.sun), dist);
      g.add(sm);
    }
    g.userData = { ground: true };     // not pickable
    t.scene.add(g);
    sunVizRef.current = g;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sunSig, sig]);

  // Surroundings: rebuilt when they arrive, or when the model (and so the site origin) changes.
  const surroundRef = useRef<THREE.Group | null>(null);
  const sSig = props.surroundings ? `${props.surroundings.buildings.length}|${props.surroundings.trees.length}|${props.surroundings.buildings[0]?.ring[0]}` : "none";
  useEffect(() => {
    const t = three.current; if (!t) return;
    if (surroundRef.current) {
      t.scene.remove(surroundRef.current);
      surroundRef.current.traverse((o) => {
        const mm = o as THREE.Mesh;
        if (mm.geometry) mm.geometry.dispose();
        if (mm.material) (Array.isArray(mm.material) ? mm.material : [mm.material]).forEach((x) => x.dispose());
      });
      surroundRef.current = null;
    }
    if (!props.surroundings || !t.model) return;
    const g = buildSurroundings(props.surroundings, t.model.lat0, t.model.lon0);
    surroundRef.current = g;
    t.scene.add(g);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sSig, sig]);

  // Section / plan cut.
  useEffect(() => {
    const t = three.current; if (!t) return;
    const m = t.model;
    if (props.cut === "none" || !m) { t.renderer.clippingPlanes = []; lastCut.current = "none"; propsRef.current.onSection?.(null); return; }
    if (props.cut === "plan") {
      t.plane.normal.set(0, -1, 0);
      t.plane.constant = 0.05 + props.cutPos * (m.heightM + 1);
    } else {
      // Square to the walls of the largest building (the buildings are rarely north-south): across
      // it by default, along it when turned 90°.
      const dirFor = (ax: P): P => (props.cutAcross ? [-ax[1], ax[0]] : ax);
      const pts = m.plans.flatMap((pl) => pl.poly);
      const cutWith = (n: P) => {
        const ds = pts.map((q) => q[0] * n[0] + q[1] * n[1]);
        const lo = Math.min(...ds) - 1, hi = Math.max(...ds) + 1;
        const c = lo + props.cutPos * (hi - lo);
        const hits = m.plans.map((pl) => ({ buildingIndex: pl.index, widthM: spanAt(pl.poly, n, c), axis: pl.axis }))
          .filter((h) => h.widthM > 0.5).sort((a, b) => b.widthM - a.widthM);
        return { c, hits };
      };
      const area = (r: P[]) => Math.abs(r.reduce((acc, q, i) => { const w = r[(i + 1) % r.length]!; return acc + q[0] * w[1] - w[0] * q[1]; }, 0)) / 2;
      const big = [...m.plans].sort((a, b) => area(b.poly) - area(a.poly))[0];
      // One direction for the whole site (the buildings here stand at right angles), so moving the
      // slider never swings the cut round.
      const n = dirFor(big?.axis ?? [1, 0]);
      const cut = cutWith(n);
      const cam: P = [t.camera.position.x, -t.camera.position.z];
      const s = cam[0] * n[0] + cam[1] * n[1] < cut.c ? 1 : -1;   // keep the far side, so the cut face looks at the viewer
      t.plane.normal.set(s * n[0], 0, -s * n[1]);
      t.plane.constant = -s * cut.c;
      secRef.current = { n, c: cut.c, s };
      propsRef.current.onSection?.(cut.hits[0] ? { buildingIndex: cut.hits[0].buildingIndex, widthM: cut.hits[0].widthM } : null);
    }
    if (props.cut !== "section") propsRef.current.onSection?.(null);
    t.renderer.clippingPlanes = [t.plane];
    // On switching to a cut, swing the camera round to face it.
    const key = `${props.cut}|${props.cutAcross}`;
    if (lastCut.current !== key) {
      lastCut.current = key;
      const dist = m.size.length() * 0.55;
      const target = m.center.clone();
      if (props.cut === "plan") {
        target.y = Math.min(t.plane.constant, m.heightM);
        flyRef.current?.(target, target.clone().add(new THREE.Vector3(-0.3, 1, 0.45).normalize().multiplyScalar(dist)));
      } else if (secRef.current) {
        const { n, c, s } = secRef.current;
        const cp: P = [m.center.x, -m.center.z];
        const off = c - (cp[0] * n[0] + cp[1] * n[1]);
        const tp: P = [cp[0] + off * n[0], cp[1] + off * n[1]];
        target.set(tp[0], m.heightM * 0.45, -tp[1]);
        // From the kept side's opposite (looking at the cut face), a little to the side and above.
        const away = new THREE.Vector3(-s * n[0] - 0.35 * n[1], 0.35, s * n[1] - 0.35 * n[0]).normalize();
        flyRef.current?.(target, target.clone().addScaledVector(away, dist));
      }
    }
  }, [props.cut, props.cutPos, props.cutAcross, sig]);

  return (
    <div ref={host} style={{ position: "relative", width: "100%", height: props.height ?? 540, borderRadius: 6, overflow: "hidden", background: "#f3f1ea" }}>
      {hover && (
        <div style={{ position: "absolute", left: hover.x + 12, top: hover.y + 10, pointerEvents: "none", background: "rgba(22,33,31,0.88)", color: "#fff",
          fontSize: 12, padding: "4px 8px", borderRadius: 4, whiteSpace: "nowrap", zIndex: 2 }}>{hover.text}</div>
      )}
      {/* North arrow */}
      <div title="North" style={{ position: "absolute", top: 10, right: 10, width: 44, height: 44, borderRadius: 99, background: "rgba(255,255,255,0.88)",
        border: "1px solid #d4d1c7", pointerEvents: "none", zIndex: 2 }}>
        <div ref={northRef} style={{ width: "100%", height: "100%" }}>
          <svg viewBox="-22 -22 44 44" width="44" height="44">
            <polygon points="0,-15 6,4 0,0 -6,4" fill="#1f5c4b" />
            <polygon points="0,15 6,4 0,0 -6,4" fill="#c9c5ba" />
          </svg>
          <span style={{ position: "absolute", left: 0, right: 0, top: -1, textAlign: "center", fontSize: 9, fontWeight: 700, color: "#1f5c4b" }}>N</span>
        </div>
      </div>
    </div>
  );
}

function disposeModel(m: Built | null) {
  m?.group.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.isMesh) { mesh.geometry.dispose(); (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach((x) => x.dispose()); }
  });
}
