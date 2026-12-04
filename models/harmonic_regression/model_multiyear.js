// =============================================================================
// ŠUMAVA NP — FOREST DISTURBANCE POLYGONS, MULTI-YEAR (no ML)
// Harmonic regression baseline on Sentinel-2 NBR, run once per detection year,
// vectorised in Earth Engine and exported as one GeoJSON per year.
//
// Run in the Earth Engine Code Editor: https://code.earthengine.google.com
//   1. Paste this script, press Run (preview of the PREVIEW_YEAR appears on the map)
//   2. Open the Tasks tab and run every "sumava_disturbance_YYYY" export
//   3. Download the GeoJSONs from Google Drive → GEE_Sumava/ into
//      data/gee_exports/ of the repo, then run:  python scripts/build_site_data.py
//
// Same method as model.js (CCDC-style harmonic fit, Zhu & Woodcock 2014),
// with three changes so years are comparable:
//   • rolling archive: the harmonic model for year Y is fit on the
//     ARCHIVE_YEARS years just before Y (not a fixed 2020 start)
//   • forest mask is year-specific: WorldCover trees AND summer NDVI > 0.5
//     in the year before Y, so a stand cut in 2020 can still be detected in 2020
//   • optional: pixels already alerted in an earlier year are not re-reported
// and a disturbance-TYPE step that separates clear-cuts from dry wood
// (standing dieback, mostly bark beetle) — see section 5b:
//   • per pixel, three Sentinel-2 evidence lines, each a vote in [-1 dieback … +1 clear-cut]:
//       brightness  ΔRed: bare soil / slash is bright, standing dead crowns still cast shadow
//       moisture    ΔNDVI − ΔNDMI: dying spruce dries out (NDMI) before it browns (NDVI);
//                   a clear-cut loses both at once
//       abruptness  z of first alert / deepest z: a cut is complete in one scene,
//                   dieback deepens over the season
//   • per polygon, a Sentinel-1 radar vote (dvh_rel): a cut removes canopy volume → VH drops;
//     dead standing trees keep their structure
//   • the final class (clearcut / dieback / mixed) is computed in scripts/build_site_data.py
//     from the exported evidence, so thresholds can be tuned without re-running GEE
//   • a stand alerted as dieback in an earlier year CAN be reported again when it is
//     cut later (salvage logging) — it is tagged with prior_dieback
// =============================================================================

var YEARS        = [2020, 2021, 2022, 2023, 2024, 2025];
var PREVIEW_YEAR = 2024;

var CONFIG = {
  archiveYears:     3,       // years of history used to fit the harmonic model
  earliestArchive:  '2018-01-01',  // S2_SR_HARMONIZED is reliable over CZ from 2018
  seasonStart:      4,       // detection season: April …
  seasonEnd:        11,      // … November
  numHarmonics:     2,       // 1 = annual, 2 = annual + semi-annual
  zThreshResidual: -2.5,     // scene flagged if residual z < threshold
  minScenes:        2,       // persistence: flagged in ≥ N scenes
  minPatchPx:       30,      // 30 px × 100 m² = 0.3 ha minimum polygon
  maxCloudPct:      50,
  excludePriorAlerts: true,  // don't re-report pixels alerted earlier (except dieback → later cut)
  clearcutCheck:    true,    // add Sentinel-1 ΔVH per polygon (radar evidence, see S1 below)
  exportScale:      10,
  exportCRS:        'EPSG:32633',
  exportFolder:     'GEE_Sumava'
};

// -----------------------------------------------------------------------------
// 1. AOI — Šumava NP from WDPA (same as src/data.py)
// -----------------------------------------------------------------------------
var aoi = ee.FeatureCollection('WCMC/WDPA/current/polygons')
  .filter(ee.Filter.eq('NAME', 'Šumava'))
  .filter(ee.Filter.eq('DESIG', 'Národní park (NP)'))
  .geometry().dissolve();

