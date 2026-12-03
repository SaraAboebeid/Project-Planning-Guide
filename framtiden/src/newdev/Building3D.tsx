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
  /** Existing buildings and trees around the site, drawn translucent white. */
  surroundings?: Surroundings | null;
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
  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    g.computeVertexNormals();
    return g;
  }
}

const dirOf = (deg: number) => ["north", "east", "south", "west"][Math.round((((deg % 360) + 360) % 360) / 90) % 4]!;

interface Built { group: THREE.Group; size: THREE.Vector3; center: THREE.Vector3; heightM: number; meshes: THREE.Mesh[]; lat0: number; lon0: number }

/* ── Surroundings: existing buildings and trees as a translucent white model ── */
export interface Surroundings {
  buildings: { ring: [number, number][]; heightM: number }[];
  trees: { lon: number; lat: number; h: number; crown: number }[];
}
const GHOST = { color: "#ffffff", opacity: 0.5 };

function buildSurroundings(s: Surroundings, lat0: number, lon0: number): THREE.Group {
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
const EXTRA_COLORS: Record<string, string> = {
  rafters: "#d9b382", boarding: "#c8a165", roofing: "#3d4246",
  balcony: "#c9c6bd", deck: "#c9c6bd", canopy: "#6f767b", railing: "#46505a", dormer_roof: "#3d4246",
};
const EXTRA_LABEL: Record<string, string> = {
  rafters: "Rafters", boarding: "Roof boarding", roofing: "Roofing", balcony: "Balcony", deck: "Access deck",
  canopy: "Entrance canopy", railing: "Railing", dormer: "Dormer", dormer_roof: "Dormer roof",
};

type Kind = AssemblyPart | "glass" | "slab" | "extra";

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
  const mx = 111_320 * Math.cos((lat0 * Math.PI) / 180), my = 110_540;

  for (const b of p.buildings) {
    const poly = clean(b.ring, lat0, lon0);
    if (poly.length < 3) continue;
    outlines.push(poly);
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

    // Intermediate floors: slabs inside the walls.
    const inner = offsetPoly(poly, wallT);
    const slabShape = new THREE.Shape(inner.map(([x, y]) => new THREE.Vector2(x, y)));
    for (let f = 1; f < floors; f++) {
      const g = new THREE.ExtrudeGeometry(slabShape, { depth: p.slab.thicknessM, bevelEnabled: false });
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
      const shape = gable ? new THREE.Shape(inner.map(([x, yy]) => new THREE.Vector2(x, yy))) : outerShape;
      if (gable) y = H - roofLayers.reduce((s, l) => s + l.t, 0);   // insulation on the top storey's ceiling
      for (const l of roofLayers) {
        const g = new THREE.ExtrudeGeometry(shape, { depth: l.t, bevelEnabled: false });
        g.rotateX(-Math.PI / 2); g.translate(0, y, 0); y += l.t;
        addGeom(group, g, "roof", l.mat, p);
      }
    }
    if (gable && heatedAttic) {
      // A heated attic: an ordinary floor slab under it.
      const g2 = new THREE.ExtrudeGeometry(slabShape, { depth: p.slab.thicknessM, bevelEnabled: false });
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
  return { group, size, center, heightM: maxH, meshes, lat0, lon0 };
}

function addGeom(group: THREE.Group, g: THREE.BufferGeometry, part: string, mat: string, p: Building3DProps) {
  const m = new THREE.Mesh(g, materialFor(part, mat, p));
  m.castShadow = part !== "glass"; m.receiveShadow = true;
  m.userData = { part, mat };
  group.add(m);
}

function materialFor(part: string, mat: string, p: Building3DProps): THREE.Material {
  if (part === "glass") return new THREE.MeshStandardMaterial({ color: "#8fb8cc", roughness: 0.08, metalness: 0.3, transparent: true, opacity: 0.55, side: THREE.DoubleSide });
  if (part === "slab") return new THREE.MeshStandardMaterial({ color: p.slab.color, roughness: 0.9, side: THREE.DoubleSide, shadowSide: THREE.BackSide });
  if (part === "extra") return new THREE.MeshStandardMaterial({
    color: EXTRA_COLORS[mat] ?? "#888", roughness: mat === "railing" ? 0.4 : 0.85, metalness: mat === "railing" ? 0.4 : 0, side: THREE.DoubleSide, shadowSide: THREE.BackSide,
    // Railings read as bars / mesh: see-through, so the façade behind stays visible.
    ...(mat === "railing" ? { transparent: true, opacity: 0.6, depthWrite: false } : {}),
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
  const flyRef = useRef<((target: THREE.Vector3, pos: THREE.Vector3) => void) | null>(null);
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
          text: `${EXTRA_LABEL[ud.mat] ?? ud.mat}${roofCover ? " · cold attic: insulation is on the attic floor" : " · from the Rhino model"}` });
        renderer.domElement.style.cursor = roofCover ? "pointer" : "";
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
    b.model?.addons?.length, b.model?.dormers?.length]), props.placements, props.layers, props.slab,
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
    if (props.cut === "none" || !m) { t.renderer.clippingPlanes = []; lastCut.current = "none"; return; }
    if (props.cut === "plan") {
      t.plane.normal.set(0, -1, 0);
      t.plane.constant = 0.05 + props.cutPos * (m.heightM + 1);
    } else {
      // Keep the half away from the camera, so the cut face looks at the viewer.
      const axis = props.cutAcross ? "z" : "x";
      const c = m.center[axis] - m.size[axis] / 2 + props.cutPos * m.size[axis];
      const s = t.camera.position[axis] < c ? 1 : -1;     // keep coordinates on the far side
      t.plane.normal.set(axis === "x" ? s : 0, 0, axis === "z" ? s : 0);
      t.plane.constant = -s * c;
    }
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
      } else {
        const axis = props.cutAcross ? "z" : "x";
        target[axis] = -t.plane.constant * t.plane.normal[axis];
        target.y = m.heightM * 0.45;
        const away = new THREE.Vector3(axis === "x" ? -t.plane.normal.x : 0, 0.35, axis === "z" ? -t.plane.normal.z : 0)
          .add(new THREE.Vector3(axis === "x" ? 0 : 0.35, 0, axis === "z" ? 0 : 0.35)).normalize();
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
    </div>
  );
}

function disposeModel(m: Built | null) {
  m?.group.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.isMesh) { mesh.geometry.dispose(); (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).forEach((x) => x.dispose()); }
  });
}
