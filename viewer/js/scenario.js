// scenario.js — design scenario in the 3D viewer: take existing buildings away,
// add new ones, or replace one with a new building on the same footprint. The
// analyses (sun-hours, incident radiation, thermal comfort) send the scenario
// with every request, so they shade with the EDITED city (backend
// _analysis_buildings). Classic script: shares globals with cesium.js/ui.js
// (viewer, DATA, googleTileset, osmBuildings, buildingPrimitives).
//
//   Removed   hidden in the data view (one instance, no rebuild) and cut out of
//             the photorealistic / OSM meshes with clipping polygons; a dashed
//             red outline marks where it stood.
//   Added     extruded polygons on the ground (storeys × floor height), purple.
//   Saved     per city in this browser (localStorage), so a reload keeps it.

let _scMode = null;                 // null | "add" | "remove" | "replace"
let _scHandler = null;
let _scDraft = [];                  // [lon, lat] corners while drawing
let _scDraftEnt = null;
let _scRubber = null;               // last mouse position while drawing
const _sc = {
  removed: new Map(),               // DATA index → { ring, c: [lon, lat], label }
  added: [],                        // { id, name, ring, floors, fh }
  useInAnalyses: true,
};
const _scEntities = new Map();      // key → [Cesium.Entity]
let _scFloors = 5, _scFloorH = 3.0;
let _scNextId = 1;
let _scSel = null;                  // id of the new building the Storeys / Floor height boxes edit

const _SC_ADD_COLOR = "#A78DC5";
const _SC_GONE_COLOR = "#E2483B";

function _scCityId() { return (window.VIEWER_CITY && window.VIEWER_CITY.id) || "gothenburg"; }
function _scKey() { return "ppg-scenario-" + _scCityId(); }

// ── What the analyses receive ─────────────────────────────────────────────────
window.getScenarioPayload = function () {
  if (!_sc.useInAnalyses || (!_sc.removed.size && !_sc.added.length)) return null;
  return {
    removed: [..._sc.removed.values()].map(r => r.ring),
    added: _sc.added.map(a => ({ ring: a.ring, height_m: a.floors * a.fh, floors: a.floors })),
  };
};
window.isScenarioRemoved = function (i) { return _sc.removed.has(i); };

// ── Geometry helpers ──────────────────────────────────────────────────────────
function _scRingOf(i) {
  const b = DATA[i];
  const r = b && b.coordinates && b.coordinates[0];
  if (!r || r.length < 3) return null;
  const last = r[r.length - 1];
  return (r[0][0] === last[0] && r[0][1] === last[1]) ? r.slice(0, -1) : r.slice();
}
function _scCentroid(ring) {
  let x = 0, y = 0;
  for (const [lo, la] of ring) { x += lo; y += la; }
  return [x / ring.length, y / ring.length];
}
/** Ring grown outwards by `m` metres around its centroid — enough for the
 *  clipping cut to take the whole facade off the photorealistic mesh. */
function _scGrow(ring, m) {
  const [cx, cy] = _scCentroid(ring);
  const mx = 111320 * Math.cos(cy * Math.PI / 180), my = 110540;
  return ring.map(([lo, la]) => {
    const dx = (lo - cx) * mx, dy = (la - cy) * my;
    const d = Math.hypot(dx, dy) || 1;
    const k = (d + m) / d;
    return [cx + dx * k / mx, cy + dy * k / my];
  });
}
function _scBase(lon, lat) {
  return window.getBuildingBaseOffset ? window.getBuildingBaseOffset(lon, lat) : 0;
}
function _scPickLonLat(pos) {
  let cart = null;
  try { cart = viewer.scene.pickPosition(pos); } catch (_) {}
  if (!cart && viewer.scene.globe) {
    const ray = viewer.camera.getPickRay(pos);
    if (ray) cart = viewer.scene.globe.pick(ray, viewer.scene);
  }
  if (!cart) { try { cart = viewer.camera.pickEllipsoid(pos, viewer.scene.globe.ellipsoid); } catch (_) {} }
  if (!cart) return null;
  const c = Cesium.Cartographic.fromCartesian(cart);
  return [Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude)];
}
function _scLabel(i) {
  const b = DATA[i] || {};
  return b.address || ("Building " + (i + 1));
}

