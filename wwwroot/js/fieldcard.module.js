// fieldcard.module.js — 1-Tap Shareable PNG Field Card Generator

export async function shareFieldCard(data) {
  const w = 720, h = 440;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");

  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "#090f1d");
  grad.addColorStop(0.55, "#0d1b33");
  grad.addColorStop(1, "#071422");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = "rgba(56,189,248,0.4)";
  ctx.lineWidth = 3;
  ctx.strokeRect(12, 12, w - 24, h - 24);

  // Header
  ctx.fillStyle = "#39FF14";
  ctx.font = "800 20px system-ui, sans-serif";
  ctx.fillText("WAZWEATHER · FIELD CARD", 36, 56);

  ctx.fillStyle = "#94a3b8";
  ctx.font = "600 18px ui-monospace, monospace";
  ctx.textAlign = "right";
  ctx.fillText(data.location || "Lake Wazeecha · 54494", w - 36, 56);
  ctx.textAlign = "left";

  // Temp Hero
  ctx.fillStyle = "#ffffff";
  ctx.font = "900 84px system-ui, sans-serif";
  ctx.fillText(data.temp || "--°", 36, 160);

  ctx.fillStyle = "#fbbf24";
  ctx.font = "700 22px system-ui, sans-serif";
  ctx.fillText(data.rainHeadline || "Radar Clear Nearby", 36, 200);

  // Right River Hero
  ctx.textAlign = "right";
  ctx.fillStyle = "#38bdf8";
  ctx.font = "800 32px system-ui, sans-serif";
  ctx.fillText(data.cfs || "-- CFS", w - 36, 132);
  ctx.fillStyle = "#cbd5e1";
  ctx.font = "600 18px system-ui, sans-serif";
  ctx.fillText(data.riverStatus || "USGS 05400760", w - 36, 162);
  ctx.textAlign = "left";

  // Two Field Boxes
  const drawBox = (x, y, bw, bh, title, val, color) => {
    ctx.fillStyle = "rgba(15,23,42,0.85)";
    ctx.fillRect(x, y, bw, bh);
    ctx.strokeStyle = "rgba(148,163,184,0.25)";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, y, bw, bh);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "700 16px system-ui, sans-serif";
    ctx.fillText(title, x + 18, y + 32);
    ctx.fillStyle = color;
    ctx.font = "800 24px system-ui, sans-serif";
    ctx.fillText(val, x + 18, y + 70);
  };

  drawBox(36, 236, 312, 102, "WORK WINDOW", data.workSummary || "CHECK SHEET", "#34d399");
  drawBox(372, 236, 312, 102, "LAKE & BITE", data.lakeSummary || "NORMAL", "#38bdf8");

  // Footer
  ctx.fillStyle = "#64748b";
  ctx.font = "600 17px ui-monospace, monospace";
  ctx.fillText(`Updated ${new Date().toLocaleTimeString()} · wazweather.dondlingergc.com`, 36, 396);

  const blob = await new Promise((res) => canvas.toBlob(res, "image/png"));
  if (!blob) return false;

  const file = new File([blob], "wazweather-field-card.png", { type: "image/png" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ title: "WaZWeather Field Card", text: `${data.location}: ${data.temp} · ${data.rainHeadline}`, files: [file] });
      return true;
    } catch {
      // fall through to download
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "wazweather-field-card.png";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return true;
}
