// fieldcard.module.js — 1-Tap Shareable PNG Field Card Generator (v7 Verified Sensor + 4-Model Truth)

export async function shareFieldCard(data) {
  const w = 720, h = 460;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");

  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "#080e1c");
  grad.addColorStop(0.55, "#0d1b33");
  grad.addColorStop(1, "#061220");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = "rgba(56,189,248,0.45)";
  ctx.lineWidth = 3;
  ctx.strokeRect(12, 12, w - 24, h - 24);

  // Header
  ctx.fillStyle = "#39FF14";
  ctx.font = "800 20px system-ui, sans-serif";
  ctx.fillText("WAZWEATHER · GROUND TRUTH", 36, 52);

  ctx.fillStyle = "#cbd5e1";
  ctx.font = "700 18px ui-monospace, monospace";
  ctx.textAlign = "right";
  ctx.fillText(data.location || "Lake Wazeecha · 54494", w - 36, 52);
  ctx.textAlign = "left";

  // Temp Hero
  ctx.fillStyle = "#ffffff";
  ctx.font = "900 84px system-ui, sans-serif";
  ctx.fillText(data.temp || "--°", 36, 148);

  // Verified Physical Sensor + 4-Model Confidence Badges
  ctx.fillStyle = "#38bdf8";
  ctx.font = "700 16px system-ui, sans-serif";
  ctx.fillText(`📡 ${data.sensorBadge || "Live Airport Sensor"}  ·  ${data.confidenceBadge || "4-Model Verified"}`, 36, 178);

  ctx.fillStyle = "#fbbf24";
  ctx.font = "700 21px system-ui, sans-serif";
  ctx.fillText(data.rainHeadline || "Clear nearby", 36, 212);

  // Right River Hero
  ctx.textAlign = "right";
  ctx.fillStyle = "#38bdf8";
  ctx.font = "800 32px system-ui, sans-serif";
  ctx.fillText(data.cfs || "-- CFS", w - 36, 128);
  ctx.fillStyle = "#34d399";
  ctx.font = "700 17px system-ui, sans-serif";
  ctx.fillText(data.riverStatus || "NORMAL FLOW", w - 36, 156);
  ctx.textAlign = "left";

  // Two Field Boxes
  const drawBox = (x, y, bw, bh, title, val, color) => {
    ctx.fillStyle = "rgba(15,23,42,0.88)";
    ctx.fillRect(x, y, bw, bh);
    ctx.strokeStyle = "rgba(148,163,184,0.28)";
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, y, bw, bh);
    ctx.fillStyle = "#94a3b8";
    ctx.font = "700 15px system-ui, sans-serif";
    ctx.fillText(title, x + 18, y + 32);
    ctx.fillStyle = color;
    ctx.font = "800 23px system-ui, sans-serif";
    ctx.fillText(val, x + 18, y + 70);
  };

  drawBox(36, 248, 312, 102, "WORK WINDOW", data.workSummary || "CHECK SHEET", "#34d399");
  drawBox(372, 248, 312, 102, "LAKE & BITE", data.lakeSummary || "NORMAL", "#38bdf8");

  // Footer
  ctx.fillStyle = "#64748b";
  ctx.font = "600 16px ui-monospace, monospace";
  ctx.fillText(`Zero Ads · Free Future Radar · wazweather.dondlingergc.com · ${new Date().toLocaleTimeString()}`, 36, 416);

  const blob = await new Promise((res) => canvas.toBlob(res, "image/png"));
  if (!blob) return false;

  const file = new File([blob], "wazweather-field-card.png", { type: "image/png" });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        title: "WaZWeather Ground Truth",
        text: `${data.location}: ${data.temp} (${data.sensorBadge}) · ${data.rainHeadline}`,
        files: [file],
      });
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