// ── Drawing the scenario ──────────────────────────────────────────────────────
function _scClearEntities(key) {
  for (const e of (_scEntities.get(key) || [])) viewer.entities.remove(e);
  _scEntities.delete(key);
}

function _scDrawRemoved(i, rec) {
  _scClearEntities("r" + i);
  const flat = [];
  for (const [lo, la] of rec.ring.concat([rec.ring[0]])) flat.push(lo, la);
  const e = viewer.entities.add({
    polyline: {
      positions: Cesium.Cartesian3.fromDegreesArray(flat), width: 3, clampToGround: true,
      material: new Cesium.PolylineDashMaterialProperty({ color: Cesium.Color.fromCssColorString(_SC_GONE_COLOR), dashLength: 12 }),
    },
  });
  _scEntities.set("r" + i, [e]);
}

function _scDrawAdded(a) {
  _scClearEntities("a" + a.id);
  const [cx, cy] = _scCentroid(a.ring);
  const base = _scBase(cx, cy);
  const h = a.floors * a.fh;
  const flat = [];
  for (const [lo, la] of a.ring) flat.push(lo, la);
  const body = viewer.entities.add({
    polygon: {
      hierarchy: Cesium.Cartesian3.fromDegreesArray(flat),
      height: base, extrudedHeight: base + h,
      material: Cesium.Color.fromCssColorString(_SC_ADD_COLOR).withAlpha(0.88),
      outline: true, outlineColor: Cesium.Color.WHITE.withAlpha(0.8),
    },
  });
  body._scenarioAddedId = a.id;
  const label = viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(cx, cy, base + h + 2),
    label: {
      text: a.name + " · " + a.floors + " fl.", font: "600 12px Inter, system-ui, sans-serif",
      fillColor: Cesium.Color.WHITE, outlineColor: Cesium.Color.BLACK, outlineWidth: 3,
      style: Cesium.LabelStyle.FILL_AND_OUTLINE, verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
      disableDepthTestDistance: Number.POSITIVE_INFINITY, scale: 0.9,
    },
  });
  _scEntities.set("a" + a.id, [body, label]);
}

/** Cut the removed buildings out of the photorealistic and OSM meshes. */
let _scClipFor = new WeakMap();
function _scApplyClipping() {
  const rings = [..._sc.removed.values()].map(r => _scGrow(r.ring, 1.5));
  const sets = [];
  try { if (typeof googleTileset !== "undefined" && googleTileset) sets.push(googleTileset); } catch (_) {}
  try { if (typeof osmBuildings !== "undefined" && osmBuildings) sets.push(osmBuildings); } catch (_) {}
  for (const ts of sets) {
    try {
      if (!rings.length) {
        if (_scClipFor.get(ts)) { ts.clippingPolygons = undefined; _scClipFor.delete(ts); }
        continue;
      }
      const sig = JSON.stringify(rings);
      if (_scClipFor.get(ts) === sig) continue;
      ts.clippingPolygons = new Cesium.ClippingPolygonCollection({
        polygons: rings.map(r => {
          const flat = [];
          for (const [lo, la] of r) flat.push(lo, la);
          return new Cesium.ClippingPolygon({ positions: Cesium.Cartesian3.fromDegreesArray(flat) });
        }),
      });
      _scClipFor.set(ts, sig);
    } catch (err) {
      console.warn("Scenario: clipping not supported here -", err && err.message);
    }
  }
  viewer.scene.requestRender && viewer.scene.requestRender();
}

