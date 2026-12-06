// radar.module.js — MapLibre GL JS + IEM NEXRAD / Doppler Velocity / GOES-East / SBW / LSR

const IEM_BASE = "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0";
const FRAME_OFFSETS = [55, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5, 0];

let map = null;
let dotNetRef = null;
let firstSymbolId = null;
let styleReady = false;
let pendingSbw = null;
let pendingLsr = null;
let currentLayer = "radar"; // radar | velocity | ir
let currentNexrad = "GRB";
let currentLat = 44.3936;
let currentLon = -89.8173;
let currentFrame = 11;
let isPlaying = true;
let playTimer = null;
let autoRefreshTimer = null;
let visibilityHandler = null;
let playIntervalMs = 550;
let activeMarker = null;
let pinMarker = null;
let flowWorker = null;
let showSbw = true;
let showLsr = true;
let tileEpoch = Math.floor(Date.now() / 300000);

function getRadarUrl(minsAgo) {
  const suffix = minsAgo === 0 ? "" : `-m${minsAgo}m`;
  return `${IEM_BASE}/nexrad-n0q${suffix}-900913/{z}/{x}/{y}.png?t=${tileEpoch}`;
}

function getVelocityUrl(siteCode) {
  return `${IEM_BASE}/ridge::${siteCode}-N0U-0/{z}/{x}/{y}.png?t=${tileEpoch}`;
}

function getIrUrl() {
  return `${IEM_BASE}/goes_east_conus_ch13/{z}/{x}/{y}.png?t=${tileEpoch}`;
}

export function initMap(containerId, lat, lon, nexradCode, netRef) {
  dotNetRef = netRef;
  currentNexrad = nexradCode || "GRB";
  currentLat = lat;
  currentLon = lon;
  styleReady = false;
  tileEpoch = Math.floor(Date.now() / 300000);

  if (map) {
    try { map.remove(); } catch {}
    map = null;
  }

  map = new maplibregl.Map({
    container: containerId,
    style: "https://tiles.openfreemap.org/styles/dark",
    center: [lon, lat],
    zoom: 8.5,
    attributionControl: false,
    pitchWithRotate: false,
  });

  map.on("load", () => {
    styleReady = true;
    const layers = map.getStyle().layers || [];
    const symbolLayer = layers.find((l) => l.type === "symbol");
    firstSymbolId = symbolLayer ? symbolLayer.id : undefined;

    // 1. Pre-register 12-frame IEM NEXRAD Composite stack (inserted BELOW labels)
    FRAME_OFFSETS.forEach((mins, idx) => {
      const srcId = `iem-radar-src-${idx}`;
      const lyrId = `iem-radar-lyr-${idx}`;
      map.addSource(srcId, {
        type: "raster",
        tiles: [getRadarUrl(mins)],
        tileSize: 256,
      });
      map.addLayer(
        {
          id: lyrId,
          type: "raster",
          source: srcId,
          paint: {
            "raster-opacity": idx === currentFrame ? 0.78 : 0,
            "raster-opacity-transition": { duration: 120 },
            "raster-fade-duration": 0,
          },
        },
        firstSymbolId
      );
    });

    // 2. Single-Site Doppler Velocity Layer (GRB / ARX / etc.)
    map.addSource("iem-vel-src", {
      type: "raster",
      tiles: [getVelocityUrl(currentNexrad)],
      tileSize: 256,
    });
    map.addLayer(
      {
        id: "iem-vel-lyr",
        type: "raster",
        source: "iem-vel-src",
        paint: { "raster-opacity": 0, "raster-fade-duration": 0 },
      },
      firstSymbolId
    );

    // 3. GOES-East Infrared Satellite Layer
    map.addSource("iem-ir-src", {
      type: "raster",
      tiles: [getIrUrl()],
      tileSize: 256,
    });
    map.addLayer(
      {
        id: "iem-ir-lyr",
        type: "raster",
        source: "iem-ir-src",
        paint: { "raster-opacity": 0, "raster-fade-duration": 0 },
      },
      firstSymbolId
    );

    // 4. NWS Storm-Based Warning Polygons (SBW)
    map.addSource("sbw-src", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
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
          "#38bdf8",
        ],
        "fill-opacity": 0.18,
      },
    });
    map.addLayer({
      id: "sbw-line",
      type: "line",
      source: "sbw-src",
      paint: {
        "line-color": [
          "match",
          ["get", "phenomena"],
          "TO", "#ef4444",
          "SV", "#f59e0b",
          "FF", "#10b981",
          "#38bdf8",
        ],
        "line-width": 2.2,
      },
    });

    // 5. Local Storm Reports (LSR) Pins
    map.addSource("lsr-src", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "lsr-dots",
      type: "circle",
      source: "lsr-src",
      paint: {
        "circle-radius": 6,
        "circle-color": "#38bdf8",
        "circle-stroke-width": 2,
        "circle-stroke-color": "#090d16",
      },
    });

    map.on("click", "lsr-dots", (e) => {
      const f = e.features?.[0];
      if (!f) return;
      const p = f.properties || {};
      const html = `<div style="color:#0f172a;font-size:12px;line-height:1.35;">
        <strong>${p.type || "Storm Report"}</strong>${p.magnitude ? ` (${p.magnitude} ${p.unit || ""})` : ""}<br/>
        <span>${p.city || ""}, ${p.county || ""}</span>
        ${p.remark ? `<div style="margin-top:4px;color:#334155;">${p.remark}</div>` : ""}
      </div>`;
      new maplibregl.Popup({ closeButton: true, maxWidth: "240px" }).setLngLat(e.lngLat).setHTML(html).addTo(map);
    });

    // Active Location Pulse Marker
    activeMarker = createDotMarker("#38bdf8", 12).setLngLat([lon, lat]).addTo(map);

    // Tap anywhere on map to drop custom Storm ETA Pin
    map.on("click", (e) => {
      const hits = map.queryRenderedFeatures(e.point, { layers: ["lsr-dots"] });
      if (hits.length > 0) return;
      const { lat: pLat, lng: pLon } = e.lngLat;
      setPinMarker(pLat, pLon);
      runOpticalFlow(pLat, pLon, true);
      if (dotNetRef) {
        dotNetRef.invokeMethodAsync("OnMapPinDropped", pLat, pLon);
      }
    });

    // Apply any overlays that arrived before map finished loading
    if (pendingSbw || pendingLsr) {
      updateOverlays(pendingSbw, pendingLsr);
    }
    setOverlayVisibility(showSbw, showLsr);

    // Ensure WebGL canvas fits viewport on iOS Safari PWA launch and starts animating immediately
    map.resize();
    setTimeout(() => { if (map) map.resize(); }, 250);

    isPlaying = true;
    setFrame(currentFrame);
    startLoop();
    runOpticalFlow(currentLat, currentLon, false);
    startAutoRefresh();
  });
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
    }
  };
  document.addEventListener("visibilitychange", visibilityHandler);
}

