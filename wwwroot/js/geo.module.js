// geo.module.js — Native Phone GPS Geolocation Interop (with Heading & Speed for Live Spotter)

function headingToLabel(deg) {
  if (typeof deg !== "number" || !Number.isFinite(deg) || deg < 0 || deg > 360) return null;
  const dirs = ["North", "NE", "East", "SE", "South", "SW", "West", "NW"];
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return `Heading ${dirs[idx]}`;
}

export function getCurrentPosition() {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) {
      resolve({ ok: false, lat: 0, lon: 0, heading: null, headingLabel: null, speedMph: null, error: "GPS not supported on this device." });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const rawHeading = pos.coords.heading;
        const heading = typeof rawHeading === "number" && Number.isFinite(rawHeading) && rawHeading >= 0 ? rawHeading : null;
        const rawSpeed = pos.coords.speed;
        const speedMph = typeof rawSpeed === "number" && Number.isFinite(rawSpeed) && rawSpeed >= 0 ? Number((rawSpeed * 2.23694).toFixed(1)) : null;
        resolve({
          ok: true,
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          heading,
          headingLabel: headingToLabel(heading),
          speedMph,
          error: null,
        });
      },
      (err) => {
        const msg =
          err.code === 1
            ? "Location permission denied. Enable Location in browser settings."
            : err.code === 2
              ? "GPS signal unavailable."
              : "GPS request timed out.";
        resolve({ ok: false, lat: 0, lon: 0, heading: null, headingLabel: null, speedMph: null, error: msg });
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
    );
  });
}