// ── Editing ───────────────────────────────────────────────────────────────────
function _scRemove(i) {
  if (i == null || !DATA[i] || _sc.removed.has(i)) return;
  const ring = _scRingOf(i);
  if (!ring) return;
  _sc.removed.set(i, { ring, c: _scCentroid(ring), label: _scLabel(i) });
  if (window.setBuildingShown) window.setBuildingShown(i, false);
  if (window.setSelectedBuilding) window.setSelectedBuilding(null);
  _scDrawRemoved(i, _sc.removed.get(i));
  _scChanged();
}
function _scRestore(i) {
  if (!_sc.removed.has(i)) return;
  _sc.removed.delete(i);
  _scClearEntities("r" + i);
  if (window.setBuildingShown && !window.setBuildingShown(i, true) && window.rebuildBuildings) window.rebuildBuildings();
  _scChanged();
}
function _scAdd(ring, opts) {
  const a = { id: _scNextId++, ring, floors: Math.max(1, Math.round(opts.floors)), fh: opts.fh,
              name: opts.name || ("New " + (_sc.added.length + 1)) };
  _sc.added.push(a);
  _scSel = a.id;                    // the boxes now edit the building just drawn
  _scDrawAdded(a);
  _scChanged();
  _scSyncInputs();
  return a;
}
function _scDeleteAdded(id) {
  _sc.added = _sc.added.filter(a => a.id !== id);
  _scClearEntities("a" + id);
  if (_scSel === id) _scSel = null;
  _scChanged();
  _scSyncInputs();
}
/** Storeys / floor height of one new building: redraw it at once. */
function _scSetSize(id, floors, fh) {
  const a = _sc.added.find(q => q.id === id);
  if (!a) return;
  if (floors != null && floors >= 1) a.floors = Math.min(40, Math.round(floors));
  if (fh != null && fh >= 2.4 && fh <= 8) a.fh = fh;
  _scDrawAdded(a);
  viewer.scene.requestRender && viewer.scene.requestRender();
  _scSave();
}
/** Show the selected building's values in the panel boxes (or the defaults). */
function _scSyncInputs() {
  const a = _sc.added.find(q => q.id === _scSel);
  const f = document.getElementById("scenario-floors"), h = document.getElementById("scenario-fh");
  const t = document.getElementById("scenario-target");
  if (f && document.activeElement !== f) f.value = a ? a.floors : _scFloors;
  if (h && document.activeElement !== h) h.value = a ? a.fh : _scFloorH;
  if (t) t.textContent = a ? "Editing: " + a.name : "For the next new building";
}

function _scChanged() {
  _scApplyClipping();
  _scSave();
  _scRenderList();
}

function _scFinishDraft() {
  if (_scDraft.length >= 3) _scAdd(_scDraft.slice(), { floors: _scFloors, fh: _scFloorH });
  _scDraft = [];
  _scDrawDraft();
}

function _scDrawDraft() {
  if (_scDraftEnt) { viewer.entities.remove(_scDraftEnt); _scDraftEnt = null; }
  const pts = _scDraft.concat(_scRubber && _scMode === "add" && _scDraft.length ? [_scRubber] : []);
  if (pts.length < 2) { viewer.scene.requestRender && viewer.scene.requestRender(); return; }
  const flat = [];
  for (const [lo, la] of pts.concat(pts.length >= 3 ? [pts[0]] : [])) flat.push(lo, la);
  _scDraftEnt = viewer.entities.add({
    polyline: { positions: Cesium.Cartesian3.fromDegreesArray(flat), width: 2.5, clampToGround: true,
                material: Cesium.Color.fromCssColorString("#2FB477") },
  });
}

