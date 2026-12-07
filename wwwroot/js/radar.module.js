// radar.module.js — WaZWeather v7 WebGL Radar (RainViewer Past Rain+Snow + NOAA HRRR +6h Future Radar + SPC/SBW/LSR)

const RAINVIEWER_API = "https://api.rainviewer.com/public/weather-maps.json";
const IEM_BASE = "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0";
const IEM_FALLBACK_OFFSETS = [55, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5, 0];
const FUTURE_HOURS = [1, 2, 3, 4, 5, 6];

const MAP_STYLES = {
  road: "https://tiles.openfreemap.org/styles/liberty",
  dark: "https://tiles.openfreemap.org/styles/dark",
  satellite: {
    version: 8,
    sources: {
      "esri-sat": {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        maxzoom: 18,
      },
      "esri-roads": {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        maxzoom: 18,
      },
      "esri-labels": {
        type: "raster",
        tiles: [
          "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
        ],
        tileSize: 256,
        maxzoom: 18,
      },
    },
    layers: [
      { id: "sat-base", type: "raster", source: "esri-sat" },
      { id: "sat-ref-roads", type: "raster", source: "esri-roads", paint: { "raster-opacity": 0.82 } },
      { id: "sat-ref-labels", type: "raster", source: "esri-labels", paint: { "raster-opacity": 0.95 } },
    ],
  },
};

let map = null;
let dotNetRef = null;
let styleReady = false;
let pendingSbw = null;
let pendingLsr = null;
let pendingSpc = null;
let currentLayer = "radar"; // radar | clouds
let currentMapStyle = "road"; // road | satellite | dark
let currentLat = 44.3936;
let currentLon = -89.8173;
let radarFrames = []; // [{ url, timeSec, maxzoom, label, isFuture }]
let liveFrameIdx = 0;
let currentFrame = 0;
let futureMode = false;
let isPlaying = true;
let playTimer = null;
let autoRefreshTimer = null;
let visibilityHandler = null;
let playIntervalMs = 650;
let activeMarker = null;
let pinMarker = null;
let flowWorker = null;
let showSbw = true;
let showLsr = true;
let showSpc = false;
let showSpotters = true;
let tileEpoch = Math.floor(Date.now() / 300000);
let interactionsBound = false;

// v7.1 Live Spotter State (Hibernating SpotterDO WebSocket + MapLibre Markers)
let spotterWs = null;
let spotterReconnectTimer = null;
let spotterReconnectDelay = 1200;
let spotterMap = new Map(); // id -> report
let spotterMarkers = new Map(); // id -> { marker, popup }
let spotterPickCategory = null; // non-null when user clicked "Pick on map instead"
let spotterPruneTimer = null;