export function refreshRadarTiles() {
  if (!map || !styleReady) return;
  const nextEpoch = Math.floor(Date.now() / 300000);
  if (nextEpoch !== tileEpoch) {
    tileEpoch = nextEpoch;
    FRAME_OFFSETS.forEach((mins, idx) => {
      const src = map.getSource(`iem-radar-src-${idx}`);
      if (src && src.setTiles) src.setTiles([getRadarUrl(mins)]);
    });
    const velSrc = map.getSource("iem-vel-src");
    if (velSrc && velSrc.setTiles) velSrc.setTiles([getVelocityUrl(currentNexrad)]);
    const irSrc = map.getSource("iem-ir-src");
    if (irSrc && irSrc.setTiles) irSrc.setTiles([getIrUrl()]);
  }
  runOpticalFlow(currentLat, currentLon, false);
}

function createDotMarker(color, size) {
  const el = document.createElement("div");
  el.style.width = `${size}px`;
  el.style.height = `${size}px`;
  el.style.borderRadius = "50%";
  el.style.background = color;
  el.style.border = "2px solid #070b14";
  el.style.boxShadow = `0 0 12px ${color}`;
  return new maplibregl.Marker({ element: el });
}

function setPinMarker(lat, lon) {
  if (!map) return;
  if (pinMarker) pinMarker.remove();
  pinMarker = createDotMarker("#39FF14", 14).setLngLat([lon, lat]).addTo(map);
}

export function clearPin() {
  if (pinMarker) {
    pinMarker.remove();
    pinMarker = null;
  }
}

