/* Šumava forest disturbance — interactive map (MapLibre GL) */
(async function () {
  const PLANNED_YEARS = [2020, 2021, 2022, 2023, 2024, 2025];
  const ZONE_COLORS = { A: '#4f7f68', B: '#93aa82', C: '#c4a462', D: '#9289ae' };
  const YEAR_COLORS = ['#e7cdb0', '#d9ad8a', '#c98c68', '#b46c4c', '#985034', '#773a24', '#552717'];
  const ACCENT = '#a84a32';
  // disturbance type (see TYPE_CFG in scripts/build_site_data.py)
  const TYPE_INFO = {
    clearcut:     { name: 'Clear-cut', color: '#b03a5b',
                    desc: 'Canopy removed: bare soil and slash are bright, the change is abrupt and radar backscatter drops.' },
    dieback:      { name: 'Dry standing wood', color: '#b8862f',
                    desc: 'Dead trees still standing: the stand dries out before it browns, loss deepens gradually and the radar still sees the canopy.' },
    mixed:        { name: 'Mixed or unclear', color: '#6d8ca3',
                    desc: 'Evidence points both ways, often a dying stand that is partly cut.' },
    unclassified: { name: 'Not classified', color: '#9a978f',
                    desc: 'No Sentinel-2 / Sentinel-1 type evidence for this patch.' }
  };
  const TYPE_KEYS = Object.keys(TYPE_INFO);
  const typeOf = p => (TYPE_INFO[p.type] ? p.type : 'unclassified');
  const fmt = (n, d = 0) => n.toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });

  const summary = await fetch('data/summary.json').then(r => r.json());
  const years = summary.years.map(y => y.year).sort();
  const allYears = [...new Set([...PLANNED_YEARS, ...years])].sort();
  const yearColor = y => YEAR_COLORS[Math.max(0, allYears.indexOf(y)) % YEAR_COLORS.length];

  const yearData = await Promise.all(years.map(y => fetch(`data/disturbance_${y}.geojson`).then(r => r.json())));
  const features = yearData.flatMap(fc => fc.features);
  const dist = { type: 'FeatureCollection', features };
  features.forEach(f => { f.properties.type = typeOf(f.properties); });
  const hasTypes = features.some(f => f.properties.type !== 'unclassified');
  const typeColor = ['match', ['get', 'type']];
  TYPE_KEYS.forEach(t => typeColor.push(t, TYPE_INFO[t].color));
  typeColor.push(TYPE_INFO.unclassified.color);

  // yearly Sentinel-2 imagery (PMTiles), see scripts/make_imagery_tiles.py
  const imagery = await fetch('imagery/index.json').then(r => (r.ok ? r.json() : {})).catch(() => ({}));
  const IMG_YEARS = [2019, 2020, 2021, 2022, 2023, 2024, 2025];
  const hasImg = (color, y) => !!(imagery[color] && imagery[color][String(y)]);
  const imgYears = color => IMG_YEARS.filter(y => hasImg(color, y));
  if (window.pmtiles) {
    const proto = new pmtiles.Protocol();
    maplibregl.addProtocol('pmtiles', proto.tile);
  }

  // ---------------- state ----------------
  const hashYear = new URLSearchParams(location.hash.slice(1)).get('year');
  const state = {
    year: hashYear === 'all' ? 'all' : (years.includes(+hashYear) ? +hashYear : years[years.length - 1]),
    zones: new Set(['A', 'B', 'C', 'D']),
    labels: true, zoneFill: true, validated: false,
    types: new Set(TYPE_KEYS),
    colorBy: hasTypes ? 'type' : 'year',   // 'type' | 'year'
    polygons: true,
    compare: true,          // the map is always a before / after swipe
    left: 'a2020', right: 'a2024', swipe: 0.5
  };

  // ---------------- map ----------------
  const map = new maplibregl.Map({
    container: 'map',
    style: 'https://tiles.openfreemap.org/styles/positron',
    center: [13.55, 48.98], zoom: 9.6, maxZoom: 18.5,
    attributionControl: { compact: true }
  });
  window.sumavaMap = map;
  let baseLabel, mapReady = false;   // first label layer of the basemap: imagery goes just below it

  // second map for swipe-compare (imagery + outlines only), camera-synced with the main map
  const map2 = new maplibregl.Map({
    container: 'map2', attributionControl: false, maxZoom: 18.5,
    style: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#f1efe9' } }] },
    center: [13.55, 48.98], zoom: 9.6
  });
  (function syncMaps(a, b) {
    let busy = false;
    const follow = (src, dst) => () => {
      if (busy) return; busy = true;
      dst.jumpTo({ center: src.getCenter(), zoom: src.getZoom(), bearing: src.getBearing(), pitch: src.getPitch() });
      busy = false;
    };
    a.on('move', follow(a, b)); b.on('move', follow(b, a));
  })(map, map2);
  const map2Ready = new Promise(res => map2.on('load', res));

  // ---------------- imagery ----------------
  // Sharp imagery = dated versions of Esri World Imagery (Esri Wayback). Over Šumava they carry:
  //   15423 (2021-05)  Maxar 2010–2012, 50 cm
  //   16245 (2022-04)  Maxar 2018–2020 everywhere, 20–50 cm   ← consistent "before"
  //   22869 (2026-03)  Maxar 2018–2023 patchwork (parts refreshed in 2022–23)
  //   3692  (2026-11)  ČÚZK aerial orthophoto, 27 Apr 2024, 11 cm
  // The year shown on the map is read from Esri's metadata at the map centre, so it is always true.
  const AERIAL = {
    a2011: { label: '2011', release: 15423, meta: 'World_Imagery_Metadata_2021_r07', maxzoom: 19, src: 'Maxar' },
    a2020: { label: '2020', release: 16245, meta: 'World_Imagery_Metadata_2022_r05', maxzoom: 19, src: 'Maxar' },
    a2023: { label: '2023', release: 22869, meta: 'World_Imagery_Metadata_2026_r03', maxzoom: 19, src: 'Maxar' },
    a2024: { label: '2024', release: 3692,  meta: 'World_Imagery_Metadata_2026_r11', maxzoom: 20, src: 'ČÚZK' }
  };
  const WAYBACK = 'https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile';
  // every image a side can show: aerial versions, then Sentinel-2 composites that were exported
  function imgOptions() {
    const o = Object.entries(AERIAL).map(([k, a]) => [k, a.label]);
    ['true', 'false'].forEach(c => IMG_YEARS.filter(y => hasImg(c, y)).forEach(y =>
      o.push([`s2_${c}_${y}`, `Sentinel-2 ${y}${c === 'false' ? ', false colour' : ''}`])));
    return o;
  }
  function imgSource(m, key) {
    const id = `img-${key}`;
    if (!m.getSource(id)) {
      const a = AERIAL[key];
      m.addSource(id, a
        ? { type: 'raster', tiles: [`${WAYBACK}/${a.release}/{z}/{y}/{x}`], tileSize: 256, maxzoom: a.maxzoom,
            attribution: `Imagery © Esri World Imagery Wayback, ${a.src}` }
        : { type: 'raster', url: 'pmtiles://' + new URL(`imagery/${key.slice(3)}.pmtiles`, location.href).href, tileSize: 256,
            attribution: 'Contains modified Copernicus Sentinel-2 data' });
    }
    return id;
  }
  function setImagery(m, key, beforeId) {
    if (m.getLayer('img')) m.removeLayer('img');
    m.addLayer({ id: 'img', type: 'raster', source: imgSource(m, key), paint: { 'raster-fade-duration': 0 } }, beforeId);
  }

  // real capture date of the aerial image at the map centre (Esri imagery metadata)
  const dateCache = new Map();
  async function captureDate(key, lng, lat) {
    const a = AERIAL[key];
    if (!a) return { text: 'summer median, 10 m pixels', year: null };
    const ck = `${key}|${lng.toFixed(2)}|${lat.toFixed(2)}`;
    if (dateCache.has(ck)) return dateCache.get(ck);
    let out = { text: '', year: null };
    for (const layer of [2, 3, 4, 5, 6]) {     // 7.5 cm … 1.2 m resolution layers
      const u = `https://metadata.maptiles.arcgis.com/arcgis/rest/services/${a.meta}/MapServer/${layer}/query` +
        `?geometry=${lng},${lat}&geometryType=esriGeometryPoint&inSR=4326&outFields=SRC_DATE2,SRC_RES&returnGeometry=false&f=json`;
      try {
        const f = (await fetch(u).then(r => r.json())).features;
        if (f && f.length) {
          const { SRC_DATE2: d, SRC_RES: res } = f[0].attributes;
          const date = new Date(d).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
          out = { text: `${date} · ${res < 0.2 ? fmt(res * 100) + ' cm' : fmt(res, 1) + ' m'} · ${a.src}`,
                  year: new Date(d).getUTCFullYear() };
          break;
        }
      } catch (e) { break; }
    }
    dateCache.set(ck, out);
    return out;
  }
  let dateTimer;
  function updateDates() {
    clearTimeout(dateTimer);
    dateTimer = setTimeout(async () => {
      const c = map.getCenter();
      for (const side of ['left', 'right']) {
        const key = state[side];
        const d = await captureDate(key, c.lng, c.lat);
        if (state[side] !== key) continue;
        $(`date-${side}`).textContent = d.text;
        // the big label shows the real capture year here, not the nominal one
        const opt = $(`sel-${side}`).selectedOptions[0];
        if (opt && AERIAL[key]) opt.textContent = d.year ? String(d.year) : AERIAL[key].label;
      }
    }, 250);
  }
  map.on('moveend', updateDates);

  map.addControl(new maplibregl.NavigationControl({ visualizePitch: false }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');

  map.on('load', () => {
    baseLabel = map.getStyle().layers.find(l => l.type === 'symbol')?.id;

    map.addSource('zones', { type: 'geojson', data: 'data/zones.geojson' });
    map.addSource('zone-labels', { type: 'geojson', data: 'data/zone_labels.geojson' });
    map.addSource('dist', { type: 'geojson', data: dist, promoteId: 'id' });

    const zoneColor = ['match', ['get', 'zone'], 'A', ZONE_COLORS.A, 'B', ZONE_COLORS.B, 'C', ZONE_COLORS.C, ZONE_COLORS.D];
    map.addLayer({ id: 'zones-fill', type: 'fill', source: 'zones', paint: { 'fill-color': zoneColor, 'fill-opacity': 0.12 } });
    map.addLayer({ id: 'zones-line', type: 'line', source: 'zones',
      paint: { 'line-color': zoneColor, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.8, 14, 1.6], 'line-opacity': 0.8 } });

    map.addLayer({ id: 'dist-fill', type: 'fill', source: 'dist',
      paint: { 'fill-color': ACCENT, 'fill-opacity': ['case', ['boolean', ['feature-state', 'hover'], false], 0.85, 0.62] } });
    map.addLayer({ id: 'dist-line', type: 'line', source: 'dist',
      paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.3, 14, 1], 'line-opacity': 0.7 } });
    map.addLayer({ id: 'dist-hover', type: 'line', source: 'dist',
      paint: { 'line-color': '#ffffff', 'line-width': ['case', ['boolean', ['feature-state', 'sel'], false], 3,
        ['boolean', ['feature-state', 'hover'], false], 2.2, 0] } });

    // Labels live in their own point source: a missing glyph can then never break polygon tiles.
    // Use a font the basemap style really ships (prefer a bold face).
    const styleFonts = map.getStyle().layers.map(l => l.layout && l.layout['text-font'])
      .filter(f => Array.isArray(f) && typeof f[0] === 'string').map(f => f[0]);
    const font = [styleFonts.find(f => /regular/i.test(f)) || styleFonts[0] || 'Noto Sans Regular'];
    const fontIt = [styleFonts.find(f => /italic/i.test(f)) || font[0]];
    map.addSource('dist-labels', { type: 'geojson', data: {
      type: 'FeatureCollection',
      features: features.map(f => ({ type: 'Feature', properties: f.properties,
        geometry: { type: 'Point', coordinates: [f.properties.lx, f.properties.ly] } }))
    } });

    const labelPaint = { 'text-color': '#22211f', 'text-halo-color': 'rgba(250,249,246,.9)', 'text-halo-width': 1.2 };
    map.addLayer({ id: 'zone-label', type: 'symbol', source: 'zone-labels', maxzoom: 13,
      layout: { 'text-field': ['get', 'label'], 'text-font': fontIt, 'text-size': 12, 'text-allow-overlap': false },
      paint: { 'text-color': '#5c5a55', 'text-halo-color': 'rgba(250,249,246,.85)', 'text-halo-width': 1.2 } });
    map.addLayer({ id: 'dist-label-big', type: 'symbol', source: 'dist-labels', minzoom: 11.5, maxzoom: 13.5,
      layout: { 'text-field': ['get', 'label_text'], 'text-font': font, 'text-size': 11.5,
        'symbol-sort-key': ['-', ['get', 'area_ha']] },
      paint: labelPaint });
    map.addLayer({ id: 'dist-label', type: 'symbol', source: 'dist-labels', minzoom: 13.5,
      layout: { 'text-field': ['format', ['get', 'label_text'], {}, '\n', {}, ['get', 'id'], { 'font-scale': 0.8 }],
        'text-font': font, 'text-size': 12, 'symbol-sort-key': ['-', ['get', 'area_ha']] },
      paint: labelPaint });

    // fit to park
    fetch('data/zones.geojson').then(r => r.json()).then(z => {
      const b = new maplibregl.LngLatBounds();
      z.features.forEach(f => f.geometry.coordinates.flat(2).forEach(c => b.extend(c)));
      if (!hashYear) map.fitBounds(b, { padding: 30, duration: 0 });
    });

    mapReady = true;
    applyState();
    wireInteractions();
  });

  // ---------------- filters / styling ----------------
  function distFilter(extra = []) {
    const f = ['all', ['in', ['get', 'zone'], ['literal', [...state.zones]]]];
    if (state.year !== 'all') f.push(['==', ['get', 'year'], state.year]);
    if (state.validated) f.push(['has', 'validation']);
    if (hasTypes) f.push(['in', ['get', 'type'], ['literal', [...state.types]]]);
    return f.concat(extra);
  }

  let shownImg = null, shownImg2 = null;

  async function applyCompare() {
    document.body.classList.add('compare');
    placeSwipe();
    await map2Ready;
    if (!map2.getSource('zones')) {
      map2.addSource('zones', { type: 'geojson', data: 'data/zones.geojson' });
      map2.addSource('dist', { type: 'geojson', data: dist, promoteId: 'id' });
      const zoneColor = ['match', ['get', 'zone'], 'A', ZONE_COLORS.A, 'B', ZONE_COLORS.B, 'C', ZONE_COLORS.C, ZONE_COLORS.D];
      map2.addLayer({ id: 'zones-line', type: 'line', source: 'zones',
        paint: { 'line-color': zoneColor, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.8, 14, 1.6], 'line-opacity': 0.8 } });
      map2.addLayer({ id: 'dist-hit', type: 'fill', source: 'dist', paint: { 'fill-opacity': 0 } });
      map2.addLayer({ id: 'dist-line', type: 'line', source: 'dist',
        paint: { 'line-color': ACCENT, 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1, 14, 2] } });
      map2.addLayer({ id: 'dist-sel', type: 'line', source: 'dist', filter: ['==', ['get', 'id'], selected || ''],
        paint: { 'line-color': '#ffffff', 'line-width': 3 } });
      map2.on('click', 'dist-hit', e => {
        const f = features.find(x => x.properties.id === e.features[0].properties.id);
        openPopup(f, e.lngLat, map2);
      });
      map2.on('mouseenter', 'dist-hit', () => { map2.getCanvas().style.cursor = 'pointer'; });
      map2.on('mouseleave', 'dist-hit', () => { map2.getCanvas().style.cursor = ''; });
      map2.jumpTo({ center: map.getCenter(), zoom: map.getZoom() });
    }
    if (state.right !== shownImg2) { setImagery(map2, state.right, 'zones-line'); shownImg2 = state.right; }
    map2.setLayoutProperty('dist-line', 'visibility', state.polygons ? 'visible' : 'none');
    ['dist-line', 'dist-hit'].forEach(l => map2.setFilter(l, distFilter()));
    map2.setFilter('zones-line', ['in', ['get', 'zone'], ['literal', [...state.zones]]]);
    map2.setPaintProperty('dist-line', 'line-color', map.getPaintProperty('dist-line', 'line-color'));
    map2.resize();
  }

  function placeSwipe() {
    const w = $('map').clientWidth;
    const x = Math.round(state.swipe * w);
    $('swipe').style.left = x + 'px';
    $('map2').style.clipPath = `inset(0 0 0 ${x}px)`;
  }

  function applyState() {
    // not isStyleLoaded(): that stays false while the GeoJSON sources are still parsing
    if (!mapReady) { renderPanel(); return; }
    const df = distFilter();
    ['dist-fill', 'dist-line', 'dist-hover', 'dist-label'].forEach(l => map.setFilter(l, df));
    map.setFilter('dist-label-big', distFilter([['>=', ['get', 'area_ha'], 2]]));

    const yc = ['match', ['get', 'year']];
    allYears.forEach(y => yc.push(y, yearColor(y)));
    yc.push(ACCENT);
    const fillColor = state.colorBy === 'type' ? typeColor : (state.year === 'all' ? yc : ACCENT);
    map.setPaintProperty('dist-fill', 'fill-color', fillColor);

    const zf = ['in', ['get', 'zone'], ['literal', [...state.zones]]];
    ['zones-fill', 'zones-line', 'zone-label'].forEach(l => map.setFilter(l, zf));
    map.setLayoutProperty('zones-fill', 'visibility', state.zoneFill ? 'visible' : 'none');
    ['dist-label', 'dist-label-big'].forEach(l => map.setLayoutProperty(l, 'visibility', state.labels ? 'visible' : 'none'));

    if (state.left !== shownImg) { setImagery(map, state.left, baseLabel || 'zones-fill'); shownImg = state.left; }
    const sat = true;
    map.setPaintProperty('zones-fill', 'fill-opacity', sat ? 0.08 : 0.12);
    ['dist-label', 'dist-label-big'].forEach(l => {
      map.setPaintProperty(l, 'text-color', sat ? '#ffffff' : '#22211f');
      map.setPaintProperty(l, 'text-halo-color', sat ? 'rgba(20,20,18,.7)' : 'rgba(250,249,246,.9)');
    });
    map.setPaintProperty('zone-label', 'text-color', sat ? '#f1efe9' : '#5c5a55');
    map.setPaintProperty('zone-label', 'text-halo-color', sat ? 'rgba(20,20,18,.7)' : 'rgba(250,249,246,.85)');

    // patches are drawn as outlines so the imagery underneath stays visible
    const outline = true;
    const vis = state.polygons ? 'visible' : 'none';
    ['dist-fill', 'dist-line', 'dist-hover'].forEach(l => map.setLayoutProperty(l, 'visibility', vis));
    if (!state.polygons) ['dist-label', 'dist-label-big'].forEach(l => map.setLayoutProperty(l, 'visibility', 'none'));
    map.setPaintProperty('dist-fill', 'fill-opacity', outline
      ? ['case', ['boolean', ['feature-state', 'hover'], false], 0.25, 0]
      : ['case', ['boolean', ['feature-state', 'hover'], false], 0.9, 0.72]);
    map.setPaintProperty('dist-line', 'line-color', outline ? fillColor : '#ffffff');
    map.setPaintProperty('dist-line', 'line-width', outline
      ? ['interpolate', ['linear'], ['zoom'], 10, 1, 14, 2]
      : ['interpolate', ['linear'], ['zoom'], 10, 0.3, 14, 1]);

    applyCompare();
    updateDates();
    renderPanel();
    history.replaceState(null, '', `#year=${state.year}`);
  }

  // ---------------- panel ----------------
  const $ = id => document.getElementById(id);

  function selectedFeatures() {
    return features.filter(f => {
      const p = f.properties;
      if (state.year !== 'all' && p.year !== state.year) return false;
      if (!state.zones.has(p.zone)) return false;
      if (state.validated && !p.validation) return false;
      if (hasTypes && !state.types.has(p.type)) return false;
      return true;
    });
  }

  function renderYears() {
    const el = $('years');
    el.innerHTML = '';
    const mk = (label, value, enabled) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.setAttribute('aria-pressed', String(state.year === value));
      if (!enabled) { b.disabled = true; b.title = 'Not exported yet'; }
      else b.onclick = () => { stopPlay(); state.year = value; applyState(); };
      el.appendChild(b);
    };
    allYears.forEach(y => mk(String(y), y, years.includes(y)));
    if (years.length > 1) {
      mk('All', 'all', true);
      const p = document.createElement('button');
      p.className = 'play'; p.title = 'Play through years'; p.setAttribute('aria-label', 'Play through years');
      p.textContent = playing ? 'Pause' : 'Play';
      p.setAttribute('aria-pressed', 'false');
      p.onclick = () => (playing ? stopPlay() : startPlay());
      $('play-slot').replaceChildren(p);
    }
  }

  // polygons passing every filter except the ones named in `ignore`
  function filtered(ignore = []) {
    return features.filter(f => {
      const p = f.properties;
      if (!ignore.includes('year') && state.year !== 'all' && p.year !== state.year) return false;
      if (state.validated && !p.validation) return false;
      if (!ignore.includes('type') && hasTypes && !state.types.has(p.type)) return false;
      return true;
    });
  }
  const zoneHa = p => ['A', 'B', 'C', 'D'].filter(z => state.zones.has(z)).reduce((a, z) => a + (p[`ha_${z}`] || 0), 0);

  function renderChart() {
    const W = 320, H = 110, padB = 18, padT = 14;
    const bw = W / allYears.length;
    // stacks: by type when the patches are classified, otherwise by zone
    const byType = hasTypes;
    const keys = byType ? TYPE_KEYS.filter(t => state.types.has(t)) : ['A', 'B', 'C', 'D'].filter(z => state.zones.has(z));
    const colorOf = k => (byType ? TYPE_INFO[k].color : ZONE_COLORS[k]);
    const nameOf = k => (byType ? TYPE_INFO[k].name : `zone ${k}`);
    const byYear = {};
    filtered(['year']).forEach(f => {
      const p = f.properties;
      const r = byYear[p.year] ??= { total: 0, parts: {} };
      if (byType) { const h = zoneHa(p); r.parts[p.type] = (r.parts[p.type] || 0) + h; r.total += h; }
      else keys.forEach(z => { const h = p[`ha_${z}`] || 0; r.parts[z] = (r.parts[z] || 0) + h; r.total += h; });
    });
    const max = Math.max(1, ...Object.values(byYear).map(s => s.total));
    let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Detected disturbance area per year, stacked by ${byType ? 'type' : 'zone'}">`;
    allYears.forEach((y, i) => {
      const s = byYear[y];
      const x = i * bw + bw * 0.3, w = bw * 0.4;
      const active = state.year === y || state.year === 'all';
      if (!s) {
        svg += `<rect x="${x}" y="${H - padB - 1}" width="${w}" height="1" fill="#e2dfd7"/>`;
      } else {
        let yTop = H - padB;
        keys.forEach(k => {
          const v = s.parts[k] || 0;
          const h = (v / max) * (H - padB - padT);
          yTop -= h;
          svg += `<rect class="bar" data-y="${y}" x="${x}" y="${yTop}" width="${w}" height="${h}" fill="${colorOf(k)}" opacity="${active ? 1 : .3}"><title>${y} · ${nameOf(k)}: ${fmt(v)} ha</title></rect>`;
        });
        svg += `<text x="${x + w / 2}" y="${yTop - 4}" text-anchor="middle">${fmt(s.total)}</text>`;
      }
      svg += `<text x="${x + w / 2}" y="${H - 4}" text-anchor="middle" ${state.year === y ? 'style="fill:#22211f;font-weight:600"' : ''}>${y}</text>`;
    });
    svg += '</svg>';
    const yearLegend = state.colorBy === 'year' && state.year === 'all';
    const legend = yearLegend
      ? `<div class="legend" style="margin-top:8px">${years.map(y => `<span><i style="background:${yearColor(y)}"></i>${y}</span>`).join('')}</div>`
      : '';
    $('chart').innerHTML = svg + `<p class="note">Hectares per year, by ${byType ? 'type' : 'zone'}.` +
      (yearLegend ? ' Patches on the map are coloured by year:' : '') + '</p>' + legend;
    $('chart').querySelectorAll('.bar').forEach(b => b.onclick = () => { stopPlay(); state.year = +b.dataset.y; applyState(); });
    const cb = $('colorby');
    cb.style.display = hasTypes && years.length > 1 ? '' : 'none';
    cb.querySelectorAll('button').forEach(b => {
      b.setAttribute('aria-pressed', String(b.dataset.v === state.colorBy));
      b.onclick = () => { state.colorBy = b.dataset.v; applyState(); };
    });
  }

  function renderStats(sel) {
    const areas = sel.map(f => f.properties.area_ha).sort((a, b) => a - b);
    const total = areas.reduce((a, b) => a + b, 0);
    const median = areas.length ? areas[Math.floor(areas.length / 2)] : 0;
    const tp = sel.filter(f => f.properties.validation === 'confirmed').length;
    const fp = sel.filter(f => f.properties.validation === 'false alarm').length;
    $('stats-title').textContent = state.year === 'all' ? 'All years' : `In ${state.year}`;
    const tiles = [
      [`${fmt(total, total < 100 ? 1 : 0)} ha`, `forest lost (${fmt(total / 100, 1)} km²)`],
      [fmt(sel.length), 'patches of 0.3 ha or more'],
      [`${fmt(areas.at(-1) || 0, 1)} ha`, 'largest patch'],
      [`${fmt(median, 2)} ha`, 'median patch']
    ];
    if (tp + fp) tiles.push([`${Math.round(100 * tp / (tp + fp))} %`, `correct, of ${tp + fp} checked by eye`]);
    $('stats').innerHTML = tiles.map(([b, s]) => `<div class="stat"><b>${b}</b><span>${s}</span></div>`).join('');
    const notes = [];
    if (sel.some(f => f.properties.source === 'harmonic_2024_legacy'))
      notes.push('2024 comes from the original single-year run.');
    $('stats-note').textContent = notes.join(' ');
  }

  function renderTypes() {
    $('types-section').style.display = hasTypes ? '' : 'none';
    if (!hasTypes) return;
    // ignore the type toggles here so the numbers stay stable while types are switched on/off
    const sel = filtered(['type']);
    const ha = {}, n = {};
    sel.forEach(f => { const p = f.properties; ha[p.type] = (ha[p.type] || 0) + zoneHa(p); n[p.type] = (n[p.type] || 0) + 1; });
    const total = Object.values(ha).reduce((a, b) => a + b, 0) || 1;
    const salvage = sel.filter(f => f.properties.salvage === 1 && zoneHa(f.properties) > 0);
    const show = TYPE_KEYS.filter(t => t !== 'unclassified' || n[t]);
    $('typebar').innerHTML = show.map(t =>
      `<i style="width:${(100 * (ha[t] || 0) / total).toFixed(2)}%;background:${TYPE_INFO[t].color};opacity:${state.types.has(t) ? 1 : .3}" title="${TYPE_INFO[t].name}: ${fmt(ha[t] || 0)} ha"></i>`).join('');
    $('types').innerHTML = show.map(t => {
      const info = TYPE_INFO[t];
      return `<label class="zone-row" style="--c:${info.color};opacity:${state.types.has(t) ? 1 : .45}" title="${info.desc}">
        <input type="checkbox" data-t="${t}" ${state.types.has(t) ? 'checked' : ''}>
        <div><div class="zn">${info.name}</div><div class="zd">${info.desc}</div></div>
        <div class="zv">${fmt(ha[t] || 0, 1)} ha<br><span class="zd">${Math.round(100 * (ha[t] || 0) / total)} %</span></div></label>`;
    }).join('') + (salvage.length
      ? `<p class="note">${fmt(salvage.length)} clear-cuts (${fmt(salvage.reduce((a, f) => a + zoneHa(f.properties), 0), 1)} ha) fall on stands already reported as dry wood in an earlier year: salvage logging.</p>`
      : '');
    $('types').querySelectorAll('input').forEach(i => i.onchange = () => {
      i.checked ? state.types.add(i.dataset.t) : state.types.delete(i.dataset.t);
      applyState();
    });
  }

  function renderZones() {
    // ignore the zone toggles here so the numbers stay stable while zones are switched on/off
    const sel = filtered();
    const byZone = { A: 0, B: 0, C: 0, D: 0 };
    const split = { A: {}, B: {}, C: {}, D: {} };
    sel.forEach(f => ['A', 'B', 'C', 'D'].forEach(z => {
      const h = f.properties[`ha_${z}`] || 0;
      byZone[z] += h;
      split[z][f.properties.type] = (split[z][f.properties.type] || 0) + h;
    }));
    const max = Math.max(1, ...Object.values(byZone));
    $('zones').innerHTML = ['A', 'B', 'C', 'D'].map(z => {
      const info = summary.zones[z] || {};
      const bar = hasTypes
        ? TYPE_KEYS.map(t => `<i style="width:${(100 * (split[z][t] || 0) / max).toFixed(2)}%;background:${TYPE_INFO[t].color}" title="${TYPE_INFO[t].name}: ${fmt(split[z][t] || 0, 1)} ha"></i>`).join('')
        : `<i style="width:${(100 * byZone[z] / max).toFixed(1)}%"></i>`;
      return `<label class="zone-row" style="--c:${ZONE_COLORS[z]};opacity:${state.zones.has(z) ? 1 : .45}" title="${info.desc || ''}">
        <input type="checkbox" data-z="${z}" ${state.zones.has(z) ? 'checked' : ''}>
        <div><div class="zn">${z} · ${info.name || ''}</div>
          <div class="zd">${fmt(info.area_km2 || 0)} km² · ${info.cz || ''}</div>
          <div class="zbar${hasTypes ? ' split' : ''}">${bar}</div></div>
        <div class="zv">${fmt(byZone[z], 1)} ha</div></label>`;
    }).join('');
    $('zones').querySelectorAll('input').forEach(i => i.onchange = () => {
      i.checked ? state.zones.add(i.dataset.z) : state.zones.delete(i.dataset.z);
      applyState();
    });
  }

  function renderTop(sel) {
    const top = [...sel].sort((a, b) => b.properties.area_ha - a.properties.area_ha).slice(0, 8);
    $('top').innerHTML = top.length ? top.map(f => {
      const p = f.properties;
      const dot = hasTypes ? `<i class="tdot" style="background:${TYPE_INFO[p.type].color}" title="${TYPE_INFO[p.type].name}"></i>` : '';
      return `<li data-id="${p.id}"><span>${dot}${p.id}<span class="zchip">zone ${p.zone}</span></span><span class="ha">${fmt(p.area_ha, 1)} ha</span></li>`;
    }).join('') : '<li class="empty">No polygons for this selection.</li>';
    $('top').querySelectorAll('li[data-id]').forEach(li => li.onclick = () => {
      const f = features.find(f => f.properties.id === li.dataset.id);
      zoomTo(f); openPopup(f, centroid(f));
    });
  }

  // the year picker and chart only make sense once more than one year has been exported
  $('year-section').hidden = years.length < 2;
  $('method-line').textContent = 'Detected with a harmonic-regression model of the Sentinel-2 time series ' +
    `(no machine learning). Results for ${years.length > 1 ? `${years[0]}–${years.at(-1)}` : years[0]}.`;

  function renderPanel() {
    const sel = selectedFeatures();
    renderYears(); renderChart(); renderStats(sel); renderTypes(); renderZones(); renderTop(sel);
    renderToolbar();
  }

  // ---------------- geometry helpers ----------------
  function bbox(f) {
    const b = new maplibregl.LngLatBounds();
    const walk = c => typeof c[0] === 'number' ? b.extend(c) : c.forEach(walk);
    walk(f.geometry.coordinates);
    return b;
  }
  const centroid = f => bbox(f).getCenter();
  function zoomTo(f) { map.fitBounds(bbox(f), { padding: 120, maxZoom: 15.5, duration: 900 }); }

  // ---------------- patch details ----------------
  let selected = null;
  function selectPatch(id) {
    if (selected) map.setFeatureState({ source: 'dist', id: selected }, { sel: false });
    selected = id;
    if (id) map.setFeatureState({ source: 'dist', id }, { sel: true });
    if (map2.getLayer('dist-sel')) map2.setFilter('dist-sel', ['==', ['get', 'id'], id || '']);
  }
  function closeDetails() { $('details').hidden = true; selectPatch(null); }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDetails(); });
  // diverging bar: −1 = dry wood (left) … +1 = clear-cut (right)
  function voteBar(v) {
    if (v == null) return '<span class="na">no data</span>';
    const w = Math.abs(v) * 50, left = v < 0 ? 50 - w : 50;
    const c = v < 0 ? TYPE_INFO.dieback.color : TYPE_INFO.clearcut.color;
    return `<span class="vote" title="${fmt(v, 2)}"><i style="left:${left}%;width:${w}%;background:${c}"></i></span>`;
  }
  function openPopup(f, lngLat, m = map) {
    const p = f.properties;
    const zone = summary.zones[p.zone] || {};
    const info = TYPE_INFO[p.type];
    const badge = p.validation === 'confirmed' ? '<span class="badge ok">confirmed</span>'
      : p.validation === 'false alarm' ? '<span class="badge fa">false alarm</span>'
      : '<span class="badge na">not checked</span>';
    const split = ['A', 'B', 'C', 'D'].filter(z => p[`ha_${z}`] > 0.05)
      .map(z => `${z} ${fmt(p[`ha_${z}`], 1)}`).join(' · ');
    const sign = (v, d) => (v > 0 ? '+' : '') + fmt(v, d);
    const rows = [
      ['Zone', `${p.zone} · ${zone.name || ''}`],
      split.includes('·') ? ['Split (ha)', split] : null,
      p.first_alert ? ['First alert', p.first_alert] : null,
      p.scenes_mean != null ? ['Alert scenes', fmt(p.scenes_mean, 1)] : null,
      p.z_min != null ? ['Min residual z', fmt(p.z_min, 2)] : null,
      ['Checked by eye', badge]
    ].filter(Boolean);
    let evidence = '';
    if (hasTypes && p.type !== 'unclassified') {
      const raw = [
        p.d_red != null ? `ΔRed ${sign(p.d_red, 3)}` : null,
        p.moist != null ? `dries first ${sign(p.moist, 2)}` : null,
        p.abrupt != null ? `abruptness ${fmt(p.abrupt, 2)}` : null,
        p.cc_frac != null ? `${Math.round(100 * p.cc_frac)} % of pixels cut-like` : null
      ].filter(Boolean).join(' · ');
      evidence = `<div class="ev"><div class="ev-h"><span>dry wood</span><span>clear-cut</span></div>
        <dl>
          <dt>Optical (S2)</dt><dd>${voteBar(p.s2_score)}</dd>
          <dt>Radar (S1)</dt><dd>${voteBar(p.s1_vote)}</dd>
          <dt>Combined</dt><dd>${voteBar(p.type_score)}</dd>
        </dl>
        <p>${raw}${p.dvh_rel != null ? `${raw ? ' · ' : ''}ΔVH vs. ring ${sign(p.dvh_rel, 1)} dB` : ''}</p></div>`;
    }
    const typeBadge = `<i style="background:${info.color}"></i>${info.name}${p.salvage === 1 ? ' (salvage)' : ''}`;
    const html = `<div class="pp"><h3>${fmt(p.area_ha, 1)} ha · ${p.year}</h3><div class="sub">${hasTypes ? typeBadge : 'Forest disturbance'} · ${p.id}</div>
      ${evidence}<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl></div>`;
    // a card above both halves of the swipe (a map popup would be hidden under the other image)
    $('details').innerHTML = `<button class="close" aria-label="Close">×</button>${html}`;
    $('details').hidden = false;
    $('details').querySelector('.close').onclick = closeDetails;
    selectPatch(p.id);
  }

  // ---------------- interactions ----------------
  function wireInteractions() {
    let hovered = null;
    map.on('mousemove', 'dist-fill', e => {
      map.getCanvas().style.cursor = 'pointer';
      const id = e.features[0].id;
      if (hovered !== id) {
        if (hovered) map.setFeatureState({ source: 'dist', id: hovered }, { hover: false });
        hovered = id; map.setFeatureState({ source: 'dist', id }, { hover: true });
      }
    });
    map.on('mouseleave', 'dist-fill', () => {
      map.getCanvas().style.cursor = '';
      if (hovered) map.setFeatureState({ source: 'dist', id: hovered }, { hover: false });
      hovered = null;
    });
    map.on('click', 'dist-fill', e => {
      const f = features.find(x => x.properties.id === e.features[0].properties.id);
      openPopup(f, e.lngLat);
      document.getElementById('hint').style.display = 'none';
    });
  }

  // ---------------- toolbar & compare sides ----------------
  function renderToolbar() {
    $('b-poly').classList.toggle('on', state.polygons);
    $('b-poly').setAttribute('aria-pressed', String(state.polygons));
    ['left', 'right'].forEach(side => {
      const sel = $(`sel-${side}`);
      sel.innerHTML = imgOptions().map(([v, l]) => `<option value="${v}" ${v === state[side] ? 'selected' : ''}>${l}</option>`).join('');
      sel.onchange = () => { state[side] = sel.value; applyState(); };
    });
  }

  $('b-poly').onclick = () => { state.polygons = !state.polygons; applyState(); };
  document.addEventListener('keydown', e => {
    if (e.target.matches('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'p') $('b-poly').click();
  });

  // swipe handle (mouse, touch, keyboard)
  (function wireSwipe() {
    const h = document.querySelector('#swipe .handle');
    const move = clientX => {
      const r = $('map').getBoundingClientRect();
      state.swipe = Math.min(0.97, Math.max(0.03, (clientX - r.left) / r.width));
      placeSwipe();
    };
    h.addEventListener('pointerdown', e => {
      h.setPointerCapture(e.pointerId);
      const mv = ev => move(ev.clientX);
      const up = () => { h.removeEventListener('pointermove', mv); h.removeEventListener('pointerup', up); };
      h.addEventListener('pointermove', mv); h.addEventListener('pointerup', up);
    });
    h.addEventListener('keydown', e => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        state.swipe = Math.min(0.97, Math.max(0.03, state.swipe + (e.key === 'ArrowLeft' ? -0.05 : 0.05)));
        placeSwipe(); e.preventDefault();
      }
    });
    window.addEventListener('resize', placeSwipe);
  })();
  $('t-labels').onchange = e => { state.labels = e.target.checked; applyState(); };
  $('t-zonefill').onchange = e => { state.zoneFill = e.target.checked; applyState(); };
  $('t-validated').onchange = e => { state.validated = e.target.checked; applyState(); };
  if (!features.some(f => f.properties.validation)) $('t-validated').closest('label').style.display = 'none';

  // ---------------- play ----------------
  let playing = null;
  function startPlay() {
    let i = state.year === 'all' ? -1 : years.indexOf(state.year);
    const step = () => { i = (i + 1) % years.length; state.year = years[i]; applyState(); };
    step(); playing = setInterval(step, 1600); renderYears();
  }
  function stopPlay() { if (playing) { clearInterval(playing); playing = null; renderYears(); } }

  renderPanel();
})();