// -----------------------------------------------------------------------------
// 2. Sentinel-2 preprocessing
// -----------------------------------------------------------------------------
function scaleS2(img) {
  return img.select('B.*').multiply(0.0001)
    .addBands(img.select('SCL'))
    .copyProperties(img, img.propertyNames());
}
function maskClouds(img) {
  var scl = img.select('SCL');
  var bad = scl.eq(3).or(scl.eq(8)).or(scl.eq(9)).or(scl.eq(10)).or(scl.eq(11));
  return img.updateMask(bad.not());
}
function s2(start, end) {
  return ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED')
    .filterBounds(aoi)
    .filterDate(start, end)
    .filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', CONFIG.maxCloudPct))
    .map(scaleS2)
    .map(maskClouds);
}

// -----------------------------------------------------------------------------
// 3. Year-specific forest mask
// -----------------------------------------------------------------------------
// spectral indices used by the type step (B8 for NIR keeps everything at 10/20 m)
function addIdx(img) {
  return img.normalizedDifference(['B8', 'B12']).rename('NBR')
    .addBands(img.normalizedDifference(['B8', 'B4']).rename('NDVI'))
    .addBands(img.normalizedDifference(['B8', 'B11']).rename('NDMI'))
    .addBands(img.select('B4').rename('RED'))
    .copyProperties(img, ['system:time_start', 'system:index']);
}

// summer (Jun–Aug) median of the year before detection: forest mask + "before" spectrum
function preSummer(year) {
  var prev = year - 1;
  return s2(prev + '-06-01', prev + '-09-01').map(addIdx).median();
}

function forestMask(year) {
  // WorldCover v100 (2020) for early years, v200 (2021) afterwards
  var wc = year <= 2021
    ? ee.ImageCollection('ESA/WorldCover/v100').first()
    : ee.ImageCollection('ESA/WorldCover/v200').first();
  return wc.select('Map').eq(10)
    .and(preSummer(year).select('NDVI').gt(0.5))
    .focalMin({radius: 1, kernelType: 'square', units: 'pixels'})
    .rename('forest').selfMask().clip(aoi);
}

// -----------------------------------------------------------------------------
// 4. Harmonic model helpers
// -----------------------------------------------------------------------------
var omega = 2.0 * Math.PI;
var predictors = CONFIG.numHarmonics >= 2
  ? ['constant', 't', 'sin1', 'cos1', 'sin2', 'cos2']
  : ['constant', 't', 'sin1', 'cos1'];

function harmonicBands(img, refDate) {
  var t = ee.Image(img.date().difference(refDate, 'year')).float().rename('t');
  var bands = ee.Image.constant(1).float().rename('constant')
    .addBands(t)
    .addBands(t.multiply(omega).sin().rename('sin1'))
    .addBands(t.multiply(omega).cos().rename('cos1'))
    .addBands(t.multiply(2 * omega).sin().rename('sin2'))
    .addBands(t.multiply(2 * omega).cos().rename('cos2'));
  return bands.select(predictors);
}

// -----------------------------------------------------------------------------
// 4b. Clear-cut vs dry wood: pixel evidence thresholds
// Each pair is [value that means dieback (vote −1), value that means clear-cut (vote +1)],
// linear in between. Starting values from the spectral physics; check them with
// scripts/eval_disturbance_type.py (zone A, where logging is not allowed, should come
// out almost all dieback/windthrow).
// -----------------------------------------------------------------------------
var TYPE = {
  red:    [0.010, 0.040],   // ΔRed reflectance: bare soil / slash brighten B4 by several %
  moist:  [0.12,  0.02],    // ΔNDVI − ΔNDMI: dieback dries first (≈ +0.1…0.2), a cut ≈ 0
  abrupt: [0.45,  0.85],    // z_first / z_min: a cut reaches full depth in the first scene
  wRed: 1, wMoist: 1, wAbrupt: 1
};
function ramp(img, a, b) {
  return img.subtract(a).divide(b - a).multiply(2).subtract(1).clamp(-1, 1);
}

