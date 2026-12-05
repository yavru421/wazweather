// geo.module.js — Native Phone GPS Geolocation Interop

export function getCurrentPosition() {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) {
      resolve({ ok: false, lat: 0, lon: 0, error: "GPS not supported on this device." });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          ok: true,
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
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
        resolve({ ok: false, lat: 0, lon: 0, error: msg });
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
    );
  });
}