function formatClockLabel(unixSec, isLive) {
  if (isLive) return "LIVE";
  try {
    const d = new Date(unixSec * 1000);
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch {
    return "";
  }
}

function formatFutureLabel(baseSec, hoursAhead) {
  try {
    const raw = new Date((baseSec + hoursAhead * 3600) * 1000);
    raw.setMinutes(0, 0, 0);
    const clock = raw.toLocaleTimeString([], { hour: "numeric" });
    return `+${hoursAhead}h · ${clock}`;
  } catch {
    return `+${hoursAhead}h`;
  }
}

function buildFutureFrames(baseSec) {
  return FUTURE_HOURS.map((hrs) => {
    const mins = String(hrs * 60).padStart(4, "0"); // F0060 .. F0360
    return {
      url: `${IEM_BASE}/hrrr::REFD-F${mins}-0/{z}/{x}/{y}.png?t=${tileEpoch}`,
      timeSec: baseSec + hrs * 3600,
      maxzoom: 9,
      label: formatFutureLabel(baseSec, hrs),
      isFuture: true,
    };
  });
}

function buildIemFallbackPastFrames() {
  const nowSec = Math.floor(Date.now() / 300000) * 300;
  return IEM_FALLBACK_OFFSETS.map((mins, i) => {
    const suffix = mins === 0 ? "" : `-m${mins}m`;
    const ts = nowSec - mins * 60;
    const isLive = i === IEM_FALLBACK_OFFSETS.length - 1;
    return {
      url: `${IEM_BASE}/nexrad-n0q${suffix}-900913/{z}/{x}/{y}.png?t=${tileEpoch}`,
      timeSec: ts,
      maxzoom: 12,
      label: formatClockLabel(ts, isLive),
      isFuture: false,
    };
  });
}

async function fetchRadarFrames() {
  let pastFrames = [];
  const inConus = currentLat >= 24 && currentLat <= 50 && currentLon >= -125 && currentLon <= -66;

  // Prefer razor-sharp IEM NEXRAD (maxzoom 12, 5-min cadence) inside CONUS;
  // RainViewer free public tiles are capped at maxzoom 7 (blurry at highway zoom).
  if (inConus) {
    pastFrames = buildIemFallbackPastFrames();
  } else {
    try {
      const res = await fetch(RAINVIEWER_API, { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        const host = data?.host || "https://tilecache.rainviewer.com";
        const past = Array.isArray(data?.radar?.past) ? data.radar.past : [];
        if (past.length > 0) {
          const slice = past.slice(-9);
          pastFrames = slice.map((f, i) => {
            const isLive = i === slice.length - 1;
            return {
              url: `${host}${f.path}/256/{z}/{x}/{y}/2/1_1.png`,
              timeSec: f.time,
              maxzoom: 7,
              label: formatClockLabel(f.time, isLive),
              isFuture: false,
            };
          });
        }
      }
    } catch (err) {
      console.warn("[radar] RainViewer manifest fetch failed, falling back to IEM:", err);
    }
    if (pastFrames.length === 0) {
      pastFrames = buildIemFallbackPastFrames();
    }
  }

  liveFrameIdx = pastFrames.length - 1;
  const liveSec = pastFrames[liveFrameIdx]?.timeSec || Math.floor(Date.now() / 1000);
  const futureFrames = buildFutureFrames(liveSec);
  return [...pastFrames, ...futureFrames];
}

function getCloudsUrl() {
  return `${IEM_BASE}/goes_east_conus_ch13/{z}/{x}/{y}.png?t=${tileEpoch}`;
}

function getRadarOpacity() {
  return currentMapStyle === "road" ? 0.84 : 0.86;
}

function getSavedMapStyle() {
  try {
    const saved = localStorage.getItem("waz_map_style");
    if (saved === "road" || saved === "satellite" || saved === "dark") return saved;
  } catch {}
  return "road";
}

function saveMapStyle(styleKey) {
  try {
    localStorage.setItem("waz_map_style", styleKey);
  } catch {}
}

function resolveStyleDefinition(styleKey) {
  if (styleKey === "satellite") {
    return JSON.parse(JSON.stringify(MAP_STYLES.satellite));
  }
  return MAP_STYLES[styleKey] || MAP_STYLES.road;
}

function findOverlayAnchorLayer() {
  if (!map) return undefined;
  const layers = map.getStyle()?.layers || [];
  if (currentMapStyle === "satellite") {
    const refRoads = layers.find((l) => l.id === "sat-ref-roads");
    return refRoads ? refRoads.id : undefined;
  }
  const labelLayer = layers.find(
    (l) =>
      l.type === "symbol" &&
      (l.id.includes("label") || l.id.includes("name") || l.id.includes("shield") || l.id.includes("place"))
  );
  if (labelLayer) return labelLayer.id;
  const anySymbol = layers.find((l) => l.type === "symbol");
  return anySymbol ? anySymbol.id : undefined;
}

function computeNextLoopIndex(idx) {
  if (radarFrames.length === 0) return 0;
  if (futureMode) {
    const start = liveFrameIdx;
    const end = radarFrames.length - 1;
    if (idx < start || idx >= end) return start;
    return idx + 1;
  }
  if (idx >= liveFrameIdx) return 0;
  return idx + 1;
}

function removeOldRadarLayers() {
  if (!map) return;
  for (let i = 0; i < 24; i++) {
    const lyrId = `waz-radar-lyr-${i}`;
    const srcId = `waz-radar-src-${i}`;
    if (map.getLayer(lyrId)) map.removeLayer(lyrId);
    if (map.getSource(srcId)) map.removeSource(srcId);
  }
}

function attachRadarStack() {
  if (!map || !styleReady || radarFrames.length === 0) return;
  removeOldRadarLayers();

  const anchorId = findOverlayAnchorLayer();
  const radarOp = getRadarOpacity();
  const nextIdx = computeNextLoopIndex(currentFrame);

  radarFrames.forEach((frame, idx) => {
    const srcId = `waz-radar-src-${idx}`;
    const lyrId = `waz-radar-lyr-${idx}`;
    map.addSource(srcId, {
      type: "raster",
      tiles: [frame.url],
      tileSize: 256,
      maxzoom: frame.maxzoom || 7,
    });
    let op = 0;
    if (currentLayer === "radar") {
      if (idx === currentFrame) op = radarOp;
      else if (idx === nextIdx) op = 0.001;
    }
    map.addLayer(
      {
        id: lyrId,
        type: "raster",
        source: srcId,
        paint: {
          "raster-opacity": op,
          "raster-opacity-transition": { duration: 150 },
          "raster-fade-duration": 0,
          "raster-resampling": "linear",
        },
      },
      anchorId
    );
  });
}

function attachWeatherLayers() {
  if (!map) return;
  styleReady = true;
  const anchorId = findOverlayAnchorLayer();

  // 1. Unified Past + Future Radar Stack
  attachRadarStack();

  // 2. Live Satellite Clouds (desaturated to natural white/gray cloud cover)
  if (!map.getSource("iem-clouds-src")) {
    map.addSource("iem-clouds-src", {
      type: "raster",
      tiles: [getCloudsUrl()],
      tileSize: 256,
    });
  }
  if (!map.getLayer("iem-clouds-lyr")) {
    map.addLayer(
      {
        id: "iem-clouds-lyr",
        type: "raster",
        source: "iem-clouds-src",
        paint: {
          "raster-opacity": currentLayer === "clouds" ? 0.62 : 0,
          "raster-saturation": -1,
          "raster-contrast": 0.12,
          "raster-fade-duration": 0,
        },
      },
      anchorId
    );
  }

  // 3. NOAA SPC Day 1 Severe Storm Risk Outlook (below warning boxes)
  if (!map.getSource("spc-src")) {
    map.addSource("spc-src", {
      type: "geojson",
      data: pendingSpc || { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getLayer("spc-fill")) {
    map.addLayer(
      {
        id: "spc-fill",
        type: "fill",
        source: "spc-src",
        paint: {
          "fill-color": [
            "match",
            ["get", "LABEL"],
            "TSTM", "#86efac",
            "MRGL", "#22c55e",
            "SLGT", "#eab308",
            "ENH", "#f97316",
            "MDT", "#ef4444",
            "HIGH", "#d946ef",
            "#38bdf8",
          ],
          "fill-opacity": 0.2,
        },
      },
      anchorId
    );
  }
  if (!map.getLayer("spc-line")) {
    map.addLayer(
      {
        id: "spc-line",
        type: "line",
        source: "spc-src",
        paint: {
          "line-color": [
            "match",
            ["get", "LABEL"],
            "TSTM", "#4ade80",
            "MRGL", "#16a34a",
            "SLGT", "#ca8a04",
            "ENH", "#ea580c",
            "MDT", "#dc2626",
            "HIGH", "#c026d3",
            "#0284c7",
          ],
          "line-width": 2,
          "line-dasharray": [3, 2],
        },
      },
      anchorId
    );
  }

  // 4. Weather Warnings (NWS Tornado / Severe Storm / Flash Flood Polygons)
  if (!map.getSource("sbw-src")) {
    map.addSource("sbw-src", {
      type: "geojson",
      data: pendingSbw || { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getLayer("sbw-fill")) {
    map.addLayer({
      id: "sbw-fill",
      type: "fill",
      source: "sbw-src",
      paint: {
        "fill-color": [
          "match",
          ["get", "phenomena"],
          "TO", "#ef4444",
          "SV", "#f59e0b",
          "FF", "#10b981",
          "#0284c7",
        ],
        "fill-opacity": 0.22,
      },
    });
  }
  if (!map.getLayer("sbw-line")) {
    map.addLayer({
      id: "sbw-line",
      type: "line",
      source: "sbw-src",
      paint: {
        "line-color": [
          "match",
          ["get", "phenomena"],
          "TO", "#dc2626",
          "SV", "#d97706",
          "FF", "#059669",
          "#0284c7",
        ],
        "line-width": 2.4,
      },
    });
  }

  // 5. Local Storm Reports (Hail, Wind Damage, Flooding)
  if (!map.getSource("lsr-src")) {
    map.addSource("lsr-src", {
      type: "geojson",
      data: pendingLsr || { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getLayer("lsr-dots")) {
    map.addLayer({
      id: "lsr-dots",
      type: "circle",
      source: "lsr-src",
      paint: {
        "circle-radius": 6.5,
        "circle-color": "#0ea5e9",
        "circle-stroke-width": 2,
        "circle-stroke-color": "#ffffff",
      },
    });
  }

  setOverlayVisibility(showSbw, showLsr, showSpc);
  setLayerMode(currentLayer);
}

function warningTitleFromCode(code) {
  switch (code) {
    case "TO": return "Tornado Warning";
    case "SV": return "Severe Thunderstorm Warning";
    case "FF": return "Flash Flood Warning";
    case "MA": return "Special Marine Warning";
    case "SQ": return "Snow Squall Warning";
    default: return "Weather Warning";
  }
}

function spcDescription(code) {
  switch (code) {
    case "TSTM": return { title: "General Thunderstorm Zone", note: "Non-severe thunderstorms possible today." };
    case "MRGL": return { title: "Marginal Severe Risk (Level 1 of 5)", note: "Isolated strong-to-severe storms possible." };
    case "SLGT": return { title: "Slight Severe Risk (Level 2 of 5)", note: "Scattered severe thunderstorms possible." };
    case "ENH": return { title: "Enhanced Severe Risk (Level 3 of 5)", note: "Numerous severe storms possible — stay weather-aware." };
    case "MDT": return { title: "Moderate Severe Risk (Level 4 of 5)", note: "Widespread severe storms likely." };
    case "HIGH": return { title: "High Severe Risk (Level 5 of 5)", note: "Major severe weather outbreak expected." };
    default: return { title: "SPC Storm Outlook", note: "NOAA Storm Prediction Center Day 1 outlook." };
  }
}

function bindMapInteractions() {
  if (!map || interactionsBound) return;
  interactionsBound = true;

  map.on("click", (e) => {
    const queryLayers = [];
    if (map.getLayer("lsr-dots")) queryLayers.push("lsr-dots");
    if (map.getLayer("sbw-fill")) queryLayers.push("sbw-fill");
    if (showSpc && map.getLayer("spc-fill")) queryLayers.push("spc-fill");

    const hits = queryLayers.length > 0 ? map.queryRenderedFeatures(e.point, { layers: queryLayers }) : [];

    const lsrHit = hits.find((f) => f.layer?.id === "lsr-dots");
    if (lsrHit) {
      const p = lsrHit.properties || {};
      const html = `<div style="color:#0f172a;font-size:12px;line-height:1.4;font-family:system-ui,sans-serif;">
        <div style="font-weight:800;font-size:13px;margin-bottom:2px;">📍 ${p.type || "Storm Report"}${p.magnitude ? ` (${p.magnitude} ${p.unit || ""})` : ""}</div>
        <div style="color:#475569;font-weight:600;">${p.city || ""}${p.county ? `, ${p.county}` : ""}</div>
        ${p.remark ? `<div style="margin-top:4px;color:#334155;">${p.remark}</div>` : ""}
      </div>`;
      new maplibregl.Popup({ closeButton: true, maxWidth: "250px" }).setLngLat(e.lngLat).setHTML(html).addTo(map);
      return;
    }

    const sbwHit = hits.find((f) => f.layer?.id === "sbw-fill");
    if (sbwHit) {
      const p = sbwHit.properties || {};
      const title = p.event || warningTitleFromCode(p.phenomena);
      const html = `<div style="color:#0f172a;font-size:12px;line-height:1.4;font-family:system-ui,sans-serif;">
        <div style="font-weight:800;font-size:13px;color:#b91c1c;margin-bottom:2px;">⚠️ ${title}</div>
        ${p.wfo ? `<div style="color:#475569;font-weight:600;">Issued by NWS ${p.wfo}</div>` : ""}
        ${p.expire ? `<div style="margin-top:3px;color:#334155;">Active until ${p.expire}</div>` : ""}
      </div>`;
      new maplibregl.Popup({ closeButton: true, maxWidth: "250px" }).setLngLat(e.lngLat).setHTML(html).addTo(map);
      return;
    }

    const spcHit = hits.find((f) => f.layer?.id === "spc-fill");
    if (spcHit) {
      const p = spcHit.properties || {};
      const info = spcDescription(p.LABEL);
      const html = `<div style="color:#0f172a;font-size:12px;line-height:1.4;font-family:system-ui,sans-serif;">
        <div style="font-weight:800;font-size:13px;margin-bottom:2px;">⛈️ ${info.title}</div>
        <div style="color:#334155;">${info.note}</div>
      </div>`;
      new maplibregl.Popup({ closeButton: true, maxWidth: "250px" }).setLngLat(e.lngLat).setHTML(html).addTo(map);
      return;
    }

    const { lat: pLat, lng: pLon } = e.lngLat;

    // v7.1 "Pick on map instead" mode for Spotter reporting
    if (spotterPickCategory) {
      const cat = spotterPickCategory;
      setSpotterPickMode(null);
      if (dotNetRef) {
        dotNetRef.invokeMethodAsync("OnSpotterMapPicked", cat, pLat, pLon).catch(() => {});
      }
      return;
    }

    setPinMarker(pLat, pLon);
    runOpticalFlow(pLat, pLon, true);
    if (dotNetRef) {
      dotNetRef.invokeMethodAsync("OnMapPinDropped", pLat, pLon);
    }
  });
}

function notifyCurrentFrame() {
  if (!dotNetRef || radarFrames.length === 0) return;
  const f = radarFrames[currentFrame] || radarFrames[liveFrameIdx] || radarFrames[0];
  dotNetRef
    .invokeMethodAsync(
      "OnRadarFrameChanged",
      currentFrame,
      radarFrames.length,
      liveFrameIdx,
      f.label || "LIVE",
      !!f.isFuture,
      futureMode
    )
    .catch(() => {});
}

export async function initMap(containerId, lat, lon, nexradCode, netRef) {
  dotNetRef = netRef;
  currentLat = lat;
  currentLon = lon;
  currentMapStyle = getSavedMapStyle();
  styleReady = false;
  interactionsBound = false;
  futureMode = false;
  tileEpoch = Math.floor(Date.now() / 300000);

  const framesPromise = fetchRadarFrames();

  if (map) {
    try { map.remove(); } catch {}
    map = null;
  }

  map = new maplibregl.Map({
    container: containerId,
    style: resolveStyleDefinition(currentMapStyle),
    center: [lon, lat],
    zoom: 7.4,
    attributionControl: false,
    pitchWithRotate: false,
  });

  map.on("style.load", () => {
    attachWeatherLayers();
  });

  map.on("load", async () => {
    radarFrames = await framesPromise;
    currentFrame = liveFrameIdx;

    if (!styleReady) attachWeatherLayers();
    else attachRadarStack();
    bindMapInteractions();

    activeMarker = createDotMarker("#2563eb", 15, "#ffffff").setLngLat([lon, lat]).addTo(map);

    map.resize();
    setTimeout(() => { if (map) map.resize(); }, 250);

    isPlaying = true;
    setFrame(currentFrame);
    notifyCurrentFrame();
    startLoop();
    runOpticalFlow(currentLat, currentLon, false);
    startAutoRefresh();
    startSpotterFeed();
  });

  return currentMapStyle;
}

export function getMapStyle() {
  return currentMapStyle;
}

export function setMapStyle(styleKey) {
  if (!map || !MAP_STYLES[styleKey] || styleKey === currentMapStyle) return;
  currentMapStyle = styleKey;
  saveMapStyle(styleKey);
  styleReady = false;
  map.setStyle(resolveStyleDefinition(styleKey));
}

export function setFutureMode(enable) {
  futureMode = !!enable;
  if (radarFrames.length === 0) return;
  if (futureMode) {
    // Jump right to +1h forecast frame and start looping LIVE -> +6h
    currentFrame = Math.min(radarFrames.length - 1, liveFrameIdx + 1);
    isPlaying = true;
    setFrame(currentFrame);
    startLoop();
  } else {
    currentFrame = liveFrameIdx;
    isPlaying = true;
    setFrame(currentFrame);
    startLoop();
  }
}

export function zoomIn() {
  if (map) map.zoomIn({ duration: 220 });
}

export function zoomOut() {
  if (map) map.zoomOut({ duration: 220 });
}

export function recenter() {
  if (map) map.flyTo({ center: [currentLon, currentLat], zoom: 7.6, duration: 650 });
}

function startAutoRefresh() {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer);
  autoRefreshTimer = setInterval(() => {
    if (document.visibilityState === "visible") {
      refreshRadarTiles();
      if (dotNetRef) dotNetRef.invokeMethodAsync("OnAutoRefreshTick").catch(() => {});
    }
  }, 5 * 60 * 1000);

  if (visibilityHandler) {
    document.removeEventListener("visibilitychange", visibilityHandler);
  }
  visibilityHandler = () => {
    if (document.visibilityState === "visible") {
      if (map) map.resize();
      refreshRadarTiles();
      if (isPlaying && !playTimer) startLoop();
      if (dotNetRef) dotNetRef.invokeMethodAsync("OnAutoRefreshTick").catch(() => {});
      if (!spotterWs || spotterWs.readyState !== WebSocket.OPEN) {
        connectSpotterWs();
      } else {
        try { spotterWs.send(JSON.stringify({ type: "sync" })); } catch {}
      }
    }
  };
  document.addEventListener("visibilitychange", visibilityHandler);
}

export async function refreshRadarTiles() {
  if (!map || !styleReady) return;
  const nextEpoch = Math.floor(Date.now() / 300000);
  if (nextEpoch !== tileEpoch) {
    tileEpoch = nextEpoch;
    const latestFrames = await fetchRadarFrames();
    if (latestFrames.length > 0) {
      radarFrames = latestFrames;
      currentFrame = Math.min(currentFrame, radarFrames.length - 1);
      attachRadarStack();
      notifyCurrentFrame();
    }
    const cloudsSrc = map.getSource("iem-clouds-src");
    if (cloudsSrc && cloudsSrc.setTiles) cloudsSrc.setTiles([getCloudsUrl()]);
  }
  runOpticalFlow(currentLat, currentLon, false);
}

function createDotMarker(color, size, borderColor = "#ffffff") {
  const el = document.createElement("div");
  el.style.width = `${size}px`;
  el.style.height = `${size}px`;
  el.style.borderRadius = "50%";
  el.style.background = color;
  el.style.border = `2.5px solid ${borderColor}`;
  el.style.boxShadow = `0 0 0 4px rgba(37, 99, 235, 0.25), 0 2px 8px rgba(0, 0, 0, 0.45)`;
  return new maplibregl.Marker({ element: el });
}

function setPinMarker(lat, lon) {
  if (!map) return;
  if (pinMarker) pinMarker.remove();
  pinMarker = createDotMarker("#10b981", 15, "#ffffff").setLngLat([lon, lat]).addTo(map);
}

export function clearPin() {
  if (pinMarker) {
    pinMarker.remove();
    pinMarker = null;
  }
  runOpticalFlow(currentLat, currentLon, false);
}

export function flyToLocation(lat, lon) {
  currentLat = lat;
  currentLon = lon;
  if (!map) return;
  map.flyTo({ center: [lon, lat], zoom: 7.6, duration: 800 });
  if (activeMarker) activeMarker.setLngLat([lon, lat]);
  if (pinMarker) {
    pinMarker.remove();
    pinMarker = null;
  }
  runOpticalFlow(lat, lon, false);
}

export function updateOverlays(sbwGeoJson, lsrGeoJson, spcGeoJson) {
  pendingSbw = sbwGeoJson ?? pendingSbw;
  pendingLsr = lsrGeoJson ?? pendingLsr;
  pendingSpc = spcGeoJson ?? pendingSpc;
  if (!map || !styleReady) return;
  const sbw = map.getSource("sbw-src");
  if (sbw && pendingSbw) sbw.setData(pendingSbw);
  const lsr = map.getSource("lsr-src");
  if (lsr && pendingLsr) lsr.setData(pendingLsr);
  const spc = map.getSource("spc-src");
  if (spc && pendingSpc) spc.setData(pendingSpc);
}

export function setLayerMode(mode) {
  currentLayer = mode === "clouds" || mode === "ir" ? "clouds" : "radar";
  if (!map || !styleReady) return;

  const radarOp = getRadarOpacity();
  const nextIdx = computeNextLoopIndex(currentFrame);
  radarFrames.forEach((_, idx) => {
    let op = 0;
    if (currentLayer === "radar") {
      if (idx === currentFrame) op = radarOp;
      else if (idx === nextIdx) op = 0.001;
    }
    if (map.getLayer(`waz-radar-lyr-${idx}`)) {
      map.setPaintProperty(`waz-radar-lyr-${idx}`, "raster-opacity", op);
    }
  });
  if (map.getLayer("iem-clouds-lyr")) {
    map.setPaintProperty("iem-clouds-lyr", "raster-opacity", currentLayer === "clouds" ? 0.62 : 0);
  }
}

export function setOverlayVisibility(sbwVisible, lsrVisible, spcVisible) {
  showSbw = sbwVisible;
  showLsr = lsrVisible;
  if (typeof spcVisible === "boolean") showSpc = spcVisible;
  if (!map || !styleReady) return;
  const sbwVis = showSbw ? "visible" : "none";
  const lsrVis = showLsr ? "visible" : "none";
  const spcVis = showSpc ? "visible" : "none";
  if (map.getLayer("sbw-fill")) map.setLayoutProperty("sbw-fill", "visibility", sbwVis);
  if (map.getLayer("sbw-line")) map.setLayoutProperty("sbw-line", "visibility", sbwVis);
  if (map.getLayer("lsr-dots")) map.setLayoutProperty("lsr-dots", "visibility", lsrVis);
  if (map.getLayer("spc-fill")) map.setLayoutProperty("spc-fill", "visibility", spcVis);
  if (map.getLayer("spc-line")) map.setLayoutProperty("spc-line", "visibility", spcVis);
}

export function setFrame(idx) {
  if (radarFrames.length === 0) return;
  currentFrame = Math.max(0, Math.min(radarFrames.length - 1, idx));
  futureMode = currentFrame > liveFrameIdx;
  if (!map || !styleReady || currentLayer !== "radar") return;
  const radarOp = getRadarOpacity();
  const nextIdx = computeNextLoopIndex(currentFrame);
  radarFrames.forEach((_, i) => {
    if (map.getLayer(`waz-radar-lyr-${i}`)) {
      const op = i === currentFrame ? radarOp : i === nextIdx ? 0.001 : 0;
      map.setPaintProperty(`waz-radar-lyr-${i}`, "raster-opacity", op);
    }
  });
  notifyCurrentFrame();
}

export function setPlaying(playing) {
  isPlaying = playing;
  if (isPlaying) startLoop();
  else stopLoop();
}

export function setSpeed(fast) {
  playIntervalMs = fast ? 340 : 650;
  if (isPlaying) {
    stopLoop();
    startLoop();
  }
}

function scheduleNextFrame() {
  stopLoop();
  if (!isPlaying) return;
  const endIdx = futureMode ? radarFrames.length - 1 : liveFrameIdx;
  const isEndFrame = radarFrames.length > 0 && currentFrame === endIdx;
  const delay = isEndFrame ? Math.max(1300, playIntervalMs * 2) : playIntervalMs;
  playTimer = setTimeout(() => {
    if (!isPlaying) return;
    if (currentLayer === "radar" && radarFrames.length > 0) {
      const prevMode = futureMode;
      const next = computeNextLoopIndex(currentFrame);
      currentFrame = next;
      futureMode = prevMode; // preserve future loop across liveFrameIdx wraparound
      if (map && styleReady) {
        const radarOp = getRadarOpacity();
        const preloadIdx = computeNextLoopIndex(currentFrame);
        radarFrames.forEach((_, i) => {
          if (map.getLayer(`waz-radar-lyr-${i}`)) {
            const op = i === currentFrame ? radarOp : i === preloadIdx ? 0.001 : 0;
            map.setPaintProperty(`waz-radar-lyr-${i}`, "raster-opacity", op);
          }
        });
      }
      notifyCurrentFrame();
    }
    scheduleNextFrame();
  }, delay);
}

function startLoop() {
  scheduleNextFrame();
}

function stopLoop() {
  if (playTimer) {
    clearTimeout(playTimer);
    playTimer = null;
  }
}

export function runOpticalFlow(lat, lon, isCustomPin) {
  try {
    if (!flowWorker) {
      flowWorker = new Worker("/js/radar-flow.worker.js");
      flowWorker.onmessage = (e) => {
        if (e.data?.success && dotNetRef) {
          dotNetRef.invokeMethodAsync("OnRainVectorComputed", e.data.result);
        }
      };
    }
    flowWorker.postMessage({ action: "track", lat, lon, isCustomPin });
  } catch (err) {
    console.warn("[radar] rain tracking skipped:", err);
  }
}

export function disposeMap() {
  stopLoop();
  stopSpotterFeed();
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  if (visibilityHandler) {
    document.removeEventListener("visibilitychange", visibilityHandler);
    visibilityHandler = null;
  }
  styleReady = false;
  interactionsBound = false;
  if (flowWorker) {
    flowWorker.terminate();
    flowWorker = null;
  }
  if (map) {
    map.remove();
    map = null;
  }
}

// ─── v7.1 Live Spotter WebSocket, Markers & 1-Tap Vote Popups ───────────────

function formatRelativeAgo(tsMs) {
  const diffMin = Math.max(0, Math.round((Date.now() - tsMs) / 60000));
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const hrs = Math.floor(diffMin / 60);
  const rem = diffMin % 60;
  return rem > 0 ? `${hrs}h ${rem}m ago` : `${hrs}h ago`;
}

function formatExpiresIn(expMs) {
  const diffMin = Math.max(1, Math.round((expMs - Date.now()) / 60000));
  if (diffMin < 60) return `${diffMin}m left`;
  const hrs = Math.floor(diffMin / 60);
  const rem = diffMin % 60;
  return rem > 0 ? `${hrs}h ${rem}m left` : `${hrs}h left`;
}

function notifySpotterCount() {
  if (dotNetRef) {
    dotNetRef.invokeMethodAsync("OnSpotterCountChanged", spotterMap.size).catch(() => {});
  }
}

function buildSpotterPopupNode(report) {
  const wrap = document.createElement("div");
  wrap.className = "spotter-popup";

  const title = document.createElement("div");
  title.className = "sp-title";
  title.textContent = `${report.emoji || "⚠️"} ${report.label || report.category}`;
  wrap.appendChild(title);

  const metaParts = [formatRelativeAgo(report.updatedAt || report.createdAt)];
  if (report.headingLabel) metaParts.push(report.headingLabel);
  metaParts.push(formatExpiresIn(report.expiresAt));

  const meta = document.createElement("div");
  meta.className = "sp-meta";
  meta.textContent = metaParts.join(" · ");
  wrap.appendChild(meta);

  if (report.confirmations > 1 || report.goneVotes > 0) {
    const badges = document.createElement("div");
    badges.className = "sp-badges";
    if (report.confirmations > 1) {
      const b = document.createElement("span");
      b.className = "sp-badge conf";
      b.textContent = `×${report.confirmations} confirmed`;
      badges.appendChild(b);
    }
    if (report.goneVotes > 0) {
      const g = document.createElement("span");
      g.className = "sp-badge gone";
      g.textContent = `${report.goneVotes}/2 gone`;
      badges.appendChild(g);
    }
    wrap.appendChild(badges);
  }

  const actions = document.createElement("div");
  actions.className = "sp-actions";

  const statusLine = document.createElement("div");
  statusLine.className = "sp-status";

  const btnStill = document.createElement("button");
  btnStill.type = "button";
  btnStill.className = "sp-btn still";
  btnStill.textContent = "👍 Still There";

  const btnGone = document.createElement("button");
  btnGone.type = "button";
  btnGone.className = "sp-btn gone";
  btnGone.textContent = "✕ Gone";

  const castVote = async (action) => {
    btnStill.disabled = true;
    btnGone.disabled = true;
    statusLine.textContent = "Updating…";
    try {
      const res = await fetch("/api/spotter/vote", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: report.id, action }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        statusLine.textContent = data.error || "Could not update.";
        btnStill.disabled = false;
        btnGone.disabled = false;
        return;
      }
      if (data.removed) {
        removeSpotterReport(report.id);
      } else if (data.report) {
        upsertSpotterReport(data.report);
        statusLine.textContent = data.alreadyVoted
          ? "Already recorded"
          : action === "still"
            ? "Confirmed (+15m)"
            : "Marked gone (1 more clears)";
      }
    } catch {
      statusLine.textContent = "Network error.";
      btnStill.disabled = false;
      btnGone.disabled = false;
    }
  };

  btnStill.addEventListener("click", (ev) => {
    ev.stopPropagation();
    castVote("still");
  });
  btnGone.addEventListener("click", (ev) => {
    ev.stopPropagation();
    castVote("gone");
  });

  actions.appendChild(btnStill);
  actions.appendChild(btnGone);
  wrap.appendChild(actions);
  wrap.appendChild(statusLine);
  return wrap;
}

function createSpotterMarkerElement(report) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = `spotter-pin cat-${report.category || "hazard"}`;
  if (Date.now() - (report.updatedAt || report.createdAt) < 5 * 60 * 1000) {
    el.classList.add("fresh");
  }
  el.title = `${report.label}${report.headingLabel ? ` · ${report.headingLabel}` : ""}`;

  const ico = document.createElement("span");
  ico.className = "spotter-pin-ico";
  ico.textContent = report.emoji || "⚠️";
  el.appendChild(ico);

  if (report.confirmations > 1) {
    const cnt = document.createElement("span");
    cnt.className = "spotter-pin-cnt";
    cnt.textContent = `×${report.confirmations}`;
    el.appendChild(cnt);
  }

  return el;
}

function upsertSpotterReport(report) {
  if (!report || !report.id) return;
  if (report.expiresAt && report.expiresAt <= Date.now()) {
    removeSpotterReport(report.id);
    return;
  }
  spotterMap.set(report.id, report);
  if (!map) {
    notifySpotterCount();
    return;
  }

  const existing = spotterMarkers.get(report.id);
  const wasPopupOpen = existing?.popup?.isOpen?.() || false;
  if (existing) {
    try { existing.marker.remove(); } catch {}
    spotterMarkers.delete(report.id);
  }

  if (showSpotters) {
    const el = createSpotterMarkerElement(report);
    const popup = new maplibregl.Popup({ offset: 22, closeButton: true, maxWidth: "250px" })
      .setDOMContent(buildSpotterPopupNode(report));
    const marker = new maplibregl.Marker({ element: el, anchor: "center" })
      .setLngLat([report.lon, report.lat])
      .setPopup(popup)
      .addTo(map);
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      popup.setDOMContent(buildSpotterPopupNode(spotterMap.get(report.id) || report));
      marker.togglePopup();
    });
    if (wasPopupOpen) marker.togglePopup();
    spotterMarkers.set(report.id, { marker, popup });
  }
  notifySpotterCount();
}

function removeSpotterReport(id) {
  spotterMap.delete(id);
  const existing = spotterMarkers.get(id);
  if (existing) {
    try { existing.marker.remove(); } catch {}
    spotterMarkers.delete(id);
  }
  notifySpotterCount();
}

function clearAllSpotterReports() {
  spotterMap.clear();
  for (const entry of spotterMarkers.values()) {
    try { entry.marker.remove(); } catch {}
  }
  spotterMarkers.clear();
  notifySpotterCount();
}

function applySpotterSnapshot(reports) {
  const incomingIds = new Set();
  for (const r of reports || []) {
    if (!r || !r.id) continue;
    incomingIds.add(r.id);
    upsertSpotterReport(r);
  }
  for (const id of Array.from(spotterMap.keys())) {
    if (!incomingIds.has(id)) removeSpotterReport(id);
  }
  notifySpotterCount();
}

function connectSpotterWs() {
  if (spotterReconnectTimer) {
    clearTimeout(spotterReconnectTimer);
    spotterReconnectTimer = null;
  }
  if (spotterWs) {
    try { spotterWs.close(); } catch {}
    spotterWs = null;
  }
  try {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/api/spotter/ws`);
    spotterWs = ws;
    ws.onopen = () => {
      spotterReconnectDelay = 1200;
    };
    ws.onmessage = (ev) => {
      if (!ev.data || ev.data === "pong") return;
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "snapshot") applySpotterSnapshot(msg.reports);
        else if (msg.type === "report_upsert" && msg.report) upsertSpotterReport(msg.report);
        else if (msg.type === "report_remove" && msg.id) removeSpotterReport(msg.id);
        else if (msg.type === "clear_all") clearAllSpotterReports();
      } catch {}
    };
    ws.onclose = () => {
      if (spotterWs === ws) spotterWs = null;
      if (!map) return;
      spotterReconnectTimer = setTimeout(() => {
        spotterReconnectDelay = Math.min(30000, Math.round(spotterReconnectDelay * 1.7));
        connectSpotterWs();
      }, spotterReconnectDelay);
    };
    ws.onerror = () => {
      try { ws.close(); } catch {}
    };
  } catch {}
}

function startSpotterFeed() {
  fetch("/api/spotter/reports", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data && Array.isArray(data.reports)) applySpotterSnapshot(data.reports);
    })
    .catch(() => {});

  connectSpotterWs();

  if (spotterPruneTimer) clearInterval(spotterPruneTimer);
  spotterPruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, r] of spotterMap.entries()) {
      if (r.expiresAt && r.expiresAt <= now) removeSpotterReport(id);
    }
  }, 30000);
}

function stopSpotterFeed() {
  if (spotterReconnectTimer) {
    clearTimeout(spotterReconnectTimer);
    spotterReconnectTimer = null;
  }
  if (spotterPruneTimer) {
    clearInterval(spotterPruneTimer);
    spotterPruneTimer = null;
  }
  if (spotterWs) {
    try { spotterWs.close(); } catch {}
    spotterWs = null;
  }
  clearAllSpotterReports();
}

export function setSpotterVisible(visible) {
  showSpotters = !!visible;
  if (!showSpotters) {
    for (const entry of spotterMarkers.values()) {
      try { entry.marker.remove(); } catch {}
    }
    spotterMarkers.clear();
  } else {
    for (const r of spotterMap.values()) {
      upsertSpotterReport(r);
    }
  }
}

export function setSpotterPickMode(category) {
  spotterPickCategory = category || null;
  if (map) {
    map.getCanvas().style.cursor = spotterPickCategory ? "crosshair" : "";
  }
}

export async function submitSpotterReport(category, lat, lon, headingDeg) {
  try {
    const res = await fetch("/api/spotter/report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ category, lat, lon, headingDeg }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, merged: false, report: null, error: data.error || `HTTP ${res.status}` };
    }
    if (data.report) {
      upsertSpotterReport(data.report);
      if (map) {
        map.flyTo({ center: [data.report.lon, data.report.lat], zoom: Math.max(map.getZoom(), 11.2), duration: 600 });
      }
    }
    return { ok: true, merged: !!data.merged, report: data.report || null, error: null };
  } catch (err) {
    return { ok: false, merged: false, report: null, error: err?.message || "Network error" };
  }
}

export async function undoSpotterReport(id, merged) {
  try {
    const res = await fetch("/api/spotter/undo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, merged: !!merged }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      if (data.removed) removeSpotterReport(id);
      else if (data.report) upsertSpotterReport(data.report);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function cleanReportQueryParam() {
  try {
    const u = new URL(window.location.href);
    if (u.searchParams.has("report")) {
      u.searchParams.delete("report");
      const nextUrl = u.pathname + (u.searchParams.toString() ? `?${u.searchParams.toString()}` : "") + u.hash;
      window.history.replaceState({}, "", nextUrl);
    }
  } catch {}
}