// -----------------------------------------------------------------------------
// 5. Detection for one year → alert image + per-pixel attributes
// -----------------------------------------------------------------------------
function detectYear(year) {
  var archStartYear = Math.max(year - CONFIG.archiveYears, 2018);
  var archiveStart  = archStartYear === 2018 ? CONFIG.earliestArchive : archStartYear + '-01-01';
  var archiveEnd    = year + '-01-01';
  var refDate       = ee.Date(archiveStart);

  var archive = s2(archiveStart, archiveEnd).map(addIdx).select('NBR');
  var detection = s2(year + '-01-01', (year + 1) + '-01-01')
    .filter(ee.Filter.calendarRange(CONFIG.seasonStart, CONFIG.seasonEnd, 'month'))
    .map(addIdx);

  // fit
  var fit = archive.map(function(img) {
      return harmonicBands(img, refDate).addBands(img.select('NBR'))
        .copyProperties(img, ['system:time_start']);
    })
    .reduce(ee.Reducer.linearRegression({numX: predictors.length, numY: 1}));
  var coef = fit.select('coefficients').arrayFlatten([predictors, ['NBR']])
    .select(predictors.map(function(p) { return p + '_NBR'; }), predictors);

  function residual(img) {
    var pred = harmonicBands(img, refDate).multiply(coef).reduce(ee.Reducer.sum());
    return img.select('NBR').subtract(pred).rename('res')
      .copyProperties(img, ['system:time_start']);
  }

  var rmse = archive.map(residual)
    .map(function(img) { return img.pow(2); })
    .mean().sqrt().max(0.005);

  var detectStartMs = ee.Date(year + '-01-01').millis();
  var residZ = detection.map(function(img) {
    var z = residual(img).divide(rmse).rename('z');
    var flag = z.lt(CONFIG.zThreshResidual);
    var dayN = img.date().millis().subtract(detectStartMs).divide(86400000);
    var day = ee.Image.constant(dayN).toFloat().rename('day').updateMask(flag);
    // q: highest for the EARLIEST flagged scene → qualityMosaic gives the first alert
    var q = ee.Image.constant(ee.Number(dayN).multiply(-1)).toFloat()
      .updateMask(flag).unmask(-9999).rename('q');
    // spectrum of the scenes that are flagged = the disturbed state
    var spec = img.select(['NDVI', 'NDMI', 'RED']).updateMask(flag);
    return z.addBands(day).addBands(q).addBands(spec)
      .set('system:time_start', img.get('system:time_start'));
  });

  var z = residZ.select('z');
  var alertCount = z.map(function(img) { return img.lt(CONFIG.zThreshResidual); })
    .sum().rename('scenes');
  var zMin     = z.min().rename('z_min');
  var firstDay = residZ.select('day').min().rename('first_day');
  var zFirst   = residZ.qualityMosaic('q').select('z');

  // ---- 5b. disturbance type evidence (per pixel) ----------------------------
  var pre  = preSummer(year);
  var post = residZ.select(['NDVI', 'NDMI', 'RED']).median();
  var dRed    = post.select('RED').subtract(pre.select('RED')).rename('d_red');
  var dNDVI   = post.select('NDVI').subtract(pre.select('NDVI'));
  var dNDMI   = post.select('NDMI').subtract(pre.select('NDMI'));
  var moist   = dNDVI.subtract(dNDMI).rename('moist');      // > 0: dries before it browns
  var abrupt  = zFirst.divide(zMin).clamp(0, 1).rename('abrupt');
  var vRed    = ramp(dRed,   TYPE.red[0],    TYPE.red[1]);
  var vMoist  = ramp(moist,  TYPE.moist[0],  TYPE.moist[1]);
  var vAbrupt = ramp(abrupt, TYPE.abrupt[0], TYPE.abrupt[1]);
  // weighted mean of the votes that exist for this pixel
  var votes = ee.ImageCollection([
    vRed.multiply(TYPE.wRed).rename('v').addBands(ee.Image(TYPE.wRed).updateMask(vRed.mask()).rename('w')),
    vMoist.multiply(TYPE.wMoist).rename('v').addBands(ee.Image(TYPE.wMoist).updateMask(vMoist.mask()).rename('w')),
    vAbrupt.multiply(TYPE.wAbrupt).rename('v').addBands(ee.Image(TYPE.wAbrupt).updateMask(vAbrupt.mask()).rename('w'))
  ]).sum();
  var s2Score = votes.select('v').divide(votes.select('w')).rename('s2_score');

  // filters: persistence → forest → not already degrading (negative trend).
  // A declining pixel is still allowed through when it now looks like a cut
  // (salvage logging of a stand that was dying for years).
  var degrading = coef.select('t').divide(rmse).lt(-0.5);
  var alert = alertCount.gte(CONFIG.minScenes)
    .updateMask(forestMask(year))
    .updateMask(degrading.not().or(s2Score.gt(0).unmask(0)))
    .selfMask();

  return {
    alert: alert.rename('alert'),
    attrs: zMin.addBands(alertCount).addBands(firstDay)
      .addBands(s2Score).addBands(s2Score.gt(0).rename('cc_px'))
      .addBands(dRed).addBands(moist).addBands(abrupt),
    s2Score: s2Score,
    nImages: detection.size(),
    nArchive: archive.size()
  };
}