function _scClick(ev) {
  if (_scMode === "add") {
    const p = _scPickLonLat(ev.position);
    if (p) { _scDraft.push(p); _scDrawDraft(); }
    return;
  }
  // A click on a building added in this scenario: remove it (both modes).
  const hit = viewer.scene.pick(ev.position);
  if (hit && hit.id && hit.id._scenarioAddedId) { _scDeleteAdded(hit.id._scenarioAddedId); return; }
  const i = window.pickBuildingIndexAt ? window.pickBuildingIndexAt(ev.position) : null;
  if (i == null) return;
  if (_scMode === "remove") { _scRemove(i); return; }
  if (_scMode === "replace") {
    const ring = _scRingOf(i);
    if (!ring) return;
    const name = "Replaces " + _scLabel(i);
    _scRemove(i);
    _scAdd(ring, { floors: _scFloors, fh: _scFloorH, name });
  }
}
function _scMove(ev) {
  if (_scMode !== "add" || !_scDraft.length) return;
  _scRubber = _scPickLonLat(ev.endPosition);
  _scDrawDraft();
}
function _scKeydown(e) {
  if (!_scMode) return;
  if (e.key === "Escape") { if (_scDraft.length) { _scDraft = []; _scDrawDraft(); } else _scSetMode(null); }
  else if (e.key === "Enter" && _scMode === "add") _scFinishDraft();
  else if ((e.key === "Backspace" || e.key === "u") && _scMode === "add" && _scDraft.length) { _scDraft.pop(); _scDrawDraft(); e.preventDefault(); }
}

function _scSetMode(mode) {
  _scMode = (_scMode === mode) ? null : mode;
  window._scenarioEditing = !!_scMode;
  _scDraft = []; _scRubber = null; _scDrawDraft();
  // The site analyses also listen for map clicks: close them while editing.
  if (_scMode) {
    try { if (typeof _shActive !== "undefined" && _shActive && typeof _shExit === "function") _shExit(); } catch (_) {}
    try { if (typeof _irActive !== "undefined" && _irActive && typeof _irExit === "function") _irExit(); } catch (_) {}
    try { if (typeof _tcActive !== "undefined" && _tcActive && typeof _tcExit === "function") _tcExit(); } catch (_) {}
  }
  if (_scMode && !_scHandler) {
    _scHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    _scHandler.setInputAction(_scClick, Cesium.ScreenSpaceEventType.LEFT_CLICK);
    _scHandler.setInputAction(_scMove, Cesium.ScreenSpaceEventType.MOUSE_MOVE);
    _scHandler.setInputAction(() => { if (_scMode === "add") _scFinishDraft(); }, Cesium.ScreenSpaceEventType.RIGHT_CLICK);
    // Double-click would otherwise zoom the camera while finishing an outline.
    _scHandler.setInputAction(() => { if (_scMode === "add") { _scDraft.pop(); _scFinishDraft(); } }, Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
    document.addEventListener("keydown", _scKeydown);
  } else if (!_scMode && _scHandler) {
    _scHandler.destroy(); _scHandler = null;
    document.removeEventListener("keydown", _scKeydown);
  }
  _scRenderModes();
}

// ── Saving per city ───────────────────────────────────────────────────────────
function _scSave() {
  try {
    localStorage.setItem(_scKey(), JSON.stringify({
      removed: [..._sc.removed.entries()].map(([i, r]) => ({ i, c: r.c, ring: r.ring, label: r.label })),
      added: _sc.added, use: _sc.useInAnalyses,
    }));
  } catch (_) { /* storage blocked: the scenario just isn't kept */ }
}
function _scLoad() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem(_scKey()) || "null"); } catch (_) {}
  if (!s) return;
  _sc.useInAnalyses = s.use !== false;
  for (const r of s.removed || []) {
    // The data file can be rebuilt (indices shift): trust the index only if its
    // building is still where it was, else look the building up by position.
    let i = r.i;
    const ring = DATA[i] && _scRingOf(i);
    const ok = ring && Math.abs(_scCentroid(ring)[0] - r.c[0]) < 1e-5 && Math.abs(_scCentroid(ring)[1] - r.c[1]) < 1e-5;
    if (!ok) i = (typeof buildingIndexAtLonLat === "function") ? buildingIndexAtLonLat(r.c[0], r.c[1]) : null;
    if (i == null || !DATA[i]) continue;
    _sc.removed.set(i, { ring: _scRingOf(i), c: r.c, label: r.label || _scLabel(i) });
    _scDrawRemoved(i, _sc.removed.get(i));
  }
  for (const a of s.added || []) {
    const rec = { id: _scNextId++, ring: a.ring, floors: a.floors, fh: a.fh, name: a.name };
    _sc.added.push(rec);
    _scDrawAdded(rec);
  }
  // Buildings drawn before the scenario was read still show: rebuild once.
  if (_sc.removed.size && window.rebuildBuildings) window.rebuildBuildings();
  _scApplyClipping();
  _scRenderList();
}