export function flyToLocation(lat, lon, nexradCode) {
  currentLat = lat;
  currentLon = lon;
  if (!map) return;
  if (nexradCode && nexradCode !== currentNexrad) {
    currentNexrad = nexradCode;
    const velSrc = map.getSource("iem-vel-src");
    if (velSrc && velSrc.setTiles) {
      velSrc.setTiles([getVelocityUrl(currentNexrad)]);
    }
  }
  map.flyTo({ center: [lon, lat], zoom: 8.8, duration: 900 });
  if (activeMarker) activeMarker.setLngLat([lon, lat]);
  clearPin();
  runOpticalFlow(lat, lon, false);
}

export function updateOverlays(sbwGeoJson, lsrGeoJson) {
  pendingSbw = sbwGeoJson ?? pendingSbw;
  pendingLsr = lsrGeoJson ?? pendingLsr;
  if (!map || !styleReady) return;
  const sbw = map.getSource("sbw-src");
  if (sbw && pendingSbw) sbw.setData(pendingSbw);
  const lsr = map.getSource("lsr-src");
  if (lsr && pendingLsr) lsr.setData(pendingLsr);
}

export function setLayerMode(mode) {
  currentLayer = mode;
  if (!map || !styleReady) return;

  FRAME_OFFSETS.forEach((_, idx) => {
    const op = mode === "radar" && idx === currentFrame ? 0.78 : 0;
    if (map.getLayer(`iem-radar-lyr-${idx}`)) {
      map.setPaintProperty(`iem-radar-lyr-${idx}`, "raster-opacity", op);
    }
  });
  if (map.getLayer("iem-vel-lyr")) {
    map.setPaintProperty("iem-vel-lyr", "raster-opacity", mode === "velocity" ? 0.78 : 0);
  }
  if (map.getLayer("iem-ir-lyr")) {
    map.setPaintProperty("iem-ir-lyr", "raster-opacity", mode === "ir" ? 0.68 : 0);
  }
}

export function setOverlayVisibility(sbwVisible, lsrVisible) {
  showSbw = sbwVisible;
  showLsr = lsrVisible;
  if (!map || !styleReady) return;
  const sbwVis = showSbw ? "visible" : "none";
  const lsrVis = showLsr ? "visible" : "none";
  if (map.getLayer("sbw-fill")) map.setLayoutProperty("sbw-fill", "visibility", sbwVis);
  if (map.getLayer("sbw-line")) map.setLayoutProperty("sbw-line", "visibility", sbwVis);
  if (map.getLayer("lsr-dots")) map.setLayoutProperty("lsr-dots", "visibility", lsrVis);
}

export function setFrame(idx) {
  currentFrame = Math.max(0, Math.min(FRAME_OFFSETS.length - 1, idx));
  if (!map || !styleReady || currentLayer !== "radar") return;
  FRAME_OFFSETS.forEach((_, i) => {
    if (map.getLayer(`iem-radar-lyr-${i}`)) {
      map.setPaintProperty(`iem-radar-lyr-${i}`, "raster-opacity", i === currentFrame ? 0.78 : 0);
    }
  });
}

export function setPlaying(playing) {
  isPlaying = playing;
  if (isPlaying) startLoop();
  else stopLoop();
}

export function setSpeed(fast) {
  playIntervalMs = fast ? 280 : 550;
  if (isPlaying) {
    stopLoop();
    startLoop();
  }
}

function startLoop() {
  stopLoop();
  playTimer = setInterval(() => {
    if (!isPlaying || currentLayer !== "radar") return;
    currentFrame = (currentFrame + 1) % FRAME_OFFSETS.length;
    setFrame(currentFrame);
    if (dotNetRef) {
      dotNetRef.invokeMethodAsync("OnRadarFrameTick", currentFrame, FRAME_OFFSETS[currentFrame]);
    }
  }, playIntervalMs);
}

function stopLoop() {
  if (playTimer) {
    clearInterval(playTimer);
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
    console.warn("[radar] optical flow init skipped:", err);
  }
}

export function disposeMap() {
  stopLoop();
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  if (visibilityHandler) {
    document.removeEventListener("visibilitychange", visibilityHandler);
    visibilityHandler = null;
  }
  styleReady = false;
  if (flowWorker) {
    flowWorker.terminate();
    flowWorker = null;
  }
  if (map) {
    map.remove();
    map = null;
  }
}