// -----------------------------------------------------------------------------
// RADAR EVIDENCE — Sentinel-1 VH backscatter (radar sees structure, not colour)
// A clear-cut removes the canopy volume → VH drops by several dB.
// Bark-beetle dieback leaves stems and branches standing → VH changes little.
// For every polygon: ΔVH = median(after) − median(before), same months, compared
// per relative orbit (so the S1-B loss in Dec 2021 doesn't bias the difference),
// then minus the ΔVH of a forest ring around the polygon (cancels moisture/season).
// -----------------------------------------------------------------------------
var S1 = {
  months:      [6, 9],    // compare June–September of the year before vs the year after
  ringM:       100,       // width of the reference ring around each polygon (m)
  // dvh_rel is turned into a vote in scripts/build_site_data.py (≈ −1.5 dB = neutral)
  minScenes:   3          // per orbit and period
};

function s1Collection() {
  return ee.ImageCollection('COPERNICUS/S1_GRD')
    .filterBounds(aoi)
    .filter(ee.Filter.eq('instrumentMode', 'IW'))
    .filter(ee.Filter.listContains('transmitterReceiverPolarisation', 'VH'))
    .filter(ee.Filter.calendarRange(S1.months[0], S1.months[1], 'month'))
    .select('VH');                                   // already in dB
}

function deltaVH(year) {
  // after = same months of year+1 when it is complete, otherwise of the detection year itself
  var now = new Date();
  var postYear = (year + 1 < now.getFullYear() ||
                  (year + 1 === now.getFullYear() && now.getMonth() + 1 > S1.months[1])) ? year + 1 : year;
  var col  = s1Collection();
  var pre  = col.filterDate((year - 1) + '-01-01', year + '-01-01');
  var post = col.filterDate(postYear + '-01-01', (postYear + 1) + '-01-01');
  var orbits = pre.aggregate_array('relativeOrbitNumber_start').distinct();
  var diffs = orbits.map(function(o) {
    var a = pre.filter(ee.Filter.eq('relativeOrbitNumber_start', o));
    var b = post.filter(ee.Filter.eq('relativeOrbitNumber_start', o));
    return ee.Algorithms.If(a.size().gte(S1.minScenes).and(b.size().gte(S1.minScenes)),
      b.median().subtract(a.median()).rename('dVH'), null);
  }, true);
  return ee.ImageCollection.fromImages(diffs).mean().rename('dVH').set('post_year', postYear);
}

function addS1(fc, year) {
  var dvh  = deltaVH(year);
  var tree = ee.ImageCollection('ESA/WorldCover/v200').first().eq(10);
  return fc.map(function(f) {
    var g = f.geometry();
    var ring = g.buffer(S1.ringM, 5).difference(g, 5);
    var inPoly = dvh.reduceRegion({reducer: ee.Reducer.mean(), geometry: g, scale: 10, maxPixels: 1e8}).get('dVH');
    var inRing = dvh.updateMask(tree).reduceRegion({reducer: ee.Reducer.mean(), geometry: ring, scale: 10, maxPixels: 1e8}).get('dVH');
    var rel = ee.Algorithms.If(ee.Algorithms.IsEqual(inPoly, null), null,
      ee.Number(inPoly).subtract(ee.Algorithms.If(ee.Algorithms.IsEqual(inRing, null), 0, inRing)));
    return f.set({
      dvh_poly: inPoly,
      dvh_ring: inRing,
      dvh_rel: rel,
      s1_post_year: dvh.get('post_year')
    });
  });
}