// ── Panel ─────────────────────────────────────────────────────────────────────
const _SC_HINT = {
  add: "Click the corners of the new building on the map; right-click, double-click or Enter to finish. Backspace removes the last corner, Esc cancels.",
  remove: "Click a building to take it away. Click a new (purple) building to delete it.",
  replace: "Click an existing building: it is taken away and a new one with the storeys below is put on the same footprint.",
};

function _scRenderModes() {
  document.querySelectorAll(".sc-mode-btn").forEach(b => {
    const on = b.dataset.mode === _scMode;
    b.style.background = on ? "rgba(167,141,197,0.28)" : "transparent";
    b.style.borderColor = on ? _SC_ADD_COLOR : "var(--sb-border)";
  });
  const hint = document.getElementById("scenario-hint");
  if (hint) hint.textContent = _scMode ? _SC_HINT[_scMode] : "Choose what to do, then click on the map.";
}

function _scRenderList() {
  const el = document.getElementById("scenario-list");
  if (!el) return;
  const row = "display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--sb-text);padding:3px 0;border-bottom:1px solid var(--sb-border)";
  const x = "margin-left:auto;cursor:pointer;border:0;background:transparent;color:var(--sb-muted);font-size:12px";
  let html = "";
  const box = "font-size:10.5px;padding:1px 3px;border-radius:4px;border:1px solid var(--sb-border);background:transparent;color:var(--sb-text)";
  if (_sc.added.length) {
    html += '<div style="font-size:9.5px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--sb-muted);margin:6px 0 2px">New buildings · click one to edit it</div>';
    for (const a of _sc.added) {
      const sel = a.id === _scSel;
      html += `<div data-sel="${a.id}" style="${row};cursor:pointer;${sel ? "background:rgba(167,141,197,0.16);border-radius:5px;padding-left:4px" : ""}">` +
        `<span style="width:8px;height:8px;border-radius:2px;background:${_SC_ADD_COLOR};flex:none"></span>` +
        `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:92px" title="${a.name}">${a.name}</span>` +
        `<input type="number" min="1" max="40" step="1" value="${a.floors}" data-floors="${a.id}" title="Storeys" style="width:38px;${box}">fl` +
        `<input type="number" min="2.4" max="8" step="0.1" value="${a.fh}" data-fh="${a.id}" title="Floor height (m)" style="width:42px;${box}">m` +
        `<button data-del="${a.id}" title="Delete" style="${x}">✕</button></div>`;
    }
  }
  if (_sc.removed.size) {
    html += '<div style="font-size:9.5px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--sb-muted);margin:8px 0 2px">Removed</div>';
    for (const [i, r] of _sc.removed) {
      html += `<div style="${row}"><span style="width:8px;height:8px;border-radius:2px;border:1.5px dashed ${_SC_GONE_COLOR};flex:none"></span>` +
        `<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px" title="${r.label}">${r.label}</span>` +
        `<button data-restore="${i}" title="Put it back" style="${x}">↺</button></div>`;
    }
  }
  if (!html) html = '<div style="font-size:10.5px;color:var(--sb-muted);padding:4px 0">No changes yet - the city is as it stands today.</div>';
  el.innerHTML = html;
  el.querySelectorAll("[data-del]").forEach(b => b.onclick = () => _scDeleteAdded(+b.dataset.del));
  el.querySelectorAll("[data-restore]").forEach(b => b.onclick = () => _scRestore(+b.dataset.restore));
  // Applied as you type (not only when the box loses focus).
  el.querySelectorAll("[data-floors]").forEach(inp => inp.oninput = () => {
    _scSel = +inp.dataset.floors; _scSetSize(_scSel, +inp.value, null); _scSyncInputs();
  });
  el.querySelectorAll("[data-fh]").forEach(inp => inp.oninput = () => {
    _scSel = +inp.dataset.fh; _scSetSize(_scSel, null, +inp.value); _scSyncInputs();
  });
  el.querySelectorAll("[data-sel]").forEach(r => r.onclick = (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "BUTTON") return;
    _scSel = +r.dataset.sel; _scSyncInputs(); _scRenderList();
  });
  const sum = document.getElementById("scenario-summary");
  if (sum) sum.textContent = (_sc.added.length || _sc.removed.size)
    ? `${_sc.added.length} new · ${_sc.removed.size} removed` : "";
}

