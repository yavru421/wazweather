// WaZWeather v7.1 — iOS Scriptable Home Screen Widget
// Self-updating widget powered by https://wazweather.dondlingergc.com/api/widget
// Optional Widget Parameter: "44.3936,-89.8173" (leave blank for automatic edge/Lake Wazeecha)

const BASE_URL = "https://wazweather.dondlingergc.com";
const SELF_SCRIPT_URL = `${BASE_URL}/scriptable/wazweather-widget.js`;

async function fetchWidgetData() {
  let query = "";
  const param = (args.widgetParameter || "").trim();
  if (/^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/.test(param)) {
    const [lat, lon] = param.split(",").map((s) => s.trim());
    query = `?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`;
  }
  const req = new Request(`${BASE_URL}/api/widget${query}`);
  req.timeoutInterval = 8;
  return await req.loadJSON();
}

async function buildWidget(data) {
  const w = new ListWidget();
  w.url = BASE_URL;
  w.setPadding(12, 14, 12, 14);

  const grad = new LinearGradient();
  grad.locations = [0, 1];
  grad.colors = [new Color("#091124"), new Color("#050a06")];
  w.backgroundGradient = grad;

  const isMedium = config.widgetFamily === "medium" || config.widgetFamily === "large";

  // Top Header Row
  const hdr = w.addStack();
  hdr.centerAlignContent();
  const loc = hdr.addText(`● ${data.location || "Lake Wazeecha"}`);
  loc.font = Font.boldSystemFont(11);
  loc.textColor = new Color("#39FF14");
  hdr.addSpacer();

  if (data.sensorId) {
    const sens = hdr.addText(`📡 ${data.sensorId}`);
    sens.font = Font.semiboldSystemFont(10);
    sens.textColor = new Color("#7dd3fc");
  }

  w.addSpacer(4);

  // Main Temp & River Row
  const mid = w.addStack();
  mid.centerAlignContent();

  const tempStr = typeof data.tempF === "number" ? `${Math.round(data.tempF)}°` : "--°";
  const tempTxt = mid.addText(tempStr);
  tempTxt.font = Font.blackSystemFont(isMedium ? 36 : 32);
  tempTxt.textColor = Color.white();

  mid.addSpacer(8);

  const rightCol = mid.addStack();
  rightCol.layoutVertically();
  const condTxt = rightCol.addText(data.condition || "Live");
  condTxt.font = Font.boldSystemFont(12);
  condTxt.textColor = new Color("#e2e8f0");
  condTxt.lineLimit = 1;

  const etaTxt = rightCol.addText(data.rainEta || "Dry next 2h");
  etaTxt.font = Font.semiboldSystemFont(11);
  etaTxt.textColor = new Color("#38bdf8");
  etaTxt.lineLimit = 1;

  if (isMedium && typeof data.riverCfs === "number") {
    mid.addSpacer();
    const rvrCol = mid.addStack();
    rvrCol.layoutVertically();
    const rvrVal = rvrCol.addText(`🌊 ${data.riverCfs.toLocaleString()} CFS`);
    rvrVal.font = Font.boldSystemFont(12);
    rvrVal.textColor = new Color("#bae6fd");
    const confTxt = rvrCol.addText(`4-Model: ${data.confidenceLabel || "--"}`);
    confTxt.font = Font.semiboldSystemFont(10);
    confTxt.textColor = new Color("#86efac");
  }

  w.addSpacer(6);

  // Active Alert or 1-Line NWS Forecaster Take
  if (Array.isArray(data.activeAlerts) && data.activeAlerts.length > 0) {
    const al = w.addText(`⚠️ ${data.activeAlerts[0]}`);
    al.font = Font.boldSystemFont(11);
    al.textColor = new Color("#fca5a5");
    al.lineLimit = 2;
  } else {
    const take = w.addText(data.nwsTake || "Tap for live radar & local spotters.");
    take.font = Font.mediumSystemFont(10.5);
    take.textColor = new Color("#cbd5e1");
    take.lineLimit = isMedium ? 2 : 2;
  }

  w.addSpacer(4);

  // Footer Row
  const ftr = w.addStack();
  ftr.centerAlignContent();
  const spotLabel = data.spotterCount > 0 ? `🚨 ${data.spotterCount} spotter${data.spotterCount === 1 ? "" : "s"}` : "✓ Roads clear";
  const spotTxt = ftr.addText(spotLabel);
  spotTxt.font = Font.boldSystemFont(10);
  spotTxt.textColor = data.spotterCount > 0 ? new Color("#fbbf24") : new Color("#94a3b8");
  ftr.addSpacer();
  const upd = ftr.addText(new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
  upd.font = Font.mediumSystemFont(9.5);
  upd.textColor = new Color("#64748b");

  return w;
}

try {
  const data = await fetchWidgetData();
  const widget = await buildWidget(data);
  if (config.runsInWidget) {
    Script.setWidget(widget);
  } else {
    await widget.presentMedium();
  }
} catch (err) {
  const w = new ListWidget();
  w.backgroundColor = new Color("#0b1120");
  const t = w.addText(`WaZWeather offline\n${err?.message || ""}`);
  t.font = Font.mediumSystemFont(11);
  t.textColor = new Color("#fca5a5");
  if (config.runsInWidget) Script.setWidget(w);
  else await w.presentSmall();
}
Script.complete();