// -----------------------------------------------------------------------------
// 6. Loop over years: optional prior-alert exclusion, patch filter, vectorise
// -----------------------------------------------------------------------------
var priorCut  = ee.Image(0);   // pixels already reported as clear-cut-like
var priorDie  = ee.Image(0);   // pixels already reported as dieback-like
var previewAlert = null, previewScore = null;

YEARS.forEach(function(year) {
  var res = detectYear(year);
  var alert = res.alert;
  var ccPx = res.s2Score.gt(0).unmask(0);

  if (CONFIG.excludePriorAlerts) {
    // a cut is not reported twice; a dead stand is reported again only when it is cut
    alert = alert.updateMask(priorCut.not())
                 .updateMask(priorDie.not().or(ccPx));
  }

  var patchPx = alert.connectedPixelCount({maxSize: 1024, eightConnected: true});
  alert = alert.updateMask(patchPx.gte(CONFIG.minPatchPx)).clip(aoi);

  var hit = alert.unmask(0);
  var priorDieHere = priorDie.and(hit).rename('prior_dieback');
  priorCut = priorCut.or(hit.and(ccPx));
  priorDie = priorDie.or(hit.and(ccPx.not())).and(priorCut.not());
  if (year === PREVIEW_YEAR) { previewAlert = alert; previewScore = res.s2Score.updateMask(alert); }

  var MEANS = ['z_mean', 'scenes_mean', 's2_score', 'cc_frac', 'd_red', 'moist', 'abrupt', 'prior_dieback'];
  var reducer = ee.Reducer.mean().forEach(MEANS)
    .combine(ee.Reducer.min().forEach(['z_min', 'first_day']), '', false);

  var attrs = res.attrs;
  var vectors = alert.toInt()
    .addBands(attrs.select(['z_min', 'scenes', 's2_score', 'cc_px', 'd_red', 'moist', 'abrupt']))
    .addBands(priorDieHere)
    .addBands(attrs.select(['z_min', 'first_day'], ['z_min_', 'first_day']))
    .reduceToVectors({
      reducer: reducer,
      geometry: aoi,
      scale: CONFIG.exportScale,
      crs: CONFIG.exportCRS,
      geometryType: 'polygon',
      eightConnected: true,
      labelProperty: 'alert',
      maxPixels: 1e11,
      tileScale: 4
    })
    .map(function(f) {
      return f.set({
        year: year,
        area_ha: f.geometry().area(1).divide(1e4),
        method: 'harmonic_nbr'
      });
    });
  if (CONFIG.clearcutCheck) { vectors = addS1(vectors, year); }

  Export.table.toDrive({
    collection: vectors,
    description: 'sumava_disturbance_' + year,
    folder: CONFIG.exportFolder,
    fileNamePrefix: 'sumava_disturbance_' + year,
    fileFormat: 'GeoJSON'
  });

  print(year, 'archive imgs:', res.nArchive, 'season imgs:', res.nImages);
});

// -----------------------------------------------------------------------------
// 7. Preview
// -----------------------------------------------------------------------------
Map.centerObject(aoi, 10);
Map.setOptions('SATELLITE');
Map.addLayer(ee.Image().paint(ee.FeatureCollection([ee.Feature(aoi)]), 0, 2),
  {palette: ['00ffff']}, 'Šumava NP');
if (previewAlert) {
  Map.addLayer(previewAlert, {palette: ['ff5500']}, 'Disturbance ' + PREVIEW_YEAR, false);
  Map.addLayer(previewScore, {min: -1, max: 1, palette: ['c46b2c', 'f0e6d8', 'ff3d8b']},
    'Type ' + PREVIEW_YEAR + ' (brown = dry wood, pink = clear-cut)');
  print('Alert area ' + PREVIEW_YEAR + ' (ha):', ee.Number(
    previewAlert.multiply(ee.Image.pixelArea()).reduceRegion({
      reducer: ee.Reducer.sum(), geometry: aoi, scale: 20,
      maxPixels: 1e10, bestEffort: true
    }).get('alert')).divide(1e4).round());
}
