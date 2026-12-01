// Viewer bootstrap: resolves the active country/city, loads that location's
// building payload, then wires the viewer scripts in their existing order.
//
// VIEWER_PROFILE is emitted per country by build.py (see gothenburg_3d.meta.js /
// uk_3d.meta.js). The country decides which data layers exist; the city decides
// where the camera starts and which payload to fetch. Both can be overridden from
// the query string, which is how the React MapViewer pages switch cities:
//
//     /uk_3d.html?city=birmingham
//
// Everything downstream reads window.VIEW_CENTER and window.VIEWER_CITY rather
// than a build-time constant, so one viewer serves every location.

(async function bootViewer() {
  if (window.location.protocol === 'file:') {
    document.getElementById('loading').innerHTML =
      '<div style="text-align:center;padding:40px;max-width:440px">' +
      '<div style="font-size:48px;margin-bottom:16px">&#128274;</div>' +
      '<h1 style="color:#96D74C;font-size:18px;margin-bottom:12px">Run via local server</h1>' +
      '<p style="color:#94a3b8;font-size:13px;line-height:1.8">Cesium cannot load its 3D engine from <b>file://</b>.<br><br>' +
      'Open a terminal in the project folder and run:<br><br>' +
      '<code style="background:rgba(255,255,255,0.1);padding:8px 20px;border-radius:8px;font-size:14px">python launch.py</code><br><br>' +
      'Your browser will open automatically at<br><b style="color:#c1afd6">http://localhost:8765</b></p>' +
      '</div>';
    throw new Error('file:// not supported');
  }

  const versionSuffix = typeof VIEWER_BUILD_VERSION === 'string' ? `?v=${encodeURIComponent(VIEWER_BUILD_VERSION)}` : '';

  // ── Resolve the active location ────────────────────────────────────────
  // Falls back to a single Gothenburg city so a profile-less build still boots.
  const profile = (typeof VIEWER_PROFILE !== 'undefined' && VIEWER_PROFILE) || {
    country: 'se',
    cities: [{ id: 'gothenburg', name: 'Gothenburg', lat: MAP_CENTER.lat, lon: MAP_CENTER.lon, data_file: 'buildings.json' }],
  };

  const params = new URLSearchParams(window.location.search);
  const wanted = (params.get('city') || '').toLowerCase();
  let city = profile.cities.find(c => c.id === wanted);
  // Municipalities built from the home page ("Add municipality") are not in the
  // build-time profile; look them up in the backend's city registry instead.
  if (!city && wanted && profile.country === 'se') {
    try {
      const r = await fetch('/api/se/cities');
      const hit = r.ok && (await r.json()).cities.find(c => c.id === wanted && c.built && c.center);
      if (hit) {
        // center = the densest built-up spot (tools/se/city_view_center.py): look AT it.
        city = { id: hit.id, name: hit.name, lat: hit.center[0], lon: hit.center[1], camera_height: 800, data_file: `buildings_${hit.id}.json`, aim_at_center: true };
        profile.cities.push(city);
      }
    } catch (_) { /* backend unreachable: fall back to the default city */ }
  }
  city = city || profile.cities[0];

  window.VIEWER_PROFILE = profile;
  window.VIEWER_COUNTRY = profile.country;
  window.VIEWER_CITY = city;
  window.VIEW_CENTER = { lon: city.lon, lat: city.lat };
  window.VIEW_HEIGHT = city.camera_height || 800;
  window.VIEW_AIM_AT_CENTER = !!city.aim_at_center;

  // The Swedish page is built as "Gothenburg 3D"; name the city actually loaded
  // (e.g. ?city=malmo) in the tab, the loading screen and the sidebar header.
  if (city.id !== 'gothenburg' && city.name) {
    const swap = (s) => s.replace(/Gothenburg/g, city.name);
    document.title = swap(document.title);
    document.querySelectorAll('#loading h1, #lp-header .lp-title').forEach((el) => { el.textContent = swap(el.textContent); });
  }

  // Data that exists for Gothenburg only (LiDAR trees/roofs/terrain, Västtrafik
  // and Trafikverket feeds). In another Swedish city those controls stay
  // visible but greyed out and unclickable, instead of showing Gothenburg's data.
  window.cityHasLidar = () => !(profile.country === 'se' && city.id !== 'gothenburg');
  window.markCityUnavailable = (el) => {
    if (!el) return;
    el.setAttribute('aria-disabled', 'true');
    el.classList.remove('active');
    el.style.opacity = '0.45';
    el.style.pointerEvents = 'none';
  };
  if (!window.cityHasLidar()) {
    document.querySelectorAll('.bm-thumb[data-mode="terrain"], #btn-base-terrain').forEach((el) => {
      el.setAttribute('aria-disabled', 'true'); el.style.opacity = '0.35'; el.style.pointerEvents = 'none';
    });
    const tt = document.getElementById('traffic-toggle');
    if (tt) {
      tt.disabled = true; tt.style.opacity = '0.45';
      tt.setAttribute('aria-expanded', 'false');
    }
    // The section may already be open (restored state) - hide its rows and
    // switch every control in it off, not just the header.
    const tc = document.getElementById('traffic-content');
    if (tc) {
      tc.classList.add('collapsed');
      tc.style.setProperty('display', 'none', 'important');
      tc.querySelectorAll('button, input').forEach((b) => { b.disabled = true; b.classList.remove('active'); });
    }
  }

  // Optional focus from the caller (e.g. Step 2's "3D view" button passes the
  // bounding box of the selected buildings / neighborhood / area) — open the
  // camera there instead of the city default. ?bbox=north,south,east,west
  const bboxParam = params.get('bbox');
  if (bboxParam) {
    const [north, south, east, west] = bboxParam.split(',').map(Number);
    if ([north, south, east, west].every(Number.isFinite) && north !== south && east !== west) {
      const midLat = (north + south) / 2, midLon = (east + west) / 2;
      const latM = Math.abs(north - south) * 111320;
      const lonM = Math.abs(east - west) * 111320 * Math.cos(midLat * Math.PI / 180);
      const span = Math.max(latM, lonM, 120);
      window.VIEW_CENTER = { lon: midLon, lat: midLat };
      // Frame the whole selection: taller camera for a bigger area, clamped.
      window.VIEW_HEIGHT = Math.min(6000, Math.max(400, span * 1.5));
      window.FOCUS_BBOX = { north, south, east, west };
    }
  }

  // Country gates the Sweden-only layers (Västtrafik, SCB) via CSS.
  document.body.setAttribute('data-country', profile.country);

  const loadScript = (src) => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = `${src}${versionSuffix}`;
    script.async = false;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(script);
  });

  const dataUrl = city.data_file || 'buildings.json';
  // The ?v=<build version> suffix already busts the cache on every rebuild, so
  // let the browser cache this ~58 MB payload between reloads of the same build
  // (was cache:'no-store', which re-downloaded it every single time).
  const response = await fetch(`${dataUrl}${versionSuffix}`, { cache: 'default' });
  if (!response.ok) {
    throw new Error(`Could not load ${dataUrl} (${response.status})`);
  }

  const records = await response.json();
  // Keep a single in-memory copy; avoid re-serializing a very large payload.
  window.DATA = records;

  // Live data-summary counts: fill any #lp-stats element carrying a data-stat
  // attribute from the actual loaded buildings, so the summary is always accurate
  // for the current city (and self-updates when the data changes). Opt-in via the
  // attribute, so viewers without it (e.g. Gothenburg's fixed banner) are untouched.
  try {
    const statFns = {
      epc:    (r) => r.reduce((a, b) => a + (b.has_epc ? 1 : 0), 0),
      tabula: (r) => r.reduce((a, b) => a + (b.tabula_u_wall != null ? 1 : 0), 0),
      year:   (r) => r.reduce((a, b) => a + (b.year != null ? 1 : 0), 0),
      total:  (r) => r.length,
    };
    document.querySelectorAll('#lp-stats [data-stat]').forEach((el) => {
      const fn = statFns[el.getAttribute('data-stat')];
      if (fn) el.textContent = fn(records).toLocaleString('en-US');
    });
  } catch (_) { /* stats are cosmetic; never block the viewer */ }

  // Västtrafik and SCB are Swedish services with no UK equivalent, so they are
  // only loaded for Sweden rather than left to fail at runtime.
  const scripts = [
    'viewer/js/layer_docs.js',   // must precede ui.js — it hydrates the info buttons
    'viewer/js/legend.js',
    'viewer/js/cesium.js',
    'viewer/js/ui.js',
    'viewer/js/pvgis.js',
    'viewer/js/energy_sim.js',
    'viewer/js/facade_inspector.js',
    'viewer/js/search.js',
    'viewer/js/roads.js',
    ...(profile.country === 'se' && city.id === 'gothenburg'   // the transit/road feeds are set up for Gothenburg
      ? ['viewer/js/trafik_canvas.js', 'viewer/js/vasttrafik.js', 'viewer/js/trafikverket.js']
      : []),
    'viewer/js/urban_analysis.js', // Green Accessibility works anywhere (OSM); Heat Island stays SE-only in the UI
    'viewer/js/space_syntax.js', // street-network centrality (/api/urban/space-syntax); no-ops where the HTML has no Space Syntax button (UK)
    'viewer/js/layers.js',
    'viewer/js/vegetation.js',   // DTCC LiDAR-derived trees & shrubs (data is Gothenburg-only; no-ops elsewhere)
    'viewer/js/roofs.js',        // DTCC LiDAR-derived pitched roof caps (Gothenburg-only; no-ops elsewhere)
    'viewer/js/street_network.js', // plain OSM street-network reference underlay (any city; on-demand)
    'viewer/js/sunhours.js',     // direct sun-hours analysis (click a point → coloured disc)
    'viewer/js/incident.js',     // incident solar radiation (EPW sky matrix → kWh/m² disc)
    'viewer/js/comfort.js',      // outdoor thermal comfort (UTCI + solar MRT disc)
    'viewer/js/scenario.js',     // design scenario: add / remove / replace buildings (analyses use it)
    ...(profile.country === 'se' ? ['viewer/js/scb_layers.js'] : []),
    'viewer/js/city_switcher.js',
    // Wires the Display panel's basemap thumbnails. It was never in this list,
    // so the file was served but never executed: the thumbnails had no click
    // handlers and switching display mode did nothing. Loaded last, after
    // layers.js has bound the hidden .base-btn radios it delegates to.
    'viewer/js/display_controls.js',
  ];

  for (const src of scripts) {
    // Classic scripts preserve the existing global-variable architecture.
    // Loading them in order keeps the current viewer behavior intact.
    // eslint-disable-next-line no-await-in-loop
    await loadScript(src);
  }
})().catch((err) => {
  // Any boot failure (data fetch, a script failing to load, JSON parse) used to
  // throw unhandled and leave the viewer stuck forever on the loading screen.
  // Surface it instead so the problem is visible.
  const el = document.getElementById('loading');
  if (el) {
    el.style.display = 'flex';
    el.innerHTML =
      '<div style="text-align:center;padding:40px;max-width:460px">' +
      '<div style="font-size:44px;margin-bottom:14px">&#9888;&#65039;</div>' +
      '<h1 style="color:#F5A623;font-size:17px;margin-bottom:10px">The 3D viewer failed to load</h1>' +
      '<p style="color:#94a3b8;font-size:13px;line-height:1.7">' +
      String((err && err.message) || err).replace(/[<>&]/g, '') +
      '<br><br>Check that the backend/dev server is running, then reload. ' +
      'If it persists, open the browser console for details.</p>' +
      '</div>';
  }
  // eslint-disable-next-line no-console
  console.error('[viewer] boot failed:', err);
});