function _injectScenario() {
  const group = document.getElementById("environmental-tools")
             || document.querySelector(".analysis-tools-group")
             || document.querySelector("#urban-analysis-section .overlay-group")
             || document.querySelector("#buildings-content .overlay-group");
  if (!group || document.getElementById("btn-scenario")) return;
  const lbl = document.createElement("div");
  lbl.textContent = "Design scenario";
  lbl.style.cssText = "font-size:9.5px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);padding:10px 2px 4px";
  const btn = document.createElement("button");
  btn.className = "overlay-btn";
  btn.id = "btn-scenario";
  btn.setAttribute("aria-pressed", "false");
  btn.innerHTML = '<span class="overlay-check"></span><span class="base-name">Add / remove buildings</span><span class="layer-pill" id="scenario-summary"></span>';
  const panel = document.createElement("div");
  panel.id = "scenario-panel";
  panel.style.cssText = "display:none;padding:8px 10px;margin:4px 0 8px;border-radius:8px;background:var(--sb-surface);border:1px solid var(--sb-border)";
  const mbtn = (mode, label) => `<button class="sc-mode-btn" data-mode="${mode}" style="flex:1;padding:5px 4px;border-radius:6px;font-size:10.5px;font-weight:600;cursor:pointer;border:1px solid var(--sb-border);background:transparent;color:var(--sb-text)">${label}</button>`;
  const num = (id, label, val, step, unit) =>
    `<label style="display:flex;flex-direction:column;gap:2px;font-size:9.5px;color:var(--sb-muted);flex:1">${label}` +
    `<span style="display:flex;align-items:center;gap:3px"><input id="${id}" type="number" value="${val}" step="${step}" style="width:100%;font-size:11px;padding:3px 5px;border-radius:5px;border:1px solid var(--sb-border);background:transparent;color:var(--sb-text)">${unit}</span></label>`;
  panel.innerHTML =
    `<div style="display:flex;gap:4px;margin-bottom:6px">${mbtn("add", "＋ Add")}${mbtn("replace", "⟳ Replace")}${mbtn("remove", "✕ Remove")}</div>` +
    `<div id="scenario-hint" style="font-size:10px;color:var(--sb-muted);line-height:1.4;margin-bottom:8px"></div>` +
    `<div id="scenario-target" style="font-size:9.5px;font-weight:600;color:var(--sb-text);margin-bottom:3px">For the next new building</div>` +
    `<div style="display:flex;gap:6px;margin-bottom:6px">${num("scenario-floors", "Storeys", _scFloors, 1, "")}${num("scenario-fh", "Floor height", _scFloorH, 0.1, "m")}</div>` +
    `<div id="scenario-list" style="max-height:180px;overflow:auto"></div>` +
    `<label style="display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--sb-text);margin-top:8px;cursor:pointer">` +
      `<input id="scenario-use" type="checkbox" ${_sc.useInAnalyses ? "checked" : ""}> Use this scenario in the site analyses</label>` +
    `<div style="font-size:9.5px;color:var(--sb-muted);line-height:1.4;margin-top:4px">Sun-hours, incident radiation and thermal comfort shade with the edited city. Untick to compare with today.</div>` +
    `<div style="display:flex;gap:6px;margin-top:8px">` +
      `<button id="scenario-done" style="flex:1;padding:5px;border-radius:6px;font-size:10.5px;font-weight:600;cursor:pointer;border:1px solid var(--sb-border);background:transparent;color:var(--sb-text)">Done editing</button>` +
      `<button id="scenario-clear" style="flex:1;padding:5px;border-radius:6px;font-size:10.5px;font-weight:600;cursor:pointer;border:1px solid rgba(239,68,68,0.45);background:rgba(239,68,68,0.08);color:#b91c1c">Clear scenario</button>` +
    `</div>`;

  // Before the site analyses, so editing reads as the step before analysing.
  const first = document.getElementById("site-analysis-label") || document.getElementById("btn-overlay-sunhours");
  if (first) { group.insertBefore(lbl, first); group.insertBefore(btn, first); group.insertBefore(panel, first); }
  else { group.appendChild(lbl); group.appendChild(btn); group.appendChild(panel); }

  panel.querySelectorAll(".sc-mode-btn").forEach(b => b.onclick = () => _scSetMode(b.dataset.mode));
  // The boxes set the next building's size AND resize the selected new building.
  panel.querySelector("#scenario-floors").oninput = e => {
    const v = Math.round(+e.target.value);
    if (!(v >= 1)) return;
    _scFloors = Math.min(40, v);
    if (_scSel != null) { _scSetSize(_scSel, _scFloors, null); _scRenderList(); }
  };
  panel.querySelector("#scenario-fh").oninput = e => {
    const v = +e.target.value;
    if (!(v >= 2.4 && v <= 8)) return;
    _scFloorH = v;
    if (_scSel != null) { _scSetSize(_scSel, null, _scFloorH); _scRenderList(); }
  };
  panel.querySelector("#scenario-use").onchange = e => { _sc.useInAnalyses = e.target.checked; _scSave(); };
  panel.querySelector("#scenario-done").onclick = () => { if (_scMode) _scSetMode(_scMode); };
  panel.querySelector("#scenario-clear").onclick = () => {
    if (!_sc.added.length && !_sc.removed.size) return;
    if (!confirm("Remove every change in this scenario?")) return;
    for (const a of _sc.added.slice()) _scClearEntities("a" + a.id);
    const had = _sc.removed.size;
    for (const i of [..._sc.removed.keys()]) _scClearEntities("r" + i);
    _sc.added = []; _sc.removed.clear(); _scSel = null;
    _scSyncInputs();
    if (had && window.rebuildBuildings) window.rebuildBuildings();
    _scChanged();
  };
  btn.addEventListener("click", () => {
    const open = panel.style.display === "none";
    panel.style.display = open ? "block" : "none";
    btn.classList.toggle("active", open);
    btn.setAttribute("aria-pressed", String(open));
    if (!open && _scMode) _scSetMode(_scMode);
  });
  _scRenderModes();
  _scRenderList();
}

(function initScenario() {
  if (typeof viewer === "undefined" || !viewer || typeof DATA === "undefined" || !DATA || !DATA.length) {
    setTimeout(initScenario, 500); return;
  }
  _injectScenario();
  _scLoad();
  // The photorealistic / OSM tiles may load after the scenario: keep the cut-outs on.
  setInterval(_scApplyClipping, 3000);
})();
