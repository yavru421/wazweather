// radar-flow.worker.js — IEM NEXRAD N0Q 3-Frame Optical-Flow Rain-Wall Intercept Engine (Zoom 8)

const IEM_BASE = "https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0";

self.onmessage = async function (e) {
  const { action, lat, lon, isCustomPin } = e.data || {};
  if (action !== "track") return;
  try {
    const result = await computeRainVector(lat, lon, !!isCustomPin);
    self.postMessage({ success: true, result });
  } catch (err) {
    self.postMessage({ success: false, error: err?.message || String(err) });
  }
};

function latLonToTile(lat, lon, zoom) {
  const latRad = (lat * Math.PI) / 180;
  const n = Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * n;
  const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { x, y };
}

function bearingLabel(dx, dy) {
  const deg = ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
  const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return dirs[Math.round(deg / 45) % 8];
}

async function computeRainVector(lat, lon, isCustomPin) {
  const zoom = 8;
  const offsets = ["-m20m", "-m10m", ""]; // 3 frames spaced 10 min apart
  const tc = latLonToTile(lat, lon, zoom);
  const cx = Math.floor(tc.x);
  const cy = Math.floor(tc.y);

  const dsFactor = 4;
  const dsSize = 192; // 768 / 4
  const userX = (256 + (tc.x - cx) * 256) / dsFactor;
  const userY = (256 + (tc.y - cy) * 256) / dsFactor;

  const canvas = new OffscreenCanvas(dsSize, dsSize);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const grids = [];

  for (const off of offsets) {
    ctx.clearRect(0, 0, dsSize, dsSize);
    const jobs = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const tx = cx + dx;
        const ty = cy + dy;
        const url = `${IEM_BASE}/nexrad-n0q${off}-900913/${zoom}/${tx}/${ty}.png`;
        const px = ((dx + 1) * 256) / dsFactor;
        const py = ((dy + 1) * 256) / dsFactor;
        jobs.push(
          fetch(url)
            .then((r) => (r.ok ? r.blob() : null))
            .then((b) => (b ? createImageBitmap(b) : null))
            .then((img) => {
              if (img) {
                ctx.drawImage(img, px, py, 256 / dsFactor, 256 / dsFactor);
                img.close();
              }
            })
            .catch(() => {})
        );
      }
    }
    await Promise.all(jobs);

    const data = ctx.getImageData(0, 0, dsSize, dsSize).data;
    const grid = new Uint8Array(dsSize * dsSize);
    for (let i = 0; i < grid.length; i++) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const a = data[i * 4 + 3];
      if (a < 35) grid[i] = 0;
      else if (r > 180 && g < 120) grid[i] = 2; // heavy core
      else grid[i] = 1; // light/mod precip
    }
    grids.push(grid);
  }

  function bestShift(a, b) {
    let active = 0;
    for (let i = 0; i < a.length; i++) if (a[i] > 0) active++;
    if (active < 12) return { dx: 0, dy: 0, active: false };

    let minSad = Infinity, bestDx = 0, bestDy = 0;
    const range = 10;
    for (let dy = -range; dy <= range; dy++) {
      for (let dx = -range; dx <= range; dx++) {
        let sad = 0, cnt = 0;
        for (let y = 0; y < dsSize; y += 2) {
          const ty = y + dy;
          if (ty < 0 || ty >= dsSize) continue;
          for (let x = 0; x < dsSize; x += 2) {
            const tx = x + dx;
            if (tx < 0 || tx >= dsSize) continue;
            sad += Math.abs(a[y * dsSize + x] - b[ty * dsSize + tx]);
            cnt++;
          }
        }
        if (cnt > 0 && sad / cnt < minSad) {
          minSad = sad / cnt;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }
    return { dx: bestDx, dy: bestDy, active: true };
  }

  const s1 = bestShift(grids[0], grids[1]);
  const s2 = bestShift(grids[1], grids[2]);
  const vx = s1.active || s2.active ? (s1.dx + s2.dx) / 2 : 0;
  const vy = s1.active || s2.active ? (s1.dy + s2.dy) / 2 : 0;

  // At lat ~44.4°N, zoom 8, 1 downsampled pixel ≈ 1.07 miles
  const milesPerPx = 1.07 * Math.cos((lat * Math.PI) / 180) / Math.cos((44.4 * Math.PI) / 180);
  const speedPxPer10m = Math.hypot(vx, vy);
  const speedMph = Math.round(speedPxPer10m * milesPerPx * 6);
  const overhead = grids[2][Math.floor(userY) * dsSize + Math.floor(userX)] || 0;

  let rainImminent = false;
  let etaMinutes = null;
  let intensity = overhead;
  let distMiles = 0;
  const bearing = speedPxPer10m > 0.2 ? bearingLabel(-vx, -vy) : "";

  if (overhead > 0) {
    rainImminent = true;
    etaMinutes = 0;
  } else if (speedPxPer10m > 0.3) {
    const dirX = -vx / speedPxPer10m;
    const dirY = -vy / speedPxPer10m;
    for (let d = 1; d < 55; d += 0.5) {
      const sx = Math.round(userX + dirX * d);
      const sy = Math.round(userY + dirY * d);
      if (sx < 0 || sx >= dsSize || sy < 0 || sy >= dsSize) break;
      const val = grids[2][sy * dsSize + sx];
      if (val > 0) {
        rainImminent = true;
        etaMinutes = Math.max(1, Math.round((d / speedPxPer10m) * 10));
        intensity = val;
        distMiles = Number((d * milesPerPx).toFixed(1));
        break;
      }
    }
  }

  let headline = isCustomPin ? "Clear at pinned spot" : "Clear nearby";
  let subtext = isCustomPin
    ? "No incoming rain or snow on radar"
    : "No rain or snow nearby · Tap map to check any spot";

  if (rainImminent && etaMinutes === 0) {
    headline = isCustomPin
      ? (intensity === 2 ? "Heavy rain/snow at pin now" : "Rain or snow at pin now")
      : (intensity === 2 ? "Heavy rain/snow here now" : "Rain or snow here now");
    subtext = speedMph > 0 ? `Moving ${speedMph} mph · Tap map to check another spot` : "Active radar echo right overhead";
  } else if (rainImminent && etaMinutes !== null) {
    const label = isCustomPin ? "Pinned spot" : intensity === 2 ? "Heavy storm" : "Rain/snow";
    headline = `${label} · Arrives in ~${etaMinutes} min`;
    subtext = `${distMiles} mi ${bearing} · Moving ${speedMph} mph`;
  }

  return {
    rainImminent,
    etaMinutes,
    intensity,
    speedMph,
    bearing,
    distanceMiles: distMiles,
    headline,
    subtext,
  };
}
